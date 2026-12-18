/** @fileoverview 配额预占阈值、租约生命周期、稳健统计、费率基础和单桶输出。 */

export const QR_LEASE_TTL_MS = 45 * 60 * 1000;
export const QR_LEASE_GRACE_MS = 15 * 60 * 1000;
export const QR_LEASE_IDLE_EXPIRY_MS = QR_LEASE_TTL_MS + QR_LEASE_GRACE_MS;
export const QR_LEASE_MAX_AGE_MS = 90 * 60 * 1000;
export const QR_PENDING_COST_TTL_MS = 60 * 1000;
export const QR_CONSUME_LAG_GRACE_MS = 25 * 1000;
export const QR_CYCLE_RESET_SHIFT_MS = 30 * 60 * 1000;
export const QR_MIN_JUMP_EXCESS_PCT = 0.35;
export const QR_COLD_START_JUMP_PCT = 0.45;
export const QR_COLD_START_MAX_COST_USD = 0.25;
export const QR_REFUND_EPSILON_PCT = 0.04;
export const QR_MIN_DISPLAY_RESERVED_PCT = 0.05;
export const QR_IDLE_CONFIRM_REFUND_MS = 5 * 60 * 1000;
export const QR_REFUND_CONFIRM_WINDOW_MS = 4 * 60 * 1000;
export const QR_REFUND_CONFIRM_MIN_SAMPLES = 4;
export const QR_RATE_BOUNCE_COOLDOWN_MS = 60 * 1000;
export const QR_REPLICA_BOUNCE_MEMORY_MS = 30 * 60 * 1000;
export const QR_RATE_WINDOW_SIZE = 20;
export const QR_RATE_OUTLIER_MIN_RATIO = 0.45;
export const QR_RATE_OUTLIER_MAX_RATIO = 2.0;
export const QR_RATE_DRIFT_STREAK = 5;
export const QR_CONSUME_MIN_SHORTFALL_PCT = 0.03;
export const QR_CONSUME_SHORTFALL_RATIO = 0.35;
export const QR_MODEL_RATE_MIN_UI_SAMPLES = 3;
export const QR_RECAL_MIN_SAMPLES = 3;
export const QR_RECAL_SOLO_FALLBACK_SAMPLES = 6;
export const QR_RECAL_MAX_RATE_SHIFT_RATIO = 6.0;
export const QR_MODEL_SINGLE_DOMINANCE_RATIO = 0.95;
export const QR_LOCAL_ACTIVITY_GRACE_MS = 4 * 60 * 1000;
export const QR_EXTERNAL_ACTIVE_WINDOW_MS = 15 * 60 * 1000;
export const QR_EXTERNAL_MIN_IDLE_DELTA_PCT = 0.25;
export const QR_EXTERNAL_MIN_IDLE_5H_DELTA_PCT = 0.3;
export const QR_EXTERNAL_MIN_IDLE_WK_DELTA_PCT = 0.12;
export const QR_EXTERNAL_BASELINE_USED_PCT = 2.0;
export const QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD = 0.05;
export const QR_EXTERNAL_LOCAL_COVER_RATIO = 0.02;
export const QR_EXTERNAL_SOLO_DRIFT_RATIO = 0.12;
export const QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT = 0.25;
export const QR_EXTERNAL_RESIDUAL_MIN_SAMPLES = 5;
export const QR_EXTERNAL_PEER_RESIDUAL_MIN_PCT = 0.5;
export const QR_EXTERNAL_MODEL_UNCERT_MULT = 2.0;
export const QR_EXTERNAL_HIGH_COVERAGE_MAX_UNCAL_SHARE = 0.15;
export const QR_EXTERNAL_RECONCILE_DEADBAND_PCT = 0.02;
export const QR_LEASE_REJECT_SURPLUS_RATIO = 0.06;
export const QR_EXTERNAL_SCAN_LAG_RECONCILE_MS = 2 * 60 * 1000;
export const QR_SAFETY_EVENT_MATCH_WINDOW_MS = 90 * 1000;
export const QR_SAFETY_EVENT_MAX_LOOKBACK_MS = 10 * 60 * 1000;
export const QR_SAFETY_MAX_USD_PER_HEAVY_EVENT = 0.65;
export const QR_SAFETY_CHARS_PER_TOKEN_EST = 2.75;
export const QR_SAFETY_SONAR_INPUT_USD_PER_MTOK = 1.5;
export const QR_SAFETY_FLASH_LITE_EST_USD_PER_CALL = 0.0015;
export const QR_CO_MOVE_MIN_5H_EXCESS_PCT = 0.35;
export const QR_CO_MOVE_MIN_WK_EXCESS_PCT = 0.1;
export const QR_CO_MOVE_SHARED_MIN_5H_EXCESS_PCT = 0.2;
export const QR_CO_MOVE_SHARED_MIN_WK_EXCESS_PCT = 0.05;
export const QR_CO_MOVE_SOLO_MIN_5H_EXCESS_PCT = 0.8;
export const QR_CO_MOVE_SOLO_MIN_WK_EXCESS_PCT = 0.2;
export const QR_CO_MOVE_SOLO_MIN_EXCESS_RATIO = 2.5;
export const QR_CO_MOVE_MIN_RATE_RATIO = 1.8;
export const QR_CO_MOVE_MIN_USD_RATIO = 0.65;
export const QR_CO_MOVE_MAX_USD_RATIO = 1.55;
export const QR_UNCONFIRMED_NORMAL_STEPS_EVICT = 3;
export const QR_UNCONFIRMED_NORMAL_PCT_EVICT = 0.25;
export const QR_UNCONFIRMED_RATIO_FLOOR = 0.72;
export const QR_TENTATIVE_NORMAL_STEPS_EVICT = 2;
export const QR_TENTATIVE_NORMAL_PCT_EVICT = 0.12;
export const QR_TENTATIVE_MIN_AGE_SOLO_MS = 45 * 1000;
export const QR_TENTATIVE_MIN_AGE_CONCURRENT_MS = 90 * 1000;
export const QR_TENTATIVE_CONCURRENT_STEPS_EVICT = 4;
export const QR_TENTATIVE_SOLO_LEASE_SHARE_EVICT = 0.3;
export const QR_TENTATIVE_CONCURRENT_LEASE_SHARE_EVICT = 0.45;
export const QR_DUAL_REFUND_SYNC_MAX_GAP_MS = 5 * 60 * 1000;
export const QR_TENTATIVE_LEASE_TTL_MS = 3 * 60 * 1000;
export const QR_SHARED_SURPLUS_LEASE_MAX_AGE_MS = 15 * 60 * 1000;
export const QR_CARRY_OVER_COST_TTL_MS = 45 * 1000;
export const QR_ABSORBED_LAG_RECOVER_TTL_MS = 4 * 60 * 1000;
export const QR_EXPIRED_LEASE_BUFFER_TTL_MS = 150 * 60 * 1000;
export const QR_CLEAN_LIVE_RESET_MAX_GAP_MS = 15 * 60 * 1000;
export const QR_PENDING_DROP_SIGNIFICANT_PCT = 0.15;
export const QR_PENDING_DROP_GRAY_TIMEOUT_MS = 60 * 1000;
export const QR_DUAL_PHASE_LAG_MAX_MS = 30 * 1000;
export const QR_RAY_SEG_MAX_GAP_MS = 60 * 1000;
export const QR_RAY_SEG_MIN_COST_USD = 0.15;
export const QR_RAY_SEG_MAX_BOUNDARY_SHARE = 0.1;
export const QR_EXTERNAL_IDLE_USD_EQUIV = 0.08;
export const QR_CO_MOVE_SOLO_USD_EQUIV = 0.15;
export const QR_CO_MOVE_SHARED_USD_EQUIV = 0.06;
const QR_MAX_MODELS_PER_BUCKET = 16;
export const QR_MAX_TRACKED_BUCKETS = 128;
export const QR_MAX_ACTIVE_LEASES = 16;
const QR_MAX_SLOPE_SAMPLES = 24;
const QR_SLOPE_MIN_DELTA_PCT = 0.25;
export const QR_SLOPE_MIN_DELTA_COST_USD = 0.15;
export const QR_SLOPE_UNLOCK_5H_PCT = 2.5;
export const QR_SLOPE_UNLOCK_WK_PCT = 1.5;
export const QR_SLOPE_UNLOCK_MIN_CALLS = 5;
export const QR_COLD_RATIO_5H_PCT = 3.0;
export const QR_COLD_RATIO_WK_PCT = 2.0;
export const QR_COLD_RATIO_SOLO_PCT = 5.0;
export const QR_COLD_RATIO_MIN_CALLS = 5;
export const QR_COLD_RATIO_SOLO_MIN_CALLS = 3;
export const QR_COLD_RATIO_5H_MIN_COST_USD = 0.15;
export const QR_COLD_RATIO_WK_MIN_COST_USD = 0.25;
const QR_DENSITY_MIN_TOKENS = 10_000;
const QR_DENSITY_MIN_COST_USD = 0.05;
export const QR_MAX_EVENT_LOG = 500;
export const QR_PERSIST_MIN_INTERVAL_MS = 30_000;
export const QR_STATE_SCHEMA_VERSION = 2;

