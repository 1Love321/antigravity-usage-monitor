/**
 * @fileoverview 本地磁盘会话文件发现、外部 IDE/CLI 深层统计缓存加载与历史轨迹增量同步。
 *
 * 负责：
 * 1. 扫描 `~/.gemini/antigravity/conversations` 下的本地 `.db` / `.pb` / `.db-wal` 会话文件及修改时间；
 * 2. 读取跨端共享的 `.deep_stats_cache.json`（兼容 IDE / CLI / Standalone 多端步骤数据合并与账号归属隔离）；
 * 3. 将 Language Server 摘要、本地磁盘文件与内存缓存三方会话列表按大小写不敏感键对齐，并以受控并发（最多 4 路）
 *    拉取新增或 Schema 过期的会话轨迹步骤，持久化至 `trajectory_usage_cache.json`。
 */


import { CACHE_SCHEMA_VERSION } from '../storage/cache/local-store.mjs';
import { CONVERSATIONS_DIR, CONVERSATION_DIRS } from '../core/environment.mjs';
import {
  FAILED_RPC_COOLDOWN_MS,
  MAX_CONCURRENT_RPC,
  REMOTE_BACKGROUND_FETCH_LIMIT,
  REMOTE_CONSECUTIVE_TIMEOUT_BREAKER,
  REMOTE_MIN_REMAINING_BUDGET_MS,
  REMOTE_POLL_TRAJECTORY_BUDGET_MS,
  createTrajectoryBatchFetcher,
  failedFetchCooldownMap,
  hasMissingStepFields,
  readStepFieldChecks,
} from './trajectory-refresh.mjs';
import {
  LS_SCAN_TIME_SLICE_MS,
  activeLocalBackgroundDrain,
  localRebuildGeneration,
  localRebuildState,
  lsScanCanYieldMacrotask,
  lsScanCreateTimeSliceYielder,
  lsScanYieldMacrotask,
  resetLocalCacheRebuildState,
  scheduleScannerBackgroundDrain,
} from './background-drain.mjs';
import {
  activeTasksMemo,
  liveActivityMemo,
  matchesSqliteReconciledInputSig,
  readCachedActiveBackgroundTasks,
  remoteIncrementalCursorMap,
  sqliteIncrementalCursorMap,
  sqliteReconciledInputSigMap,
} from './incremental-activity.mjs';
import {
  brainDirListingMemo,
  clearScannerLiveCascadeIds,
  computeFallbackDiskInfo,
  discoverLocalConversationFiles,
  hasLocalPbFile,
  hasLocalSqliteDb,
  inferAppSourceFromSummary,
  knownExistingTranscriptPaths,
  lastKnownLocalLiveCascadeIds,
  localConversationFileSnapshot,
  pickFirstMeaningfulTitle,
  prepareScannerSourceSnapshot,
  readConversationMtime,
  readSwarmManifestForCascade,
  resolveBestSqliteDbInfo,
  scanLocalConversationFiles,
  stepTitleProbeMemo,
  swarmManifestMemo,
} from './local-sources.mjs';
import {
  createParentSubagentReconciler,
  createSubagentRootConverger,
  finalizeScannerConversations,
} from './conversation-family.mjs';
import { existsSync } from 'node:fs';
import { getEndpointCacheStore, getRegisteredRemoteEndpoint, isTrueRemoteEndpoint } from '../upstream/endpoints.mjs';
import { hasBuiltinNodeSqlite } from '../storage/sqlite/client.mjs';
import {
  hasDroppedContextGroups,
  hasMissingTurnRailFields,
  hasStaticContextBreakdownWithoutDetails,
  mergeSubagentSpecs,
  needsWakeupTurnRefresh,
  normalizeScannerOwnerAccount,
  resolveConversationParentContext,
  sanitizeStandaloneForkCacheEntry,
} from './trajectory-steps.mjs';
import { localSummaryMemo, readLocalSummarySnapshot } from '../storage/sqlite/native-summary.mjs';
import { isParkedOnSwarmWait } from '../metrics/activity.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { readTranscriptTailSteps, transcriptBackfillMemo, transcriptTailMemo } from './transcript-recovery.mjs';

const LEGACY_MIGRATION_BATCH_SIZE = 8;
/**
 * 将旧版缓存签名中 0 字节 `.db-wal` 的非零 mtime 规范化为 `|0:0`（仅当主库签名和 `walSize=0` 完全一致时生效），
 * 避免从 PR #38 前升级后把数百个未变更的本地 SQLite 历史库一次性全部重扫。
 *
 * @param {string} sigStr
 * @returns {string}
 */
export function normalizeEmptyWalSqliteSig(sigStr) {
  const s = String(sigStr || '');
  if (!s.includes(':sqlite:')) return s;
  return s.replace(/\|\d+:0(?=~fb:|$)/, '|0:0');
}

const LS_SCAN_FOREGROUND_BUDGET = 16;
/**
 * 收集目标端点当前仍存活的原始会话源 ID 集合（供「重建缓存」区分“存活待重扫会话”和“原对话已被删除需永久归档留存会话”）。
 *
 * @param {object|null} [endpoint=null]
 * @returns {Set<string> | null}
 */
