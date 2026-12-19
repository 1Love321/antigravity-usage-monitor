/** @fileoverview 子代理补拉、根链收敛与会话活动、标题和 Swarm 最终投影。 */

import { CACHE_SCHEMA_VERSION } from '../storage/cache/local-store.mjs';
import {
  MAX_STEP_TITLE_PROBE_MEMO,
  computeFallbackDiskInfo,
  extractFirstStepTurnTitle,
  hasLocalPbFile,
  inferAppSourceFromSummary,
  isMeaningfulTitle,
  localConversationFileSnapshot,
  pickFirstMeaningfulTitle,
  probeLocalFallbackTitle,
  readConversationMtime,
  resolveBestSqliteDbInfo,
  stepTitleProbeMemo,
  UUID_RE,
} from './local-sources.mjs';
import {
  hasDroppedContextGroups,
  hasMissingTurnRailFields,
  mergeSubagentSpecs,
  needsWakeupTurnRefresh,
  sanitizeSubagentSpec,
} from './trajectory-steps.mjs';
import { hasMissingStepFields } from './trajectory-refresh.mjs';
import { isParkedOnSwarmWait, parseSwarmWorkerRole } from '../metrics/activity.mjs';
import { readTranscriptTailSteps } from './transcript-recovery.mjs';
import { resolveBestLiveActivity, sqliteIncrementalCursorMap } from './incremental-activity.mjs';

const MAX_SUBAGENT_RECONCILE_DEPTH = 4;
const billableStepCountMemo = new WeakMap();

function countBillableStepsCached(steps) {
  if (!Array.isArray(steps)) return 0;
  const cached = billableStepCountMemo.get(steps);
  if (cached && cached.len === steps.length) return cached.count;
  let count = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    if (st && !st.isFailedAttemptStep) count += 1;
  }
  billableStepCountMemo.set(steps, { len: steps.length, count });
  return count;
}

