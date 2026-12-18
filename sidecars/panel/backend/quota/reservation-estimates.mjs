/** @fileoverview 配额档位、双窗 2D 射线分解、池费率、安全审查归因和外部消耗估计。 */

import {
  QR_CARRY_OVER_COST_TTL_MS, QR_COLD_RATIO_5H_MIN_COST_USD, QR_COLD_RATIO_5H_PCT,
  QR_COLD_RATIO_MIN_CALLS, QR_COLD_RATIO_SOLO_MIN_CALLS, QR_COLD_RATIO_SOLO_PCT,
  QR_COLD_RATIO_WK_MIN_COST_USD, QR_COLD_RATIO_WK_PCT, QR_CO_MOVE_MAX_USD_RATIO,
  QR_CO_MOVE_MIN_RATE_RATIO, QR_CO_MOVE_MIN_USD_RATIO, QR_CO_MOVE_SHARED_MIN_5H_EXCESS_PCT,
  QR_CO_MOVE_SHARED_MIN_WK_EXCESS_PCT, QR_CO_MOVE_SHARED_USD_EQUIV, QR_CO_MOVE_SOLO_MIN_5H_EXCESS_PCT,
  QR_CO_MOVE_SOLO_MIN_EXCESS_RATIO, QR_CO_MOVE_SOLO_MIN_WK_EXCESS_PCT, QR_CO_MOVE_SOLO_USD_EQUIV,
  QR_DUAL_REFUND_SYNC_MAX_GAP_MS,
  QR_EXTERNAL_ACTIVE_WINDOW_MS, QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD, QR_EXTERNAL_BASELINE_USED_PCT,
  QR_EXTERNAL_HIGH_COVERAGE_MAX_UNCAL_SHARE, QR_EXTERNAL_MODEL_UNCERT_MULT, QR_EXTERNAL_PEER_RESIDUAL_MIN_PCT,
  QR_EXTERNAL_RECONCILE_DEADBAND_PCT, QR_EXTERNAL_RESIDUAL_MIN_SAMPLES, QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT,
  QR_EXTERNAL_SOLO_DRIFT_RATIO, QR_MIN_DISPLAY_RESERVED_PCT, QR_MODEL_RATE_MIN_UI_SAMPLES,
  QR_PENDING_COST_TTL_MS, QR_PENDING_DROP_SIGNIFICANT_PCT, QR_RECAL_MAX_RATE_SHIFT_RATIO,
  QR_REFUND_EPSILON_PCT, QR_REPLICA_BOUNCE_MEMORY_MS,
  QR_SAFETY_CHARS_PER_TOKEN_EST, QR_SAFETY_EVENT_MATCH_WINDOW_MS, QR_SAFETY_EVENT_MAX_LOOKBACK_MS,
  QR_SAFETY_FLASH_LITE_EST_USD_PER_CALL, QR_SAFETY_MAX_USD_PER_HEAVY_EVENT, QR_SAFETY_SONAR_INPUT_USD_PER_MTOK,
  QR_SHARED_SURPLUS_LEASE_MAX_AGE_MS, QR_SLOPE_MIN_DELTA_COST_USD, QR_SLOPE_UNLOCK_5H_PCT, QR_SLOPE_UNLOCK_MIN_CALLS, QR_SLOPE_UNLOCK_WK_PCT,
  qrAddCostMapInto, qrClamp, qrClampRate, qrClearBucketExternalUsage, qrComputeMedian, qrComputeTheilSenSlope,
  qrDeriveEqFullTokens, qrDetectBucketReset, qrEstimateModelWeightedPct, qrExtractModelDeltaInfo,
  qrFormatOutput, qrGetOrCreateModelRate, qrRecordRateSample, qrResolveActiveExpiredLeaseBuffer,
  qrResolveEffectiveRate, qrResolveLocalCoverTolerance, qrResolveSoloDriftTolerance, qrSanitizeModelCosts, qrSumLeases,
} from './reservation-math.mjs';
import { summarizeSafetyMonitorForAccountQuota } from '../safety/log-format.mjs';

function qrResolveBucketDisplayRate(st, win) {
  if (!st || typeof st !== 'object') return null;
  const cleanWin = Array.isArray(st.rateWindow) ? st.rateWindow : [];
  const calibratedSamples = cleanWin.length > 0 ? cleanWin.length : st.rateSamples;
  if (calibratedSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(st.ratePctPerUsd)) {
    return { rate: st.ratePctPerUsd, source: 'calibrated', isPreliminary: false, samples: Math.max(cleanWin.length, st.rateSamples) };
  }
  let tier2Rate = null;
  const slopePts = Array.isArray(st.slopeSamples) ? st.slopeSamples : [];
  if (slopePts.length >= 2) {
    const first = slopePts[0];
    const last = slopePts[slopePts.length - 1];
    const minSpanPct = win === '5h' ? QR_SLOPE_UNLOCK_5H_PCT : QR_SLOPE_UNLOCK_WK_PCT;
    if (last.u - first.u >= minSpanPct && last.c - first.c >= QR_SLOPE_MIN_DELTA_COST_USD && last.n - first.n >= QR_SLOPE_UNLOCK_MIN_CALLS) {
      tier2Rate = qrComputeTheilSenSlope(slopePts);
    }
  }
  let tier3Rate = null;
  if (!st.hasExternalUsage && (st.lastUnpricedCalls || 0) === 0 && st.lastOfficialUsedPct !== null) {
    const out = qrFormatOutput(st, st.lastOfficialUsedPct);
    const netUsedPct = Math.max(0, st.lastOfficialUsedPct - out.reservedPct - (Number(st.externalUsedPct) || 0) - (Number(st.safetyReviewUsedPct) || 0));
    const calls = Math.max(0, Number(st.lastCycleCalls) || 0);
    const cost = Math.max(0, Number(st.lastCycleCostUsd) || 0);
    const minCost = win === '5h' ? QR_COLD_RATIO_5H_MIN_COST_USD : QR_COLD_RATIO_WK_MIN_COST_USD;
    const minPct = win === '5h' ? QR_COLD_RATIO_5H_PCT : QR_COLD_RATIO_WK_PCT;
    if (cost >= minCost && ((netUsedPct >= minPct && calls >= QR_COLD_RATIO_MIN_CALLS) || (netUsedPct >= QR_COLD_RATIO_SOLO_PCT && calls >= QR_COLD_RATIO_SOLO_MIN_CALLS))) {
      tier3Rate = qrClampRate(netUsedPct / cost);
    }
  }
  const prelimRate = tier2Rate ?? tier3Rate;
  if (prelimRate === null) return null;
  const prelimSource = tier2Rate !== null ? 'anchor_slope' : 'cycle_ratio';
  if (cleanWin.length > 0) {
    const cleanMed = qrComputeMedian(cleanWin);
    if (cleanMed !== null) {
      const w = cleanWin.length / (cleanWin.length + QR_MODEL_RATE_MIN_UI_SAMPLES);
      const blended = qrClampRate(cleanMed * w + prelimRate * (1 - w));
      if (blended !== null) return { rate: blended, source: prelimSource, isPreliminary: true, samples: cleanWin.length };
    }
  }
  return { rate: prelimRate, source: prelimSource, isPreliminary: true, samples: 0 };
}

export function qrNormalizePlanTier(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'ultra-20x' || s === 'ultra-5x' || s === 'ultra' || s === 'pro' || s === 'free') return s;
  if (/ultra/.test(s)) {
    if (/(?:^|[-_\s])5x(?:$|[-_\s])|lite/.test(s)) return 'ultra-5x';
    if (/(?:^|[-_\s])20x(?:$|[-_\s])/.test(s)) return 'ultra-20x';
    return 'ultra';
  }
  if (/\bfree\b|standard/.test(s)) return 'free';
  if (/\bpro\b/.test(s)) return 'pro';
  return s.replace(/\s+/g, '-').slice(0, 32);
}

export function qrArePlanTiersIncompatible(prevTier, nextTier) {
  const prev = qrNormalizePlanTier(prevTier);
  const next = qrNormalizePlanTier(nextTier);
  if (!prev || !next || prev === next) return false;
  if ((prev === 'ultra' && (next === 'ultra-5x' || next === 'ultra-20x')) || (next === 'ultra' && (prev === 'ultra-5x' || prev === 'ultra-20x'))) {
    return false;
  }
  return true;
}

export function qrMergeCompatiblePlanTier(prevTier, nextTier) {
  const prev = qrNormalizePlanTier(prevTier);
  const next = qrNormalizePlanTier(nextTier);
  if (!next) return prev;
  if (!prev) return next;
  if (prev === 'ultra' && (next === 'ultra-5x' || next === 'ultra-20x')) return next;
  if (next === 'ultra' && (prev === 'ultra-5x' || prev === 'ultra-20x')) return prev;
  return next;
}

