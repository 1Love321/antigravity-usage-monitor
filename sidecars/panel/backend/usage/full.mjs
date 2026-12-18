/**
 * @fileoverview 多时间窗口解析、用量桶累加、趋势序列、月度序列与分模型/分来源聚合引擎。
 *
 * 负责将内存缓存 (`trajectoryCache`) 与外部深层统计缓存 (`loadExternalDeepStatsCache`)
 * 中的所有步骤按预设窗口（`all`, `cycle`, `5h`, `today`, `24h`, `week`, `7d`, `14d`, `30d`）与当前选定窗口
 * 进行去重遍历聚合，输出前端消费分析与模型明细所需的完整统计结构。
 */


import { ALL_CONSUMPTION_COMPUTE_FLAGS } from '../../shared/settings-normalization.mjs';
import { sameStableDynamicModelMap } from '../pricing/model-pricing.mjs';
import {
  MAX_TREND_TIMESTAMP_MS,
  accumulateStepIntoBucket,
  accumulateStepIntoModelMap,
  buildQuotaPoolCycleMap,
  buildUsageTrendSeries,
  computeFamilySessionBuckets,
  computeStepUsage,
  createUsageBucket,
  finalizeModelBreakdownMap,
  finalizeUsageBucket,
  normalizeCyclePoolFilter,
  normalizeUsageOwnerAccount,
  planUsageTrend,
  resolveCachedLocalTimeZone,
  resolveEffectiveSelectedCycleWindow,
  resolveStepPoolAssignment,
  resolveStepQuotaBillingMs,
  resolveTimeWindow,
} from './calculation.mjs';
import {
  MAX_USAGE_SNAPSHOT_ENDPOINTS,
  USAGE_SOURCE_LABELS,
  accumulateFailedAttemptIntoCongestionIfInWindow,
  accumulateStepIntoCongestion,
  accumulateStepIntoConversationMap,
  accumulateStepIntoWorkspaceMap,
  buildFamilySig,
  collectUsageEntriesToAggregate,
  createModelCongestionAccumulator,
  finalizeModelCongestion,
  finalizeTopConversationsMap,
  finalizeTopWorkspacesMap,
  lastUsageSnapshotsByEndpoint,
  nextUsageSnapshotRevision,
  normalizeWorkspaceBucket,
  sameUsageEntries,
  sameUsageWindows,
  snapshotUsageEntries,
  sortedQuotaBillingTimestamps,
  sortedUsageTimestamps,
  usageSnapshotRevisionSeq,
} from './snapshots.mjs';
import { isDeepStrictEqual } from 'node:util';

const RECENT_10M_WINDOW_MS = 10 * 60 * 1000;
const SUBAGENT_CONCURRENCY_WINDOW_MS = 3 * 60 * 1000;

/**
 * 聚合所有预设时间窗口、当前选定窗口、趋势图、年度月序列、来源占比与分模型统计。
 *
 * @param {{
 *   filterOpts?: { range?: string, startMs?: number, endMs?: number },
 *   cycleAnchors?: { fiveHourResetMs?: number, weeklyResetMs?: number },
 *   currentAccountName?: string|null,
 *   activeCascadeId?: string|null,
 *   activeFamilyCascadeIds?: Set<string>|null,
 *   resolveStepModel: StepModelResolver
 *   modelInputs?: { catalogRevision: number, dynamicModelMap: Map }
 * }} params
 */
