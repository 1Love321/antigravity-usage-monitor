/** @fileoverview Agent 指标、子代理分类、家族 turns/summary 和会话 assembly LRU。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { derivePromptCacheModelGroupId } from '../../shared/settings-normalization.mjs';
import { sameStableDynamicModelMap } from '../pricing/model-pricing.mjs';
import { buildScopedModelBreakdown } from '../usage/calculation.mjs';
import {
  enrichActiveConversationSteps,
  extractActiveContextTelemetry,
  findLastValidStepTokPerSec,
  findLastValidStepTtft,
  findTrajectoryCacheEntry,
  readTrajectoryModelFacts,
} from './steps.mjs';
import { extractLiveActivity, parseSwarmWorkerRole } from '../metrics/activity.mjs';
import { mergeCacheMissSummaries } from '../metrics/cache-attribution.mjs';
import { isDeepStrictEqual } from 'node:util';
import {
  roundMetric,
  summarizeSpeed,
  summarizeTtft,
} from '../metrics/measurement.mjs';

const MAX_CONVERSATION_ASSEMBLY_CACHE = 4;
const MAX_CONVERSATION_ASSEMBLY_TOTAL_STEPS = 4000;
const conversationAssemblyCache = new Map();
export function roundSessionCost(val) {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return val < 0.01 ? +val.toFixed(4) : +val.toFixed(2);
}

function buildMainPromptCacheAnchor({
  cascadeId,
  title,
  mainAgentTelemetry,
  enrichedActiveSteps,
  context,
  subAgentTelemetries,
}) {
  const steps = Array.isArray(enrichedActiveSteps) ? enrichedActiveSteps : [];
  let latestLiveStep = null;
  let lastTouchStep = null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (!st || st.isReverted) continue;
    if (!latestLiveStep) {
      latestLiveStep = st;
    }
    if (
      !st.isFailedAttemptStep &&
      !st.isImageGenStep &&
      Number(st.createdAtMs) > 0 &&
      Number(st.inputTokens || 0) + Number(st.cacheReadTokens || 0) > 0
    ) {
      lastTouchStep = st;
      break;
    }
  }
  const lastTouchMs = lastTouchStep ? Math.floor(Number(lastTouchStep.createdAtMs)) : 0;
  const modelKey = String(lastTouchStep?.modelKey || '');
  const modelUpstream = String(
    lastTouchStep?.baseModelUpstream ||
      lastTouchStep?.modelUpstream ||
      mainAgentTelemetry?.activeModelUpstream ||
      ''
  );
  const modelLabel = String(
    lastTouchStep?.baseModelLabel ||
      lastTouchStep?.modelLabel ||
      mainAgentTelemetry?.activeBaseModelLabel ||
      mainAgentTelemetry?.activeModelLabel ||
      ''
  );
  const modelFamily = String(lastTouchStep?.family || 'Other');
  const modelGroupId = derivePromptCacheModelGroupId({
    modelKey,
    modelUpstream,
    modelLabel,
  });
  return {
    cascadeId: String(cascadeId || ''),
    title: String(title || ''),
    isMainRunning: mainAgentTelemetry?.isRunning === true,
    hasRunningSubagents: Array.isArray(subAgentTelemetries)
      ? subAgentTelemetries.some((ag) => ag?.isRunning === true)
      : false,
    waitingApproval: Boolean(mainAgentTelemetry?.liveActivity?.waitingApproval),
    lastTouchMs,
    lastStepIsCompaction: Boolean(latestLiveStep?.isCompactionStep),
    contextTokens: Math.max(0, Number(context?.totalTokens || 0)),
    contextLimitTokens: Math.max(
      0,
      Number(context?.compactionLimitTokens || context?.limitTokens || 256000)
    ),
    contextPct: Math.max(0, Number(context?.usedPct || 0)),
    modelKey,
    modelGroupId,
    modelFamily,
    modelLabel,
  };
}

function snapshotFallbackUpstreams(fallbackModelKeys, upstream) {
  const map = new Map();
  if (fallbackModelKeys && upstream) {
    for (const key of fallbackModelKeys) {
      map.set(key, upstream.get(key) || '');
    }
  }
  return map;
}

function sameFallbackUpstreams(prevMap, fallbackModelKeys, upstream) {
  if (!prevMap) return !fallbackModelKeys || fallbackModelKeys.size === 0;
  if ((fallbackModelKeys?.size || 0) !== prevMap.size) return false;
  for (const [key, val] of prevMap.entries()) {
    if ((upstream?.get(key) || '') !== val) return false;
  }
  return true;
}

function prepareAgentSteps(
  rawSteps,
  resolveStepModel,
  upstream,
  agentFields,
  reuseInputs,
  fallbackStaticContext = null
) {
  const facts = readTrajectoryModelFacts(rawSteps);
  for (const [key, model] of facts.upstream) upstream.set(key, model);
  const agentStepPrepCache = reuseInputs?.preparedAgentSteps;
  const canCache = Boolean(agentStepPrepCache && Array.isArray(rawSteps));
  if (canCache) {
    const previous = agentStepPrepCache.get(rawSteps) || reuseInputs.previousPreparedAgentSteps?.get(rawSteps);
    if (
      previous &&
      isDeepStrictEqual(previous.agentFields, agentFields) &&
      previous.catalogRevision === reuseInputs.catalogRevision &&
      previous.phaseEpoch === reuseInputs.phaseEpoch &&
      (previous.promptCacheTtlSig || '') === (reuseInputs.promptCacheTtlSig || '') &&
      sameStableDynamicModelMap(previous.dynamicModelMap, reuseInputs.dynamicModelMap) &&
      isDeepStrictEqual(previous.fallbackStaticContext || null, fallbackStaticContext || null) &&
      sameFallbackUpstreams(previous.fallbackUpstreams, facts.fallbackModelKeys, upstream)
    ) {
      agentStepPrepCache.set(rawSteps, previous);
      return previous.prepared;
    }
  }
  const enrichedRes = enrichActiveConversationSteps(
    rawSteps,
    resolveStepModel,
    upstream,
    agentFields,
    reuseInputs?.promptCacheTtlSettings || null
  );
  const taggedSteps = enrichedRes.enrichedActiveSteps;
  const liveTaggedSteps = taggedSteps.filter((st) => !st?.isReverted);
  const latestLiveEnriched =
    liveTaggedSteps.length > 0 ? liveTaggedSteps[liveTaggedSteps.length - 1] : null;
  const prepared = {
    enrichedRes,
    recentSteps: taggedSteps.slice().reverse(),
    ctxRes: extractActiveContextTelemetry(
      liveTaggedSteps,
      latestLiveEnriched,
      enrichedRes.sessionInputTokens,
      enrichedRes.sessionCacheReadTokens,
      fallbackStaticContext
    ),
    modelBreakdown: buildScopedModelBreakdown(taggedSteps, resolveStepModel),
  };
  // 代理的富化步骤随当前会话的组装缓存一起淘汰，轨迹热缓存不延长这些衍生数据的寿命。
  if (canCache) {
    agentStepPrepCache.set(rawSteps, {
      agentFields,
      catalogRevision: reuseInputs.catalogRevision,
      phaseEpoch: reuseInputs.phaseEpoch,
      promptCacheTtlSig: reuseInputs.promptCacheTtlSig || '',
      dynamicModelMap: reuseInputs.dynamicModelMap,
      fallbackStaticContext: fallbackStaticContext || null,
      fallbackUpstreams: snapshotFallbackUpstreams(facts.fallbackModelKeys, upstream),
      prepared,
    });
  }
  return prepared;
}

/**
 * 构建单个代理（主代理或子代理）的标准遥测单元对象。
 */
