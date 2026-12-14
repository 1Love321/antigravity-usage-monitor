/** @fileoverview quick/running/列表、容量、配额和安全监控的显示投影。 */

import { buildSafetyMonitorModelBreakdown, correlateSafetyReviewsToSteps } from '../safety/log-format.mjs';
import { classifySubagentDisplayMeta, roundSessionCost } from './agents.mjs';
import {
  computeStepCost,
  formatUpstreamModelId,
  isArgonModelIdentifier,
  isCarbonModelIdentifier,
  sameStableDynamicModelMap,
} from '../pricing/model-pricing.mjs';
import { extractActiveContextTelemetry, findTrajectoryCacheEntry } from './steps.mjs';
import { extractLiveActivity } from '../metrics/activity.mjs';
import { getNextMondayResetIso } from '../usage/calculation.mjs';
import { isDeepStrictEqual } from 'node:util';
import { normalizeWorkspaceBucket } from '../usage/snapshots.mjs';
import { roundMetric, speedMetric } from '../metrics/measurement.mjs';

const MAX_RECENT_QUICK_STATS = 30;
function collectExternalActiveToolIntervals({
  activeFamilyCascadeIds,
  conversations,
  cacheStore,
  minSpanMs,
  maxSpanMs,
}) {
  if (!Array.isArray(conversations) || conversations.length === 0) return null;
  if (!(minSpanMs > 0) || !(maxSpanMs >= minSpanMs)) return null;
  const intervals = [];
  const checkCascade = (cid, lastModMs) => {
    const cleanId = String(cid || '').trim().toLowerCase();
    if (!cleanId || activeFamilyCascadeIds?.has(cleanId)) return;
    if (lastModMs > 0 && lastModMs < minSpanMs - 180_000) return;
    const entry = findTrajectoryCacheEntry(cid, cacheStore);
    const steps = entry?.steps;
    if (Array.isArray(steps) && steps.length > 0) {
      for (let i = 0; i < steps.length; i += 1) {
        const st = steps[i];
        if (!st || st.hasToolCalls !== true || st.isCompactionStep || st.isImageGenStep) continue;
        const t0 = Number(st.createdAtMs) || 0;
        if (!(t0 > 0) || t0 > maxSpanMs + 500 || t0 + 180_000 < minSpanMs) continue;
        const nextT0 = i + 1 < steps.length ? Number(steps[i + 1]?.createdAtMs) || 0 : 0;
        const genSec = Math.max(0, Number(st.totalDurationSec ?? st.streamDurationSec ?? 0) || 0);
        const maxEnd =
          t0 + (genSec > 0 ? Math.min(180_000, Math.round(genSec * 1000) + 45_000) : 75_000);
        const winEnd = nextT0 > t0 ? Math.min(nextT0 + 500, maxEnd) : maxEnd;
        intervals.push([t0 - 500, winEnd]);
      }
      return;
    }
    if (lastModMs > 0 && lastModMs >= minSpanMs - 60_000 && lastModMs <= maxSpanMs + 60_000) {
      intervals.push([Math.max(0, lastModMs - 90_000), lastModMs + 1000]);
    }
  };
  for (let i = 0; i < conversations.length; i += 1) {
    const c = conversations[i];
    if (!c) continue;
    checkCascade(c.cascadeId, Number(c.groupLastModifiedMs || c.lastModifiedMs) || 0);
    if (Array.isArray(c.subagents)) {
      for (let j = 0; j < c.subagents.length; j += 1) {
        const sub = c.subagents[j];
        if (sub) checkCascade(sub.cascadeId, Number(sub.lastModifiedMs) || 0);
      }
    }
  }
  return intervals.length > 0 ? intervals : null;
}

export function appendSafetyModelsToBreakdown(baseBreakdown, safetyRange, poolFilter = '') {
  const base = Array.isArray(baseBreakdown) ? baseBreakdown : [];
  if ((poolFilter && poolFilter !== 'all') || !safetyRange) return base;
  const safetyModels = buildSafetyMonitorModelBreakdown(safetyRange);
  if (safetyModels.length === 0) return base;
  return [...base, ...safetyModels];
}