export function createParentSubagentReconciler({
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
}) {
  /**
   * 阶段 2：根据父会话的 `subagentRefs` 将子代理归属关系、角色名称与启动顺序回填至子代理会话，
   * 支持多层嵌套子代理（主会话 -> 子代理 -> 二级子代理）逐层补拉与归属收敛。
   */
  async function reconcileParentSubagentRefs({
    candidateParents = null,
    skipDeferredSet = null,
    shouldAbort = null,
  } = {}) {
    let currentParents = candidateParents ? [...candidateParents] : null;
    for (let depth = 0; depth < MAX_SUBAGENT_RECONCILE_DEPTH; depth++) {
      if (shouldAbort?.()) break;
      const byLowerId = new Map(rawConversations.map((c) => [c.cascadeId.toLowerCase(), c]));
      const missingSubagentsToFetch = [];
      const parentsToInspect = currentParents || [...rawConversations];

      for (const parentConv of parentsToInspect) {
        if (shouldAbort?.()) break;
        const parentId = parentConv.cascadeId.toLowerCase();
        if (skipDeferredSet && skipDeferredSet.has(parentId)) {
          continue;
        }
        const parentCached = getEntry(parentConv.cascadeId);
        const baseRefs = parentConv.subagentRefs || parentCached?.subagentRefs || [];
        const swarmManifest =
          !isRemote && !parentConv.isSubagent
            ? getPollSwarmManifest(parentConv.cascadeId)
            : null;
        let refs = baseRefs;
        if (swarmManifest?.workerRefs?.length) {
          const merged = Array.isArray(baseRefs) ? baseRefs.slice() : [];
          const seenRefCids = new Set(merged.map((r) => String(r?.cascadeId || '').toLowerCase()));
          for (const wRef of swarmManifest.workerRefs) {
            if (!seenRefCids.has(wRef.cascadeId)) {
              seenRefCids.add(wRef.cascadeId);
              merged.push(wRef);
            }
          }
          refs = merged;
        }
        if (!Array.isArray(refs) || refs.length === 0) continue;

        const rootId = (
          parentConv.rootConversationId ||
          parentConv.parentConversationId ||
          parentId
        ).toLowerCase();

        for (const ref of refs) {
          const subCid = String(ref?.cascadeId || '').trim().toLowerCase();
          if (!subCid || subCid === parentId || hiddenArchivedIds.has(subCid)) continue;
          if (skipDeferredSet) {
            skipDeferredSet.delete(subCid);
          }

          const canonSubId = canonicalIdByLower.get(subCid) || subCid;
          canonicalIdByLower.set(subCid, canonSubId);
          let subConv = byLowerId.get(subCid);
          const subCached = getEntry(subConv?.cascadeId || canonSubId);
          if (!subConv) {
            const subDiskFiles = diskConvMap.get(subCid) || [];
            const readSubDiskStat =
              forceRefresh || subCid === reqLower || subCached?.wasRunning ||
              rootId === selectedRootId || parentConv.status === 'CASCADE_RUN_STATUS_RUNNING'
                ? localConversationFileSnapshot.readFresh
                : localConversationFileSnapshot.read;
            const subDbInfo = sqliteAvailable
              ? resolveBestSqliteDbInfo(subDiskFiles, { statSyncFn: readSubDiskStat })
              : null;
            const subNeedFb =
              !isRemote &&
              subDiskFiles.length > 0 &&
              (!subDbInfo ||
                hasLocalPbFile(subDiskFiles) ||
                Boolean(subCached?.offlineTranscriptFallback));
            const subFallbackInfo = subNeedFb ? computeFallbackDiskInfo(subDiskFiles, readSubDiskStat) : null;
            const diskMtimeMs = Math.max(
              readConversationMtime(subDiskFiles, readSubDiskStat),
              subDbInfo?.mtimeMs || 0,
              subFallbackInfo?.mtimeMs || 0
            );
            const lastStepMs = subCached?.steps?.[subCached.steps.length - 1]?.createdAtMs || 0;
            const stepCount = Number(subCached?.steps?.length || 0);
            subConv = {
              cascadeId: canonSubId,
              title: ref.role || subCached?.title || canonSubId.slice(0, 8),
              stepCount,
              rawStepCount: stepCount,
              status: 'IDLE',
              lastModifiedTime: '',
              lastModifiedMs: Math.max(
                subCached?.lastModifiedMs || 0,
                lastStepMs,
                diskMtimeMs,
                ref.createdTimeMs || 0
              ),
              diskMtimeMs,
              dbPath: subDbInfo?.dbPath || '',
              diskFileSig: subDbInfo?.sig || '',
              fallbackDiskSig: subFallbackInfo?.sig || '',
              appSource: isRemote
                ? 'ssh'
                : inferAppSourceFromSummary('', subDiskFiles, subCached?.appSource || 'standalone'),
              inSummaries: false,
              needsInitialLoad: !subCached,
              isSubagent: true,
              isSideQuestion: false,
              parentConversationId: parentId,
              rootConversationId: rootId,
              subagentSpec: mergeSubagentSpecs(ref, subCached?.subagentSpec),
              agentScriptName: subCached?.agentScriptName || '',
              createdTimeMs: ref.createdTimeMs || subCached?.createdTimeMs || 0,
              spawnOrder: Number.isFinite(ref.spawnOrder) ? ref.spawnOrder : null,
              subagentRefs: Array.isArray(subCached?.subagentRefs) ? subCached.subagentRefs : null,
            };
            rawConversations.push(subConv);
            byLowerId.set(subCid, subConv);
          } else {
            subConv.isSubagent = true;
            subConv.parentConversationId = subConv.parentConversationId || parentId;
            subConv.rootConversationId = subConv.rootConversationId || rootId;
            subConv.subagentSpec = mergeSubagentSpecs(subConv.subagentSpec, ref);
            if (ref.createdTimeMs && !subConv.createdTimeMs) {
              subConv.createdTimeMs = ref.createdTimeMs;
            }
            if (Number.isFinite(ref.spawnOrder) && !Number.isFinite(subConv.spawnOrder)) {
              subConv.spawnOrder = ref.spawnOrder;
            }
            if (Array.isArray(subCached?.steps)) {
              subConv.stepCount = countBillableStepsCached(subCached.steps);
            }
          }

          const targetCacheKey = subConv.cascadeId;
          const existingSubCache = getEntry(targetCacheKey);
          const isSelectedSubFamily = rootId === selectedRootId;
          const subSig = buildConvSig(subConv);
          const canUpgradeOfflineSub =
            Boolean(existingSubCache?.offlineTranscriptFallback && subConv.inSummaries) &&
            (!summariesFromLocalDb || subConv.appSource !== 'cli') &&
            !attemptedFetchIds.has(subCid) &&
            !isFetchInCooldown(subConv, subSig);
          const isImgGenSub =
            String(
              subConv.subagentSpec?.typeName ||
                existingSubCache?.subagentSpec?.typeName ||
                existingSubCache?.agentTypeName ||
                ''
            )
              .trim()
              .toLowerCase() === 'image-generator';
          const hasValidSubCache =
            existingSubCache &&
            !canUpgradeOfflineSub &&
            String(existingSubCache.signature || '').startsWith(
              subConv.dbPath && sqliteAvailable
                ? `${CACHE_SCHEMA_VERSION}:sqlite:`
                : `${CACHE_SCHEMA_VERSION}:`
            ) &&
            !hasMissingStepFields(existingSubCache) &&
            (!isImgGenSub || Boolean(existingSubCache.imageGenTelemetry)) &&
            (!isSelectedSubFamily ||
              (Boolean(existingSubCache.turnRailTelemetry) &&
                Number(existingSubCache.anomalyTelemetry || 0) >= 2 &&
                !hasMissingTurnRailFields(existingSubCache) &&
                !needsWakeupTurnRefresh(subConv, existingSubCache) &&
                !hasDroppedContextGroups(existingSubCache)));

          if (hasValidSubCache) {
            const updatedMetadata = {};
            if (existingSubCache.parentConversationId !== subConv.parentConversationId) {
              updatedMetadata.parentConversationId = subConv.parentConversationId;
            }
            if (existingSubCache.rootConversationId !== subConv.rootConversationId) {
              updatedMetadata.rootConversationId = subConv.rootConversationId;
            }
            const nextSpec = sanitizeSubagentSpec(subConv.subagentSpec);
            if (
              nextSpec &&
              JSON.stringify(existingSubCache.subagentSpec || null) !== JSON.stringify(nextSpec)
            ) {
              updatedMetadata.subagentSpec = nextSpec;
            }
            if (
              subConv.createdTimeMs &&
              existingSubCache.createdTimeMs !== subConv.createdTimeMs
            ) {
              updatedMetadata.createdTimeMs = subConv.createdTimeMs;
            }
            if (
              Number.isFinite(subConv.spawnOrder) &&
              existingSubCache.spawnOrder !== subConv.spawnOrder
            ) {
              updatedMetadata.spawnOrder = subConv.spawnOrder;
            }
            if (!Array.isArray(existingSubCache.subagentRefs)) {
              updatedMetadata.subagentRefs = [];
            }
            if (Object.keys(updatedMetadata).length > 0) {
              setEntry(targetCacheKey, { ...existingSubCache, ...updatedMetadata });
              cacheWriteState.cacheDirty = true;
            }
          } else {
            if (!attemptedFetchIds.has(subCid) && !isFetchInCooldown(subConv, subSig)) {
              missingSubagentsToFetch.push(subConv);
            }
          }
        }
      }

      if (missingSubagentsToFetch.length === 0 || isRemoteFetchHalted()) break;
      let subagentFetchQueue = missingSubagentsToFetch;
      if (isRemote) {
        const prioritySubs = [];
        const backgroundSubs = [];
        for (const subConv of missingSubagentsToFetch) {
          const isPrioritySub =
            subConv.status === 'CASCADE_RUN_STATUS_RUNNING' ||
            subConv.cascadeId.toLowerCase() === reqLower ||
            Boolean(subConv.rootConversationId && subConv.rootConversationId.toLowerCase() === selectedRootId);
          if (isPrioritySub) {
            prioritySubs.push(subConv);
          } else if (remoteFetchBudget.remainingRemoteBackgroundBudget > 0) {
            backgroundSubs.push(subConv);
            remoteFetchBudget.remainingRemoteBackgroundBudget -= 1;
          }
        }
        subagentFetchQueue = [...prioritySubs, ...backgroundSubs];
      }
      if (subagentFetchQueue.length === 0 || shouldAbort?.()) break;
      await fetchTrajectoryBatch(subagentFetchQueue, { shouldAbort });
      if (currentParents) {
        currentParents = subagentFetchQueue;
      }
    }
  }

  return reconcileParentSubagentRefs;
}