export function aggregateMultiWindowUsage({
  filterOpts = {},
  cycleAnchors = {},
  isCustomWeeklyMode = false,
  currentAccountName = '',
  activeCascadeId = null,
  activeFamilyCascadeIds = null,
  resolveStepModel,
  quotaPoolsMap = null,
  modelInputs = null,
  endpoint = null,
}) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const endpointKey = isRemote ? String(endpoint.id || 'remote') : 'local';
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()));
  const nowMs = Date.now();
  const selectedWindow = resolveTimeWindow(
    filterOpts.range || 'all',
    filterOpts.startMs,
    filterOpts.endMs,
    nowMs,
    cycleAnchors,
    isCustomWeeklyMode
  );

  const presetKeys = ['all', 'cycle', '5h', 'today', '24h', 'week', '7d', '14d', '30d'];
  const presetWindows = {};
  const accountBuckets = {};
  const sessionBuckets = {};

  for (const k of presetKeys) {
    presetWindows[k] = resolveTimeWindow(k, 0, 0, nowMs, cycleAnchors, isCustomWeeklyMode);
    accountBuckets[k] = createUsageBucket();
    sessionBuckets[k] = createUsageBucket();
  }

  // 为每个配额池建立独立的 5h 及周限周期统计桶（按各池自身的 resetTime / weeklyResetTime 截取窗口）
  const poolCycleBuckets = buildQuotaPoolCycleMap(quotaPoolsMap, nowMs);
  const effectiveCyclePool =
    selectedWindow.key === 'cycle'
      ? normalizeCyclePoolFilter(filterOpts.pool, poolCycleBuckets)
      : 'all';
  const isScopedCyclePool = selectedWindow.key === 'cycle' && effectiveCyclePool !== 'all';
  const selectedRangeCacheKey = isScopedCyclePool
    ? `cycle:${effectiveCyclePool}`
    : selectedWindow.key;
  const hasDedicatedCarbonPool = poolCycleBuckets.has('Carbon');
  const hasDedicatedArgonPool = poolCycleBuckets.has('Argon');
  const poolByModel = new Map();
  const externalChannelBuckets = new Map();
  const billingCtxBase = modelInputs
    ? {
        dynamicModelMap: modelInputs.dynamicModelMap || null,
        runtimeBillingMode: modelInputs.runtimeBillingMode || '',
        cliBillingMode: modelInputs.cliBillingMode || '',
        hasOfficialSubscriptionBuckets: modelInputs.hasOfficialSubscriptionBuckets !== false,
      }
    : null;
  const quotaWeekBucket = createUsageBucket();
  const normalizedQuotaAccount =
    currentAccountName === null ? null : normalizeUsageOwnerAccount(currentAccountName);
  const selectedAccountBucket =
    !isScopedCyclePool && accountBuckets[selectedWindow.key]
      ? accountBuckets[selectedWindow.key]
      : createUsageBucket();
  const selectedSessionBucket =
    !isScopedCyclePool && sessionBuckets[selectedWindow.key]
      ? sessionBuckets[selectedWindow.key]
      : createUsageBucket();
  const perModelStats = new Map();
  const perConvStats = new Map();
  const perWorkspaceStats = new Map();
  const congestionAcc = createModelCongestionAccumulator();
  const selectedWindowSteps = [];
  let earliestSelectedStepMs = Infinity;
  let latestSelectedStepMs = 0;
  let earliestActiveCyclePoolStartMs = Infinity;

  const cf = modelInputs?.consumptionFlags || ALL_CONSUMPTION_COMPUTE_FLAGS;
  const consumptionFlagsSig = String(cf.sig || '');
  const currentYear = new Date(nowMs).getFullYear();
  const monthBoundsMs = cf.monthly
    ? Array.from({ length: 13 }, (_, idx) => new Date(currentYear, idx, 1).getTime())
    : null;
  const yearStartMs = monthBoundsMs ? monthBoundsMs[0] : 0;
  const nextYearStartMs = monthBoundsMs ? monthBoundsMs[12] : 0;
  const monthlySeries = cf.monthly
    ? Array.from({ length: 12 }, (_, idx) => ({
        month: idx + 1,
        label: `${idx + 1}月`,
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        responseTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        unpricedCalls: 0,
        perModelStats: new Map(),
      }))
    : null;

  const perSourceStats = new Map();
  const allEntriesToAggregate = collectUsageEntriesToAggregate(familySet, endpoint);
  const familySig = buildFamilySig(familySet);

  const timeZone = modelInputs ? resolveCachedLocalTimeZone() : '';
  const quotaWindows = Array.from(poolCycleBuckets, ([key, { start5hMs, startWkMs }]) => [
    { key: `${key}:5h`, startMs: start5hMs, endMs: nowMs },
    { key: `${key}:week`, startMs: startWkMs, endMs: nowMs },
  ]).flat();
  if (poolCycleBuckets.size > 0) {
    quotaWindows.push(
      { key: '__pool__:recent10m', startMs: nowMs - RECENT_10M_WINDOW_MS, endMs: nowMs },
      { key: '__pool__:recentSubagent', startMs: nowMs - SUBAGENT_CONCURRENCY_WINDOW_MS, endMs: nowMs }
    );
  }
  const windows = [selectedWindow, ...Object.values(presetWindows), ...quotaWindows];
  const endpointInstanceId = endpoint?.isRemote ? Number(endpoint.instanceId || 0) : 0;
  const snapshot = lastUsageSnapshotsByEndpoint.get(endpointKey) || null;
  const sameSnapshot = modelInputs && snapshot && timeZone === snapshot.timeZone &&
    endpointInstanceId === Number(snapshot.endpointInstanceId || 0) &&
    currentYear === snapshot.currentYear &&
    Boolean(isCustomWeeklyMode) === Boolean(snapshot.isCustomWeeklyMode) &&
    normalizedQuotaAccount === snapshot.normalizedQuotaAccount &&
    modelInputs.catalogRevision === snapshot.modelInputs.catalogRevision &&
    Number(modelInputs.phaseEpoch || 0) === Number(snapshot.modelInputs.phaseEpoch || 0) &&
    (modelInputs.runtimeBillingMode || '') === (snapshot.modelInputs.runtimeBillingMode || '') &&
    (modelInputs.cliBillingMode || '') === (snapshot.modelInputs.cliBillingMode || '') &&
    (modelInputs.externalChannelBindingsSig || '') ===
      (snapshot.modelInputs.externalChannelBindingsSig || '') &&
    Boolean(modelInputs.hasOfficialSubscriptionBuckets !== false) ===
      Boolean(snapshot.modelInputs.hasOfficialSubscriptionBuckets !== false) &&
    consumptionFlagsSig === String(snapshot.consumptionFlagsSig || '') &&
    sameStableDynamicModelMap(modelInputs.dynamicModelMap, snapshot.modelInputs.dynamicModelMap) &&
    sameUsageEntries(snapshot.entries, allEntriesToAggregate);
  const previous = sameSnapshot ? snapshot.ranges.get(selectedRangeCacheKey) : null;
  if (previous) {
    // 时钟继续前进，只有实际有步骤跨过窗口边界时才重新聚合。
    const probeEffectiveWin =
      selectedWindow.key === 'cycle'
        ? resolveEffectiveSelectedCycleWindow({
            selectedWindow,
            effectiveCyclePool,
            isCustomWeeklyMode,
            cycleAnchors,
            nowMs,
            poolCycleBuckets,
            quotaPoolsMap,
            earliestActiveCyclePoolStartMs: previous.earliestActiveCyclePoolStartMs,
            earliestSelectedStepMs: previous.earliest,
          })
        : selectedWindow;
    const effectivePrevWin =
      selectedWindow.key === 'cycle' && previous.effectiveSelectedWindow
        ? { ...probeEffectiveWin, endMs: nowMs }
        : selectedWindow;
    const trend = planUsageTrend(effectivePrevWin, nowMs, previous.earliest, previous.latest);
    if (
      Boolean(effectivePrevWin.isFallbackWeek) ===
        Boolean(previous.effectiveSelectedWindow?.isFallbackWeek) &&
      trend.hourly === previous.trend.hourly &&
      trend.stepMs === previous.trend.stepMs &&
      trend.first === previous.trend.first &&
      trend.last === previous.trend.last &&
      sameUsageWindows(
        previous.windows,
        windows,
        (snapshot.dates ??= sortedUsageTimestamps(allEntriesToAggregate)),
        (snapshot.quotaDates ??= sortedQuotaBillingTimestamps(allEntriesToAggregate, nowMs))
      )
    ) {
      snapshot.ranges.delete(selectedRangeCacheKey);
      snapshot.ranges.set(selectedRangeCacheKey, previous);
      if (previous.familySig === familySig) {
        return {
          ...previous.result,
          usageRevision: snapshot.revision,
          selectedWindow: effectivePrevWin,
          trendStartMs: trend.start,
          trendEndMs: trend.end,
        };
      }
      const { finalizedSelectedSession: nextSelSession, sessionPresets } =
        computeFamilySessionBuckets({
          entries: allEntriesToAggregate,
          familySet,
          presetKeys,
          presetWindows,
          selectedWindow,
          effectiveCyclePool,
          isCustomWeeklyMode,
          poolCycleBuckets,
          normalizedQuotaAccount,
          nowMs,
          resolveStepModel,
          modelInputs,
        });
      const prevPresets = previous.result.finalizedPresets || {};
      const nextFinalizedPresets = {};
      for (const k of presetKeys) {
        nextFinalizedPresets[k] = {
          ...(prevPresets[k] || { label: presetWindows[k].label }),
          session: sessionPresets[k],
        };
      }
      return {
        ...previous.result,
        usageRevision: snapshot.revision,
        selectedWindow: effectivePrevWin,
        trendStartMs: trend.start,
        trendEndMs: trend.end,
        finalizedSelectedSession: nextSelSession,
        finalizedPresets: nextFinalizedPresets,
      };
    }
  }

  accumulateMultiWindowEntries();

  const finalizedMonthlySeries = cf.monthly
    ? monthlySeries.map(({ perModelStats: monthModelMap, ...mBucket }) => ({
        ...mBucket,
        costUsd: +mBucket.costUsd.toFixed(4),
        models: finalizeModelBreakdownMap(monthModelMap),
      }))
    : [];

  // 构建当前选定时间窗口的自适应自然整点/整日趋势序列 (trendSeries)
  const effectiveSelectedWindow = resolveEffectiveSelectedCycleWindow({
    selectedWindow,
    effectiveCyclePool,
    isCustomWeeklyMode,
    cycleAnchors,
    nowMs,
    poolCycleBuckets,
    quotaPoolsMap,
    earliestActiveCyclePoolStartMs,
    earliestSelectedStepMs,
  });
  const { trend, trendStartMs, trendEndMs, trendSeries } = cf.trend
    ? buildUsageTrendSeries(
        selectedWindow,
        effectiveSelectedWindow,
        selectedWindowSteps,
        nowMs,
        earliestSelectedStepMs,
        latestSelectedStepMs
      )
    : (() => {
        const planned = planUsageTrend(
          effectiveSelectedWindow,
          nowMs,
          earliestSelectedStepMs,
          latestSelectedStepMs
        );
        return {
          trend: planned,
          trendStartMs: planned.start,
          trendEndMs: planned.end,
          trendSeries: [],
        };
      })();

  const finalizedPresets = {};
  for (const k of presetKeys) {
    finalizedPresets[k] = {
      label: presetWindows[k].label,
      session: finalizeUsageBucket(sessionBuckets[k]),
      account: finalizeUsageBucket(accountBuckets[k]),
    };
  }

  const finalizedSelectedSession = finalizeUsageBucket(selectedSessionBucket);
  const finalizedSelectedAccount = finalizeUsageBucket(selectedAccountBucket);

  const sourcesBreakdown = cf.sources
    ? Array.from(perSourceStats.values())
        .filter((s) => s.totalTokens > 0 || s.calls > 0)
        .map(({ perModelStats: sourceModelMap, ...s }) => ({
          ...s,
          costUsd: +s.costUsd.toFixed(2),
          models: finalizeModelBreakdownMap(sourceModelMap),
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls)
    : [];

  const todayBucket = finalizedPresets.today.account;
  const weekBucket = finalizedPresets.week.account;
  const finalizedQuotaWeekBucket = finalizeUsageBucket(quotaWeekBucket);
  const modelBreakdown = cf.modelBreakdown ? finalizeModelBreakdownMap(perModelStats) : [];
  const topConversations = cf.topConversations ? finalizeTopConversationsMap(perConvStats) : [];
  const topWorkspaces = cf.topWorkspaces ? finalizeTopWorkspacesMap(perWorkspaceStats) : [];
  const { modelCongestion } = cf.congestion
    ? finalizeModelCongestion(congestionAcc)
    : { modelCongestion: [] };

  const formatCycleSummary = (b) => {
    const fin = finalizeUsageBucket(b);
    return {
      calls: fin.calls,
      tokens: fin.totalTokens,
      inputTokens: fin.inputTokens,
      cacheReadTokens: fin.cacheReadTokens,
      outputTokens: fin.outputTokens,
      costUsd: fin.costUsd,
      unpricedCalls: fin.unpricedCalls,
    };
  };

  const poolCycleStats = new Map();
  let rawPoolsWeeklyCalls = 0;
  let rawPoolsWeeklyTokens = 0;
  let rawPoolsWeeklyCostUsd = 0;
  let rawPoolsWeeklyUnpricedCalls = 0;
  const serializeModelCosts = (mMap) => {
    const out = {};
    if (!(mMap instanceof Map)) return out;
    for (const [mKey, costVal] of mMap.entries()) {
      if (mKey && Number.isFinite(costVal) && costVal > 0) {
        out[mKey] = +costVal.toFixed(6);
      }
    }
    return out;
  };
  const serializeModelTokens = (mMap) => {
    const out = {};
    if (!(mMap instanceof Map)) return out;
    for (const [mKey, tokVal] of mMap.entries()) {
      if (mKey && Number.isFinite(tokVal) && tokVal > 0) {
        out[mKey] = Math.round(tokVal);
      }
    }
    return out;
  };
  for (const [poolKey, entry] of poolCycleBuckets.entries()) {
    let recent10mCostUsd = 0;
    for (const sStat of entry.recent10mSessions.values()) {
      recent10mCostUsd += sStat.costUsd;
    }
    poolCycleStats.set(poolKey, {
      cycle5h: formatCycleSummary(entry.b5h),
      cycleWeekly: formatCycleSummary(entry.bWk),
      pricedTokens5h: Math.round(entry.pricedTokens5h || 0),
      pricedTokensWeekly: Math.round(entry.pricedTokensWk || 0),
      exactCost5hUsd: +entry.b5h.costUsd.toFixed(6),
      exactCostWeeklyUsd: +entry.bWk.costUsd.toFixed(6),
      modelCosts5h: serializeModelCosts(entry.modelCosts5h),
      modelCostsWeekly: serializeModelCosts(entry.modelCostsWk),
      modelTokens5h: serializeModelTokens(entry.modelTokens5h),
      modelTokensWeekly: serializeModelTokens(entry.modelTokensWk),
      recent10m: {
        lastActivityMs: entry.lastActivityMs,
        activeSessionCount: entry.recent10mSessions.size,
        costUsd: +recent10mCostUsd.toFixed(4),
      },
    });
    rawPoolsWeeklyCalls += entry.bWk.calls;
    rawPoolsWeeklyTokens += entry.bWk.totalTokens;
    rawPoolsWeeklyCostUsd += entry.bWk.costUsd;
    rawPoolsWeeklyUnpricedCalls += entry.bWk.unpricedCalls || 0;
  }
  const poolsWeeklySummary =
    poolCycleBuckets.size > 0
      ? {
          calls: rawPoolsWeeklyCalls,
          tokens: rawPoolsWeeklyTokens,
          costUsd: +rawPoolsWeeklyCostUsd.toFixed(2),
          unpricedCalls: rawPoolsWeeklyUnpricedCalls,
        }
      : null;

  const externalChannelStats = new Map();
  for (const [chKey, chEntry] of externalChannelBuckets.entries()) {
    externalChannelStats.set(chKey, {
      channelKey: chKey,
      total: formatCycleSummary(chEntry.bTotal),
      models: chEntry.models,
      sources: chEntry.sources,
    });
  }

  let resolvedUsageRevision = usageSnapshotRevisionSeq;
  let activeSnap = snapshot;
  if (modelInputs) {
    if (!sameSnapshot) {
      resolvedUsageRevision = nextUsageSnapshotRevision();
      activeSnap = {
        revision: resolvedUsageRevision,
        endpointInstanceId,
        timeZone,
        modelInputs,
        currentYear,
        isCustomWeeklyMode: Boolean(isCustomWeeklyMode),
        normalizedQuotaAccount,
        consumptionFlagsSig,
        // 聚合缓存只需判断步骤是否变化，避免把已从轨迹热缓存淘汰的详情留在内存中。
        entries: snapshotUsageEntries(allEntriesToAggregate),
        dates: null,
        ranges: new Map(),
        selectedRanges: new Map(),
      };
      lastUsageSnapshotsByEndpoint.delete(endpointKey);
      if (lastUsageSnapshotsByEndpoint.size >= MAX_USAGE_SNAPSHOT_ENDPOINTS) {
        const oldestKey = lastUsageSnapshotsByEndpoint.keys().next().value;
        if (oldestKey !== undefined) lastUsageSnapshotsByEndpoint.delete(oldestKey);
      }
      lastUsageSnapshotsByEndpoint.set(endpointKey, activeSnap);
    } else if (previous) {
      resolvedUsageRevision = nextUsageSnapshotRevision();
      activeSnap.revision = resolvedUsageRevision;
      activeSnap.ranges.clear();
      activeSnap.selectedRanges?.clear?.();
    } else {
      resolvedUsageRevision = activeSnap.revision;
    }
  } else {
    resolvedUsageRevision = nextUsageSnapshotRevision();
  }

  const result = {
    usageRevision: resolvedUsageRevision,
    selectedWindow: effectiveSelectedWindow,
    trendStartMs,
    trendEndMs,
    finalizedSelectedSession,
    finalizedSelectedAccount,
    finalizedPresets,
    trendSeries,
    sourcesBreakdown,
    currentYear,
    monthlySeries: finalizedMonthlySeries,
    todayBucket,
    weekBucket,
    quotaWeekBucket: finalizedQuotaWeekBucket,
    modelBreakdown,
    topConversations,
    topWorkspaces,
    modelCongestion,
    poolCycleStats,
    poolsWeeklySummary,
    externalChannelStats,
  };
  if (modelInputs && activeSnap) {
    const { ranges } = activeSnap;
    ranges.delete(selectedRangeCacheKey);
    ranges.set(selectedRangeCacheKey, {
      familySig,
      windows,
      selectedWindow,
      effectiveSelectedWindow,
      earliestActiveCyclePoolStartMs,
      trend,
      result,
      earliest: earliestSelectedStepMs,
      latest: latestSelectedStepMs,
    });
    // 缓存各时间窗口的完整多窗口聚合结果，同快照复用时亚毫秒命中。
    if (ranges.size > 16) ranges.delete(ranges.keys().next().value);
  }
  return result;

  function accumulateMultiWindowEntries() {
    const extChannelBindings = modelInputs?.externalChannelBindings || null;

    for (const entry of allEntriesToAggregate) {
      const { cascadeId, isCurrentConv } = entry;
      const rawCascadeId = String(entry.rawCascadeId || cascadeId || '');
      const entryOwner = normalizeUsageOwnerAccount(entry.accountName);
      const srcKey = entry.appSource || 'standalone';
      const srcName = USAGE_SOURCE_LABELS[srcKey] || `Antigravity (${srcKey})`;
      const workspace = normalizeWorkspaceBucket(entry.workspaceUri);
      const entryBillingCtx = billingCtxBase
        ? { ...billingCtxBase, entryAppSource: srcKey }
        : { entryAppSource: srcKey };

      const entrySteps = entry.steps || [];
      for (let sIdx = 0; sIdx < entrySteps.length; sIdx++) {
        const st = entrySteps[sIdx];
        if (!st || typeof st !== 'object') continue;
        if (st.isFailedAttemptStep) {
          if (cf.congestion) {
            accumulateFailedAttemptIntoCongestionIfInWindow({
              congestionAcc,
              st,
              entryOwner,
              selectedWindow,
              weekStartMs: presetWindows.week.startMs,
              cycleStartFallbackMs: presetWindows.cycle.startMs,
              effectiveCyclePool,
              isCustomWeeklyMode,
              normalizedQuotaAccount,
              nowMs,
              resolveStepModel,
              poolCycleBuckets,
              poolByModel,
              hasDedicatedCarbonPool,
              hasDedicatedArgonPool,
              entryBillingCtx,
            });
          }
          continue;
        }
        const nextSt = entrySteps[sIdx + 1] || null;
        const stepOwner = normalizeUsageOwnerAccount(st.accountName) || entryOwner;
        const includeInQuotaPools =
          normalizedQuotaAccount === null
            ? false
            : normalizedQuotaAccount === '' || stepOwner === ''
              ? true
              : stepOwner === normalizedQuotaAccount;
        const mInfo = resolveStepModel(st);
        const stepUsage = computeStepUsage(st, mInfo.pricing);
        const { inTok, cacheTok, outTok, thinkTok, respTok, stepTotalTokens, stepCost, resolvedCost, unpriced } = stepUsage;
        const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
        const qMs = resolveStepQuotaBillingMs(st, nextSt, nowMs);

        if (cf.monthly && tMs >= yearStartMs && tMs < nextYearStartMs) {
          let monthIdx = 11;
          for (let m = 0; m < 12; m++) {
            if (tMs < monthBoundsMs[m + 1]) {
              monthIdx = m;
              break;
            }
          }
          const mBucket = monthlySeries[monthIdx];
          if (mBucket) {
            mBucket.calls += 1;
            mBucket.inputTokens += inTok;
            mBucket.cacheReadTokens += cacheTok;
            mBucket.responseTokens += respTok;
            mBucket.thinkingTokens += thinkTok;
            mBucket.totalTokens += stepTotalTokens;
            mBucket.costUsd += resolvedCost;
            mBucket.unpricedCalls = (mBucket.unpricedCalls || 0) + unpriced;
            accumulateStepIntoModelMap(mBucket.perModelStats, st, mInfo, stepCost);
          }
        }

        const stepPool = resolveStepPoolAssignment(
          st,
          mInfo,
          poolCycleBuckets,
          poolByModel,
          hasDedicatedCarbonPool,
          hasDedicatedArgonPool,
          entryBillingCtx
        );
        const poolBucketEntry = stepPool.bucket;

        if (
          stepPool.billingChannel &&
          stepPool.billingChannel !== 'official' &&
          (normalizedQuotaAccount === null || includeInQuotaPools) &&
          qMs > 0 &&
          qMs <= nowMs
        ) {
          const chBind = extChannelBindings ? extChannelBindings[stepPool.billingChannel] : null;
          const chSinceMs = Math.max(0, Number(chBind?.sinceMs || 0));
          const activeSrcs = Array.isArray(chBind?.activeSources) ? chBind.activeSources : [];
          const mismatchedOldSource = Boolean(
            activeSrcs.length > 0 &&
              stepPool.externalSource &&
              !activeSrcs.includes(stepPool.externalSource)
          );
          if (qMs >= chSinceMs && !mismatchedOldSource) {
            let chBucket = externalChannelBuckets.get(stepPool.billingChannel);
            if (!chBucket) {
              chBucket = {
                bTotal: createUsageBucket(),
                models: [],
                sources: [],
              };
              externalChannelBuckets.set(stepPool.billingChannel, chBucket);
            }
            accumulateStepIntoBucket(chBucket.bTotal, stepUsage, cascadeId);
            const cleanModel = mInfo.baseLabel || mInfo.label || '';
            if (cleanModel && !chBucket.models.includes(cleanModel) && chBucket.models.length < 6) {
              chBucket.models.push(cleanModel);
            }
            if (
              stepPool.externalSource &&
              !chBucket.sources.includes(stepPool.externalSource) &&
              chBucket.sources.length < 4
            ) {
              chBucket.sources.push(stepPool.externalSource);
            }
          }
        }

        if (includeInQuotaPools && poolBucketEntry && qMs > 0 && qMs <= nowMs) {
          if (qMs > poolBucketEntry.lastActivityMs) {
            poolBucketEntry.lastActivityMs = qMs;
          }
          if (qMs >= nowMs - RECENT_10M_WINDOW_MS) {
            const isActiveSubagentStep =
              Boolean(rawCascadeId) &&
              rawCascadeId !== cascadeId &&
              qMs >= nowMs - SUBAGENT_CONCURRENCY_WINDOW_MS;
            const sessKey = String((isActiveSubagentStep ? rawCascadeId : cascadeId) || '');
            let sessStat = poolBucketEntry.recent10mSessions.get(sessKey);
            if (!sessStat) {
              sessStat = { costUsd: 0, calls: 0, lastActivityMs: 0 };
              poolBucketEntry.recent10mSessions.set(sessKey, sessStat);
            }
            sessStat.costUsd += stepUsage.resolvedCost;
            sessStat.calls += 1;
            if (qMs > sessStat.lastActivityMs) sessStat.lastActivityMs = qMs;
          }
          const quotaModelKey = mInfo.baseLabel || mInfo.label || '';
          if (qMs >= poolBucketEntry.start5hMs) {
            accumulateStepIntoBucket(poolBucketEntry.b5h, stepUsage, cascadeId);
            if (stepUsage.resolvedCost > 0 && stepTotalTokens > 0) {
              poolBucketEntry.pricedTokens5h += stepTotalTokens;
            }
            if (quotaModelKey && stepUsage.resolvedCost > 0) {
              poolBucketEntry.modelCosts5h.set(
                quotaModelKey,
                (poolBucketEntry.modelCosts5h.get(quotaModelKey) || 0) + stepUsage.resolvedCost
              );
              if (stepTotalTokens > 0) {
                poolBucketEntry.modelTokens5h.set(
                  quotaModelKey,
                  (poolBucketEntry.modelTokens5h.get(quotaModelKey) || 0) + stepTotalTokens
                );
              }
            }
          }
          if (qMs >= poolBucketEntry.startWkMs) {
            accumulateStepIntoBucket(poolBucketEntry.bWk, stepUsage, cascadeId);
            if (stepUsage.resolvedCost > 0 && stepTotalTokens > 0) {
              poolBucketEntry.pricedTokensWk += stepTotalTokens;
            }
            if (quotaModelKey && stepUsage.resolvedCost > 0) {
              poolBucketEntry.modelCostsWk.set(
                quotaModelKey,
                (poolBucketEntry.modelCostsWk.get(quotaModelKey) || 0) + stepUsage.resolvedCost
              );
              if (stepTotalTokens > 0) {
                poolBucketEntry.modelTokensWk.set(
                  quotaModelKey,
                  (poolBucketEntry.modelTokensWk.get(quotaModelKey) || 0) + stepTotalTokens
                );
              }
            }
          }
        }

        let inCurrentCycle = false;
        if (qMs > 0 && qMs <= nowMs) {
          if (isCustomWeeklyMode) {
            inCurrentCycle = tMs >= presetWindows.week.startMs;
          } else if (poolCycleBuckets.size > 0) {
            const effCycleStartMs = poolBucketEntry
              ? poolBucketEntry.startWkMs
              : presetWindows.cycle.startMs;
            inCurrentCycle = includeInQuotaPools && qMs >= effCycleStartMs;
          } else {
            inCurrentCycle = includeInQuotaPools && qMs >= presetWindows.cycle.startMs;
          }
        }

        for (const k of presetKeys) {
          const w = presetWindows[k];
          const cmpMs = k === '5h' || k === 'week' ? qMs : tMs;
          const matchesPreset =
            k === 'all'
              ? true
              : k === 'cycle'
                ? inCurrentCycle
                : cmpMs > 0 && cmpMs >= w.startMs && cmpMs <= w.endMs;
          if (matchesPreset) {
            accumulateStepIntoBucket(accountBuckets[k], stepUsage, cascadeId);
            if (isCurrentConv) {
              accumulateStepIntoBucket(sessionBuckets[k], stepUsage, cascadeId);
            }
            if (k === 'week' && includeInQuotaPools) {
              accumulateStepIntoBucket(quotaWeekBucket, stepUsage, cascadeId);
            }
          }
        }

        const selCmpMs =
          selectedWindow.key === '5h' || selectedWindow.key === 'week' ? qMs : tMs;
        const inSelectedWindow =
          selectedWindow.key === 'all'
            ? true
            : selectedWindow.key === 'cycle'
              ? inCurrentCycle && (effectiveCyclePool === 'all' || stepPool.poolKey === effectiveCyclePool)
              : selCmpMs > 0 && selCmpMs >= selectedWindow.startMs && selCmpMs <= selectedWindow.endMs;

        if (inSelectedWindow) {
          if (
            selectedWindow.key === 'cycle' &&
            !isCustomWeeklyMode &&
            poolBucketEntry &&
            poolBucketEntry.startWkMs < earliestActiveCyclePoolStartMs
          ) {
            earliestActiveCyclePoolStartMs = poolBucketEntry.startWkMs;
          }
          if (selectedWindow.key === 'custom' || isScopedCyclePool) {
            accumulateStepIntoBucket(selectedAccountBucket, stepUsage, cascadeId);
            if (isCurrentConv) {
              accumulateStepIntoBucket(selectedSessionBucket, stepUsage, cascadeId);
            }
          }
          if (tMs > 0) {
            if (tMs < earliestSelectedStepMs) earliestSelectedStepMs = tMs;
            if (tMs > latestSelectedStepMs && tMs <= MAX_TREND_TIMESTAMP_MS) latestSelectedStepMs = tMs;
            if (cf.trend) {
              selectedWindowSteps.push({
                tMs,
                tokens: stepTotalTokens,
                inputTokens: inTok,
                cacheReadTokens: cacheTok,
                outputTokens: outTok,
                thinkingTokens: thinkTok,
                responseTokens: respTok,
                costUsd: resolvedCost,
                unpricedCalls: unpriced,
                mInfo,
                modelKey: st.modelKey || '',
                responseModel: st.responseModel || '',
              });
            }
          }

          if (cf.sources) {
            if (!perSourceStats.has(srcKey)) {
              perSourceStats.set(srcKey, {
                name: srcName,
                calls: 0,
                inputTokens: 0,
                cacheReadTokens: 0,
                responseTokens: 0,
                thinkingTokens: 0,
                totalTokens: 0,
                costUsd: 0,
                perModelStats: new Map(),
              });
            }
            const sAgg = perSourceStats.get(srcKey);
            sAgg.calls += 1;
            sAgg.inputTokens += inTok;
            sAgg.cacheReadTokens += cacheTok;
            sAgg.responseTokens += respTok;
            sAgg.thinkingTokens += thinkTok;
            sAgg.totalTokens += stepTotalTokens;
            sAgg.costUsd += resolvedCost;
            sAgg.unpricedCalls = (sAgg.unpricedCalls || 0) + unpriced;
            accumulateStepIntoModelMap(sAgg.perModelStats, st, mInfo, stepCost);
          }

          if (cf.modelBreakdown) {
            accumulateStepIntoModelMap(perModelStats, st, mInfo, stepCost);
          }
          if (cf.congestion) {
            accumulateStepIntoCongestion(congestionAcc, st, mInfo, tMs);
          }
          if (cf.topConversations) {
            accumulateStepIntoConversationMap(
              perConvStats,
              entry,
              srcKey,
              srcName,
              stepUsage,
              tMs,
              st,
              mInfo,
              stepCost
            );
          }
          if (cf.topWorkspaces) {
            accumulateStepIntoWorkspaceMap(
              perWorkspaceStats,
              entry,
              workspace,
              stepUsage,
              tMs,
              st,
              mInfo,
              stepCost
            );
          }
        }
      }
    }
  }
}
