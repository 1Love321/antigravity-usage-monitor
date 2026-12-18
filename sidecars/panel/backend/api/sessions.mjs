/** @fileoverview 会话列表合并、预览/删除/隐私/定位、迁移和原缓存失效编排。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { SESSION_CLIENT_DEFS, resolveClientRoot } from '../sessions/storage/layout.mjs';
import {
  authorizeSessionPathsForReveal,
  getAuthorizedRevealSnapshot,
  prepareSessionScanOverlay,
  rememberAuthorizedProjectDir,
  scanLocalSessionsAsync,
} from '../sessions/scan.mjs';
import {
  buildEndpointErrorResponse,
  resolveActionEndpoint,
  stripEndpointField,
} from '../upstream/endpoints.mjs';
import { clearScannerRuntimeMemos, collectAuthoritativeLiveCascadeIds } from '../scanner/scan-conversations.mjs';
import { clearSessionManagerScanCaches } from '../sessions/readers.mjs';
import { clearTelemetryBuilderMemo } from '../telemetry/service.mjs';
import { clearUsageAggregatorMemo } from '../usage/snapshots.mjs';
import { deleteLocalSessionsAsync, sweepLedgerPrivacy } from './session-commands.mjs';
import { getSessionMigrationCatalog } from '../sessions/migration/catalog.mjs';
import { invalidateLocalDisplayProjectionCaches } from './telemetry.mjs';
import { getCachedSessionScanCatalog, invalidateSessionPages, readSessionPage } from '../sessions/pages.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { migrateSessions } from '../sessions/migration/migrate.mjs';
import { previewSessionCleanupAsync } from '../sessions/preview.mjs';
import { pricingCatalogRevision } from '../pricing/catalog.mjs';
import { revealLocalSessionPath } from './local-files.mjs';
import { searchCachedTrajectories } from '../storage/cache/local-store.mjs';
import { searchLedgerSqliteFile } from '../storage/ledger/search.mjs';

export function executeSessionMigrationCatalogAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        available: false,
        sqliteSupported: false,
        clients: [],
        sessionsByClient: {},
        desktopProjects: [],
        error: 'unsupported_remote',
      }),
    };
  }
  if (!opts?.sessionOptions && data?.force !== true) {
    const cached = getCachedSessionScanCatalog({ pricingRevision: pricingCatalogRevision });
    if (cached?.migrationCatalog) {
      return {
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify(cached.migrationCatalog),
      };
    }
  }
  const catalog = getSessionMigrationCatalog(opts?.sessionOptions || {});
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(catalog),
  };
}

export function executeSessionMigrationMigrateAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'unsupported_remote', results: [] }),
    };
  }
  const cleanData = stripEndpointField(data);
  const result = migrateSessions(cleanData, opts?.sessionOptions || {});
  if (result.migratedCount > 0) {
    clearSessionManagerScanCaches();
    invalidateLocalSessionDisplayCaches(epCtx.id);
  }
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

let inFlightSessionsListPromise = null;

export async function executeSessionsListAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        ok: false,
        error: 'unsupported_remote',
        clients: [],
        sessions: [],
        counts: { total: 0, indexOnly: 0, byClient: { desktop: 0, cli: 0, ide_legacy: 0 } },
        warnings: [],
      }),
    };
  }
  if (data?.stream === true) {
    // 仅允许服务端注入的 sessionOptions 选择文件系统根目录
    const source = opts?.sessionOptions || {};
    const {
      geminiDir,
      backupDir,
      electronAppDataDir,
      runningClientsOverride,
      onlineDeleteClientsOverride,
      skipRecovery,
    } = source;
    try {
      const page = await readSessionPage(data, {
        geminiDir,
        backupDir,
        electronAppDataDir,
        runningClientsOverride,
        onlineDeleteClientsOverride,
        skipRecovery,
        includePreview: data.includePreview !== false,
        prepareOverlay: data.scanId ? undefined : () => prepareSessionScanOverlay(source),
        runtimeEndpoint: { ...lsRuntimeEndpoint },
        pricingRevision: pricingCatalogRevision,
      });
      if (Array.isArray(page?.sessions)) {
        for (const row of page.sessions) {
          if (row?.projectDir) rememberAuthorizedProjectDir(row.projectDir);
        }
      }
      return {
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify(page),
      };
    } catch (error) {
      return {
        status: 409,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify({ ok: false, error: error?.message || 'session_stream_failed' }),
      };
    }
  }
  const sessionOpts = opts?.sessionOptions || {};
  const isDefaultLocal = !opts?.sessionOptions;
  let result;
  if (isDefaultLocal && data?.force !== true) {
    const cached = getCachedSessionScanCatalog({ pricingRevision: pricingCatalogRevision });
    if (cached) {
      return {
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify(cached),
      };
    }
  }
  if (isDefaultLocal) {
    if (!inFlightSessionsListPromise) {
      inFlightSessionsListPromise = scanLocalSessionsAsync(sessionOpts).finally(() => {
        inFlightSessionsListPromise = null;
      });
    }
    result = await inFlightSessionsListPromise;
  } else {
    result = await scanLocalSessionsAsync(sessionOpts);
  }
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export async function executeSessionsCleanupPreviewAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'unsupported_remote' }),
    };
  }
  const cleanData = stripEndpointField(data);
  const result = await previewSessionCleanupAsync(cleanData || {}, opts?.sessionOptions || {});
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

function invalidateLocalSessionDisplayCaches(extraEndpointId = '') {
  invalidateSessionPages();
  invalidateLocalDisplayProjectionCaches();
  clearScannerRuntimeMemos(LOCAL_ENDPOINT_ID);
  clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
  clearUsageAggregatorMemo(LOCAL_ENDPOINT_ID);
  if (extraEndpointId && extraEndpointId !== LOCAL_ENDPOINT_ID) {
    clearTelemetryBuilderMemo(extraEndpointId);
    clearUsageAggregatorMemo(extraEndpointId);
  }
}

export async function executeSessionsDeleteAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'unsupported_remote', deletedCount: 0, failedCount: 0 }),
    };
  }
  const cleanData = stripEndpointField(data);
  const result = await deleteLocalSessionsAsync(cleanData || {}, opts?.sessionOptions || {});
  if (result.deletedCount > 0 || (result.ledgerRedaction?.redactedConversations || 0) > 0) {
    invalidateLocalSessionDisplayCaches(epCtx.id);
  }
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeSessionsRedactLedgerAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'unsupported_remote' }),
    };
  }
  const sessionOpts = opts?.sessionOptions || {};
  const extraLiveIds =
    !sessionOpts.geminiDir && !sessionOpts.extraLiveIds
      ? collectAuthoritativeLiveCascadeIds(null)
      : sessionOpts.extraLiveIds;
  const result = sweepLedgerPrivacy({
    ...sessionOpts,
    ...(extraLiveIds ? { extraLiveIds } : {}),
  });
  if ((result.redactedConversations || 0) > 0 || (result.redactedSteps || 0) > 0) {
    invalidateLocalSessionDisplayCaches(epCtx.id);
  }
  return {
    status: Number(result.status || (result.ok ? 200 : 500)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeSessionsRevealAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'unsupported_remote' }),
    };
  }
  const cleanData = stripEndpointField(data);
  const explicitGeminiDir = opts?.sessionOptions?.geminiDir;
  const allowedRoots = SESSION_CLIENT_DEFS.map((def) => resolveClientRoot(def, explicitGeminiDir)).filter(Boolean);
  const targetRawPath = cleanData?.path || cleanData?.filePath || '';
  const revealBaseOpts = {
    allowedRoots,
    ...(opts?.platform ? { platform: opts.platform } : {}),
    ...(typeof opts?.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
  };
  let result = revealLocalSessionPath(targetRawPath, {
    ...revealBaseOpts,
    allowedPaths: getAuthorizedRevealSnapshot(),
  });
  if (!result.ok && result.status === 403 && cleanData?.clientId && cleanData?.sessionId) {
    const refreshedPaths = authorizeSessionPathsForReveal(
      { clientId: cleanData.clientId, sessionId: cleanData.sessionId },
      opts?.sessionOptions || {}
    );
    result = revealLocalSessionPath(targetRawPath, {
      ...revealBaseOpts,
      allowedPaths: refreshedPaths,
    });
  }
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeSessionsSearchAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        ok: false,
        error: 'unsupported_remote',
        query: '',
        source: 'all',
        engine: 'none',
        total: 0,
        results: [],
      }),
    };
  }
  const cleanData = stripEndpointField(data) || {};
  const query = String(cleanData.q ?? cleanData.query ?? '').trim();
  const rawLimit = cleanData.limit ?? cleanData.n;
  const limit =
    rawLimit !== undefined && rawLimit !== null && rawLimit !== '' && Number.isFinite(Number(rawLimit))
      ? Math.max(1, Math.min(100, Math.floor(Number(rawLimit))))
      : 20;
  const source = String(cleanData.source || 'all').trim();
  const includeArchived =
    cleanData.includeArchived === undefined
      ? true
      : !(cleanData.includeArchived === false || cleanData.includeArchived === '0' || cleanData.includeArchived === 'false');
  const sessionOpts = opts?.sessionOptions || {};
  const searchParams = {
    query,
    limit,
    source,
    includeArchived,
    ...(sessionOpts.maxBackfill !== undefined ? { maxBackfill: sessionOpts.maxBackfill } : {}),
    ...(Array.isArray(sessionOpts.brainDirs) ? { brainDirs: sessionOpts.brainDirs } : {}),
    ...(sessionOpts.geminiDir ? { geminiDir: sessionOpts.geminiDir } : {}),
  };

  let result;
  if (sessionOpts.cacheStore && typeof sessionOpts.cacheStore.searchSessions === 'function') {
    result = sessionOpts.cacheStore.searchSessions(searchParams);
  } else if (sessionOpts.sqliteFilePath) {
    result = searchLedgerSqliteFile(sessionOpts.sqliteFilePath, searchParams);
  } else {
    result = searchCachedTrajectories(searchParams);
  }

  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}