export function qrResetBucketForRegimeChange(st, { nextPlanTier = '', resetBaseline = false } = {}) {
  if (!st || typeof st !== 'object') return;
  st.planTier = qrNormalizePlanTier(nextPlanTier);
  if (resetBaseline) {
    st.lastOfficialUsedPct = null;
    st.lastQuotaTs = 0;
  }
  st.slopeSamples = [];
  st.pendingCostUsd = 0;
  st.pendingCostAtMs = 0;
  st.pendingCostSinceMs = 0;
  st.pendingModelCostsUsd = {};
  st.ratePctPerUsd = null;
  st.rateSamples = 0;
  st.rateWindow = [];
  st.rateOutlierSide = 0;
  st.rateOutlierBuf = [];
  st.modelRates = {};
  st.pendingRecalibration = null;
  st.activeLeases = [];
  st.pendingDrop = null;
  st.hasExternalUsage = false;
  st.lastExternalUsageAtMs = 0;
  st.externalUsedPct = 0;
  st.externalEvents = 0;
  st.safetyReviewUsedPct = 0;
  st.safetyReviewEvents = 0;
  st.lastSafetyReviewAtMs = 0;
  st.lastAttributedSafetyEventMs = 0;
  st.idleUnexplainedAccumPct = 0;
  st.carryOverCostUsd = 0;
  st.carryOverAtMs = 0;
  st.carryOverModelCostsUsd = {};
  st.recentAbsorbedLagPct = 0;
  st.lastAbsorbedLagAtMs = 0;
  st.lastAbsorbedLeaseMeta = null;
  st.expiredLeaseBufferPct = 0;
  st.expiredLeaseAtMs = 0;
  st.cleanLiveResetAtMs = 0;
  st.lastPureRayTick = null;
  st.raySeg = null;
}

export function qrDetectCrossWindowRateInversion(st5h, stWk) {
  if (!st5h || !stWk || st5h.pendingRecalibration || stWk.pendingRecalibration) return false;
  const models5 = st5h.modelRates && typeof st5h.modelRates === 'object' ? st5h.modelRates : null;
  const modelsW = stWk.modelRates && typeof stWk.modelRates === 'object' ? stWk.modelRates : null;
  if (models5 && modelsW) {
    for (const [mKey, m5] of Object.entries(models5)) {
      const mw = modelsW[mKey];
      if (!m5 || !mw) continue;
      if ((Number(m5.rateSamples) || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES && (Number(mw.rateSamples) || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES &&
          Number(m5.ratePctPerUsd) > 0 && Number(mw.ratePctPerUsd) > Number(m5.ratePctPerUsd) * 2.0) {
        return true;
      }
    }
  }
  const r5 = Number(st5h.ratePctPerUsd) || 0;
  const rW = Number(stWk.ratePctPerUsd) || 0;
  const s5 = Math.max(st5h.rateWindow?.length || 0, Number(st5h.rateSamples) || 0);
  const sW = Math.max(stWk.rateWindow?.length || 0, Number(stWk.rateSamples) || 0);
  return r5 > 0 && rW > 0 && s5 >= QR_MODEL_RATE_MIN_UI_SAMPLES && sW >= QR_MODEL_RATE_MIN_UI_SAMPLES && rW > r5 * 2.0;
}

export function qrDetectStaleFiveHRateDeadlock(st5h, stWk, { used5hExact = null, cost5hUsd = 0, calls5h = 0, unpriced5h = 0, safety5hPct = 0 } = {}) {
  if (!st5h || !stWk || st5h.pendingRecalibration) return false;
  const r5 = Number(st5h.ratePctPerUsd) || 0;
  if (r5 <= 0 || !st5h.hasExternalUsage) return false;
  const out5 = qrFormatOutput(st5h, used5hExact ?? st5h.lastOfficialUsedPct ?? 0);
  if ((Number(st5h.externalUsedPct) || 0) + (Number(out5.reservedPct) || 0) < 4.0) return false;
  if (stWk.lastOfficialUsedPct === null || stWk.hasExternalUsage || (Number(stWk.externalUsedPct) || 0) > 0.1) return false;
  if (used5hExact === null || cost5hUsd < 1.0 || calls5h < 3 || unpriced5h > 0) return false;
  return Math.max(0, used5hExact - Math.max(0, Number(safety5hPct) || 0)) / cost5hUsd >= r5 * 2.2;
}

export function qrBuildPoolRateEstimate(st5h, stWk, nowMs = Date.now(), { out5h = null, outWk = null, detectExternalUsage = true } = {}) {
  const resolved5h = qrResolveBucketDisplayRate(st5h, '5h');
  const resolvedWk = qrResolveBucketDisplayRate(stWk, 'weekly');
  let raw5hPool = resolved5h ? resolved5h.rate : null;
  const rawWkPool = resolvedWk ? resolvedWk.rate : null;
  if (raw5hPool !== null && rawWkPool !== null && rawWkPool > raw5hPool * 1.5) raw5hPool = null;
  const rate5hPool = raw5hPool !== null ? +raw5hPool.toFixed(4) : null;
  const rateWkPool = rawWkPool !== null ? +rawWkPool.toFixed(4) : null;
  const fallbackPoolDensity = stWk?.usdPerMTok ?? st5h?.usdPerMTok ?? null;
  const density5hPool = st5h?.usdPerMTok ?? fallbackPoolDensity;
  const densityWkPool = stWk?.usdPerMTok ?? fallbackPoolDensity;

  const modelKeys = new Set([...Object.keys(st5h?.modelRates || {}), ...Object.keys(stWk?.modelRates || {})]);
  const models = [];
  for (const model of modelKeys) {
    const m5 = st5h?.modelRates?.[model] || null;
    const mw = stWk?.modelRates?.[model] || null;
    let rawR5 = m5 && m5.rateSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(m5.ratePctPerUsd) ? m5.ratePctPerUsd : null;
    const rawRw = mw && mw.rateSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(mw.ratePctPerUsd) ? mw.ratePctPerUsd : null;
    if (rawR5 !== null && rawRw !== null && rawRw > rawR5 * 1.5) rawR5 = null;
    if (rawR5 === null && rawRw === null) continue;
    const rawEq5hUsd = rawR5 ? 100 / rawR5 : null;
    const rawEqWkUsd = rawRw ? 100 / rawRw : null;
    const eq5hTok = qrDeriveEqFullTokens(rawEq5hUsd, st5h?.modelUsdPerMTok?.[model] ?? stWk?.modelUsdPerMTok?.[model] ?? density5hPool);
    const eqWkTok = qrDeriveEqFullTokens(rawEqWkUsd, stWk?.modelUsdPerMTok?.[model] ?? st5h?.modelUsdPerMTok?.[model] ?? densityWkPool);
    models.push({
      model,
      rate5hPctPerUsd: rawR5 !== null ? +rawR5.toFixed(4) : null,
      rateWeeklyPctPerUsd: rawRw !== null ? +rawRw.toFixed(4) : null,
      eqFull5hUsd: rawEq5hUsd ? +rawEq5hUsd.toFixed(1) : null,
      eqFullWeeklyUsd: rawEqWkUsd ? +rawEqWkUsd.toFixed(1) : null,
      ...(eq5hTok !== null ? { eqFull5hTokens: eq5hTok } : {}),
      ...(eqWkTok !== null ? { eqFullWeeklyTokens: eqWkTok } : {}),
      multiplier: null,
      samples: Math.max(m5?.rateSamples || 0, mw?.rateSamples || 0),
      _rawR5: rawR5,
      _rawRw: rawRw,
    });
  }
  if (models.length >= 2) {
    const basisList = models.every((m) => m._rawR5 !== null)
      ? models.map((m) => m._rawR5)
      : models.every((m) => m._rawRw !== null) ? models.map((m) => m._rawRw) : null;
    if (basisList) {
      const minBasis = Math.min(...basisList);
      if (minBasis > 0) {
        for (let i = 0; i < models.length; i += 1) models[i].multiplier = +(basisList[i] / minBasis).toFixed(1);
      }
    }
  }
  models.sort(
    (a, b) => (b.multiplier ?? 0) - (a.multiplier ?? 0) || (b._rawR5 ?? b._rawRw ?? 0) - (a._rawR5 ?? a._rawRw ?? 0) ||
      b.samples - a.samples || a.model.localeCompare(b.model)
  );
  for (const m of models) {
    delete m._rawR5;
    delete m._rawRw;
  }

  const extDetected = Boolean(detectExternalUsage && (st5h?.hasExternalUsage || stWk?.hasExternalUsage));
  const lastExtAtMs = Math.max(Number(st5h?.lastExternalUsageAtMs) || 0, Number(stWk?.lastExternalUsageAtMs) || 0);
  const extActiveRecently = lastExtAtMs > 0 && nowMs >= lastExtAtMs && nowMs - lastExtAtMs <= QR_EXTERNAL_ACTIVE_WINDOW_MS;
  const ext5hPct = out5h && Number.isFinite(Number(out5h.externalUsedPct)) ? +Number(out5h.externalUsedPct).toFixed(1) : +(Number(st5h?.externalUsedPct) || 0).toFixed(1);
  const extWkPct = outWk && Number.isFinite(Number(outWk.externalUsedPct)) ? +Number(outWk.externalUsedPct).toFixed(1) : +(Number(stWk?.externalUsedPct) || 0).toFixed(1);
  const extEvents = (Number(st5h?.externalEvents) || 0) + (Number(stWk?.externalEvents) || 0);
  const externalUsage = extDetected
    ? { detected: true, activeRecently: extActiveRecently, used5hPct: ext5hPct, usedWeeklyPct: extWkPct, events: extEvents, lastSeenAtMs: lastExtAtMs || null }
    : null;
  if (models.length === 0 && rate5hPool === null && rateWkPool === null && !externalUsage) return null;

  const rawPoolEq5hUsd = raw5hPool ? 100 / raw5hPool : null;
  const rawPoolEqWkUsd = rawWkPool ? 100 / rawWkPool : null;
  const poolEq5hTok = qrDeriveEqFullTokens(rawPoolEq5hUsd, density5hPool);
  const poolEqWkTok = qrDeriveEqFullTokens(rawPoolEqWkUsd, densityWkPool);
  return {
    rate5hPctPerUsd: rate5hPool,
    rateWeeklyPctPerUsd: rateWkPool,
    eqFull5hUsd: rawPoolEq5hUsd ? +rawPoolEq5hUsd.toFixed(1) : null,
    eqFullWeeklyUsd: rawPoolEqWkUsd ? +rawPoolEqWkUsd.toFixed(1) : null,
    ...(poolEq5hTok !== null ? { eqFull5hTokens: poolEq5hTok } : {}),
    ...(poolEqWkTok !== null ? { eqFullWeeklyTokens: poolEqWkTok } : {}),
    samples5h: resolved5h ? resolved5h.samples : st5h?.rateSamples || 0,
    samplesWeekly: resolvedWk ? resolvedWk.samples : stWk?.rateSamples || 0,
    source5h: resolved5h ? resolved5h.source : null,
    sourceWeekly: resolvedWk ? resolvedWk.source : null,
    isPreliminary5h: Boolean(resolved5h?.isPreliminary),
    isPreliminaryWeekly: Boolean(resolvedWk?.isPreliminary),
    models,
    ...(externalUsage ? { externalUsage } : {}),
  };
}

export function qrIsSafetyReviewEligiblePool(poolKey, poolObj) {
  const pk = String(poolKey || '').trim().toLowerCase();
  if (pk === 'gemini') return true;
  return String(poolObj?.family || '').trim().toLowerCase() === 'gemini' && pk !== 'carbon' && pk !== 'argon';
}

export function qrResolveSafetyBillingRate(st, fallbackRate = null) {
  const modelRates = st?.modelRates && typeof st.modelRates === 'object' ? st.modelRates : null;
  let minCalibratedRate = Infinity;
  if (modelRates) {
    for (const mr of Object.values(modelRates)) {
      if (mr && (Number(mr.rateSamples) || 0) >= 2 && Number.isFinite(mr.ratePctPerUsd) && mr.ratePctPerUsd > 0 && mr.ratePctPerUsd < minCalibratedRate) {
        minCalibratedRate = Number(mr.ratePctPerUsd);
      }
    }
  }
  if (Number.isFinite(minCalibratedRate) && minCalibratedRate > 0) return minCalibratedRate;
  const fb = Number(fallbackRate);
  if (Number.isFinite(fb) && fb > 0) return fb;
  const stRate = Number(st?.ratePctPerUsd);
  return Number.isFinite(stRate) && stRate > 0 ? stRate : 0;
}

export function qrCollectUnmatchedHeavySafetyEvents(st, safetyMonitor, safeFetchTs, nowMs, { accountScope = '' } = {}) {
  const events = Array.isArray(safetyMonitor?.recentHeavyEvents) ? safetyMonitor.recentHeavyEvents : null;
  if (!events || events.length === 0) return { count: 0, latestTsMs: 0, totalChars: 0 };
  const normalizedScope = String(accountScope || '').trim().toLowerCase();
  const lastAttributed = Number(st?.lastAttributedSafetyEventMs) || 0;
  const refHigh = Math.max(Number(safeFetchTs) || 0, Number(nowMs) || 0) + 5_000;
  const prevQuotaTs = Number(st?.lastQuotaTs) || 0;
  const minWindowFloor = Math.max(0, nowMs - QR_SAFETY_EVENT_MAX_LOOKBACK_MS);
  const rawLower = prevQuotaTs > 0 ? Math.min(prevQuotaTs - 15_000, nowMs - QR_SAFETY_EVENT_MATCH_WINDOW_MS) : nowMs - QR_SAFETY_EVENT_MATCH_WINDOW_MS;
  const lowerBound = Math.max(lastAttributed, minWindowFloor, rawLower);
  let count = 0;
  let latestTsMs = 0;
  let totalChars = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.tsMs <= lowerBound) break;
    if (ev.tsMs > refHigh) continue;
    const evAcct = String(ev.acct || '').trim().toLowerCase();
    if (evAcct && normalizedScope && evAcct !== normalizedScope) continue;
    count += 1;
    totalChars += Number(ev.trajChars) || 0;
    if (ev.tsMs > latestTsMs) latestTsMs = ev.tsMs;
  }
  return { count, latestTsMs, totalChars };
}

