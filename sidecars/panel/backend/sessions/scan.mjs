/**
 * @fileoverview 本机三端会话扫描、遥测融合、迁移目录投影与受控路径授权模块 (`scan.mjs`)。
 *
 * 本文件持有扫描投影与授权集合；预览和删除编排分别位于 `preview.mjs` / `api/session-commands.mjs`。
 * 所属 Usage Monitor 原生「会话中心（Session Hub）」提供以下后端服务：
 * 1. 四路合并扫描本机 Desktop / CLI / 旧版 IDE 会话，融合本插件账本的 Token/费用/步数遥测，
 *    并在单次扫描内零重复读取地同步投影跨端迁移目录 (`migrationCatalog`)；
 * 2. 删除前精准影响面预览（按端运行态/在线接口能力、实时运行态核验、级联子代理、跨源仅索引、迁移归档保护）；
 * 3. 双通道删除（离线两阶段事务清理 + 运行中官方 `DeleteConversation` 在线删除）与历史已删会话账本隐私补扫。
 */

import {
  SESSION_CLIENT_DEFS,
  decodeSummaryRelationsLight,
  extractDesktopProjectsFromSummaryMap,
  getSessionClientDef,
  isDbLightSubagent,
  isForkSession,
  normalizeSessionUuid,
  resolveGeminiDir,
  resolveLocalWorkspaceProjectDir,
  resolveMigrationBackupRoot,
  resolveNoFollowFile,
  resolveNoFollowPath,
  resolveScopedTrajectoryCacheStore,
} from './storage/layout.mjs';
import { basename, join } from 'node:path';
import { computeStepCost, createStepModelResolver } from '../pricing/model-pricing.mjs';
import { detectOnlineDeleteClientsAsync } from './online-delete.mjs';
import { detectRunningClients, detectRunningClientsAsync } from './storage/processes.mjs';
import { evaluateSessionDeleteCapability, resolveSyncOnlineDeleteClients } from './preview.mjs';
import { existsSync } from 'node:fs';
import {
  extractFirstUserTitleFromTranscriptFile,
  getSessionRowsForClient,
  inspectBrainDirInfoChunks,
  inspectConversationDbLight,
  lstatVerifiedChild,
  readAnnotationTitleCached,
  readClientMetadataCache,
  readClientSummarySnapshot,
  readSessionIndexFile,
  setSessionRowsForClient,
} from './readers.mjs';
import { findProtectedMigrationArchives } from './storage/artifacts.mjs';
import { getLocalTrajectoryCacheStore } from '../storage/cache/local-store.mjs';
import { tslStreamSessionAccountingSummaries } from '../storage/ledger/read.mjs';
import { getPricingPhaseEpoch, pricingCatalogRevision } from '../pricing/catalog.mjs';
import {
  hasBuiltinNodeSqlite,
  normalizeSqliteIsoTime,
  withReadOnlySqliteDb,
} from '../storage/sqlite/client.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { parseSummaryProtoIndexIds } from '../storage/proto-wire.mjs';
import { parseWorkspaceDisplayLabel, parseWorkspaceUrisColumn } from '../../shared/workspace-uri.mjs';
import { readSessionArtifactDirectory } from './artifact-index.mjs';
import { recoverPendingCleanups } from './cleanup/transaction.mjs';

const MAX_COLD_DB_INSPECTS_PER_CLIENT = 160;

// 最近扫描授权的项目目录白名单（供受控 reveal 校验使用）
const authorizedProjectDirs = new Set();

export function rememberAuthorizedProjectDir(dirPath) {
  const clean = String(dirPath || '').trim();
  if (!clean) return;
  authorizedProjectDirs.add(clean);
  if (authorizedProjectDirs.size > 2000) {
    const first = authorizedProjectDirs.values().next().value;
    if (first) authorizedProjectDirs.delete(first);
  }
}

export function getAuthorizedRevealSnapshot() {
  return new Set(authorizedProjectDirs);
}

const yieldMacrotask = () => new Promise((resolve) => setImmediate(resolve));

const ledgerIndexMemo = new WeakMap();
const ledgerEntrySummaryMemo = new WeakMap(); // entry -> { stepsRef, stepCount, archived, revision, phase, summary }

function* sumSessionTelemetry(steps, archived, resolveStepModel) {
  let totalTokens = 0;
  let costUsd = 0;
  for (let i = 0; i < steps.length; i += 1) {
    if (i && i % 128 === 0) yield;
    const st = steps[i];
    if (!st || typeof st !== 'object') continue;
    const inTok = Math.max(0, Number(st.inputTokens || 0));
    const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
    const outTok = Math.max(0, Number(st.outputTokens || 0));
    totalTokens += inTok + cacheTok + outTok;
    if (resolveStepModel) {
      try {
        const mInfo = resolveStepModel(st);
        const c = computeStepCost(st, mInfo?.pricing);
        if (Number.isFinite(c) && c > 0) costUsd += c;
      } catch {
        // ignore
      }
    }
  }
  return {
    recorded: true,
    stepCount: steps.length,
    totalTokens,
    costUsd: +costUsd.toFixed(4),
    archived,
    hasUsage: steps.length > 0 || totalTokens > 0,
  };
}

function* cachedSessionTelemetry(entry, resolveStepModel, phase) {
  const steps = Array.isArray(entry.steps) ? entry.steps : [];
  const archived = Boolean(entry.archived);
  const revision = pricingCatalogRevision;
  const cached = ledgerEntrySummaryMemo.get(entry);
  if (
    cached &&
    cached.stepsRef.deref() === steps &&
    cached.stepCount === steps.length &&
    cached.archived === archived &&
    cached.revision === revision &&
    cached.phase === phase
  ) {
    return cached.summary;
  }
  const summary = yield* sumSessionTelemetry(steps, archived, resolveStepModel);
  ledgerEntrySummaryMemo.set(entry, {
    stepsRef: new WeakRef(steps),
    stepCount: steps.length,
    archived,
    revision,
    phase,
    summary,
  });
  return summary;
}