export function qrEmptyBucketOutput() {
  return { reservedPct: 0, reservedLeaseCount: 0, reservedExpiresAtMs: null, externalUsedPct: 0, safetyReviewUsedPct: 0 };
}

export function qrCreateEmptyBucketState() {
  return {
    planTier: '', resetTimeMs: 0, lastQuotaTs: 0, lastOfficialUsedPct: null,
    lastCycleCostUsd: 0, lastCycleCalls: 0, lastPricedTokens: 0, lastModelCostsUsd: {}, lastUnpricedCalls: 0,
    usdPerMTok: null, priorUsdPerMTok: null, modelUsdPerMTok: {}, priorModelUsdPerMTok: {},
    slopeSamples: [], pendingCostUsd: 0, pendingCostAtMs: 0, pendingCostSinceMs: 0, pendingModelCostsUsd: {},
    ratePctPerUsd: null, rateSamples: 0, rateWindow: [], rateOutlierSide: 0, rateOutlierBuf: [],
    modelRates: {}, pendingRecalibration: null, lastRealResetAtMs: 0,
    activeLeases: [], pendingDrop: null, lastBounceAtMs: 0, lastRefundAtMs: 0, lastRefundPct: 0, lastRefundHighWaterPct: 0,
    hasExternalUsage: false, lastExternalUsageAtMs: 0, externalUsedPct: 0, externalEvents: 0,
    safetyReviewUsedPct: 0, safetyReviewEvents: 0, lastSafetyReviewAtMs: 0, lastAttributedSafetyEventMs: 0,
    idleUnexplainedAccumPct: 0, carryOverCostUsd: 0, carryOverAtMs: 0, carryOverModelCostsUsd: {},
    recentAbsorbedLagPct: 0, lastAbsorbedLagAtMs: 0, lastAbsorbedLeaseMeta: null,
    expiredLeaseBufferPct: 0, expiredLeaseAtMs: 0, cleanLiveResetAtMs: 0, lastPureRayTick: null, raySeg: null,
  };
}

export function qrClamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function qrRound1(val) {
  return Math.round(val * 10) / 10;
}

export function qrClampRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return qrClamp(rate, 0.005, 50);
}

export function qrClampUsdPerMTok(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return null;
  return qrClamp(num, 0.02, 500);
}

function qrBlendUsdPerMTok(prevDensity, costUsd, pricedTokens) {
  const prev = qrClampUsdPerMTok(prevDensity);
  const safeCost = Number(costUsd) || 0;
  const safeTokens = Number(pricedTokens) || 0;
  if (safeTokens < QR_DENSITY_MIN_TOKENS || safeCost < QR_DENSITY_MIN_COST_USD) return prev;
  const curr = qrClampUsdPerMTok(safeCost / (safeTokens / 1_000_000));
  if (curr === null) return prev;
  if (prev === null) return curr;
  const w = safeCost / (safeCost + 1.0);
  return qrClampUsdPerMTok(prev * (1 - w) + curr * w);
}

export function qrDeriveEqFullTokens(rawEqFullUsd, usdPerMTok) {
  const usd = Number(rawEqFullUsd);
  const density = qrClampUsdPerMTok(usdPerMTok);
  if (!Number.isFinite(usd) || usd <= 0 || density === null) return null;
  const tok = Math.round((usd / density) * 1_000_000);
  return Number.isFinite(tok) && tok > 0 ? tok : null;
}

export function qrComputeTheilSenSlope(samples) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  if (samples.length === 2) {
    const du = samples[1].u - samples[0].u;
    const dc = samples[1].c - samples[0].c;
    return dc >= 0.05 && du > 0 ? qrClampRate(du / dc) : null;
  }
  const slopes = [];
  for (let i = 0; i < samples.length - 1; i += 1) {
    for (let j = i + 1; j < samples.length; j += 1) {
      const du = samples[j].u - samples[i].u;
      const dc = samples[j].c - samples[i].c;
      if (dc >= 0.05 && du > 0) {
        const s = qrClampRate(du / dc);
        if (s !== null) slopes.push(s);
      }
    }
  }
  return slopes.length > 0 ? qrClampRate(qrComputeMedian(slopes)) : null;
}