export function collectAuthoritativeLiveCascadeIds(endpoint = null) {
  if (isTrueRemoteEndpoint(endpoint)) {
    return endpoint.lastKnownLiveCascadeIds instanceof Set
      ? new Set(endpoint.lastKnownLiveCascadeIds)
      : null;
  }
  const convDirs =
    Array.isArray(CONVERSATION_DIRS) && CONVERSATION_DIRS.length > 0
      ? CONVERSATION_DIRS
      : [CONVERSATIONS_DIR];
  const hasAnyLocalConvDir = convDirs.some((d) => Boolean(d && existsSync(d)));
  localSummaryMemo.sig = '';
  localSummaryMemo.byRootsKey.clear();
  localSummaryMemo.byDbPath.clear();
  brainDirListingMemo.clear();
  knownExistingTranscriptPaths.clear();
  const diskConvMap = discoverLocalConversationFiles();
  const localSnap = readLocalSummarySnapshot();
  if (!hasAnyLocalConvDir && diskConvMap.size === 0 && !localSnap.available) {
    return lastKnownLocalLiveCascadeIds instanceof Set
      ? new Set(lastKnownLocalLiveCascadeIds)
      : null;
  }
  const liveIds = new Set();
  for (const id of diskConvMap.keys()) liveIds.add(String(id).toLowerCase());
  for (const id of localSnap.byId.keys()) liveIds.add(String(id).toLowerCase());
  const localStore = getEndpointCacheStore(null);
  const cachedEntries = localStore.listCachedTrajectoryEntries();
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [rawKey, entry] of cachedEntries) {
      const lower = String(rawKey || '').toLowerCase();
      if (!lower) continue;
      if (liveIds.has(lower)) {
        for (const ref of entry?.subagentRefs || []) {
          const refLower = String(ref?.cascadeId || '').trim().toLowerCase();
          if (refLower && !liveIds.has(refLower)) {
            liveIds.add(refLower);
            expanded = true;
          }
        }
      } else {
        const parentLower = String(entry?.parentConversationId || entry?.parentCascadeId || '')
          .trim()
          .toLowerCase();
        const rootLower = String(entry?.rootConversationId || '').trim().toLowerCase();
        if (
          (parentLower && liveIds.has(parentLower)) ||
          (rootLower && liveIds.has(rootLower))
        ) {
          liveIds.add(lower);
          expanded = true;
        }
      }
    }
  }
  return liveIds;
}

export function clearScannerRuntimeMemos(endpointId = null, { totalHint = 0, armed = false } = {}) {
  if (endpointId && endpointId !== 'local') {
    const ep = getRegisteredRemoteEndpoint(endpointId);
    if (ep) {
      ep.failedFetchCooldownMap.clear();
      ep.liveActivityMemo.clear();
      ep.lastKnownLiveCascadeIds = null;
    }
    const prefix = `${String(endpointId)}::`;
    for (const k of Array.from(remoteIncrementalCursorMap.keys())) {
      if (k.startsWith(prefix)) remoteIncrementalCursorMap.delete(k);
    }
    return;
  }
  resetLocalCacheRebuildState({ totalHint, armed });
  failedFetchCooldownMap.clear();
  liveActivityMemo.clear();
  transcriptTailMemo.clear();
  transcriptBackfillMemo.clear();
  stepTitleProbeMemo.clear();
  sqliteIncrementalCursorMap.clear();
  sqliteReconciledInputSigMap.clear();
  remoteIncrementalCursorMap.clear();
  activeTasksMemo.clear();
  swarmManifestMemo.clear();
  brainDirListingMemo.clear();
  knownExistingTranscriptPaths.clear();
  localConversationFileSnapshot.clear();
  clearScannerLiveCascadeIds();
}

/**
 * 枚举所有会话（合并 LS `trajectorySummaries`、本地磁盘文件与 `trajectoryCache`），
 * 选定当前活跃会话，并以最多 4 路并发增量同步更新了的会话轨迹。
 *
 * @param {{
 *   summariesObj?: Record<string, object>,
 *   currentAccountName?: string|null,
 *   requestedConvId?: string,
 *   forceRefresh?: boolean
 * }} params
 * @returns {Promise<{
 *   conversations: object[],
 *   activeConvSummary: object|null,
 *   activeCascadeId: string|null
 * }>}
 */
