/** @fileoverview 用量测量、时间窗、配额周期、模型分解与趋势纯计算。 */

import {
  MEASUREMENT_VERSION,
  accumulateSpeed,
  createSpeedAccumulator,
  finishSpeed,
  parseIsoMs,
  roundMetric,
} from '../metrics/measurement.mjs';
import {
  classifyModelBillingChannel,
  computeStepCost,
  formatUpstreamModelId,
  isArgonModelIdentifier,
  isCarbonModelIdentifier,
  resolvePricingAt,
} from '../pricing/model-pricing.mjs';

/** @typedef {ReturnType<import('./pricing/model-pricing.mjs').createStepModelResolver>} StepModelResolver */

function safeTok(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function computeStepUsage(st, pricing) {
  const inTok = safeTok(st.inputTokens);
  const cacheTok = safeTok(st.cacheReadTokens);
  const outTok = safeTok(st.outputTokens);
  const thinkTok = safeTok(st.thinkingTokens);
  const respTok =
    st.responseTokens !== undefined && st.responseTokens !== null
      ? safeTok(st.responseTokens)
      : Math.max(0, outTok - thinkTok);
  const stepTotalTokens = inTok + cacheTok + outTok;
  const stepCost = computeStepCost(st, pricing);
  const resolvedCost = Number.isFinite(stepCost) ? stepCost : 0;
  const unpriced = stepCost === null ? 1 : 0;
  const effectivePricing =
    pricing && Array.isArray(pricing.phases) && pricing.phases.length > 0 && Number(st.createdAtMs) > 0
      ? resolvePricingAt(pricing, Number(st.createdAtMs))
      : pricing;
  const savedCost = effectivePricing
    ? (cacheTok / 1_000_000) * Math.max(0, effectivePricing.input - effectivePricing.cache)
    : 0;
  return {
    inTok,
    cacheTok,
    outTok,
    thinkTok,
    respTok,
    stepTotalTokens,
    stepCost,
    resolvedCost,
    savedCost,
    unpriced,
  };
}

export function normalizeUsageOwnerAccount(val) {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

export const COMPACTION_QUOTA_SETTLE_MAX_MS = 180_000;
export const STEP_QUOTA_DURATION_CAP_SEC = 600;

/**
 * 解析单步用于官方配额周期窗口（`5h` / `weekly` / `cycle`）边界比对的结算时间戳：
 * 服务端配额桶的 `resetTime` 锚定在周期内首笔请求完成扣费时刻（而非 `createdAt` 发起时刻），
 * 使用完成时刻（无流式计时的自动压缩 `CHECKPOINT` 步按合理结算上限及下一步发起时刻封顶）避免漏计开启新周期的首步。
 */
export function resolveStepQuotaBillingMs(st, nextStep, nowMs) {
  const tMs = Number(st?.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
  if (!(tMs > 0) || tMs > nowMs) return tMs;
  const durSec = Number(st?.totalDurationSec);
  if (Number.isFinite(durSec) && durSec > 0) {
    const endMs = tMs + Math.round(Math.min(durSec, STEP_QUOTA_DURATION_CAP_SEC) * 1000);
    return Math.min(nowMs, endMs);
  }
  if (st?.isCompactionStep) {
    const nextMs = Number(nextStep?.createdAtMs) > tMs ? Number(nextStep.createdAtMs) : Infinity;
    return Math.min(nowMs, nextMs, tMs + COMPACTION_QUOTA_SETTLE_MAX_MS);
  }
  return tMs;
}

/**
 * 获取本地当日 00:00:00.000 的毫秒时间戳。
 *
 * @param {Date|number} [now=new Date()]
 * @returns {number}
 */
export function getStartOfLocalDayMs(now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function getStartOfLocalOffsetDaysMs(nowMs, offsetDays) {
  const d = new Date(nowMs);
  d.setDate(d.getDate() - offsetDays);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 获取本地下一个周一 00:00:00.000 的 ISO 时间字符串（用于自定义本机周限额重置倒计时）。
 *
 * @param {Date|number} [now=new Date()]
 * @returns {string}
 */
export function getNextMondayResetIso(now = new Date()) {
  const d = new Date(now);
  const day = d.getDay(); // 0 = Sun, 1 = Mon ...
  const daysUntilMon = day === 0 ? 1 : 8 - day;
  d.setDate(d.getDate() + daysUntilMon);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/**
 * 获取本地本周一 00:00:00.000 的毫秒时间戳。
 *
 * @param {Date|number} [now=new Date()]
 * @returns {number}
 */
function getStartOfCurrentWeekMs(now = new Date()) {
  const d = new Date(now);
  const day = d.getDay(); // 0 = Sun, 1 = Mon
  const diffToMon = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diffToMon);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 根据时间范围键名 (`rangeKey`) 与官方配额重置锚点 (`cycleAnchors`) 解析起止毫秒时间戳。
 *
 * @param {string} [rangeKey='all']
 * @param {number} [customStartMs=0]
 * @param {number} [customEndMs=0]
 * @param {number} [nowMs=Date.now()]
 * @param {{ fiveHourResetMs?: number, weeklyResetMs?: number }} [cycleAnchors={}]
 * @returns {{ key: string, label: string, startMs: number, endMs: number }}
 */
export function resolveTimeWindow(
  rangeKey = 'all',
  customStartMs = 0,
  customEndMs = 0,
  nowMs = Date.now(),
  cycleAnchors = {},
  isCustomWeeklyMode = false
) {
  const now = new Date(nowMs);
  switch (rangeKey) {
    case 'cycle': {
      const resetWkMs = !isCustomWeeklyMode ? cycleAnchors.weeklyResetMs || 0 : 0;
      const startCycleMs =
        resetWkMs > nowMs
          ? Math.min(nowMs, resetWkMs - 7 * 24 * 3600 * 1000)
          : getStartOfCurrentWeekMs(now);
      return {
        key: 'cycle',
        label: isCustomWeeklyMode ? '本周' : '当前周期',
        startMs: startCycleMs,
        endMs: nowMs,
      };
    }
    case '5h': {
      const reset5hMs = cycleAnchors.fiveHourResetMs || 0;
      const start5hMs =
        reset5hMs > nowMs
          ? Math.min(nowMs, reset5hMs - 5 * 3600 * 1000)
          : nowMs - 5 * 3600 * 1000;
      return {
        key: '5h',
        label: reset5hMs > nowMs ? '当前 5h 周期' : '近 5 小时',
        startMs: start5hMs,
        endMs: nowMs,
      };
    }
    case 'today':
      return { key: 'today', label: '今日', startMs: getStartOfLocalDayMs(now), endMs: nowMs };
    case '24h':
      return { key: '24h', label: '近 24 小时', startMs: nowMs - 24 * 3600 * 1000, endMs: nowMs };
    case 'week': {
      const resetWkMs = cycleAnchors.weeklyResetMs || 0;
      const startWkMs =
        resetWkMs > nowMs
          ? Math.min(nowMs, resetWkMs - 7 * 24 * 3600 * 1000)
          : getStartOfCurrentWeekMs(now);
      return {
        key: 'week',
        label: resetWkMs > nowMs ? '当前周限周期' : '本周',
        startMs: startWkMs,
        endMs: nowMs,
      };
    }
    case '7d':
      return {
        key: '7d',
        label: '近 7 天',
        startMs: getStartOfLocalOffsetDaysMs(nowMs, 7),
        endMs: nowMs,
      };
    case '14d':
      return {
        key: '14d',
        label: '近 14 天',
        startMs: getStartOfLocalOffsetDaysMs(nowMs, 14),
        endMs: nowMs,
      };
    case '30d':
      return {
        key: '30d',
        label: '近 30 天',
        startMs: getStartOfLocalOffsetDaysMs(nowMs, 30),
        endMs: nowMs,
      };
    case 'custom': {
      const s = Number(customStartMs) > 0 ? Number(customStartMs) : 0;
      const e = Number(customEndMs) > 0 ? Number(customEndMs) : nowMs;
      return {
        key: 'custom',
        label: '自定义时段',
        startMs: Math.min(s, e),
        endMs: Math.max(s, e),
      };
    }
    case 'all':
    default:
      return { key: 'all', label: '全部时间', startMs: 0, endMs: Infinity };
  }
}

const LOCAL_TIMEZONE_TTL_MS = 30_000;
let cachedLocalTimeZone = '';
let cachedLocalTimeZoneAtMs = 0;

export function resolveCachedLocalTimeZone() {
  const nowMs = Date.now();
  if (cachedLocalTimeZone && nowMs - cachedLocalTimeZoneAtMs < LOCAL_TIMEZONE_TTL_MS) {
    return cachedLocalTimeZone;
  }
  cachedLocalTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  cachedLocalTimeZoneAtMs = nowMs;
  return cachedLocalTimeZone;
}

/**
 * 创建一个空的用量统计累加桶。
 */
export function createUsageBucket() {
  return {
    calls: 0,
    conversationsSet: new Set(),
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    responseTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    savedCostUsd: 0,
  };
}

/**
 * 将单个模型步骤的 Token 与成本累加至目标统计桶。
 *
 * @param {ReturnType<typeof createUsageBucket>} bucket
 * @param {object} usage 已归一化的单步用量
 * @param {string} cascadeId 会话标识
 */
export function accumulateStepIntoBucket(bucket, usage, cascadeId) {
  const { inTok, cacheTok, outTok, thinkTok, respTok, stepTotalTokens,
    resolvedCost, savedCost, unpriced } = usage;
  if (unpriced) bucket.unpricedCalls = (bucket.unpricedCalls || 0) + 1;
  bucket.calls += 1;
  if (cascadeId) bucket.conversationsSet.add(cascadeId);
  bucket.inputTokens += inTok;
  bucket.cacheReadTokens += cacheTok;
  bucket.outputTokens += outTok;
  bucket.thinkingTokens += thinkTok;
  bucket.responseTokens += respTok;
  bucket.totalTokens += stepTotalTokens;
  bucket.costUsd += resolvedCost;
  bucket.savedCostUsd += savedCost;
}

/**
 * 将累加完成的用量桶定型为可序列化的前端统计结构（计算缓存命中率并舍入金额）。
 *
 * @param {ReturnType<typeof createUsageBucket>} bucket
 */
export function finalizeUsageBucket(bucket) {
  const promptTokens = bucket.inputTokens + bucket.cacheReadTokens;
  const cacheHitPct =
    promptTokens > 0 ? +((bucket.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0;
  return {
    calls: bucket.calls,
    conversationsCount: bucket.conversationsSet.size,
    inputTokens: bucket.inputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    outputTokens: bucket.outputTokens,
    thinkingTokens: bucket.thinkingTokens,
    responseTokens: bucket.responseTokens,
    totalTokens: bucket.totalTokens,
    costUsd: +bucket.costUsd.toFixed(2),
    unpricedCalls: bucket.unpricedCalls || 0,
    savedCostUsd: +bucket.savedCostUsd.toFixed(2),
    cacheHitPct,
  };
}

export function resolvePrimaryShortName(shortNameCounts, fallback = '') {
  if (!(shortNameCounts instanceof Map) || shortNameCounts.size === 0) return fallback;
  let bestName = fallback;
  let bestCount = -1;
  for (const [name, count] of shortNameCounts.entries()) {
    if (
      count > bestCount ||
      (count === bestCount &&
        (name.length < bestName.length || (name.length === bestName.length && name < bestName)))
    ) {
      bestName = name;
      bestCount = count;
    }
  }
  return bestName;
}

/**
 * 将单步统计数据累加至按模型分组的映射表中（供单代理、主+子汇总与全局时间范围共用）。
 *
 * @param {Map<string, object>} perModelStats
 * @param {object} st
 * @param {object} mInfo
 * @param {number|null} stepCost
 */
export function accumulateStepIntoModelMap(perModelStats, st, mInfo, stepCost) {
  const inTok = safeTok(st?.inputTokens);
  const cacheTok = safeTok(st?.cacheReadTokens);
  const outTok = safeTok(st?.outputTokens);
  const thinkTok = safeTok(st?.thinkingTokens);
  const respTok =
    st?.responseTokens !== undefined && st?.responseTokens !== null
      ? safeTok(st.responseTokens)
      : Math.max(0, outTok - thinkTok);
  const stepTotalTokens = inTok + cacheTok + outTok;
  const unpriced = stepCost === null ? 1 : 0;
  const modelGroupKey = mInfo.baseLabel || mInfo.label;

  if (!perModelStats.has(modelGroupKey)) {
    perModelStats.set(modelGroupKey, {
      label: modelGroupKey,
      shortName: mInfo.shortName,
      shortNameCounts: new Map(),
      fallbackModelId:
        mInfo.modelId && mInfo.modelId !== 'unknown'
          ? formatUpstreamModelId(mInfo.modelId, mInfo)
          : '',
      upstreamModelCounts: new Map(),
      modelKeyCounts: new Map(),
      family: mInfo.family,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      responseTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      ttftSumSec: 0,
      ttftSampleCount: 0,
      speedAccumulator: createSpeedAccumulator(),
      anomalySteps: 0,
      anomalyCount: 0,
      anomalyDangerCount: 0,
      anomalyTotalDelaySec: 0,
      anomalyByKind: {},
    });
  }
  const agg = perModelStats.get(modelGroupKey);
  if (mInfo.shortName) {
    agg.shortNameCounts.set(mInfo.shortName, (agg.shortNameCounts.get(mInfo.shortName) || 0) + 1);
  }
  if (st.responseModel) {
    const formattedResp = formatUpstreamModelId(st.responseModel, mInfo);
    agg.upstreamModelCounts.set(
      formattedResp,
      (agg.upstreamModelCounts.get(formattedResp) || 0) + 1
    );
  }
  const rawModelKey = String(st?.modelKey || mInfo?.rawModel || '').trim();
  if (rawModelKey && rawModelKey !== 'unknown') {
    agg.modelKeyCounts.set(rawModelKey, (agg.modelKeyCounts.get(rawModelKey) || 0) + 1);
  }
  if (st?.anomaly && Number(st.anomaly.count) > 0) {
    agg.anomalySteps += 1;
    agg.anomalyCount += Number(st.anomaly.count);
    if (st.anomaly.severity === 'danger') {
      agg.anomalyDangerCount += 1;
    }
    if (Number(st.anomaly.totalDelaySec) > 0) {
      agg.anomalyTotalDelaySec += Number(st.anomaly.totalDelaySec);
    }
    if (st.anomaly.kinds && typeof st.anomaly.kinds === 'object') {
      for (const [k, v] of Object.entries(st.anomaly.kinds)) {
        const cnt = Number(v || 0);
        if (cnt > 0) {
          agg.anomalyByKind[k] = (agg.anomalyByKind[k] || 0) + cnt;
        }
      }
    } else if (st.anomaly.primaryKind) {
      agg.anomalyByKind[st.anomaly.primaryKind] =
        (agg.anomalyByKind[st.anomaly.primaryKind] || 0) + Number(st.anomaly.count);
    }
  }
  if (st.isFailedAttemptStep) {
    return;
  }
  accumulateSpeed(agg.speedAccumulator, st);
  if (
    !st.isCompactionStep &&
    !st.isImageGenStep &&
    st.measurementVersion === MEASUREMENT_VERSION &&
    st.isComplete &&
    Number.isFinite(st.totalDurationSec) &&
    Number.isFinite(st.nativeTtftSec) &&
    st.nativeTtftSec >= 0 &&
    st.nativeTtftSec <= st.totalDurationSec + 0.01
  ) {
    agg.ttftSumSec += st.nativeTtftSec;
    agg.ttftSampleCount += 1;
  }

  agg.calls += 1;
  agg.inputTokens += inTok;
  agg.cacheReadTokens += cacheTok;
  agg.outputTokens += outTok;
  agg.thinkingTokens += thinkTok;
  agg.responseTokens += respTok;
  agg.totalTokens += stepTotalTokens;
  agg.costUsd += Number.isFinite(stepCost) ? stepCost : 0;
  agg.unpricedCalls = (agg.unpricedCalls || 0) + unpriced;
}

/**
 * 将按模型分组的统计映射表定型并排序为前端可渲染数组。
 *
 * @param {Map<string, object>} perModelStats
 * @returns {object[]}
 */
export function finalizeModelBreakdownMap(perModelStats) {
  return Array.from(perModelStats.values())
    .sort((a, b) => b.calls - a.calls || String(a.label).localeCompare(String(b.label)))
    .map(
      ({
        speedAccumulator,
        shortNameCounts,
        upstreamModelCounts,
        modelKeyCounts,
        fallbackModelId,
        ttftSumSec,
        ttftSampleCount,
        anomalySteps,
        anomalyCount,
        anomalyDangerCount,
        anomalyTotalDelaySec,
        anomalyByKind,
        ...m
      }) => {
        const primaryShortName = resolvePrimaryShortName(shortNameCounts, m.shortName);
        const sortedUpstream = Array.from((upstreamModelCounts || new Map()).entries())
          .sort((a, b) => b[1] - a[1])
          .map(([name]) => name);
        const sortedModelKeys = Array.from((modelKeyCounts || new Map()).entries())
          .sort((a, b) => b[1] - a[1])
          .map(([key]) => key);
        const primaryUpstream =
          sortedUpstream.length > 0
            ? sortedUpstream[0]
            : fallbackModelId || primaryShortName || m.label;
        const finishedSpeed = finishSpeed(speedAccumulator);
        const promptTokens = m.inputTokens + m.cacheReadTokens;
        const cacheHitPct =
          promptTokens > 0 ? +((m.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0;
        const avgTtftSec =
          ttftSampleCount > 0 ? roundMetric(ttftSumSec / ttftSampleCount) : null;
        const hasAnomalies = Number(anomalyCount || 0) > 0;
        return {
          ...m,
          shortName: primaryShortName,
          upstreamName: primaryUpstream,
          upstreamModels: sortedUpstream,
          ...(sortedModelKeys.length > 0
            ? { modelKey: sortedModelKeys[0], modelKeys: sortedModelKeys }
            : {}),
          costUsd: +m.costUsd.toFixed(6),
          cacheHitPct,
          avgTtftSec,
          ttftSampleCount,
          avgTokPerSec: roundMetric(finishedSpeed.avgTokPerSec),
          speedSummary: finishedSpeed,
          ...(hasAnomalies
            ? {
                anomalySteps: Number(anomalySteps || 0),
                anomalyCount: Number(anomalyCount || 0),
                anomalyDangerCount: Number(anomalyDangerCount || 0),
                anomalyTotalDelaySec: +(Number(anomalyTotalDelaySec || 0)).toFixed(1),
                anomalyByKind: anomalyByKind || {},
              }
            : {}),
        };
      }
    );
}

/**
 * 针对给定步骤数组构建按模型聚合的统计列表（供单代理、主+子汇总及全局时间范围复用）。
 *
 * @param {object[]} [steps=[]]
 * @param {StepModelResolver} resolveStepModel
 * @returns {object[]}
 */
export function buildScopedModelBreakdown(steps, resolveStepModel) {
  const perModelStats = new Map();
  for (const st of steps) {
    if (!st || typeof st !== 'object') continue;
    const mInfo = resolveStepModel(st);
    const stepCost = computeStepCost(st, mInfo.pricing);
    accumulateStepIntoModelMap(perModelStats, st, mInfo, stepCost);
  }
  return finalizeModelBreakdownMap(perModelStats);
}

export const MAX_TREND_TIMESTAMP_MS = 8_640_000_000_000_000;
export const CONSUMPTION_PRESET_RANGE_KEYS = ['cycle', 'today', '24h', '7d', '14d', '30d', 'all'];
export function buildQuotaPoolCycleMap(quotaPoolsMap, nowMs) {
  const poolCycleBuckets = new Map();
  if (quotaPoolsMap instanceof Map && quotaPoolsMap.size > 0) {
    const weekFallbackStartMs = getStartOfCurrentWeekMs(new Date(nowMs));
    for (const [poolKey, poolObj] of quotaPoolsMap.entries()) {
      const reset5hMs = parseIsoMs(poolObj?.resetTime) || 0;
      const start5hMs =
        reset5hMs > nowMs
          ? Math.min(nowMs, reset5hMs - 5 * 3600 * 1000)
          : nowMs - 5 * 3600 * 1000;
      const resetWkMs = parseIsoMs(poolObj?.weeklyResetTime) || 0;
      const hasOfficialWk = resetWkMs > nowMs;
      const startWkMs = hasOfficialWk
        ? Math.min(nowMs, resetWkMs - 7 * 24 * 3600 * 1000)
        : weekFallbackStartMs;
      poolCycleBuckets.set(poolKey, {
        start5hMs,
        startWkMs,
        hasOfficialWk,
        b5h: createUsageBucket(),
        bWk: createUsageBucket(),
        pricedTokens5h: 0,
        pricedTokensWk: 0,
        modelCosts5h: new Map(),
        modelCostsWk: new Map(),
        modelTokens5h: new Map(),
        modelTokensWk: new Map(),
        lastActivityMs: 0,
        recent10mSessions: new Map(),
      });
    }
  }
  return poolCycleBuckets;
}

export function normalizeCyclePoolFilter(rawPool, availablePoolKeys = null) {
  const raw = typeof rawPool === 'string' ? rawPool.trim() : '';
  if (!raw || raw.toLowerCase() === 'all') return 'all';
  const lower = raw.toLowerCase();
  let canonical = raw;
  if (lower === 'gemini') canonical = 'Gemini';
  else if (lower === 'argon' || lower === 'gemini 4 argon') canonical = 'Argon';
  else if (lower === 'carbon' || lower === 'gemini 4 carbon') canonical = 'Carbon';
  else if (lower === 'claude & gpt' || lower === 'claude' || lower === 'gpt') {
    canonical = 'Claude & GPT';
  }
  if (availablePoolKeys && availablePoolKeys.size > 0 && !availablePoolKeys.has(canonical)) {
    for (const k of availablePoolKeys.keys()) {
      if (String(k).toLowerCase() === lower) return k;
    }
    return 'all';
  }
  return canonical;
}

export function resolveStepPoolAssignment(
  st,
  mInfo,
  poolCycleBuckets,
  poolByModel,
  hasDedicatedCarbonPool,
  hasDedicatedArgonPool,
  billingContext = null
) {
  const stepChannelHint =
    st?.billingChannel ||
    (billingContext?.entryAppSource === 'cli' && billingContext?.cliBillingMode
      ? billingContext.cliBillingMode
      : '');
  let cachedPool = poolByModel.get(mInfo);
  if (
    !cachedPool ||
    cachedPool.key !== st.modelKey ||
    cachedPool.response !== st.responseModel ||
    cachedPool.displayName !== st.modelDisplayName ||
    cachedPool.stepChannelHint !== stepChannelHint
  ) {
    let billingChannel = mInfo?.billingChannel || 'official';
    let externalSource = mInfo?.externalSource || '';
    if (
      billingChannel === 'official' &&
      (stepChannelHint ||
        billingContext?.runtimeBillingMode ||
        billingContext?.dynamicModelMap)
    ) {
      const classified = classifyModelBillingChannel({
        rawModelKey: st.modelKey,
        modelId: mInfo?.modelId || '',
        responseModel: st.responseModel,
        displayLabel: st.modelDisplayName || mInfo?.label || '',
        apiProvider: st.apiProvider || '',
        stepBillingChannel: stepChannelHint,
        dynEntry: billingContext?.dynamicModelMap?.get?.(st.modelKey) || null,
        runtimeBillingMode: billingContext?.runtimeBillingMode || '',
        hasOfficialSubscriptionBuckets: billingContext?.hasOfficialSubscriptionBuckets !== false,
      });
      billingChannel = classified.billingChannel;
      externalSource = classified.sourceTag;
    }

    const ids = [
      st.modelKey,
      st.responseModel,
      mInfo.modelId,
      mInfo.label,
      st.modelDisplayName,
    ];
    let poolKey = null;
    if (billingChannel === 'official') {
      if (hasDedicatedCarbonPool && isCarbonModelIdentifier(...ids)) poolKey = 'Carbon';
      else if (hasDedicatedArgonPool && isArgonModelIdentifier(...ids)) poolKey = 'Argon';
      else if (mInfo.family === 'Gemini') poolKey = 'Gemini';
      else if (['Claude', 'GPT', 'Other'].includes(mInfo.family)) poolKey = 'Claude & GPT';
    }
    cachedPool = {
      key: st.modelKey,
      response: st.responseModel,
      displayName: st.modelDisplayName,
      stepChannelHint,
      billingChannel,
      externalSource,
      poolKey,
      bucket: poolKey && poolCycleBuckets.size > 0 ? poolCycleBuckets.get(poolKey) || null : null,
    };
    poolByModel.set(mInfo, cachedPool);
  }
  return cachedPool;
}

export function resolveEffectiveSelectedCycleWindow({
  selectedWindow,
  effectiveCyclePool = 'all',
  isCustomWeeklyMode = false,
  cycleAnchors = {},
  nowMs = Date.now(),
  poolCycleBuckets,
  quotaPoolsMap = null,
  earliestActiveCyclePoolStartMs = Infinity,
  earliestSelectedStepMs = Infinity,
}) {
  if (!selectedWindow || selectedWindow.key !== 'cycle') return selectedWindow;
  if (effectiveCyclePool !== 'all') {
    const poolBucket = poolCycleBuckets?.get?.(effectiveCyclePool) || null;
    const poolMeta = quotaPoolsMap instanceof Map ? quotaPoolsMap.get(effectiveCyclePool) : null;
    const poolLabel = poolMeta?.poolLabel || effectiveCyclePool;
    const baseStartMs =
      !isCustomWeeklyMode && poolBucket ? poolBucket.startWkMs : selectedWindow.startMs;
    const startMs =
      Number.isFinite(earliestSelectedStepMs) && earliestSelectedStepMs < Infinity
        ? Math.min(baseStartMs, earliestSelectedStepMs)
        : baseStartMs;
    const isFallbackWeek = !isCustomWeeklyMode && !poolBucket?.hasOfficialWk;
    return {
      ...selectedWindow,
      pool: effectiveCyclePool,
      poolLabel,
      isFallbackWeek,
      label: `${isCustomWeeklyMode || isFallbackWeek ? '本周' : '当前周期'} · ${poolLabel}`,
      startMs,
    };
  }
  let hasAnyOfficialWk = !isCustomWeeklyMode && (cycleAnchors?.weeklyResetMs || 0) > nowMs;
  if (!hasAnyOfficialWk && poolCycleBuckets instanceof Map) {
    for (const b of poolCycleBuckets.values()) {
      if (b?.hasOfficialWk) {
        hasAnyOfficialWk = true;
        break;
      }
    }
  }
  const isFallbackWeek = !isCustomWeeklyMode && !hasAnyOfficialWk;
  const startMs =
    Number.isFinite(earliestActiveCyclePoolStartMs) && earliestActiveCyclePoolStartMs < Infinity
      ? Math.min(earliestActiveCyclePoolStartMs, earliestSelectedStepMs)
      : selectedWindow.startMs;
  return {
    ...selectedWindow,
    pool: 'all',
    poolLabel: '',
    isFallbackWeek,
    label: isCustomWeeklyMode || isFallbackWeek ? '本周' : '当前周期',
    startMs,
  };
}

export function buildUsageTrendSeries(
  selectedWindow,
  effectiveSelectedWindow,
  selectedWindowSteps,
  nowMs,
  earliestSelectedStepMs,
  latestSelectedStepMs
) {
  const trend = planUsageTrend(
    effectiveSelectedWindow,
    nowMs,
    earliestSelectedStepMs,
    latestSelectedStepMs
  );
  const { start: trendStartMs, end: trendEndMs, hourly: useHourly, stepMs: plannedStepMs } = trend;
  const pad2 = (n) => String(n).padStart(2, '0');
  const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  const trendSeries = [];
  if (useHourly) {
    const firstSlotMs = trend.first;
    const lastSlotMs = trend.last;
    const slotMs = Math.max(60 * 1000, Number(plannedStepMs) || 3600 * 1000);
    const stepMinutes = Math.max(1, Math.round(slotMs / (60 * 1000)));
    const isSubHour = stepMinutes < 60;
    const slotCount = Math.max(1, Math.floor((lastSlotMs - firstSlotMs) / slotMs) + 1);

    const firstD = new Date(firstSlotMs);
    const lastD = new Date(firstSlotMs + (slotCount - 1) * slotMs);
    const isSameDay =
      firstD.getFullYear() === lastD.getFullYear() &&
      firstD.getMonth() === lastD.getMonth() &&
      firstD.getDate() === lastD.getDate();

    for (let idx = 0; idx < slotCount; idx++) {
      const sMs = firstSlotMs + idx * slotMs;
      const eMs = sMs + slotMs;
      const sd = new Date(sMs);
      const ed = new Date(eMs);
      if (Number.isNaN(sd.getTime())) continue;
      const hh = `${pad2(sd.getHours())}:${pad2(sd.getMinutes())}`;
      const endHh = `${pad2(ed.getHours())}:${pad2(ed.getMinutes())}`;
      const dateStr = `${sd.getMonth() + 1}/${pad2(sd.getDate())}`;
      const axisLabel = isSameDay ? hh : `${dateStr} ${hh}`;
      const fullLabel = `${sd.getMonth() + 1}月${sd.getDate()}日 ${hh} - ${endHh}`;
      trendSeries.push({
        index: idx,
        startMs: sMs,
        endMs: eMs,
        granularity: isSubHour ? 'minute' : 'hour',
        ...(isSubHour ? { stepMinutes } : {}),
        label: axisLabel,
        fullLabel,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        costUsd: 0,
        unpricedCalls: 0,
        calls: 0,
      });
    }
  } else {
    const firstDayMs = trend.first;
    const lastDayMs = trend.last;
    const dayStarts = [];
    const cursor = new Date(firstDayMs);
    cursor.setHours(0, 0, 0, 0);
    let safety = 0;
    while (cursor.getTime() <= lastDayMs && safety < 3660) {
      dayStarts.push(cursor.getTime());
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      safety++;
    }
    if (dayStarts.length === 0) {
      const fallbackDay = new Date(firstDayMs);
      fallbackDay.setHours(0, 0, 0, 0);
      dayStarts.push(fallbackDay.getTime());
    }

    const firstYear = new Date(dayStarts[0]).getFullYear();
    const lastYear = new Date(dayStarts[dayStarts.length - 1]).getFullYear();
    const showFullYear = firstYear !== lastYear || dayStarts.length > 90;

    for (let i = 0; i < dayStarts.length; i++) {
      const sMs = dayStarts[i];
      const endCursor = new Date(sMs);
      endCursor.setDate(endCursor.getDate() + 1);
      endCursor.setHours(0, 0, 0, 0);
      const eMs = endCursor.getTime();

      const sd = new Date(sMs);
      const axisLabel = `${sd.getMonth() + 1}/${pad2(sd.getDate())}`;
      const datePrefix = showFullYear ? `${sd.getFullYear()}年` : '';
      const fullLabel = `${datePrefix}${sd.getMonth() + 1}月${sd.getDate()}日 (${WEEKDAY_NAMES[sd.getDay()]})`;

      trendSeries.push({
        index: i,
        startMs: sMs,
        endMs: eMs,
        granularity: 'day',
        label: axisLabel,
        fullLabel,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        costUsd: 0,
        unpricedCalls: 0,
        calls: 0,
      });
    }
  }

  if (trendSeries.length > 0) {
    const firstBucketStart = trendSeries[0].startMs;
    const lastIdx = trendSeries.length - 1;
    let previousBucketIndex = 0;
    for (const item of selectedWindowSteps) {
      let targetIdx = lastIdx;
      const previousBucket = trendSeries[previousBucketIndex];
      if (item.tMs <= firstBucketStart) {
        targetIdx = 0;
      } else if (item.tMs >= previousBucket.startMs && item.tMs < previousBucket.endMs) {
        targetIdx = previousBucketIndex;
      } else {
        // 二分查找匹配的时间桶 [startMs, endMs)
        let lo = 0;
        let hi = lastIdx;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const b = trendSeries[mid];
          if (item.tMs < b.startMs) {
            hi = mid - 1;
          } else if (item.tMs >= b.endMs && mid < lastIdx) {
            lo = mid + 1;
          } else {
            targetIdx = mid;
            break;
          }
        }
      }
      previousBucketIndex = targetIdx;
      const bucket = trendSeries[targetIdx];
      bucket.tokens += item.tokens;
      bucket.inputTokens += item.inputTokens || 0;
      bucket.cacheReadTokens += item.cacheReadTokens || 0;
      bucket.outputTokens += item.outputTokens || 0;
      bucket.thinkingTokens += item.thinkingTokens || 0;
      bucket.responseTokens += item.responseTokens || 0;
      bucket.costUsd += item.costUsd;
      bucket.unpricedCalls = (bucket.unpricedCalls || 0) + item.unpricedCalls;
      bucket.calls += 1;

      if (item.mInfo && item.tokens > 0) {
        bucket.perModelStats ??= new Map();
        const mInfo = item.mInfo;
        const modelGroupKey = mInfo.baseLabel || mInfo.label;
        let bModel = bucket.perModelStats.get(modelGroupKey);
        if (!bModel) {
          bModel = {
            label: modelGroupKey,
            shortName: mInfo.shortName,
            shortNameCounts: new Map(),
            fallbackModelId:
              mInfo.modelId && mInfo.modelId !== 'unknown'
                ? formatUpstreamModelId(mInfo.modelId, mInfo)
                : '',
            upstreamModelCounts: new Map(),
            modelKeyCounts: new Map(),
            family: mInfo.family,
            calls: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            responseTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            unpricedCalls: 0,
          };
          bucket.perModelStats.set(modelGroupKey, bModel);
        }
        if (mInfo.shortName) {
          bModel.shortNameCounts.set(
            mInfo.shortName,
            (bModel.shortNameCounts.get(mInfo.shortName) || 0) + 1
          );
        }
        if (item.responseModel) {
          const formattedResp = formatUpstreamModelId(item.responseModel, mInfo);
          bModel.upstreamModelCounts.set(
            formattedResp,
            (bModel.upstreamModelCounts.get(formattedResp) || 0) + 1
          );
        }
        const itemModelKey = String(item.modelKey || mInfo?.rawModel || '').trim();
        if (itemModelKey && itemModelKey !== 'unknown') {
          bModel.modelKeyCounts.set(
            itemModelKey,
            (bModel.modelKeyCounts.get(itemModelKey) || 0) + 1
          );
        }
        bModel.calls += 1;
        bModel.inputTokens += item.inputTokens || 0;
        bModel.cacheReadTokens += item.cacheReadTokens || 0;
        bModel.outputTokens += item.outputTokens || 0;
        bModel.thinkingTokens += item.thinkingTokens || 0;
        bModel.responseTokens += item.responseTokens || 0;
        bModel.totalTokens += item.tokens;
        bModel.costUsd += item.costUsd;
        bModel.unpricedCalls += item.unpricedCalls || 0;
      }
    }
    for (const b of trendSeries) {
      b.costUsd = +b.costUsd.toFixed(4);
      if (b.perModelStats) {
        b.models = Array.from(b.perModelStats.values())
          .sort((a, c) => c.totalTokens - a.totalTokens || c.calls - a.calls)
          .map(({ shortNameCounts, upstreamModelCounts, modelKeyCounts, fallbackModelId, ...m }) => {
            const primaryShortName = resolvePrimaryShortName(shortNameCounts, m.shortName);
            const sortedUpstream = Array.from(upstreamModelCounts.entries())
              .sort((a, c) => c[1] - a[1])
              .map(([name]) => name);
            const sortedModelKeys = Array.from((modelKeyCounts || new Map()).entries())
              .sort((a, c) => c[1] - a[1])
              .map(([key]) => key);
            const primaryUpstream =
              sortedUpstream.length > 0
                ? sortedUpstream[0]
                : fallbackModelId || primaryShortName || m.label;
            return {
              ...m,
              shortName: primaryShortName,
              upstreamName: primaryUpstream,
              upstreamModels: sortedUpstream,
              ...(sortedModelKeys.length > 0
                ? { modelKey: sortedModelKeys[0], modelKeys: sortedModelKeys }
                : {}),
              costUsd: +m.costUsd.toFixed(6),
            };
          });
        delete b.perModelStats;
      }
    }
  }

  return { trend, trendStartMs, trendEndMs, trendSeries };
}

function resolveIntradayStepMinutes(spanMs, windowKey = '') {
  if (windowKey !== 'all') {
    if (spanMs < 15 * 60 * 1000) return 1;
    if (spanMs < 60 * 60 * 1000) return 5;
    if (spanMs < 2 * 3600 * 1000) return 15;
  }
  const totalHours = Math.max(2, Math.floor(spanMs / (3600 * 1000)) + 1);
  return totalHours > 72 ? Math.ceil(totalHours / 48) * 60 : 60;
}

function floorToLocalTrendSlotMs(ms, stepMinutes) {
  const d = new Date(ms);
  if (stepMinutes < 60) {
    const alignedMin = Math.floor(d.getMinutes() / stepMinutes) * stepMinutes;
    d.setMinutes(alignedMin, 0, 0);
  } else {
    d.setMinutes(0, 0, 0);
  }
  return d.getTime();
}

export function planUsageTrend(window, nowMs, earliest, latest) {
  const safeMs = (value, fallback) =>
    Number.isFinite(value) && value > 0 && value <= MAX_TREND_TIMESTAMP_MS ? value : fallback;
  const end = Math.max(safeMs(window.endMs, Math.max(nowMs, latest || nowMs)), latest);
  const defaultStart = end - 24 * 3600 * 1000;
  const start =
    window.key === 'all'
      ? Math.min(safeMs(earliest, defaultStart), end - 3600 * 1000)
      : Math.min(safeMs(window.startMs, defaultStart), end);
  const spanMs = Math.max(0, end - start);
  const hourly =
    window.key === 'today' ||
    window.key === '24h' ||
    window.key === '5h' ||
    spanMs <= 72 * 3600 * 1000;
  if (hourly) {
    const stepMinutes = resolveIntradayStepMinutes(spanMs, window.key);
    const stepMs = stepMinutes * 60 * 1000;
    const first = floorToLocalTrendSlotMs(start, stepMinutes);
    const last = floorToLocalTrendSlotMs(end, stepMinutes);
    return { start, end, hourly, stepMs, first, last };
  }
  const first = new Date(start);
  const last = new Date(end);
  first.setHours(0, 0, 0, 0);
  last.setHours(0, 0, 0, 0);
  return {
    start,
    end,
    hourly,
    stepMs: 24 * 3600 * 1000,
    first: first.getTime(),
    last: last.getTime(),
  };
}

export function computeFamilySessionBuckets({
  entries,
  familySet,
  presetKeys = [],
  presetWindows = {},
  selectedWindow,
  effectiveCyclePool = 'all',
  isCustomWeeklyMode = false,
  poolCycleBuckets = new Map(),
  normalizedQuotaAccount = '',
  nowMs = Date.now(),
  resolveStepModel,
  weekStartMs = 0,
  modelInputs = null,
}) {
  const sessionBuckets = {};
  for (const k of presetKeys) {
    sessionBuckets[k] = createUsageBucket();
  }
  const isScopedCyclePool = selectedWindow?.key === 'cycle' && effectiveCyclePool !== 'all';
  const selectedSessionBucket =
    selectedWindow?.key && !isScopedCyclePool && sessionBuckets[selectedWindow.key]
      ? sessionBuckets[selectedWindow.key]
      : createUsageBucket();
  if (!(familySet instanceof Set) || familySet.size === 0) {
    const sessionPresets = {};
    for (const k of presetKeys) {
      sessionPresets[k] = finalizeUsageBucket(sessionBuckets[k]);
    }
    return {
      finalizedSelectedSession: finalizeUsageBucket(selectedSessionBucket),
      sessionPresets,
    };
  }

  const hasDedicatedCarbonPool = poolCycleBuckets.has('Carbon');
  const hasDedicatedArgonPool = poolCycleBuckets.has('Argon');
  const poolByModel = new Map();
  const effectiveWeekStartMs = weekStartMs || presetWindows.week?.startMs || 0;
  const cycleStartFallbackMs =
    presetWindows.cycle?.startMs ??
    (selectedWindow?.key === 'cycle' ? selectedWindow.startMs : 0);

  const billingCtxBase = modelInputs
    ? {
        dynamicModelMap: modelInputs.dynamicModelMap || null,
        runtimeBillingMode: modelInputs.runtimeBillingMode || '',
        cliBillingMode: modelInputs.cliBillingMode || '',
        hasOfficialSubscriptionBuckets: modelInputs.hasOfficialSubscriptionBuckets !== false,
      }
    : null;

  for (const entry of entries || []) {
    const cidLower = String(entry?.cascadeId || '').toLowerCase();
    if (!cidLower || !familySet.has(cidLower)) continue;
    const entryOwner = normalizeUsageOwnerAccount(entry.accountName);
    const entryBillingCtx = billingCtxBase
      ? { ...billingCtxBase, entryAppSource: entry?.appSource || '' }
      : { entryAppSource: entry?.appSource || '' };
    const entrySteps = entry.steps || [];
    for (let sIdx = 0; sIdx < entrySteps.length; sIdx++) {
      const st = entrySteps[sIdx];
      if (!st || typeof st !== 'object' || st.isFailedAttemptStep) continue;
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
      const { stepCost } = stepUsage;
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
      const qMs = resolveStepQuotaBillingMs(st, nextSt, nowMs);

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

      let inCurrentCycle = false;
      if (qMs > 0 && qMs <= nowMs) {
        if (isCustomWeeklyMode) {
          inCurrentCycle = tMs >= effectiveWeekStartMs;
        } else if (poolCycleBuckets.size > 0) {
          const effCycleStartMs = poolBucketEntry
            ? poolBucketEntry.startWkMs
            : cycleStartFallbackMs;
          inCurrentCycle = includeInQuotaPools && qMs >= effCycleStartMs;
        } else {
          inCurrentCycle = includeInQuotaPools && qMs >= cycleStartFallbackMs;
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
          accumulateStepIntoBucket(sessionBuckets[k], stepUsage, entry.cascadeId);
        }
      }

      if (
        selectedWindow &&
        (!sessionBuckets[selectedWindow.key] ||
          selectedWindow.key === 'custom' ||
          isScopedCyclePool)
      ) {
        const selCmpMs =
          selectedWindow.key === '5h' || selectedWindow.key === 'week' ? qMs : tMs;
        const inSelectedWindow =
          selectedWindow.key === 'all'
            ? true
            : selectedWindow.key === 'cycle'
              ? inCurrentCycle && (effectiveCyclePool === 'all' || stepPool.poolKey === effectiveCyclePool)
              : selCmpMs > 0 && selCmpMs >= selectedWindow.startMs && selCmpMs <= selectedWindow.endMs;
        if (inSelectedWindow) {
          accumulateStepIntoBucket(selectedSessionBucket, stepUsage, entry.cascadeId);
        }
      }
    }
  }

  const sessionPresets = {};
  for (const k of presetKeys) {
    sessionPresets[k] = finalizeUsageBucket(sessionBuckets[k]);
  }
  return {
    finalizedSelectedSession: finalizeUsageBucket(selectedSessionBucket),
    sessionPresets,
  };
}