export function qrSanitizeSlopeSamples(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let i = 0; i < raw.length && out.length < QR_MAX_SLOPE_SAMPLES; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const u = Number(item.u);
    const c = Number(item.c);
    const n = Math.floor(Number(item.n) || 0);
    const unp = Math.max(0, Math.floor(Number(item.unp) || 0));
    if (!Number.isFinite(u) || u < 0 || !Number.isFinite(c) || c < 0 || n < 0) continue;
    out.push({ u: qrClamp(u, 0, 100), c, n, ...(unp > 0 ? { unp } : {}) });
  }
  return out;
}

export function qrSanitizeModelTokens(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = String(k || '').trim();
    const num = Math.floor(Number(v) || 0);
    if (cleanKey && Number.isFinite(num) && num > 0) out[cleanKey] = num;
  }
  return out;
}

export function qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens) {
  if (!st || typeof st !== 'object') return;
  const nextPoolDensity = qrBlendUsdPerMTok(st.priorUsdPerMTok, safeCost, safePricedTokens);
  if (nextPoolDensity !== null) st.usdPerMTok = nextPoolDensity;
  const priorModels = st.priorModelUsdPerMTok && typeof st.priorModelUsdPerMTok === 'object' ? st.priorModelUsdPerMTok : {};
  const nextModels = { ...priorModels };
  if (safeModelCosts && safeModelTokens) {
    for (const [mKey, mCost] of Object.entries(safeModelCosts)) {
      const mTok = Number(safeModelTokens[mKey]) || 0;
      const blended = qrBlendUsdPerMTok(priorModels[mKey] ?? null, mCost, mTok);
      if (blended !== null) nextModels[mKey] = +blended.toFixed(4);
    }
  }
  st.modelUsdPerMTok = Object.fromEntries(Object.entries(nextModels).slice(-QR_MAX_MODELS_PER_BUCKET));
}

export function qrComputeNetLocalUsedPct(st, officialUsedPct) {
  const safeOfficial = qrClamp(Number(officialUsedPct) || 0, 0, 100);
  if (!st || typeof st !== 'object') return safeOfficial;
  const leaseSum = qrSumLeases(st.activeLeases || [], { includeTentative: true });
  const extPct = Math.max(0, Number(st.externalUsedPct) || 0);
  const safetyPct = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
  return Math.max(0, safeOfficial - leaseSum - extPct - safetyPct);
}

export function qrSanitizeModelDensities(raw, { preserveRate = true } = {}) {
  const out = {};
  if (!preserveRate || !raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw).slice(-QR_MAX_MODELS_PER_BUCKET)) {
    const cleanKey = String(k || '').trim();
    const clamped = qrClampUsdPerMTok(v);
    if (cleanKey && clamped !== null) out[cleanKey] = +clamped.toFixed(4);
  }
  return out;
}

export function qrResetSlopeAnchor(st, netUsedPct, safeCost, safeCalls, safeUnpriced = 0) {
  if (!st || typeof st !== 'object') return;
  const calls = Math.max(0, Math.floor(Number(safeCalls) || 0));
  const unp = Math.max(0, Math.floor(Number(safeUnpriced) || 0));
  const u = qrClamp(Number(netUsedPct) || 0, 0, 100);
  const c = Math.max(0, Number(safeCost) || 0);
  st.slopeSamples = [{ u: +u.toFixed(4), c: +c.toFixed(6), n: calls, ...(unp > 0 ? { unp } : {}) }];
}

export function qrUpdateSlopeSamples(st, netUsedPct, safeCost, safeCalls, safeUnpriced = 0) {
  if (!st || st.pendingDrop !== null) return;
  const calls = Math.max(0, Math.floor(Number(safeCalls) || 0));
  const unp = Math.max(0, Math.floor(Number(safeUnpriced) || 0));
  const u = qrClamp(Number(netUsedPct) || 0, 0, 100);
  const c = Math.max(0, Number(safeCost) || 0);
  const arr = Array.isArray(st.slopeSamples) ? st.slopeSamples : (st.slopeSamples = []);
  if (arr.length === 0) {
    arr.push({ u: +u.toFixed(4), c: +c.toFixed(6), n: calls, ...(unp > 0 ? { unp } : {}) });
    return;
  }
  const last = arr[arr.length - 1];
  const lastUnp = Math.max(0, Math.floor(Number(last.unp) || 0));
  if (u < last.u - 0.15 || c < last.c - 1e-4 || calls < last.n || unp !== lastUnp) {
    st.slopeSamples = [{ u: +u.toFixed(4), c: +c.toFixed(6), n: calls, ...(unp > 0 ? { unp } : {}) }];
    return;
  }
  const du = u - last.u;
  const dc = c - last.c;
  const dn = calls - last.n;
  if (dn > 0 && ((du >= QR_SLOPE_MIN_DELTA_PCT && dc >= 0.02) || (dc >= QR_SLOPE_MIN_DELTA_COST_USD && du > 1e-3))) {
    arr.push({ u: +u.toFixed(4), c: +c.toFixed(6), n: calls, ...(unp > 0 ? { unp } : {}) });
    if (arr.length > QR_MAX_SLOPE_SAMPLES) {
      arr.splice(1, arr.length - QR_MAX_SLOPE_SAMPLES);
    }
  }
}

export function qrResolveExactUsedPct(poolObj, win) {
  const rawFrac = win === 'weekly' ? poolObj?.weeklyRemainingFraction : poolObj?.remainingFraction;
  if (rawFrac !== undefined && rawFrac !== null && Number.isFinite(Number(rawFrac))) {
    return qrClamp((1 - qrClamp(Number(rawFrac), 0, 1)) * 100, 0, 100);
  }
  const rawUsed = win === 'weekly' ? poolObj?.weeklyUsedPct : poolObj?.usedPct;
  if (rawUsed !== undefined && rawUsed !== null && Number.isFinite(Number(rawUsed))) {
    return qrClamp(Number(rawUsed), 0, 100);
  }
  return null;
}

export function qrSumLeases(leases, { includeTentative = true } = {}) {
  let sum = 0;
  for (let i = 0; i < leases.length; i += 1) {
    if (!includeTentative && leases[i]?.tentative) continue;
    sum += Math.max(0, Number(leases[i]?.remainingPct) || 0);
  }
  return sum;
}