export async function enumerateAndSyncConversations({
  summariesObj = {},
  summariesFromLocalDb = false,
  summariesAvailable = false,
  localSummaryIndex = null,
  sideQuestionParents = {},
  currentAccountName = '',
  activeBillingChannel = '',
  requestedConvId = '',
  forceRefresh = false,
  progressiveLocalSync = false,
  expectedGeneration = null,
  endpoint = null,
}) {
  const isRemote = isTrueRemoteEndpoint(endpoint);
  const scanGeneration =
    !isRemote && Number.isInteger(expectedGeneration)
      ? expectedGeneration
      : localRebuildGeneration;
  const isStaleLocalGeneration = () => !isRemote && scanGeneration !== localRebuildGeneration;
  const fgShouldAbort = isRemote ? null : isStaleLocalGeneration;
  const sliceYielder = lsScanCreateTimeSliceYielder(LS_SCAN_TIME_SLICE_MS);
  const cacheStore = getEndpointCacheStore(endpoint);
  const getEntry = cacheStore.getCachedTrajectory;
  const getHydratedEntry =
    typeof cacheStore.getHydratedTrajectory === 'function'
      ? cacheStore.getHydratedTrajectory
      : getEntry;
  const setEntry = isRemote
    ? cacheStore.setCachedTrajectory
    : (cid, entry) => {
        if (isStaleLocalGeneration()) return;
        cacheStore.setCachedTrajectory(cid, entry);
      };
  const removeEntry = isRemote
    ? cacheStore.removeCachedTrajectory
    : (cid) => {
        if (isStaleLocalGeneration()) return;
        cacheStore.removeCachedTrajectory(cid);
      };
  const listEntries = cacheStore.listCachedTrajectoryEntries;
  const hasPendingSave = cacheStore.hasPendingTrajectoryCacheSave;
  const persistCacheIfNeeded = isRemote
    ? cacheStore.persistTrajectoryCacheIfNeeded
    : (opts) => {
        if (isStaleLocalGeneration()) return;
        cacheStore.persistTrajectoryCacheIfNeeded(opts);
      };
  const activeCooldownMap = isRemote ? endpoint.failedFetchCooldownMap : failedFetchCooldownMap;
  const activeLiveActivityMemo = isRemote ? endpoint.liveActivityMemo : liveActivityMemo;
  const maxConcurrentRpc = isRemote ? 1 : MAX_CONCURRENT_RPC;
  const remoteFetchBudget = { remoteConsecutiveTimeouts: 0, remainingRemoteBackgroundBudget: REMOTE_BACKGROUND_FETCH_LIMIT, remoteFetchStartedAtMs: 0 };

  const getRemoteRemainingBudgetMs = () => {
    if (!isRemote) return Infinity;
    if (remoteFetchBudget.remoteFetchStartedAtMs <= 0) return REMOTE_POLL_TRAJECTORY_BUDGET_MS;
    return Math.max(0, REMOTE_POLL_TRAJECTORY_BUDGET_MS - (Date.now() - remoteFetchBudget.remoteFetchStartedAtMs));
  };

  const isRemoteFetchHalted = () =>
    isRemote &&
    (remoteFetchBudget.remoteConsecutiveTimeouts >= REMOTE_CONSECUTIVE_TIMEOUT_BREAKER ||
      getRemoteRemainingBudgetMs() < REMOTE_MIN_REMAINING_BUDGET_MS);

  const nowSweepMs = Date.now();
  if (forceRefresh) {
    activeCooldownMap.clear();
  } else {
    for (const [k, rec] of activeCooldownMap.entries()) {
      const failedAt = typeof rec === 'number' ? rec : rec?.failedAt || 0;
      const cooldownMs = typeof rec === 'number' ? FAILED_RPC_COOLDOWN_MS : rec?.cooldownMs || FAILED_RPC_COOLDOWN_MS;
      if (nowSweepMs - failedAt >= cooldownMs) {
        activeCooldownMap.delete(k);
      }
    }
  }

  const cacheWriteState = { cacheDirty: hasPendingSave() };
  const diskScan = isRemote
    ? { map: new Map(), complete: true, readableDirs: new Set() }
    : scanLocalConversationFiles();
  if (!isRemote) {
    const hasActiveWatchers = localConversationFileSnapshot.updateDirectories(
      diskScan.readableConversationDirs
    );
    // 先处理已就绪的文件监听事件，再使用历史会话的文件元数据。
    if (!forceRefresh && hasActiveWatchers) await lsScanYieldMacrotask();
  }
  const { diskConvMap, canonicalIdByLower, summariesByLower, mergedSideQuestionParents, localSummaryByLower, sqliteAvailable, observedLiveIds, hasConfirmedLocalAuthority, hiddenArchivedIds, hasAuthoritativeSourceSnapshot, probedRequestedCidLower } = prepareScannerSourceSnapshot({
    diskScan,
    isRemote,
    forceRefresh,
    summariesFromLocalDb,
    localSummaryIndex,
    summariesObj,
    sideQuestionParents,
    listEntries,
    getEntry,
    setEntry,
    cacheWriteState,
    summariesAvailable,
    endpoint,
    requestedConvId,
  });

    const normalizedPollAccount = normalizeScannerOwnerAccount(currentAccountName);
  const STALE_LOCAL_RUNNING_MAX_AGE_MS = 10 * 60_000;
  const reqLower = String(requestedConvId || '').trim().toLowerCase();
  const rawConversations = [];
  let enumCount = 0;
  for (const [cidLower, cascadeId] of canonicalIdByLower.entries()) {
    enumCount += 1;
    if ((enumCount & 31) === 0) {
      const ypEnum = sliceYielder.maybeYield();
      if (ypEnum) await ypEnum;
    }
    const item = summariesByLower.get(cidLower);
    const localSum = localSummaryByLower.get(cidLower) || null;
    let cached = getEntry(cascadeId);
    const diskFiles = diskConvMap.get(cidLower) || [];
    const needsFreshDiskInfo =
      forceRefresh ||
      cidLower === reqLower ||
      Boolean(cached?.wasRunning || item?.notFullyIdle || localSum?.notFullyIdle) ||
      item?.status === 'CASCADE_RUN_STATUS_RUNNING' ||
      localSum?.status === 'CASCADE_RUN_STATUS_RUNNING';
    const readDiskStat = needsFreshDiskInfo
      ? localConversationFileSnapshot.readFresh
      : localConversationFileSnapshot.read;
    const sqliteDbInfo = sqliteAvailable
      ? resolveBestSqliteDbInfo(diskFiles, {
          skipMissingWalFromListing: !needsFreshDiskInfo,
          statSyncFn: readDiskStat,
        })
      : null;
    const dbPath = sqliteDbInfo?.dbPath || '';
    const diskFileSig = sqliteDbInfo?.sig || '';
    const hasPbFile = !isRemote && hasLocalPbFile(diskFiles);
    const needFallbackDiskInfo =
      !isRemote &&
      diskFiles.length > 0 &&
      (!sqliteDbInfo || hasPbFile || Boolean(cached?.offlineTranscriptFallback));
    const fallbackDiskInfo = needFallbackDiskInfo ? computeFallbackDiskInfo(diskFiles, readDiskStat) : null;
    const fallbackDiskSig = fallbackDiskInfo?.sig || '';
    const lastModifiedTime = item?.lastModifiedTime || item?.createdTime || '';
    const summaryMtimeMs = parseIsoMs(lastModifiedTime);
    const rawDiskMtimeMs = summaryMtimeMs ? null : readConversationMtime(diskFiles, readDiskStat);
    const baseDiskMtimeMs = sqliteDbInfo
      ? Math.max(rawDiskMtimeMs || 0, sqliteDbInfo.mtimeMs || 0)
      : rawDiskMtimeMs;
    const diskMtimeMs = fallbackDiskInfo
      ? Math.max(baseDiskMtimeMs || 0, fallbackDiskInfo.mtimeMs || 0)
      : baseDiskMtimeMs;
    const appSource = isRemote
      ? 'ssh'
      : inferAppSourceFromSummary(
          item?.source || '',
          diskFiles,
          cached?.appSource || 'standalone'
        );

    const sqParentInfo = mergedSideQuestionParents[cidLower] || null;
    const isSideQuestion = Boolean(
      sqParentInfo ||
        item?.isSideQuestion ||
        Number(item?.trajectoryType) === 22 ||
        item?.trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION' ||
        localSum?.isSideQuestion ||
        Number(localSum?.trajectoryType) === 22 ||
        cached?.isSideQuestion ||
        cached?.subagentSpec?.typeName === 'side_question'
    );

    const {
      rawMeta,
      isStandaloneForkRoot,
      parentConversationId,
      rootConversationId,
      isSubagent,
    } = resolveConversationParentContext({
      cidLower,
      isSideQuestion,
      item,
      localSum,
      sqParentInfo,
      cached,
    });
    if (isStandaloneForkRoot && cached) {
      const sanitized = sanitizeStandaloneForkCacheEntry(cached);
      if (sanitized) {
        setEntry(cascadeId, sanitized);
        cached = getEntry(cascadeId) || sanitized;
        cacheWriteState.cacheDirty = true;
      }
    }
    const localAgentSpec =
      parentConversationId && (localSum?.subagentSpec || localSum?.agentName)
        ? localSum.subagentSpec || { role: localSum.agentName }
        : null;
    const primarySpec = isSideQuestion
      ? {
          typeName: 'side_question',
          role: String(sqParentInfo?.title || item?.annotations?.title || localSum?.title || '').trim(),
        }
      : rawMeta.subagentSpec;
    const subagentSpec = mergeSubagentSpecs(
      primarySpec,
      mergeSubagentSpecs(localAgentSpec, cached?.subagentSpec)
    );
    const agentScriptName = rawMeta.agentScript?.name || cached?.agentScriptName || '';
    const createdTimeMs =
      parseIsoMs(item?.createdTime || rawMeta?.createdAt || localSum?.createdTime) ||
      cached?.createdTimeMs ||
      0;
    const spawnOrder = Number.isFinite(cached?.spawnOrder) ? cached.spawnOrder : null;
    const subagentRefs = Array.isArray(cached?.subagentRefs) ? cached.subagentRefs : null;
    const isKilled = Boolean(item?.killed || localSum?.killed);
    const latestLocalTouchMs = Math.max(diskMtimeMs || 0, localSum?.lastModifiedMs || 0);
    const localStatus =
      !isKilled &&
      localSum?.status === 'CASCADE_RUN_STATUS_RUNNING' &&
      latestLocalTouchMs > 0 &&
      nowSweepMs - latestLocalTouchMs <= STALE_LOCAL_RUNNING_MAX_AGE_MS
        ? 'CASCADE_RUN_STATUS_RUNNING'
        : 'IDLE';
    const localRunning = !isRemote && summariesFromLocalDb && localSum &&
      item?.status === 'CASCADE_RUN_STATUS_RUNNING';
    const baseConvStatus = !item || localRunning ? localStatus : isKilled ? 'IDLE' : item.status || '';
    let activeBackgroundTasks = [];
    let isBackgroundTaskOnly = false;
    if (
      !isRemote &&
      !isKilled &&
      dbPath &&
      sqliteAvailable &&
      baseConvStatus !== 'CASCADE_RUN_STATUS_RUNNING' &&
      Boolean(localSum?.notFullyIdle)
    ) {
      activeBackgroundTasks = readCachedActiveBackgroundTasks(cidLower, dbPath, diskFileSig);
      if (activeBackgroundTasks.length > 0) {
        isBackgroundTaskOnly = true;
      }
    }
    const resolvedConvStatus =
      activeBackgroundTasks.length > 0 ? 'CASCADE_RUN_STATUS_RUNNING' : baseConvStatus;

    const rawWsList = Array.isArray(item?.workspaces) ? item.workspaces : [];
    const rpcWorkspaceUri = String(
      rawWsList[0]?.workspaceFolderAbsoluteUri ||
        rawWsList[0]?.gitRootAbsoluteUri ||
        item?.workspaceFolderAbsoluteUri ||
        item?.workspaceUri ||
        ''
    ).trim();
    const workspaceUri = String(
      rpcWorkspaceUri || localSum?.workspaceUri || cached?.workspaceUri || ''
    ).trim();

    const hasLiveBacking = Boolean(
      item ||
        localSum ||
        diskFiles.length > 0 ||
        observedLiveIds.has(cidLower)
    );
    if (!isRemote && cached) {
      if (cached.archived && hasLiveBacking) {
        const unarchived = { ...cached };
        delete unarchived.archived;
        setEntry(cascadeId, unarchived);
        cached = getEntry(cascadeId) || unarchived;
        cacheWriteState.cacheDirty = true;
      } else if (!hasLiveBacking) {
        if (cached.archived) {
          hiddenArchivedIds.add(cidLower);
          continue;
        }
        const cachedOwner = normalizeScannerOwnerAccount(cached.accountName);
        const sameOrUnknownAccount =
          currentAccountName !== null &&
          (!normalizedPollAccount || !cachedOwner || cachedOwner === normalizedPollAccount);
        const parentRefLower = String(
          rootConversationId || parentConversationId || ''
        ).toLowerCase();
        const linkedToLiveParent = Boolean(parentRefLower && observedLiveIds.has(parentRefLower));
        if (hasConfirmedLocalAuthority && sameOrUnknownAccount && !linkedToLiveParent) {
          if ((cached.steps?.length || 0) > 0) {
            setEntry(cascadeId, { ...cached, archived: true });
          } else {
            removeEntry(cascadeId);
          }
          cacheWriteState.cacheDirty = true;
          hiddenArchivedIds.add(cidLower);
          continue;
        }
      }
    }

    if (item) {
      const lastModifiedMs =
        summaryMtimeMs || diskMtimeMs || cached?.lastModifiedMs || 0;
      const rawSummaryStepCount = Number(item?.stepCount || 0);
      const modelStepCount = Array.isArray(cached?.steps)
        ? cached.steps.length
        : isSideQuestion
          ? 0
          : rawSummaryStepCount;
      rawConversations.push({
        cascadeId,
        title:
          pickFirstMeaningfulTitle(cidLower, [
            sqParentInfo?.title,
            item?.annotations?.title,
            item?.summary,
            localSum?.title,
            cached?.title,
          ]) || (isSideQuestion ? '旁路提问' : cascadeId.slice(0, 8)),
        stepCount: modelStepCount,
        rawStepCount: rawSummaryStepCount,
        status: resolvedConvStatus,
        ...(isBackgroundTaskOnly ? { isBackgroundTaskOnly: true } : {}),
        ...(activeBackgroundTasks.length > 0 ? { activeBackgroundTasks } : {}),
        killed: isKilled,
        lastModifiedTime,
        lastModifiedMs,
        diskMtimeMs,
        dbPath,
        diskFileSig,
        fallbackDiskSig,
        appSource,
        ...(workspaceUri ? { workspaceUri } : {}),
        inSummaries: true,
        isSubagent,
        isSideQuestion,
        parentConversationId,
        rootConversationId,
        subagentSpec,
        agentScriptName,
        createdTimeMs,
        spawnOrder,
        subagentRefs,
      });
    } else if (cached) {
      const lastStepMs = cached.steps?.[cached.steps.length - 1]?.createdAtMs || 0;
      const cachedStepCount = Number(cached.steps?.length || 0);
      rawConversations.push({
        cascadeId,
        title:
          pickFirstMeaningfulTitle(cidLower, [
            sqParentInfo?.title,
            localSum?.title,
            cached.title,
          ]) || (isSideQuestion ? '旁路提问' : cascadeId.slice(0, 8)),
        stepCount: cachedStepCount,
        rawStepCount: localSum?.stepCount || cached.rawStepCount || cachedStepCount,
        status: resolvedConvStatus,
        ...(isBackgroundTaskOnly ? { isBackgroundTaskOnly: true } : {}),
        ...(activeBackgroundTasks.length > 0 ? { activeBackgroundTasks } : {}),
        killed: isKilled,
        lastModifiedTime: localSum?.lastModifiedTime || '',
        lastModifiedMs: Math.max(
          cached.lastModifiedMs || 0,
          lastStepMs,
          diskMtimeMs || 0,
          localSum?.lastModifiedMs || 0
        ),
        diskMtimeMs,
        dbPath,
        diskFileSig,
        fallbackDiskSig,
        appSource,
        ...(workspaceUri ? { workspaceUri } : {}),
        inSummaries: false,
        isSubagent,
        isSideQuestion,
        parentConversationId,
        rootConversationId,
        subagentSpec,
        agentScriptName,
        createdTimeMs,
        spawnOrder,
        subagentRefs,
      });
    } else {
      rawConversations.push({
        cascadeId,
        title:
          pickFirstMeaningfulTitle(cidLower, [
            sqParentInfo?.title,
            localSum?.title,
          ]) || (isSideQuestion ? '旁路提问' : cascadeId.slice(0, 8)),
        stepCount: 0,
        rawStepCount: localSum?.stepCount || 0,
        status: resolvedConvStatus,
        ...(isBackgroundTaskOnly ? { isBackgroundTaskOnly: true } : {}),
        ...(activeBackgroundTasks.length > 0 ? { activeBackgroundTasks } : {}),
        killed: isKilled,
        lastModifiedTime: localSum?.lastModifiedTime || '',
        lastModifiedMs: Math.max(diskMtimeMs || 0, localSum?.lastModifiedMs || 0),
        diskMtimeMs,
        dbPath,
        diskFileSig,
        fallbackDiskSig,
        appSource,
        ...(workspaceUri ? { workspaceUri } : {}),
        inSummaries: false,
        needsInitialLoad: true,
        ...(cidLower === probedRequestedCidLower ? { probedRequestedOnly: true } : {}),
        isSubagent,
        isSideQuestion,
        parentConversationId,
        rootConversationId,
        subagentSpec,
        agentScriptName,
        createdTimeMs,
        spawnOrder: null,
        subagentRefs: null,
      });
    }
  }

  rawConversations.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);

  const attemptedFetchIds = new Set();
  const nowPollMs = Date.now();

  function buildConvSig(conv) {
    const fbSuffix = conv.fallbackDiskSig ? `~fb:${conv.fallbackDiskSig}` : '';
    if (conv.dbPath && conv.diskFileSig && sqliteAvailable) {
      return `${CACHE_SCHEMA_VERSION}:sqlite:${conv.rawStepCount ?? conv.stepCount}:${conv.lastModifiedTime || ''}:${conv.diskFileSig}${fbSuffix}`;
    }
    const base = conv.inSummaries
      ? `${CACHE_SCHEMA_VERSION}:${conv.rawStepCount ?? conv.stepCount}:${conv.lastModifiedTime}`
      : `${CACHE_SCHEMA_VERSION}:disk:${Math.floor(conv.diskMtimeMs || conv.lastModifiedMs || 0)}`;
    return `${base}${fbSuffix}`;
  }

  function isFetchInCooldown(conv, sig) {
    if (forceRefresh) return false;
    const key = `${conv.cascadeId.toLowerCase()}::${sig}`;
    const rec = activeCooldownMap.get(key);
    if (!rec) return false;
    const failedAt = typeof rec === 'number' ? rec : rec.failedAt;
    const cooldownMs = typeof rec === 'number' ? FAILED_RPC_COOLDOWN_MS : rec.cooldownMs;
    if (nowPollMs - failedAt >= cooldownMs) {
      activeCooldownMap.delete(key);
      return false;
    }
    return true;
  }

  /**
   * 检查缓存条目是否缺少最新分解字段（含 10 通道上下文细分字段 `toolResultsTokens`）。
   */





  const pollSwarmManifestByCid = new Map();
  const getPollSwarmManifest = (cascadeId) => {
    if (isRemote || !cascadeId) return null;
    const key = String(cascadeId).trim().toLowerCase();
    if (pollSwarmManifestByCid.has(key)) return pollSwarmManifestByCid.get(key);
    const val = readSwarmManifestForCascade(key, diskScan.brainCascadeIdsByDir);
    pollSwarmManifestByCid.set(key, val);
    return val;
  };

  const fetchTrajectoryBatch = createTrajectoryBatchFetcher({
    isRemote,
    remoteFetchBudget,
    attemptedFetchIds,
    maxConcurrentRpc,
    isRemoteFetchHalted,
    sliceYielder,
    buildConvSig,
    reqLower,
    cacheStore,
    getHydratedEntry,
    sqliteAvailable,
    forceRefresh,
    endpoint,
    getRemoteRemainingBudgetMs,
    mergedSideQuestionParents,
    getPollSwarmManifest,
    activeLiveActivityMemo,
    currentAccountName,
    activeBillingChannel,
    setEntry,
    cacheWriteState,
    diskConvMap,
    summariesFromLocalDb,
    getEntry,
    isStaleLocalGeneration,
    localSummaryByLower,
    activeCooldownMap,
  });

  // 阶段 1：拉取常规新增/变更会话，以及摘要列表中尚未提取 subagentRefs 的会话
  // 旧缓存只补读当前会话的宿主上限，避免重拉全部历史轨迹。
  const contextTelemetryCascadeId = reqLower || rawConversations[0]?.cascadeId.toLowerCase();
  const selectedRootId = rawConversations.find(
    (c) => c.cascadeId.toLowerCase() === contextTelemetryCascadeId
  )?.rootConversationId || contextTelemetryCascadeId;





  let remainingTimingRefreshes = LEGACY_MIGRATION_BATCH_SIZE;
  const toFetch = rawConversations.filter((conv) => {
    const sig = buildConvSig(conv);
    if (isFetchInCooldown(conv, sig)) return false;
    const isRunning = conv.status === 'CASCADE_RUN_STATUS_RUNNING';
    let cached = getEntry(conv.cascadeId);
    if (!cached || conv.needsInitialLoad) return true;
    const lowerCid = conv.cascadeId.toLowerCase();
    const hasLiveBacking = Boolean(
      conv.inSummaries ||
        conv.dbPath ||
        (diskConvMap.get(lowerCid)?.length || 0) > 0 ||
        observedLiveIds.has(lowerCid)
    );
    if (cached.archived && hasLiveBacking) {
      const unarchived = { ...cached };
      delete unarchived.archived;
      setEntry(conv.cascadeId, unarchived);
      cached = getEntry(conv.cascadeId) || unarchived;
      cacheWriteState.cacheDirty = true;
    } else if (
      !hasLiveBacking &&
      (cached.steps?.length || 0) > 0 &&
      !cached.offlineTranscriptFallback
    ) {
      if (cached.archived) {
        return false;
      }
      if (hasAuthoritativeSourceSnapshot) {
        const cachedOwner = normalizeScannerOwnerAccount(cached.accountName);
        const sameOrUnknownAccount =
          !normalizedPollAccount || !cachedOwner || cachedOwner === normalizedPollAccount;
        const parentRefLower = String(
          conv.rootConversationId || conv.parentConversationId || ''
        ).toLowerCase();
        const linkedToLiveParent = Boolean(parentRefLower && observedLiveIds.has(parentRefLower));
        if (sameOrUnknownAccount && !linkedToLiveParent) {
          setEntry(conv.cascadeId, { ...cached, archived: true });
          cacheWriteState.cacheDirty = true;
          return false;
        }
      }
    }
    const isSelectedFamily =
      lowerCid === contextTelemetryCascadeId ||
      lowerCid === selectedRootId ||
      Boolean(conv.rootConversationId && conv.rootConversationId.toLowerCase() === selectedRootId);
    if (!cached.contextLimitTelemetry && lowerCid === contextTelemetryCascadeId) return true;
    const isImgGenAgent =
      String(
        conv.subagentSpec?.typeName ||
          cached.subagentSpec?.typeName ||
          cached.agentTypeName ||
          ''
      )
        .trim()
        .toLowerCase() === 'image-generator';
    if (!cached.imageGenTelemetry && isImgGenAgent) {
      return true;
    }
    const needsAnomalyUpgrade =
      Number(cached.anomalyTelemetry || 0) < 2 &&
      (Boolean(reqLower) || cached.rawStepCount != null || conv.inSummaries);
    const needsContextDetailsUpgrade =
      Number(cached.contextDetailsTelemetry || 0) < 1 &&
      !cached.offlineTranscriptFallback &&
      hasLiveBacking &&
      hasStaticContextBreakdownWithoutDetails(cached);
    if (
      (!cached.turnRailTelemetry ||
        !cached.anomalyTelemetry ||
        needsAnomalyUpgrade ||
        needsContextDetailsUpgrade ||
        hasMissingTurnRailFields(cached) ||
        needsWakeupTurnRefresh(conv, cached) ||
        hasDroppedContextGroups(cached)) &&
      isSelectedFamily
    ) {
      return true;
    }
    const hasCurrentSchema = String(cached.signature || '').startsWith(
      `${CACHE_SCHEMA_VERSION}:`
    );
    if (!hasCurrentSchema) return true;
    if (
      conv.dbPath &&
      sqliteAvailable &&
      !String(cached.signature || '').startsWith(`${CACHE_SCHEMA_VERSION}:sqlite:`)
    ) {
      return true;
    }
    if (hasMissingStepFields(cached)) return true;
    const missingSubagentRefs = !Array.isArray(cached.subagentRefs);
    let sigMatches = cached.signature === sig;
    if (
      !sigMatches &&
      conv.dbPath &&
      sqliteAvailable &&
      normalizeEmptyWalSqliteSig(cached.signature) === sig
    ) {
      setEntry(conv.cascadeId, { ...cached, signature: sig });
      cacheWriteState.cacheDirty = true;
      sigMatches = true;
    }
    if (
      !sigMatches &&
      !isRemote &&
      !conv.inSummaries &&
      conv.dbPath &&
      sqliteAvailable &&
      matchesSqliteReconciledInputSig(lowerCid, conv.dbPath, sig, cached.signature)
    ) {
      sigMatches = true;
    }
    const isConfirmedParkedSwarmWait = () => {
      if (isRemote || forceRefresh || !isRunning || !sigMatches) return false;
      if (!conv.dbPath || !sqliteAvailable) return false;
      if (cached.wasRunning || !cached.parkedOnSwarmWait) return false;
      if (Array.isArray(conv.activeBackgroundTasks) && conv.activeBackgroundTasks.length > 0) {
        return false;
      }
      const tailSteps = readTranscriptTailSteps(conv.cascadeId);
      if (tailSteps.length > 0 && !isParkedOnSwarmWait(tailSteps)) {
        return false;
      }
      conv.status = 'IDLE';
      conv.liveActivity = null;
      activeLiveActivityMemo.delete(lowerCid);
      return true;
    };
    if (!conv.inSummaries) {
      if (conv.dbPath && sqliteAvailable) {
        if (isConfirmedParkedSwarmWait()) {
          return false;
        }
        if (
          Boolean(isRunning) !== Boolean(cached.wasRunning) ||
          !sigMatches ||
          (isRunning && !activeLiveActivityMemo.has(lowerCid))
        ) {
          return true;
        }
        if (isRunning) {
          const prevLive = activeLiveActivityMemo.get(lowerCid);
          if (prevLive) {
            conv.liveActivity = prevLive;
          }
        }
        return false;
      }
      if (isRunning || cached.wasRunning) return true;
      if (
        cached.offlineTranscriptFallback &&
        !cached.offlineSqliteTelemetry &&
        hasBuiltinNodeSqlite() &&
        hasLocalSqliteDb(diskConvMap.get(lowerCid)) &&
        !String(cached.signature || '').startsWith(`${CACHE_SCHEMA_VERSION}:sqlite:`)
      ) {
        return true;
      }
      const localSum = localSummaryByLower.get(lowerCid);
      if (cached.offlineTranscriptFallback && localSum?.title && cached.title !== localSum.title) {
        return true;
      }
      if (missingSubagentRefs && lowerCid === reqLower) {
        return true;
      }
      if (
        conv.diskMtimeMs > 0 &&
        conv.diskMtimeMs > (cached.diskMtimeMs || cached.lastModifiedMs || 0)
      ) return true;
    } else {
      const shouldRetryOfflineUpgrade =
        Boolean(cached.offlineTranscriptFallback) &&
        (!summariesFromLocalDb ||
          conv.appSource !== 'cli' ||
          (forceRefresh && lowerCid === reqLower));
      if (!isRemote && conv.dbPath && sqliteAvailable) {
        if (!shouldRetryOfflineUpgrade && !missingSubagentRefs && isConfirmedParkedSwarmWait()) {
          return false;
        }
        if (
          shouldRetryOfflineUpgrade ||
          missingSubagentRefs ||
          !sigMatches ||
          Boolean(isRunning) !== Boolean(cached.wasRunning) ||
          (isRunning && !activeLiveActivityMemo.has(lowerCid))
        ) {
          return true;
        }
        return false;
      }
      if (
        shouldRetryOfflineUpgrade ||
        missingSubagentRefs ||
        !sigMatches ||
        isRunning ||
        cached.wasRunning
      ) {
        return true;
      }
    }
    // 保留已有效的历史测速，按批补读需要确认原始状态与生成结束时间的旧步骤。
    const hasIncompleteTiming = cached?._stepFlags
      ? Boolean(cached._stepFlags.hasIncompleteTiming)
      : readStepFieldChecks(cached.steps).hasIncompleteTiming;
    if (!cached.speedClearedTelemetry && hasIncompleteTiming) {
      if (conv.cascadeId.toLowerCase() === selectedRootId || conv.rootConversationId === selectedRootId) return true;
      if (remainingTimingRefreshes > 0) {
        remainingTimingRefreshes -= 1;
        return true;
      }
    }
    return false;
  });

  let fetchQueue = toFetch;
  const useProgressiveLocal =
    !isRemote && Boolean(progressiveLocalSync) && lsScanCanYieldMacrotask();
  let deferredConvs = [];
  const deferredCidSet = new Set();

  if (isRemote && toFetch.length > 0) {
    const priorityConvs = [];
    const backgroundConvs = [];
    for (const conv of toFetch) {
      const lowerCid = conv.cascadeId.toLowerCase();
      const isPriority =
        conv.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        lowerCid === reqLower ||
        lowerCid === contextTelemetryCascadeId ||
        lowerCid === selectedRootId ||
        Boolean(conv.rootConversationId && conv.rootConversationId.toLowerCase() === selectedRootId);
      if (isPriority) {
        priorityConvs.push(conv);
      } else if (remoteFetchBudget.remainingRemoteBackgroundBudget > 0) {
        backgroundConvs.push(conv);
        remoteFetchBudget.remainingRemoteBackgroundBudget -= 1;
      }
    }
    fetchQueue = [...priorityConvs, ...backgroundConvs];
  } else if (useProgressiveLocal && toFetch.length > 0) {
    const priorityConvs = [];
    const nonPriorityConvs = [];
    for (const conv of toFetch) {
      const lowerCid = conv.cascadeId.toLowerCase();
      const parentLower = String(conv.parentConversationId || '').toLowerCase();
      const rootLower = String(conv.rootConversationId || '').toLowerCase();
      const isPriority =
        conv.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        lowerCid === reqLower ||
        lowerCid === contextTelemetryCascadeId ||
        lowerCid === selectedRootId ||
        Boolean(parentLower && parentLower === selectedRootId) ||
        Boolean(rootLower && rootLower === selectedRootId);
      if (isPriority) {
        priorityConvs.push(conv);
      } else {
        nonPriorityConvs.push(conv);
      }
    }
    const drainAlreadyRunning =
      Boolean(activeLocalBackgroundDrain) && localRebuildState.generation === scanGeneration;
    if (drainAlreadyRunning) {
      fetchQueue = priorityConvs;
      deferredConvs = nonPriorityConvs;
    } else if (nonPriorityConvs.length > LS_SCAN_FOREGROUND_BUDGET) {
      fetchQueue = [
        ...priorityConvs,
        ...nonPriorityConvs.slice(0, LS_SCAN_FOREGROUND_BUDGET),
      ];
      deferredConvs = nonPriorityConvs.slice(LS_SCAN_FOREGROUND_BUDGET);
    } else {
      fetchQueue = toFetch;
    }
    for (const dc of deferredConvs) {
      deferredCidSet.add(dc.cascadeId.toLowerCase());
    }
  }

  await fetchTrajectoryBatch(fetchQueue, { shouldAbort: fgShouldAbort });

  if (deferredCidSet.size > 0 && reqLower && !isStaleLocalGeneration()) {
    const rawByLower = new Map(rawConversations.map((c) => [c.cascadeId.toLowerCase(), c]));
    const visitedAnc = new Set([reqLower]);
    let frontier = [rawByLower.get(reqLower)].filter(Boolean);
    for (let hop = 0; hop < 8 && frontier.length > 0 && deferredCidSet.size > 0; hop++) {
      if (isStaleLocalGeneration()) break;
      const promotedBatch = [];
      const nextFrontier = [];
      for (const cur of frontier) {
        for (const rawAnc of [cur.parentConversationId, cur.rootConversationId]) {
          const cleanAnc = String(rawAnc || '').trim().toLowerCase();
          if (!cleanAnc || visitedAnc.has(cleanAnc)) continue;
          visitedAnc.add(cleanAnc);
          const ancConv = rawByLower.get(cleanAnc);
          if (!ancConv) continue;
          nextFrontier.push(ancConv);
          if (deferredCidSet.has(cleanAnc)) {
            deferredCidSet.delete(cleanAnc);
            promotedBatch.push(ancConv);
          }
        }
      }
      if (promotedBatch.length > 0) {
        await fetchTrajectoryBatch(promotedBatch, { shouldAbort: fgShouldAbort });
      }
      frontier = nextFrontier;
    }
  }

  const reconcileParentSubagentRefs = createParentSubagentReconciler({
    rawConversations,
    getEntry,
    isRemote,
    getPollSwarmManifest,
    canonicalIdByLower,
    getHydratedEntry,
    setEntry,
    cacheWriteState,
    sliceYielder,
    reqLower,
    selectedRootId,
    remoteFetchBudget,
    isRemoteFetchHalted,
    fetchTrajectoryBatch,
    attemptedFetchIds,
    buildConvSig,
    diskConvMap,
    forceRefresh,
    hiddenArchivedIds,
    isFetchInCooldown,
    sqliteAvailable,
    summariesFromLocalDb,
  });

  await reconcileParentSubagentRefs({
    skipDeferredSet: deferredCidSet.size > 0 ? deferredCidSet : null,
    shouldAbort: fgShouldAbort,
  });

  // 阶段 3：对剩余尚未标记 subagentRefs 的纯磁盘历史会话每次增量迁移最多 8 个（远端共享整轮背景额度），避免单次轮询阻塞
  const legacyBatchCap = isRemote
    ? isRemoteFetchHalted()
      ? 0
      : Math.min(LEGACY_MIGRATION_BATCH_SIZE, remoteFetchBudget.remainingRemoteBackgroundBudget)
    : deferredCidSet.size > 0
      ? 0
      : LEGACY_MIGRATION_BATCH_SIZE;
  const remainingLegacyDiskConvs =
    legacyBatchCap > 0
      ? rawConversations
          .filter((c) => {
            const sig = buildConvSig(c);
            if (attemptedFetchIds.has(c.cascadeId.toLowerCase()) || isFetchInCooldown(c, sig)) {
              return false;
            }
            const cached = getEntry(c.cascadeId);
            return cached && !Array.isArray(cached.subagentRefs);
          })
          .slice(0, legacyBatchCap)
      : [];

  if (remainingLegacyDiskConvs.length > 0 && !isStaleLocalGeneration()) {
    if (isRemote) {
      remoteFetchBudget.remainingRemoteBackgroundBudget = Math.max(
        0,
        remoteFetchBudget.remainingRemoteBackgroundBudget - remainingLegacyDiskConvs.length
      );
    }
    await fetchTrajectoryBatch(remainingLegacyDiskConvs, { shouldAbort: fgShouldAbort });
    await reconcileParentSubagentRefs({ shouldAbort: fgShouldAbort });
  }

  // 阶段 4：将多层嵌套子代理的 rootConversationId 沿着父链向上收敛至最顶层根会话，防止二级子代理丢失
  const convergeSubagentRootChain = createSubagentRootConverger({
    getEntry,
    setEntry,
    cacheWriteState,
  });

  const byId = new Map(rawConversations.map((c) => [c.cascadeId.toLowerCase(), c]));
  convergeSubagentRootChain(rawConversations, byId);

  const hasRunningSessions = rawConversations.some(
    (c) => c.status === 'CASCADE_RUN_STATUS_RUNNING'
  );
  if (cacheWriteState.cacheDirty || (hasPendingSave() && !hasRunningSessions)) {
    persistCacheIfNeeded({ hasRunningSessions });
    cacheWriteState.cacheDirty = false;
  }

  function isDeferredConvAlreadySynced(conv) {
    if (!conv) return true;
    const curCached = getEntry(conv.cascadeId);
    if (!curCached || curCached.offlineTranscriptFallback || curCached.wasRunning) {
      return false;
    }
    const sig = buildConvSig(conv);
    const curLower = conv.cascadeId.toLowerCase();
    const sigOk =
      curCached.signature === sig ||
      (!isRemote &&
        !conv.inSummaries &&
        conv.dbPath &&
        sqliteAvailable &&
        matchesSqliteReconciledInputSig(curLower, conv.dbPath, sig, curCached.signature));
    if (!sigOk) return false;
    if (
      conv.dbPath &&
      sqliteAvailable &&
      !String(curCached.signature || '').startsWith(`${CACHE_SCHEMA_VERSION}:sqlite:`)
    ) {
      return false;
    }
    if (hasMissingStepFields(curCached) || !Array.isArray(curCached.subagentRefs)) {
      return false;
    }
    const hasIncompleteTiming = curCached._stepFlags
      ? Boolean(curCached._stepFlags.hasIncompleteTiming)
      : readStepFieldChecks(curCached.steps).hasIncompleteTiming;
    if (!curCached.speedClearedTelemetry && hasIncompleteTiming) {
      return false;
    }
    return true;
  }

  const { snapshotDeferredCascadeIds } = scheduleScannerBackgroundDrain({
    isRemote,
    useProgressiveLocal,
    deferredCidSet,
    deferredConvs,
    isDeferredConvAlreadySynced,
    isFetchInCooldown,
    buildConvSig,
    scanGeneration,
    rawConversations,
    attemptedFetchIds,
    fetchTrajectoryBatch,
    reconcileParentSubagentRefs,
    convergeSubagentRootChain,
    cacheWriteState,
    hasPendingSave,
    cacheStore,
  });

    return finalizeScannerConversations({
      rawConversations,
      getEntry,
      setEntry,
      isRemote,
      buildConvSig,
      activeLiveActivityMemo,
      canonicalIdByLower,
      diskScan,
      sliceYielder,
      snapshotDeferredCascadeIds,
      cacheWriteState,
      persistCacheIfNeeded,
      byId,
      deferredCidSet,
      endpoint,
      getHydratedEntry,
      getPollSwarmManifest,
      localSummaryByLower,
      reqLower,
      requestedConvId,
      hiddenArchivedIds,
    });
}