export function attachSafetyReviewsToActiveConversation(
  activeConversation,
  {
    enabled = false,
    isRemote = false,
    safetyMonitorSnapshot = null,
    activeFamilyCascadeIds = null,
    conversations = null,
    cacheStore = null,
  } = {}
) {
  if (!enabled || isRemote || !activeConversation) return activeConversation;
  const reviewEvents = safetyMonitorSnapshot?.recentReviewEvents;
  if (!Array.isArray(reviewEvents) || reviewEvents.length === 0) return activeConversation;

  const agentStepLists = [];
  const mainSteps = Array.isArray(activeConversation.recentSteps)
    ? activeConversation.recentSteps
    : [];
  if (mainSteps.length > 0) {
    agentStepLists.push({ agentId: 'main', steps: mainSteps });
  }
  const agents = Array.isArray(activeConversation.agents) ? activeConversation.agents : [];
  for (let i = 0; i < agents.length; i += 1) {
    const ag = agents[i];
    if (
      ag &&
      Array.isArray(ag.recentSteps) &&
      ag.recentSteps.length > 0 &&
      ag.recentSteps !== mainSteps
    ) {
      agentStepLists.push({ agentId: ag.agentId || String(i), steps: ag.recentSteps });
    }
  }
  if (agentStepLists.length === 0) return activeConversation;

  let minSpanMs = Infinity;
  let maxSpanMs = 0;
  for (let a = 0; a < agentStepLists.length; a += 1) {
    const list = agentStepLists[a].steps;
    for (let i = 0; i < list.length; i += 1) {
      const ts = Number(list[i]?.createdAtMs) || 0;
      if (ts > 0) {
        if (ts < minSpanMs) minSpanMs = ts;
        if (ts > maxSpanMs) maxSpanMs = ts;
      }
    }
  }
  if (!(maxSpanMs > 0) || !Number.isFinite(minSpanMs)) return activeConversation;

  const otherActiveIntervals = collectExternalActiveToolIntervals({
    activeFamilyCascadeIds,
    conversations,
    cacheStore,
    minSpanMs,
    maxSpanMs,
  });
  const matchedByStep = correlateSafetyReviewsToSteps(agentStepLists, reviewEvents, {
    otherActiveIntervals,
    modelAliases: safetyMonitorSnapshot?.discoveredModelAliases || null,
  });
  if (matchedByStep.size === 0) return activeConversation;

  const mapSteps = (list) => {
    if (!Array.isArray(list) || list.length === 0) return list;
    let changed = false;
    const next = list.map((st) => {
      const hit = matchedByStep.get(st);
      if (!hit) return st;
      changed = true;
      return { ...st, safetyReview: hit.safetyReview, safetyReviewSig: hit.safetyReviewSig };
    });
    return changed ? next : list;
  };

  const nextMainSteps = mapSteps(activeConversation.recentSteps);
  let agentsChanged = false;
  const nextAgents = agents.map((ag) => {
    if (!ag || !Array.isArray(ag.recentSteps) || ag.recentSteps.length === 0) return ag;
    const mapped = ag.recentSteps === mainSteps ? nextMainSteps : mapSteps(ag.recentSteps);
    if (mapped === ag.recentSteps) return ag;
    agentsChanged = true;
    return { ...ag, recentSteps: mapped };
  });

  if (nextMainSteps === activeConversation.recentSteps && !agentsChanged) {
    return activeConversation;
  }
  return {
    ...activeConversation,
    recentSteps: nextMainSteps,
    agents: agentsChanged ? nextAgents : activeConversation.agents,
  };
}

export function createEmptyCycleSummary() {
  return {
    calls: 0,
    tokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    unpricedCalls: 0,
  };
}

export function resolveActivePoolKeyFromStep(latestFamilyStep, quotaPoolsMap) {
  const stepChannel = latestFamilyStep?.billingChannel || 'official';
  if (stepChannel && stepChannel !== 'official') {
    return {
      activePoolKey: 'Unknown',
      isExternalChannel: true,
      billingChannel: stepChannel,
      matchedActivePool: null,
      activeLive5h: null,
      activeLiveWeekly: null,
    };
  }
  const hasResolvedStepModel = Boolean(
    latestFamilyStep && latestFamilyStep.modelKey && latestFamilyStep.modelKey !== 'unknown'
  );
  const latestIsCarbon = hasResolvedStepModel
    ? isCarbonModelIdentifier(
        latestFamilyStep.modelKey,
        latestFamilyStep.responseModel,
        latestFamilyStep.modelUpstream,
        latestFamilyStep.modelLabel
      )
    : false;
  const latestIsArgon = hasResolvedStepModel
    ? isArgonModelIdentifier(
        latestFamilyStep.modelKey,
        latestFamilyStep.responseModel,
        latestFamilyStep.modelUpstream,
        latestFamilyStep.modelLabel
      )
    : false;
  const rawActiveFamily = latestFamilyStep?.family || 'Other';
  const activePoolKey = !hasResolvedStepModel
    ? 'Unknown'
    : latestIsCarbon && quotaPoolsMap.has('Carbon')
      ? 'Carbon'
      : latestIsArgon && quotaPoolsMap.has('Argon')
        ? 'Argon'
        : rawActiveFamily === 'Gemini'
          ? 'Gemini'
          : ['Claude', 'GPT', 'Other'].includes(rawActiveFamily)
            ? 'Claude & GPT'
            : 'Unknown';
  const matchedActivePool = quotaPoolsMap.get(activePoolKey) || null;
  const activeLive5h = matchedActivePool?.has5h
    ? {
        remainingPct: matchedActivePool.remainingPct,
        remainingIntPct: matchedActivePool.remainingIntPct,
        usedPct: matchedActivePool.usedPct,
        resetTime: matchedActivePool.resetTime,
      }
    : null;
  const activeLiveWeekly = matchedActivePool?.hasWeekly
    ? {
        remainingPct: matchedActivePool.weeklyRemainingPct,
        remainingIntPct: matchedActivePool.weeklyRemainingIntPct,
        usedPct: matchedActivePool.weeklyUsedPct,
        resetTime: matchedActivePool.weeklyResetTime,
      }
    : null;
  return {
    activePoolKey,
    isExternalChannel: false,
    billingChannel: 'official',
    matchedActivePool,
    activeLive5h,
    activeLiveWeekly,
  };
}