// 在主线程轻量化提取尚未刷入 SQLite 的脏会话统计，按 5ms 分片让出事件循环，
// 避免通过 postMessage 传递完整步骤数组或阻塞 `/api/telemetry`。
export async function prepareSessionScanOverlay(options = {}) {
  const store = resolveScopedTrajectoryCacheStore(options, getLocalTrajectoryCacheStore);
  if (!store) return options.cacheStore === null ? { replace: true, totals: new Map() } : undefined;
  const overlay =
    options.cacheStore === undefined && typeof store.getSessionScanOverlay === 'function'
      ? store.getSessionScanOverlay()
      : { replace: true, entries: store.listCachedTrajectoryEntries?.({ shared: true }) || [] };
  if (!overlay || (!overlay.replace && !overlay.entries.length)) return undefined;
  const totals = new Map();
  let resolver = null;
  try {
    resolver = createStepModelResolver();
  } catch {
    resolver = null;
  }
  const phase = getPricingPhaseEpoch();
  let deadline = performance.now() + 5;
  for (const [id, entry] of overlay.entries) {
    const cid = normalizeSessionUuid(id);
    if (!cid) continue;
    let summary = null;
    if (entry) {
      const chunks = cachedSessionTelemetry(entry, resolver, phase);
      for (;;) {
        const part = chunks.next();
        if (part.done) {
          summary = part.value;
          break;
        }
        if (performance.now() >= deadline) {
          await yieldMacrotask();
          deadline = performance.now() + 5;
        }
      }
    }
    totals.set(cid, summary);
    if (performance.now() >= deadline) {
      await yieldMacrotask();
      deadline = performance.now() + 5;
    }
  }
  return { replace: overlay.replace, totals };
}

function sameLedgerTelemetrySummary(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.recorded === b.recorded &&
    a.stepCount === b.stepCount &&
    a.totalTokens === b.totalTokens &&
    a.costUsd === b.costUsd &&
    a.archived === b.archived &&
    a.hasUsage === b.hasUsage
  );
}

function buildLedgerTelemetryLookup(cacheStore, warnings = null) {
  const empty = { get: () => null };
  if (!cacheStore || typeof cacheStore.listCachedTrajectoryEntries !== 'function') {
    return empty;
  }
  const sqlitePath =
    cacheStore.isSqliteBacked && !cacheStore.isLoaded?.()
      ? cacheStore.getSqliteFilePath?.() || ''
      : '';
  if (sqlitePath) {
    try {
      let resolver = null;
      try {
        resolver = createStepModelResolver();
      } catch {
        resolver = null;
      }
      const streamed = tslStreamSessionAccountingSummaries(sqlitePath, {
        resolveStepModel: resolver,
        computeStepCost,
        normalizeSessionUuid,
      });
      if (streamed) {
        return { get: (cid) => streamed.get(cid) || null };
      }
    } catch (err) {
      if (Array.isArray(warnings)) {
        warnings.push(`ledger_telemetry_stream_fallback: ${err?.message || 'stream_failed'}`);
      }
    }
  }
  let entries = [];
  try {
    entries = cacheStore.listCachedTrajectoryEntries({ shared: true });
  } catch (err) {
    if (Array.isArray(warnings)) {
      warnings.push(`ledger_telemetry_unavailable: ${err?.message || 'read_failed'}`);
    }
    return empty;
  }
  let byId = ledgerIndexMemo.get(entries);
  if (!byId) {
    byId = new Map();
    for (const [rawId, entry] of entries) {
      const cid = normalizeSessionUuid(rawId);
      if (!cid || !entry || typeof entry !== 'object') continue;
      const prev = byId.get(cid);
      if (!prev || (entry.steps?.length || 0) > (prev.steps?.length || 0)) {
        byId.set(cid, entry);
      }
    }
    ledgerIndexMemo.set(entries, byId);
  }
  const phase = getPricingPhaseEpoch();
  let resolveStepModel;
  function get(cid) {
    const entry = byId.get(cid);
    if (!entry) return null;
    if (resolveStepModel === undefined) {
      try {
        resolveStepModel = createStepModelResolver();
      } catch {
        resolveStepModel = null;
      }
    }
    const chunks = cachedSessionTelemetry(entry, resolveStepModel, phase);
    let part = chunks.next();
    while (!part.done) part = chunks.next();
    return part.value;
  }
  return { get };
}

// ---------------------------------------------------------------------------
// 四路扫描 + 账本遥测融合
// ---------------------------------------------------------------------------

function classifySessionArtifact(name, allowed) {
  const match = /^([a-f0-9-]{36})(?:\.(db|db-wal|db-shm|pb|pbtxt))?$/i.exec(name);
  if (!match) return null;
  const id = normalizeSessionUuid(match[1]);
  const kind = match[2]?.toLowerCase() || 'brain';
  return id && allowed.includes(kind) ? { id, kind } : null;
}

function readVerifiedSessionFile(dir, name) {
  const child = lstatVerifiedChild(dir, name, { expectFile: true });
  return child.ok && child.exists ? child : null;
}