export function qrConfirmAllLeases(leases) {
  let promoted = false;
  for (let i = 0; i < leases.length; i += 1) {
    if (leases[i].tentative) {
      leases[i].tentative = false;
      promoted = true;
    }
    leases[i].confirmed = true;
    leases[i].unabsorbedNormalSteps = 0;
    leases[i].unabsorbedExpectedPct = 0;
  }
  return promoted;
}

export function qrConsumeLeasesFifo(
  leases,
  amountPct,
  { nowMs = 0, promoteConsumed = false, markLagPromoted = false } = {}
) {
  let left = Math.max(0, Number(amountPct) || 0);
  if (left <= 0 || leases.length === 0) return 0;
  let consumed = 0;
  for (let i = 0; i < leases.length && left > 1e-6; i += 1) {
    const lease = leases[i];
    const cur = Math.max(0, Number(lease.remainingPct) || 0);
    const take = Math.min(cur, left);
    if (take > 1e-6) {
      lease.remainingPct = cur - take;
      if (nowMs > 0) lease.lastTouchedMs = nowMs;
      if (promoteConsumed && take >= 0.02) {
        if (markLagPromoted && !lease.confirmed) {
          lease.promotedByLagAtMs = nowMs;
          lease.wasTentativeBeforeLag = Boolean(lease.tentative);
        } else if (!markLagPromoted) {
          delete lease.promotedByLagAtMs;
          delete lease.wasTentativeBeforeLag;
        }
        lease.tentative = false;
        lease.confirmed = true;
        lease.unabsorbedNormalSteps = 0;
        lease.unabsorbedExpectedPct = 0;
      }
      left -= take;
      consumed += take;
    }
  }
  for (let i = leases.length - 1; i >= 0; i -= 1) {
    if (leases[i].remainingPct <= 1e-4) leases.splice(i, 1);
  }
  return consumed;
}

export function qrComputeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 外部近期活跃期的抗并发紧致下平台簇费率估计：
 * 先剥离左尾半步孤立点，若下半区存在至少 `max(2, ceil(0.3 * N))` 个相对跨度 `<= 6%` 的底板簇则取簇中位数，否则回退 `P50`。
 */
export function qrComputeTightLowerClusterRate(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (values.length < 6) return qrComputeMedian(values);
  const sorted = values.slice().sort((a, b) => a - b);
  const med = qrComputeMedian(sorted);
  if (med === null || med <= 0) return med;
  let startIdx = 0;
  while (
    startIdx < sorted.length - 2 &&
    sorted[startIdx] < med * 0.85 &&
    sorted[startIdx] > 0 &&
    sorted[startIdx + 1] / sorted[startIdx] > 1.08
  ) {
    startIdx += 1;
  }
  const trimmed = sorted.slice(startIdx);
  const minCluster = Math.max(2, Math.ceil(sorted.length * 0.3));
  if (trimmed.length < minCluster) return med;
  for (let j = 0; j <= trimmed.length - minCluster; j += 1) {
    const floorVal = trimmed[j];
    if (floorVal <= 0 || floorVal > med) break;
    const capVal = floorVal * 1.06;
    if (trimmed[j + minCluster - 1] <= capVal) {
      let endIdx = j + minCluster;
      while (endIdx < trimmed.length && trimmed[endIdx] <= capVal) endIdx += 1;
      return qrComputeMedian(trimmed.slice(j, endIdx));
    }
  }
  return med;
}

export function qrRecordRateSample(state, sampleRate, { blockUpwardDriftReset = false, useLowerCluster = false } = {}) {
  const clamped = qrClampRate(sampleRate);
  if (clamped === null) return false;
  const win = Array.isArray(state.rateWindow) ? state.rateWindow : (state.rateWindow = []);
  if (win.length >= 4) {
    const med = useLowerCluster ? qrComputeTightLowerClusterRate(win) : qrComputeMedian(win);
    const lowBound = med * QR_RATE_OUTLIER_MIN_RATIO;
    const highBound = med * QR_RATE_OUTLIER_MAX_RATIO;
    if (clamped < lowBound || clamped > highBound) {
      const side = clamped > highBound ? 1 : -1;
      if (blockUpwardDriftReset && side === 1) return false;
      if (state.rateOutlierSide !== side) {
        state.rateOutlierSide = side;
        state.rateOutlierBuf = [clamped];
      } else {
        state.rateOutlierBuf.push(clamped);
      }
      if (state.rateOutlierBuf.length >= QR_RATE_DRIFT_STREAK) {
        state.rateWindow = state.rateOutlierBuf.slice(-QR_RATE_WINDOW_SIZE);
        state.rateOutlierSide = 0;
        state.rateOutlierBuf = [];
        state.ratePctPerUsd = qrClampRate(qrComputeMedian(state.rateWindow));
        state.rateSamples = state.rateWindow.length;
        return true;
      }
      return false;
    }
  }
  state.rateOutlierSide = 0;
  state.rateOutlierBuf = [];
  win.push(clamped);
  if (win.length > QR_RATE_WINDOW_SIZE) win.splice(0, win.length - QR_RATE_WINDOW_SIZE);
  const agg = useLowerCluster ? qrComputeTightLowerClusterRate(win) : qrComputeMedian(win);
  state.ratePctPerUsd = qrClampRate(agg);
  state.rateSamples += 1;
  return true;
}

export function qrResolveEffectiveRate(state, officialUsedPct, cycleCostUsd) {
  if (state.ratePctPerUsd !== null && Number.isFinite(state.ratePctPerUsd)) return state.ratePctPerUsd;
  if (!state.hasExternalUsage && (state.lastUnpricedCalls || 0) === 0 && cycleCostUsd >= 0.5 && officialUsedPct >= 0.3) {
    return qrClampRate(officialUsedPct / cycleCostUsd);
  }
  return null;
}