const EXTERNAL_CHANNEL_RENDER_ORDER = Object.freeze([
  'external_custom',
  'gemini_api',
  'vertex_ai',
]);

export function buildExternalChannelsView({
  externalChannelStats = null,
  detectedExternalCatalog = null,
  geminiApiKeyStatus = null,
  isGeminiApiKeyActive = false,
  isVertexAdcActive = false,
  cliBillingMode = '',
  hasDesktopUserStatus = false,
  hasAuthoritativeCatalog = false,
  externalChannelBindings = null,
} = {}) {
  const out = [];
  for (const channelKey of EXTERNAL_CHANNEL_RENDER_ORDER) {
    const stats = externalChannelStats?.get?.(channelKey) || null;
    const catBucket = detectedExternalCatalog?.get?.(channelKey) || null;
    const bind = externalChannelBindings?.[channelKey] || null;
    const runtimeActive = bind
      ? Boolean(bind.active)
      : channelKey === 'gemini_api'
        ? Boolean(
            isGeminiApiKeyActive ||
              (!hasDesktopUserStatus && cliBillingMode === 'gemini_api') ||
              (isGeminiApiKeyActive && catBucket)
          )
        : channelKey === 'vertex_ai'
          ? Boolean(
              isVertexAdcActive ||
                (!hasDesktopUserStatus && cliBillingMode === 'vertex_ai') ||
                catBucket
            )
          : Boolean(catBucket);
    const total = stats?.total || createEmptyCycleSummary();
    const hasActivity = total.calls > 0;
    const allowOfflineCustomFallback =
      channelKey === 'external_custom' && !hasAuthoritativeCatalog && hasActivity;
    if (!runtimeActive && !allowOfflineCustomFallback) continue;

    const models = [];
    for (const m of [...(catBucket?.models || []), ...(stats?.models || [])]) {
      if (m && !models.includes(m) && models.length < 6) models.push(m);
    }
    const sources = [];
    for (const s of [...(catBucket?.sources || []), ...(stats?.sources || [])]) {
      if (s && !sources.includes(s) && sources.length < 4) sources.push(s);
    }
    out.push({
      channelKey,
      runtimeActive,
      hasActivity,
      sinceMs: Math.max(0, Number(bind?.sinceMs || 0)),
      ...(channelKey === 'gemini_api' && geminiApiKeyStatus?.savedKeySuffix
        ? { keySuffix: String(geminiApiKeyStatus.savedKeySuffix) }
        : {}),
      ...(channelKey === 'vertex_ai' && isVertexAdcActive ? { isAdc: true } : {}),
      models,
      sources,
      total,
    });
  }
  return out;
}