function readClientSessionArtifacts(clientRoot) {
  const convCheck = resolveNoFollowPath(clientRoot, ['conversations']);
  const verifiedConvDir = convCheck.ok && convCheck.stat?.isDirectory() ? convCheck.path : '';
  const convFiles = readSessionArtifactDirectory(convCheck, {
    classify: (name) => classifySessionArtifact(name, ['db', 'db-wal', 'db-shm', 'pb']),
    read: readVerifiedSessionFile,
  });
  const brainDirs = readSessionArtifactDirectory(resolveNoFollowPath(clientRoot, ['brain']), {
    recursive: true,
    classify: (name) => classifySessionArtifact(name, ['brain']),
    read(dir, name) {
      const child = lstatVerifiedChild(dir, name, { expectDir: true });
      return child.ok && child.exists ? child : null;
    },
  });
  const annotations = readSessionArtifactDirectory(resolveNoFollowPath(clientRoot, ['annotations']), {
    classify: (name) => classifySessionArtifact(name, ['pbtxt']),
    read(dir, name) {
      const file = readVerifiedSessionFile(dir, name);
      return file ? { ...file, title: readAnnotationTitleCached(file.path, file.stat) } : null;
    },
  });

  return { verifiedConvDir, convFiles, brainDirs, annotations };
}

