/**
 * @fileoverview Prompt Cache 单步断崖归因与会话汇总纯计算模块 (`[PURE]`)。
 *
 * 按同会话/同代理的时间顺序分析相邻步骤 (`prevStep -> currStep`)：
 * 1. 跳过会话冷启动首步、微型上下文 (`promptTokens < 4096`)、未达阈值的未命中新输入 (`< 2000`)
 *    以及仅因追加大段新工具输出导致的自然占比稀释（缓存前缀本身仍有效命中）；
 * 2. 按确定性物理优先级归因：`compaction` > `model_switch` > `ttl_expired` > `prefix_changed` > `upstream_miss`；
 * 3. 基于已确认模型单价 (`input - cache`) 估算保守失血成本，严格不超过当前步实际输入费用。
 */

import {
  DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC,
  derivePromptCacheModelGroupId,
  resolvePromptCacheTtlSec,
} from '../../shared/settings-normalization.mjs';
import { parseIsoMs } from './measurement.mjs';

export const CACHE_MISS_REASON_KEYS = Object.freeze([
  'ttl_expired',
  'compaction',
  'model_switch',
  'prefix_changed',
  'upstream_miss',
]);

export const CACHE_MISS_MIN_PROMPT_TOKENS = 4096;
export const CACHE_MISS_MIN_UNCACHED_INPUT_TOKENS = 2000;
export const CACHE_MISS_LOW_HIT_RATE_PCT = 50;
export const CACHE_MISS_DROP_PP = 30;

export const CACHE_STATIC_CHANNEL_FIELDS = Object.freeze([
  Object.freeze(['systemPrompt', 'systemPromptTokens']),
  Object.freeze(['systemTools', 'systemToolsTokens']),
  Object.freeze(['mcpTools', 'mcpToolsTokens']),
  Object.freeze(['skills', 'skillsTokens']),
  Object.freeze(['userRules', 'userRulesTokens']),
]);

const CACHE_ATTR_MAX_PREV_DURATION_SEC = 600;
const CACHE_ATTR_STATIC_ABS_DELTA_MIN = 64;
const CACHE_ATTR_STATIC_TOTAL_DELTA_MIN = 100;
const CACHE_ATTR_STATIC_REL_DELTA_MIN = 0.05;
const CACHE_ATTR_STATIC_REL_ABS_MIN = 24;
const CACHE_ATTR_STATIC_TOGGLE_ABS_MIN = 20;

function caSafeNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function caStepStartMs(step) {
  const direct = Number(step?.createdAtMs);
  if (Number.isFinite(direct) && direct > 0) return Math.floor(direct);
  if (typeof step?.createdAt === 'string' && step.createdAt.trim()) {
    const parsed = parseIsoMs(step.createdAt.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return 0;
}

function caStepEndMs(step) {
  const startMs = caStepStartMs(step);
  if (!(startMs > 0)) return 0;
  const explicitEnd = Number(step?.finishedAtMs || step?.completedAtMs || 0);
  if (Number.isFinite(explicitEnd) && explicitEnd >= startMs) {
    return Math.floor(explicitEnd);
  }
  const durSec = Number(step?.totalDurationSec);
  if (Number.isFinite(durSec) && durSec > 0) {
    return startMs + Math.round(Math.min(durSec, CACHE_ATTR_MAX_PREV_DURATION_SEC) * 1000);
  }
  return startMs;
}

function caCleanModelDisplay(raw) {
  return String(raw || '')
    .trim()
    .replace(/\s*\[自动压缩\]\s*$/u, '')
    .replace(/·(?:压缩|Compact)\s*$/iu, '')
    .trim();
}

function caResolveModelIdentity(step, mInfo) {
  const modelKey = String(step?.modelKey || mInfo?.rawModel || '').trim();
  const modelUpstream = caCleanModelDisplay(
    step?.responseModel ||
      step?.baseModelUpstream ||
      (mInfo?.modelId && mInfo.modelId !== 'unknown' ? mInfo.modelId : '')
  );
  const modelLabel = caCleanModelDisplay(
    mInfo?.baseLabel ||
      mInfo?.label ||
      step?.baseModelLabel ||
      step?.modelLabel ||
      step?.modelDisplayName ||
      ''
  );
  const groupId = derivePromptCacheModelGroupId({
    modelKey,
    modelUpstream,
    modelLabel,
  });
  const provider = String(step?.apiProvider || '').trim().toUpperCase();
  const billingChannel = String(step?.billingChannel || mInfo?.billingChannel || '')
    .trim()
    .toLowerCase();
  const family = String(mInfo?.family || step?.family || '').trim();
  const displayName =
    modelLabel ||
    caCleanModelDisplay(mInfo?.shortName || step?.baseModelShort || step?.modelShort || '') ||
    modelUpstream ||
    (modelKey && modelKey !== 'unknown' ? modelKey : '');

  return {
    modelKey,
    groupId,
    provider,
    billingChannel,
    family,
    displayName,
  };
}

function caIsModelSwitched(prevId, currId) {
  if (prevId.groupId && currId.groupId && prevId.groupId !== currId.groupId) {
    return true;
  }
  if (prevId.provider && currId.provider && prevId.provider !== currId.provider) {
    return true;
  }
  if (
    prevId.billingChannel &&
    currId.billingChannel &&
    prevId.billingChannel !== currId.billingChannel
  ) {
    return true;
  }
  return false;
}

function caExtractDetailNameSignature(details, channelKey) {
  const list = details && Array.isArray(details[channelKey]) ? details[channelKey] : null;
  if (!list || list.length === 0) return '';
  return list
    .map((item) => String(item?.name || '').trim())
    .filter(Boolean)
    .sort()
    .join('\u0000');
}

function caDetectStaticPrefixChange(prevBreakdown, currBreakdown) {
  if (
    !prevBreakdown ||
    typeof prevBreakdown !== 'object' ||
    !currBreakdown ||
    typeof currBreakdown !== 'object'
  ) {
    return null;
  }

  let prevTotal = 0;
  let currTotal = 0;
  let bestChannel = '';
  let bestDelta = 0;
  let bestAbsDelta = 0;
  let bestPrevVal = 0;
  let bestCurrVal = 0;
  let detailChangedChannel = '';

  for (let i = 0; i < CACHE_STATIC_CHANNEL_FIELDS.length; i += 1) {
    const [chKey, fieldName] = CACHE_STATIC_CHANNEL_FIELDS[i];
    const pVal = caSafeNonNegInt(prevBreakdown[fieldName]);
    const cVal = caSafeNonNegInt(currBreakdown[fieldName]);
    prevTotal += pVal;
    currTotal += cVal;
    const delta = cVal - pVal;
    const absDelta = Math.abs(delta);
    if (absDelta > bestAbsDelta) {
      bestChannel = chKey;
      bestDelta = delta;
      bestAbsDelta = absDelta;
      bestPrevVal = pVal;
      bestCurrVal = cVal;
    }
    if (!detailChangedChannel && prevBreakdown.details && currBreakdown.details) {
      const pSig = caExtractDetailNameSignature(prevBreakdown.details, chKey);
      const cSig = caExtractDetailNameSignature(currBreakdown.details, chKey);
      if (pSig !== cSig && (pSig || cSig)) {
        detailChangedChannel = chKey;
      }
    }
  }

  if (prevTotal === 0 && currTotal === 0 && !detailChangedChannel) {
    return null;
  }

  const totalAbsDelta = Math.abs(currTotal - prevTotal);
  const maxEndpoint = Math.max(bestPrevVal, bestCurrVal);
  const isMaterial =
    bestAbsDelta >= CACHE_ATTR_STATIC_ABS_DELTA_MIN ||
    totalAbsDelta >= CACHE_ATTR_STATIC_TOTAL_DELTA_MIN ||
    (bestAbsDelta >= CACHE_ATTR_STATIC_REL_ABS_MIN &&
      maxEndpoint > 0 &&
      bestAbsDelta / maxEndpoint >= CACHE_ATTR_STATIC_REL_DELTA_MIN) ||
    ((bestPrevVal === 0 || bestCurrVal === 0) && bestAbsDelta >= CACHE_ATTR_STATIC_TOGGLE_ABS_MIN);

  if (isMaterial && bestChannel) {
    return {
      channel: bestChannel,
      deltaTokens: bestDelta,
    };
  }
  if (detailChangedChannel) {
    return {
      channel: detailChangedChannel,
      deltaTokens: 0,
    };
  }
  return null;
}

function caComputePenaltyUsd(currInputTokens, missedTokens, currModelInfo) {
  if (!(missedTokens > 0) || !(currInputTokens > 0)) return null;
  const pricing = currModelInfo?.pricing;
  if (!pricing || typeof pricing !== 'object' || currModelInfo?.isEstimatedPrice === true) {
    return null;
  }
  const inputRate = Number(pricing.input);
  const cacheRate = Number(pricing.cache);
  if (
    !Number.isFinite(inputRate) ||
    !Number.isFinite(cacheRate) ||
    cacheRate < 0 ||
    !(inputRate > cacheRate)
  ) {
    return null;
  }
  const rawPenalty = (missedTokens / 1_000_000) * (inputRate - cacheRate);
  const actualInputCost = (currInputTokens / 1_000_000) * inputRate;
  const bounded = Math.max(0, Math.min(rawPenalty, actualInputCost));
  return Number.isFinite(bounded) ? bounded : null;
}

function caResolveEffectiveTtlSec(modelIdInfo, cacheTtlSettings) {
  const familyName = modelIdInfo.family || 'Other';
  const resolved = resolvePromptCacheTtlSec(
    {
      modelGroupId: modelIdInfo.groupId,
      modelKey: modelIdInfo.modelKey,
      modelFamily: familyName,
    },
    cacheTtlSettings || { promptCacheFamilyTtlSec: DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC }
  );
  return Math.max(0, Number(resolved?.ttlSec || 0));
}

export function formatCacheDiagnosisSig(diag) {
  if (!diag || typeof diag !== 'object' || !diag.kind) return '';
  return [
    diag.kind,
    caSafeNonNegInt(diag.missedTokens),
    diag.penaltyUsd === null || diag.penaltyUsd === undefined ? 'null' : Number(diag.penaltyUsd),
    diag.idleGapSec ?? '',
    diag.ttlSec ?? '',
    diag.fromModel || '',
    diag.toModel || '',
    diag.changedStaticChannel || '',
    diag.staticDeltaTokens ?? '',
  ].join(':');
}

/**
 * 针对单组相邻步骤 (`prevStep -> currStep`) 执行确定性 Prompt Cache 断崖归因与保守失血成本估算。
 *
 * @param {{
 *   prevStep: object|null,
 *   currStep: object|null,
 *   prevModelInfo?: object|null,
 *   currModelInfo?: object|null,
 *   prevStaticBreakdown?: object|null,
 *   sawCompactionSincePrev?: boolean,
 *   lastPositivePromptTokens?: number,
 *   cacheTtlSettings?: object|null,
 * }} params
 * @returns {object|null}
 */
export function diagnoseStepCacheMiss({
  prevStep = null,
  currStep = null,
  prevModelInfo = null,
  currModelInfo = null,
  prevStaticBreakdown = null,
  sawCompactionSincePrev = false,
  lastPositivePromptTokens = 0,
  cacheTtlSettings = null,
} = {}) {
  if (!prevStep || !currStep || typeof prevStep !== 'object' || typeof currStep !== 'object') {
    return null;
  }
  if (currStep.isFailedAttemptStep || currStep.isImageGenStep) {
    return null;
  }

  const currInput = caSafeNonNegInt(currStep.inputTokens);
  const currCache = caSafeNonNegInt(currStep.cacheReadTokens);
  const currPrompt = currInput + currCache;
  if (currPrompt < CACHE_MISS_MIN_PROMPT_TOKENS || currInput < CACHE_MISS_MIN_UNCACHED_INPUT_TOKENS) {
    return null;
  }

  const prevInput = caSafeNonNegInt(prevStep.inputTokens);
  const prevCache = caSafeNonNegInt(prevStep.cacheReadTokens);
  const prevPrompt = prevInput + prevCache;
  const effectivePrevPrompt =
    prevPrompt > 0 ? prevPrompt : caSafeNonNegInt(lastPositivePromptTokens);
  if (!(effectivePrevPrompt > 0)) {
    return null;
  }

  const currHitPct = (currCache / currPrompt) * 100;
  const prevHitPct = prevPrompt > 0 ? (prevCache / prevPrompt) * 100 : null;
  const hasLowHitRate = currHitPct < CACHE_MISS_LOW_HIT_RATE_PCT;
  const hasSharpDrop = prevHitPct !== null && prevHitPct - currHitPct >= CACHE_MISS_DROP_PP;
  if (!hasLowHitRate && !hasSharpDrop) {
    return null;
  }

  // 保守估计本可复用却未命中的前缀 Token：剔除本次已命中的缓存前缀，且严格不超出 curr.inputTokens 与 prev.promptTokens
  const unhitPrevPrefix = Math.max(0, effectivePrevPrompt - currCache);
  const missedTokens = Math.min(currInput, effectivePrevPrompt, unhitPrevPrefix);
  if (missedTokens < CACHE_MISS_MIN_UNCACHED_INPUT_TOKENS) {
    return null;
  }

  const prevId = caResolveModelIdentity(prevStep, prevModelInfo);
  const currId = caResolveModelIdentity(currStep, currModelInfo);

  const prevEndMs = caStepEndMs(prevStep);
  const currStartMs = caStepStartMs(currStep);
  let idleGapSec = null;
  if (prevEndMs > 0 && currStartMs > 0) {
    idleGapSec = currStartMs > prevEndMs ? Math.round((currStartMs - prevEndMs) / 1000) : 0;
  }
  const ttlSec = caResolveEffectiveTtlSec(currId.groupId ? currId : prevId, cacheTtlSettings);

  const prevCp = caSafeNonNegInt(prevStep.contextBreakdown?.checkpointTokens);
  const currCp = caSafeNonNegInt(currStep.contextBreakdown?.checkpointTokens);
  const checkpointShrink =
    currCp > 0 &&
    ((prevCp === 0 && currCp >= 200) ||
      (currCp !== prevCp && effectivePrevPrompt > 0 && currPrompt < effectivePrevPrompt * 0.7));

  let kind = 'upstream_miss';
  let fromModel = '';
  let toModel = '';
  let changedStaticChannel = '';
  let staticDeltaTokens = 0;

  if (
    currStep.isCompactionStep ||
    prevStep.isCompactionStep ||
    sawCompactionSincePrev ||
    checkpointShrink
  ) {
    kind = 'compaction';
  } else if (caIsModelSwitched(prevId, currId)) {
    kind = 'model_switch';
    fromModel = prevId.displayName;
    toModel = currId.displayName;
  } else if (ttlSec > 0 && idleGapSec !== null && idleGapSec > ttlSec) {
    kind = 'ttl_expired';
  } else {
    const staticShift = caDetectStaticPrefixChange(
      prevStep.contextBreakdown || prevStaticBreakdown,
      currStep.contextBreakdown
    );
    if (staticShift) {
      kind = 'prefix_changed';
      changedStaticChannel = staticShift.channel;
      staticDeltaTokens = staticShift.deltaTokens;
    } else {
      kind = 'upstream_miss';
    }
  }

  const rawPenaltyUsd = caComputePenaltyUsd(currInput, missedTokens, currModelInfo);
  const penaltyUsd = rawPenaltyUsd === null ? null : +rawPenaltyUsd.toFixed(6);

  return {
    kind,
    missedTokens,
    penaltyUsd,
    ...(prevHitPct !== null ? { prevHitPct: +prevHitPct.toFixed(1) } : {}),
    ...(idleGapSec !== null ? { idleGapSec } : {}),
    ...(ttlSec > 0 ? { ttlSec } : {}),
    ...(fromModel ? { fromModel } : {}),
    ...(toModel ? { toModel } : {}),
    ...(changedStaticChannel ? { changedStaticChannel } : {}),
    ...(staticDeltaTokens !== 0 ? { staticDeltaTokens } : {}),
  };
}

/**
 * 为单条会话/代理的时间序列步骤创建轻量级有状态跟踪器。
 * 支持 `advanceWithoutDiagnosis` 跳过窗口外前缀步而不触发多余的模型解析，
 * 在步骤落入目标窗口时按需懒解析 `prevStep` 模型身份，确保全量与快路径结果 100% 一致。
 *
 * @param {object|null} [cacheTtlSettings=null]
 */
export function createCacheAttributionTracker(cacheTtlSettings = null) {
  let prevStep = null;
  let prevModelInfo = null;
  let prevStaticBreakdown = null;
  let sawCompactionSincePrev = false;
  let lastPositivePromptTokens = 0;

  function updateStateAfterStep(step, mInfo) {
    if (
      prevStep &&
      prevStep.modelKey &&
      step.modelKey &&
      prevStep.modelKey !== step.modelKey
    ) {
      prevStaticBreakdown = null;
    }
    if (step.isCompactionStep) {
      sawCompactionSincePrev = false;
      prevStaticBreakdown = null;
    } else {
      sawCompactionSincePrev = false;
      if (step.contextBreakdown && typeof step.contextBreakdown === 'object') {
        prevStaticBreakdown = step.contextBreakdown;
      }
    }
    const promptTokens = caSafeNonNegInt(step.inputTokens) + caSafeNonNegInt(step.cacheReadTokens);
    if (promptTokens > 0) {
      lastPositivePromptTokens = promptTokens;
    }
    prevStep = step;
    prevModelInfo = mInfo || null;
  }

  return {
    advanceWithoutDiagnosis(step, mInfo = null) {
      if (!step || typeof step !== 'object' || step.isFailedAttemptStep || step.isImageGenStep) {
        return;
      }
      updateStateAfterStep(step, mInfo);
    },

    observeStep(step, currModelInfo = null, lazyResolveModel = null) {
      if (!step || typeof step !== 'object' || step.isFailedAttemptStep || step.isImageGenStep) {
        return null;
      }
      let resolvedPrevInfo = prevModelInfo;
      if (prevStep && !resolvedPrevInfo && typeof lazyResolveModel === 'function') {
        resolvedPrevInfo = lazyResolveModel(prevStep);
      }
      const diag = diagnoseStepCacheMiss({
        prevStep,
        currStep: step,
        prevModelInfo: resolvedPrevInfo,
        currModelInfo,
        prevStaticBreakdown,
        sawCompactionSincePrev,
        lastPositivePromptTokens,
        cacheTtlSettings,
      });
      if (diag?.kind === 'model_switch') {
        prevStaticBreakdown = null;
      }
      updateStateAfterStep(step, currModelInfo);
      return diag;
    },
  };
}

export function createCacheMissAccumulator() {
  return {
    totalCount: 0,
    totalPenaltyUsd: 0,
    totalMissedTokens: 0,
    byReason: new Map(),
  };
}

export function accumulateCacheDiagnosis(acc, diag) {
  if (!acc || !diag || !diag.kind) return;
  const kind = CACHE_MISS_REASON_KEYS.includes(diag.kind) ? diag.kind : 'upstream_miss';
  const missedTokens = caSafeNonNegInt(diag.missedTokens);
  const penaltyUsd =
    diag.penaltyUsd !== null && diag.penaltyUsd !== undefined && Number.isFinite(Number(diag.penaltyUsd))
      ? Math.max(0, Number(diag.penaltyUsd))
      : 0;

  acc.totalCount += 1;
  acc.totalMissedTokens += missedTokens;
  acc.totalPenaltyUsd += penaltyUsd;

  let entry = acc.byReason.get(kind);
  if (!entry) {
    entry = { kind, count: 0, penaltyUsd: 0, missedTokens: 0 };
    acc.byReason.set(kind, entry);
  }
  entry.count += 1;
  entry.missedTokens += missedTokens;
  entry.penaltyUsd += penaltyUsd;
}

export function finalizeCacheMissSummary(acc) {
  if (!acc || !(acc.totalCount > 0)) {
    return {
      totalCount: 0,
      totalPenaltyUsd: 0,
      totalMissedTokens: 0,
      byReason: [],
    };
  }
  const totalCount = caSafeNonNegInt(acc.totalCount);
  const totalMissedTokens = caSafeNonNegInt(acc.totalMissedTokens);
  const rawTotalPenalty = Number.isFinite(acc.totalPenaltyUsd) && acc.totalPenaltyUsd > 0
    ? acc.totalPenaltyUsd
    : 0;

  const entries = Array.from(acc.byReason.values())
    .filter((item) => item && item.count > 0)
    .sort((a, b) => {
      if (b.penaltyUsd !== a.penaltyUsd) return b.penaltyUsd - a.penaltyUsd;
      if (b.missedTokens !== a.missedTokens) return b.missedTokens - a.missedTokens;
      if (b.count !== a.count) return b.count - a.count;
      return CACHE_MISS_REASON_KEYS.indexOf(a.kind) - CACHE_MISS_REASON_KEYS.indexOf(b.kind);
    })
    .map((item) => {
      const shareBase =
        rawTotalPenalty > 0
          ? (item.penaltyUsd / rawTotalPenalty) * 100
          : totalMissedTokens > 0
            ? (item.missedTokens / totalMissedTokens) * 100
            : (item.count / totalCount) * 100;
      return {
        kind: item.kind,
        count: caSafeNonNegInt(item.count),
        penaltyUsd: +Math.max(0, item.penaltyUsd).toFixed(4),
        missedTokens: caSafeNonNegInt(item.missedTokens),
        sharePct: +Math.max(0, Math.min(100, shareBase)).toFixed(1),
      };
    });

  return {
    totalCount,
    totalPenaltyUsd: +rawTotalPenalty.toFixed(4),
    totalMissedTokens,
    byReason: entries,
  };
}

export function mergeCacheMissSummaries(summaries = []) {
  const acc = createCacheMissAccumulator();
  for (const sum of summaries || []) {
    if (!sum || !(Number(sum.totalCount) > 0)) continue;
    const reasons = Array.isArray(sum.byReason) ? sum.byReason : [];
    if (reasons.length > 0) {
      for (const item of reasons) {
        if (!item || !(Number(item.count) > 0)) continue;
        const kind = CACHE_MISS_REASON_KEYS.includes(item.kind) ? item.kind : 'upstream_miss';
        const cnt = caSafeNonNegInt(item.count);
        const missed = caSafeNonNegInt(item.missedTokens);
        const pen = Number.isFinite(Number(item.penaltyUsd)) ? Math.max(0, Number(item.penaltyUsd)) : 0;
        acc.totalCount += cnt;
        acc.totalMissedTokens += missed;
        acc.totalPenaltyUsd += pen;
        let bucket = acc.byReason.get(kind);
        if (!bucket) {
          bucket = { kind, count: 0, penaltyUsd: 0, missedTokens: 0 };
          acc.byReason.set(kind, bucket);
        }
        bucket.count += cnt;
        bucket.missedTokens += missed;
        bucket.penaltyUsd += pen;
      }
    }
  }
  return finalizeCacheMissSummary(acc);
}

/**
 * 批量对单会话时间顺序步骤执行缓存未命中归因并返回逐项诊断数组与聚合摘要。
 *
 * @param {object[]} steps
 * @param {(step: object) => object|null} [resolveStepModel]
 * @param {object|null} [cacheTtlSettings=null]
 */
export function annotateStepsWithCacheDiagnosis(
  steps = [],
  resolveStepModel = null,
  cacheTtlSettings = null
) {
  const tracker = createCacheAttributionTracker(cacheTtlSettings);
  const acc = createCacheMissAccumulator();
  const diagnoses = new Array(Array.isArray(steps) ? steps.length : 0).fill(null);
  if (!Array.isArray(steps) || steps.length === 0) {
    return { diagnoses, summary: finalizeCacheMissSummary(acc) };
  }
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    if (!st || typeof st !== 'object') continue;
    const mInfo = typeof resolveStepModel === 'function' ? resolveStepModel(st) : null;
    const diag = tracker.observeStep(st, mInfo);
    if (diag) {
      diagnoses[i] = diag;
      accumulateCacheDiagnosis(acc, diag);
    }
  }
  return {
    diagnoses,
    summary: finalizeCacheMissSummary(acc),
  };
}
