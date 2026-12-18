/**
 * @fileoverview Shared lazy-loaded, $O(1)$ case-insensitive, 30s-throttled trajectory cache store
 * reused by both the local sidecar (`local-store.mjs`) and remote SSH endpoints (`upstream/endpoints.mjs`).
 *
 * Supports dual persistence backends behind a 100% compatible API:
 * - SQLite incremental ledger (`../ledger/store.mjs`) with 24-session hot `detail` LRU
 *   and permanent archived ledger retention when conversations are deleted in Antigravity;
 * - JSON/in-memory fallback for environments without `node:sqlite` or VM unit-test sandboxes.
 */

import {
  hydrateTrajectoryCacheObject,
  tcsAttachEntryStepFlags,
  tcsDefaultWriteCache,
  tcsDefineHiddenProp,
  tcsIsVirtualSandboxPath,
  tcsRedactBackup,
  tcsRekeyBackup,
} from './json-files.mjs';
import { hasBuiltinNodeSqlite } from '../sqlite/client.mjs';
import { createTrajectorySqliteLedger } from '../ledger/store.mjs';
import { searchInMemoryTrajectoryEntries } from '../ledger/search.mjs';
import { tslReadLedgerVersionMeta } from '../ledger/read.mjs';
import { DEFAULT_REDACTED_SESSION_TITLE, computePrecomputedStepFlags, redactLedgerMetaObject, redactLedgerStepDetailObject } from '../ledger/codec.mjs';
import { isPlainObject } from '../../core/http-helpers.mjs';

export const CACHE_RUNNING_SAVE_INTERVAL_MS = 30_000;

export const DEFAULT_HOT_SESSION_LRU_LIMIT = 64;

const TCS_WAL_SYNC_MIN_INTERVAL_MS = 250;