export function buildAgentUnitTelemetry({
  agentId,
  cascadeId,
  isMain,
  isSideQuestion = false,
  sideIndex = 0,
  agentKind = isMain ? 'main' : isSideQuestion ? 'side_question' : 'subagent',
  agentOrdinal = isMain ? 0 : isSideQuestion ? sideIndex : 0,
  customRole = '',
  swarmState = '',
  isSwarmAuxiliary = false,
  index,
  shortLabel,
  badgeText,
  role,
  typeName,
  agentLabel,
  status,
  rawSteps,
  fallbackStaticContext = null,
  liveActivity = null,
  fallbackLastModMs,
  resolveStepModel,
  knownUpstreamByModelKey,
  includeRecentSteps = true,
  reuseInputs = null,
}) {
  const { enrichedRes, ctxRes, modelBreakdown, recentSteps } = prepareAgentSteps(
    rawSteps,
    resolveStepModel,
    knownUpstreamByModelKey,
    {
      agentId,
      agentCascadeId: cascadeId,
      agentKind,
      agentOrdinal,
      agentCustomRole: customRole,
      agentLabel,
      agentBadge: badgeText,
      agentRole: role,
      agentIndex: index,
      isSubagent: !isMain,
      ...(isSideQuestion ? { isSideQuestion: true, sideIndex } : {}),
    },
    reuseInputs,
    fallbackStaticContext
  );
  const taggedSteps = enrichedRes.enrichedActiveSteps;
  const latestMetric = enrichedRes.latestMetricStep;
  const latestModel = enrichedRes.latestEnriched?.hasKnownModel
    ? enrichedRes.latestEnriched
    : latestMetric || enrichedRes.latestEnriched;
  const lastModifiedMs =
    enrichedRes.latestEnriched?.createdAtMs || fallbackLastModMs || 0;
  const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING';
  const resolvedLiveActivity = isRunning
    ? liveActivity ||
      extractLiveActivity([], true, lastModifiedMs || fallbackLastModMs || 0)
    : null;

  return {
    enrichedRes,
    taggedSteps,
    recentSteps,
    ctxRes,
    telemetryUnit: {
      agentId,
      cascadeId,
      isMain,
      agentKind,
      agentOrdinal,
      customRole,
      ...(swarmState ? { swarmState } : {}),
      ...(isSwarmAuxiliary ? { isSwarmAuxiliary: true } : {}),
      ...(isSideQuestion ? { isSideQuestion: true, sideIndex } : {}),
      index,
      shortLabel,
      badgeText,
      role,
      typeName,
      isRunning,
      status: status || 'IDLE',
      liveActivity: resolvedLiveActivity,
      stepCount: enrichedRes.realStepCount,
      latestTokPerSec: latestMetric?.tokPerSec ?? null,
      lastKnownTokPerSec: enrichedRes.lastKnownTokPerSec ?? null,
      latestStreamTokPerSec: latestMetric?.streamTokPerSec ?? null,
      latestStreamSec: latestMetric?.nativeStreamSec ?? null,
      latestStreamSpeedReason: latestMetric?.streamSpeedReason ?? null,
      latestStreamBufferedHint: Boolean(latestMetric?.streamBufferedHint),
      latestOutputTokens: latestMetric?.outputTokens ?? null,
      latestThinkingTokens: latestMetric?.thinkingTokens ?? null,
      latestTtftSec: latestMetric?.ttftSec ?? null,
      lastKnownTtftSec: enrichedRes.lastKnownTtftSec ?? null,
      latestSpeedReason: latestMetric?.selectedSpeedReason ?? null,
      avgTokPerSec: enrichedRes.sessionAvgTokPerSec,
      speedSummary: enrichedRes.sessionSpeed,
      ttftSummary: enrichedRes.sessionTtft,
      latestStepCostUsd: latestMetric?.costUsd ?? null,
      sessionCostUsd: roundSessionCost(enrichedRes.sessionCostUsd),
      sessionUnpricedCalls: enrichedRes.sessionUnpricedCalls,
      inputTokens: enrichedRes.sessionInputTokens,
      cacheReadTokens: enrichedRes.sessionCacheReadTokens,
      outputTokens: enrichedRes.sessionOutputTokens,
      totalTokens:
        enrichedRes.sessionInputTokens +
        enrichedRes.sessionCacheReadTokens +
        enrichedRes.sessionOutputTokens,
      latestPromptTokens: latestMetric
        ? Number(latestMetric.inputTokens || 0) +
          Number(latestMetric.cacheReadTokens || 0)
        : 0,
      latestCacheHitPct: ctxRes.latestCacheHitPct,
      sessionCacheHitPct: ctxRes.sessionCacheHitPct,
      cacheMissSummary: enrichedRes.cacheMissSummary,
      hasKnownModel: Boolean(latestModel?.hasKnownModel),
      activeModelKey: latestModel?.modelKey || '',
      latestModelKey: latestModel?.modelKey || '',
      activeBaseModelShort: latestModel?.baseModelShort || '',
      activeBaseModelLabel: latestModel?.baseModelLabel || '',
      activeModelShort: latestModel?.modelShort || '模型未知',
      activeModelLabel: latestModel?.modelLabel || '模型未知',
      activeModelUpstream:
        latestModel?.modelUpstream ||
        latestModel?.modelShort ||
        '模型未知',
      context: ctxRes.context,
      ...(includeRecentSteps ? { recentSteps } : {}),
      modelBreakdown,
      lastModifiedMs,
    },
  };
}

