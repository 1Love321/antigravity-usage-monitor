/**
 * @fileoverview Local session actions and refresh coordination.
 */

import {
  requestMigrationCatalog,
  requestSessionMigration,
  requestLocalSessionsPage,
  requestSessionCleanupPreview,
  requestLocalSessionsDelete,
  requestLocalLedgerRedaction,
  requestLocalSessionsSearch,
} from '../api/sessionApi.js';
import { requestQuotaReservationLog } from '../api/maintenanceApi.js';
import { captureEndpointContext, fetchTelemetry } from './telemetryActions.js';
export function fetchSessionMigrationCatalog(context = captureEndpointContext()) {
  return requestMigrationCatalog(context);
}

export function fetchQuotaReservationLog(context = captureEndpointContext()) {
  return requestQuotaReservationLog(context);
}

export async function executeSessionMigration(payload, context = captureEndpointContext()) {
  const res = await requestSessionMigration(payload || {}, context);
  if (context.isValid() && res?.migratedCount > 0) void fetchTelemetry({ force: true });
  return res;
}

export async function fetchLocalSessionsList(optionsOrContext = undefined) {
  const isDirectContext =
    optionsOrContext &&
    typeof optionsOrContext.isValid === 'function' &&
    typeof optionsOrContext.onPage !== 'function' &&
    optionsOrContext.context === undefined &&
    optionsOrContext.includePreview === undefined &&
    optionsOrContext.force === undefined &&
    optionsOrContext.isCurrent === undefined;
  const opts = isDirectContext ? { context: optionsOrContext } : (optionsOrContext || {});
  const context = opts.context || captureEndpointContext();
  const onPage = typeof opts.onPage === 'function' ? opts.onPage : null;
  const includePreview = opts.includePreview !== false;
  const force = opts.force === true;
  const isCurrent = () =>
    (typeof opts.isCurrent === 'function' ? Boolean(opts.isCurrent()) : true) &&
    (!context || context.isValid());

  const sessions = [];
  const sessionsByClient = {};
  const desktopProjects = [];
  let scanId;
  let index = 0;
  let complete = false;
  const read = (extra) =>
    requestLocalSessionsPage(
      {
        stream: true,
        scanId,
        index,
        includePreview,
        ...(force && !scanId ? { force: true } : {}),
        ...extra,
      },
      context
    );

  try {
    while (isCurrent()) {
      const page = await read();
      // 旧宿主通过 GET 或 /api/settings 回退直接返回完整目录对象
      if (!page?.scanId) {
        if (page?.ok === false && page.error !== 'unsupported_remote') {
          throw new Error(page.error || 'scan_failed');
        }
        if (Array.isArray(page?.sessions)) return page;
        throw new Error('Invalid session scan response');
      }
      if ((scanId && scanId !== page.scanId) || page.index !== index) {
        throw new Error('Session scan changed');
      }
      scanId = page.scanId;
      if (!isCurrent()) break;
      if (page.pending) continue;
      if (page.done) {
        complete = true;
        const catalog = page.catalog;
        catalog.sessions = sessions.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
        Object.assign(catalog.migrationCatalog.sessionsByClient, sessionsByClient);
        catalog.migrationCatalog.desktopProjects = desktopProjects;
        return catalog;
      }
      if (!page.preview) {
        sessions.push(...page.sessions);
        (sessionsByClient[page.clientId] ??= []).push(...page.moves);
        desktopProjects.push(...page.projects);
      }
      onPage?.(page);
      index += 1;
      // 即使桥接立即返回，也让出一帧给用户输入、布局和绘制
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const cancelErr = new Error('Session scan cancelled');
    cancelErr.name = 'AbortError';
    throw cancelErr;
  } finally {
    if (!complete && scanId) {
      void requestLocalSessionsPage({ stream: true, scanId, index, cancel: true }).catch(() => {});
    }
  }
}

export function fetchSessionCleanupPreview(payload, context = captureEndpointContext()) {
  return requestSessionCleanupPreview(payload || {}, context);
}

export async function deleteLocalSessionsAction(payload, context = captureEndpointContext()) {
  const res = await requestLocalSessionsDelete(payload || {}, context);
  if (context.isValid() && (res?.deletedCount > 0 || (res?.ledgerRedaction?.redactedConversations || 0) > 0)) {
    void fetchTelemetry({ force: true });
  }
  return res;
}

export async function redactLocalLedgerPrivacy(context = captureEndpointContext()) {
  const res = await requestLocalLedgerRedaction(context);
  if (context.isValid() && ((res?.redactedConversations || 0) > 0 || (res?.redactedSteps || 0) > 0)) {
    void fetchTelemetry({ force: true });
  }
  return res;
}

export function searchLocalSessionsAction(params = {}, context = captureEndpointContext()) {
  return requestLocalSessionsSearch(params || {}, context);
}