export function buildActivePoolAndWeeklyQuotas({
  activePoolKey,
  activeLive5h,
  activeLiveWeekly,
  quotaPoolsMap,
  isCustomWeeklyMode,
  settings,
  weekBucket,
  quotaWeekBucket,
  poolsWeeklySummary,
}) {
  const familyPoolQuota = quotaPoolsMap.get(activePoolKey);
  const activePoolLabel = familyPoolQuota?.poolLabel || activePoolKey;
  const activePoolQuota = familyPoolQuota || {
    poolKey: activePoolKey,
    poolLabel: activePoolKey === 'Unknown' ? '未知' : activePoolKey,
    poolName:
      activePoolKey === 'Carbon'
        ? 'Gemini 4 Carbon 模型池'
        : activePoolKey === 'Argon'
          ? 'Gemini 4 Argon 模型池'
          : activePoolKey === 'Gemini'
            ? 'Gemini 模型池'
            : activePoolKey === 'Claude & GPT'
              ? 'Claude & GPT 模型池'
              : '模型池未知',
    family: activePoolKey,
    isAvailable: Boolean(activeLive5h || activeLiveWeekly),
    has5h: Boolean(activeLive5h),
    hasWeekly: Boolean(activeLiveWeekly),
    remainingPct: activeLive5h?.remainingPct ?? null,
    remainingIntPct: activeLive5h?.remainingIntPct ?? null,
    usedPct: activeLive5h?.usedPct ?? null,
    externalUsedPct: 0,
    safetyReviewUsedPct: 0,
    resetTime: activeLive5h?.resetTime || null,
    weeklyRemainingPct: activeLiveWeekly?.remainingPct ?? null,
    weeklyRemainingIntPct: activeLiveWeekly?.remainingIntPct ?? null,
    weeklyUsedPct: activeLiveWeekly?.usedPct ?? null,
    weeklyExternalUsedPct: 0,
    weeklySafetyReviewUsedPct: 0,
    weeklyResetTime: activeLiveWeekly?.resetTime || null,
    cycle5h: createEmptyCycleSummary(),
    cycleWeekly: createEmptyCycleSummary(),
    models: [],
  };

  const fallbackWeeklyPct =
    settings.weeklyLimitMode === 'custom_cost'
      ? weekBucket.unpricedCalls > 0
        ? null
        : Math.min(
            100,
            +((weekBucket.costUsd / Math.max(1, settings.weeklyCostBudget)) * 100).toFixed(1)
          )
      : Math.min(
          100,
          +((weekBucket.totalTokens / Math.max(1000, settings.weeklyTokenBudget)) * 100).toFixed(1)
        );

  const useOfficialWeekly = Boolean(activeLiveWeekly) && !isCustomWeeklyMode;
  const weeklyUsedPct = useOfficialWeekly
    ? activeLiveWeekly.usedPct
    : isCustomWeeklyMode
      ? fallbackWeeklyPct
      : null;
  const weeklyRemainingPct = useOfficialWeekly
    ? activeLiveWeekly.remainingPct
    : isCustomWeeklyMode && fallbackWeeklyPct !== null
      ? +(100 - fallbackWeeklyPct).toFixed(1)
      : null;
  const weeklyRemainingIntPct = useOfficialWeekly
    ? activeLiveWeekly.remainingIntPct
    : isCustomWeeklyMode && fallbackWeeklyPct !== null
      ? Math.max(0, Math.floor(100 - fallbackWeeklyPct))
      : null;
  const officialFallbackWeekBucket = quotaWeekBucket || weekBucket;
  const weeklyQuota = {
    isOfficial: useOfficialWeekly,
    poolFamily: activePoolKey,
    title: isCustomWeeklyMode
      ? '每周限额 (自定义本机)'
      : `每周限额 (${activePoolLabel && activePoolLabel !== 'Unknown' ? activePoolLabel : '当前'})`,
    calls: isCustomWeeklyMode
      ? weekBucket.calls
      : poolsWeeklySummary
        ? poolsWeeklySummary.calls
        : officialFallbackWeekBucket.calls,
    tokens: isCustomWeeklyMode
      ? weekBucket.totalTokens
      : poolsWeeklySummary
        ? poolsWeeklySummary.tokens
        : officialFallbackWeekBucket.totalTokens,
    costUsd: isCustomWeeklyMode
      ? weekBucket.costUsd
      : poolsWeeklySummary
        ? poolsWeeklySummary.costUsd
        : officialFallbackWeekBucket.costUsd,
    unpricedCalls: isCustomWeeklyMode
      ? weekBucket.unpricedCalls
      : poolsWeeklySummary
        ? poolsWeeklySummary.unpricedCalls
        : officialFallbackWeekBucket.unpricedCalls,
    usedPct: weeklyUsedPct,
    remainingPct: weeklyRemainingPct,
    remainingIntPct: weeklyRemainingIntPct,
    resetTime: useOfficialWeekly
      ? activeLiveWeekly.resetTime
      : isCustomWeeklyMode
        ? getNextMondayResetIso()
        : null,
  };
  return { activePoolQuota, weeklyQuota };
}

export function buildWeeklyCapacityEstimate({
  sortedPools = [],
  isCustomWeeklyMode = false,
  hasOfficialData = false,
} = {}) {
  if (isCustomWeeklyMode) {
    return {
      status: 'custom_mode',
      totalEqWeeklyUsd: null,
      totalEqWeeklyTokens: null,
      readyPoolCount: 0,
      totalPoolCount: 0,
      hasPreliminary: false,
      pools: [],
    };
  }
  const rawPools = Array.isArray(sortedPools) ? sortedPools : [];
  const candidatePools = rawPools.filter(
    (p) =>
      p &&
      (p.hasWeekly ||
        p.weeklyUsedPct != null ||
        Number.isFinite(p.rateEstimate?.eqFullWeeklyUsd))
  );
  const targetPools = candidatePools.length > 0 ? candidatePools : rawPools;
  if (!hasOfficialData && targetPools.length === 0) {
    return {
      status: 'unavailable',
      totalEqWeeklyUsd: null,
      totalEqWeeklyTokens: null,
      readyPoolCount: 0,
      totalPoolCount: 0,
      hasPreliminary: false,
      pools: [],
    };
  }

  let sumUsd = 0;
  let sumTokens = 0;
  let readyPoolCount = 0;
  let tokenReadyPoolCount = 0;
  let hasPreliminary = false;
  const pools = [];

  for (const p of targetPools) {
    const est = p?.rateEstimate && typeof p.rateEstimate === 'object' ? p.rateEstimate : null;
    let eqUsd =
      Number.isFinite(est?.eqFullWeeklyUsd) && est.eqFullWeeklyUsd > 0
        ? Number(est.eqFullWeeklyUsd)
        : null;
    let eqTok =
      Number.isFinite(est?.eqFullWeeklyTokens) && est.eqFullWeeklyTokens > 0
        ? Math.round(Number(est.eqFullWeeklyTokens))
        : null;
    if (eqUsd === null && Array.isArray(est?.models) && est.models.length > 0) {
      const wkModels = est.models.filter(
        (m) => Number.isFinite(m?.eqFullWeeklyUsd) && m.eqFullWeeklyUsd > 0
      );
      if (wkModels.length > 0) {
        eqUsd =
          wkModels.reduce((acc, m) => acc + Number(m.eqFullWeeklyUsd), 0) / wkModels.length;
        const tokModels = wkModels.filter(
          (m) => Number.isFinite(m?.eqFullWeeklyTokens) && m.eqFullWeeklyTokens > 0
        );
        if (tokModels.length === wkModels.length) {
          eqTok = Math.round(
            tokModels.reduce((acc, m) => acc + Number(m.eqFullWeeklyTokens), 0) / tokModels.length
          );
        }
      }
    }

    const isPrelim = Boolean(est?.isPreliminaryWeekly);
    if (eqUsd !== null) {
      readyPoolCount += 1;
      sumUsd += eqUsd;
      if (isPrelim) hasPreliminary = true;
      if (eqTok !== null) {
        tokenReadyPoolCount += 1;
        sumTokens += eqTok;
      }
    }

    pools.push({
      poolKey: p.poolKey || p.family || '',
      poolLabel: p.poolLabel || p.family || p.poolKey || 'Pool',
      usedWeeklyPct: Number.isFinite(Number(p.weeklyUsedPct)) ? +Number(p.weeklyUsedPct).toFixed(1) : null,
      eqFullWeeklyUsd: eqUsd !== null ? +eqUsd.toFixed(1) : null,
      eqFullWeeklyTokens: eqTok,
      source: est?.sourceWeekly || null,
      isPreliminary: isPrelim,
    });
  }

  const totalPoolCount = pools.length;
  const status =
    readyPoolCount === 0
      ? 'collecting'
      : readyPoolCount < totalPoolCount
        ? 'partial'
        : 'ready';

  return {
    status,
    totalEqWeeklyUsd: readyPoolCount > 0 ? +sumUsd.toFixed(1) : null,
    totalEqWeeklyTokens:
      readyPoolCount > 0 && tokenReadyPoolCount === readyPoolCount ? Math.round(sumTokens) : null,
    readyPoolCount,
    totalPoolCount,
    hasPreliminary,
    pools,
  };
}