export function qrPruneExpiredLeases(state, nowMs) {
  if (state.activeLeases.length === 0) {
    return { prunedCount: 0, expiredTentativePct: 0, latestTentativeCreatedAtMs: 0, expiredConfirmedPct: 0 };
  }
  const pd = state.pendingDrop;
  const freezeForPendingRefund = Boolean(
    pd &&
      Number(pd.dropPct) >= QR_PENDING_DROP_SIGNIFICANT_PCT &&
      Number(pd.droppedAtMs) > 0 &&
      nowMs >= pd.droppedAtMs &&
      nowMs - pd.droppedAtMs <= QR_REFUND_CONFIRM_WINDOW_MS + 60_000
  );
  let prunedCount = 0;
  let expiredTentativePct = 0;
  let latestTentativeCreatedAtMs = 0;
  let expiredConfirmedPct = 0;
  for (let i = state.activeLeases.length - 1; i >= 0; i -= 1) {
    const lease = state.activeLeases[i];
    const lastActiveMs = lease.lastTouchedMs || lease.createdAtMs || 0;
    const createdMs = Math.max(0, Number(lease.createdAtMs) || 0);
    const rem = Math.max(0, Number(lease.remainingPct) || 0);
    const initAmt = Math.max(rem, Number(lease.amountPct) || rem);
    const tentativeExpired =
      !freezeForPendingRefund &&
      Boolean(lease.tentative) &&
      createdMs > 0 &&
      nowMs - createdMs >= QR_TENTATIVE_LEASE_TTL_MS;
    const idleExpired = !freezeForPendingRefund && lastActiveMs > 0 && nowMs - lastActiveMs >= QR_LEASE_IDLE_EXPIRY_MS;
    const unconsumedTtlExpired =
      !freezeForPendingRefund &&
      createdMs > 0 &&
      nowMs - createdMs >= QR_LEASE_IDLE_EXPIRY_MS &&
      rem >= initAmt * 0.9;
    const maxAgeExpired = nowMs - createdMs >= QR_LEASE_MAX_AGE_MS;
    if (tentativeExpired || idleExpired || unconsumedTtlExpired || maxAgeExpired) {
      const treatAsSharedExternalCandidate =
        Boolean(lease.tentative) ||
        (Boolean(state.hasExternalUsage) && !lease.fromZeroCostRayAdvance && !lease.bootstrapCandidate);
      if (treatAsSharedExternalCandidate && rem > 0) {
        expiredTentativePct += rem;
        if (createdMs > latestTentativeCreatedAtMs) latestTentativeCreatedAtMs = createdMs;
      } else if (!lease.fromZeroCostRayAdvance && !lease.bootstrapCandidate && rem > 0) {
        expiredConfirmedPct += rem;
      }
      state.activeLeases.splice(i, 1);
      prunedCount += 1;
    }
  }
  return { prunedCount, expiredTentativePct, latestTentativeCreatedAtMs, expiredConfirmedPct };
}

export function qrResolveActiveExpiredLeaseBuffer(state, nowMs) {
  const buf = Number(state?.expiredLeaseBufferPct) || 0;
  const atMs = Number(state?.expiredLeaseAtMs) || 0;
  if (buf <= 1e-4 || atMs <= 0 || nowMs < atMs || nowMs - atMs > QR_EXPIRED_LEASE_BUFFER_TTL_MS) return 0;
  return buf;
}

export function qrRecordExpiredConfirmedLeaseBuffer(state, expiredConfirmedPct, nowMs) {
  if (!state || !(expiredConfirmedPct > 0)) return;
  state.expiredLeaseBufferPct = qrResolveActiveExpiredLeaseBuffer(state, nowMs) + expiredConfirmedPct;
  state.expiredLeaseAtMs = nowMs;
}

export function qrFormatOutput(state, officialUsedPct, syntheticModelRates = null) {
  const safeOfficial = qrClamp(Number(officialUsedPct) || 0, 0, 100);
  const roundedOfficial = qrRound1(safeOfficial);
  const rawSum = qrSumLeases(state.activeLeases, { includeTentative: false });
  let dropOffset = 0;
  if (state.pendingDrop && Number.isFinite(state.pendingDrop.preDropUsedPct)) {
    const unsettledUsd = Number(state.pendingCostUsd) > 0 ? Math.max(0, Number(state.pendingCostUsd) || 0) : 0;
    const settledCycleCost = Math.max(0, Number(state.lastCycleCostUsd || 0) - unsettledUsd);
    const costSinceDrop = Math.max(0, settledCycleCost - Number(state.pendingDrop.preDropCostUsd || 0));
    let expectedSinceDrop = 0;
    if (state.ratePctPerUsd && costSinceDrop > 1e-6) {
      const preModels = state.pendingDrop.preDropModelCostsUsd;
      const curModels = state.lastModelCostsUsd;
      if (preModels && curModels && typeof preModels === 'object' && typeof curModels === 'object' && Object.keys(curModels).length > 0) {
        const deltaModels = {};
        for (const [mKey, curVal] of Object.entries(curModels)) {
          const pendingM = Number(state.pendingModelCostsUsd?.[mKey]) || 0;
          const settledVal = Math.max(0, (Number(curVal) || 0) - pendingM);
          const diff = settledVal - (Number(preModels[mKey]) || 0);
          if (diff > 1e-6) deltaModels[mKey] = diff;
        }
        expectedSinceDrop = qrEstimateModelWeightedPct(state, deltaModels, costSinceDrop, state.ratePctPerUsd, syntheticModelRates);
      } else {
        expectedSinceDrop = costSinceDrop * state.ratePctPerUsd;
      }
    }
    dropOffset = Math.max(0, state.pendingDrop.preDropUsedPct + expectedSinceDrop - safeOfficial);
  }
  const rawReserved = Math.max(0, rawSum - dropOffset);
  const hasVisibleReserved = rawReserved >= QR_MIN_DISPLAY_RESERVED_PCT && roundedOfficial >= 0.1;
  const reservedPct = hasVisibleReserved ? qrClamp(qrRound1(rawReserved), 0, roundedOfficial) : 0;

  let earliestExpiresAtMs = null;
  let visibleCount = 0;
  if (hasVisibleReserved) {
    for (let i = 0; i < state.activeLeases.length; i += 1) {
      if (state.activeLeases[i]?.tentative) continue;
      visibleCount += 1;
      const exp = (state.activeLeases[i].lastTouchedMs || state.activeLeases[i].createdAtMs || 0) + QR_LEASE_TTL_MS;
      if (exp > 0 && (earliestExpiresAtMs === null || exp < earliestExpiresAtMs)) earliestExpiresAtMs = exp;
    }
  }

  const maxSafetyRaw = Math.max(0, safeOfficial - (hasVisibleReserved ? rawReserved : 0));
  const rawSafety = qrClamp(Number(state.safetyReviewUsedPct) || 0, 0, maxSafetyRaw);
  const maxSafetyRounded = Math.max(0, qrRound1(roundedOfficial - reservedPct));
  const safetyReviewUsedPct = rawSafety >= QR_MIN_DISPLAY_RESERVED_PCT ? qrClamp(qrRound1(rawSafety), 0, maxSafetyRounded) : 0;

  const maxExtRaw = Math.max(0, maxSafetyRaw - rawSafety);
  const rawExternal = qrClamp(Number(state.externalUsedPct) || 0, 0, maxExtRaw);
  const maxExtRounded = Math.max(0, qrRound1(roundedOfficial - reservedPct - safetyReviewUsedPct));
  const externalUsedPct = rawExternal >= QR_MIN_DISPLAY_RESERVED_PCT ? qrClamp(qrRound1(rawExternal), 0, maxExtRounded) : 0;

  return {
    reservedPct,
    reservedLeaseCount: hasVisibleReserved ? visibleCount : 0,
    reservedExpiresAtMs: hasVisibleReserved ? earliestExpiresAtMs : null,
    externalUsedPct,
    safetyReviewUsedPct,
  };
}

