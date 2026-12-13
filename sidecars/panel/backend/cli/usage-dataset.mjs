/**
 * @fileoverview 只读多源 CLI 历史会话与用量数据集加载器 (`usage-dataset.mjs`)。
 *
 * 复用本插件既有单一事实来源（绝不额外维护平行状态栏增量 JSON 账本）：
 * 1. 只读短连接读取永久 SQLite 账本（`trajectory_store.sqlite`）及旧版缓存回退（`trajectory_usage_cache.json`），
 *    通过 `buildSlimStepFromAccounting` 直接还原全部历史会话（含跨端 App / IDE / CLI 与已删除归档统计）；
 * 2. 读取各产品目录 `conversation_summaries.db`、`annotations/*.pbtxt` 与 `.deep_stats_cache.json`，
 *    并对当前会话及窗口内未入账/更新的本地 `.db`（及 `.pb` + `transcript.jsonl`）执行受控增量覆盖，
 *    确保纯无头 CLI 服务器（未运行桌面 Sidecar）也能实时查看准确历史与当前步骤明细。
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DATA_DIR } from '../core/environment.mjs';
import { normalizeCachedStep, parseIsoMs } from '../metrics/measurement.mjs';
import { inferCompactionStepModels } from '../metrics/model-evidence.mjs';
import { extractModelSteps } from '../metrics/model-steps.mjs';
import { normalizeFullSettings } from '../settings/schema.mjs';
import { loadExternalDeepStatsCache } from '../sources/external-stats.mjs';
import {
  buildTranscriptFallbackTrajectory,
  resolveTranscriptPathInLogsDir,
} from '../sources/transcript-fallback.mjs';
import { loadJson } from '../storage/cache/json-files.mjs';
import { buildSlimStepFromAccounting, mergeStepFromStorage } from '../storage/ledger/codec.mjs';
import {
  computeSqliteWalSig,
  hasBuiltinNodeSqlite,
  isSqliteDbReadyForRead,
  withReadOnlySqliteDb,
} from '../storage/sqlite/client.mjs';
import { readLocalSqliteParentLink } from '../storage/sqlite/native-live.mjs';
import {
  readAnnotationTitleForCascade,
  readLocalSummarySnapshot,
} from '../storage/sqlite/native-summary.mjs';
import { readLocalSqliteTrajectory } from '../storage/sqlite/native-trajectory.mjs';
import { getStartOfLocalOffsetDaysMs, resolveTimeWindow } from '../usage/calculation.mjs';
import { resolveCandidateDataDirs } from './install.mjs';

const CLI_USAGE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLI_USAGE_DEFAULT_MAX_LIVE_DB_SCANS = 64;
const CLI_USAGE_MAX_SUBAGENT_REFRESH = 16;

const CLI_USAGE_PRODUCT_SPECS = Object.freeze([
  { dirName: 'antigravity-cli', appSource: 'cli' },
  { dirName: 'antigravity', appSource: 'standalone' },
  { dirName: 'antigravity-ide', appSource: 'ide' },
  { dirName: 'antigravity-idea', appSource: 'ide' },
]);

export function normalizeCliUsageSourceFilter(raw) {
  const s = String(raw || 'all').trim().toLowerCase();
  if (s === 'cli' || s === 'agy') return 'cli';
  if (s === 'app' || s === 'desktop' || s === 'standalone') return 'standalone';
  if (s === 'ide') return 'ide';
  if (s === 'ssh') return 'ssh';
  return 'all';
}

export function normalizeCliUsageAppSourceKey(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return 'standalone';
  if (s === 'cli' || s === 'antigravity-cli' || /(?:^|[\\/])antigravity-cli(?:[\\/]|$)/.test(s)) {
    return 'cli';
  }
  if (
    s === 'ide' ||
    s === 'antigravity-ide' ||
    s === 'antigravity-idea' ||
    /(?:^|[\\/])antigravity-ide(?:a)?(?:[\\/]|$)/.test(s)
  ) {
    return 'ide';
  }
  if (s === 'ssh') return 'ssh';
  return 'standalone';
}

function cliUsageLoadFreshestJson(dirs, fileName, tsSelector = null) {
  let best = null;
  let bestScore = -1;
  for (const dir of dirs) {
    const full = join(dir, fileName);
    if (!existsSync(full)) continue;
    const parsed = loadJson(full, null);
    if (!parsed || typeof parsed !== 'object') continue;
    let score = 0;
    if (typeof tsSelector === 'function') {
      const explicitTs = Number(tsSelector(parsed));
      if (Number.isFinite(explicitTs) && explicitTs > 0) {
        score = explicitTs;
      }
    }
    if (score <= 0) {
      try {
        score = Number(statSync(full).mtimeMs || 0);
      } catch {
        score = 0;
      }
    }
    if (!best || score > bestScore) {
      best = parsed;
      bestScore = score;
    }
  }
  return best;
}

function cliUsageLatestStepMs(steps) {
  let maxMs = 0;
  if (!Array.isArray(steps)) return 0;
  for (let i = 0; i < steps.length; i += 1) {
    const t = Number(steps[i]?.createdAtMs || 0);
    if (t > maxMs) maxMs = t;
  }
  return maxMs;
}

function cliUsageMergeConversationEntry(map, cidLower, nextEntry) {
  if (!cidLower || !nextEntry || typeof nextEntry !== 'object') return;
  const prev = map.get(cidLower);
  if (!prev) {
    map.set(cidLower, nextEntry);
    return;
  }
  const prevLen = Array.isArray(prev.steps) ? prev.steps.length : 0;
  const nextLen = Array.isArray(nextEntry.steps) ? nextEntry.steps.length : 0;
  const prevMod = Number(prev.lastModifiedMs || 0);
  const nextMod = Number(nextEntry.lastModifiedMs || 0);

  if (nextLen > prevLen || (nextLen === prevLen && nextMod > prevMod)) {
    map.set(cidLower, {
      ...prev,
      ...nextEntry,
      title: nextEntry.title || prev.title || '',
      workspaceUri: nextEntry.workspaceUri || prev.workspaceUri || '',
      parentConversationId: nextEntry.parentConversationId || prev.parentConversationId || '',
      rootConversationId: nextEntry.rootConversationId || prev.rootConversationId || '',
      hasSubagentSpec: Boolean(nextEntry.hasSubagentSpec || prev.hasSubagentSpec),
      accountName: nextEntry.accountName || prev.accountName || '',
      appSource: nextEntry.appSource || prev.appSource || 'standalone',
      archived: nextEntry.archived === true && prev.archived !== false,
      ledgerDbPath: nextEntry.ledgerDbPath || prev.ledgerDbPath || '',
      _ledgerSyncedMs: Math.max(
        Number(prev._ledgerSyncedMs || 0),
        Number(nextEntry._ledgerSyncedMs || 0)
      ),
    });
  } else {
    if (!prev.title && nextEntry.title) prev.title = nextEntry.title;
    if (!prev.workspaceUri && nextEntry.workspaceUri) prev.workspaceUri = nextEntry.workspaceUri;
    if (!prev.parentConversationId && nextEntry.parentConversationId) {
      prev.parentConversationId = nextEntry.parentConversationId;
    }
    if (!prev.rootConversationId && nextEntry.rootConversationId) {
      prev.rootConversationId = nextEntry.rootConversationId;
    }
    if (!prev.hasSubagentSpec && nextEntry.hasSubagentSpec) {
      prev.hasSubagentSpec = true;
    }
    if (!prev.accountName && nextEntry.accountName) prev.accountName = nextEntry.accountName;
    if (
      prev.appSource === 'standalone' &&
      nextEntry.appSource &&
      nextEntry.appSource !== 'standalone'
    ) {
      prev.appSource = nextEntry.appSource;
    }
    if (prev.archived === true && nextEntry.archived === false) prev.archived = false;
    if (nextMod > prevMod) prev.lastModifiedMs = nextMod;
  }
}

const CLI_LEDGER_MEMO_MAX = 6;
const cliLedgerSqliteMemo = new Map();
const CLI_LEDGER_STEP_CHUNK = 1024;

function cliUsageReadLedgerEntries(candidateDirs, entriesMap) {
  const canSqlite = hasBuiltinNodeSqlite();
  let ledgerFilesRead = 0;

  for (const dir of candidateDirs) {
    const sqlitePath = join(dir, 'trajectory_store.sqlite');
    let readFromSqlite = false;

    if (canSqlite && existsSync(sqlitePath) && isSqliteDbReadyForRead(sqlitePath)) {
      try {
        const fileSig = computeSqliteWalSig(sqlitePath)?.sig || '';
        const memo = fileSig ? cliLedgerSqliteMemo.get(sqlitePath) : null;
        let cachedItems = memo && memo.fileSig === fileSig ? memo.items : null;
        if (!cachedItems) {
          cachedItems = [];
          withReadOnlySqliteDb(sqlitePath, (db) => {
            const convRows = db
              .prepare(
                'SELECT cascade_id, lower_id, is_archived, step_count, updated_at_ms, meta_json FROM conversations'
              )
              .all();

            const byRawId = new Map();
            for (const row of convRows || []) {
              const rawId = String(row?.cascade_id || '').trim();
              const lower = String(row?.lower_id || rawId).trim().toLowerCase();
              if (!lower) continue;
              let meta = {};
              try {
                meta = JSON.parse(row.meta_json) || {};
              } catch {
                meta = {};
              }
              const metaModMs = Math.max(
                parseIsoMs(meta.lastModifiedTime),
                Number(meta.lastModifiedMs || 0)
              );
              const item = {
                cascadeId: lower,
                dbCascadeId: rawId || lower,
                ledgerDbPath: sqlitePath,
                title: String(meta.title || meta.swarmMeta?.title || '').trim(),
                appSource: normalizeCliUsageAppSourceKey(meta.appSource),
                accountName: String(meta.accountName || '').trim(),
                workspaceUri: String(meta.workspaceUri || '').trim(),
                parentConversationId: String(meta.parentConversationId || '').trim().toLowerCase(),
                rootConversationId: String(meta.rootConversationId || '').trim().toLowerCase(),
                hasSubagentSpec: Boolean(meta.subagentSpec),
                archived: Boolean(row.is_archived || meta.archived),
                lastModifiedMs: metaModMs,
                _rowUpdatedAtMs: Number(row.updated_at_ms || 0),
                _fromColdLedger: true,
                steps: [],
              };
              byRawId.set(rawId, item);
            }

            const firstStepStmt = db.prepare(
              'SELECT cascade_id, pos, accounting_json FROM steps ORDER BY cascade_id ASC, pos ASC LIMIT ?'
            );
            const nextStepStmt = db.prepare(
              'SELECT cascade_id, pos, accounting_json FROM steps WHERE (cascade_id, pos) > (?, ?) ORDER BY cascade_id ASC, pos ASC LIMIT ?'
            );
            const arrayRows = typeof firstStepStmt.setReturnArrays === 'function';
            if (arrayRows) {
              firstStepStmt.setReturnArrays(true);
              nextStepStmt.setReturnArrays(true);
            }
            let lastCid = null;
            let lastTarget = null;
            let chunk = firstStepStmt.all(CLI_LEDGER_STEP_CHUNK);
            while (chunk.length > 0) {
              for (let i = 0; i < chunk.length; i += 1) {
                const sRow = chunk[i];
                const rawCid = arrayRows ? sRow[0] : sRow.cascade_id;
                if (rawCid !== lastCid) {
                  lastCid = rawCid;
                  lastTarget = byRawId.get(rawCid) || null;
                }
                if (!lastTarget) continue;
                try {
                  const acc = JSON.parse(arrayRows ? sRow[2] : sRow.accounting_json);
                  lastTarget.steps.push(buildSlimStepFromAccounting(acc));
                } catch {
                  // 忽略损坏单步
                }
              }
              if (chunk.length < CLI_LEDGER_STEP_CHUNK) break;
              const tail = chunk[chunk.length - 1];
              chunk = nextStepStmt.all(
                arrayRows ? tail[0] : tail.cascade_id,
                arrayRows ? tail[1] : tail.pos,
                CLI_LEDGER_STEP_CHUNK
              );
            }

            for (const item of byRawId.values()) {
              const stepMaxMs = cliUsageLatestStepMs(item.steps);
              if (stepMaxMs > item.lastModifiedMs) {
                item.lastModifiedMs = stepMaxMs;
              }
              if (!(item.lastModifiedMs > 0) && item._rowUpdatedAtMs > 0) {
                item.lastModifiedMs = item._rowUpdatedAtMs;
              }
              item._ledgerSyncedMs = item.lastModifiedMs;
              delete item._rowUpdatedAtMs;
              cachedItems.push(item);
            }
          });
          if (fileSig) {
            cliLedgerSqliteMemo.delete(sqlitePath);
            if (cliLedgerSqliteMemo.size >= CLI_LEDGER_MEMO_MAX) {
              cliLedgerSqliteMemo.delete(cliLedgerSqliteMemo.keys().next().value);
            }
            cliLedgerSqliteMemo.set(sqlitePath, { fileSig, items: cachedItems });
          }
        }
        for (let i = 0; i < cachedItems.length; i += 1) {
          const item = cachedItems[i];
          cliUsageMergeConversationEntry(entriesMap, item.cascadeId, { ...item });
        }
        readFromSqlite = true;
        ledgerFilesRead += 1;
      } catch {
        // SQLite 不可读时允许回退至同目录旧版 JSON 缓存
      }
    }

    if (!readFromSqlite) {
      const legacyJsonPath = join(dir, 'trajectory_usage_cache.json');
      if (!existsSync(legacyJsonPath)) continue;
      const rawJson = loadJson(legacyJsonPath, null);
      if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) continue;
      ledgerFilesRead += 1;
      for (const [rawId, rawEntry] of Object.entries(rawJson)) {
        const lower = String(rawId || '').trim().toLowerCase();
        if (!lower || !rawEntry || typeof rawEntry !== 'object') continue;
        const rawSteps = Array.isArray(rawEntry.steps) ? rawEntry.steps : [];
        const steps = inferCompactionStepModels(
          rawSteps
            .filter((s) => s && typeof s === 'object')
            .map((s) => normalizeCachedStep(s))
            .filter(Boolean)
        );
        const lastModifiedMs = Math.max(
          parseIsoMs(rawEntry.lastModifiedTime),
          Number(rawEntry.lastModifiedMs || 0),
          cliUsageLatestStepMs(steps)
        );
        cliUsageMergeConversationEntry(entriesMap, lower, {
          cascadeId: lower,
          title: String(rawEntry.title || rawEntry.swarmMeta?.title || '').trim(),
          appSource: normalizeCliUsageAppSourceKey(rawEntry.appSource),
          accountName: String(rawEntry.accountName || '').trim(),
          workspaceUri: String(rawEntry.workspaceUri || '').trim(),
          parentConversationId: String(rawEntry.parentConversationId || '').trim().toLowerCase(),
          rootConversationId: String(rawEntry.rootConversationId || '').trim().toLowerCase(),
          hasSubagentSpec: Boolean(rawEntry.subagentSpec),
          archived: Boolean(rawEntry.archived),
          lastModifiedMs,
          _ledgerSyncedMs: lastModifiedMs,
          _fromColdLedger: false,
          steps,
        });
      }
    }
  }

  return ledgerFilesRead;
}

function cliUsageHydrateLedgerSteps(entry) {
  if (!entry || !entry._fromColdLedger || !entry.ledgerDbPath || !existsSync(entry.ledgerDbPath)) {
    return entry?.steps || [];
  }
  if (!hasBuiltinNodeSqlite() || !isSqliteDbReadyForRead(entry.ledgerDbPath)) {
    return entry.steps || [];
  }
  try {
    const dbCid = entry.dbCascadeId || entry.cascadeId;
    const rows = withReadOnlySqliteDb(entry.ledgerDbPath, (db) =>
      db
        .prepare(
          'SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ? ORDER BY pos ASC'
        )
        .all(dbCid)
    );
    if (!Array.isArray(rows) || rows.length === 0) {
      return entry.steps || [];
    }
    return rows.map((row, idx) => {
      let acc = null;
      let det = null;
      try {
        acc = JSON.parse(row.accounting_json);
      } catch {
        acc = entry.steps?.[idx] || {};
      }
      if (row.detail_json) {
        try {
          det = JSON.parse(row.detail_json);
        } catch {
          det = null;
        }
      }
      return mergeStepFromStorage(acc, det);
    });
  } catch {
    return entry.steps || [];
  }
}

function cliUsageReadExternalDeepStats(productRoots, entriesMap) {
  const candidateFiles = productRoots.map(({ root }) =>
    join(root, 'brain', '.deep_stats_cache.json')
  );
  const loaded = loadExternalDeepStatsCache({ candidates: candidateFiles });
  for (const rawEntry of loaded.values()) {
    const lower = String(rawEntry?.cascadeId || '').trim().toLowerCase();
    if (!lower || !Array.isArray(rawEntry.steps) || rawEntry.steps.length === 0) continue;
    const steps = inferCompactionStepModels(
      rawEntry.steps
        .filter((s) => s && typeof s === 'object')
        .map((s) => normalizeCachedStep(s))
        .filter(Boolean)
    );
    const lastModifiedMs = Math.max(
      Number(rawEntry.lastModifiedMs || 0),
      cliUsageLatestStepMs(steps)
    );
    // 外部统计缓存可补充归档步骤，归档状态与脱敏标题沿用账本。
    const archived = entriesMap.get(lower)?.archived === true;
    cliUsageMergeConversationEntry(entriesMap, lower, {
      cascadeId: lower,
      title: archived ? '' : String(rawEntry.title || '').trim(),
      appSource: normalizeCliUsageAppSourceKey(rawEntry.appSource),
      accountName: String(rawEntry.accountName || '').trim(),
      workspaceUri: String(rawEntry.workspaceUri || '').trim(),
      parentConversationId: String(rawEntry.parentConversationId || '').trim().toLowerCase(),
      rootConversationId: String(rawEntry.rootConversationId || '').trim().toLowerCase(),
      archived,
      lastModifiedMs,
      _ledgerSyncedMs: lastModifiedMs,
      _fromColdLedger: false,
      steps,
    });
  }
}

function cliUsageReadSingleLocalConversation(cidLower, productRoots, summariesMap, annotationDirs) {
  if (!cidLower) return null;
  const summary = summariesMap.get(cidLower) || null;
  const canSqlite = hasBuiltinNodeSqlite();

  for (const { appSource, convDir, brainDir } of productRoots) {
    const dbPath = join(convDir, `${cidLower}.db`);
    const pbPath = join(convDir, `${cidLower}.pb`);
    const hasDb = existsSync(dbPath);
    const hasPb = existsSync(pbPath);
    const transcriptPath = resolveTranscriptPathInLogsDir(
      join(brainDir, cidLower, '.system_generated', 'logs')
    );

    if (!hasDb && !hasPb && !transcriptPath) continue;

    let traj = null;
    if (hasDb && canSqlite && isSqliteDbReadyForRead(dbPath)) {
      try {
        traj = readLocalSqliteTrajectory(dbPath, {
          cascadeId: cidLower,
          isRunning: summary?.status === 'CASCADE_RUN_STATUS_RUNNING',
        });
      } catch {
        traj = null;
      }
    }
    if ((!traj || !Array.isArray(traj.steps) || traj.steps.length === 0) && transcriptPath) {
      try {
        traj = buildTranscriptFallbackTrajectory(transcriptPath, cidLower);
      } catch {
        traj = null;
      }
    }
    if (!traj || !Array.isArray(traj.steps) || traj.steps.length === 0) continue;

    const modelSteps = extractModelSteps(traj.steps, traj.generatorMetadata || [], {
      executorMetadatas: traj.executorMetadatas || traj.trajectory?.executorMetadatas || [],
    });
    const normalizedSteps = inferCompactionStepModels(modelSteps);

    // 复用 computeSqliteWalSig 计算有效库时间戳，严格忽略 0 字节空 .db-wal 避免污染旧会话排序
    let fileMtimeMs = hasDb ? Number(computeSqliteWalSig(dbPath).mtimeMs || 0) : 0;
    for (const candidate of [pbPath, transcriptPath]) {
      if (!candidate) continue;
      try {
        const st = statSync(candidate, { throwIfNoEntry: false });
        if (st && Number(st.mtimeMs || 0) > fileMtimeMs) {
          fileMtimeMs = Number(st.mtimeMs || 0);
        }
      } catch {
        // 忽略 stat 异常
      }
    }

    const annTitle = readAnnotationTitleForCascade(cidLower, annotationDirs);
    const title = String(annTitle || summary?.title || traj.title || '').trim();

    return {
      cascadeId: cidLower,
      title,
      appSource: normalizeCliUsageAppSourceKey(appSource || summary?.appDataDir),
      accountName: '',
      workspaceUri: String(summary?.workspaceUri || '').trim(),
      parentConversationId: String(
        traj.parentConversationId || summary?.parentConversationId || ''
      )
        .trim()
        .toLowerCase(),
      rootConversationId: String(
        traj.rootConversationId || summary?.rootConversationId || ''
      )
        .trim()
        .toLowerCase(),
      archived: false,
      lastModifiedMs: Math.max(
        Number(summary?.lastModifiedMs || 0),
        fileMtimeMs,
        cliUsageLatestStepMs(normalizedSteps)
      ),
      _fromColdLedger: false,
      steps: normalizedSteps,
    };
  }
  return null;
}

function cliUsageResolveTargetCid(rawTarget, entriesMap, summariesMap, productRoots) {
  const clean = String(rawTarget || '').trim().toLowerCase();
  if (!clean) return '';
  if (CLI_USAGE_UUID_RE.test(clean)) return clean;

  // 支持按短前缀（例如前 8 位）定位会话
  const matches = [];
  const seen = new Set();
  for (const [cid, entry] of entriesMap.entries()) {
    if (cid.startsWith(clean)) {
      seen.add(cid);
      matches.push({ cid, lastModifiedMs: Number(entry?.lastModifiedMs || 0) });
    }
  }
  for (const [cid, summary] of summariesMap.entries()) {
    if (!seen.has(cid) && cid.startsWith(clean)) {
      seen.add(cid);
      matches.push({ cid, lastModifiedMs: Number(summary?.lastModifiedMs || 0) });
    }
  }
  if (matches.length > 0) {
    matches.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
    return matches[0].cid;
  }

  for (const { convDir } of productRoots) {
    if (!existsSync(convDir)) continue;
    try {
      for (const name of readdirSync(convDir)) {
        if (!name.endsWith('.db') && !name.endsWith('.pb')) continue;
        const cid = name.slice(0, -3).toLowerCase();
        if (cid.startsWith(clean)) return cid;
      }
    } catch {
      // 忽略目录列举异常
    }
  }
  return '';
}

/**
 * 只读加载多源本地历史会话、配置、汇率缓存与配额快照数据集。
 *
 * @param {{
 *   geminiBase?: string,
 *   dataDir?: string,
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   conversationId?: string,
 *   range?: string,
 *   source?: string,
 *   view?: string,
 *   includeDeleted?: boolean,
 *   nowMs?: number,
 *   maxLiveDbScans?: number,
 *   snapshotOnly?: boolean,
 * }} [options={}]
 */