function scanSingleClientSessions(
  def,
  {
    geminiDir,
    rawGeminiOverride,
    backupDir,
    runningClients,
    onlineDeleteClients,
    telemetryLookup,
    artifactSnapshot,
    options,
    warnings,
  }
) {
  const clientRoot = join(geminiDir, def.dirName);
  const rootExists = existsSync(clientRoot);
  const isClientRunning = Boolean(runningClients[def.id]);
  const onlineDeleteSupported = Boolean(isClientRunning && onlineDeleteClients?.[def.id]);

  // 仅在进程枚举可信且该客户端未运行时尝试崩溃恢复
  if (rootExists && !options.skipRecovery && runningClients.checked && !isClientRunning) {
    const rec = recoverPendingCleanups(clientRoot, def, {
      geminiDir: rawGeminiOverride || geminiDir,
      backupDir,
      electronAppDataDir: options.electronAppDataDir,
      runningClients,
    });
    warnings.push(...rec.warnings);
  }

  if (!rootExists) {
    return {
      clientInfo: {
        id: def.id,
        dirName: def.dirName,
        rootPath: clientRoot,
        exists: false,
        running: isClientRunning,
        onlineDeleteSupported,
        sessionCount: 0,
        indexOnlyCount: 0,
        totalSizeBytes: 0,
      },
      sessions: [],
      migrationInfo: {
        clientInfo: {
          id: def.id,
          dirName: def.dirName,
          rootPath: clientRoot,
          exists: false,
          hasSummaryDb: false,
          canBeSource: false,
          canBeTarget: false,
          sessionCount: 0,
        },
        sessions: [],
        desktopProjects: def.id === 'desktop' ? extractDesktopProjectsFromSummaryMap(new Map()) : null,
      },
    };
  }

  const { hasSummaryDb, summaryMap, parentTableMap, sideQuestionParentMap } =
    readClientSummarySnapshot(clientRoot, def.appDataDir);
  const metadataCacheMap = readClientMetadataCache(clientRoot);
  const protectedArchives = findProtectedMigrationArchives({
    backupDir,
    geminiDir: rawGeminiOverride,
    clientId: def.id,
    clientRoot,
  });

  const protoIds = def.summaryProtoFile
    ? readSessionIndexFile(
        resolveNoFollowFile(clientRoot, [def.summaryProtoFile]),
        (bytes) => parseSummaryProtoIndexIds(bytes, { isDesktop: Boolean(def.isDesktopProto), strict: false }),
        new Set()
      )
    : new Set();

  const { verifiedConvDir, convFiles, brainDirs, annotations } =
    artifactSnapshot || readClientSessionArtifacts(clientRoot);
  const candidateIds = new Set([
    ...summaryMap.keys(),
    ...metadataCacheMap.keys(),
    ...protoIds,
    ...convFiles.keys(),
    ...brainDirs.keys(),
    ...annotations.keys(),
  ]);
  const previousRows = getSessionRowsForClient(clientRoot);
  const nextRows = new Map();
  const rawRecords = new Map();
  const prelimCandidates = [];
  let coldTitleInspectCount = 0;
  let coldMetaInspectCount = 0;
  const MAX_COLD_META_INSPECTS_PER_CLIENT = 2500;

  for (const cid of candidateIds) {
    const summary = summaryMap.get(cid) || null;
    const metaCache = metadataCacheMap.get(cid) || null;
    const dbFiles = convFiles.get(cid);
    const { db, pb, 'db-wal': wal, 'db-shm': shm } = dbFiles || {};
    const brain = brainDirs.get(cid)?.brain;
    const annotation = annotations.get(cid)?.pbtxt;
    const hasDb = Boolean(db);
    const hasPb = Boolean(pb);
    const hasBrain = Boolean(brain);
    const hasAnn = Boolean(annotation);
    const hasIndex = Boolean(summary || metaCache || protoIds.has(cid));
    if (!hasIndex && !hasDb && !hasPb && !hasBrain && !hasAnn) continue;
    const protection = protectedArchives.has(cid);

    // 仅剩跨端迁移归档保护 brain/<cid> 媒体目录、本地已无任何会话文件或索引时，属于已迁出静态附件池而非会话
    if (!hasDb && !hasPb && !hasAnn && !hasIndex && protection) {
      continue;
    }

    if (brain && !brain.info && options.deferBrainSize) options.pendingBrains?.push(brain);
    if (brain && !brain.info && !options.deferBrainSize) {
      // 复用经目录通知保留的条目之前重新校验祖先链，防止目录被替换为软链
      const verified = resolveNoFollowPath(clientRoot, ['brain', basename(brain.path)]);
      if (verified.ok && verified.stat?.isDirectory()) {
        const chunks = inspectBrainDirInfoChunks(verified.path);
        let result = chunks.next();
        while (!result.done) result = chunks.next();
        brain.info = result.value;
      }
    }
    const brainInfo = brain?.info;
    const previous = previousRows?.get(cid);
    if (
      previous &&
      previous.dbFiles === dbFiles &&
      previous.brain === brain &&
      previous.brainInfo === brainInfo &&
      previous.annotation === annotation &&
      previous.summary === summary &&
      previous.metaCache === metaCache &&
      previous.hasIndex === hasIndex &&
      previous.protection === protection
    ) {
      prelimCandidates.push(previous);
      nextRows.set(cid, previous);
      continue;
    }

    const indexOnly = hasIndex && !hasDb && !hasPb && !hasBrain && !hasAnn;

    // 精确统计磁盘体积与文件修改时间（涵盖 .db / .db-wal / .db-shm / .pb / brain/<cid> / annotations）
    const dbStat = db?.stat;
    const walStat = db && wal ? wal.stat : null;
    const hasNonEmptyWal = Number(walStat?.size || 0) > 0;
    const dbSizeBytes = db ? dbStat.size + (walStat?.size || 0) + (shm?.stat.size || 0) : 0;
    const brainSizeBytes = brainInfo?.sizeBytes || 0;
    const sizeBytes = dbSizeBytes + (pb?.stat.size || 0) + brainSizeBytes + (annotation?.stat.size || 0);
    const primaryFilePath = db?.path || pb?.path || brain?.path || annotation?.path || '';
    const fileMtimeMs = Math.max(
      dbStat?.mtimeMs || 0,
      hasNonEmptyWal ? walStat.mtimeMs : 0,
      pb?.stat.mtimeMs || 0,
      brain?.stat.mtimeMs || 0
    );
    const annTitle = annotation?.title || '';

    const summaryLastModMs = summary
      ? parseIsoMs(normalizeSqliteIsoTime(summary.last_modified_time)) || 0
      : 0;
    const cacheUpdatedMs = metaCache?.updatedAtMs || 0;
    const effectiveLastModMs =
      summaryLastModMs > 0
        ? hasNonEmptyWal
          ? Math.max(summaryLastModMs, fileMtimeMs)
          : summaryLastModMs
        : Math.max(cacheUpdatedMs, fileMtimeMs);

    const item = {
      dbFiles,
      brain,
      annotation,
      cid,
      summary,
      metaCache,
      hasDb,
      hasPb,
      hasBrain,
      hasAnn,
      hasIndex,
      indexOnly,
      protection,
      sizeBytes,
      dbSizeBytes,
      brainSizeBytes,
      primaryFilePath,
      brainInfo,
      dbStat,
      walStat,
      annTitle,
      effectiveLastModMs,
    };
    prelimCandidates.push(item);
    nextRows.set(cid, item);
  }

  // 按有效修改时间降序分配 .db 冷启动探测配额，确保最新会话始终优先解析标题与工作区
  prelimCandidates.sort((a, b) => (b.effectiveLastModMs || 0) - (a.effectiveLastModMs || 0));

  const sqliteSupported = hasBuiltinNodeSqlite();
  const migrationSessions = [];
  const MIGRATION_MAX_SESSIONS = 5000;

  for (const item of prelimCandidates) {
    if (item.emptyDb) continue;
    const {
      cid,
      summary,
      metaCache,
      hasDb,
      hasPb,
      hasBrain,
      hasAnn,
      hasIndex,
      indexOnly,
      protection,
      sizeBytes,
      dbSizeBytes,
      brainSizeBytes,
      primaryFilePath,
      brainInfo,
      dbStat,
      walStat,
      annTitle,
      effectiveLastModMs,
    } = item;

    const ledgerTelemetry = telemetryLookup.get(cid) || null;
    const tableParent = parentTableMap.get(cid);
    const questionParent = sideQuestionParentMap.get(cid);
    const cached = item.projection;
    if (
      cached &&
      sameLedgerTelemetrySummary(cached.ledgerTelemetry, ledgerTelemetry) &&
      cached.tableParent === tableParent &&
      cached.questionParent === questionParent &&
      cached.runningChecked === runningClients.checked &&
      cached.isClientRunning === isClientRunning &&
      cached.onlineDeleteSupported === onlineDeleteSupported
    ) {
      rawRecords.set(cid, { ...cached.record });
      if (cached.migration && migrationSessions.length < MIGRATION_MAX_SESSIONS) {
        migrationSessions.push({ ...cached.migration });
      }
      rememberAuthorizedProjectDir(cached.record.projectDir);
      continue;
    }

    const sumTitle = String(summary?.title || '').trim();
    const sumPreview = String(summary?.preview || '').trim();
    const cacheTitle = String(metaCache?.title || '').trim();
    const cachePreview = String(metaCache?.preview || '').trim();
    const missingAllTitles = !annTitle && !sumTitle && !cacheTitle && !sumPreview && !cachePreview;

    let dbLight = null;
    const needsDb = hasDb && sqliteSupported && (!summary || missingAllTitles);
    let completeProbe = !needsDb;
    if (needsDb) {
      const allowPromptProbe = missingAllTitles && coldTitleInspectCount < MAX_COLD_DB_INSPECTS_PER_CLIENT;
      const allowMetaProbe = !summary && coldMetaInspectCount < MAX_COLD_META_INSPECTS_PER_CLIENT;
      if (allowPromptProbe || allowMetaProbe) {
        if (allowPromptProbe) coldTitleInspectCount += 1;
        if (!summary) coldMetaInspectCount += 1;
        dbLight = inspectConversationDbLight(primaryFilePath, {
          clientRoot,
          needPromptTitle: allowPromptProbe,
          dbStat,
          walStat,
        });
        completeProbe = Boolean(dbLight && (!missingAllTitles || allowPromptProbe));
      }
    }

    // 过滤无索引、无 brain 且 steps 与 gen_metadata 均为空的空壳 .db
    if (
      hasDb &&
      !hasIndex &&
      !hasBrain &&
      !hasAnn &&
      dbLight &&
      dbLight.stepCount === 0 &&
      dbLight.genCount === 0
    ) {
      item.emptyDb = true;
      continue;
    }

    let transcriptTitle = '';
    if (missingAllTitles && brainInfo?.hasTranscript && brainInfo.transcriptPath) {
      transcriptTitle = extractFirstUserTitleFromTranscriptFile(
        brainInfo.transcriptPath,
        brainInfo.transcriptStat,
        clientRoot,
        basename(item.brain.path)
      );
    }

    const title =
      annTitle ||
      sumTitle ||
      cacheTitle ||
      sumPreview ||
      cachePreview ||
      transcriptTitle ||
      String(dbLight?.firstPromptTitle || '').trim() ||
      cid.slice(0, 8);

    const uris = summary
      ? parseWorkspaceUrisColumn(summary.workspace_uris)
      : metaCache?.workspaceUris || [];
    const workspaceUri = uris[0] || String(dbLight?.workspaceUri || '').trim();
    const { name: workspaceName, displayPath: workspacePath } = parseWorkspaceDisplayLabel(workspaceUri);
    const projectDir = resolveLocalWorkspaceProjectDir(workspaceUri);
    if (projectDir) rememberAuthorizedProjectDir(projectDir);

    const sumRel = summary?._relations || (summary ? decodeSummaryRelationsLight(summary) : null);
    const nestingDepth = Math.max(
      Number(sumRel?.nestingDepth ?? summary?.nesting_depth ?? 0),
      Number(dbLight?.nestingDepth || 0)
    );
    const isSubagent = Boolean(sumRel?.isSubagent) || isDbLightSubagent(dbLight);
    const directParentId =
      sumRel?.parentConversationId ||
      normalizeSessionUuid(tableParent) ||
      (isSubagent ? normalizeSessionUuid(questionParent) : '') ||
      normalizeSessionUuid(dbLight?.parentConversationId) ||
      '';
    const fallbackRootId =
      isSubagent && !directParentId
        ? normalizeSessionUuid(sumRel?.rootConversationId || dbLight?.rootConversationId)
        : '';
    const parentConversationId =
      directParentId || (fallbackRootId && fallbackRootId !== cid ? fallbackRootId : '');
    const isFork = isForkSession({ parentConversationId, nestingDepth, isSubagent });

    const rawStatus = String(summary?.status || '').trim();
    const killed = Boolean(Number(summary?.killed || 0));
    const notFullyIdle = Boolean(Number(summary?.not_fully_idle || 0));
    const sessionRunning =
      !killed &&
      (rawStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
        (notFullyIdle && rawStatus !== 'CASCADE_RUN_STATUS_IDLE'));

    const hasTranscript = Boolean(brainInfo?.hasTranscript);

    const deleteCap = evaluateSessionDeleteCapability({
      runningClients,
      onlineDeleteClients,
      clientId: def.id,
      sessionRunning,
      indexOnly,
    });

    const dbStepCount = summary
      ? Math.max(0, Number(summary.step_count || 0))
      : Math.max(0, Number(dbLight?.stepCount || 0));
    const projectId = String(summary?.project_id || dbLight?.projectId || '').trim();
    let migration = null;
    if (sqliteSupported && hasDb && !isSubagent && dbStepCount > 0) {
      migration = {
        cascadeId: cid,
        clientId: def.id,
        title,
        stepCount: dbStepCount,
        lastModifiedMs: effectiveLastModMs,
        workspaceUri,
        workspaceName,
        workspacePath,
        projectId,
        sizeBytes,
        dbSizeBytes,
        hasBrain,
        isRunning: sessionRunning,
      };
      if (migrationSessions.length < MIGRATION_MAX_SESSIONS) {
        migrationSessions.push({ ...migration });
      }
    }

    const record = {
      sessionId: cid,
      cascadeId: cid,
      clientId: def.id,
      title,
      preview: sumPreview || cachePreview || '',
      workspaceUri,
      workspaceName,
      workspacePath,
      projectDir,
      sizeBytes,
      dbSizeBytes,
      brainSizeBytes,
      subagentSizeBytes: 0,
      ...(hasBrain && !brainInfo ? { sizePending: true } : {}),
      ...(brainInfo?.truncated ? { sizeTruncated: true } : {}),
      lastModifiedMs: effectiveLastModMs,
      stepCount: Math.max(
        0,
        Number(summary?.step_count ?? dbLight?.stepCount ?? ledgerTelemetry?.stepCount ?? 0)
      ),
      indexOnly,
      hasDb,
      hasPb,
      hasBrain,
      hasTranscript,
      canReadMessages: Boolean(hasTranscript || hasDb),
      isSubagent,
      isFork,
      parentConversationId,
      nestingDepth,
      subagentCount: 0,
      sessionRunning,
      clientRunning: isClientRunning,
      canDelete: deleteCap.canDelete,
      deleteMode: deleteCap.deleteMode,
      deleteBlockedReason: deleteCap.deleteBlockedReason,
      protectedByMigration: Boolean(protection),
      primaryFilePath,
      telemetry: ledgerTelemetry || {
        recorded: false,
        stepCount: 0,
        totalTokens: 0,
        costUsd: 0,
        archived: false,
        hasUsage: false,
      },
    };
    rawRecords.set(cid, { ...record });
    if (completeProbe) {
      item.projection = {
        record,
        migration,
        ledgerTelemetry,
        tableParent,
        questionParent,
        runningChecked: runningClients.checked,
        isClientRunning,
        onlineDeleteSupported,
      };
    }
  }
  setSessionRowsForClient(clientRoot, nextRows);

  // 将同源有效父会话下的嵌套子代理（含多级嵌套）隐藏并累加父会话的 subagentCount 与占用存储体积（/fork 保持独立可见）
  const hiddenSubagents = new Set();
  for (const [cid, rec] of rawRecords.entries()) {
    if (!rec.isSubagent || !rec.parentConversationId) continue;
    const directParentExists = rawRecords.has(rec.parentConversationId);
    let cursor = rec.parentConversationId;
    let hops = 0;
    let rootParent = null;
    const seen = new Set([cid]);
    while (cursor && hops < 8 && !seen.has(cursor)) {
      seen.add(cursor);
      const anc = rawRecords.get(cursor);
      if (!anc) break;
      if (!anc.isSubagent) {
        rootParent = anc;
        break;
      }
      cursor = anc.parentConversationId;
      hops += 1;
    }
    if (rootParent) {
      const subBytes = Number(rec.sizeBytes || 0);
      if (rec.sizePending) rootParent.sizePending = true;
      if (rec.sizeTruncated) rootParent.sizeTruncated = true;
      rootParent.subagentCount += 1;
      rootParent.sizeBytes += subBytes;
      rootParent.dbSizeBytes += Number(rec.dbSizeBytes || 0);
      rootParent.brainSizeBytes += Number(rec.brainSizeBytes || 0);
      rootParent.subagentSizeBytes += subBytes;
      hiddenSubagents.add(cid);
    } else if (directParentExists) {
      hiddenSubagents.add(cid);
    }
  }

  for (const migItem of migrationSessions) {
    const rec = rawRecords.get(migItem.cascadeId);
    if (rec) {
      migItem.sizeBytes = Number(rec.sizeBytes || 0);
      if (rec.sizePending) migItem.sizePending = true;
      if (rec.sizeTruncated) migItem.sizeTruncated = true;
    }
  }

  let visibleCount = 0;
  let indexOnlyCount = 0;
  let totalSizeBytes = 0;
  const clientSessions = [];
  for (const [cid, rec] of rawRecords.entries()) {
    if (hiddenSubagents.has(cid)) continue;
    visibleCount += 1;
    if (rec.indexOnly) indexOnlyCount += 1;
    totalSizeBytes += Number(rec.sizeBytes || 0);
    clientSessions.push({ ...rec, telemetry: { ...rec.telemetry } });
  }

  const convExists = Boolean(verifiedConvDir);
  const migHasUsableData = convExists && (hasSummaryDb || migrationSessions.length > 0);
  const migCanBeTarget = Boolean(def.allowTarget && rootExists && convExists && hasSummaryDb);
  const migCanBeSource = Boolean(convExists && migrationSessions.length > 0);

  return {
    clientInfo: {
      id: def.id,
      dirName: def.dirName,
      rootPath: clientRoot,
      exists: true,
      running: isClientRunning,
      onlineDeleteSupported,
      sessionCount: visibleCount,
      indexOnlyCount,
      totalSizeBytes,
    },
    sessions: clientSessions,
    // 固定预览阶段的目录成员快照，等待异步附件体积测量完成时复用同一批对象引用
    artifactSnapshot: options.pendingBrains?.length
      ? {
          verifiedConvDir,
          convFiles: new Map(convFiles),
          brainDirs: new Map(brainDirs),
          annotations: new Map(annotations),
        }
      : undefined,
    migrationInfo: {
      clientInfo: {
        id: def.id,
        dirName: def.dirName,
        rootPath: clientRoot,
        exists: migHasUsableData,
        hasSummaryDb,
        canBeSource: migCanBeSource,
        canBeTarget: migCanBeTarget,
        sessionCount: migrationSessions.length,
      },
      sessions: migrationSessions,
      desktopProjects: def.id === 'desktop' ? extractDesktopProjectsFromSummaryMap(summaryMap) : null,
    },
  };
}