export function createSubagentRootConverger({ getEntry, setEntry, cacheWriteState }) {
  function convergeSubagentRootChain(targetConvs, lookupById) {
    for (const conv of targetConvs) {
      if (!conv?.isSubagent) continue;
      const cid = conv.cascadeId.toLowerCase();
      let candidate = (conv.rootConversationId || conv.parentConversationId || '').toLowerCase();
      if (candidate === cid) {
        candidate = (conv.parentConversationId || '').toLowerCase();
      }
      const visited = new Set([cid]);
      while (candidate && !visited.has(candidate)) {
        visited.add(candidate);
        const ancestor = lookupById.get(candidate);
        if (!ancestor || !ancestor.isSubagent) break;
        const nextUp = (
          ancestor.parentConversationId ||
          ancestor.rootConversationId ||
          ''
        ).toLowerCase();
        if (!nextUp || nextUp === candidate) break;
        candidate = nextUp;
      }
      if (candidate && candidate !== conv.rootConversationId) {
        conv.rootConversationId = candidate;
        const cached = getEntry(conv.cascadeId);
        if (cached && cached.rootConversationId !== candidate) {
          setEntry(conv.cascadeId, { ...cached, rootConversationId: candidate });
          cacheWriteState.cacheDirty = true;
        }
      }
    }
  }

  return convergeSubagentRootChain;
}