export function qrSanitizePersistedLeases(rawLeases) {
  if (!Array.isArray(rawLeases)) return [];
  const out = [];
  for (let i = 0; i < rawLeases.length && out.length < QR_MAX_ACTIVE_LEASES; i += 1) {
    const item = rawLeases[i];
    if (!item || typeof item !== 'object') continue;
    const rem = Number(item.remainingPct);
    const amt = Number(item.amountPct);
    const createdAtMs = Number(item.createdAtMs) || 0;
    const lastTouchedMs = Number(item.lastTouchedMs) || createdAtMs;
    if (!Number.isFinite(rem) || rem <= 1e-4) continue;
    out.push({
      amountPct: Number.isFinite(amt) && amt > 0 ? amt : rem,
      remainingPct: rem,
      createdAtMs,
      lastTouchedMs,
      sessionCount: Math.max(1, Number(item.sessionCount) || 1),
      confirmed: item.confirmed !== false,
      tentative: item.tentative === true,
      ...(item.fromZeroCostRayAdvance === true ? { fromZeroCostRayAdvance: true } : {}),
      ...(item.bootstrapCandidate === true ? { bootstrapCandidate: true } : {}),
      unabsorbedNormalSteps: Math.max(0, Math.floor(Number(item.unabsorbedNormalSteps) || 0)),
      unabsorbedExpectedPct: Math.max(0, Number(item.unabsorbedExpectedPct) || 0),
    });
  }
  return out;
}

export function qrSanitizePersistedPendingDrop(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const preDropUsedPct = Number(raw.preDropUsedPct);
  const lowestUsedPct = Number(raw.lowestUsedPct);
  const dropPct = Number(raw.dropPct);
  const droppedAtMs = Number(raw.droppedAtMs) || 0;
  if (!Number.isFinite(preDropUsedPct) || !Number.isFinite(lowestUsedPct) || !Number.isFinite(dropPct) || dropPct <= 0 || droppedAtMs <= 0) {
    return null;
  }
  const preDropModelCostsUsd = qrSanitizeModelCosts(raw.preDropModelCostsUsd);
  const siblingPreDropUsedPct = Number(raw.siblingPreDropUsedPct);
  return {
    preDropUsedPct: qrClamp(preDropUsedPct, 0, 100),
    preDropCostUsd: Math.max(0, Number(raw.preDropCostUsd) || 0),
    ...(Object.keys(preDropModelCostsUsd).length > 0 ? { preDropModelCostsUsd } : {}),
    ...(Number.isFinite(siblingPreDropUsedPct) ? { siblingPreDropUsedPct: qrClamp(siblingPreDropUsedPct, 0, 100) } : {}),
    dropPct: qrClamp(dropPct, 0, 100),
    droppedAtMs,
    lowSamples: Math.max(1, Math.floor(Number(raw.lowSamples) || 1)),
    lowestUsedPct: qrClamp(lowestUsedPct, 0, 100),
  };
}

export function qrSanitizeModelCosts(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = String(k || '').trim();
    const num = Number(v);
    if (cleanKey && Number.isFinite(num) && num > 0) out[cleanKey] = num;
  }
  return out;
}

export function qrAddCostMapInto(target, addition, scale = 1) {
  if (!target || !addition || typeof addition !== 'object' || !(scale > 0)) return target;
  for (const [mKey, val] of Object.entries(addition)) {
    const added = (Number(val) || 0) * scale;
    if (Number.isFinite(added) && added > 1e-6) {
      target[mKey] = (target[mKey] || 0) + added;
    }
  }
  return target;
}

export function qrExtractModelDeltaInfo(prevSt, safeCost, safeModelCosts) {
  const prevModels = prevSt?.lastModelCostsUsd && typeof prevSt.lastModelCostsUsd === 'object' ? prevSt.lastModelCostsUsd : {};
  const prevCost = Number(prevSt?.lastCycleCostUsd) || 0;
  const rawDeltaCost = Math.max(0, (Number(safeCost) || 0) - prevCost);
  const hasBaseline = prevCost <= 1e-6 || Object.keys(prevModels).length > 0;
  const deltaModels = {};
  let totalModelDelta = 0;
  let dominantKey = '';
  let dominantDelta = 0;
  if (hasBaseline && safeModelCosts && typeof safeModelCosts === 'object') {
    for (const [mKey, curVal] of Object.entries(safeModelCosts)) {
      const d = (Number(curVal) || 0) - (Number(prevModels[mKey]) || 0);
      if (d > 1e-6) {
        deltaModels[mKey] = d;
        totalModelDelta += d;
        if (d > dominantDelta) {
          dominantDelta = d;
          dominantKey = mKey;
        }
      }
    }
  }
  const matchesTotal = totalModelDelta > 0 && totalModelDelta <= rawDeltaCost * 1.15 + 0.01;
  const isPureSingleModel = Boolean(
    hasBaseline && matchesTotal && dominantKey &&
      dominantDelta / totalModelDelta >= QR_MODEL_SINGLE_DOMINANCE_RATIO && dominantDelta >= 0.04
  );
  return { rawDeltaCost, prevModels, hasBaseline, deltaModels, totalModelDelta, dominantKey, dominantDelta, isPureSingleModel };
}

export function qrResolveBucketEffectiveDeltaCost(st, cycleCostUsd, nowMs) {
  const rawDeltaCost = Math.max(0, Math.max(0, Number(cycleCostUsd) || 0) - (Number(st?.lastCycleCostUsd) || 0));
  const pendingValid = Boolean(st && st.pendingCostUsd > 0 && nowMs - st.pendingCostAtMs <= QR_PENDING_COST_TTL_MS);
  const carryValid = Boolean(
    st && !st.pendingRecalibration && Number(st.carryOverCostUsd) > 0 &&
      nowMs - (Number(st.carryOverAtMs) || 0) <= QR_CARRY_OVER_COST_TTL_MS
  );
  return rawDeltaCost + (pendingValid ? st.pendingCostUsd : 0) + (carryValid ? Number(st.carryOverCostUsd) || 0 : 0);
}

