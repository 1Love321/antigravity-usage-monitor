/** @fileoverview 用量来源收集、排名与按端点复用的弱引用快照。 */

import {
  accumulateStepIntoModelMap,
  finalizeModelBreakdownMap,
  normalizeUsageOwnerAccount,
  resolvePrimaryShortName,
  resolveStepPoolAssignment,
  resolveStepQuotaBillingMs,
} from './calculation.mjs';
import {
  MEASUREMENT_VERSION,
  accumulateSpeed,
  createSpeedAccumulator,
  finishSpeed,
  roundMetric,
} from '../metrics/measurement.mjs';
import { formatUpstreamModelId } from '../pricing/model-pricing.mjs';
import { computeModelHourlyCongestionScore } from '../../shared/telemetry-display-rules.mjs';
import { normalizeWorkspaceBucket } from '../../shared/workspace-uri.mjs';
import { getEndpointCacheStore, isTrueRemoteEndpoint } from '../upstream/endpoints.mjs';
import { loadExternalDeepStatsCache } from '../sources/external-stats.mjs';

export { normalizeWorkspaceBucket };

export const MAX_USAGE_SNAPSHOT_ENDPOINTS = 8;
export const lastUsageSnapshotsByEndpoint = new Map();
export let usageSnapshotRevisionSeq = 0;
const stepsTimeBoundsCache = new WeakMap();
export const USAGE_SOURCE_LABELS = {
  standalone: 'Antigravity App',
  ide: 'Antigravity IDE',
  cli: 'Antigravity CLI',
  ssh: 'Antigravity SSH',
};

export function clearUsageAggregatorMemo(endpointId = null) {
  if (endpointId) {
    lastUsageSnapshotsByEndpoint.delete(String(endpointId));
  } else {
    lastUsageSnapshotsByEndpoint.clear();
  }
  usageSnapshotRevisionSeq += 1;
}

export function getStepsTimeBounds(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { minMs: Infinity, maxMs: 0 };
  }
  const cached = stepsTimeBoundsCache.get(steps);
  if (cached) return cached;
  let minMs = Infinity;
  let maxMs = 0;
  for (let i = 0; i < steps.length; i++) {
    const tMs = Number(steps[i]?.createdAtMs);
    if (tMs > 0) {
      if (tMs < minMs) minMs = tMs;
      if (tMs > maxMs) maxMs = tMs;
    }
  }
  const bounds = { minMs, maxMs };
  stepsTimeBoundsCache.set(steps, bounds);
  return bounds;
}