export async function finalizeScannerConversations({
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
}) {
  // 确保所有处于 RUNNING 状态的会话（含本轮未触发 RPC 拉取的会话）都同步了最新的实时动作摘要，并剔除已进入 swarm_wait 待命的假运行态
  for (const conv of rawConversations) {
    if (conv.status === 'CASCADE_RUN_STATUS_RUNNING') {
      if (!conv.liveActivity) {
        const cidLower = conv.cascadeId.toLowerCase();
        const hasActiveBgTasks =
          Array.isArray(conv.activeBackgroundTasks) && conv.activeBackgroundTasks.length > 0;
        if (!hasActiveBgTasks) {
          const cachedConv = getEntry(conv.cascadeId);
          const parkedByCache =
            Boolean(cachedConv?.parkedOnSwarmWait) &&
            cachedConv.signature === buildConvSig(conv);
          const tailSteps = isRemote ? [] : readTranscriptTailSteps(conv.cascadeId);
          const isParked = tailSteps.length > 0 ? isParkedOnSwarmWait(tailSteps) : parkedByCache;
          if (isParked) {
            conv.status = 'IDLE';
            conv.liveActivity = null;
            activeLiveActivityMemo.delete(cidLower);
            continue;
          }
        }
        const fallbackMs = conv.lastModifiedMs || conv.createdTimeMs || 0;
        const memoTaskSteps =
          activeLiveActivityMemo.get(cidLower)?.taskSteps ||
          sqliteIncrementalCursorMap.get(cidLower)?.lastTaskSteps ||
          null;
        const resolved = resolveBestLiveActivity(
          conv.cascadeId,
          hasActiveBgTasks ? conv.activeBackgroundTasks : [],
          true,
          fallbackMs,
          {
            isRemote,
            liveActivityMemoMap: activeLiveActivityMemo,
            fallbackTaskSteps: memoTaskSteps,
          }
        );
        if (resolved?.actionKey === 'swarm_wait' && !hasActiveBgTasks) {
          conv.status = 'IDLE';
          conv.liveActivity = null;
          activeLiveActivityMemo.delete(cidLower);
          continue;
        }
        conv.liveActivity = resolved;
        if (resolved) {
          activeLiveActivityMemo.set(cidLower, resolved);
        }
      } else if (conv.liveActivity.actionKey === 'swarm_wait') {
        conv.status = 'IDLE';
        conv.liveActivity = null;
        activeLiveActivityMemo.delete(conv.cascadeId.toLowerCase());
      }
    } else {
      conv.liveActivity = null;
      activeLiveActivityMemo.delete(conv.cascadeId.toLowerCase());
    }
  }

  // 按最终收敛的 rootConversationId 将所有层级的子代理挂载至对应顶层根会话下；孤儿子代理绝不提升为顶层根会话
  const subagentsByRoot = new Map();
  const conversations = [];

  for (const conv of rawConversations) {
    if (conv.probedRequestedOnly && !getEntry(conv.cascadeId)) {
      continue;
    }
    const cid = conv.cascadeId.toLowerCase();
    const rootId = (conv.rootConversationId || conv.parentConversationId || '').toLowerCase();
    const rootTarget = byId.get(rootId);
    if (conv.isSubagent || conv.isSideQuestion) {
      if (
        conv.isSideQuestion &&
        Number(conv.stepCount || 0) === 0 &&
        conv.status !== 'CASCADE_RUN_STATUS_RUNNING' &&
        cid !== reqLower
      ) {
        continue;
      }
      if (
        rootId &&
        rootId !== cid &&
        rootTarget &&
        !rootTarget.isSubagent &&
        !rootTarget.isSideQuestion
      ) {
        if (!subagentsByRoot.has(rootId)) {
          subagentsByRoot.set(rootId, []);
        }
        subagentsByRoot.get(rootId).push(conv);
      } else if (conv.isSideQuestion && cid === reqLower) {
        conversations.push(conv);
      }
    } else {
      conversations.push(conv);
    }
  }

  let titleBackfillDirty = false;
  let titleLoopCount = 0;
  for (const rootConv of conversations) {
    titleLoopCount += 1;
    if ((titleLoopCount & 23) === 0) {
      const ypTitle = sliceYielder.maybeYield();
      if (ypTitle) await ypTitle;
    }
    const cid = rootConv.cascadeId.toLowerCase();
    const isDeferredRoot = deferredCidSet.has(cid);
    const rootCached = getEntry(rootConv.cascadeId);
    const swarmManifest =
      isRemote || (isDeferredRoot && titleLoopCount > 30) ? null : getPollSwarmManifest(cid);
    const swarmTitle = String(swarmManifest?.title || rootCached?.swarmMeta?.title || '').trim();
    if (swarmTitle) {
      rootConv.swarmTitle = swarmTitle;
      if (!isMeaningfulTitle(rootConv.title, cid)) {
        rootConv.title = swarmTitle;
      }
    }
    if (!isMeaningfulTitle(rootConv.title, cid)) {
      const localSumTitle = localSummaryByLower.get(cid)?.title || '';
      let recoveredTitle = pickFirstMeaningfulTitle(cid, [
        localSumTitle,
        rootCached?.title,
      ]);
      if (!recoveredTitle && rootCached) {
        const probeKey = `${isRemote ? `${String(endpoint?.id || 'remote')}#${Number(endpoint?.instanceId || 0)}` : 'local'}::${cid}`;
        const accRev = Number(rootCached._accountingRev || 0);
        const stepsLen = Array.isArray(rootCached.steps) ? rootCached.steps.length : 0;
        const cachedProbe = stepTitleProbeMemo.get(probeKey);
        if (cachedProbe && accRev > 0 && cachedProbe.accRev === accRev && cachedProbe.stepsLen === stepsLen) {
          recoveredTitle = cachedProbe.title;
        } else if (
          rootCached._coldSteps &&
          rootCached._stepFlags &&
          rootCached._stepFlags.hasAnyTurnIndex === false
        ) {
          recoveredTitle = '';
          if (stepTitleProbeMemo.size >= MAX_STEP_TITLE_PROBE_MEMO) {
            stepTitleProbeMemo.delete(stepTitleProbeMemo.keys().next().value);
          }
          stepTitleProbeMemo.set(probeKey, { accRev, stepsLen, title: '' });
        } else {
          const titleSourceEntry = rootCached._coldSteps
            ? getHydratedEntry(rootConv.cascadeId) || rootCached
            : rootCached;
          recoveredTitle = pickFirstMeaningfulTitle(cid, [
            extractFirstStepTurnTitle(titleSourceEntry?.steps),
          ]);
          if (stepTitleProbeMemo.has(probeKey)) {
            stepTitleProbeMemo.delete(probeKey);
          } else if (stepTitleProbeMemo.size >= MAX_STEP_TITLE_PROBE_MEMO) {
            stepTitleProbeMemo.delete(stepTitleProbeMemo.keys().next().value);
          }
          stepTitleProbeMemo.set(probeKey, { accRev, stepsLen, title: recoveredTitle || '' });
        }
      }
      if (!recoveredTitle && !isRemote && (!isDeferredRoot || titleLoopCount <= 30)) {
        recoveredTitle = probeLocalFallbackTitle(
          cid,
          rootConv.diskMtimeMs || rootConv.lastModifiedMs || 0
        );
      }
      if (recoveredTitle) {
        rootConv.title = recoveredTitle;
        const curRootCached = getEntry(rootConv.cascadeId) || rootCached;
        if (curRootCached && curRootCached.title !== recoveredTitle) {
          setEntry(rootConv.cascadeId, { ...curRootCached, title: recoveredTitle });
          titleBackfillDirty = true;
        }
      }
    }
    const latestRootCached = getEntry(rootConv.cascadeId);
    if (rootConv.workspaceUri && latestRootCached && latestRootCached.workspaceUri !== rootConv.workspaceUri) {
      setEntry(rootConv.cascadeId, { ...latestRootCached, workspaceUri: rootConv.workspaceUri });
      titleBackfillDirty = true;
    }
    if (swarmManifest?.coordinator?.killed || rootConv.killed) {
      rootConv.status = 'IDLE';
      rootConv.liveActivity = null;
    }

    const subs = subagentsByRoot.get(cid) || [];
    const rpcKilledByMember = new Map();
    const mergeRpcKilled = (killedMap) => {
      if (!killedMap || typeof killedMap !== 'object') return;
      for (const [memberKey, killMs] of Object.entries(killedMap)) {
        const normMember = String(memberKey || '').trim().toLowerCase();
        if (!normMember) continue;
        const numMs = Number(killMs || 0);
        const prevMs = rpcKilledByMember.get(normMember);
        if (prevMs === undefined || numMs > prevMs) {
          rpcKilledByMember.set(normMember, numMs);
        }
      }
    };
    mergeRpcKilled(rootCached?.swarmMeta?.killedMembers);
    for (const s of subs) {
      mergeRpcKilled(getEntry(s.cascadeId)?.swarmMeta?.killedMembers);
    }

    let swarmCount = 0;
    for (const s of subs) {
      const subLower = s.cascadeId.toLowerCase();
      const mEntry = swarmManifest?.membersByCid.get(subLower) || null;
      const subCached = getEntry(s.cascadeId);
      const parsedSwarm = !s.isSideQuestion
        ? parseSwarmWorkerRole({
            role: s.subagentSpec?.role || subCached?.subagentSpec?.role || '',
            typeName: s.subagentSpec?.typeName || subCached?.subagentSpec?.typeName || '',
            agentScriptName: s.agentScriptName || subCached?.agentScriptName || '',
            memberName: mEntry?.memberName || '',
          })
        : { isSwarmWorker: false };
      if (parsedSwarm.isSwarmWorker) {
        swarmCount += 1;
        s.isSwarmWorker = true;
        s.swarmMemberName = parsedSwarm.memberName;
        s.isSwarmAuxiliary = Boolean(parsedSwarm.isAuxiliary);
        const memberKey = String(parsedSwarm.memberName || '').trim().toLowerCase();
        const rpcKilledAtMs =
          memberKey && rpcKilledByMember.has(memberKey)
            ? rpcKilledByMember.get(memberKey)
            : undefined;
        const subCreatedMs =
          s.createdTimeMs || subCached?.createdTimeMs || subCached?.steps?.[0]?.createdAtMs || 0;
        const subLastStepMs =
          subCached?.steps?.[subCached.steps.length - 1]?.createdAtMs || 0;
        const killedByRpc =
          rpcKilledAtMs !== undefined &&
          !(
            rpcKilledAtMs > 0 &&
            ((subCreatedMs > 0 && subCreatedMs > rpcKilledAtMs) ||
              subLastStepMs > rpcKilledAtMs)
          );
        s.killed = Boolean(s.killed || (mEntry ? mEntry.killed : killedByRpc));
        if (s.killed) {
          s.status = 'IDLE';
          s.liveActivity = null;
          activeLiveActivityMemo.delete(subLower);
          s.swarmState = 'killed';
        } else if (s.status === 'CASCADE_RUN_STATUS_RUNNING') {
          const parkedInManifest =
            Boolean(mEntry) &&
            (mEntry.wakeMode === 'mentions' || mEntry.wakeMode === 'anything') &&
            (!s.liveActivity || s.liveActivity.signature === 'init:0');
          if (s.liveActivity?.actionKey === 'swarm_wait' || parkedInManifest) {
            s.status = 'IDLE';
            s.liveActivity = null;
            activeLiveActivityMemo.delete(subLower);
            s.swarmState = 'waiting';
          } else {
            s.swarmState = 'working';
          }
        } else {
          s.swarmState = 'waiting';
        }
      }
    }

    subs.sort((a, b) => {
      const aSide = Boolean(a.isSideQuestion);
      const bSide = Boolean(b.isSideQuestion);
      if (aSide !== bSide) {
        return aSide ? 1 : -1;
      }
      if (
        !aSide &&
        a.parentConversationId === b.parentConversationId &&
        Number.isFinite(a.spawnOrder) &&
        Number.isFinite(b.spawnOrder) &&
        a.spawnOrder !== b.spawnOrder
      ) {
        return a.spawnOrder - b.spawnOrder;
      }
      const aStart =
        a.createdTimeMs ||
        getEntry(a.cascadeId)?.steps?.[0]?.createdAtMs ||
        a.lastModifiedMs ||
        0;
      const bStart =
        b.createdTimeMs ||
        getEntry(b.cascadeId)?.steps?.[0]?.createdAtMs ||
        b.lastModifiedMs ||
        0;
      return aStart - bStart || String(a.cascadeId).localeCompare(String(b.cascadeId));
    });
    rootConv.subagents = subs;
    rootConv.subagentCount = subs.length;
    rootConv.swarmCount = swarmCount;
    rootConv.totalStepCount =
      Number(rootConv.stepCount || 0) +
      subs.reduce((sum, s) => sum + Number(s.stepCount || 0), 0);
    const maxSubModMs = subs.reduce((m, s) => Math.max(m, s.lastModifiedMs || 0), 0);
    rootConv.groupLastModifiedMs = Math.max(rootConv.lastModifiedMs || 0, maxSubModMs);
  }

  if (titleBackfillDirty) {
    const hasRunningSessions = rawConversations.some(
      (c) => c.status === 'CASCADE_RUN_STATUS_RUNNING'
    );
    persistCacheIfNeeded({ hasRunningSessions });
  }

  conversations.sort(
    (a, b) =>
      (b.groupLastModifiedMs || b.lastModifiedMs || 0) -
      (a.groupLastModifiedMs || a.lastModifiedMs || 0)
  );
  // 本机新会话的摘要可能尚未就绪，不能把其他会话的步骤显示在当前窗口。
  const followLocalId = !isRemote && UUID_RE.test(reqLower) && !hiddenArchivedIds.has(reqLower);
  const activeConvSummary =
    (reqLower &&
      (conversations.find((c) => c.cascadeId.toLowerCase() === reqLower) ||
        conversations.find((c) =>
          (c.subagents || []).some((s) => s.cascadeId.toLowerCase() === reqLower)
        ))) ||
    (!followLocalId && conversations[0]) ||
    null;
  const safeReqId =
    requestedConvId && !/[\\/]|\.\./.test(String(requestedConvId)) ? requestedConvId : null;
  const activeCascadeId =
    activeConvSummary?.cascadeId ||
    (safeReqId && !hiddenArchivedIds.has(reqLower) ? safeReqId : null);

  return {
    conversations,
    activeConvSummary,
    activeCascadeId,
    deferredCascadeIds: snapshotDeferredCascadeIds,
  };
}