export function qrAreStepModelsCalibrated(st, deltaModelCosts, syntheticModelRates = null) {
  if (!st || st.ratePctPerUsd === null) return false;
  const entries = deltaModelCosts && typeof deltaModelCosts === 'object' ? Object.entries(deltaModelCosts) : [];
  if (entries.length === 0) {
    return Array.isArray(st.rateWindow) && st.rateWindow.length >= QR_MODEL_RATE_MIN_UI_SAMPLES;
  }
  let calibratedUsd = 0;
  let totalUsd = 0;
  for (const [mKey, mUsd] of entries) {
    if (!(mUsd > 0)) continue;
    totalUsd += mUsd;
    const mr = st.modelRates?.[mKey];
    const synR = syntheticModelRates?.[mKey];
    if ((mr && mr.rateSamples >= 2 && mr.ratePctPerUsd > 0) || (Number.isFinite(synR) && synR > 0)) {
      calibratedUsd += mUsd;
    }
  }
  return totalUsd > 0 && calibratedUsd / totalUsd >= 0.85;
}

export function qrSanitizePersistedModelRates(raw, { preserveRate = true } = {}) {
  const out = {};
  if (!preserveRate || !raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw).slice(-QR_MAX_MODELS_PER_BUCKET)) {
    const cleanKey = String(k || '').trim();
    if (!cleanKey || !v || typeof v !== 'object') continue;
    const rw = Array.isArray(v.rateWindow)
      ? v.rateWindow.map((n) => qrClampRate(Number(n))).filter((n) => n !== null).slice(-QR_RATE_WINDOW_SIZE)
      : [];
    const r = rw.length > 0
      ? qrClampRate(qrComputeMedian(rw))
      : v.ratePctPerUsd !== undefined && v.ratePctPerUsd !== null ? qrClampRate(Number(v.ratePctPerUsd)) : null;
    if (r === null) continue;
    out[cleanKey] = {
      ratePctPerUsd: r,
      rateSamples: Math.max(rw.length, Math.floor(Number(v.rateSamples) || 0)),
      rateWindow: rw,
      rateOutlierSide: 0,
      rateOutlierBuf: [],
      lastSeenMs: Math.max(0, Number(v.lastSeenMs) || 0),
    };
  }
  return out;
}

export function qrGetOrCreateModelRate(st, modelKey, nowMs = Date.now()) {
  const map = st.modelRates && typeof st.modelRates === 'object' ? st.modelRates : (st.modelRates = {});
  if (map[modelKey]) return map[modelKey];
  const keys = Object.keys(map);
  if (keys.length >= QR_MAX_MODELS_PER_BUCKET) {
    let oldestKey = keys[0];
    let oldestMs = Number(map[oldestKey]?.lastSeenMs || 0);
    for (let i = 1; i < keys.length; i += 1) {
      const candidateMs = Number(map[keys[i]]?.lastSeenMs || 0);
      if (candidateMs < oldestMs) {
        oldestMs = candidateMs;
        oldestKey = keys[i];
      }
    }
    if (oldestKey) delete map[oldestKey];
  }
  const entry = { ratePctPerUsd: null, rateSamples: 0, rateWindow: [], rateOutlierSide: 0, rateOutlierBuf: [], lastSeenMs: nowMs };
  map[modelKey] = entry;
  return entry;
}

export function qrEstimateModelWeightedPct(st, deltaModelCosts, totalDeltaCostUsd, fallbackRate, syntheticModelRates = null) {
  if (fallbackRate === null || totalDeltaCostUsd <= 0) return 0;
  const modelRates = st?.modelRates;
  const synRates = syntheticModelRates && typeof syntheticModelRates === 'object' ? syntheticModelRates : null;
  if (!deltaModelCosts || (!modelRates && !synRates)) return totalDeltaCostUsd * fallbackRate;
  const entries = Object.entries(deltaModelCosts);
  if (entries.length === 0) return totalDeltaCostUsd * fallbackRate;
  let attributedCost = 0;
  let weightedPct = 0;
  let usedPerModel = false;
  for (const [mKey, costDelta] of entries) {
    if (!Number.isFinite(costDelta) || costDelta <= 0) continue;
    attributedCost += costDelta;
    const mr = modelRates?.[mKey];
    const synRate = synRates ? Number(synRates[mKey]) : NaN;
    if (mr && mr.rateSamples >= 2 && Number.isFinite(mr.ratePctPerUsd) && mr.ratePctPerUsd > 0) {
      weightedPct += costDelta * mr.ratePctPerUsd;
      usedPerModel = true;
    } else if (Number.isFinite(synRate) && synRate > 0) {
      weightedPct += costDelta * synRate;
      usedPerModel = true;
    } else {
      weightedPct += costDelta * fallbackRate;
    }
  }
  if (!usedPerModel || attributedCost <= 0) return totalDeltaCostUsd * fallbackRate;
  return weightedPct + Math.max(0, totalDeltaCostUsd - attributedCost) * fallbackRate;
}

export function qrResolveIdleExternalThreshold(win) {
  if (win === '5h') return QR_EXTERNAL_MIN_IDLE_5H_DELTA_PCT;
  if (win === 'weekly') return QR_EXTERNAL_MIN_IDLE_WK_DELTA_PCT;
  return QR_EXTERNAL_MIN_IDLE_DELTA_PCT;
}

export function qrResolveAdaptiveIdleExternalThreshold(win, baseRate = 0, { rayCorroborated = false, externalActiveRecently = false } = {}) {
  const defaultPct = qrResolveIdleExternalThreshold(win);
  const safeBase = Number(baseRate) || 0;
  if (safeBase > 0 && (rayCorroborated || externalActiveRecently)) {
    const minNoiseFloor = win === 'weekly' ? 0.02 : QR_MIN_DISPLAY_RESERVED_PCT;
    return qrClamp(QR_EXTERNAL_IDLE_USD_EQUIV * safeBase, minNoiseFloor, defaultPct);
  }
  return defaultPct;
}

export function qrResolveLocalCoverTolerance(localExpectedPct) {
  return Math.max(QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT, Math.max(0, Number(localExpectedPct) || 0) * QR_EXTERNAL_LOCAL_COVER_RATIO);
}

export function qrResolveSoloDriftTolerance(localExpectedPct) {
  return Math.max(QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT, Math.max(0, Number(localExpectedPct) || 0) * QR_EXTERNAL_SOLO_DRIFT_RATIO);
}