function finalizeLocalSessionsScan(
  clients,
  allSessions,
  runningClients,
  onlineDeleteClients,
  warnings,
  migrationParts = []
) {
  allSessions.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
  const byClientSizeBytes = {
    desktop: clients.find((c) => c.id === 'desktop')?.totalSizeBytes || 0,
    cli: clients.find((c) => c.id === 'cli')?.totalSizeBytes || 0,
    ide_legacy: clients.find((c) => c.id === 'ide_legacy')?.totalSizeBytes || 0,
  };
  const totalSizeBytes = clients.reduce((sum, client) => sum + Number(client.totalSizeBytes || 0), 0);
  const counts = {
    total: clients.reduce((sum, client) => sum + Number(client.sessionCount || 0), 0),
    indexOnly: clients.reduce((sum, client) => sum + Number(client.indexOnlyCount || 0), 0),
    totalSizeBytes,
    byClient: {
      desktop: clients.find((c) => c.id === 'desktop')?.sessionCount || 0,
      cli: clients.find((c) => c.id === 'cli')?.sessionCount || 0,
      ide_legacy: clients.find((c) => c.id === 'ide_legacy')?.sessionCount || 0,
    },
    byClientSizeBytes,
  };

  const sqliteSupported = hasBuiltinNodeSqlite();
  const migClients = [];
  const migSessionsByClient = {};
  let desktopProjects = [];
  for (const part of migrationParts) {
    if (!part?.clientInfo) continue;
    migClients.push(part.clientInfo);
    migSessionsByClient[part.clientInfo.id] = Array.isArray(part.sessions) ? part.sessions : [];
    if (part.clientInfo.id === 'desktop' && Array.isArray(part.desktopProjects)) {
      desktopProjects = part.desktopProjects;
    }
  }
  const detectedMigClients = migClients.filter((c) => c.exists);
  const hasAnyMigTarget = detectedMigClients.some((c) => c.canBeTarget);
  const migrationCatalog = {
    available: Boolean(sqliteSupported && detectedMigClients.length >= 2 && hasAnyMigTarget),
    sqliteSupported,
    clients: migClients,
    sessionsByClient: migSessionsByClient,
    desktopProjects,
  };

  return {
    ok: true,
    clients,
    runningClients,
    onlineDeleteClients: onlineDeleteClients || { desktop: false, cli: false, ide_legacy: false },
    sessions: allSessions,
    counts,
    migrationCatalog,
    warnings,
  };
}