export function qrComputeObservedCycleSafetyPct(
  st, safetyMonitor, win, safeResetMs, nowMs, fallbackRate,
  { accountScope = '', allowUntagged = true, cycleCalls = null, cycleCostUsd = null } = {}
) {
  if (!safetyMonitor || typeof safetyMonitor !== 'object') return { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
  const effCalls = cycleCalls !== null && cycleCalls !== undefined ? Math.max(0, Number(cycleCalls) || 0) : Math.max(0, Number(st?.lastCycleCalls) || 0);
  const effCost = cycleCostUsd !== null && cycleCostUsd !== undefined ? Math.max(0, Number(cycleCostUsd) || 0) : Math.max(0, Number(st?.lastCycleCostUsd) || 0);
  if (effCalls <= 0 && effCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD) return { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
  const rate = qrResolveSafetyBillingRate(st, fallbackRate);
  if (rate <= 0) return { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
  const winMs = win === 'weekly' ? 7 * 24 * 60 * 60 * 1000 : 5 * 60 * 60 * 1000;
  const cycleStartMs = safeResetMs > 0 ? Math.max(0, safeResetMs - winMs) : Math.max(0, nowMs - winMs);
  const summary = summarizeSafetyMonitorForAccountQuota(safetyMonitor.minuteBuckets, safetyMonitor.recentHeavyEvents, cycleStartMs, nowMs, { accountScope, allowUntagged });
  if (!summary || (summary.heavyCalls <= 0 && summary.flashLiteCalls <= 0)) return { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
  const heavyUsd = summary.heavyTrajChars > 0
    ? (summary.heavyTrajChars / 1_000_000 / QR_SAFETY_CHARS_PER_TOKEN_EST) * QR_SAFETY_SONAR_INPUT_USD_PER_MTOK
    : summary.heavyCalls * 0.14;
  const estPct = (heavyUsd + summary.flashLiteCalls * QR_SAFETY_FLASH_LITE_EST_USD_PER_CALL) * rate;
  const latestEventMs = allowUntagged !== false
    ? Math.max(Number(summary.latestEventMs) || 0, Number(safetyMonitor.lastHeavyEventAtMs) || 0, Number(safetyMonitor.lastAnyMonitorAtMs) || 0)
    : Number(summary.latestEventMs) || 0;
  return { estPct: Number.isFinite(estPct) && estPct > 0 ? estPct : 0, latestEventMs, heavyCalls: summary.heavyCalls };
}

export function qrComputeCycleUnexplained(st, safeUsed, safeCost, safeModelCosts, safeUnpriced = 0, syntheticModelRates = null) {
  const leaseSum = qrSumLeases(st?.activeLeases || [], { includeTentative: true });
  const safetyReviewPct = Math.max(0, Number(st?.safetyReviewUsedPct) || 0);
  const cleanWin = Array.isArray(st?.rateWindow) ? st.rateWindow : [];
  const isCalibrated = Boolean(st && cleanWin.length >= QR_MODEL_RATE_MIN_UI_SAMPLES && safeUnpriced === 0 && Number.isFinite(st.ratePctPerUsd) && st.ratePctPerUsd > 0);
  if (!isCalibrated) {
    return {
      isCalibrated: false, leaseSum, safetyReviewPct, localExpectedPct: 0, unexplainedPct: null,
      localCoverTolerance: QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT, soloTolerance: QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT,
    };
  }
  const localExpectedPct = qrEstimateModelWeightedPct(st, safeModelCosts, safeCost, st.ratePctPerUsd, syntheticModelRates);
  const unexplainedPct = Math.max(0, safeUsed - leaseSum - safetyReviewPct - localExpectedPct);
  return {
    isCalibrated: true, leaseSum, safetyReviewPct, localExpectedPct, unexplainedPct,
    localCoverTolerance: qrResolveLocalCoverTolerance(localExpectedPct),
    soloTolerance: qrResolveSoloDriftTolerance(localExpectedPct),
  };
}

export function qrResolvePoolWindowRatio(st5h, stWk, poolBootstrapState = null) {
  if (!st5h || !stWk) return { ratio: null, usableFor2D: false, source: null };
  const models5 = st5h.modelRates && typeof st5h.modelRates === 'object' ? st5h.modelRates : null;
  const modelsW = stWk.modelRates && typeof stWk.modelRates === 'object' ? stWk.modelRates : null;
  if (models5 && modelsW && !st5h.pendingRecalibration && !stWk.pendingRecalibration) {
    const modelRatios = [];
    for (const [mKey, m5] of Object.entries(models5)) {
      const mw = modelsW[mKey];
      if (m5 && mw && (Number(m5.rateSamples) || 0) >= 2 && (Number(mw.rateSamples) || 0) >= 2 && Number(m5.ratePctPerUsd) > 0 && Number(mw.ratePctPerUsd) > 0) {
        const r = Number(m5.ratePctPerUsd) / Number(mw.ratePctPerUsd);
        if (Number.isFinite(r) && r > 0.5 && r <= 25) modelRatios.push(r);
      }
    }
    if (modelRatios.length > 0) {
      const med = qrComputeMedian(modelRatios);
      if (med !== null && med > 0) return { ratio: med, usableFor2D: med > 1.25 && med <= 20, source: 'model_calibrated' };
    }
  }
  const s5 = Math.max(st5h.rateWindow?.length || 0, Number(st5h.rateSamples) || 0);
  const sW = Math.max(stWk.rateWindow?.length || 0, Number(stWk.rateSamples) || 0);
  const r5 = Number(st5h.ratePctPerUsd) || 0;
  const rW = Number(stWk.ratePctPerUsd) || 0;
  if (!st5h.pendingRecalibration && !stWk.pendingRecalibration && r5 > 0 && rW > 0 &&
      s5 >= QR_MODEL_RATE_MIN_UI_SAMPLES && sW >= QR_MODEL_RATE_MIN_UI_SAMPLES && !qrDetectCrossWindowRateInversion(st5h, stWk)) {
    const ratio = r5 / rW;
    return { ratio, usableFor2D: ratio > 1.25 && ratio <= 20, source: 'pool_calibrated' };
  }
  const locked = Number(poolBootstrapState?.lockedRatio) || 0;
  if (Number.isFinite(locked) && locked > 0) {
    return { ratio: locked, usableFor2D: locked > 1.25 && locked <= 20, source: 'collinear_bootstrap' };
  }
  return { ratio: null, usableFor2D: false, source: null };
}

export function qrBuildCrossWindowSyntheticModelRates(st5h, stWk, poolRatio) {
  const k = Number(poolRatio) || 0;
  if (!st5h || !stWk || !Number.isFinite(k) || k <= 1.25 || k > 20 || st5h.pendingRecalibration || stWk.pendingRecalibration) {
    return { syn5h: null, synWk: null };
  }
  const models5 = st5h.modelRates && typeof st5h.modelRates === 'object' ? st5h.modelRates : {};
  const modelsW = stWk.modelRates && typeof stWk.modelRates === 'object' ? stWk.modelRates : {};
  let syn5h = null;
  let synWk = null;
  for (const [mKey, mw] of Object.entries(modelsW)) {
    if (!mw || (Number(mw.rateSamples) || 0) < 2 || !(Number(mw.ratePctPerUsd) > 0)) continue;
    const m5 = models5[mKey];
    if (m5 && (Number(m5.rateSamples) || 0) >= 2 && Number(m5.ratePctPerUsd) > 0) continue;
    const derived5 = qrClampRate(Number(mw.ratePctPerUsd) * k);
    if (derived5 !== null) {
      if (!syn5h) syn5h = {};
      syn5h[mKey] = derived5;
    }
  }
  for (const [mKey, m5] of Object.entries(models5)) {
    if (!m5 || (Number(m5.rateSamples) || 0) < 2 || !(Number(m5.ratePctPerUsd) > 0)) continue;
    const mw = modelsW[mKey];
    if (mw && (Number(mw.rateSamples) || 0) >= 2 && Number(mw.ratePctPerUsd) > 0) continue;
    const derivedW = qrClampRate(Number(m5.ratePctPerUsd) / k);
    if (derivedW !== null) {
      if (!synWk) synWk = {};
      synWk[mKey] = derivedW;
    }
  }
  return { syn5h, synWk };
}

export function qrDecomposeDualWindowTick(st5h, stWk, params5h, paramsWk, poolBootstrapState = null, { nowMs = Date.now() } = {}) {
  if (!st5h || !stWk || st5h.lastOfficialUsedPct === null || stWk.lastOfficialUsedPct === null) return null;
  if (st5h.pendingDrop || stWk.pendingDrop) return null;
  const u5 = Number(params5h?.officialUsedPct);
  const uW = Number(paramsWk?.officialUsedPct);
  if (!Number.isFinite(u5) || !Number.isFinite(uW)) return null;
  const safeU5 = qrClamp(u5, 0, 100);
  const safeUW = qrClamp(uW, 0, 100);
  if (safeU5 >= 99.5 || safeUW >= 99.5) return null;
  const reset5hMs = Number(params5h?.resetTimeMs) > 0 ? Number(params5h.resetTimeMs) : 0;
  const resetWkMs = Number(paramsWk?.resetTimeMs) > 0 ? Number(paramsWk.resetTimeMs) : 0;
  if (qrDetectBucketReset(st5h, safeU5, reset5hMs, '5h').isReset || qrDetectBucketReset(stWk, safeUW, resetWkMs, 'weekly').isReset) {
    if (poolBootstrapState && typeof poolBootstrapState === 'object') poolBootstrapState.ticks = [];
    return null;
  }
  const fetch5 = Number(params5h?.quotaFetchedAtMs) > 0 ? Number(params5h.quotaFetchedAtMs) : nowMs;
  const fetchW = Number(paramsWk?.quotaFetchedAtMs) > 0 ? Number(paramsWk.quotaFetchedAtMs) : nowMs;
  if (fetch5 === st5h.lastQuotaTs && Math.abs(safeU5 - st5h.lastOfficialUsedPct) <= 1e-4 &&
      fetchW === stWk.lastQuotaTs && Math.abs(safeUW - stWk.lastOfficialUsedPct) <= 1e-4) {
    return null;
  }

  const d5 = safeU5 - st5h.lastOfficialUsedPct;
  const dW = safeUW - stWk.lastOfficialUsedPct;
  const safeModels5 = qrSanitizeModelCosts(params5h?.modelCostsUsd);
  const safeModelsW = qrSanitizeModelCosts(paramsWk?.modelCostsUsd);
  const mInfo5 = qrExtractModelDeltaInfo(st5h, params5h?.cycleCostUsd, safeModels5);
  const mInfoW = qrExtractModelDeltaInfo(stWk, paramsWk?.cycleCostUsd, safeModelsW);

  let ratioInfo = qrResolvePoolWindowRatio(st5h, stWk, poolBootstrapState);
  let isCandidateBootstrapRayTick = false;
  let retroactiveBootstrapMatch = null;
  if (d5 > 0.02 && dW > 0.01) {
    const kTick = d5 / dW;
    const isLikelyDualEqualLease = dW >= 0.3 && Math.abs(d5 - dW) < 0.08;
    if (kTick > 1.25 && kTick <= 20 && !isLikelyDualEqualLease) {
      isCandidateBootstrapRayTick = true;
      if (ratioInfo.ratio === null && poolBootstrapState && typeof poolBootstrapState === 'object') {
        const ticks = Array.isArray(poolBootstrapState.ticks) ? poolBootstrapState.ticks : (poolBootstrapState.ticks = []);
        const cutoff = nowMs - 30 * 60 * 1000;
        while (ticks.length > 0 && ticks[0].tsMs < cutoff) ticks.shift();
        for (let i = ticks.length - 1; i >= 0; i -= 1) {
          const prev = ticks[i];
          if (Math.abs(kTick - prev.k) / Math.max(kTick, prev.k) <= 0.06) {
            poolBootstrapState.lockedRatio = (kTick + prev.k) / 2;
            retroactiveBootstrapMatch = prev;
            break;
          }
        }
        ticks.push({
          tsMs: nowMs, k: kTick, d5, dW,
          rawDeltaCost5h: mInfo5.rawDeltaCost, rawDeltaCostWk: mInfoW.rawDeltaCost,
          dominantKey5h: mInfo5.isPureSingleModel ? mInfo5.dominantKey : '',
          dominantKeyWk: mInfoW.isPureSingleModel ? mInfoW.dominantKey : '',
          noModelBreakdown5h: Object.keys(safeModels5).length === 0,
          noModelBreakdownWk: Object.keys(safeModelsW).length === 0,
        });
        if (ticks.length > 6) ticks.splice(0, ticks.length - 6);
        ratioInfo = qrResolvePoolWindowRatio(st5h, stWk, poolBootstrapState);
      }
    }
  }

  const currentTickMeta = {
    rawDeltaCost5h: mInfo5.rawDeltaCost, rawDeltaCostWk: mInfoW.rawDeltaCost,
    dominantKey5h: mInfo5.isPureSingleModel ? mInfo5.dominantKey : '',
    dominantKeyWk: mInfoW.isPureSingleModel ? mInfoW.dominantKey : '',
    noModelBreakdown5h: Object.keys(safeModels5).length === 0,
    noModelBreakdownWk: Object.keys(safeModelsW).length === 0,
    d5, dW,
  };
  if (!ratioInfo.usableFor2D || !(ratioInfo.ratio > 1.25)) {
    return {
      usableFor2D: false, poolRatio: ratioInfo.ratio, isCandidateBootstrapRayTick,
      retroactiveBootstrapMatch, currentTickMeta, noDiscreteLeaseOnTick: false, hasDiscreteLeaseJump: false,
    };
  }

  const K = ratioInfo.ratio;
  const { syn5h, synWk } = qrBuildCrossWindowSyntheticModelRates(st5h, stWk, K);
  const D = d5 - K * dW;
  const epsRay = Math.max(0.08, 0.08 * Math.max(Math.abs(d5), Math.abs(K * dW)));
  const noDiscreteLeaseOnTick = d5 > 1e-3 && dW > 1e-3 && Math.abs(D) <= epsRay;
  const rate5 = qrResolveEffectiveRate(st5h, safeU5, Math.max(0, Number(params5h?.cycleCostUsd) || 0));
  const rateW = qrResolveEffectiveRate(stWk, safeUW, Math.max(0, Number(paramsWk?.cycleCostUsd) || 0));
  const pending5 = st5h.pendingCostUsd > 0 && nowMs - st5h.pendingCostAtMs <= QR_PENDING_COST_TTL_MS ? st5h.pendingCostUsd : 0;
  const pendingW = stWk.pendingCostUsd > 0 && nowMs - stWk.pendingCostAtMs <= QR_PENDING_COST_TTL_MS ? stWk.pendingCostUsd : 0;
  const exp5 = rate5 !== null ? qrEstimateModelWeightedPct(st5h, mInfo5.deltaModels, mInfo5.rawDeltaCost + pending5, rate5, syn5h) : 0;
  const expW = rateW !== null ? qrEstimateModelWeightedPct(stWk, mInfoW.deltaModels, mInfoW.rawDeltaCost + pendingW, rateW, synWk) : 0;
  const is5hShortfallCancellation = (st5h.activeLeases?.length || 0) > 0 && exp5 > 0.05 && d5 < exp5 * 0.75;
  const hasDiscreteLeaseJump = (d5 > 1e-3 || dW > 1e-3) && Math.abs(D) > Math.max(0.3, epsRay * 1.5) && !is5hShortfallCancellation;
  return {
    usableFor2D: true, poolRatio: K, D, epsRay, noDiscreteLeaseOnTick, hasDiscreteLeaseJump,
    is5hOnlyLeaseJump: hasDiscreteLeaseJump && D >= 0.3 && dW <= expW + 0.08,
    isDualOrWkLeaseJump: hasDiscreteLeaseJump && D <= -0.3,
    isCandidateBootstrapRayTick, retroactiveBootstrapMatch, currentTickMeta,
  };
}

export function qrApplyRetroactiveBootstrapMatch(prev5hSt, prevWkSt, dualDecomp, { poolExternalActiveRecently = false, nowMs = Date.now() } = {}) {
  const prevTick = dualDecomp?.retroactiveBootstrapMatch;
  const curTick = dualDecomp?.currentTickMeta;
  if (!prevTick || !curTick) return;
  const backfillWindow = (st, prevD, prevCost, prevDomKey, prevNoModels, curD, curCost, curDomKey, curNoModels) => {
    if (!st || !Array.isArray(st.activeLeases) || st.activeLeases.length === 0) return;
    let strippedPct = 0;
    for (let i = st.activeLeases.length - 1; i >= 0; i -= 1) {
      if (st.activeLeases[i]?.bootstrapCandidate) {
        strippedPct += Math.max(0, Number(st.activeLeases[i].remainingPct) || 0);
        st.activeLeases.splice(i, 1);
      }
    }
    if (strippedPct <= 1e-6) return;
    if (Array.isArray(st.slopeSamples) && st.slopeSamples.length > 0) {
      const lastSample = st.slopeSamples[st.slopeSamples.length - 1];
      if (lastSample && Math.abs(lastSample.c - (Number(st.lastCycleCostUsd) || 0)) <= 1e-4) {
        lastSample.u = +qrClamp(lastSample.u + strippedPct, 0, 100).toFixed(4);
      }
    }
    if (st.activeLeases.length === 0 && !st.hasExternalUsage && !poolExternalActiveRecently &&
        prevCost >= 0.04 && curCost >= 0.04 && prevD > 0.02 && curD > 0.02) {
      const sameSingleModel = Boolean(prevDomKey && prevDomKey === curDomKey);
      const bothNoBreakdown = Boolean(prevNoModels && curNoModels);
      const rPrev = prevD / prevCost;
      const rCur = curD / curCost;
      if ((sameSingleModel || bothNoBreakdown) && Math.abs(rCur - rPrev) / Math.max(rCur, rPrev) <= 0.12) {
        qrRecordRateSample(st, rPrev);
        if (sameSingleModel) {
          const mr = qrGetOrCreateModelRate(st, prevDomKey, prevTick.tsMs || nowMs);
          qrRecordRateSample(mr, rPrev);
          mr.lastSeenMs = prevTick.tsMs || nowMs;
        }
      }
    }
  };
  backfillWindow(prev5hSt, prevTick.d5, prevTick.rawDeltaCost5h, prevTick.dominantKey5h, prevTick.noModelBreakdown5h, curTick.d5, curTick.rawDeltaCost5h, curTick.dominantKey5h, curTick.noModelBreakdown5h);
  backfillWindow(prevWkSt, prevTick.dW, prevTick.rawDeltaCostWk, prevTick.dominantKeyWk, prevTick.noModelBreakdownWk, curTick.dW, curTick.rawDeltaCostWk, curTick.dominantKeyWk, curTick.noModelBreakdownWk);
}

export function qrComputeSiblingConfirmedSpend(stTarget, stSibling, usedTargetExact, usedSiblingExact, resetSiblingMs, siblingWin, effPoolRatio, isTarget5h) {
  const pd = stTarget?.pendingDrop;
  if (!pd || pd.dropPct < QR_PENDING_DROP_SIGNIFICANT_PCT || !Number.isFinite(pd.siblingPreDropUsedPct)) return null;
  if (!stSibling || stSibling.pendingDrop || stSibling.lastOfficialUsedPct === null || usedSiblingExact >= 99.5) return null;
  if (!Number.isFinite(effPoolRatio) || effPoolRatio <= 1.25 || effPoolRatio > 20) return null;
  if (qrDetectBucketReset(stSibling, usedSiblingExact, resetSiblingMs, siblingWin).isReset) return null;
  const cumSiblingDelta = Math.max(0, usedSiblingExact - pd.siblingPreDropUsedPct);
  if (cumSiblingDelta <= 1e-4) return null;
  const projectedTargetSpend = isTarget5h ? cumSiblingDelta * effPoolRatio : cumSiblingDelta / effPoolRatio;
  const cumTargetFromLowest = Math.max(0, usedTargetExact - pd.lowestUsedPct);
  return projectedTargetSpend <= cumTargetFromLowest + (isTarget5h ? 0.12 : 0.08) ? projectedTargetSpend : null;
}

function qrComputeBucketDeltaPreview(st, { officialUsedPct, resetTimeMs, quotaFetchedAtMs, cycleCostUsd, modelCostsUsd, unpricedCalls = 0, nowMs }, win = '', syntheticModelRates = null) {
  if (!st || st.lastOfficialUsedPct === null || st.pendingDrop) return null;
  if (officialUsedPct === null || !Number.isFinite(officialUsedPct)) return null;
  const safeUsed = qrClamp(Number(officialUsedPct), 0, 100);
  const safeCost = Math.max(0, Number(cycleCostUsd) || 0);
  const safeUnpriced = Math.max(0, Number(unpricedCalls) || 0);
  if (safeUnpriced > (Number(st.lastUnpricedCalls) || 0)) return null;
  const safeResetMs = Number(resetTimeMs) > 0 ? Number(resetTimeMs) : 0;
  const safeFetchTs = Number(quotaFetchedAtMs) > 0 ? Number(quotaFetchedAtMs) : nowMs;
  if (qrDetectBucketReset(st, safeUsed, safeResetMs, win).isReset) return null;
  if (safeFetchTs === st.lastQuotaTs && Math.abs(safeUsed - st.lastOfficialUsedPct) <= 1e-4) return null;

  const rate = st.ratePctPerUsd;
  const cleanWinLen = Array.isArray(st.rateWindow) ? st.rateWindow.length : 0;
  if (rate === null || !Number.isFinite(rate) || rate <= 0 || Math.max(cleanWinLen, st.rateSamples || 0) < QR_MODEL_RATE_MIN_UI_SAMPLES) return null;
  const deltaOfficial = safeUsed - st.lastOfficialUsedPct;
  if (deltaOfficial <= 1e-3) return null;

  const safeModelCosts = qrSanitizeModelCosts(modelCostsUsd);
  const cycleInfo = qrComputeCycleUnexplained(st, safeUsed, safeCost, safeModelCosts, safeUnpriced, syntheticModelRates);
  const effPreviewCoverTol = Math.min(
    cycleInfo.localCoverTolerance,
    Math.max(win === 'weekly' ? 0.015 : 0.04, Math.max(0.05 * rate, cycleInfo.localExpectedPct * 0.02))
  );
  if (cycleInfo.isCalibrated && safeCost > 0 && cycleInfo.unexplainedPct <= effPreviewCoverTol) return null;

  const mInfo = qrExtractModelDeltaInfo(st, safeCost, safeModelCosts);
  const rawDeltaModelCosts = mInfo.deltaModels;
  const pendingValid = st.pendingCostUsd > 0 && nowMs - st.pendingCostAtMs <= QR_PENDING_COST_TTL_MS;
  let effectiveDeltaCost = mInfo.rawDeltaCost + (pendingValid ? st.pendingCostUsd : 0);
  const effectiveDeltaModelCosts = { ...rawDeltaModelCosts };
  if (pendingValid) qrAddCostMapInto(effectiveDeltaModelCosts, st.pendingModelCostsUsd);
  let expectedDeltaPct = qrEstimateModelWeightedPct(st, effectiveDeltaModelCosts, effectiveDeltaCost, rate, syntheticModelRates);
  const carryValid = !st.pendingRecalibration && Number(st.carryOverCostUsd) > 0 && nowMs - (Number(st.carryOverAtMs) || 0) <= QR_CARRY_OVER_COST_TTL_MS;
  if (carryValid && deltaOfficial > expectedDeltaPct + 0.02) {
    effectiveDeltaCost += Number(st.carryOverCostUsd) || 0;
    qrAddCostMapInto(effectiveDeltaModelCosts, st.carryOverModelCostsUsd);
    expectedDeltaPct = qrEstimateModelWeightedPct(st, effectiveDeltaModelCosts, effectiveDeltaCost, rate, syntheticModelRates);
  }
  return { rate, deltaOfficial, expectedDeltaPct, excessPct: deltaOfficial - expectedDeltaPct, effectiveDeltaCost, rawDeltaModelCosts };
}

function qrIsSingleWindowPostRefundBounce(st, params, preview) {
  if (!st || !preview || preview.effectiveDeltaCost > 1e-6) return false;
  const nowMs = Number(params?.nowMs) || 0;
  const refundAtMs = Number(st.lastRefundAtMs) || 0;
  const highWaterPct = Number(st.lastRefundHighWaterPct) || 0;
  const refundPct = Number(st.lastRefundPct) || 0;
  if (!(refundAtMs > 0) || !(nowMs >= refundAtMs) || nowMs - refundAtMs > QR_REPLICA_BOUNCE_MEMORY_MS) {
    return false;
  }
  if (!(highWaterPct > 0) || !(refundPct > 0)) return false;
  const safeUsed = qrClamp(Number(params?.officialUsedPct) || 0, 0, 100);
  return (
    safeUsed <= highWaterPct + QR_REFUND_EPSILON_PCT &&
    preview.deltaOfficial <= refundPct + QR_REFUND_EPSILON_PCT
  );
}

function qrIsDualWindowPostRefundReplicaBounce(st5h, stWk, params5h, paramsWk, p5, pw) {
  if (!qrIsSingleWindowPostRefundBounce(st5h, params5h, p5)) return false;
  if (!qrIsSingleWindowPostRefundBounce(stWk, paramsWk, pw)) return false;
  return Math.abs((Number(st5h.lastRefundAtMs) || 0) - (Number(stWk.lastRefundAtMs) || 0)) <= QR_DUAL_REFUND_SYNC_MAX_GAP_MS;
}

export function qrDetectProportionalExternalJump(
  st5h, stWk, params5h, paramsWk,
  { hasRunningLocalSession = false, externalActiveRecently = false, localScanIncomplete = false, dualDecomp = null, syn5h = null, synWk = null } = {}
) {
  if (localScanIncomplete || dualDecomp?.hasDiscreteLeaseJump) return false;
  const p5 = qrComputeBucketDeltaPreview(st5h, params5h, '5h', syn5h);
  const pw = qrComputeBucketDeltaPreview(stWk, paramsWk, 'weekly', synWk);
  if (!p5 || !pw) return false;
  if (qrIsDualWindowPostRefundReplicaBounce(st5h, stWk, params5h, paramsWk, p5, pw)) return false;
  if ((st5h?.pendingRecalibration || stWk?.pendingRecalibration) &&
      p5.effectiveDeltaCost >= 0.04 && pw.effectiveDeltaCost >= 0.04 &&
      p5.deltaOfficial / p5.effectiveDeltaCost <= p5.rate * QR_RECAL_MAX_RATE_SHIFT_RATIO &&
      pw.deltaOfficial / pw.effectiveDeltaCost <= pw.rate * QR_RECAL_MAX_RATE_SHIFT_RATIO) {
    return false;
  }
  if (hasRunningLocalSession && !externalActiveRecently && p5.effectiveDeltaCost <= 1e-6 && pw.effectiveDeltaCost <= 1e-6) {
    return false;
  }
  if (!externalActiveRecently) {
    const newModels = new Set([...Object.keys(p5.rawDeltaModelCosts || {}), ...Object.keys(pw.rawDeltaModelCosts || {})]);
    for (const mKey of newModels) {
      const dCost = Math.max(Number(p5.rawDeltaModelCosts?.[mKey]) || 0, Number(pw.rawDeltaModelCosts?.[mKey]) || 0);
      if (dCost < 0.02) continue;
      if ((Number(st5h?.modelRates?.[mKey]?.rateSamples) || 0) < 2 && (Number(stWk?.modelRates?.[mKey]?.rateSamples) || 0) < 2) {
        return false;
      }
    }
  }
  if (p5.rate / pw.rate < QR_CO_MOVE_MIN_RATE_RATIO) return false;
  const rBase5 = qrResolveSafetyBillingRate(st5h, p5.rate);
  const rBaseW = qrResolveSafetyBillingRate(stWk, pw.rate);
  const targetUsd = externalActiveRecently ? QR_CO_MOVE_SHARED_USD_EQUIV : QR_CO_MOVE_SOLO_USD_EQUIV;
  const defaultMin5 = externalActiveRecently ? QR_CO_MOVE_SHARED_MIN_5H_EXCESS_PCT : QR_CO_MOVE_SOLO_MIN_5H_EXCESS_PCT;
  const defaultMinW = externalActiveRecently ? QR_CO_MOVE_SHARED_MIN_WK_EXCESS_PCT : QR_CO_MOVE_SOLO_MIN_WK_EXCESS_PCT;
  const min5hExcess = rBase5 > 0 ? qrClamp(targetUsd * rBase5, 0.06, defaultMin5) : defaultMin5;
  const minWkExcess = rBaseW > 0 ? qrClamp(targetUsd * rBaseW, 0.015, defaultMinW) : defaultMinW;
  if (p5.excessPct < min5hExcess || pw.excessPct < minWkExcess) return false;
  if (!externalActiveRecently) {
    if (p5.effectiveDeltaCost > 0 && p5.expectedDeltaPct > 0 && p5.excessPct < p5.expectedDeltaPct * QR_CO_MOVE_SOLO_MIN_EXCESS_RATIO) return false;
    if (pw.effectiveDeltaCost > 0 && pw.expectedDeltaPct > 0 && pw.excessPct < pw.expectedDeltaPct * QR_CO_MOVE_SOLO_MIN_EXCESS_RATIO) return false;
  }
  const impliedUsd5h = p5.excessPct / p5.rate;
  const impliedUsdWk = pw.excessPct / pw.rate;
  if (!Number.isFinite(impliedUsd5h) || !Number.isFinite(impliedUsdWk) || impliedUsdWk <= 1e-6) return false;
  const usdRatio = impliedUsd5h / impliedUsdWk;
  return usdRatio >= QR_CO_MOVE_MIN_USD_RATIO && usdRatio <= QR_CO_MOVE_MAX_USD_RATIO;
}

export function qrComputeBaselineExternalPct(st, safeUsed, safeCost, safeModelCosts, safeUnpriced = 0) {
  if (safeUsed < QR_EXTERNAL_BASELINE_USED_PCT) return 0;
  if (st && safeCost > 0 && safeUnpriced === 0 && Number.isFinite(st.ratePctPerUsd) && st.ratePctPerUsd > 0) {
    const unexplained = Math.max(0, safeUsed - qrEstimateModelWeightedPct(st, safeModelCosts, safeCost, st.ratePctPerUsd));
    return unexplained >= QR_MIN_DISPLAY_RESERVED_PCT ? qrClamp(unexplained, 0, safeUsed) : 0;
  }
  return qrClamp(safeUsed, 0, 100);
}

export function qrReconcileExpiredTentativeLeases(
  st,
  {
    expiredTentativePct = 0, latestTentativeCreatedAtMs = 0, safeUsed = 0, safeCost = 0,
    safeModelCosts = null, safeUnpriced = 0, localScanIncomplete = false, syntheticModelRates = null, nowMs = Date.now(),
  } = {}
) {
  if (!st || expiredTentativePct < QR_MIN_DISPLAY_RESERVED_PCT || localScanIncomplete || st.pendingDrop !== null || safeUnpriced > 0) return 0;
  const remainingLeaseSum = qrSumLeases(st.activeLeases || [], { includeTentative: true });
  const curExtPct = Math.max(0, Number(st.externalUsedPct) || 0);
  let attrPct = 0;
  if (st.ratePctPerUsd !== null && Number.isFinite(st.ratePctPerUsd) && st.ratePctPerUsd > 0) {
    const localExpectedPct = qrEstimateModelWeightedPct(st, safeModelCosts, safeCost, st.ratePctPerUsd, syntheticModelRates);
    const safetyReviewPct = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
    const unexplainedTotal = Math.max(0, safeUsed - remainingLeaseSum - safetyReviewPct - localExpectedPct);
    const maxAddable = Math.max(0, unexplainedTotal - curExtPct);
    if (unexplainedTotal > qrResolveSoloDriftTolerance(localExpectedPct) && maxAddable >= QR_MIN_DISPLAY_RESERVED_PCT) {
      attrPct = Math.min(expiredTentativePct, maxAddable);
    }
  } else if (st.hasExternalUsage && safeCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD) {
    const maxAddable = Math.max(0, safeUsed - remainingLeaseSum - Math.max(0, Number(st.safetyReviewUsedPct) || 0) - curExtPct);
    if (maxAddable >= QR_MIN_DISPLAY_RESERVED_PCT) attrPct = Math.min(expiredTentativePct, maxAddable);
  }
  if (attrPct < QR_MIN_DISPLAY_RESERVED_PCT) return 0;
  const eventTs = latestTentativeCreatedAtMs > 0 ? Math.min(nowMs, latestTentativeCreatedAtMs) : nowMs;
  st.hasExternalUsage = true;
  st.externalUsedPct = qrClamp(curExtPct + attrPct, 0, Math.max(0, safeUsed - remainingLeaseSum));
  st.externalEvents = (Number(st.externalEvents) || 0) + 1;
  st.lastExternalUsageAtMs = Math.max(Number(st.lastExternalUsageAtMs) || 0, eventTs);
  return attrPct;
}

export function qrTrimSurplusSharedLeases(
  st,
  {
    safeUsed = 0, safeCost = 0, safeModelCosts = null, safeUnpriced = 0, safeSess10m = 0,
    localScanIncomplete = false, allowExternal = true, syntheticModelRates = null, nowMs = Date.now(),
  } = {}
) {
  if (!allowExternal || localScanIncomplete || !st?.hasExternalUsage || st.pendingDrop !== null || safeUnpriced > 0) {
    return { trimmedCount: 0, trimmedAttributedPct: 0 };
  }
  if (!Array.isArray(st.activeLeases) || st.activeLeases.length <= 1) {
    return { trimmedCount: 0, trimmedAttributedPct: 0 };
  }
  const maxConcurrency = Math.max(1, Math.floor(Number(safeSess10m) || 0));
  let trimmedCount = 0;
  let trimmedPct = 0;
  let latestTrimmedCreatedAtMs = 0;
  while (st.activeLeases.length > maxConcurrency) {
    const oldest = st.activeLeases[0];
    const createdMs = Math.max(0, Number(oldest?.createdAtMs) || 0);
    const oldestCap = Math.max(maxConcurrency, Math.floor(Number(oldest?.sessionCount) || 1));
    if (st.activeLeases.length <= oldestCap || !(createdMs > 0) || nowMs - createdMs < QR_SHARED_SURPLUS_LEASE_MAX_AGE_MS) {
      break;
    }
    st.activeLeases.shift();
    trimmedCount += 1;
    const rem = Math.max(0, Number(oldest?.remainingPct) || 0);
    if (!oldest?.fromZeroCostRayAdvance && !oldest?.bootstrapCandidate && rem > 0) {
      trimmedPct += rem;
      if (createdMs > latestTrimmedCreatedAtMs) latestTrimmedCreatedAtMs = createdMs;
    }
  }
  const trimmedAttributedPct = trimmedPct > 0
    ? qrReconcileExpiredTentativeLeases(st, {
        expiredTentativePct: trimmedPct, latestTentativeCreatedAtMs: latestTrimmedCreatedAtMs,
        safeUsed, safeCost, safeModelCosts, safeUnpriced, localScanIncomplete, syntheticModelRates, nowMs,
      })
    : 0;
  return { trimmedCount, trimmedAttributedPct };
}

function qrComputeModelUncertainty(st, safeCost, safeModelCosts, syntheticModelRates = null) {
  const fallbackRate = st?.ratePctPerUsd;
  if (!st || !Number.isFinite(fallbackRate) || fallbackRate <= 0 || safeCost <= 0) return { uncalibratedCostShare: 0, modelUncertPct: 0 };
  const entries = safeModelCosts && typeof safeModelCosts === 'object' ? Object.entries(safeModelCosts) : [];
  if (entries.length === 0) return { uncalibratedCostShare: 0, modelUncertPct: 0 };
  const modelRates = st.modelRates && typeof st.modelRates === 'object' ? st.modelRates : {};
  const synRates = syntheticModelRates && typeof syntheticModelRates === 'object' ? syntheticModelRates : null;
  let attributedCost = 0;
  let uncalibratedCost = 0;
  let calibratedModelCount = 0;
  for (const [mKey, costVal] of entries) {
    const c = Number(costVal) || 0;
    if (c <= 0) continue;
    attributedCost += c;
    const mr = modelRates[mKey];
    const synRate = synRates ? Number(synRates[mKey]) : NaN;
    if ((mr && mr.rateSamples >= 2 && Number.isFinite(mr.ratePctPerUsd) && mr.ratePctPerUsd > 0) || (Number.isFinite(synRate) && synRate > 0)) {
      calibratedModelCount += 1;
    } else {
      uncalibratedCost += c;
    }
  }
  if (attributedCost <= 0 || (calibratedModelCount === 0 && entries.length === 1)) return { uncalibratedCostShare: 0, modelUncertPct: 0 };
  const totalUncalibratedCost = uncalibratedCost + Math.max(0, safeCost - attributedCost);
  return {
    uncalibratedCostShare: qrClamp(totalUncalibratedCost / Math.max(safeCost, attributedCost), 0, 1),
    modelUncertPct: totalUncalibratedCost * fallbackRate * QR_EXTERNAL_MODEL_UNCERT_MULT,
  };
}

function qrComputeSettledCostInputs(st, safeCost, safeModelCosts, nowMs) {
  const pendingValid = Number(st?.pendingCostUsd) > 0 && nowMs - (Number(st?.pendingCostAtMs) || 0) <= QR_PENDING_COST_TTL_MS;
  const carryValid = !st?.pendingRecalibration && Number(st?.carryOverCostUsd) > 0 && nowMs - (Number(st?.carryOverAtMs) || 0) <= QR_CARRY_OVER_COST_TTL_MS;
  const unsettledUsd = (pendingValid ? Number(st.pendingCostUsd) || 0 : 0) + (carryValid ? Number(st.carryOverCostUsd) || 0 : 0);
  if (unsettledUsd <= 1e-6) return { settledCost: safeCost, settledModelCosts: safeModelCosts, hasUnsettled: false };
  const settledCost = Math.max(0, safeCost - unsettledUsd);
  if (!safeModelCosts || typeof safeModelCosts !== 'object') return { settledCost, settledModelCosts: safeModelCosts, hasUnsettled: true };
  const pendingModels = pendingValid && st.pendingModelCostsUsd && typeof st.pendingModelCostsUsd === 'object' ? st.pendingModelCostsUsd : null;
  const carryModels = carryValid && st.carryOverModelCostsUsd && typeof st.carryOverModelCostsUsd === 'object' ? st.carryOverModelCostsUsd : null;
  const settledModelCosts = {};
  for (const [mKey, val] of Object.entries(safeModelCosts)) {
    const rem = Math.max(0, (Number(val) || 0) - ((Number(pendingModels?.[mKey]) || 0) + (Number(carryModels?.[mKey]) || 0)));
    if (rem > 1e-6) settledModelCosts[mKey] = rem;
  }
  return { settledCost, settledModelCosts, hasUnsettled: true };
}

export function qrReconcileExternalUsageBound(
  st, safeUsed, safeCost, safeModelCosts, nowMs,
  {
    localScanIncomplete = false, hasRunningLocalSession = false, suppressIdleExternal = false, peerHasExternalUsage = false,
    observedCycleSafetyPct = 0, observedSafetyLatestMs = 0, hasObservedSafetyAuthority = false,
    safeCalls = null, detectExternalUsage = true, syntheticModelRates = null,
  } = {}
) {
  if (!st) return false;
  let mutated = false;
  const leaseSum0 = qrSumLeases(st.activeLeases || [], { includeTentative: true });
  const hasAnyValidRate = (st.lastUnpricedCalls || 0) === 0 && Number.isFinite(st.ratePctPerUsd) && st.ratePctPerUsd > 0;
  const effLocalExp = hasAnyValidRate ? qrEstimateModelWeightedPct(st, safeModelCosts, safeCost, st.ratePctPerUsd, syntheticModelRates) : null;
  const effCalls = safeCalls !== null && safeCalls !== undefined ? Math.max(0, Number(safeCalls) || 0) : Math.max(0, Number(st.lastCycleCalls) || 0);
  const isZeroLocalCycle = !localScanIncomplete && effCalls <= 0 && safeCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD;

  let curSafetyPct = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
  const maxSafetyPhysical = effLocalExp !== null
    ? Math.max(0, safeUsed - leaseSum0 - effLocalExp * (1 - QR_EXTERNAL_SOLO_DRIFT_RATIO))
    : Math.max(0, safeUsed - leaseSum0);
  if (curSafetyPct > maxSafetyPhysical + 1e-3) {
    const clampedSafety = maxSafetyPhysical < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : maxSafetyPhysical;
    if (Math.abs(curSafetyPct - clampedSafety) > 1e-3) {
      st.safetyReviewUsedPct = clampedSafety;
      curSafetyPct = clampedSafety;
      mutated = true;
    }
  }

  if (curSafetyPct > 0 && isZeroLocalCycle) {
    const released = curSafetyPct;
    st.safetyReviewUsedPct = 0;
    st.safetyReviewEvents = 0;
    st.lastSafetyReviewAtMs = 0;
    curSafetyPct = 0;
    if (detectExternalUsage && (st.hasExternalUsage || (Number(st.externalUsedPct) || 0) > 0)) {
      st.externalUsedPct = qrClamp((Number(st.externalUsedPct) || 0) + released, 0, Math.max(0, safeUsed - leaseSum0));
    }
    mutated = true;
  } else if (curSafetyPct > 0 && hasObservedSafetyAuthority && !localScanIncomplete) {
    const safetyRate = qrResolveSafetyBillingRate(st, st.ratePctPerUsd);
    const evCount = Math.max(0, Number(st.safetyReviewEvents) || 0);
    const maxLiveMatchedPct = evCount > 0 ? (safetyRate > 0 ? evCount * QR_SAFETY_MAX_USD_PER_HEAVY_EVENT * safetyRate : evCount * 2.2) : 0;
    const obsVal = Math.max(0, Number(observedCycleSafetyPct) || 0);
    const maxAuthoritativeSafety = Math.max(maxLiveMatchedPct, obsVal > 0 ? obsVal * 1.25 + 0.15 : 0);
    if (curSafetyPct > maxAuthoritativeSafety + QR_EXTERNAL_RECONCILE_DEADBAND_PCT) {
      const nextSafety = maxAuthoritativeSafety < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : maxAuthoritativeSafety;
      const released = Math.max(0, curSafetyPct - nextSafety);
      st.safetyReviewUsedPct = nextSafety;
      if (nextSafety === 0 && evCount === 0) st.lastSafetyReviewAtMs = 0;
      curSafetyPct = nextSafety;
      if (released > 0 && detectExternalUsage && (st.hasExternalUsage || (Number(st.externalUsedPct) || 0) > 0)) {
        st.externalUsedPct = qrClamp((Number(st.externalUsedPct) || 0) + released, 0, Math.max(0, safeUsed - leaseSum0 - nextSafety));
      }
      mutated = true;
    }
  }

  let promotedFromExternal = 0;
  if (!isZeroLocalCycle && !localScanIncomplete && !suppressIdleExternal && st.pendingDrop === null && Number(observedCycleSafetyPct) > 0 && effLocalExp !== null) {
    const backedSafetyTarget = Math.min(Math.max(0, safeUsed - leaseSum0 - effLocalExp), Number(observedCycleSafetyPct));
    const curSafetyNow = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
    if (backedSafetyTarget > curSafetyNow + QR_EXTERNAL_RECONCILE_DEADBAND_PCT) {
      const deltaPromote = backedSafetyTarget - curSafetyNow;
      st.safetyReviewUsedPct = backedSafetyTarget < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : backedSafetyTarget;
      if (observedSafetyLatestMs > 0) st.lastSafetyReviewAtMs = Math.max(Number(st.lastSafetyReviewAtMs) || 0, observedSafetyLatestMs);
      const curExtBeforePromote = Math.max(0, Number(st.externalUsedPct) || 0);
      if (curExtBeforePromote > 0) {
        promotedFromExternal = Math.min(curExtBeforePromote, deltaPromote);
        const nextExt = Math.max(0, curExtBeforePromote - promotedFromExternal);
        st.externalUsedPct = nextExt < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : nextExt;
      }
      mutated = true;
    }
  }

  if (!detectExternalUsage) {
    if (qrClearBucketExternalUsage(st)) mutated = true;
    return mutated;
  }

  const curExtPct = Number(st.externalUsedPct) || 0;
  const hasExistingExternal = Boolean(st.hasExternalUsage || curExtPct > 0);
  const cycleInfo = qrComputeCycleUnexplained(st, safeUsed, safeCost, safeModelCosts, st.lastUnpricedCalls || 0, syntheticModelRates);
  if (!hasExistingExternal && !cycleInfo.isCalibrated) return mutated;

  const maxResidualCap = Math.max(0, safeUsed - cycleInfo.leaseSum - cycleInfo.safetyReviewPct);
  if (hasExistingExternal) {
    const { settledCost, settledModelCosts, hasUnsettled } = qrComputeSettledCostInputs(st, safeCost, safeModelCosts, nowMs);
    const settledCycleInfo = hasUnsettled
      ? qrComputeCycleUnexplained(st, safeUsed, settledCost, settledModelCosts, st.lastUnpricedCalls || 0, syntheticModelRates)
      : cycleInfo;
    const pendingDropOffset = st.pendingDrop ? Math.max(0, (Number(st.pendingDrop.preDropUsedPct) || 0) - safeUsed) : 0;
    const effSettledLeaseSum = Math.max(0, settledCycleInfo.leaseSum - pendingDropOffset);
    const effLeaseSum0 = Math.max(0, leaseSum0 - pendingDropOffset);
    const maxExternalBound = settledCycleInfo.isCalibrated
      ? Math.max(0, safeUsed - effSettledLeaseSum - settledCycleInfo.safetyReviewPct - settledCycleInfo.localExpectedPct * (1 - QR_EXTERNAL_SOLO_DRIFT_RATIO))
      : Math.max(0, safeUsed - effSettledLeaseSum - settledCycleInfo.safetyReviewPct);
    if (curExtPct > maxExternalBound + 1e-3) {
      const clamped = maxExternalBound < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : maxExternalBound;
      if (Math.abs(curExtPct - clamped) > 1e-3) {
        st.externalUsedPct = clamped;
        mutated = true;
      }
    }
    const recentExt = (Number(st.lastExternalUsageAtMs) || 0) > 0 && nowMs >= st.lastExternalUsageAtMs && nowMs - st.lastExternalUsageAtMs <= QR_EXTERNAL_ACTIVE_WINDOW_MS;
    const fullyExplainedByLocal =
      st.pendingDrop === null && settledCycleInfo.isCalibrated && settledCost > 0 && safeUsed >= 0.05 && settledCycleInfo.unexplainedPct < QR_MIN_DISPLAY_RESERVED_PCT;
    const explainedWithinSoloDrift =
      st.pendingDrop === null && settledCycleInfo.isCalibrated && settledCost > 0 && safeUsed >= 0.05 && !recentExt && settledCycleInfo.unexplainedPct <= settledCycleInfo.soloTolerance;
    const settledEffLocalExp = hasUnsettled && hasAnyValidRate
      ? qrEstimateModelWeightedPct(st, settledModelCosts, settledCost, st.ratePctPerUsd, syntheticModelRates)
      : effLocalExp;
    const effResidualAfterSafety = settledEffLocalExp !== null ? Math.max(0, safeUsed - effLeaseSum0 - (Number(st.safetyReviewUsedPct) || 0) - settledEffLocalExp) : null;
    const effSoloTol = settledEffLocalExp !== null ? qrResolveSoloDriftTolerance(settledEffLocalExp) : 0;
    const healedByObservedSafety =
      effResidualAfterSafety !== null && (Number(st.safetyReviewUsedPct) || 0) >= QR_MIN_DISPLAY_RESERVED_PCT &&
      effResidualAfterSafety <= effSoloTol && (promotedFromExternal > 0 || (Number(st.externalUsedPct) || 0) < QR_MIN_DISPLAY_RESERVED_PCT) &&
      (observedSafetyLatestMs <= 0 || (Number(st.lastExternalUsageAtMs) || 0) <= observedSafetyLatestMs + 60_000);
    const pollutedUncalibratedColdStart =
      !cycleInfo.isCalibrated && st.ratePctPerUsd === null && (st.lastUnpricedCalls || 0) === 0 && !recentExt &&
      settledCost >= 1.0 && safeUsed >= 1.0 && (Number(st.externalEvents) || 0) <= 1 &&
      (Number(st.externalUsedPct) || 0) > 0 && (Number(st.externalUsedPct) || 0) <= safeUsed * 0.1;
    if (fullyExplainedByLocal || explainedWithinSoloDrift || healedByObservedSafety || pollutedUncalibratedColdStart) {
      if (st.hasExternalUsage || (Number(st.externalUsedPct) || 0) > 0 || (Number(st.externalEvents) || 0) > 0 || (Number(st.lastExternalUsageAtMs) || 0) > 0) {
        st.hasExternalUsage = false;
        st.externalUsedPct = 0;
        st.externalEvents = 0;
        st.lastExternalUsageAtMs = 0;
        mutated = true;
      }
      return mutated;
    }
  }

  const expiredLeaseBuf = st.hasExternalUsage ? 0 : qrResolveActiveExpiredLeaseBuffer(st, nowMs);
  const effectiveUnexplained = cycleInfo.isCalibrated ? Math.max(0, cycleInfo.unexplainedPct - expiredLeaseBuf) : 0;
  const effectiveMaxCap = Math.max(0, maxResidualCap - expiredLeaseBuf);
  if (cycleInfo.isCalibrated && !localScanIncomplete && !suppressIdleExternal && st.pendingDrop === null && effectiveMaxCap >= QR_MIN_DISPLAY_RESERVED_PCT) {
    const { uncalibratedCostShare, modelUncertPct } = qrComputeModelUncertainty(st, safeCost, safeModelCosts, syntheticModelRates);
    const upwardGuardTol = cycleInfo.soloTolerance + modelUncertPct;
    const highCoverage = uncalibratedCostShare <= QR_EXTERNAL_HIGH_COVERAGE_MAX_UNCAL_SHARE;
    if (st.hasExternalUsage) {
      if (effectiveUnexplained > upwardGuardTol) {
        const currentAfterClamp = Number(st.externalUsedPct) || 0;
        const targetExtPct = highCoverage
          ? qrClamp(effectiveUnexplained, 0, effectiveMaxCap)
          : qrClamp(Math.max(currentAfterClamp, effectiveUnexplained - modelUncertPct), 0, effectiveMaxCap);
        if (Math.abs(currentAfterClamp - targetExtPct) >= QR_EXTERNAL_RECONCILE_DEADBAND_PCT) {
          st.externalUsedPct = targetExtPct < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : targetExtPct;
          mutated = true;
        }
      }
    } else {
      const peerCorroborated = peerHasExternalUsage && effectiveUnexplained >= Math.max(QR_EXTERNAL_PEER_RESIDUAL_MIN_PCT, upwardGuardTol);
      const standaloneConfirmed =
        !peerHasExternalUsage && (Number(st.rateSamples) || 0) >= QR_EXTERNAL_RESIDUAL_MIN_SAMPLES &&
        (!hasRunningLocalSession || effectiveUnexplained >= Math.max(5.0, upwardGuardTol * 1.5)) &&
        effectiveUnexplained >= Math.max(QR_EXTERNAL_BASELINE_USED_PCT, upwardGuardTol * 1.25);
      if (peerCorroborated || standaloneConfirmed) {
        const targetExtPct = qrClamp(highCoverage ? effectiveUnexplained : Math.max(0, effectiveUnexplained - modelUncertPct), 0, effectiveMaxCap);
        if (targetExtPct >= QR_MIN_DISPLAY_RESERVED_PCT) {
          st.hasExternalUsage = true;
          st.externalUsedPct = targetExtPct;
          mutated = true;
        }
      }
    }
  }
  return mutated;
}