export function collectUsageEntriesToAggregate(familySet, endpoint = null) {
  const isRemote = isTrueRemoteEndpoint(endpoint);
  const cacheStore = getEndpointCacheStore(endpoint);

  // 构建大小写归一化的内存缓存与跨端深层缓存索引，彻底杜绝 `${appSource}:${cascadeId}` 键不匹配导致的双倍重复计费
  const allLiveByLower = new Map();
  for (const [rawId, entry] of cacheStore.listCachedTrajectoryEntries({ shared: true })) {
    const cidLower = String(rawId || '').toLowerCase();
    if (!cidLower || !entry || typeof entry !== 'object') continue;
    const prev = allLiveByLower.get(cidLower);
    if (!prev || (entry.steps?.length || 0) > (prev.steps?.length || 0)) {
      allLiveByLower.set(cidLower, entry);
    }
  }

  const externalConvos = isRemote
    ? new Map()
    : loadExternalDeepStatsCache({ coveredByLive: allLiveByLower });

  const externalByCid = new Map();
  for (const ext of externalConvos.values()) {
    const extCidLower = String(ext?.cascadeId || '').toLowerCase();
    if (!extCidLower) continue;
    const prevExt = externalByCid.get(extCidLower);
    if (!prevExt || (ext.steps?.length || 0) > (prevExt.steps?.length || 0)) {
      externalByCid.set(extCidLower, ext);
    }
  }

  const allEntriesToAggregate = [];

  for (const [cidLower, entry] of allLiveByLower.entries()) {
    const extMatch = externalByCid.get(cidLower);
    if (extMatch && (extMatch.steps?.length || 0) > (entry?.steps?.length || 0)) {
      continue;
    }
    const groupCascadeId = String(
      entry?.rootConversationId || entry?.parentConversationId || cidLower
    ).toLowerCase();
    const rootLive = allLiveByLower.get(groupCascadeId);
    const entryTitle = String(
      rootLive?.title || entry?.title || extMatch?.title || ''
    ).trim();
    const entryWorkspaceUri = String(
      rootLive?.workspaceUri || entry?.workspaceUri || extMatch?.workspaceUri || ''
    ).trim();
    allEntriesToAggregate.push({
      cascadeId: groupCascadeId,
      rawCascadeId: cidLower,
      title: entryTitle,
      appSource: isRemote ? 'ssh' : entry?.appSource || 'standalone',
      accountName: entry?.accountName || extMatch?.accountName || '',
      workspaceUri: entryWorkspaceUri,
      steps: entry?.steps || [],
      accountingRev: Number(entry?._accountingRev || 0),
      isCurrentConv: familySet.has(cidLower),
    });
  }

  for (const [extCidLower, ext] of externalByCid.entries()) {
    const liveEntry = allLiveByLower.get(extCidLower);
    if (liveEntry && (liveEntry.steps?.length || 0) >= (ext.steps?.length || 0)) {
      continue;
    }
    allEntriesToAggregate.push({
      cascadeId: extCidLower,
      rawCascadeId: extCidLower,
      title: String(ext.title || liveEntry?.title || '').trim(),
      appSource: ext.appSource || 'ide',
      accountName: ext.accountName || liveEntry?.accountName || '',
      workspaceUri: String(ext.workspaceUri || liveEntry?.workspaceUri || '').trim(),
      steps: ext.steps || [],
      isCurrentConv: familySet.has(extCidLower),
    });
  }

  return allEntriesToAggregate;
}

const MAX_TOP_CONVERSATIONS_LIMIT = 10;
const MAX_TOP_WORKSPACES_LIMIT = 12;
const UNBOUND_WORKSPACE_KEY = '__unbound__';

export function accumulateStepIntoWorkspaceMap(
  perWorkspaceMap,
  entry,
  norm,
  stepUsage,
  tMs,
  st = null,
  mInfo = null,
  stepCost = null
) {
  const key = norm ? norm.workspaceKey : UNBOUND_WORKSPACE_KEY;
  let acc = perWorkspaceMap.get(key);
  if (!acc) {
    acc = {
      workspaceKey: key,
      label: norm ? norm.label : '',
      workspacePath: norm ? norm.workspacePath : '',
      isUnbound: !norm,
      sessionIds: new Set(),
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      lastTimestampMs: 0,
      latestCascadeId: '',
      perModelStats: new Map(),
    };
    perWorkspaceMap.set(key, acc);
  }
  const cid = String(entry?.cascadeId || '').trim();
  if (cid) acc.sessionIds.add(cid);
  acc.calls += 1;
  acc.inputTokens += stepUsage.inTok;
  acc.cacheReadTokens += stepUsage.cacheTok;
  acc.responseTokens += stepUsage.respTok;
  acc.thinkingTokens += stepUsage.thinkTok;
  acc.totalTokens += stepUsage.stepTotalTokens;
  acc.costUsd += stepUsage.resolvedCost;
  acc.unpricedCalls += stepUsage.unpriced;
  if (tMs >= acc.lastTimestampMs) {
    acc.lastTimestampMs = tMs;
    if (cid) acc.latestCascadeId = cid;
  }
  if (st && mInfo) {
    accumulateStepIntoModelMap(acc.perModelStats, st, mInfo, stepCost);
  }
}