export function enrichTopConversationTitles(topList, convSummaries) {
  if (!Array.isArray(topList) || topList.length === 0) return [];
  const titleMap = new Map();
  if (Array.isArray(convSummaries)) {
    for (const c of convSummaries) {
      const cid = String(c?.cascadeId || '').toLowerCase();
      const title = String(c?.title || '').trim();
      if (cid && title && !titleMap.has(cid)) {
        titleMap.set(cid, title);
      }
      if (Array.isArray(c?.subagents)) {
        for (const sub of c.subagents) {
          const sid = String(sub?.cascadeId || '').toLowerCase();
          if (sid && title && !titleMap.has(sid)) {
            titleMap.set(sid, title);
          }
        }
      }
    }
  }
  return topList.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const cidLower = String(item.cascadeId || '').toLowerCase();
    const fallbackTitle = titleMap.get(cidLower) || '';
    const existingTitle = String(item.title || '').trim();
    const resolvedTitle = existingTitle || fallbackTitle || (item.cascadeId ? item.cascadeId.slice(0, 8) : '—');
    return {
      ...item,
      title: resolvedTitle,
      canJump: titleMap.has(cidLower),
    };
  });
}

export function enrichTopWorkspaces(wsList, convSummaries) {
  if (!Array.isArray(wsList) || wsList.length === 0) return [];
  const jumpableIds = new Set();
  if (Array.isArray(convSummaries)) {
    for (const c of convSummaries) {
      const cid = String(c?.cascadeId || '').toLowerCase();
      if (cid) jumpableIds.add(cid);
    }
  }
  return wsList.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const latestCid = String(item.latestCascadeId || '').toLowerCase();
    return {
      ...item,
      canJump: Boolean(latestCid && (jumpableIds.size === 0 || jumpableIds.has(latestCid))),
    };
  });
}

function computeEntryQuickContextUsedPct(entry) {
  const steps = entry?.steps;
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const lastStep = steps[steps.length - 1];
  if (!lastStep) return null;
  let quickLastStep = lastStep;
  if (entry?._coldSteps && !lastStep.maxContextBudgetTokens) {
    let coldLimit = 0;
    const limitsList = Array.isArray(entry._stepFlags?.modelLimits)
      ? entry._stepFlags.modelLimits
      : [];
    for (let i = 0; i < limitsList.length; i += 1) {
      const item = limitsList[i];
      if (item && item[0] === lastStep.modelKey && Number(item[1]) > 0) {
        coldLimit = Number(item[1]);
        break;
      }
    }
    if (coldLimit > 0) {
      quickLastStep = {
        ...lastStep,
        maxContextBudgetTokens: coldLimit,
        reportedContextLimitTokens: coldLimit,
      };
    }
  }
  const pct = extractActiveContextTelemetry(
    steps,
    quickLastStep,
    0,
    0,
    entry?.lastKnownStaticContext || null
  )?.context?.compactionUsedPct;
  return Number.isFinite(Number(pct)) ? Number(pct) : null;
}