export function classifySubagentDisplayMeta(subSum, subEntry, idx, counters) {
  const subSpec = subSum.subagentSpec || subEntry?.subagentSpec || null;
  const isSideQ = Boolean(
    subSum.isSideQuestion || subEntry?.isSideQuestion || subSpec?.typeName === 'side_question'
  );
  const rawRole =
    subSpec?.role || subSum.agentScriptName || subEntry?.agentScriptName || subSpec?.typeName || '';
  const parsedSwarm = !isSideQ
    ? parseSwarmWorkerRole({
        role: subSpec?.role || '',
        typeName: subSpec?.typeName || '',
        agentScriptName: subSum.agentScriptName || subEntry?.agentScriptName || '',
        memberName: subSum.swarmMemberName || '',
      })
    : { isSwarmWorker: false };
  const isSwarmW = Boolean(!isSideQ && (subSum.isSwarmWorker || parsedSwarm.isSwarmWorker));
  const isSubRunning = subSum.status === 'CASCADE_RUN_STATUS_RUNNING';
  const isKilled = Boolean(subSum.killed || subSum.swarmState === 'killed');
  const subIndex = idx + 1;
  let sideIndex = 0;
  let agentKind = 'subagent';
  let agentOrdinal = 0;
  let customRole = '';
  let swarmState = '';
  let isSwarmAuxiliary = false;
  let shortLabel = '';
  let badgeText = '';
  let roleLabel = '';
  let runningRole = '';
  let typeName = '';
  let agentLabel = '';

  if (isSideQ) {
    sideIndex = ++counters.side;
    agentKind = 'side_question';
    agentOrdinal = sideIndex;
    shortLabel = `旁路提问 #${sideIndex}`;
    badgeText = `旁${sideIndex}`;
    const cleanSideRole =
      rawRole &&
      rawRole !== '旁路提问' &&
      rawRole !== 'Side Question' &&
      rawRole !== 'side_question'
        ? rawRole
        : '';
    customRole = cleanSideRole;
    roleLabel = cleanSideRole || '旁路提问';
    runningRole = cleanSideRole || shortLabel;
    typeName = 'side_question';
    agentLabel = cleanSideRole ? `${shortLabel} · ${cleanSideRole}` : shortLabel;
  } else if (isSwarmW) {
    const swOrd = ++counters.swarm;
    agentKind = 'swarm_worker';
    agentOrdinal = swOrd;
    const memberTag = parsedSwarm.memberName ? `@${parsedSwarm.memberName}` : '';
    customRole = memberTag;
    shortLabel = `蜂群 #${swOrd}`;
    badgeText = `蜂${swOrd}`;
    roleLabel = memberTag || '蜂群';
    runningRole = memberTag || shortLabel;
    typeName = 'worker';
    agentLabel = memberTag ? `${shortLabel} · ${memberTag}` : shortLabel;
    swarmState = isKilled ? 'killed' : isSubRunning ? 'working' : subSum.swarmState || 'waiting';
    isSwarmAuxiliary = Boolean(subSum.isSwarmAuxiliary || parsedSwarm.isAuxiliary);
  } else {
    const subOrd = ++counters.normal;
    agentKind = 'subagent';
    agentOrdinal = subOrd;
    customRole = rawRole && rawRole !== '子代理' && rawRole !== 'Subagent' ? rawRole : '';
    shortLabel = `子代理 #${subOrd}`;
    badgeText = `子${subOrd}`;
    roleLabel = rawRole || '子代理';
    runningRole = rawRole || shortLabel;
    typeName = subSpec?.typeName || '';
    agentLabel = rawRole ? `${shortLabel} · ${rawRole}` : shortLabel;
  }

  return {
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
    shortLabel,
    badgeText,
    roleLabel,
    runningRole,
    typeName,
    agentLabel,
  };
}