export function finalizeTopWorkspacesMap(perWorkspaceMap, maxItems = MAX_TOP_WORKSPACES_LIMIT) {
  let hasRealWorkspace = false;
  for (const w of perWorkspaceMap.values()) {
    if (!w.isUnbound && (w.totalTokens > 0 || w.calls > 0)) {
      hasRealWorkspace = true;
      break;
    }
  }
  if (!hasRealWorkspace) return [];
  return Array.from(perWorkspaceMap.values())
    .filter((w) => w.totalTokens > 0 || w.calls > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems)
    .map((w) => {
      const promptTokens = w.inputTokens + w.cacheReadTokens;
      return {
        workspaceKey: w.workspaceKey,
        label: w.label,
        workspacePath: w.workspacePath,
        isUnbound: w.isUnbound,
        sessionCount: w.sessionIds.size,
        calls: w.calls,
        inputTokens: w.inputTokens,
        cacheReadTokens: w.cacheReadTokens,
        responseTokens: w.responseTokens,
        thinkingTokens: w.thinkingTokens,
        totalTokens: w.totalTokens,
        costUsd: +w.costUsd.toFixed(6),
        unpricedCalls: w.unpricedCalls,
        cacheHitPct: promptTokens > 0 ? +((w.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
        lastTimestampMs: w.lastTimestampMs,
        latestCascadeId: w.latestCascadeId,
        models: finalizeModelBreakdownMap(w.perModelStats),
      };
    });
}

export function accumulateStepIntoConversationMap(
  perConvMap,
  entry,
  srcKey,
  srcName,
  stepUsage,
  tMs,
  st = null,
  mInfo = null,
  stepCost = null
) {
  const cid = String(entry?.cascadeId || '').trim();
  if (!cid) return;
  let acc = perConvMap.get(cid);
  if (!acc) {
    acc = {
      cascadeId: cid,
      title: String(entry?.title || '').trim(),
      appSource: srcKey,
      sourceName: srcName,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      lastTimestampMs: 0,
      perModelStats: new Map(),
    };
    perConvMap.set(cid, acc);
  }
  if (!acc.title && entry?.title) {
    acc.title = String(entry.title).trim();
  }
  acc.calls += 1;
  acc.inputTokens += stepUsage.inTok;
  acc.cacheReadTokens += stepUsage.cacheTok;
  acc.responseTokens += stepUsage.respTok;
  acc.thinkingTokens += stepUsage.thinkTok;
  acc.totalTokens += stepUsage.stepTotalTokens;
  acc.costUsd += stepUsage.resolvedCost;
  acc.unpricedCalls += stepUsage.unpriced;
  if (tMs > acc.lastTimestampMs) {
    acc.lastTimestampMs = tMs;
  }
  if (st && mInfo) {
    accumulateStepIntoModelMap(acc.perModelStats, st, mInfo, stepCost);
  }
}

export function finalizeTopConversationsMap(perConvMap, maxItems = MAX_TOP_CONVERSATIONS_LIMIT) {
  return Array.from(perConvMap.values())
    .filter((c) => c.totalTokens > 0 || c.calls > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems)
    .map((c) => {
      const promptTokens = c.inputTokens + c.cacheReadTokens;
      return {
        cascadeId: c.cascadeId,
        title: c.title,
        appSource: c.appSource,
        sourceName: c.sourceName,
        calls: c.calls,
        inputTokens: c.inputTokens,
        cacheReadTokens: c.cacheReadTokens,
        responseTokens: c.responseTokens,
        thinkingTokens: c.thinkingTokens,
        totalTokens: c.totalTokens,
        costUsd: +c.costUsd.toFixed(6),
        unpricedCalls: c.unpricedCalls,
        cacheHitPct: promptTokens > 0 ? +((c.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
        lastTimestampMs: c.lastTimestampMs,
        models: finalizeModelBreakdownMap(c.perModelStats),
      };
    });
}

export function snapshotUsageEntries(entries) {
  return entries.map(({ steps, accountingRev, cascadeId, rawCascadeId, appSource, accountName, workspaceUri }) => {
    const isStepArray = Array.isArray(steps);
    return {
      accountingRev,
      cascadeId,
      rawCascadeId: rawCascadeId || cascadeId,
      appSource,
      accountName,
      workspaceUri,
      stepsRef: isStepArray ? new WeakRef(steps) : null,
      stepsLength: isStepArray ? steps.length : null,
      steps: isStepArray ? null : steps,
    };
  });
}

export function sameUsageEntries(previous, current) {
  return previous.length === current.length && current.every((entry, index) => {
    const before = previous[index];
    const sameSteps =
      entry.steps === (before.stepsRef ? before.stepsRef.deref() : before.steps) ||
      (entry.accountingRev > 0 &&
        entry.accountingRev === before.accountingRev &&
        Array.isArray(entry.steps) &&
        entry.steps.length === before.stepsLength);
    return sameSteps && entry.cascadeId === before.cascadeId &&
      (entry.rawCascadeId || entry.cascadeId) === before.rawCascadeId &&
      entry.appSource === before.appSource && entry.accountName === before.accountName &&
      entry.workspaceUri === before.workspaceUri;
  });
}

export function buildFamilySig(familySet) {
  if (!(familySet instanceof Set) || familySet.size === 0) return '';
  return Array.from(familySet).sort().join(',');
}

export function sortedUsageTimestamps(entries) {
  const dates = new Float64Array(entries.reduce((sum, entry) => sum + entry.steps.length, 0));
  let count = 0;
  for (const { steps } of entries) {
    for (const step of steps) {
      if (step?.isFailedAttemptStep) continue;
      const date = Number(step?.createdAtMs);
      if (date > 0) dates[count++] = date;
    }
  }
  return dates.subarray(0, count).sort();
}

function usageTimestampBoundary(dates, value, inclusive) {
  let start = 0;
  let end = dates.length;
  while (start < end) {
    const i = (start + end) >>> 1;
    if (dates[i] < value || (inclusive && dates[i] === value)) start = i + 1;
    else end = i;
  }
  return start;
}

export function sortedQuotaBillingTimestamps(entries, nowMs) {
  const dates = new Float64Array(entries.reduce((sum, entry) => sum + entry.steps.length, 0));
  let count = 0;
  for (const { steps } of entries) {
    for (let i = 0; i < steps.length; i++) {
      if (steps[i]?.isFailedAttemptStep) continue;
      const qMs = resolveStepQuotaBillingMs(steps[i], steps[i + 1] || null, nowMs);
      if (qMs > 0) dates[count++] = qMs;
    }
  }
  return dates.subarray(0, count).sort();
}

function isQuotaAnchoredWindowKey(key) {
  return key === '5h' || key === 'week' || key === 'cycle' || String(key || '').includes(':');
}

export function sameUsageWindows(previous, current, dates, quotaDates = dates) {
  return previous.length === current.length && current.every((window, index) => {
    const before = previous[index];
    const refDates = isQuotaAnchoredWindowKey(window.key) ? quotaDates : dates;
    return before.key === window.key && before.label === window.label &&
      (before.startMs === window.startMs ||
        usageTimestampBoundary(refDates, before.startMs, false) ===
          usageTimestampBoundary(refDates, window.startMs, false)) &&
      (before.endMs === window.endMs ||
        usageTimestampBoundary(refDates, before.endMs, true) ===
          usageTimestampBoundary(refDates, window.endMs, true));
  });
}


export function nextUsageSnapshotRevision() {
  return ++usageSnapshotRevisionSeq;
}

export const CONGESTION_MODEL_TTFT_SAMPLES = 256;
export const CONGESTION_HOUR_TTFT_SAMPLES = 64;
const CONGESTION_MAX_MODEL_KEYS = 16;
const CONGESTION_SEVERE_ANOMALY_KINDS = new Set([
  'rate_limit',
  'timeout',
  'capacity',
  'disconnect',
  'upstream',
  'auth_or_model',
  'error',
]);

function roundCongestionSec(value) {
  return Number.isFinite(value) ? +value.toFixed(2) : null;
}

export function createTtftReservoir(maxSamples = CONGESTION_MODEL_TTFT_SAMPLES) {
  const cap = Math.max(1, Math.floor(Number(maxSamples) || CONGESTION_MODEL_TTFT_SAMPLES));
  return {
    cap,
    samples: [],
    count: 0,
    sum: 0,
    rngState: 0x9e3779b9,
  };
}

export function pushTtftSample(reservoir, value) {
  if (!reservoir || !Number.isFinite(value) || value < 0) return;
  const idx = reservoir.count;
  reservoir.count += 1;
  reservoir.sum += value;
  if (reservoir.samples.length < reservoir.cap) {
    reservoir.samples.push(value);
    return;
  }
  // 确定性 Algorithm R 水塘采样：严格将样本缓冲锁定在 O(cap)，且跨次聚合结果可复现
  reservoir.rngState = (Math.imul(reservoir.rngState, 1664525) + 1013904223) >>> 0;
  const slot = reservoir.rngState % (idx + 1);
  if (slot < reservoir.cap) {
    reservoir.samples[slot] = value;
  }
}

export function computeSortedQuantile(sortedValues, q) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return null;
  const n = sortedValues.length;
  const clampedQ = Math.max(0, Math.min(1, Number(q) || 0));
  const pos = (n - 1) * clampedQ;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const val =
    lo === hi
      ? sortedValues[lo]
      : sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (pos - lo);
  return roundCongestionSec(val);
}

export function computeReservoirQuantiles(reservoir) {
  if (!reservoir || reservoir.count <= 0 || reservoir.samples.length === 0) {
    return { p50: null, p90: null, avg: null, count: 0 };
  }
  const sorted = reservoir.samples.slice().sort((a, b) => a - b);
  return {
    p50: computeSortedQuantile(sorted, 0.5),
    p90: computeSortedQuantile(sorted, 0.9),
    avg: roundCongestionSec(reservoir.sum / reservoir.count),
    count: reservoir.count,
  };
}

function isValidCongestionTtftStep(st) {
  return Boolean(
    st &&
      !st.isCompactionStep &&
      !st.isImageGenStep &&
      !st.isFailedAttemptStep &&
      st.measurementVersion === MEASUREMENT_VERSION &&
      st.isComplete &&
      Number.isFinite(st.totalDurationSec) &&
      Number.isFinite(st.nativeTtftSec) &&
      st.nativeTtftSec >= 0 &&
      st.nativeTtftSec <= st.totalDurationSec + 0.01
  );
}

function extractCongestionAnomalyStats(st) {
  const anomaly = st?.anomaly;
  if (!anomaly || !(Number(anomaly.count) > 0)) {
    const failedByReason = st?.speedReason === 'error' || st?.speedReason === 'interrupted';
    if (failedByReason) {
      return { severeAnomalyCount: 1, rateLimitCount: 0 };
    }
    return { severeAnomalyCount: 0, rateLimitCount: 0 };
  }

  const totalCount = Math.max(0, Math.floor(Number(anomaly.count)));
  let rateLimitCount = 0;
  let severeAnomalyCount = 0;

  if (anomaly.kinds && typeof anomaly.kinds === 'object') {
    rateLimitCount = Math.max(0, Math.floor(Number(anomaly.kinds.rate_limit || 0)));
    for (const [k, v] of Object.entries(anomaly.kinds)) {
      const n = Math.max(0, Math.floor(Number(v || 0)));
      if (n > 0 && CONGESTION_SEVERE_ANOMALY_KINDS.has(k)) {
        severeAnomalyCount += n;
      }
    }
    if (
      severeAnomalyCount === 0 &&
      (st?.isFailedAttemptStep || anomaly.severity === 'danger') &&
      anomaly.primaryKind !== 'canceled'
    ) {
      severeAnomalyCount = totalCount;
    }
  } else {
    if (anomaly.primaryKind === 'rate_limit') {
      rateLimitCount = totalCount;
    }
    if (
      CONGESTION_SEVERE_ANOMALY_KINDS.has(anomaly.primaryKind) ||
      ((st?.isFailedAttemptStep || anomaly.severity === 'danger') &&
        anomaly.primaryKind !== 'canceled')
    ) {
      severeAnomalyCount = totalCount;
    }
  }

  return { severeAnomalyCount, rateLimitCount };
}

export { computeModelHourlyCongestionScore };

export function createModelCongestionAccumulator() {
  return {
    perModel: new Map(),
  };
}

export function accumulateStepIntoCongestion(acc, st, mInfo, tMs = 0) {
  if (!acc || !st || typeof st !== 'object') return;
  if (st.isCompactionStep || st.isImageGenStep) return;

  const stepMs =
    Number(tMs) > 0 ? Number(tMs) : Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
  if (!(stepMs > 0)) return;

  const anomalyStats = extractCongestionAnomalyStats(st);
  const isFailed = Boolean(st.isFailedAttemptStep);
  if (isFailed && anomalyStats.severeAnomalyCount <= 0 && anomalyStats.rateLimitCount <= 0) return;

  const rawKey = typeof st.modelKey === 'string' ? st.modelKey.trim() : '';
  const hasKnownModel = Boolean(
    (rawKey && rawKey !== 'unknown') || (mInfo?.modelId && mInfo.modelId !== 'unknown')
  );
  if (isFailed && !hasKnownModel) return;

  const baseLabel = String(mInfo?.baseLabel || mInfo?.label || rawKey || 'Unknown').trim();
  let mAgg = acc.perModel.get(baseLabel);
  if (!mAgg) {
    mAgg = {
      label: baseLabel,
      baseLabel,
      shortName: mInfo?.shortName || baseLabel,
      shortNameCounts: new Map(),
      fallbackModelId:
        mInfo?.modelId && mInfo.modelId !== 'unknown'
          ? formatUpstreamModelId(mInfo.modelId, mInfo)
          : '',
      upstreamModelCounts: new Map(),
      family: mInfo?.family || 'Other',
      modelKeyCounts: new Map(),
      calls: 0,
      ttftReservoir: createTtftReservoir(CONGESTION_MODEL_TTFT_SAMPLES),
      severeAnomalyCount: 0,
      rateLimitCount: 0,
      hourlyBuckets: new Map(),
    };
    acc.perModel.set(baseLabel, mAgg);
  }

  if (mInfo?.shortName) {
    mAgg.shortNameCounts.set(mInfo.shortName, (mAgg.shortNameCounts.get(mInfo.shortName) || 0) + 1);
  }
  if (st.responseModel) {
    const formattedResp = formatUpstreamModelId(st.responseModel, mInfo);
    if (formattedResp) {
      mAgg.upstreamModelCounts.set(
        formattedResp,
        (mAgg.upstreamModelCounts.get(formattedResp) || 0) + 1
      );
    }
  }
  const effectiveKey = rawKey && rawKey !== 'unknown' ? rawKey : mInfo?.modelId || '';
  if (
    effectiveKey &&
    effectiveKey !== 'unknown' &&
    (mAgg.modelKeyCounts.has(effectiveKey) || mAgg.modelKeyCounts.size < CONGESTION_MAX_MODEL_KEYS)
  ) {
    mAgg.modelKeyCounts.set(effectiveKey, (mAgg.modelKeyCounts.get(effectiveKey) || 0) + 1);
  }

  const validTtft = isValidCongestionTtftStep(st);
  const hourIdx = new Date(stepMs).getHours();
  let hBucket = mAgg.hourlyBuckets.get(hourIdx);
  if (!hBucket) {
    hBucket = {
      hour: hourIdx,
      calls: 0,
      ttftReservoir: createTtftReservoir(CONGESTION_HOUR_TTFT_SAMPLES),
      speedAccumulator: createSpeedAccumulator(),
      rateLimitCount: 0,
      severeAnomalyCount: 0,
    };
    mAgg.hourlyBuckets.set(hourIdx, hBucket);
  }

  mAgg.calls += 1;
  hBucket.calls += 1;

  if (anomalyStats.severeAnomalyCount > 0) {
    mAgg.severeAnomalyCount += anomalyStats.severeAnomalyCount;
    hBucket.severeAnomalyCount += anomalyStats.severeAnomalyCount;
  }
  if (anomalyStats.rateLimitCount > 0) {
    mAgg.rateLimitCount += anomalyStats.rateLimitCount;
    hBucket.rateLimitCount += anomalyStats.rateLimitCount;
  }
  if (isFailed) return;

  if (validTtft) {
    pushTtftSample(mAgg.ttftReservoir, st.nativeTtftSec);
    pushTtftSample(hBucket.ttftReservoir, st.nativeTtftSec);
  }
  accumulateSpeed(hBucket.speedAccumulator, st);
}

export function finalizeModelCongestion(acc) {
  if (!acc || !acc.perModel) {
    return { modelCongestion: [] };
  }

  const modelCongestion = Array.from(acc.perModel.values())
    .filter((m) => m.calls > 0 && m.hourlyBuckets.size > 0)
    .sort((a, b) => b.calls - a.calls || String(a.label).localeCompare(String(b.label)))
    .map((m) => {
      const primaryShortName = resolvePrimaryShortName(m.shortNameCounts, m.shortName);
      const sortedUpstream = Array.from(m.upstreamModelCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([name]) => name);
      const primaryUpstream =
        sortedUpstream.length > 0
          ? sortedUpstream[0]
          : m.fallbackModelId || primaryShortName || m.label;
      const sortedKeys = Array.from(m.modelKeyCounts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([k]) => k);

      const modelQ = computeReservoirQuantiles(m.ttftReservoir);
      const baselineTtftSec = modelQ.p50 ?? modelQ.avg;
      const baselineP90TtftSec = modelQ.p90;
      const baselineSamples = modelQ.count;

      const hourly = Array.from(m.hourlyBuckets.values())
        .filter((b) => b.calls > 0)
        .sort((a, b) => a.hour - b.hour)
        .map((b) => {
          const hq = computeReservoirQuantiles(b.ttftReservoir);
          const finishedSpeed = finishSpeed(b.speedAccumulator);
          const avgTps = roundMetric(finishedSpeed.avgTokPerSec);
          const anomalyRatePct =
            b.calls > 0 ? +((b.severeAnomalyCount / b.calls) * 100).toFixed(1) : 0;
          const congestionScore = computeModelHourlyCongestionScore({
            calls: b.calls,
            ttftSamples: hq.count,
            p50TtftSec: hq.p50,
            avgTtftSec: hq.avg,
            p90TtftSec: hq.p90,
            baselineTtftSec,
            baselineSamples,
            rateLimitCount: b.rateLimitCount,
            severeAnomalyCount: b.severeAnomalyCount,
          });
          return {
            hour: b.hour,
            calls: b.calls,
            ttftSamples: hq.count,
            p50TtftSec: hq.p50,
            p90TtftSec: hq.p90,
            avgTtftSec: hq.avg,
            avgTps,
            speedTokens: finishedSpeed.tokens,
            speedSeconds: +finishedSpeed.seconds.toFixed(6),
            rateLimitCount: b.rateLimitCount,
            severeAnomalyCount: b.severeAnomalyCount,
            anomalyRatePct,
            congestionScore,
          };
        });

      return {
        label: m.label,
        baseLabel: m.baseLabel,
        shortName: primaryShortName,
        upstreamName: primaryUpstream,
        upstreamModels: sortedUpstream,
        family: m.family,
        modelKey: sortedKeys[0] || '',
        modelKeys: sortedKeys,
        calls: m.calls,
        baselineTtftSec,
        baselineP90TtftSec,
        baselineSamples,
        rateLimitCount: m.rateLimitCount,
        severeAnomalyCount: m.severeAnomalyCount,
        hourly,
      };
    });

  return { modelCongestion };
}

export function accumulateFailedAttemptIntoCongestionIfInWindow({
  congestionAcc,
  st,
  entryOwner,
  selectedWindow,
  weekStartMs,
  cycleStartFallbackMs,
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
}) {
  if (!st?.anomaly || !(Number(st.anomaly.count) > 0)) return;
  const fMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
  if (!(fMs > 0)) return;
  let inSelFailed = false;
  let fInfo = null;
  if (selectedWindow.key === 'all') {
    inSelFailed = true;
  } else if (selectedWindow.key === 'cycle') {
    if (fMs <= nowMs) {
      const fOwner = normalizeUsageOwnerAccount(st.accountName) || entryOwner;
      const incQuota =
        normalizedQuotaAccount === null
          ? false
          : normalizedQuotaAccount === '' || fOwner === ''
            ? true
            : fOwner === normalizedQuotaAccount;
      fInfo = resolveStepModel(st);
      const fPool = resolveStepPoolAssignment(
        st,
        fInfo,
        poolCycleBuckets,
        poolByModel,
        hasDedicatedCarbonPool,
        hasDedicatedArgonPool,
        entryBillingCtx
      );
      const effStart = fPool.bucket ? fPool.bucket.startWkMs : cycleStartFallbackMs;
      const inCyc = isCustomWeeklyMode ? fMs >= weekStartMs : incQuota && fMs >= effStart;
      inSelFailed = inCyc && (effectiveCyclePool === 'all' || fPool.poolKey === effectiveCyclePool);
    }
  } else {
    inSelFailed = fMs >= selectedWindow.startMs && fMs <= selectedWindow.endMs;
  }
  if (inSelFailed) {
    fInfo ??= resolveStepModel(st);
    accumulateStepIntoCongestion(congestionAcc, st, fInfo, fMs);
  }
}