export function createTelemetryQuickStats({
  lastSnapshot,
  modelInputs,
  dynamicModelMap,
  resolveStepModel,
  knownUpstreamByModelKey,
  cacheStore,
}) {
  const quickCosts =
    lastSnapshot?.quickCosts &&
    lastSnapshot.catalogRevision === modelInputs.catalogRevision &&
    lastSnapshot.phaseEpoch === modelInputs.phaseEpoch &&
    sameStableDynamicModelMap(lastSnapshot.aggContext?.modelInputs?.dynamicModelMap, dynamicModelMap)
      ? lastSnapshot.quickCosts
      : new WeakMap();
  const quickStatsMemo = new Map();

  const getConversationQuickStats = (rootConv) => {
    const cidKey = String(rootConv?.cascadeId || '').toLowerCase();
    if (cidKey && quickStatsMemo.has(cidKey)) {
      return quickStatsMemo.get(cidKey);
    }
    const rootEntry = findTrajectoryCacheEntry(rootConv?.cascadeId, cacheStore, { hydrate: false });
    const rootSteps = rootEntry?.steps || [];
    const rawSubs = Array.isArray(rootConv?.subagents) ? rootConv.subagents : [];

    let totalCost = 0;
    let unpricedCalls = 0;
    const accumulateStepsCost = (steps) => {
      if (!steps.length) return;
      const cached = quickCosts.get(steps);
      // Keep the original addition order when several agents contribute to one rounded price.
      const startingCost = totalCost;
      if (cached && cached.startingCost === startingCost) {
        totalCost = cached.totalCost;
        unpricedCalls += cached.unpricedCalls;
        return;
      }
      let missing = 0;
      for (const st of steps) {
        const mInfo = resolveStepModel(st);
        const c = computeStepCost(st, mInfo.pricing);
        if (c === null) missing += 1;
        else totalCost += c;
      }
      quickCosts.set(steps, { startingCost, totalCost, unpricedCalls: missing });
      unpricedCalls += missing;
    };
    accumulateStepsCost(rootSteps);

    const lastRootStep = rootSteps.length > 0 ? rootSteps[rootSteps.length - 1] : null;
    let bestMetricStep = lastRootStep;
    let bestMetricRunning = rootConv?.status === 'CASCADE_RUN_STATUS_RUNNING' && Boolean(lastRootStep);

    for (const subSum of rawSubs) {
      const subEntry = findTrajectoryCacheEntry(subSum?.cascadeId, cacheStore);
      const subSteps = subEntry?.steps || [];
      if (subSteps.length === 0) continue;
      accumulateStepsCost(subSteps);
      const lastSub = subSteps[subSteps.length - 1];
      const subRunning = subSum?.status === 'CASCADE_RUN_STATUS_RUNNING';
      if (
        !bestMetricStep ||
        (subRunning && !bestMetricRunning) ||
        (subRunning === bestMetricRunning &&
          (lastSub.createdAtMs || 0) >= (bestMetricStep.createdAtMs || 0))
      ) {
        bestMetricStep = lastSub;
        bestMetricRunning = subRunning;
      }
    }

    const contextUsedPct = computeEntryQuickContextUsedPct(rootEntry);

    let modelShort = '';
    let modelUpstream = '';
    let latestTokPerSec = null;
    if (bestMetricStep) {
      const mInfo = resolveStepModel(bestMetricStep);
      const resolvedResp =
        bestMetricStep.responseModel ||
        (bestMetricStep.modelKey && bestMetricStep.modelKey !== 'unknown'
          ? knownUpstreamByModelKey.get(bestMetricStep.modelKey) || ''
          : '');
      modelShort = mInfo.shortName || '';
      const rawQuickUpstream =
        resolvedResp ||
        (mInfo.modelId && mInfo.modelId !== 'unknown' ? mInfo.modelId : mInfo.shortName) ||
        '';
      modelUpstream = formatUpstreamModelId(rawQuickUpstream, mInfo);
      latestTokPerSec = roundMetric(speedMetric(bestMetricStep).value);
    }

    const stats = {
      modelShort,
      modelUpstream,
      latestTokPerSec,
      contextUsedPct,
      sessionCostUsd: roundSessionCost(totalCost),
      sessionUnpricedCalls: unpricedCalls,
    };
    if (cidKey) {
      quickStatsMemo.set(cidKey, stats);
    }
    return stats;
  };
  return { quickCosts, getConversationQuickStats };
}