export function buildActiveConversationAssembly({
  activeCascadeId,
  activeConvSummary,
  activeEntry,
  resolveStepModel,
  knownUpstreamByModelKey,
  modelInputs,
  accountScope,
  endpointId = LOCAL_ENDPOINT_ID,
  cacheStore = null,
}) {
  const activeSteps = activeEntry?.steps || [];
  const subagentSummaries = activeConvSummary?.subagents || [];
  const epKey = String(endpointId || LOCAL_ENDPOINT_ID);
  const cacheKey = `${epKey}::${String(activeCascadeId || '__empty__').toLowerCase()}`;

  const requiredHotSessions = subagentSummaries.length + 1;
  if (requiredHotSessions > 64 && typeof cacheStore?.ensureHotSessionCapacity === 'function') {
    cacheStore.ensureHotSessionCapacity(requiredHotSessions + 16);
  }
  const subEntries = subagentSummaries.map((subSum) =>
    findTrajectoryCacheEntry(subSum.cascadeId, cacheStore, { hydrate: true })
  );
  const subRawStepsList = subEntries.map((entry) => entry?.steps || []);
  const combinedFallbackKeys = new Set();
  for (const k of readTrajectoryModelFacts(activeSteps).fallbackModelKeys) {
    combinedFallbackKeys.add(k);
  }
  for (const steps of subRawStepsList) {
    for (const k of readTrajectoryModelFacts(steps).fallbackModelKeys) {
      combinedFallbackKeys.add(k);
    }
  }

  const taskStepsMetaSig = (ts) =>
    ts && Number(ts.total) > 0
      ? `${ts.done}/${ts.total}:${ts.inProgress || 0}:${ts.failed || 0}:${ts.skipped || 0}:${ts.currentTitle || ''}:${(ts.items || []).map((x) => `${x.status}:${x.title}`).join('|')}`
      : '';
  const assemblyMetaSig = JSON.stringify([
    activeCascadeId || '',
    activeConvSummary?.title || '',
    activeConvSummary?.swarmTitle || '',
    activeConvSummary?.status || 'IDLE',
    activeConvSummary?.lastModifiedMs || activeEntry?.lastModifiedMs || 0,
    activeConvSummary?.liveActivity?.signature || '',
    activeConvSummary?.liveActivity?.startedAtMs || 0,
    taskStepsMetaSig(activeConvSummary?.liveActivity?.taskSteps),
    activeEntry?.lastKnownStaticContext || null,
    subagentSummaries.map((subSum, idx) => {
      const subEntry = subEntries[idx];
      const subSpec = subSum.subagentSpec || subEntry?.subagentSpec || null;
      return [
        subSum.cascadeId || '',
        subSum.status || 'IDLE',
        Boolean(subSum.killed),
        subSum.swarmState || '',
        Boolean(subSum.isSwarmWorker),
        Boolean(subSum.isSwarmAuxiliary),
        Boolean(subSum.isSideQuestion || subEntry?.isSideQuestion),
        subSum.swarmMemberName || '',
        subSum.agentScriptName || subEntry?.agentScriptName || '',
        subSum.lastModifiedMs || subEntry?.lastModifiedMs || 0,
        subSum.liveActivity?.signature || '',
        subSum.liveActivity?.startedAtMs || 0,
        taskStepsMetaSig(subSum.liveActivity?.taskSteps),
        subEntry?.lastKnownStaticContext || null,
        subSpec?.role || '',
        subSpec?.typeName || '',
      ];
    }),
  ]);

  const cachedAssembly = conversationAssemblyCache.get(cacheKey);
  if (
    cachedAssembly &&
    cachedAssembly.activeSteps === activeSteps &&
    cachedAssembly.assemblyMetaSig === assemblyMetaSig &&
    cachedAssembly.subRawStepsList.length === subRawStepsList.length &&
    cachedAssembly.subRawStepsList.every((s, idx) => s === subRawStepsList[idx]) &&
    cachedAssembly.catalogRevision === modelInputs.catalogRevision &&
    cachedAssembly.phaseEpoch === modelInputs.phaseEpoch &&
    (cachedAssembly.promptCacheTtlSig || '') === (modelInputs.promptCacheTtlSig || '') &&
    sameStableDynamicModelMap(cachedAssembly.dynamicModelMap, modelInputs.dynamicModelMap) &&
    sameFallbackUpstreams(
      cachedAssembly.fallbackUpstreams,
      combinedFallbackKeys,
      knownUpstreamByModelKey
    )
  ) {
    conversationAssemblyCache.delete(cacheKey);
    conversationAssemblyCache.set(cacheKey, cachedAssembly);
    return cachedAssembly.result;
  }

  const preparedAgentSteps = new WeakMap();
  const agentReuseInputs = {
    ...modelInputs,
    endpointId: epKey,
    activeCascadeId,
    accountScope,
    preparedAgentSteps,
    previousPreparedAgentSteps: cachedAssembly?.preparedAgentSteps,
  };
  const mainUnit = buildAgentUnitTelemetry({
    agentId: 'main',
    cascadeId: activeCascadeId,
    isMain: true,
    index: 0,
    shortLabel: '主代理',
    badgeText: '主',
    role: '主代理',
    typeName: 'root',
    agentLabel: '主代理',
    status: activeConvSummary?.status || 'IDLE',
    rawSteps: activeSteps,
    fallbackStaticContext: activeEntry?.lastKnownStaticContext || null,
    liveActivity: activeConvSummary?.liveActivity || null,
    fallbackLastModMs: activeConvSummary?.lastModifiedMs || activeEntry?.lastModifiedMs || 0,
    resolveStepModel,
    knownUpstreamByModelKey,
    includeRecentSteps: false,
    reuseInputs: agentReuseInputs,
  });

  const enrichedActiveSteps = mainUnit.taggedSteps;
  const {
    latestEnriched,
    sessionSpeed,
    sessionTtft,
    sessionAvgTokPerSec,
    sessionCostUsd,
    sessionUnpricedCalls,
    sessionInputTokens,
    sessionCacheReadTokens,
    sessionOutputTokens,
  } = mainUnit.enrichedRes;
  const { latestCacheHitPct, sessionCacheHitPct, context } = mainUnit.ctxRes;
  const mainAgentTelemetry = mainUnit.telemetryUnit;
  const mainModelBreakdown = mainAgentTelemetry.modelBreakdown;

  const activeFamilyCascadeIds = new Set(activeCascadeId ? [activeCascadeId.toLowerCase()] : []);
  const subAgentTelemetries = [];
  const hasSubagentSummaries = subagentSummaries.length > 0;
  const mainStepsForFamily = hasSubagentSummaries
    ? enrichedActiveSteps.map((st) => ({ ...st }))
    : enrichedActiveSteps;
  const allCombinedRawSteps = hasSubagentSummaries ? activeSteps.slice() : [];
  const allCombinedEnrichedSteps = hasSubagentSummaries ? mainStepsForFamily.slice() : [];
  let totalRawSessionCostUsd = sessionCostUsd;
  let totalFamilyInputTokens = sessionInputTokens;
  let totalFamilyCacheReadTokens = sessionCacheReadTokens;
  let totalFamilyOutputTokens = sessionOutputTokens;

  const subCounters = { normal: 0, swarm: 0, side: 0 };
  for (let idx = 0; idx < subagentSummaries.length; idx++) {
    const subSum = subagentSummaries[idx];
    const subCid = subSum.cascadeId;
    activeFamilyCascadeIds.add(String(subCid || '').toLowerCase());
    const subEntry = subEntries[idx];
    const subRawSteps = subRawStepsList[idx];
    for (const step of subRawSteps) allCombinedRawSteps.push(step);

    const {
      isSideQ,
      subIndex,
      sideIndex,
      agentKind,
      agentOrdinal,
      customRole,
      swarmState,
      isSwarmAuxiliary,
      shortLabel,
      badgeText,
      roleLabel,
      typeName,
      agentLabel,
    } = classifySubagentDisplayMeta(subSum, subEntry, idx, subCounters);

    const subUnit = buildAgentUnitTelemetry({
      agentId: subCid,
      cascadeId: subCid,
      isMain: false,
      isSideQuestion: isSideQ,
      sideIndex,
      agentKind,
      agentOrdinal,
      customRole,
      swarmState,
      isSwarmAuxiliary,
      index: subIndex,
      shortLabel,
      badgeText,
      role: roleLabel,
      typeName,
      agentLabel,
      status: subSum.status || 'IDLE',
      rawSteps: subRawSteps,
      fallbackStaticContext: subEntry?.lastKnownStaticContext || null,
      liveActivity: subSum.liveActivity || null,
      fallbackLastModMs: subSum.lastModifiedMs || subEntry?.lastModifiedMs || 0,
      resolveStepModel,
      knownUpstreamByModelKey,
      includeRecentSteps: false,
      reuseInputs: agentReuseInputs,
    });

    const clonedSubSteps = subUnit.taggedSteps.map((st) => ({ ...st }));
    for (const step of clonedSubSteps) allCombinedEnrichedSteps.push(step);
    totalRawSessionCostUsd += subUnit.enrichedRes.sessionCostUsd;
    totalFamilyInputTokens += subUnit.enrichedRes.sessionInputTokens;
    totalFamilyCacheReadTokens += subUnit.enrichedRes.sessionCacheReadTokens;
    totalFamilyOutputTokens += subUnit.enrichedRes.sessionOutputTokens;
    subAgentTelemetries.push({
      ...subUnit.telemetryUnit,
      recentSteps: clonedSubSteps.slice().reverse(),
    });
  }

  const allAgents = [mainAgentTelemetry, ...subAgentTelemetries];
  let aggregatedTelemetry = mainAgentTelemetry;
  let mainRecentSteps = mainUnit.recentSteps;

  if (subAgentTelemetries.length > 0) {
    mainRecentSteps = mainStepsForFamily.slice().reverse();
    allCombinedRawSteps.sort(
      (a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0) || (a.stepIndex || 0) - (b.stepIndex || 0)
    );
    allCombinedEnrichedSteps.sort(
      (a, b) =>
        (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
        (a.agentIndex || 0) - (b.agentIndex || 0) ||
        (a.stepIndex || 0) - (b.stepIndex || 0)
    );

    // 在多代理汇总视图下，将并行交错的子代理步骤按时间归入对应的主会话用户轮次，避免导轨被交错步骤切碎
    const mainTurnByIdx = new Map();
    let maxRootTurn = 0;
    for (const mSt of mainStepsForFamily) {
      if (mSt.isReverted) continue;
      const tIdx = mSt.turnIndex;
      if (!Number.isInteger(tIdx) || tIdx <= 0) continue;
      if (tIdx > maxRootTurn) maxRootTurn = tIdx;
      if (!mainTurnByIdx.has(tIdx) || mSt.isTurnStart) {
        mainTurnByIdx.set(tIdx, {
          turnIndex: tIdx,
          startMs: mSt.createdAtMs || 0,
          prompt: mSt.turnPrompt || '',
          cleanPrompt: mSt.turnPromptClean ?? '',
          hasMedia: Boolean(mSt.turnHasMedia),
          mediaOnly: Boolean(mSt.turnMediaOnly),
        });
      }
    }
    const mainTurns = Array.from(mainTurnByIdx.values()).sort(
      (a, b) => a.turnIndex - b.turnIndex
    );
    if (mainTurns.length > 0) {
      const mainTurnsByStart = mainTurns
        .slice()
        .sort((a, b) => a.startMs - b.startMs || a.turnIndex - b.turnIndex);
      let turnCursor = 0;
      let runningMaxTurn = null;
      const seenRootStarts = new Set();
      for (const st of allCombinedEnrichedSteps) {
        if (st.isReverted) {
          if (Number.isInteger(st.turnIndex) && st.turnIndex > 0) {
            st.rootTurnIndex = st.turnIndex;
            st.isRootLatestTurn = false;
            st.isRootTurnStart = Boolean(st.isTurnStart);
            st.rootTurnPrompt = st.turnPrompt || '';
            st.rootTurnPromptClean = st.turnPromptClean ?? '';
            st.rootTurnHasMedia = Boolean(st.turnHasMedia);
            st.rootTurnMediaOnly = Boolean(st.turnMediaOnly);
          }
          continue;
        }
        let matched = null;
        if (!st.isSubagent && Number.isInteger(st.turnIndex) && st.turnIndex > 0) {
          matched = mainTurnByIdx.get(st.turnIndex) || null;
        } else {
          const ts = st.createdAtMs || 0;
          while (turnCursor < mainTurnsByStart.length && mainTurnsByStart[turnCursor].startMs <= ts) {
            const candTurn = mainTurnsByStart[turnCursor];
            if (!runningMaxTurn || candTurn.turnIndex > runningMaxTurn.turnIndex) {
              runningMaxTurn = candTurn;
            }
            turnCursor += 1;
          }
          matched = runningMaxTurn || mainTurns[0];
        }
        if (matched) {
          st.rootTurnIndex = matched.turnIndex;
          st.isRootLatestTurn = matched.turnIndex === maxRootTurn;
          st.rootTurnPrompt = matched.prompt || '';
          st.rootTurnPromptClean = matched.cleanPrompt ?? '';
          st.rootTurnHasMedia = Boolean(matched.hasMedia);
          st.rootTurnMediaOnly = Boolean(matched.mediaOnly);
          if (!seenRootStarts.has(matched.turnIndex)) {
            seenRootStarts.add(matched.turnIndex);
            st.isRootTurnStart = true;
          } else {
            st.isRootTurnStart = false;
          }
        }
      }
    }
    const combinedSpeed = summarizeSpeed(allCombinedRawSteps);
    const combinedTtft = summarizeTtft(allCombinedRawSteps);
    const combinedAvgTokPerSec = roundMetric(combinedSpeed.avgTokPerSec);
    const combinedModelBreakdown = buildScopedModelBreakdown(
      allCombinedEnrichedSteps,
      resolveStepModel
    );

    const runningAgent = allAgents.find((a) => a.isRunning);
    const latestActiveAgent =
      runningAgent ||
      allAgents
        .slice()
        .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
      mainAgentTelemetry;

    const agentsWithSteps = allAgents.filter((a) => a.stepCount > 0);
    const latestMetricAgent =
      latestActiveAgent.stepCount > 0
        ? latestActiveAgent
        : agentsWithSteps.find((a) => a.isRunning) ||
          agentsWithSteps
            .slice()
            .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
          latestActiveAgent;

    // 汇总视图与自动跟随上下文始终锁定主线（主代理与常规子代理），防止旁路提问抽屉篡改主会话 10 通道上下文水位
    const mainlineAgents = allAgents.filter((a) => !a.isSideQuestion);
    const activeMainlineAgent = !latestActiveAgent.isSideQuestion
      ? latestActiveAgent
      : mainlineAgents.find((a) => a.isRunning) ||
        mainlineAgents
          .slice()
          .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
        mainAgentTelemetry;
    const mainlineWithSteps = mainlineAgents.filter((a) => a.stepCount > 0);
    const contextMetricAgent = !latestMetricAgent.isSideQuestion
      ? latestMetricAgent
      : mainlineWithSteps.find((a) => a.isRunning) ||
        mainlineWithSteps
          .slice()
          .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
        mainAgentTelemetry;

    const roleSummaryParts = [];
    if (subCounters.swarm > 0) roleSummaryParts.push(`${subCounters.swarm} 蜂群`);
    if (subCounters.normal > 0) roleSummaryParts.push(`${subCounters.normal} 子代理`);
    if (subCounters.side > 0) {
      roleSummaryParts.push(
        roleSummaryParts.length > 0 ? `${subCounters.side} 旁问` : `${subCounters.side} 旁路提问`
      );
    }
    const aggregatedRoleLabel =
      roleSummaryParts.length > 0
        ? `主代理 + ${roleSummaryParts.join(' + ')}`
        : `主代理 + ${subAgentTelemetries.length} 子代理`;

    const totalCostUsd = roundSessionCost(totalRawSessionCostUsd);
    const totalUnpricedCalls = allAgents.reduce(
      (sum, a) => sum + (a.sessionUnpricedCalls || 0),
      0
    );
    const totalFamilyPromptTokens = totalFamilyInputTokens + totalFamilyCacheReadTokens;
    const combinedSessionCacheHitPct =
      totalFamilyPromptTokens > 0
        ? +((totalFamilyCacheReadTokens / totalFamilyPromptTokens) * 100).toFixed(1)
        : 0;

    const runningSubs = subAgentTelemetries.filter((a) => a.isRunning);
    const primaryRunningSub = runningSubs
      .slice()
      .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0];
    const activeActivityAgent =
      primaryRunningSub || (mainAgentTelemetry.isRunning ? mainAgentTelemetry : null);
    const aggregatedLiveActivity = activeActivityAgent?.liveActivity
      ? {
          ...activeActivityAgent.liveActivity,
          agentId: activeActivityAgent.agentId,
          agentKind: activeActivityAgent.agentKind || (activeActivityAgent.isMain ? 'main' : activeActivityAgent.isSideQuestion ? 'side_question' : 'subagent'),
          agentOrdinal: activeActivityAgent.agentOrdinal || 0,
          agentBadge: activeActivityAgent.badgeText,
          agentShortLabel: activeActivityAgent.shortLabel,
          agentRole: activeActivityAgent.role,
          agentIndex: activeActivityAgent.index,
          isMain: Boolean(activeActivityAgent.isMain),
          ...(activeActivityAgent.isSideQuestion
            ? { isSideQuestion: true, sideIndex: activeActivityAgent.sideIndex || 0 }
            : {}),
          parallelCount: runningSubs.length > 1 ? runningSubs.length : 1,
        }
      : null;

    const combinedLastKnownTtftSec =
      findLastValidStepTtft(allCombinedEnrichedSteps) ??
      latestMetricAgent.lastKnownTtftSec ??
      null;
    const combinedLastKnownTokPerSec =
      findLastValidStepTokPerSec(allCombinedEnrichedSteps) ??
      latestMetricAgent.lastKnownTokPerSec ??
      null;

    aggregatedTelemetry = {
      agentId: 'all',
      cascadeId: activeCascadeId,
      isMain: false,
      agentKind: 'all',
      agentOrdinal: 0,
      index: -1,
      shortLabel: '全部汇总',
      badgeText: '全部',
      role: aggregatedRoleLabel,
      typeName: 'all',
      activeAgentId: activeMainlineAgent.agentId,
      activeAgentKind: activeMainlineAgent.agentKind || (activeMainlineAgent.isMain ? 'main' : activeMainlineAgent.isSideQuestion ? 'side_question' : 'subagent'),
      activeAgentOrdinal: activeMainlineAgent.agentOrdinal || 0,
      activeAgentShortLabel: activeMainlineAgent.shortLabel,
      activeAgentBadge: activeMainlineAgent.badgeText,
      activeAgentRole: activeMainlineAgent.role,
      isRunning: allAgents.some((a) => a.isRunning),
      status: allAgents.some((a) => a.isRunning) ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
      liveActivity: aggregatedLiveActivity,
      stepCount: allAgents.reduce((sum, a) => sum + Number(a.stepCount || 0), 0),
      latestTokPerSec: latestMetricAgent.latestTokPerSec,
      lastKnownTokPerSec: combinedLastKnownTokPerSec,
      latestStreamTokPerSec: latestMetricAgent.latestStreamTokPerSec ?? null,
      latestStreamSec: latestMetricAgent.latestStreamSec ?? null,
      latestStreamSpeedReason: latestMetricAgent.latestStreamSpeedReason ?? null,
      latestStreamBufferedHint: Boolean(latestMetricAgent.latestStreamBufferedHint),
      latestOutputTokens: latestMetricAgent.latestOutputTokens ?? null,
      latestThinkingTokens: latestMetricAgent.latestThinkingTokens ?? null,
      latestTtftSec: latestMetricAgent.latestTtftSec,
      lastKnownTtftSec: combinedLastKnownTtftSec,
      latestSpeedReason: latestMetricAgent.latestSpeedReason,
      avgTokPerSec: combinedAvgTokPerSec,
      speedSummary: combinedSpeed,
      ttftSummary: combinedTtft,
      latestStepCostUsd: latestMetricAgent.latestStepCostUsd,
      sessionCostUsd: totalCostUsd,
      sessionUnpricedCalls: totalUnpricedCalls,
      inputTokens: totalFamilyInputTokens,
      cacheReadTokens: totalFamilyCacheReadTokens,
      outputTokens: totalFamilyOutputTokens,
      totalTokens: totalFamilyInputTokens + totalFamilyCacheReadTokens + totalFamilyOutputTokens,
      latestPromptTokens: latestMetricAgent.latestPromptTokens ?? 0,
      latestCacheHitPct: latestMetricAgent.latestCacheHitPct,
      sessionCacheHitPct: combinedSessionCacheHitPct,
      cacheMissSummary: mergeCacheMissSummaries(allAgents.map((a) => a.cacheMissSummary)),
      hasKnownModel: Boolean(latestMetricAgent.hasKnownModel),
      activeModelKey: latestMetricAgent.activeModelKey || '',
      latestModelKey: latestMetricAgent.latestModelKey || latestMetricAgent.activeModelKey || '',
      activeBaseModelShort: latestMetricAgent.activeBaseModelShort || '',
      activeBaseModelLabel: latestMetricAgent.activeBaseModelLabel || '',
      activeModelShort: latestMetricAgent.activeModelShort,
      activeModelLabel: latestMetricAgent.activeModelLabel,
      activeModelUpstream: latestMetricAgent.activeModelUpstream,
      context: contextMetricAgent.context,
      modelBreakdown: combinedModelBreakdown,
      lastModifiedMs: latestActiveAgent.lastModifiedMs,
    };
  }

  const latestFamilyStep =
    allCombinedEnrichedSteps.length > 0
      ? allCombinedEnrichedSteps[allCombinedEnrichedSteps.length - 1]
      : latestEnriched;

  const mainPromptCache = buildMainPromptCacheAnchor({
    cascadeId: activeCascadeId,
    title: activeConvSummary?.title || '',
    mainAgentTelemetry,
    enrichedActiveSteps,
    context,
    subAgentTelemetries,
  });

  const activeConversation = {
    cascadeId: activeCascadeId,
    title: activeConvSummary?.title || '当前会话',
    ...(activeConvSummary?.swarmTitle ? { swarmTitle: activeConvSummary.swarmTitle } : {}),
    isRunning: activeConvSummary?.status === 'CASCADE_RUN_STATUS_RUNNING',
    status: activeConvSummary?.status || 'IDLE',
    liveActivity: mainAgentTelemetry.liveActivity || null,
    promptCache: mainPromptCache,
    stepCount: mainAgentTelemetry.stepCount,
    hasSubagents: subAgentTelemetries.length > 0,
    subagentCount: subAgentTelemetries.length,
    swarmCount: subCounters.swarm,
    normalSubagentCount: subCounters.normal,
    sideQuestionCount: subCounters.side,
    totalStepsAllAgents: subAgentTelemetries.length
      ? aggregatedTelemetry.stepCount
      : mainAgentTelemetry.stepCount,
    latestTokPerSec: mainAgentTelemetry.latestTokPerSec,
    lastKnownTokPerSec:
      mainAgentTelemetry.lastKnownTokPerSec ?? findLastValidStepTokPerSec(enrichedActiveSteps),
    latestStreamTokPerSec: mainAgentTelemetry.latestStreamTokPerSec,
    latestStreamSec: mainAgentTelemetry.latestStreamSec,
    latestStreamSpeedReason: mainAgentTelemetry.latestStreamSpeedReason,
    latestStreamBufferedHint: mainAgentTelemetry.latestStreamBufferedHint,
    latestOutputTokens: mainAgentTelemetry.latestOutputTokens,
    latestThinkingTokens: mainAgentTelemetry.latestThinkingTokens,
    latestTtftSec: mainAgentTelemetry.latestTtftSec,
    lastKnownTtftSec:
      mainAgentTelemetry.lastKnownTtftSec ?? findLastValidStepTtft(enrichedActiveSteps),
    latestSpeedReason: mainAgentTelemetry.latestSpeedReason,
    avgTokPerSec: sessionAvgTokPerSec,
    speedSummary: sessionSpeed,
    ttftSummary: sessionTtft,
    latestStepCostUsd: mainAgentTelemetry.latestStepCostUsd,
    sessionCostUsd: roundSessionCost(sessionCostUsd),
    sessionUnpricedCalls,
    inputTokens: sessionInputTokens,
    cacheReadTokens: sessionCacheReadTokens,
    outputTokens: sessionOutputTokens,
    totalTokens: sessionInputTokens + sessionCacheReadTokens + sessionOutputTokens,
    latestPromptTokens: mainAgentTelemetry.latestPromptTokens,
    latestCacheHitPct,
    sessionCacheHitPct,
    cacheMissSummary: mainAgentTelemetry.cacheMissSummary,
    hasKnownModel: mainAgentTelemetry.hasKnownModel,
    activeModelKey: mainAgentTelemetry.activeModelKey || '',
    latestModelKey: mainAgentTelemetry.latestModelKey || mainAgentTelemetry.activeModelKey || '',
    activeBaseModelShort: mainAgentTelemetry.activeBaseModelShort,
    activeBaseModelLabel: mainAgentTelemetry.activeBaseModelLabel,
    activeModelShort: mainAgentTelemetry.activeModelShort,
    activeModelLabel: mainAgentTelemetry.activeModelLabel,
    activeModelUpstream: mainAgentTelemetry.activeModelUpstream,
    context,
    recentSteps: mainRecentSteps,
    modelBreakdown: mainModelBreakdown,
    agents: allAgents,
    aggregated: aggregatedTelemetry,
  };

  const result = {
    activeConversation,
    activeFamilyCascadeIds,
    latestFamilyStep,
  };

  let assemblyStepBudget = Array.isArray(activeSteps) ? activeSteps.length : 0;
  for (const subSteps of subRawStepsList) {
    if (Array.isArray(subSteps)) assemblyStepBudget += subSteps.length;
  }
  conversationAssemblyCache.delete(cacheKey);
  conversationAssemblyCache.set(cacheKey, {
    activeSteps,
    subRawStepsList,
    preparedAgentSteps,
    assemblyMetaSig,
    catalogRevision: modelInputs.catalogRevision,
    phaseEpoch: modelInputs.phaseEpoch,
    promptCacheTtlSig: modelInputs.promptCacheTtlSig || '',
    dynamicModelMap: modelInputs.dynamicModelMap,
    fallbackUpstreams: snapshotFallbackUpstreams(combinedFallbackKeys, knownUpstreamByModelKey),
    stepBudget: assemblyStepBudget,
    result,
  });
  const endpointPrefixOf = (k) => {
    const str = String(k || '');
    const sep = str.indexOf('::');
    return sep >= 0 ? str.slice(0, sep) : str;
  };
  let totalAssemblySteps = 0;
  const endpointEntryCounts = new Map();
  for (const [k, rec] of conversationAssemblyCache.entries()) {
    totalAssemblySteps += Number(rec?.stepBudget || 0);
    const ep = endpointPrefixOf(k);
    endpointEntryCounts.set(ep, (endpointEntryCounts.get(ep) || 0) + 1);
  }
  while (conversationAssemblyCache.size > MAX_CONVERSATION_ASSEMBLY_CACHE) {
    const oldestKey = conversationAssemblyCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = conversationAssemblyCache.get(oldestKey);
    conversationAssemblyCache.delete(oldestKey);
    totalAssemblySteps -= Number(evicted?.stepBudget || 0);
    const ep = endpointPrefixOf(oldestKey);
    endpointEntryCounts.set(ep, Math.max(0, (endpointEntryCounts.get(ep) || 1) - 1));
  }
  if (totalAssemblySteps > MAX_CONVERSATION_ASSEMBLY_TOTAL_STEPS) {
    for (const key of Array.from(conversationAssemblyCache.keys())) {
      if (totalAssemblySteps <= MAX_CONVERSATION_ASSEMBLY_TOTAL_STEPS) break;
      const ep = endpointPrefixOf(key);
      if ((endpointEntryCounts.get(ep) || 0) <= 1) continue;
      const evicted = conversationAssemblyCache.get(key);
      conversationAssemblyCache.delete(key);
      totalAssemblySteps -= Number(evicted?.stepBudget || 0);
      endpointEntryCounts.set(ep, Math.max(0, (endpointEntryCounts.get(ep) || 1) - 1));
    }
  }

  return result;
}

export function deleteConversationAssembliesByPrefix(prefix) {
  for (const key of Array.from(conversationAssemblyCache.keys())) {
    if (key.startsWith(prefix)) {
      conversationAssemblyCache.delete(key);
    }
  }
}

export function clearConversationAssemblyMemo() {
  conversationAssemblyCache.clear();
}