/**
 * 扫描本机全部三个 Antigravity 客户端（Desktop / CLI / 旧版 IDE）会话，合并四路候选并融合本插件遥测账本。
 */
export function scanLocalSessions(options = {}) {
  const rawGeminiOverride = String(options.geminiDir || '').trim();
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir, rawGeminiOverride);
  const runningClients = detectRunningClients(options);
  const onlineDeleteClients = resolveSyncOnlineDeleteClients(runningClients, options);
  const warnings = [];
  if (!runningClients.checked) {
    warnings.push(`process_detection_unavailable: ${runningClients.error || 'unknown'}`);
  }
  const telemetryLookup = buildLedgerTelemetryLookup(
    resolveScopedTrajectoryCacheStore(options, getLocalTrajectoryCacheStore),
    warnings
  );
  const clients = [];
  const allSessions = [];
  const migrationParts = [];
  const ctx = {
    geminiDir,
    rawGeminiOverride,
    backupDir,
    runningClients,
    onlineDeleteClients,
    telemetryLookup,
    options,
    warnings,
  };
  for (const def of SESSION_CLIENT_DEFS) {
    const out = scanSingleClientSessions(def, ctx);
    clients.push(out.clientInfo);
    if (out.migrationInfo) migrationParts.push(out.migrationInfo);
    for (const s of out.sessions) allSessions.push(s);
  }
  return finalizeLocalSessionsScan(
    clients,
    allSessions,
    runningClients,
    onlineDeleteClients,
    warnings,
    migrationParts
  );
}