export function buildRunningConversationViews({
  conversations,
  cacheStore,
  activeCascadeId,
  getConversationQuickStats,
}) {
  const runningConversations = [];
  for (const rootConv of conversations) {
    const isMainRunning = rootConv.status === 'CASCADE_RUN_STATUS_RUNNING';
    const rawSubs = Array.isArray(rootConv.subagents) ? rootConv.subagents : [];
    const hasRunningSub = rawSubs.some((s) => s.status === 'CASCADE_RUN_STATUS_RUNNING');
    if (!isMainRunning && !hasRunningSub) {
      continue;
    }

    const rootEntry = findTrajectoryCacheEntry(rootConv.cascadeId, cacheStore);
    const rootFallbackMs =
      rootConv.lastModifiedMs || rootEntry?.lastModifiedMs || rootConv.createdTimeMs || 0;

    const runCounters = { normal: 0, swarm: 0, side: 0 };
    const subItems = rawSubs.map((subSum, idx) => {
      const subCid = subSum.cascadeId;
      const subEntry = findTrajectoryCacheEntry(subCid, cacheStore);
      const {
        subSpec,
        isSideQ,
        isSwarmW,
        isSubRunning,
        isKilled,
        subIndex,
        sideIndex,
        agentKind,
        agentOrdinal,
        customRole,
        swarmState,
        isSwarmAuxiliary,
        badgeText,
        shortLabel,
        runningRole: role,
      } = classifySubagentDisplayMeta(subSum, subEntry, idx, runCounters);
      const stepCount = Number(subSum.stepCount ?? subEntry?.steps?.length ?? 0);
      const subModMs = subSum.lastModifiedMs || subEntry?.lastModifiedMs || 0;
      const liveActivity = isSubRunning
        ? subSum.liveActivity || extractLiveActivity([], true, subModMs)
        : isSwarmW
          ? isKilled
            ? {
                phase: 'done',
                actionKey: 'swarm_killed',
                waitingApproval: false,
                detailKey: '',
                label: '已终止',
                detail: '',
                stepProgress: '',
                startedAtMs: subModMs,
                signature: `killed:${stepCount}`,
              }
            : {
                phase: 'waiting',
                actionKey: 'swarm_waiting',
                waitingApproval: false,
                detailKey: '',
                label: '待命中',
                detail: '',
                stepProgress: '',
                startedAtMs: subModMs,
                signature: `waiting:${stepCount}`,
              }
          : {
              phase: 'done',
              actionKey: 'done',
              waitingApproval: false,
              detailKey: '',
              label: '已完成',
              detail: '',
              stepProgress: '',
              startedAtMs: subModMs,
              signature: `done:${stepCount}`,
            };
      return {
        cascadeId: subCid,
        index: subIndex,
        agentKind,
        agentOrdinal,
        customRole,
        ...(swarmState ? { swarmState } : {}),
        ...(isSwarmAuxiliary ? { isSwarmAuxiliary: true } : {}),
        ...(isSideQ ? { isSideQuestion: true, sideIndex } : {}),
        badgeText,
        shortLabel,
        role,
        typeName: isSideQ ? 'side_question' : isSwarmW ? 'worker' : subSpec?.typeName || '',
        isRunning: isSubRunning,
        status: subSum.status || 'IDLE',
        stepCount,
        contextUsedPct: computeEntryQuickContextUsedPct(subEntry),
        lastModifiedMs: subModMs,
        liveActivity,
      };
    });

    const mainLiveAct = isMainRunning
      ? rootConv.liveActivity || extractLiveActivity([], true, rootFallbackMs)
      : null;

    const runningSubCount = subItems.filter((s) => s.isRunning).length;
    const isPendingSubSpawn =
      mainLiveAct?.toolName === 'invoke_subagent' || mainLiveAct?.actionKey === 'invoke_subagent';
    const isPendingSwarmSpawn = mainLiveAct?.actionKey === 'swarm_add';
    if (isMainRunning && (isPendingSubSpawn || isPendingSwarmSpawn) && runningSubCount === 0) {
      const pendingIndex = subItems.length + 1;
      const pendingCustomRole = mainLiveAct.detail || '';
      if (isPendingSwarmSpawn) {
        const pendingSwarmOrd = ++runCounters.swarm;
        const pendingRole = pendingCustomRole || `蜂群 #${pendingSwarmOrd}`;
        subItems.push({
          cascadeId: `${rootConv.cascadeId}:pending-swarm-${pendingIndex}`,
          index: pendingIndex,
          agentKind: 'swarm_worker',
          agentOrdinal: pendingSwarmOrd,
          customRole: pendingCustomRole,
          swarmState: 'working',
          badgeText: `蜂${pendingSwarmOrd}`,
          shortLabel: `蜂群 #${pendingSwarmOrd}`,
          role: pendingRole,
          typeName: 'worker',
          isRunning: true,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          stepCount: 0,
          contextUsedPct: null,
          lastModifiedMs: rootFallbackMs,
          liveActivity: {
            phase: 'thinking',
            actionKey: 'starting',
            waitingApproval: false,
            detailKey: '',
            label: '启动中',
            detail: '',
            stepProgress: '',
            startedAtMs: mainLiveAct.startedAtMs || 0,
            signature: `spawning-swarm:${pendingSwarmOrd}:${pendingRole}`,
          },
        });
      } else {
        const pendingNormOrd = ++runCounters.normal;
        const pendingRole = pendingCustomRole || '子代理';
        subItems.push({
          cascadeId: `${rootConv.cascadeId}:pending-sub-${pendingIndex}`,
          index: pendingIndex,
          agentKind: 'subagent',
          agentOrdinal: pendingNormOrd,
          customRole: pendingCustomRole,
          badgeText: `子${pendingNormOrd}`,
          shortLabel: `子代理 #${pendingNormOrd}`,
          role: pendingRole,
          typeName: '',
          isRunning: true,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          stepCount: 0,
          contextUsedPct: null,
          lastModifiedMs: rootFallbackMs,
          liveActivity: {
            phase: 'thinking',
            actionKey: 'starting',
            waitingApproval: false,
            detailKey: '',
            label: '启动中',
            detail: '',
            stepProgress: '',
            startedAtMs: mainLiveAct.startedAtMs || 0,
            signature: `spawning-sub:${pendingIndex}:${pendingRole}`,
          },
        });
      }
    }

    const runningSubList = subItems.filter((s) => s.isRunning);
    const allRunningAreSwarm =
      runningSubList.length > 0 && runningSubList.every((s) => s.agentKind === 'swarm_worker');
    const resolvedMainActivity =
      mainLiveAct ||
      (runningSubList.length > 0
        ? {
            phase: 'waiting',
            actionKey: allRunningAreSwarm ? 'waiting_swarm' : 'waiting_subagent',
            waitingApproval: false,
            detailKey: '',
            label: allRunningAreSwarm ? '等待工蜂' : '等待子代理',
            detail: runningSubList.map((s) => s.customRole || s.role).join(', '),
            stepProgress: '',
            startedAtMs: runningSubList[0]?.liveActivity?.startedAtMs || rootFallbackMs,
            signature: `wait-subs:${runningSubList.length}:${runningSubList[0]?.cascadeId || ''}`,
          }
        : extractLiveActivity([], true, rootFallbackMs));

    const qStats = getConversationQuickStats(rootConv);
    runningConversations.push({
      cascadeId: rootConv.cascadeId,
      title: rootConv.title || rootConv.cascadeId.slice(0, 8),
      ...(rootConv.swarmTitle ? { swarmTitle: rootConv.swarmTitle } : {}),
      isCurrentSelected:
        Boolean(activeCascadeId) &&
        rootConv.cascadeId.toLowerCase() === String(activeCascadeId).toLowerCase(),
      isMainRunning,
      isRunning: true,
      status: isMainRunning ? rootConv.status : 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: Number(rootConv.stepCount || 0),
      totalStepCount: Number(rootConv.totalStepCount || rootConv.stepCount || 0),
      lastModifiedMs: rootConv.groupLastModifiedMs || rootConv.lastModifiedMs || 0,
      mainActivity: resolvedMainActivity,
      subagentCount: subItems.length,
      swarmCount: runCounters.swarm,
      normalSubagentCount: runCounters.normal,
      sideQuestionCount: runCounters.side,
      runningSubagentCount: runningSubList.length,
      runningSwarmCount: runningSubList.filter((s) => s.agentKind === 'swarm_worker').length,
      subagents: subItems,
      modelShort: qStats.modelShort,
      modelUpstream: qStats.modelUpstream,
      latestTokPerSec: qStats.latestTokPerSec,
      contextUsedPct: qStats.contextUsedPct,
      sessionCostUsd: qStats.sessionCostUsd,
      sessionUnpricedCalls: qStats.sessionUnpricedCalls,
    });
  }
  return runningConversations;
}