function tcsMarkColdSlimSteps(steps) {
  if (Array.isArray(steps)) {
    Object.defineProperty(steps, '_isColdSlimSteps', {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return steps;
}

function tcsIsColdEntry(entry) {
  return Boolean(entry && (entry._coldSteps === true || entry.steps?._isColdSlimSteps === true));
}

// Process-wide monotonic sequence so _accountingRev never collides across distinct
// createTrajectoryCacheStore instances (e.g., pruned & re-registered remote endpoints).
let nextGlobalAccountingRevSeq = 0;

function tcsAssignNextAccountingRev(entry) {
  if (!entry || typeof entry !== 'object') return;
  nextGlobalAccountingRevSeq += 1;
  tcsDefineHiddenProp(entry, '_accountingRev', nextGlobalAccountingRevSeq);
}

/**
 * Creates an isolated trajectory cache store with lazy first-read hydration,
 * case-insensitive canonical key index, 24-session hot detail LRU, and 30-second throttled disk flushes.
 *
 * @param {{
 *   cacheFilePath?: string,
 *   sqliteFilePath?: string,
 *   enableSqlite?: boolean | null,
 *   hotSessionLimit?: number,
 *   loadJsonFn?: (filePath: string, fallback: any) => any,
 *   writeCacheFn?: (filePath: string, cacheObj: Record<string, any>) => boolean,
 *   shouldBypassThrottleFn?: (allowThrottleInTest: boolean) => boolean,
 *   registerExitHook?: boolean,
 *   brainDirs?: string[] | null,
 *   reuseWriteConnection?: boolean,
 *   writeConnIdleMs?: number,
 * }} options
 */
export function createTrajectoryCacheStore({
  cacheFilePath = '',
  sqliteFilePath = '',
  enableSqlite = null,
  hotSessionLimit = DEFAULT_HOT_SESSION_LRU_LIMIT,
  loadJsonFn = null,
  writeCacheFn = null,
  shouldBypassThrottleFn = () => false,
  registerExitHook = false,
  brainDirs = null,
  reuseWriteConnection = false,
  writeConnIdleMs = 120_000,
}) {
  let maxHotSessions = Math.max(1, Math.floor(Number(hotSessionLimit) || DEFAULT_HOT_SESSION_LRU_LIMIT));
  const useSqlite =
    enableSqlite === true
      ? Boolean(sqliteFilePath && hasBuiltinNodeSqlite())
      : enableSqlite === false
        ? false
        : Boolean(
            sqliteFilePath &&
              hasBuiltinNodeSqlite() &&
              !tcsIsVirtualSandboxPath(sqliteFilePath)
          );

  const sqliteLedger = useSqlite
    ? createTrajectorySqliteLedger({
        sqliteFilePath,
        legacyJsonPath: cacheFilePath,
        loadJsonFn,
        brainDirs,
        reuseWriteConnection,
        writeConnIdleMs,
      })
    : null;

  let cacheObj = Object.create(null);
  let sharedEntries = null;
  const byLower = new Map();
  // Map<lowerId, true> preserving insertion order (oldest -> newest) for hot hydrated sessions
  const hotLru = new Map();
  const dirtyUpserts = new Set();
  const dirtyRemovals = new Set();
  let pendingEpochBump = false;
  let loadedOnce = false;
  let lastWalSyncCheckMs = 0;

  const state = {
    needsSave: false,
    lastSavedAtMs: 0,
    flushTimer: null,
  };


  const doWriteJson = writeCacheFn || tcsDefaultWriteCache;

  function finalizeColdEntryInPlace(entry) {
    if (!entry || typeof entry !== 'object') return entry;
    const preFlags = entry._stepFlags || null;
    if (Object.prototype.hasOwnProperty.call(entry, '_coldSteps')) {
      delete entry._coldSteps;
    }
    if (Object.prototype.hasOwnProperty.call(entry, '_stepFlags')) {
      delete entry._stepFlags;
    }
    tcsDefineHiddenProp(entry, '_coldSteps', true);
    if (preFlags) {
      tcsDefineHiddenProp(entry, '_stepFlags', preFlags);
    }
    tcsMarkColdSlimSteps(entry.steps);
    return entry;
  }

  function touchHotSession(lower) {
    if (!useSqlite || !lower) return;
    if (hotLru.has(lower)) {
      hotLru.delete(lower);
    }
    hotLru.set(lower, true);
    evictOverflowHotSessions();
  }

  function dehydrateSingleSessionToCold(lower) {
    if (!useSqlite || !sqliteLedger || !lower) return false;
    if (dirtyUpserts.has(lower)) return false;
    const canon = byLower.get(lower);
    const entry = canon ? cacheObj[canon] : null;
    if (!entry || entry.wasRunning) return false;
    if (tcsIsColdEntry(entry)) {
      hotLru.delete(lower);
      return true;
    }
    const curSteps = Array.isArray(entry.steps) ? entry.steps : [];
    const flags = entry._stepFlags || computePrecomputedStepFlags(curSteps);
    const slimSteps = tcsMarkColdSlimSteps(curSteps.map((s) => sqliteLedger.dehydrateStep(s)));
    entry.steps = slimSteps;
    tcsDefineHiddenProp(entry, '_coldSteps', true);
    tcsDefineHiddenProp(entry, '_stepFlags', flags);
    sqliteLedger.releasePersistedStepSigs?.(lower);
    hotLru.delete(lower);
    return true;
  }

  function evictOverflowHotSessions() {
    if (!useSqlite || hotLru.size <= maxHotSessions) return;
    if (dirtyUpserts.size >= hotLru.size) return;
    for (const candidateLower of hotLru.keys()) {
      if (hotLru.size <= maxHotSessions) break;
      dehydrateSingleSessionToCold(candidateLower);
    }
  }

  function rebuildLowerIndexFromCacheObj(markCold = false) {
    byLower.clear();
    hotLru.clear();
    for (const key of Object.keys(cacheObj)) {
      const lower = key.toLowerCase();
      byLower.set(lower, key);
      tcsAssignNextAccountingRev(cacheObj[key]);
      if (markCold) {
        finalizeColdEntryInPlace(cacheObj[key]);
      }
    }
  }

  function ensureLoaded() {
    if (loadedOnce) return;
    if (useSqlite && sqliteLedger) {
      const hydrated = sqliteLedger.openAndHydrateInitial();
      cacheObj = hydrated.cacheObj;
      loadedOnce = true;
      rebuildLowerIndexFromCacheObj(true);
      lastWalSyncCheckMs = Date.now();
      return;
    }
    if (!cacheFilePath || typeof loadJsonFn !== 'function') {
      loadedOnce = true;
      return;
    }
    const loaded = loadJsonFn(cacheFilePath, {});
    const hydrated = hydrateTrajectoryCacheObject(loaded);
    cacheObj = hydrated.cacheObj;
    loadedOnce = true;
    for (const key of Object.keys(cacheObj)) {
      byLower.set(key.toLowerCase(), key);
      tcsAssignNextAccountingRev(cacheObj[key]);
    }
    if (hydrated.migrated) {
      state.needsSave = true;
    }
  }

  function syncExternalChangesNow({ force = true } = {}) {
    if (!useSqlite || !sqliteLedger || !loadedOnce) return false;
    lastWalSyncCheckMs = Date.now();
    let res;
    try {
      res = sqliteLedger.syncExternalChangesIfNeeded({ force });
    } catch {
      return false;
    }
    if (!res || !res.changed) return false;
    sharedEntries = null;
    if (res.fullReset && res.cacheObj) {
      for (const [cid, entry] of Object.entries(res.cacheObj)) {
        const lower = cid.toLowerCase();
        if (dirtyUpserts.has(lower)) continue;
        finalizeColdEntryInPlace(entry);
      }
      // Preserve any local unflushed dirty entries on top of the peer reset
      const preservedDirty = [];
      for (const dirtyLower of dirtyUpserts) {
        const canon = byLower.get(dirtyLower);
        if (canon && cacheObj[canon]) {
          preservedDirty.push([canon, cacheObj[canon]]);
        }
      }
      cacheObj = res.cacheObj;
      rebuildLowerIndexFromCacheObj(true);
      for (const [canon, dirtyEntry] of preservedDirty) {
        cacheObj[canon] = dirtyEntry;
        byLower.set(canon.toLowerCase(), canon);
        touchHotSession(canon.toLowerCase());
      }
      return true;
    }
    if (Array.isArray(res.updatedEntries)) {
      for (const { cascadeId, lowerId, entry } of res.updatedEntries) {
        if (dirtyUpserts.has(lowerId) || dirtyRemovals.has(lowerId)) continue;
        const prevCanon = byLower.get(lowerId);
        if (prevCanon && prevCanon !== cascadeId) {
          delete cacheObj[prevCanon];
        }
        tcsAssignNextAccountingRev(entry);
        finalizeColdEntryInPlace(entry);
        cacheObj[cascadeId] = entry;
        byLower.set(lowerId, cascadeId);
        hotLru.delete(lowerId);
      }
      return true;
    }
    return false;
  }

  function syncExternalIfDue() {
    if (!useSqlite || !loadedOnce) return;
    const now = Date.now();
    if (now - lastWalSyncCheckMs < TCS_WAL_SYNC_MIN_INTERVAL_MS) return;
    syncExternalChangesNow({ force: false });
  }

  function cancelFlushTimer() {
    if (state.flushTimer) {
      try {
        clearTimeout(state.flushTimer);
      } catch {
        // Ignore sandbox missing clearTimeout
      }
      state.flushTimer = null;
    }
  }

  function flushTrajectoryCacheNow() {
    ensureLoaded();
    cancelFlushTimer();

    if (useSqlite && sqliteLedger) {
      if (dirtyUpserts.size === 0 && dirtyRemovals.size === 0 && !pendingEpochBump) {
        state.needsSave = false;
        return true;
      }
      const upserts = [];
      for (const lower of dirtyUpserts) {
        const canon = byLower.get(lower);
        const entry = canon ? cacheObj[canon] : null;
        if (canon && entry) {
          upserts.push({ cascadeId: canon, entry });
        }
      }
      const removals = Array.from(dirtyRemovals);
      try {
        sqliteLedger.flushDeltaBatch({
          upserts,
          removals,
          bumpEpoch: pendingEpochBump,
        });
        dirtyUpserts.clear();
        dirtyRemovals.clear();
        pendingEpochBump = false;
        state.needsSave = false;
        state.lastSavedAtMs = Date.now();
        lastWalSyncCheckMs = state.lastSavedAtMs;
        evictOverflowHotSessions();
        return true;
      } catch (err) {
        console.error(`Failed flushing trajectory SQLite ledger ${sqliteFilePath}: ${err.message}`);
        state.needsSave = true;
        return false;
      }
    }

    if (!cacheFilePath) {
      state.needsSave = false;
      return true;
    }
    const ok = doWriteJson(cacheFilePath, cacheObj);
    state.needsSave = !ok;
    if (ok) {
      state.lastSavedAtMs = Date.now();
    }
    return ok;
  }

  function persistTrajectoryCacheIfNeeded({
    hasRunningSessions = false,
    allowThrottleInTest = false,
  } = {}) {
    if (!useSqlite && !cacheFilePath) {
      state.needsSave = false;
      return;
    }
    if (shouldBypassThrottleFn(allowThrottleInTest) || typeof setTimeout !== 'function') {
      flushTrajectoryCacheNow();
      return;
    }
    const nowMs = Date.now();
    const elapsedMs = nowMs - (state.lastSavedAtMs || 0);
    if (
      !hasRunningSessions ||
      state.lastSavedAtMs === 0 ||
      elapsedMs >= CACHE_RUNNING_SAVE_INTERVAL_MS
    ) {
      flushTrajectoryCacheNow();
      return;
    }
    state.needsSave = true;
    if (!state.flushTimer) {
      const delayMs = Math.max(100, CACHE_RUNNING_SAVE_INTERVAL_MS - elapsedMs);
      const timer = setTimeout(() => {
        state.flushTimer = null;
        if (state.needsSave) {
          flushTrajectoryCacheNow();
        }
      }, delayMs);
      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      state.flushTimer = timer;
    }
  }

  function hydrateEntryInPlaceIfNeeded(canonId, entry) {
    if (!canonId || !entry) return entry;
    const lower = canonId.toLowerCase();
    if (!useSqlite || !sqliteLedger) return entry;
    if (!tcsIsColdEntry(entry)) {
      touchHotSession(lower);
      return entry;
    }
    const fullSteps = sqliteLedger.loadHydratedStepsForConversation(canonId, entry);
    if (Array.isArray(fullSteps)) {
      const flags = entry._stepFlags || computePrecomputedStepFlags(fullSteps);
      entry.steps = fullSteps;
      tcsDefineHiddenProp(entry, '_coldSteps', false);
      tcsDefineHiddenProp(entry, '_stepFlags', flags);
      touchHotSession(lower);
    }
    return entry;
  }

  /**
   * Non-destructively clears live/empty cached entries to force fresh re-scanning, while
   * permanently archiving & preserving any conversation with `steps.length > 0` whose source
   * conversation has already been deleted (`!liveSet.has(lower)` or `entry.archived === true`).
   *
   * @param {{ liveCascadeIds?: Iterable<string> | null }} [options]
   */
  function clearCache({ liveCascadeIds = null } = {}) {
    ensureLoaded();
    syncExternalChangesNow();

    const liveSet =
      liveCascadeIds !== null && liveCascadeIds !== undefined
        ? new Set(
            Array.from(liveCascadeIds, (id) => String(id || '').trim().toLowerCase()).filter(
              Boolean
            )
          )
        : null;

    const retainedEntries = Object.create(null);
    const removedLowers = [];
    const archivedUpserts = [];

    for (const [key, entry] of Object.entries(cacheObj)) {
      const lower = key.toLowerCase();
      const hasSteps = Array.isArray(entry?.steps) && entry.steps.length > 0;
      const isDeletedHistorical =
        hasSteps && (entry.archived === true || (liveSet !== null && !liveSet.has(lower)));
      if (isDeletedHistorical) {
        const archivedEntry = entry.archived === true ? entry : { ...entry, archived: true };
        if (tcsIsColdEntry(entry)) {
          tcsDefineHiddenProp(archivedEntry, '_coldSteps', true);
        }
        if (entry._stepFlags) {
          tcsDefineHiddenProp(archivedEntry, '_stepFlags', entry._stepFlags);
        }
        retainedEntries[key] = archivedEntry;
        if (entry.archived !== true || dirtyUpserts.has(lower)) {
          archivedUpserts.push({ cascadeId: key, entry: archivedEntry });
        }
      } else {
        removedLowers.push(lower);
      }
    }

    const truncateAll =
      Object.keys(retainedEntries).length === 0 && archivedUpserts.length === 0;
    if (useSqlite && sqliteLedger) {
      try {
        sqliteLedger.flushDeltaBatch({
          upserts: archivedUpserts,
          removals: removedLowers,
          bumpEpoch: true,
          truncateAll,
        });
      } catch (err) {
        console.error(`Failed clearing trajectory SQLite ledger ${sqliteFilePath}: ${err.message}`);
        return false;
      }
    } else if (cacheFilePath && !doWriteJson(cacheFilePath, retainedEntries)) {
      return false;
    }

    cancelFlushTimer();
    loadedOnce = true;
    cacheObj = retainedEntries;
    sharedEntries = null;
    byLower.clear();
    for (const key of Object.keys(cacheObj)) {
      const lower = key.toLowerCase();
      byLower.set(lower, key);
    }
    for (const remLower of removedLowers) {
      hotLru.delete(remLower);
      dirtyUpserts.delete(remLower);
      dirtyRemovals.delete(remLower);
    }
    for (const { cascadeId } of archivedUpserts) {
      dirtyUpserts.delete(cascadeId.toLowerCase());
    }
    pendingEpochBump = false;
    state.needsSave = false;
    state.lastSavedAtMs = 0;
    return true;
  }

  function closeSqliteConnection() {
    try {
      sqliteLedger?.close?.();
    } catch {
      // Ignore close error
    }
  }

  if (registerExitHook && typeof process !== 'undefined' && typeof process?.once === 'function') {
    process.once('exit', () => {
      try {
        if (loadedOnce && state.needsSave) {
          flushTrajectoryCacheNow();
        }
      } finally {
        closeSqliteConnection();
      }
    });
  }

  function lookupRawByLower(cascadeId) {
    if (!cascadeId) return null;
    ensureLoaded();
    syncExternalIfDue();
    const direct = cacheObj[cascadeId];
    if (direct) return { id: String(cascadeId), entry: direct };
    const canon = byLower.get(String(cascadeId).toLowerCase());
    if (canon && cacheObj[canon]) {
      return { id: canon, entry: cacheObj[canon] };
    }
    return null;
  }

  return {
    cacheFilePath,
    sqliteFilePath: useSqlite ? sqliteFilePath : '',
    isSqliteBacked: useSqlite,
    isLoaded: () => loadedOnce,
    getSqliteFilePath: () => (useSqlite ? sqliteFilePath : ''),
    cacheState: state,
    cancelFlushTimer,
    syncExternalChangesNow,
    getHotSessionCount() {
      return hotLru.size;
    },
    getSessionScanOverlay() {
      if (!loadedOnce) return null;
      if (!useSqlite) return { replace: true, entries: Object.entries(cacheObj) };
      const localVer = sqliteLedger?.getLocalVersion?.();
      const diskVer = localVer ? tslReadLedgerVersionMeta(sqliteFilePath) : null;
      const diskSynced = Boolean(
        diskVer &&
          localVer &&
          diskVer.epoch === localVer.epoch &&
          diskVer.writeSeq === localVer.writeSeq
      );
      if (diskSynced && !pendingEpochBump) {
        return { replace: true, entries: Object.entries(cacheObj) };
      }
      const entries = [];
      for (const id of dirtyUpserts) entries.push([id, cacheObj[byLower.get(id)]]);
      for (const id of dirtyRemovals) entries.push([id, null]);
      return {
        replace: pendingEpochBump,
        entries: pendingEpochBump ? Object.entries(cacheObj) : entries,
      };
    },
    getHotSessionLimit() {
      return maxHotSessions;
    },
    ensureHotSessionCapacity(minLimit) {
      const target = Math.min(256, Math.max(maxHotSessions, Math.floor(Number(minLimit) || 0)));
      if (target > maxHotSessions) {
        maxHotSessions = target;
      }
      return maxHotSessions;
    },
    getDirtySessionCount() {
      return dirtyUpserts.size;
    },
    isConversationCold(cascadeId) {
      const hit = lookupRawByLower(cascadeId);
      return hit ? tcsIsColdEntry(hit.entry) : false;
    },
    getCachedTrajectory(cascadeId) {
      ensureLoaded();
      syncExternalIfDue();
      return cacheObj[cascadeId];
    },
    getCachedTrajectoryEntryByLower(cascadeId) {
      return lookupRawByLower(cascadeId);
    },
    getHydratedTrajectory(cascadeId) {
      const hit = lookupRawByLower(cascadeId);
      if (!hit) return undefined;
      return hydrateEntryInPlaceIfNeeded(hit.id, hit.entry);
    },
    getHydratedTrajectoryEntryByLower(cascadeId) {
      const hit = lookupRawByLower(cascadeId);
      if (!hit) return null;
      return {
        id: hit.id,
        entry: hydrateEntryInPlaceIfNeeded(hit.id, hit.entry),
      };
    },
    listCachedTrajectoryEntries(options) {
      ensureLoaded();
      syncExternalIfDue();
      // 只读扫描可共享条目对；普通调用者仍得到独立的数组。
      if (options?.shared === true) return (sharedEntries ??= Object.entries(cacheObj));
      return Object.entries(cacheObj);
    },
    setCachedTrajectory(cascadeId, entry) {
      ensureLoaded();
      sharedEntries = null;
      const lower = String(cascadeId || '').toLowerCase();
      const prevCanon = lower ? byLower.get(lower) : undefined;
      const prevEntry = prevCanon ? cacheObj[prevCanon] : cacheObj[cascadeId];
      if (
        prevCanon &&
        prevCanon !== cascadeId &&
        Object.prototype.hasOwnProperty.call(cacheObj, prevCanon)
      ) {
        delete cacheObj[prevCanon];
      }
      if (entry && typeof entry === 'object') {
        const isStillCold = Boolean(entry.steps?._isColdSlimSteps === true);
        tcsDefineHiddenProp(entry, '_coldSteps', isStillCold);
        const preservedFlags =
          entry._stepFlags ||
          (isStillCold && prevEntry && prevEntry.steps === entry.steps
            ? prevEntry._stepFlags || null
            : null);
        tcsAttachEntryStepFlags(entry, preservedFlags);
        if (prevEntry && prevEntry.steps === entry.steps && prevEntry._accountingRev > 0) {
          tcsDefineHiddenProp(entry, '_accountingRev', prevEntry._accountingRev);
        } else {
          tcsAssignNextAccountingRev(entry);
        }
        if (useSqlite && lower) {
          dirtyRemovals.delete(lower);
          dirtyUpserts.add(lower);
          if (!isStillCold) {
            touchHotSession(lower);
          }
        }
      }
      cacheObj[cascadeId] = entry;
      if (lower) {
        byLower.set(lower, String(cascadeId));
      }
    },
    removeCachedTrajectory(cascadeId) {
      ensureLoaded();
      sharedEntries = null;
      const lower = String(cascadeId || '').toLowerCase();
      const canon = lower ? byLower.get(lower) : undefined;
      if (canon && Object.prototype.hasOwnProperty.call(cacheObj, canon)) {
        delete cacheObj[canon];
      }
      delete cacheObj[cascadeId];
      if (lower) {
        byLower.delete(lower);
        hotLru.delete(lower);
        if (useSqlite) {
          dirtyUpserts.delete(lower);
          dirtyRemovals.add(lower);
        }
      }
    },
    hasPendingTrajectoryCacheSave() {
      ensureLoaded();
      return state.needsSave;
    },
    /**
     * 在线隐私脱敏指定已删会话的标题与用户输入提示词（保留 100% Token 与费用统计），
     * 同步刷新 SQLite 账本、内存热缓存以及旧版 `.json.bak` 备份文件。
     *
     * @param {Iterable<string>} targetIds
     * @param {{ placeholderTitle?: string }} [options={}]
     */
    redactConversations(targetIds, { placeholderTitle = DEFAULT_REDACTED_SESSION_TITLE } = {}) {
      ensureLoaded();
      syncExternalChangesNow();

      const targetLowerSet = new Set();
      for (const raw of targetIds || []) {
        const lower = String(raw || '').trim().toLowerCase();
        if (lower) targetLowerSet.add(lower);
      }
      if (targetLowerSet.size === 0) {
        return {
          ok: true,
          redactedConversations: 0,
          redactedSteps: 0,
          redactedBakConversations: 0,
          changedIds: [],
        };
      }

      if (useSqlite && sqliteLedger) {
        // 先刷盘任何待落盘脏数据，避免后续脱敏漏掉内存中的最新标题/提示词
        flushTrajectoryCacheNow();
      }

      let dbResult = { redactedConversations: 0, redactedSteps: 0, changedIds: [] };
      if (useSqlite && sqliteLedger) {
        dbResult = sqliteLedger.redactConversations(targetLowerSet, { placeholderTitle });
      }

      // 同步脱敏内存热缓存对象
      let memConvsChanged = 0;
      let memStepsChanged = 0;
      const changedIdSet = new Set(dbResult.changedIds || []);

      for (const lower of targetLowerSet) {
        const canon = byLower.get(lower);
        const entry = canon ? cacheObj[canon] : null;
        if (!entry || typeof entry !== 'object') continue;
        const isCold = tcsIsColdEntry(entry);
        const preFlags = entry._stepFlags || null;
        const { meta: redactedMeta, changed: metaChanged } = redactLedgerMetaObject(entry, {
          placeholderTitle,
        });
        let entryStepsChanged = 0;
        let nextSteps = entry.steps;
        if (Array.isArray(entry.steps)) {
          const clonedSteps = entry.steps.slice();
          for (let i = 0; i < clonedSteps.length; i += 1) {
            const st = clonedSteps[i];
            if (!st || typeof st !== 'object') continue;
            const { detail: cleanedStep, changed: stChanged } = redactLedgerStepDetailObject(st);
            if (stChanged && cleanedStep) {
              clonedSteps[i] = cleanedStep;
              entryStepsChanged += 1;
            }
          }
          if (metaChanged || entryStepsChanged > 0) {
            nextSteps = clonedSteps;
          }
        }
        if (metaChanged || entryStepsChanged > 0) {
          const nextEntry = { ...redactedMeta, steps: nextSteps };
          if (isCold) {
            tcsDefineHiddenProp(nextEntry, '_coldSteps', true);
            tcsMarkColdSlimSteps(nextEntry.steps);
          } else {
            tcsDefineHiddenProp(nextEntry, '_coldSteps', false);
          }
          if (preFlags) {
            tcsDefineHiddenProp(nextEntry, '_stepFlags', preFlags);
          }
          tcsAssignNextAccountingRev(nextEntry);
          cacheObj[canon] = nextEntry;
          sharedEntries = null;
          dirtyUpserts.delete(lower);
          memConvsChanged += 1;
          memStepsChanged += entryStepsChanged;
          changedIdSet.add(canon);
        }
      }

      if (!useSqlite && cacheFilePath && (memConvsChanged > 0 || memStepsChanged > 0)) {
        doWriteJson(cacheFilePath, cacheObj);
        state.needsSave = false;
        state.lastSavedAtMs = Date.now();
      }

      const redactedBakConversations = tcsRedactBackup(cacheFilePath, targetLowerSet, placeholderTitle);

      return {
        ok: true,
        redactedConversations: useSqlite
          ? Math.max(dbResult.redactedConversations, memConvsChanged)
          : memConvsChanged,
        redactedSteps: useSqlite
          ? Math.max(dbResult.redactedSteps, memStepsChanged)
          : memStepsChanged,
        redactedBakConversations,
        changedIds: Array.from(changedIdSet),
      };
    },
    /**
     * 将跨端完整迁移 (`mode: "move"`) 的源会话缓存与永久 SQLite 账本无损重绑至目标新 UUID，
     * 防止源会话在 `clearCache` / 扫描后以 `archived: true` 残留造成历史 Token 与费用翻倍。
     *
     * @param {Array<{ fromCascadeId: string, toCascadeId: string, patchMeta?: Record<string, any> }>} rekeySpecs
     */
    rekeyConversations(rekeySpecs = []) {
      ensureLoaded();
      syncExternalChangesNow();

      const validSpecs = [];
      const seenFrom = new Set();
      for (const raw of Array.isArray(rekeySpecs) ? rekeySpecs : []) {
        const fromLower = String(raw?.fromCascadeId || '').trim().toLowerCase();
        const toCid = String(raw?.toCascadeId || '').trim();
        const toLower = toCid.toLowerCase();
        if (!fromLower || !toLower || fromLower === toLower || seenFrom.has(fromLower)) continue;
        seenFrom.add(fromLower);
        validSpecs.push({
          fromCascadeId: String(raw?.fromCascadeId || '').trim(),
          fromLower,
          toCascadeId: toCid,
          toLower,
          patchMeta: isPlainObject(raw?.patchMeta) ? raw.patchMeta : null,
        });
      }
      if (validSpecs.length === 0) {
        return { ok: true, rekeyedCount: 0, pairs: [] };
      }

      if (useSqlite && sqliteLedger) {
        flushTrajectoryCacheNow();
      }

      let dbRes = { rekeyedCount: 0, pairs: [] };
      if (useSqlite && sqliteLedger) {
        dbRes = sqliteLedger.rekeyConversations(validSpecs);
      }

      let memMoved = 0;
      const movedPairs = [...(dbRes.pairs || [])];
      const recordedPairLowers = new Set(
        movedPairs.map((p) => String(p.fromCascadeId || '').toLowerCase())
      );

      for (const { fromLower, toCascadeId, toLower, patchMeta } of validSpecs) {
        const fromCanon = byLower.get(fromLower);
        const srcEntry = fromCanon ? cacheObj[fromCanon] : null;
        if (!srcEntry || typeof srcEntry !== 'object') continue;

        const existingDstCanon = byLower.get(toLower);
        const existingDstEntry = existingDstCanon ? cacheObj[existingDstCanon] : null;
        const srcStepsLen = Array.isArray(srcEntry.steps) ? srcEntry.steps.length : 0;
        const dstStepsLen = Array.isArray(existingDstEntry?.steps) ? existingDstEntry.steps.length : 0;

        delete cacheObj[fromCanon];
        sharedEntries = null;
        byLower.delete(fromLower);
        const wasHot = hotLru.has(fromLower);
        hotLru.delete(fromLower);
        dirtyUpserts.delete(fromLower);
        dirtyRemovals.delete(fromLower);

        if (!existingDstEntry || srcStepsLen > dstStepsLen) {
          if (existingDstCanon && existingDstCanon !== toCascadeId) {
            delete cacheObj[existingDstCanon];
          }
          const isCold = tcsIsColdEntry(srcEntry);
          const preFlags = srcEntry._stepFlags || null;
          const nextEntry = patchMeta ? { ...srcEntry, ...patchMeta } : { ...srcEntry };
          delete nextEntry.signature;
          if (patchMeta && patchMeta.archived === false) {
            delete nextEntry.archived;
          }
          tcsDefineHiddenProp(nextEntry, '_coldSteps', isCold);
          if (isCold) {
            tcsMarkColdSlimSteps(nextEntry.steps);
          }
          if (preFlags) {
            tcsDefineHiddenProp(nextEntry, '_stepFlags', preFlags);
          }
          tcsAssignNextAccountingRev(nextEntry);
          cacheObj[toCascadeId] = nextEntry;
          byLower.set(toLower, toCascadeId);
          dirtyRemovals.delete(toLower);
          if (wasHot && !isCold) {
            touchHotSession(toLower);
          }
        }

        memMoved += 1;
        if (!recordedPairLowers.has(fromLower)) {
          movedPairs.push({ fromCascadeId: fromCanon, toCascadeId });
          recordedPairLowers.add(fromLower);
        }
      }

      if (!useSqlite && cacheFilePath && memMoved > 0) {
        doWriteJson(cacheFilePath, cacheObj);
        state.needsSave = false;
        state.lastSavedAtMs = Date.now();
      }

      tcsRekeyBackup(cacheFilePath, validSpecs);

      return {
        ok: true,
        rekeyedCount: Math.max(dbRes.rekeyedCount, memMoved),
        pairs: movedPairs,
      };
    },
    backfillSearchIndex(options = {}) {
      ensureLoaded();
      if (useSqlite && sqliteLedger) {
        if (dirtyUpserts.size > 0 || dirtyRemovals.size > 0 || pendingEpochBump) {
          flushTrajectoryCacheNow();
        }
        return sqliteLedger.backfillSearchIndex(options);
      }
      return { indexed: 0, remaining: 0 };
    },
    searchSessions(options = {}) {
      ensureLoaded();
      syncExternalIfDue();
      if (useSqlite && sqliteLedger) {
        if (dirtyUpserts.size > 0 || dirtyRemovals.size > 0 || pendingEpochBump) {
          flushTrajectoryCacheNow();
        }
        return sqliteLedger.searchSessions(options);
      }
      return searchInMemoryTrajectoryEntries(Object.entries(cacheObj), {
        ...options,
        brainDirs: options.brainDirs || brainDirs,
      });
    },
    persistTrajectoryCacheIfNeeded,
    flushTrajectoryCacheNow,
    closeSqliteConnection,
    clearCache,
  };
}