async function prepareAsyncSessionScan(options) {
  const rawGeminiOverride = String(options.geminiDir || '').trim();
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir, rawGeminiOverride);
  // 与账本加载并行发起异步进程探测，隐藏 Windows WMI/tasklist 子进程等待时间
  const runningClientsPromise = detectRunningClientsAsync(options);
  const warnings = [];
  await yieldMacrotask();
  const telemetryLookup = buildLedgerTelemetryLookup(
    options.telemetryOverlay?.replace
      ? null
      : resolveScopedTrajectoryCacheStore(options, getLocalTrajectoryCacheStore),
    warnings
  );
  const runningClients = await runningClientsPromise;
  if (!runningClients.checked) {
    warnings.push(`process_detection_unavailable: ${runningClients.error || 'unknown'}`);
  }
  const onlineDeleteClients = await detectOnlineDeleteClientsAsync(runningClients, options);
  const overlay = options.telemetryOverlay;
  const usage = overlay
    ? {
        get: (cid) => (overlay.totals.has(cid) ? overlay.totals.get(cid) : telemetryLookup.get(cid)),
      }
    : telemetryLookup;
  return {
    geminiDir,
    rawGeminiOverride,
    backupDir,
    runningClients,
    onlineDeleteClients,
    telemetryLookup: usage,
    options,
    warnings,
  };
}

/**
 * 异步非阻塞版三端扫描（专供 Worker HTTP API 使用）：异步探测运行态进程与在线删除端点，
 * 并在各客户端间让出事件循环，避免同步进程枚举或大规模本地扫描阻塞 `/api/telemetry` 与 RPC 心跳。
 */
export async function scanLocalSessionsAsync(options = {}) {
  const ctx = await prepareAsyncSessionScan(options);
  const clients = [];
  const sessions = [];
  const migration = [];
  for (const def of SESSION_CLIENT_DEFS) {
    await yieldMacrotask();
    const out = scanSingleClientSessions(def, ctx);
    clients.push(out.clientInfo);
    migration.push(out.migrationInfo);
    for (const row of out.sessions) sessions.push(row);
  }
  return finalizeLocalSessionsScan(
    clients,
    sessions,
    ctx.runningClients,
    ctx.onlineDeleteClients,
    ctx.warnings,
    migration
  );
}

const SESSION_PAGE_SIZE = 96;

/**
 * 按需拉取式三端分页流扫描生成器（供独立扫描 Worker 使用）：
 * 1. 首阶段跳过附件目录遍历，每页最多 96 条先输出会话列表预览；
 * 2. 第二阶段按 8ms 时间片协作遍历 `brain/<cid>` 附件体积并回卷子代理体积，逐页输出最终精确结果。
 */