export function buildConversationListViews(conversations, activeCascadeId, cacheStore, getConversationQuickStats) {
  return conversations.map((c, idx) => {
    const rawSubs = Array.isArray(c.subagents) ? c.subagents : [];
    const runningSubCount = rawSubs.filter((s) => s.status === 'CASCADE_RUN_STATUS_RUNNING').length;
    const isConvRunning = c.status === 'CASCADE_RUN_STATUS_RUNNING' || runningSubCount > 0;
    const includeQuickStats =
      idx < MAX_RECENT_QUICK_STATS ||
      isConvRunning ||
      (Boolean(activeCascadeId) &&
        String(c.cascadeId || '').toLowerCase() === String(activeCascadeId).toLowerCase());
    const qStats = includeQuickStats ? getConversationQuickStats(c) : null;
    const cSwarmCount = Number(c.swarmCount ?? rawSubs.filter((s) => s.isSwarmWorker).length);
    const cSideCount = rawSubs.filter((s) => s.isSideQuestion).length;
    const cNormalSubCount = Math.max(0, rawSubs.length - cSwarmCount - cSideCount);
    const wsInfo = normalizeWorkspaceBucket(
      c.workspaceUri || findTrajectoryCacheEntry(c.cascadeId, cacheStore)?.workspaceUri || ''
    );
    return {
      cascadeId: c.cascadeId,
      title: c.title,
      ...(c.swarmTitle ? { swarmTitle: c.swarmTitle } : {}),
      ...(wsInfo ? { workspaceName: wsInfo.label, workspacePath: wsInfo.workspacePath } : {}),
      stepCount: c.stepCount,
      subagentCount: c.subagentCount || 0,
      swarmCount: cSwarmCount,
      normalSubagentCount: cNormalSubCount,
      sideQuestionCount: cSideCount,
      runningSubagentCount: runningSubCount,
      totalStepCount: c.totalStepCount || c.stepCount || 0,
      ...(rawSubs.length > 0 ? { memberCascadeIds: rawSubs.map((s) => s.cascadeId) } : {}),
      isRunning: isConvRunning,
      status: c.status,
      lastModifiedTime: c.lastModifiedTime,
      lastModifiedMs: c.groupLastModifiedMs || c.lastModifiedMs,
      ...(qStats
        ? {
            modelShort: qStats.modelShort,
            modelUpstream: qStats.modelUpstream,
            latestTokPerSec: qStats.latestTokPerSec,
            contextUsedPct: qStats.contextUsedPct,
            sessionCostUsd: qStats.sessionCostUsd,
            sessionUnpricedCalls: qStats.sessionUnpricedCalls,
          }
        : {}),
    };
  });
}