export function loadCliUsageDataset({
  geminiBase = '',
  dataDir = '',
  env = process.env,
  homeDir = homedir(),
  conversationId = '',
  range = '7d',
  source = 'all',
  view = 'overview',
  includeDeleted = false,
  nowMs = Date.now(),
  maxLiveDbScans = CLI_USAGE_DEFAULT_MAX_LIVE_DB_SCANS,
  snapshotOnly = false,
} = {}) {
  const effectiveGeminiBase =
    String(geminiBase || '').trim() ||
    String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() ||
    join(homeDir, '.gemini');

  const candidateDataDirs = resolveCandidateDataDirs({
    env,
    homeDir,
    defaultDataDir: dataDir || DATA_DIR,
  });

  const rawSettings = cliUsageLoadFreshestJson(candidateDataDirs, 'settings.json') || {};
  const settings = normalizeFullSettings(rawSettings);
  const snapshot = cliUsageLoadFreshestJson(
    candidateDataDirs,
    'cli-status-snapshot.json',
    (o) => o?.updatedAtMs
  );
  if (snapshotOnly) return { nowMs, settings, snapshot };

  const fxStatus =
    cliUsageLoadFreshestJson(candidateDataDirs, 'fx_rates_cache.json', (o) => o?.fetchedAtMs) ||
    null;

  const productRoots = CLI_USAGE_PRODUCT_SPECS.map(({ dirName, appSource }) => {
    const root = join(effectiveGeminiBase, dirName);
    return {
      root,
      appSource,
      convDir: join(root, 'conversations'),
      brainDir: join(root, 'brain'),
      annotationDir: join(root, 'annotations'),
    };
  });
  const existingRoots = productRoots.filter((r) => existsSync(r.root));
  const annotationDirs = existingRoots.map((r) => r.annotationDir).filter((d) => existsSync(d));

  const entriesMap = new Map();
  const ledgerFilesRead = cliUsageReadLedgerEntries(candidateDataDirs, entriesMap);
  cliUsageReadExternalDeepStats(existingRoots, entriesMap);

  const summarySnapshot =
    existingRoots.length > 0
      ? readLocalSummarySnapshot(existingRoots.map((r) => r.root))
      : { available: false, byId: new Map(), sideQuestionParents: {} };
  const summariesMap = summarySnapshot.byId instanceof Map ? summarySnapshot.byId : new Map();
  const sideQuestionParents =
    summarySnapshot.sideQuestionParents && typeof summarySnapshot.sideQuestionParents === 'object'
      ? summarySnapshot.sideQuestionParents
      : {};

  // 将摘要中的真实标题、工作区和父子归属回填到账本条目（不覆盖已脱敏的 archived 标题，也不提前篡改 `_ledgerSyncedMs` 基线）
  for (const [cidLower, summary] of summariesMap.entries()) {
    const sqInfo = sideQuestionParents[cidLower];
    if (sqInfo?.parentConversationId && !summary.parentConversationId) {
      summary.parentConversationId = String(sqInfo.parentConversationId).trim().toLowerCase();
    }
    const existing = entriesMap.get(cidLower);
    if (!existing) continue;
    if (!existing.archived) {
      const isStandaloneForkRoot =
        !summary.isSideQuestion &&
        Boolean(summary.forkParentConversationId) &&
        !summary.parentConversationId &&
        !(summary.rootConversationId && summary.rootConversationId !== cidLower) &&
        !summary.subagentSpec &&
        !sqInfo?.parentConversationId &&
        !existing.hasSubagentSpec;
      if (isStandaloneForkRoot) {
        existing.parentConversationId = '';
        existing.rootConversationId = '';
      }
      if (summary.title) existing.title = summary.title;
      if (summary.workspaceUri && !existing.workspaceUri) {
        existing.workspaceUri = summary.workspaceUri;
      }
      if (summary.parentConversationId && !existing.parentConversationId) {
        existing.parentConversationId = summary.parentConversationId;
      }
      if (summary.rootConversationId && !existing.rootConversationId) {
        existing.rootConversationId = summary.rootConversationId;
      }
      if (summary.lastModifiedMs > existing.lastModifiedMs) {
        existing.lastModifiedMs = summary.lastModifiedMs;
      }
    }
  }
  for (const [sqLower, sqInfo] of Object.entries(sideQuestionParents)) {
    const parentId = String(sqInfo?.parentConversationId || '').trim().toLowerCase();
    if (!parentId) continue;
    const existing = entriesMap.get(sqLower);
    if (existing && !existing.parentConversationId && !existing.rootConversationId) {
      existing.parentConversationId = parentId;
    }
  }

  // 解析并强制刷新目标会话（及其根会话与直接子代理），保证当前对话统计零延迟；
  // 若调用方显式指定了不存在的 conversationId/前缀，保留原请求标识而非静默回退到无关最近会话。
  const rawRequestedCid = String(conversationId || '').trim().toLowerCase();
  let resolvedTargetCid = cliUsageResolveTargetCid(
    rawRequestedCid,
    entriesMap,
    summariesMap,
    existingRoots
  );
  if (resolvedTargetCid) {
    const visitedParents = new Set([resolvedTargetCid]);
    while (visitedParents.size < 8) {
      let nextParent = '';
      if (hasBuiltinNodeSqlite()) {
        for (const { convDir } of existingRoots) {
          const targetDb = join(convDir, `${resolvedTargetCid}.db`);
          if (!existsSync(targetDb) || !isSqliteDbReadyForRead(targetDb)) continue;
          const parentLink = readLocalSqliteParentLink(targetDb);
          if (parentLink?.rootConversationId || parentLink?.parentConversationId) {
            nextParent = String(
              parentLink.rootConversationId || parentLink.parentConversationId
            )
              .trim()
              .toLowerCase();
            break;
          }
        }
      }
      if (!nextParent) {
        nextParent = String(
          summariesMap.get(resolvedTargetCid)?.rootConversationId ||
            summariesMap.get(resolvedTargetCid)?.parentConversationId ||
            sideQuestionParents[resolvedTargetCid]?.parentConversationId ||
            entriesMap.get(resolvedTargetCid)?.rootConversationId ||
            entriesMap.get(resolvedTargetCid)?.parentConversationId ||
            ''
        )
          .trim()
          .toLowerCase();
      }
      if (!nextParent || visitedParents.has(nextParent)) break;
      visitedParents.add(nextParent);
      resolvedTargetCid = nextParent;
    }

    const freshTarget = cliUsageReadSingleLocalConversation(
      resolvedTargetCid,
      existingRoots,
      summariesMap,
      annotationDirs
    );
    if (freshTarget) {
      cliUsageMergeConversationEntry(entriesMap, resolvedTargetCid, freshTarget);
    }

    // 同步刷新隶属当前根会话的子代理 / 旁路提问（上限 16 个）
    let subRefreshed = 0;
    for (const [cidLower, summary] of summariesMap.entries()) {
      if (subRefreshed >= CLI_USAGE_MAX_SUBAGENT_REFRESH) break;
      const parentId =
        summary.rootConversationId ||
        summary.parentConversationId ||
        sideQuestionParents[cidLower]?.parentConversationId ||
        '';
      if (!parentId || parentId !== resolvedTargetCid) continue;
      const freshSub = cliUsageReadSingleLocalConversation(
        cidLower,
        existingRoots,
        summariesMap,
        annotationDirs
      );
      if (freshSub) {
        cliUsageMergeConversationEntry(entriesMap, cidLower, freshSub);
        subRefreshed += 1;
      }
    }
  }

  // 对缺失于永久账本、处于运行中或磁盘更新于账本基线时间的近期本地会话执行有界增量读取（无头 CLI 零守护场景关键兜底）
  const liveCandidates = [];
  const seenCandidateIds = new Set();
  if (resolvedTargetCid) seenCandidateIds.add(resolvedTargetCid);

  for (const [cidLower, summary] of summariesMap.entries()) {
    if (seenCandidateIds.has(cidLower)) continue;
    seenCandidateIds.add(cidLower);
    liveCandidates.push({
      cid: cidLower,
      lastModifiedMs: Number(summary.lastModifiedMs || 0),
      isRunning: summary.status === 'CASCADE_RUN_STATUS_RUNNING',
    });
  }

  // 即使不存在 conversation_summaries.db，也直接扫描各产品 conversations 目录下的 .db（含有效 WAL）与 .pb
  for (const { convDir } of existingRoots) {
    if (!existsSync(convDir)) continue;
    try {
      for (const name of readdirSync(convDir)) {
        const isDb = name.endsWith('.db');
        const isPb = !isDb && name.endsWith('.pb');
        if (!isDb && !isPb) continue;
        const cid = name.slice(0, -3).toLowerCase();
        if (!CLI_USAGE_UUID_RE.test(cid) || seenCandidateIds.has(cid)) continue;
        seenCandidateIds.add(cid);
        const full = join(convDir, name);
        let mtimeMs = 0;
        if (isDb) {
          mtimeMs = Number(computeSqliteWalSig(full).mtimeMs || 0);
        } else {
          try {
            mtimeMs = Number(statSync(full).mtimeMs || 0);
          } catch {
            mtimeMs = 0;
          }
        }
        liveCandidates.push({ cid, lastModifiedMs: mtimeMs, isRunning: false });
      }
    } catch {
      // 忽略目录列举异常
    }
  }

  liveCandidates.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
  const rangeKey = String(range || '7d').trim().toLowerCase();
  const allowedRange =
    rangeKey === 'today' ||
    rangeKey === '5h' ||
    rangeKey === '24h' ||
    rangeKey === '7d' ||
    rangeKey === '14d' ||
    rangeKey === '30d'
      ? rangeKey
      : 'all';
  const selectedWin = resolveTimeWindow(allowedRange, 0, 0, nowMs);
  const scanCutoffMs =
    view === 'overview'
      ? getStartOfLocalOffsetDaysMs(nowMs, 31)
      : selectedWin.startMs > 0
        ? Math.max(0, selectedWin.startMs - 86_400_000)
        : 0;

  let liveScannedCount = 0;
  let liveScanTruncated = false;
  const maxScans = Math.max(
    0,
    Math.floor(Number(maxLiveDbScans) || CLI_USAGE_DEFAULT_MAX_LIVE_DB_SCANS)
  );

  for (const cand of liveCandidates) {
    const existing = entriesMap.get(cand.cid);
    const syncedBaselineMs = existing
      ? Number(existing._ledgerSyncedMs ?? existing.lastModifiedMs ?? 0)
      : 0;
    const needsRead =
      !existing ||
      cand.isRunning ||
      (cand.lastModifiedMs > 0 && cand.lastModifiedMs > syncedBaselineMs + 2000);
    if (!needsRead) continue;
    if (scanCutoffMs > 0 && cand.lastModifiedMs > 0 && cand.lastModifiedMs < scanCutoffMs) {
      continue;
    }
    if (liveScannedCount >= maxScans) {
      liveScanTruncated = true;
      break;
    }
    const fresh = cliUsageReadSingleLocalConversation(
      cand.cid,
      existingRoots,
      summariesMap,
      annotationDirs
    );
    if (fresh) {
      cliUsageMergeConversationEntry(entriesMap, cand.cid, fresh);
      liveScannedCount += 1;
    }
  }

  // 当请求 overview 或 steps/session 视图时，仅对将要展示的单个焦点会话按需水合 detail_json（~1ms），
  // 确保冷账本会话也能完整还原 reportedContextLimitTokens 与上下文使用率
  if (view === 'overview' || view === 'steps') {
    const sourceFilter = normalizeCliUsageSourceFilter(source);
    let hydrateTarget = resolvedTargetCid ? entriesMap.get(resolvedTargetCid) || null : null;
    if (!hydrateTarget && !rawRequestedCid) {
      let best = null;
      for (const entry of entriesMap.values()) {
        if (!entry || !Array.isArray(entry.steps) || entry.steps.length === 0) continue;
        if (!includeDeleted && entry.archived) continue;
        if (entry.rootConversationId || entry.parentConversationId) continue;
        if (sourceFilter !== 'all' && entry.appSource !== sourceFilter) continue;
        if (!best || Number(entry.lastModifiedMs || 0) > Number(best.lastModifiedMs || 0)) {
          best = entry;
        }
      }
      hydrateTarget = best;
    }
    if (hydrateTarget && hydrateTarget._fromColdLedger) {
      hydrateTarget.steps = cliUsageHydrateLedgerSteps(hydrateTarget);
      hydrateTarget._fromColdLedger = false;
    }
  }

  return {
    nowMs,
    settings,
    fxStatus,
    snapshot,
    entries: Array.from(entriesMap.values()),
    targetConversationId: resolvedTargetCid || rawRequestedCid,
    diagnostics: {
      ledgerFilesRead,
      liveScannedCount,
      liveScanTruncated,
      totalEntriesLoaded: entriesMap.size,
    },
  };
}