export async function* streamSessionPages(options = {}) {
  const ctx = await prepareAsyncSessionScan(options);
  const sqliteSupported = hasBuiltinNodeSqlite();
  const clients = [];
  const migration = [];
  const pending = [];

  function* clientPages(def, out, preview) {
    const rows = out.sessions;
    const moves = out.migrationInfo.sessions;
    const projects = out.migrationInfo.desktopProjects || [];
    const migClient = out.migrationInfo.clientInfo;
    const count = Math.max(1, rows.length, moves.length, projects.length);
    for (let offset = 0; offset < count; offset += SESSION_PAGE_SIZE) {
      const end = offset + SESSION_PAGE_SIZE;
      yield {
        clientId: def.id,
        preview,
        ...(offset === 0 && migClient
          ? { migClient, migSqliteSupported: sqliteSupported }
          : {}),
        sessions: rows.slice(offset, end),
        moves: moves.slice(offset, end),
        projects: projects.slice(offset, end),
      };
    }
  }

  function finish(out) {
    clients.push(out.clientInfo);
    migration.push({ clientInfo: out.migrationInfo.clientInfo });
  }

  for (const def of SESSION_CLIENT_DEFS) {
    options.signal?.throwIfAborted();
    const pendingBrains = [];
    const out = scanSingleClientSessions(def, {
      ...ctx,
      options: { ...options, deferBrainSize: true, pendingBrains },
    });
    const needsSizes = out.sessions.some((row) => row.sizePending);
    if (needsSizes) pending.push({ def, pendingBrains, artifactSnapshot: out.artifactSnapshot });
    else finish(out);
    if (!needsSizes || options.includePreview !== false) yield* clientPages(def, out, needsSizes);
  }

  for (const { def, pendingBrains, artifactSnapshot } of pending) {
    const root = join(ctx.geminiDir, def.dirName);
    let deadline = performance.now() + 8;
    for (const brain of pendingBrains) {
      if (brain.info) continue;
      const verified = resolveNoFollowPath(root, ['brain', basename(brain.path)]);
      if (!verified.ok || !verified.stat?.isDirectory()) {
        brain.info = { sizeBytes: 0, truncated: true };
        continue;
      }
      const chunks = inspectBrainDirInfoChunks(verified.path);
      try {
        for (;;) {
          if (performance.now() >= deadline) {
            await yieldMacrotask();
            options.signal?.throwIfAborted();
            deadline = performance.now() + 8;
          }
          const result = chunks.next();
          if (result.done) {
            brain.info = result.value;
            break;
          }
        }
      } finally {
        chunks.return();
      }
    }
    const out = scanSingleClientSessions(def, {
      ...ctx,
      artifactSnapshot,
      options: { ...options, skipRecovery: true },
    });
    finish(out);
    yield* clientPages(def, out, false);
  }

  const order = (a, b) =>
    SESSION_CLIENT_DEFS.findIndex((def) => def.id === a.id) -
    SESSION_CLIENT_DEFS.findIndex((def) => def.id === b.id);
  clients.sort(order);
  migration.sort((a, b) => order(a.clientInfo, b.clientInfo));
  const catalog = finalizeLocalSessionsScan(
    clients,
    [],
    ctx.runningClients,
    ctx.onlineDeleteClients,
    ctx.warnings,
    migration
  );
  yield { done: true, catalog };
}

/**
 * 在 Sidecar 重启或消息缓存 LRU 淘汰后，按需为单个指定本地会话重新采集授权的项目目录与消息内 `file://` 路径白名单。
 *
 * @param {{ clientId: string, sessionId: string }} params
 * @param {{ geminiDir?: string }} [options={}]
 * @returns {Set<string>}
 */
export function authorizeSessionPathsForReveal({ clientId, sessionId } = {}, options = {}) {
  const def = getSessionClientDef(clientId);
  const cid = normalizeSessionUuid(sessionId);
  if (!def || !cid) return getAuthorizedRevealSnapshot();

  const geminiDir = resolveGeminiDir(options.geminiDir);
  const clientRoot = join(geminiDir, def.dirName);
  if (!existsSync(clientRoot)) return getAuthorizedRevealSnapshot();

  let workspaceUri = '';
  const sumCheck = resolveNoFollowFile(clientRoot, ['conversation_summaries.db']);
  if (sumCheck.ok && sumCheck.exists && hasBuiltinNodeSqlite()) {
    try {
      withReadOnlySqliteDb(sumCheck.path, (db) => {
        const row = db
          .prepare('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
          .get(cid);
        const uris = parseWorkspaceUrisColumn(row?.workspace_uris);
        if (uris.length > 0) workspaceUri = uris[0];
      });
    } catch {
      // ignore
    }
  }
  if (!workspaceUri) {
    const metaCache = readClientMetadataCache(clientRoot).get(cid);
    if (metaCache?.workspaceUris?.length) {
      workspaceUri = metaCache.workspaceUris[0];
    }
  }
  if (!workspaceUri) {
    const dbCheck = resolveNoFollowFile(clientRoot, ['conversations', `${cid}.db`]);
    if (dbCheck.ok && dbCheck.exists && hasBuiltinNodeSqlite()) {
      const dbLight = inspectConversationDbLight(dbCheck.path, { needPromptTitle: false });
      if (dbLight?.workspaceUri) workspaceUri = dbLight.workspaceUri;
    }
  }
  const projectDir = resolveLocalWorkspaceProjectDir(workspaceUri);
  if (projectDir) rememberAuthorizedProjectDir(projectDir);

  return getAuthorizedRevealSnapshot();
}

// ---------------------------------------------------------------------------
// 清理影响面预览、双通道删除编排与账本补扫
// ---------------------------------------------------------------------------