export function qrClearBucketExternalUsage(st) {
  if (!st || typeof st !== 'object') return false;
  let mutated = false;
  if (st.hasExternalUsage) { st.hasExternalUsage = false; mutated = true; }
  if ((Number(st.externalUsedPct) || 0) !== 0) { st.externalUsedPct = 0; mutated = true; }
  if ((Number(st.lastExternalUsageAtMs) || 0) !== 0) { st.lastExternalUsageAtMs = 0; mutated = true; }
  if ((Number(st.externalEvents) || 0) !== 0) { st.externalEvents = 0; mutated = true; }
  if ((Number(st.idleUnexplainedAccumPct) || 0) !== 0) { st.idleUnexplainedAccumPct = 0; mutated = true; }
  if (Array.isArray(st.activeLeases)) {
    for (let i = 0; i < st.activeLeases.length; i += 1) {
      if (st.activeLeases[i]?.tentative) {
        st.activeLeases[i].tentative = false;
        mutated = true;
      }
    }
  }
  return mutated;
}

export function qrDetectBucketReset(st, safeUsed, safeResetMs, win = '') {
  const resetShifted = Boolean(safeResetMs > 0 && st.resetTimeMs > 0 && Math.abs(safeResetMs - st.resetTimeMs) > QR_CYCLE_RESET_SHIFT_MS);
  const rolloverDrop = Boolean(st.lastOfficialUsedPct !== null && st.lastOfficialUsedPct >= 5 && safeUsed < 1);
  let weeklySuddenResetDrop = false;
  if (!resetShifted && !rolloverDrop && win === 'weekly' && st.lastOfficialUsedPct !== null && st.lastOfficialUsedPct >= 15) {
    const activeLeaseSum = qrSumLeases(st.activeLeases || [], { includeTentative: true });
    const dropAmt = st.lastOfficialUsedPct - safeUsed;
    weeklySuddenResetDrop = safeUsed <= st.lastOfficialUsedPct * 0.25 && dropAmt >= Math.max(15, activeLeaseSum * 1.5 + 5);
  }
  return { isReset: resetShifted || rolloverDrop || weeklySuddenResetDrop, resetShifted, rolloverDrop, weeklySuddenResetDrop };
}

export function qrHasCalibratedHistory(st) {
  if (!st || typeof st !== 'object') return false;
  if ((Number(st.rateSamples) || 0) > 0 || (Array.isArray(st.rateWindow) && st.rateWindow.length > 0)) return true;
  return Boolean(st.modelRates && Object.keys(st.modelRates).length > 0);
}

export function qrCreatePendingRecalibration(nowMs = Date.now()) {
  return { startedAtMs: Math.max(0, Number(nowMs) || 0), ratePctPerUsd: null, rateSamples: 0, rateWindow: [], rateOutlierSide: 0, rateOutlierBuf: [], modelRates: {} };
}

export function qrGetPendingRecalSampleCount(recal) {
  if (!recal || typeof recal !== 'object') return 0;
  return Math.max(Array.isArray(recal.rateWindow) ? recal.rateWindow.length : 0, Math.floor(Number(recal.rateSamples) || 0));
}

export function qrIsPendingRecalReady(st, { minSamples = QR_RECAL_MIN_SAMPLES, fallbackSamples = QR_RECAL_SOLO_FALLBACK_SAMPLES } = {}) {
  const recal = st?.pendingRecalibration;
  if (!recal || typeof recal !== 'object') return false;
  const samples = qrGetPendingRecalSampleCount(recal);
  if (samples < minSamples || !Number.isFinite(recal.ratePctPerUsd) || recal.ratePctPerUsd <= 0) return false;
  if (samples >= fallbackSamples) return true;
  const hadUiModel = Object.values(st.modelRates || {}).some(
    (mr) => mr && (Number(mr.rateSamples) || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(mr.ratePctPerUsd)
  );
  if (!hadUiModel) return true;
  return Object.values(recal.modelRates || {}).some(
    (mr) => mr && (Number(mr.rateSamples) || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(mr.ratePctPerUsd)
  );
}

export function qrCommitPendingRecalibration(st) {
  const recal = st?.pendingRecalibration;
  if (!recal || typeof recal !== 'object') return false;
  const nextWindow = Array.isArray(recal.rateWindow) ? recal.rateWindow.slice(-QR_RATE_WINDOW_SIZE) : [];
  const nextRate = nextWindow.length > 0 ? qrClampRate(qrComputeMedian(nextWindow)) : qrClampRate(recal.ratePctPerUsd);
  if (nextRate === null) return false;
  st.rateWindow = nextWindow;
  st.ratePctPerUsd = nextRate;
  st.rateSamples = Math.max(nextWindow.length, Math.floor(Number(recal.rateSamples) || 0));
  st.rateOutlierSide = 0;
  st.rateOutlierBuf = [];
  st.modelRates = recal.modelRates && typeof recal.modelRates === 'object' ? recal.modelRates : {};
  st.pendingRecalibration = null;
  return true;
}

export function qrSanitizePersistedPendingRecalibration(raw, { preserveRate = true } = {}) {
  if (!preserveRate || !raw || typeof raw !== 'object') return null;
  const rateWindow = Array.isArray(raw.rateWindow)
    ? raw.rateWindow.map((v) => qrClampRate(Number(v))).filter((v) => v !== null).slice(-QR_RATE_WINDOW_SIZE)
    : [];
  const ratePctPerUsd = rateWindow.length > 0
    ? qrClampRate(qrComputeMedian(rateWindow))
    : raw.ratePctPerUsd !== undefined && raw.ratePctPerUsd !== null ? qrClampRate(Number(raw.ratePctPerUsd)) : null;
  return {
    startedAtMs: Math.max(0, Number(raw.startedAtMs) || 0),
    ratePctPerUsd,
    rateSamples: Math.max(rateWindow.length, Math.floor(Number(raw.rateSamples) || 0)),
    rateWindow,
    rateOutlierSide: 0,
    rateOutlierBuf: [],
    modelRates: qrSanitizePersistedModelRates(raw.modelRates, { preserveRate: true }),
  };
}

export function qrSerializePendingRecalibration(recal) {
  if (!recal || typeof recal !== 'object') return null;
  const modelRates = {};
  for (const [mKey, mr] of Object.entries(recal.modelRates || {})) {
    if (!mr || mr.ratePctPerUsd === null) continue;
    modelRates[mKey] = {
      ratePctPerUsd: mr.ratePctPerUsd,
      rateSamples: mr.rateSamples,
      rateWindow: mr.rateWindow,
      lastSeenMs: mr.lastSeenMs,
    };
  }
  return {
    startedAtMs: Math.max(0, Number(recal.startedAtMs) || 0),
    ratePctPerUsd: recal.ratePctPerUsd,
    rateSamples: Math.max(0, Math.floor(Number(recal.rateSamples) || 0)),
    rateWindow: Array.isArray(recal.rateWindow) ? recal.rateWindow : [],
    modelRates,
  };
}
