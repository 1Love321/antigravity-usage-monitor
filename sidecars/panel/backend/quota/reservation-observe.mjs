/** @fileoverview 单桶观察阶段：周期基线、退款确认、官方上涨、滞后成本和统一收尾。 */

import {
  QR_ABSORBED_LAG_RECOVER_TTL_MS, QR_CARRY_OVER_COST_TTL_MS, QR_CLEAN_LIVE_RESET_MAX_GAP_MS,
  QR_COLD_START_JUMP_PCT, QR_COLD_START_MAX_COST_USD, QR_CONSUME_LAG_GRACE_MS,
  QR_CONSUME_MIN_SHORTFALL_PCT, QR_CONSUME_SHORTFALL_RATIO, QR_DUAL_PHASE_LAG_MAX_MS,
  QR_EXTERNAL_ACTIVE_WINDOW_MS, QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD, QR_EXTERNAL_BASELINE_USED_PCT,
  QR_EXTERNAL_SCAN_LAG_RECONCILE_MS, QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT, QR_IDLE_CONFIRM_REFUND_MS,
  QR_LEASE_REJECT_SURPLUS_RATIO, QR_LOCAL_ACTIVITY_GRACE_MS, QR_MAX_ACTIVE_LEASES,
  QR_MIN_DISPLAY_RESERVED_PCT, QR_MIN_JUMP_EXCESS_PCT, QR_MODEL_RATE_MIN_UI_SAMPLES, QR_PENDING_COST_TTL_MS,
  QR_PENDING_DROP_GRAY_TIMEOUT_MS, QR_PENDING_DROP_SIGNIFICANT_PCT, QR_RATE_BOUNCE_COOLDOWN_MS,
  QR_RAY_SEG_MAX_BOUNDARY_SHARE, QR_RAY_SEG_MAX_GAP_MS, QR_RAY_SEG_MIN_COST_USD,
  QR_RECAL_MAX_RATE_SHIFT_RATIO, QR_REFUND_CONFIRM_MIN_SAMPLES, QR_REFUND_CONFIRM_WINDOW_MS,
  QR_REFUND_EPSILON_PCT, QR_REPLICA_BOUNCE_MEMORY_MS, QR_SAFETY_MAX_USD_PER_HEAVY_EVENT,
  QR_TENTATIVE_CONCURRENT_LEASE_SHARE_EVICT, QR_TENTATIVE_CONCURRENT_STEPS_EVICT,
  QR_TENTATIVE_MIN_AGE_CONCURRENT_MS, QR_TENTATIVE_MIN_AGE_SOLO_MS, QR_TENTATIVE_NORMAL_PCT_EVICT,
  QR_TENTATIVE_NORMAL_STEPS_EVICT, QR_TENTATIVE_SOLO_LEASE_SHARE_EVICT, QR_UNCONFIRMED_NORMAL_PCT_EVICT,
  QR_UNCONFIRMED_NORMAL_STEPS_EVICT, QR_UNCONFIRMED_RATIO_FLOOR,
  qrAddCostMapInto, qrAreStepModelsCalibrated, qrClamp, qrClampRate, qrClearBucketExternalUsage,
  qrCommitPendingRecalibration, qrComputeNetLocalUsedPct, qrConfirmAllLeases, qrConsumeLeasesFifo,
  qrCreatePendingRecalibration, qrDetectBucketReset, qrEmptyBucketOutput, qrEstimateModelWeightedPct,
  qrExtractModelDeltaInfo, qrFormatOutput, qrGetOrCreateModelRate, qrHasCalibratedHistory,
  qrIsPendingRecalReady, qrPruneExpiredLeases, qrRecordExpiredConfirmedLeaseBuffer, qrRecordRateSample,
  qrRefreshBucketDensities, qrResetSlopeAnchor, qrResolveActiveExpiredLeaseBuffer,
  qrResolveAdaptiveIdleExternalThreshold, qrResolveEffectiveRate, qrSanitizeModelCosts,
  qrSanitizeModelTokens, qrSumLeases, qrUpdateSlopeSamples,
} from './reservation-math.mjs';
import {
  qrComputeBaselineExternalPct, qrComputeCycleUnexplained, qrReconcileExpiredTentativeLeases,
  qrReconcileExternalUsageBound, qrResolveSafetyBillingRate, qrTrimSurplusSharedLeases,
} from './reservation-estimates.mjs';

function qrPushCappedLease(st, lease) {
  st.activeLeases.push(lease);
  if (st.activeLeases.length > QR_MAX_ACTIVE_LEASES) {
    st.activeLeases.splice(0, st.activeLeases.length - QR_MAX_ACTIVE_LEASES);
  }
}

function qrRestoreReversibleAbsorbedLag(st, excessPct, safeSess10m, nowMs) {
  if (!(Number(st.recentAbsorbedLagPct) > 0) || !(Number(st.lastAbsorbedLagAtMs) > 0)) return 0;
  if (nowMs - st.lastAbsorbedLagAtMs > QR_ABSORBED_LAG_RECOVER_TTL_MS || !(excessPct > 1e-4)) return 0;
  const restoreTarget = Math.min(excessPct, Number(st.recentAbsorbedLagPct) || 0);
  if (restoreTarget <= 1e-4) return 0;
  let leftToRestore = restoreTarget;
  for (let i = st.activeLeases.length - 1; i >= 0 && leftToRestore > 1e-6; i -= 1) {
    const l = st.activeLeases[i];
    if (l?.fromZeroCostRayAdvance || l?.bootstrapCandidate) continue;
    const curRem = Math.max(0, Number(l.remainingPct) || 0);
    const room = Math.max(0, Math.max(curRem, Number(l.amountPct) || curRem) - curRem);
    if (room > 1e-6) {
      const add = Math.min(room, leftToRestore);
      l.remainingPct = curRem + add;
      if (l.promotedByLagAtMs > 0 && nowMs - l.promotedByLagAtMs <= QR_ABSORBED_LAG_RECOVER_TTL_MS) {
        l.confirmed = false;
        l.tentative = Boolean(l.wasTentativeBeforeLag);
        delete l.promotedByLagAtMs;
        delete l.wasTentativeBeforeLag;
      }
      leftToRestore -= add;
    }
  }
    if (leftToRestore > 1e-4) {
      const meta = st.lastAbsorbedLeaseMeta;
      const restoreUnconfirmed = Boolean(meta?.lagPromoted);
      qrPushCappedLease(st, {
        amountPct: leftToRestore,
        remainingPct: leftToRestore,
        createdAtMs: Number(meta?.createdAtMs) > 0 ? meta.createdAtMs : nowMs,
        lastTouchedMs: Number(meta?.lastTouchedMs) > 0 ? meta.lastTouchedMs : nowMs,
        sessionCount: Math.max(1, Number(meta?.sessionCount) || safeSess10m || 1),
        confirmed: !restoreUnconfirmed,
        tentative: restoreUnconfirmed ? Boolean(meta?.wasTentative) : false,
        unabsorbedNormalSteps: 0,
        unabsorbedExpectedPct: 0,
      });
    }
  st.recentAbsorbedLagPct = Math.max(0, (Number(st.recentAbsorbedLagPct) || 0) - restoreTarget);
  if (st.recentAbsorbedLagPct < 1e-4) {
    st.recentAbsorbedLagPct = 0;
    st.lastAbsorbedLagAtMs = 0;
  }
  return restoreTarget;
}

function qrTryAttributeTickSafetyReview(
  st, { rate, excessPct, effectiveDeltaCost, deltaOfficial, safeUsed, unmatchedSafetyCount, latestTsMs, logWin, nowMs }
) {
  const rawSafetyExcess = rate !== null ? Math.max(0, excessPct) : effectiveDeltaCost <= QR_COLD_START_MAX_COST_USD ? deltaOfficial : 0;
  if (rawSafetyExcess < QR_MIN_DISPLAY_RESERVED_PCT) return { attributedPct: 0, matchedFully: false };
  const safetyBillingRate = qrResolveSafetyBillingRate(st, rate);
  const maxSafetyTickPct = safetyBillingRate > 0
    ? unmatchedSafetyCount * QR_SAFETY_MAX_USD_PER_HEAVY_EVENT * safetyBillingRate
    : logWin === 'weekly' ? unmatchedSafetyCount * 0.6 : unmatchedSafetyCount * 2.2;
  const attributedPct = Math.min(rawSafetyExcess, maxSafetyTickPct);
  if (attributedPct < QR_MIN_DISPLAY_RESERVED_PCT) return { attributedPct: 0, matchedFully: false };
  st.safetyReviewUsedPct = qrClamp((Number(st.safetyReviewUsedPct) || 0) + attributedPct, 0, safeUsed);
  st.safetyReviewEvents = (Number(st.safetyReviewEvents) || 0) + unmatchedSafetyCount;
  st.lastSafetyReviewAtMs = Math.max(Number(st.lastSafetyReviewAtMs) || 0, Math.max(latestTsMs, nowMs));
  st.lastAttributedSafetyEventMs = Math.max(Number(st.lastAttributedSafetyEventMs) || 0, latestTsMs || nowMs);
  st.idleUnexplainedAccumPct = 0;
  const remExcess = rawSafetyExcess - attributedPct;
  return { attributedPct, matchedFully: rate !== null ? remExcess < QR_MIN_JUMP_EXCESS_PCT : remExcess < QR_COLD_START_JUMP_PCT };
}

function qrSampleHighBurnRayStep(
  st, sampleTarget,
  {
    isPureSingleModelStep, dominantModelKey, dominantModelDeltaUsd, rawDeltaCost, deltaOfficial,
    pendingValid, isOnPoolRay, externalActiveRecently, recordedDirectSample, sampleOpts, nowMs,
  }
) {
  const curModelId = isPureSingleModelStep ? dominantModelKey : '__pool__';
  const curStepCost = isPureSingleModelStep ? dominantModelDeltaUsd : rawDeltaCost;
  const prevTick = st.lastPureRayTick;
  const prevTickValid = Boolean(prevTick && prevTick.modelKey === curModelId && nowMs >= prevTick.tsMs && nowMs - prevTick.tsMs <= QR_DUAL_PHASE_LAG_MAX_MS);
  const r0 = !pendingValid && curStepCost >= 0.04 ? deltaOfficial / curStepCost : null;
  const r1 = prevTickValid && prevTick.cost >= 0.04 ? deltaOfficial / prevTick.cost : null;

  const recordVerifiedRate = (verifiedRate, backfillRate = null) => {
    if (backfillRate !== null) {
      qrRecordRateSample(sampleTarget, backfillRate, sampleOpts);
      if (isPureSingleModelStep) {
        const mr = qrGetOrCreateModelRate(sampleTarget, dominantModelKey, nowMs);
        qrRecordRateSample(mr, backfillRate, sampleOpts);
        mr.lastSeenMs = nowMs;
      }
    }
    qrRecordRateSample(sampleTarget, verifiedRate, sampleOpts);
    if (isPureSingleModelStep) {
      const mr = qrGetOrCreateModelRate(sampleTarget, dominantModelKey, nowMs);
      qrRecordRateSample(mr, verifiedRate, sampleOpts);
      mr.lastSeenMs = nowMs;
    }
  };

  let recordedByDualPhase = false;
  if (!recordedDirectSample && prevTickValid) {
    if (r0 !== null && prevTick.r0 !== null && Math.abs(r0 - prevTick.r0) / Math.max(r0, prevTick.r0) <= 0.12) {
      recordVerifiedRate(r0, prevTick.recorded ? null : prevTick.r0);
      recordedByDualPhase = true;
    } else if (r1 !== null && prevTick.r1 !== null && Math.abs(r1 - prevTick.r1) / Math.max(r1, prevTick.r1) <= 0.12) {
      recordVerifiedRate(r1, prevTick.recorded ? null : prevTick.r1);
      recordedByDualPhase = true;
    }
  }
  st.lastPureRayTick = { tsMs: nowMs, modelKey: curModelId, cost: curStepCost, r0, r1, recorded: recordedDirectSample || recordedByDualPhase };

  if (isOnPoolRay) {
    let seg = st.raySeg;
    if (!seg || seg.modelKey !== curModelId || nowMs - seg.lastTsMs > QR_RAY_SEG_MAX_GAP_MS) {
      seg = {
        modelKey: curModelId, enterUnsettledCost: pendingValid ? st.pendingCostUsd : 0,
        sumUsed: 0, sumCost: 0, calls: 0, recordedInSeg: false,
        prevClosedRate: seg?.modelKey === curModelId ? seg.prevClosedRate || null : null, lastTsMs: nowMs,
      };
      st.raySeg = seg;
    }
    seg.sumUsed += deltaOfficial;
    seg.sumCost += curStepCost;
    if (curStepCost > 1e-6) seg.calls += 1;
    if (recordedDirectSample || recordedByDualPhase) seg.recordedInSeg = true;
    seg.lastTsMs = nowMs;
    const maxBoundaryCost = Math.max(seg.enterUnsettledCost, curStepCost);
    if (seg.calls >= 2 && seg.sumCost >= QR_RAY_SEG_MIN_COST_USD && maxBoundaryCost <= QR_RAY_SEG_MAX_BOUNDARY_SHARE * seg.sumCost) {
      const segRate = seg.sumUsed / seg.sumCost;
      if (!seg.recordedInSeg) {
        const isExactZeroBoundary = !externalActiveRecently && seg.enterUnsettledCost <= 1e-6 && curStepCost <= 1e-6;
        const matchesPriorSeg = seg.prevClosedRate !== null && Math.abs(segRate - seg.prevClosedRate) / Math.max(segRate, seg.prevClosedRate) <= 0.15;
        if (isExactZeroBoundary || matchesPriorSeg) recordVerifiedRate(segRate);
      }
      st.raySeg = { modelKey: curModelId, enterUnsettledCost: 0, sumUsed: 0, sumCost: 0, calls: 0, recordedInSeg: false, prevClosedRate: segRate, lastTsMs: nowMs };
    }
  }
}

export function createQuotaBucketObserver({ ensureHydrated, getOrCreateBucket, appendEventLog, persistIfNeeded }) {
  function observeBucket({
    bucketKey, poolKey = '', win = '', officialUsedPct, resetTimeMs = 0, quotaFetchedAtMs = 0,
    cycleCostUsd = 0, cycleCalls = 0, pricedTokens = 0, modelCostsUsd = null, modelTokens = null, unpricedCalls = 0,
    poolLastActivityMs = 0, activeSessionCount10m = 0, recent10mCostUsd = 0, hasRunningLocalSession = false,
    localScanIncomplete = false, suppressIdleExternal = false, suppressDiscreteLease = false,
    isAntiPhaseReplicaRise = false, deferAntiPhaseRefund = false,
    isOnPoolRay = false, isCandidateBootstrapRayTick = false, rayCorroboratedIdle = false, dualWindowAvailable = false,
    syntheticModelRates = null, siblingConfirmedDeltaPct = null, forceExternalJump = false, detectExternalUsage = true,
    peerLastExternalUsageAtMs = 0, peerHasExternalUsage = false, unmatchedHeavySafety = null,
    observedCycleSafetyPct = 0, observedSafetyLatestMs = 0, hasObservedSafetyAuthority = false,
    deferRecalCommit = false, nowMs = Date.now(),
  }) {
    if (officialUsedPct === null || !Number.isFinite(officialUsedPct)) return qrEmptyBucketOutput();
    ensureHydrated();
    const allowExternal = detectExternalUsage !== false;
    const safeUsed = qrClamp(Number(officialUsedPct), 0, 100);
    const safeCost = Math.max(0, Number(cycleCostUsd) || 0);
    const safeCalls = Math.max(0, Math.floor(Number(cycleCalls) || 0));
    const safePricedTokens = Math.max(0, Math.floor(Number(pricedTokens) || 0));
    const safeModelCosts = qrSanitizeModelCosts(modelCostsUsd);
    const safeModelTokens = qrSanitizeModelTokens(modelTokens);
    const safeUnpriced = Math.max(0, Number(unpricedCalls) || 0);
    const safeResetMs = Number(resetTimeMs) > 0 ? Number(resetTimeMs) : 0;
    const safeFetchTs = Number(quotaFetchedAtMs) > 0 ? Number(quotaFetchedAtMs) : nowMs;
    const safeSess10m = Math.max(0, Number(activeSessionCount10m) || 0);
    const safeCost10m = Math.max(0, Number(recent10mCostUsd) || 0);
    const parsedParts = String(bucketKey || '').split('::');
    const logPool = poolKey || parsedParts[2] || '';
    const logWin = win || parsedParts[3] || '';
    const st = getOrCreateBucket(bucketKey);
    if ((Number(st.cleanLiveResetAtMs) || 0) > 0 && (Number(st.lastQuotaTs) || 0) > 0 && nowMs - st.lastQuotaTs > QR_CLEAN_LIVE_RESET_MAX_GAP_MS) {
      st.cleanLiveResetAtMs = 0;
    }
    const clearedDisabledExternal = !allowExternal && qrClearBucketExternalUsage(st);

    const resolveEffectivePeerExt = () => Boolean(
      peerHasExternalUsage && (!(Number(st.cleanLiveResetAtMs) > 0) || (Number(peerLastExternalUsageAtMs) || 0) >= Number(st.cleanLiveResetAtMs))
    );
    const clearPendingCost = () => {
      st.pendingCostUsd = 0;
      st.pendingCostAtMs = 0;
      st.pendingCostSinceMs = 0;
      st.pendingModelCostsUsd = {};
    };
    const clearCarryOverCost = () => {
      st.carryOverCostUsd = 0;
      st.carryOverAtMs = 0;
      st.carryOverModelCostsUsd = {};
    };
    const clearRaySamplingTrackers = () => {
      st.lastPureRayTick = null;
      st.raySeg = null;
    };

    const recordLog = (event, fields = {}) => {
      appendEventLog({
        ts: new Date(nowMs).toISOString(), pool: logPool, win: logWin, event,
        usedPct: +safeUsed.toFixed(3), dUsed: +(Number(fields.deltaOfficial) || 0).toFixed(3),
        costUsd: +safeCost.toFixed(4), dCost: +(Number(fields.rawDeltaCost) || 0).toFixed(4),
        expPct: +(Number(fields.expectedDeltaPct) || 0).toFixed(3), excessPct: +(Number(fields.excessPct) || 0).toFixed(3),
        rate: st.ratePctPerUsd !== null ? +st.ratePctPerUsd.toFixed(4) : null,
        rsvPct: Number(fields.reservedPct) || 0, leases: Number(fields.reservedLeaseCount) || 0,
        sess10m: safeSess10m, cost10m: +safeCost10m.toFixed(4),
      }, nowMs);
    };

    const resetCheck = qrDetectBucketReset(st, safeUsed, safeResetMs, logWin);
    if (resetCheck.isReset) return observeCycleReset(resetCheck);
    if (st.lastOfficialUsedPct === null) return observeInitialBaseline();
    if (safeResetMs > 0 && st.resetTimeMs === 0) st.resetTimeMs = safeResetMs;
    if (safeFetchTs === st.lastQuotaTs && Math.abs(safeUsed - st.lastOfficialUsedPct) <= 1e-4) {
      return observeCachedQuotaSample();
    }

    const deltaOfficial = safeUsed - st.lastOfficialUsedPct;
    const mInfo = qrExtractModelDeltaInfo(st, safeCost, safeModelCosts);
    const rawDeltaCost = mInfo.rawDeltaCost;
    const prevModelCosts = mInfo.prevModels;
    const rawDeltaModelCosts = mInfo.deltaModels;
    const dominantModelKey = mInfo.dominantKey;
    const dominantModelDeltaUsd = mInfo.dominantDelta;
    const isPureSingleModelStep = mInfo.isPureSingleModel;
    const deltaUnpriced = Math.max(0, safeUnpriced - st.lastUnpricedCalls);
    const pendingValid = st.pendingCostUsd > 0 && nowMs - st.pendingCostAtMs <= QR_PENDING_COST_TTL_MS;
    const baseDeltaCost = rawDeltaCost + (pendingValid ? st.pendingCostUsd : 0);
    const baseDeltaModelCosts = { ...rawDeltaModelCosts };
    if (pendingValid) qrAddCostMapInto(baseDeltaModelCosts, st.pendingModelCostsUsd);

    let effectiveDeltaCost = baseDeltaCost;
    const effectiveDeltaModelCosts = { ...baseDeltaModelCosts };
    const rate = qrResolveEffectiveRate(st, safeUsed, safeCost);
    const prevCycleInfo = qrComputeCycleUnexplained(st, st.lastOfficialUsedPct, st.lastCycleCostUsd, prevModelCosts, st.lastUnpricedCalls, syntheticModelRates);
    const prevNetLocalUsedPct = qrComputeNetLocalUsedPct(st, st.lastOfficialUsedPct);
    const rawExpectedDeltaPct = qrEstimateModelWeightedPct(st, baseDeltaModelCosts, baseDeltaCost, rate, syntheticModelRates);
    let expectedDeltaPct = rawExpectedDeltaPct;
    let usedCarryOver = false;
    const carryValid = !st.pendingRecalibration && Number(st.carryOverCostUsd) > 0 && nowMs - (Number(st.carryOverAtMs) || 0) <= QR_CARRY_OVER_COST_TTL_MS;
    if (carryValid && deltaOfficial > rawExpectedDeltaPct + 0.02) {
      effectiveDeltaCost += Number(st.carryOverCostUsd) || 0;
      qrAddCostMapInto(effectiveDeltaModelCosts, st.carryOverModelCostsUsd);
      expectedDeltaPct = qrEstimateModelWeightedPct(st, effectiveDeltaModelCosts, effectiveDeltaCost, rate, syntheticModelRates);
      usedCarryOver = true;
    }
    let excessPct = deltaOfficial - expectedDeltaPct;
    const isIdleRefundReady = poolLastActivityMs > 0 && nowMs - poolLastActivityMs >= QR_IDLE_CONFIRM_REFUND_MS;
    const hasRecentLocalActivity = poolLastActivityMs > 0 && nowMs - poolLastActivityMs <= QR_LOCAL_ACTIVITY_GRACE_MS;
    const hasLocalPoolActivity = Boolean(effectiveDeltaCost > 0 || hasRunningLocalSession || hasRecentLocalActivity);
    const latestExternalTs = Math.max(Number(st.lastExternalUsageAtMs) || 0, Number(peerLastExternalUsageAtMs) || 0);
    const externalActiveRecently = allowExternal && latestExternalTs > 0 && nowMs >= latestExternalTs && nowMs - latestExternalTs <= QR_EXTERNAL_ACTIVE_WINDOW_MS;
    let eventKind = 'idle';
    let skipSlopeUpdate = false;

    const recordExternalDelta = (pct) => {
      if (!allowExternal) return;
      st.hasExternalUsage = true;
      st.lastExternalUsageAtMs = nowMs;
      st.externalUsedPct = Math.min(100, (Number(st.externalUsedPct) || 0) + Math.max(0, Number(pct) || 0));
      st.externalEvents = (Number(st.externalEvents) || 0) + 1;
    };
    const recordAbsorbedLeaseConsumption = (consumedAmt, { markLagPromoted = false } = {}) => {
      let nonZeroBefore = 0;
      let firstEligibleMeta = null;
      for (let i = 0; i < st.activeLeases.length; i += 1) {
        const l = st.activeLeases[i];
        if (!l?.fromZeroCostRayAdvance && !l?.bootstrapCandidate) {
          nonZeroBefore += Math.max(0, Number(l?.remainingPct) || 0);
          if (!firstEligibleMeta) {
            firstEligibleMeta = {
              sessionCount: Math.max(1, Number(l?.sessionCount) || 1),
              createdAtMs: Number(l?.createdAtMs) || nowMs,
              lastTouchedMs: Number(l?.lastTouchedMs) || Number(l?.createdAtMs) || nowMs,
              lagPromoted: markLagPromoted && !l?.confirmed,
              wasTentative: Boolean(l?.tentative),
            };
          }
        }
      }
      if (consumedAmt > 0) {
        qrConsumeLeasesFifo(st.activeLeases, consumedAmt, { nowMs, promoteConsumed: true, markLagPromoted });
      }
      let nonZeroAfter = 0;
      for (let i = 0; i < st.activeLeases.length; i += 1) {
        const l = st.activeLeases[i];
        if (!l?.fromZeroCostRayAdvance && !l?.bootstrapCandidate) nonZeroAfter += Math.max(0, Number(l?.remainingPct) || 0);
      }
      const realAbsorbed = Math.max(0, nonZeroBefore - nonZeroAfter);
      if (realAbsorbed > 1e-4) {
        const prevValid = Number(st.recentAbsorbedLagPct) > 0 && Number(st.lastAbsorbedLagAtMs) > 0 &&
          nowMs - st.lastAbsorbedLagAtMs <= QR_ABSORBED_LAG_RECOVER_TTL_MS ? Number(st.recentAbsorbedLagPct) : 0;
        st.recentAbsorbedLagPct = prevValid + realAbsorbed;
        st.lastAbsorbedLagAtMs = nowMs;
        if (firstEligibleMeta) st.lastAbsorbedLeaseMeta = firstEligibleMeta;
      }
    };
    const confirmRefund = (refundedPct, { keepPendingCost = false, preRefundHighPct = 0 } = {}) => {
      const amt = Math.max(0, Number(refundedPct) || 0);
      const prevHighWater = st.lastRefundAtMs > 0 && nowMs - st.lastRefundAtMs <= QR_REPLICA_BOUNCE_MEMORY_MS ? Number(st.lastRefundHighWaterPct) || 0 : 0;
      st.lastRefundHighWaterPct = Math.max(prevHighWater, Number(preRefundHighPct) || 0, Number(st.lastOfficialUsedPct) || 0);
      const leaseConsumed = amt > 0 ? qrConsumeLeasesFifo(st.activeLeases, amt) : 0;
      let unbackedDrop = Math.max(0, amt - leaseConsumed);
      if (unbackedDrop > 0 && Number(st.recentAbsorbedLagPct) > 0 && Number(st.lastAbsorbedLagAtMs) > 0 && nowMs - st.lastAbsorbedLagAtMs <= QR_ABSORBED_LAG_RECOVER_TTL_MS) {
        unbackedDrop = Math.max(0, unbackedDrop - Math.min(unbackedDrop, Number(st.recentAbsorbedLagPct) || 0));
      }
      const activeExpBuf = qrResolveActiveExpiredLeaseBuffer(st, nowMs);
      if (unbackedDrop > 0 && activeExpBuf > 0) {
        const expOffset = Math.min(unbackedDrop, activeExpBuf);
        st.expiredLeaseBufferPct = Math.max(0, activeExpBuf - expOffset);
        if (st.expiredLeaseBufferPct < 1e-4) {
          st.expiredLeaseBufferPct = 0;
          st.expiredLeaseAtMs = 0;
        }
        unbackedDrop = Math.max(0, unbackedDrop - expOffset);
      }
      if (unbackedDrop > 0 && (Number(st.externalUsedPct) || 0) > 0) {
        st.externalUsedPct = Math.max(0, (Number(st.externalUsedPct) || 0) - unbackedDrop);
        if (st.externalUsedPct < QR_MIN_DISPLAY_RESERVED_PCT) st.externalUsedPct = 0;
      }
      st.recentAbsorbedLagPct = 0;
      st.lastAbsorbedLagAtMs = 0;
      st.lastAbsorbedLeaseMeta = null;
      st.lastRefundAtMs = nowMs;
      st.lastRefundPct = amt;
      st.lastBounceAtMs = nowMs;
      st.pendingDrop = null;
      clearCarryOverCost();
      clearRaySamplingTrackers();
      if (!keepPendingCost) clearPendingCost();
      if (qrSumLeases(st.activeLeases) < QR_MIN_DISPLAY_RESERVED_PCT) st.activeLeases = [];
      eventKind = 'refund';
    };

    if (deltaOfficial <= -QR_REFUND_EPSILON_PCT) {
      observeRefund();
    } else if (st.pendingDrop) {
      observePendingDrop();
    } else if (deltaOfficial > 1e-3) {
      observeOfficialRise();
    } else if (rawDeltaCost > 0) {
      observeLaggedCost();
    } else if (st.activeLeases.length > 0 && st.pendingCostUsd > 0 && st.pendingCostSinceMs > 0 && nowMs - st.pendingCostSinceMs >= QR_CONSUME_LAG_GRACE_MS) {
      observeBufferedLeaseCost();
    }
    return finalizeBucketObservation();

    function observeCycleReset(resetInfo) {
      const prevUsed = st.lastOfficialUsedPct ?? 0;
      const isIdleZeroDrift = !resetInfo.rolloverDrop && !resetInfo.weeklySuddenResetDrop && prevUsed < 0.05 && safeUsed < 0.05 && st.activeLeases.length === 0 && st.pendingDrop === null;
      st.resetTimeMs = safeResetMs;
      st.lastQuotaTs = safeFetchTs;
      st.lastOfficialUsedPct = safeUsed;
      st.lastCycleCostUsd = safeCost;
      st.lastCycleCalls = safeCalls;
      st.lastPricedTokens = safePricedTokens;
      st.lastModelCostsUsd = safeModelCosts;
      st.lastUnpricedCalls = safeUnpriced;
      if (isIdleZeroDrift) {
        qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
        if (clearedDisabledExternal) persistIfNeeded('normal', nowMs);
        return qrFormatOutput(st, safeUsed);
      }
      if (st.usdPerMTok !== null && Number.isFinite(st.usdPerMTok)) st.priorUsdPerMTok = st.usdPerMTok;
      if (st.modelUsdPerMTok && Object.keys(st.modelUsdPerMTok).length > 0) {
        st.priorModelUsdPerMTok = { ...(st.priorModelUsdPerMTok || {}), ...st.modelUsdPerMTok };
      }
      st.slopeSamples = [];
      clearPendingCost();
      clearCarryOverCost();
      clearRaySamplingTrackers();
      st.recentAbsorbedLagPct = 0;
      st.lastAbsorbedLagAtMs = 0;
      st.lastAbsorbedLeaseMeta = null;
      st.expiredLeaseBufferPct = 0;
      st.expiredLeaseAtMs = 0;
      st.activeLeases = [];
      st.pendingDrop = null;
      st.lastRefundHighWaterPct = 0;
      st.safetyReviewUsedPct = 0;
      st.safetyReviewEvents = 0;
      st.lastSafetyReviewAtMs = 0;
      st.lastAttributedSafetyEventMs = 0;
      st.lastRealResetAtMs = nowMs;
      st.cleanLiveResetAtMs = !localScanIncomplete && safeUsed < 0.2 && safeCalls === 0 ? nowMs : 0;
      if (logWin === 'weekly' && qrHasCalibratedHistory(st)) st.pendingRecalibration = qrCreatePendingRecalibration(nowMs);
      const isResetBaselineExternal = allowExternal && !localScanIncomplete && !hasRunningLocalSession && safeCalls === 0 &&
        safeUsed >= QR_EXTERNAL_BASELINE_USED_PCT && safeCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD;
      const resetExtPct = isResetBaselineExternal ? qrComputeBaselineExternalPct(st, safeUsed, safeCost, safeModelCosts, safeUnpriced) : 0;
      st.hasExternalUsage = resetExtPct >= QR_MIN_DISPLAY_RESERVED_PCT;
      st.externalUsedPct = st.hasExternalUsage ? resetExtPct : 0;
      st.externalEvents = 0;
      st.lastExternalUsageAtMs = 0;
      st.idleUnexplainedAccumPct = 0;
      qrReconcileExternalUsageBound(st, safeUsed, safeCost, safeModelCosts, nowMs, {
        localScanIncomplete, hasRunningLocalSession, suppressIdleExternal,
        peerHasExternalUsage: resolveEffectivePeerExt(),
        observedCycleSafetyPct, observedSafetyLatestMs, hasObservedSafetyAuthority,
        safeCalls, detectExternalUsage: allowExternal,
      });
      qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
      qrUpdateSlopeSamples(st, qrComputeNetLocalUsedPct(st, safeUsed), safeCost, safeCalls, safeUnpriced);
      const out = qrFormatOutput(st, safeUsed);
      recordLog('reset', { deltaOfficial: safeUsed - prevUsed, ...out });
      return out;
    }

    function observeInitialBaseline() {
      st.resetTimeMs = safeResetMs;
      st.lastQuotaTs = safeFetchTs;
      st.lastOfficialUsedPct = safeUsed;
      st.lastCycleCostUsd = safeCost;
      st.lastCycleCalls = safeCalls;
      st.lastPricedTokens = safePricedTokens;
      st.lastModelCostsUsd = safeModelCosts;
      st.lastUnpricedCalls = safeUnpriced;
      st.idleUnexplainedAccumPct = 0;
      if (allowExternal && !localScanIncomplete && !hasRunningLocalSession && safeCalls === 0 &&
          safeUsed >= QR_EXTERNAL_BASELINE_USED_PCT && safeCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD) {
        const baselineExtPct = qrComputeBaselineExternalPct(st, safeUsed, safeCost, safeModelCosts, safeUnpriced);
        st.hasExternalUsage = baselineExtPct >= QR_MIN_DISPLAY_RESERVED_PCT;
        st.externalUsedPct = st.hasExternalUsage ? baselineExtPct : 0;
        qrReconcileExternalUsageBound(st, safeUsed, safeCost, safeModelCosts, nowMs, {
          observedCycleSafetyPct, observedSafetyLatestMs, hasObservedSafetyAuthority, safeCalls, detectExternalUsage: allowExternal,
        });
      } else if (!st.hasExternalUsage && safeUnpriced === 0 && safeCost >= 0.5 && safeUsed >= 0.3) {
        st.ratePctPerUsd = qrClampRate(safeUsed / safeCost);
        st.rateSamples = 1;
      }
      qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
      qrUpdateSlopeSamples(st, qrComputeNetLocalUsedPct(st, safeUsed), safeCost, safeCalls, safeUnpriced);
      const out = qrFormatOutput(st, safeUsed);
      recordLog('baseline', out);
      return out;
    }

    function observeCachedQuotaSample() {
      if (Object.keys(st.lastModelCostsUsd || {}).length === 0 && Object.keys(safeModelCosts).length > 0) st.lastModelCostsUsd = safeModelCosts;
      if (st.lastCycleCalls === 0 || Math.abs(safeCost - st.lastCycleCostUsd) <= 1e-4) st.lastCycleCalls = safeCalls;
      st.lastPricedTokens = safePricedTokens;
      const prevDensity = st.usdPerMTok;
      qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
      const cachePrune = qrPruneExpiredLeases(st, nowMs);
      qrRecordExpiredConfirmedLeaseBuffer(st, cachePrune.expiredConfirmedPct, nowMs);
      const cacheTentativeExtPct = allowExternal && cachePrune.expiredTentativePct > 0
        ? qrReconcileExpiredTentativeLeases(st, {
            expiredTentativePct: cachePrune.expiredTentativePct, latestTentativeCreatedAtMs: cachePrune.latestTentativeCreatedAtMs,
            safeUsed, safeCost: st.lastCycleCostUsd, safeModelCosts: st.lastModelCostsUsd, safeUnpriced: st.lastUnpricedCalls,
            localScanIncomplete, syntheticModelRates, nowMs,
          })
        : 0;
      const cacheTrim = qrTrimSurplusSharedLeases(st, {
        safeUsed, safeCost: st.lastCycleCostUsd, safeModelCosts: st.lastModelCostsUsd, safeUnpriced: st.lastUnpricedCalls,
        safeSess10m, localScanIncomplete, allowExternal, syntheticModelRates, nowMs,
      });
      const extReconciled = qrReconcileExternalUsageBound(st, safeUsed, st.lastCycleCostUsd, st.lastModelCostsUsd, nowMs, {
        localScanIncomplete, hasRunningLocalSession, suppressIdleExternal, peerHasExternalUsage: resolveEffectivePeerExt(),
        observedCycleSafetyPct, observedSafetyLatestMs, hasObservedSafetyAuthority,
        safeCalls: st.lastCycleCalls, detectExternalUsage: allowExternal, syntheticModelRates,
      });
      const out = qrFormatOutput(st, safeUsed, syntheticModelRates);
      const totalCachePruned = cachePrune.prunedCount + cacheTrim.trimmedCount;
      const totalCacheExtAttr = cacheTentativeExtPct + cacheTrim.trimmedAttributedPct;
      if (totalCachePruned > 0) {
        qrResetSlopeAnchor(st, qrComputeNetLocalUsedPct(st, safeUsed), st.lastCycleCostUsd, st.lastCycleCalls, st.lastUnpricedCalls);
        recordLog(totalCacheExtAttr > 0 ? 'external_usage' : 'expire', out);
      } else if (extReconciled) {
        qrResetSlopeAnchor(st, qrComputeNetLocalUsedPct(st, safeUsed), st.lastCycleCostUsd, st.lastCycleCalls, st.lastUnpricedCalls);
        persistIfNeeded('external_usage', nowMs);
      } else if (clearedDisabledExternal) {
        qrResetSlopeAnchor(st, qrComputeNetLocalUsedPct(st, safeUsed), st.lastCycleCostUsd, st.lastCycleCalls, st.lastUnpricedCalls);
        persistIfNeeded('normal', nowMs);
      } else if (prevDensity === null && st.usdPerMTok !== null) {
        persistIfNeeded('normal', nowMs);
      }
      return out;
    }

    function observeRefund() {
      st.idleUnexplainedAccumPct = 0;
      const prevHigh = st.pendingDrop ? Math.max(st.pendingDrop.preDropUsedPct, st.lastOfficialUsedPct) : st.lastOfficialUsedPct;
      const totalDrop = Math.max(0, prevHigh - safeUsed);
      st.lastBounceAtMs = nowMs;
      clearPendingCost();
      clearCarryOverCost();
      clearRaySamplingTrackers();
      if (isIdleRefundReady && !deferAntiPhaseRefund) {
        confirmRefund(totalDrop, { preRefundHighPct: prevHigh });
      } else if (st.pendingDrop) {
        st.pendingDrop.preDropUsedPct = prevHigh;
        st.pendingDrop.lowestUsedPct = Math.min(st.pendingDrop.lowestUsedPct, safeUsed);
        st.pendingDrop.dropPct = Math.max(0, prevHigh - st.pendingDrop.lowestUsedPct);
        st.pendingDrop.lowSamples += 1;
        if (st.pendingDrop.lowSamples >= QR_REFUND_CONFIRM_MIN_SAMPLES && nowMs - st.pendingDrop.droppedAtMs >= QR_REFUND_CONFIRM_WINDOW_MS) {
          confirmRefund(st.pendingDrop.dropPct, { preRefundHighPct: prevHigh });
        } else {
          eventKind = 'drop_pending';
        }
      } else {
        st.pendingDrop = {
          preDropUsedPct: st.lastOfficialUsedPct,
          preDropCostUsd: st.lastCycleCostUsd,
          ...(Object.keys(prevModelCosts).length > 0 ? { preDropModelCostsUsd: { ...prevModelCosts } } : {}),
          dropPct: -deltaOfficial,
          droppedAtMs: nowMs,
          lowSamples: 1,
          lowestUsedPct: safeUsed,
        };
        eventKind = 'drop_pending';
      }
    }

    function observePendingDrop() {
      const pd = st.pendingDrop;
      if (pd.dropPct < QR_PENDING_DROP_SIGNIFICANT_PCT && deltaOfficial > 1e-3 && safeUsed >= pd.preDropUsedPct - 1e-3) {
        st.pendingDrop = null;
        clearPendingCost();
        eventKind = 'normal';
        return;
      }

      const unsettledNowUsd = (deltaOfficial <= 1e-3 ? rawDeltaCost : 0) + (pendingValid ? st.pendingCostUsd : 0);
      const settledCycleCost = Math.max(0, safeCost - unsettledNowUsd);
      const settledCostSinceDrop = Math.max(0, settledCycleCost - pd.preDropCostUsd);
      let settledExpectedSinceDrop = 0;
      let hasDirectModelSupport = false;
      if (rate !== null && settledCostSinceDrop > 1e-6) {
        const preModels = pd.preDropModelCostsUsd;
        if (preModels && typeof preModels === 'object' && Object.keys(safeModelCosts).length > 0) {
          const deltaModels = {};
          for (const [mKey, curVal] of Object.entries(safeModelCosts)) {
            const unM = (deltaOfficial <= 1e-3 ? Number(rawDeltaModelCosts[mKey]) || 0 : 0) + (pendingValid ? Number(st.pendingModelCostsUsd?.[mKey]) || 0 : 0);
            const diff = Math.max(0, (Number(curVal) || 0) - unM) - (Number(preModels[mKey]) || 0);
            if (diff > 1e-6) deltaModels[mKey] = diff;
          }
          hasDirectModelSupport = qrAreStepModelsCalibrated(st, deltaModels, syntheticModelRates);
          settledExpectedSinceDrop = qrEstimateModelWeightedPct(st, deltaModels, settledCostSinceDrop, rate, syntheticModelRates);
        } else {
          hasDirectModelSupport = Object.keys(safeModelCosts).length === 0 && (st.rateWindow?.length || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES;
          settledExpectedSinceDrop = settledCostSinceDrop * rate;
        }
      }
      const hasSiblingOfficialProof = siblingConfirmedDeltaPct !== null && Number.isFinite(siblingConfirmedDeltaPct) && siblingConfirmedDeltaPct > 0;
      if (hasSiblingOfficialProof && siblingConfirmedDeltaPct > settledExpectedSinceDrop) {
        settledExpectedSinceDrop = siblingConfirmedDeltaPct;
        hasDirectModelSupport = true;
      }

      const expectedOnTick = rate !== null ? qrEstimateModelWeightedPct(st, rawDeltaModelCosts, rawDeltaCost, rate, syntheticModelRates) : 0;
      const jumpAboveTickSpend = deltaOfficial - expectedOnTick;
      const effectiveDrop = pd.preDropUsedPct + settledExpectedSinceDrop - safeUsed;
      const isReplicaRebound =
        deltaOfficial > 1e-3 &&
        jumpAboveTickSpend >= Math.max(QR_REFUND_EPSILON_PCT, pd.dropPct * 0.45) &&
        effectiveDrop <= Math.min(0.15, pd.dropPct * 0.35);

      if (isReplicaRebound) {
        st.idleUnexplainedAccumPct = 0;
        if (st.activeLeases.length > 0 && !externalActiveRecently && pd.dropPct >= 0.25) qrConfirmAllLeases(st.activeLeases);
        const excessAboveHighWater = safeUsed - (pd.preDropUsedPct + settledExpectedSinceDrop);
        st.pendingDrop = null;
        st.lastBounceAtMs = nowMs;
        clearPendingCost();
        clearCarryOverCost();
        if (rate !== null && !suppressDiscreteLease && excessAboveHighWater >= QR_MIN_JUMP_EXCESS_PCT) {
          const reboundCycleInfo = qrComputeCycleUnexplained(st, safeUsed, safeCost, safeModelCosts, safeUnpriced, syntheticModelRates);
          const reboundExplainedByLocal = Boolean(reboundCycleInfo.isCalibrated && safeCost > 0 && reboundCycleInfo.unexplainedPct <= reboundCycleInfo.localCoverTolerance);
          if (!hasLocalPoolActivity || (allowExternal && forceExternalJump)) {
            if (allowExternal && !localScanIncomplete && !reboundExplainedByLocal) {
              recordExternalDelta(excessAboveHighWater);
              eventKind = 'external_usage';
            } else {
              eventKind = 'replica_flip';
            }
          } else {
            const isTentative = externalActiveRecently || (st.hasExternalUsage && rate === null);
            qrPushCappedLease(st, {
              amountPct: excessAboveHighWater, remainingPct: excessAboveHighWater,
              createdAtMs: nowMs, lastTouchedMs: nowMs, sessionCount: Math.max(1, safeSess10m || 1),
              confirmed: false, tentative: isTentative, unabsorbedNormalSteps: 0, unabsorbedExpectedPct: 0,
            });
            eventKind = isTentative ? 'lease_tentative' : 'lease';
          }
        } else {
          eventKind = 'replica_flip';
        }
      } else {
        const confirmFloor = Math.max(QR_PENDING_DROP_SIGNIFICANT_PCT, pd.dropPct * 0.55);
        const stillBelowTrajectory = effectiveDrop >= confirmFloor || (rate === null && safeUsed < pd.preDropUsedPct - QR_REFUND_EPSILON_PCT);
        if (stillBelowTrajectory) {
          pd.lowestUsedPct = Math.min(pd.lowestUsedPct, safeUsed);
          pd.lowSamples += 1;
          const crossedRawPreDrop = safeUsed >= pd.preDropUsedPct - QR_REFUND_EPSILON_PCT;
          const tickSpendSettled = rawDeltaCost <= 1e-6 || deltaOfficial <= 1e-3 || expectedOnTick <= deltaOfficial * 1.25 + 0.05;
          const canConfirmAbovePreDrop = !crossedRawPreDrop || hasSiblingOfficialProof || (rate !== null && hasDirectModelSupport && tickSpendSettled);
          const sustainedLow = canConfirmAbovePreDrop &&
            (isIdleRefundReady || (pd.lowSamples >= QR_REFUND_CONFIRM_MIN_SAMPLES && nowMs - pd.droppedAtMs >= QR_REFUND_CONFIRM_WINDOW_MS));
          if (sustainedLow) {
            if (rawDeltaCost > 0 && deltaOfficial <= 1e-3) {
              st.pendingCostUsd = baseDeltaCost;
              st.pendingCostAtMs = nowMs;
              st.pendingCostSinceMs = pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
              st.pendingModelCostsUsd = baseDeltaModelCosts;
            }
            confirmRefund(effectiveDrop > 0 ? Math.min(pd.dropPct, effectiveDrop) : pd.dropPct, {
              keepPendingCost: deltaOfficial <= 1e-3 && st.pendingCostUsd > 0,
              preRefundHighPct: pd.preDropUsedPct,
            });
          } else if (deltaOfficial > 1e-3) {
            clearPendingCost();
            eventKind = 'drop_pending';
          } else if (rawDeltaCost > 0) {
            st.pendingCostUsd = baseDeltaCost;
            st.pendingCostAtMs = nowMs;
            st.pendingCostSinceMs = pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
            st.pendingModelCostsUsd = baseDeltaModelCosts;
            eventKind = 'lag_pending';
          }
        } else if (effectiveDrop < QR_PENDING_DROP_SIGNIFICANT_PCT || nowMs - pd.droppedAtMs >= QR_PENDING_DROP_GRAY_TIMEOUT_MS) {
          st.pendingDrop = null;
          clearPendingCost();
          eventKind = 'normal';
        } else if (deltaOfficial > 1e-3) {
          clearPendingCost();
          eventKind = 'drop_pending';
        }
      }
    }

    function observeOfficialRise() {
      if (usedCarryOver) clearCarryOverCost();
      if (hasLocalPoolActivity && !forceExternalJump) {
        const restoredPct = qrRestoreReversibleAbsorbedLag(st, excessPct, safeSess10m, nowMs);
        if (restoredPct > 0) {
          expectedDeltaPct += restoredPct;
          excessPct = deltaOfficial - expectedDeltaPct;
        }
      }

      const cycleInfo = qrComputeCycleUnexplained(st, safeUsed, safeCost, safeModelCosts, safeUnpriced, syntheticModelRates);
      const baseRateForIdle = qrResolveSafetyBillingRate(st, rate);
      const effIdleCoverTol =
        !hasLocalPoolActivity && (rayCorroboratedIdle || externalActiveRecently) && baseRateForIdle > 0
          ? Math.min(
              cycleInfo.localCoverTolerance,
              Math.max(logWin === 'weekly' ? 0.015 : 0.04, Math.max(0.05 * baseRateForIdle, cycleInfo.localExpectedPct * 0.02))
            )
          : cycleInfo.localCoverTolerance;
      const isExplainedByLocalCycle = Boolean(cycleInfo.isCalibrated && safeCost > 0 && cycleInfo.unexplainedPct <= effIdleCoverTol);
      const isPostRefundReplicaBounce =
        !(allowExternal && forceExternalJump) && !hasLocalPoolActivity && st.lastRefundAtMs > 0 &&
        nowMs >= st.lastRefundAtMs && nowMs - st.lastRefundAtMs <= QR_REPLICA_BOUNCE_MEMORY_MS &&
        (Number(st.lastRefundHighWaterPct) || 0) > 0 && safeUsed <= (Number(st.lastRefundHighWaterPct) || 0) + QR_REFUND_EPSILON_PCT;
      if (isPostRefundReplicaBounce || isExplainedByLocalCycle) st.idleUnexplainedAccumPct = 0;

      const idleMinPct = qrResolveAdaptiveIdleExternalThreshold(logWin, baseRateForIdle, {
        rayCorroborated: rayCorroboratedIdle, externalActiveRecently,
      });
      let isIdleExternalUsage = false;
      let idleExternalAmt = deltaOfficial;
      let isBufferedIdleNoise = false;
      if (allowExternal && !localScanIncomplete && !suppressIdleExternal && !isPostRefundReplicaBounce && !hasLocalPoolActivity && !isExplainedByLocalCycle) {
        if (deltaOfficial >= idleMinPct || (externalActiveRecently && deltaOfficial >= QR_MIN_DISPLAY_RESERVED_PCT)) {
          isIdleExternalUsage = true;
          idleExternalAmt = deltaOfficial + (Number(st.idleUnexplainedAccumPct) || 0);
          st.idleUnexplainedAccumPct = 0;
        } else if (deltaOfficial >= QR_MIN_DISPLAY_RESERVED_PCT) {
          st.idleUnexplainedAccumPct = (Number(st.idleUnexplainedAccumPct) || 0) + deltaOfficial;
          if (st.idleUnexplainedAccumPct >= idleMinPct) {
            isIdleExternalUsage = true;
            idleExternalAmt = st.idleUnexplainedAccumPct;
            st.idleUnexplainedAccumPct = 0;
          } else {
            isBufferedIdleNoise = true;
          }
        }
      }

      const allowForceExternal = Boolean(allowExternal && forceExternalJump && !localScanIncomplete && !isExplainedByLocalCycle);
      let safetyReviewMatchedFully = false;
      let safetyAttributedThisTickPct = 0;
      const unmatchedSafetyCount = Number(unmatchedHeavySafety?.count) || 0;
      const canAttributeLocalSafety = Boolean(hasLocalPoolActivity || safeCalls > 0 || safeCost >= QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD);
      if (!isPostRefundReplicaBounce && !localScanIncomplete && !isExplainedByLocalCycle && canAttributeLocalSafety && unmatchedSafetyCount > 0) {
        const sRes = qrTryAttributeTickSafetyReview(st, {
          rate, excessPct, effectiveDeltaCost, deltaOfficial, safeUsed, unmatchedSafetyCount,
          latestTsMs: Number(unmatchedHeavySafety?.latestTsMs) || 0, logWin, nowMs,
        });
        if (sRes.attributedPct > 0) {
          skipSlopeUpdate = true;
          excessPct -= sRes.attributedPct;
          safetyAttributedThisTickPct = sRes.attributedPct;
          safetyReviewMatchedFully = sRes.matchedFully;
        }
      }

      const recal = st.pendingRecalibration || null;
      const recalRate = recal && Number.isFinite(recal.ratePctPerUsd) && recal.ratePctPerUsd > 0 ? recal.ratePctPerUsd : null;
      const recalExcessPct = recalRate !== null
        ? deltaOfficial - qrEstimateModelWeightedPct(recal, effectiveDeltaModelCosts, effectiveDeltaCost, recalRate)
        : null;
      const outsideBounceCooldown = st.lastBounceAtMs === 0 || nowMs - st.lastBounceAtMs >= QR_RATE_BOUNCE_COOLDOWN_MS;
      const isPlausibleRecalRateStep = Boolean(
        recal && st.activeLeases.length === 0 && !pendingValid && outsideBounceCooldown &&
          rawDeltaCost >= 0.04 && deltaUnpriced === 0 && deltaOfficial > 0.005 && deltaOfficial < 2.5 &&
          rate !== null && deltaOfficial / rawDeltaCost <= rate * QR_RECAL_MAX_RATE_SHIFT_RATIO &&
          (recalExcessPct === null || recalExcessPct < QR_MIN_JUMP_EXCESS_PCT)
      );
      const hasPriorLocalDebt = prevCycleInfo.isCalibrated && prevNetLocalUsedPct < prevCycleInfo.localExpectedPct - 0.15;
      const allowDiscreteLease = !suppressDiscreteLease && !(hasPriorLocalDebt && isExplainedByLocalCycle);
      const detectedWithRate = allowDiscreteLease && rate !== null && excessPct >= QR_MIN_JUMP_EXCESS_PCT && !isPlausibleRecalRateStep;
      const coldStartDeltaPct = Math.max(0, deltaOfficial - safetyAttributedThisTickPct);
      const detectedColdStart = allowDiscreteLease && rate === null && coldStartDeltaPct >= QR_COLD_START_JUMP_PCT && effectiveDeltaCost <= QR_COLD_START_MAX_COST_USD;
      const shortfall = expectedDeltaPct - deltaOfficial;
      const isSignificantShortfall = st.activeLeases.length > 0 && expectedDeltaPct > 0 &&
        shortfall >= Math.max(QR_CONSUME_MIN_SHORTFALL_PCT, expectedDeltaPct * QR_CONSUME_SHORTFALL_RATIO);

      if (isPostRefundReplicaBounce || isAntiPhaseReplicaRise) {
        st.lastBounceAtMs = nowMs;
        st.idleUnexplainedAccumPct = 0;
        clearRaySamplingTrackers();
        eventKind = 'replica_flip';
      } else if (safetyReviewMatchedFully) {
        clearRaySamplingTrackers();
        eventKind = 'safety_review';
      } else if (allowForceExternal || isIdleExternalUsage) {
        const extAmt = allowForceExternal && excessPct > 0 ? excessPct : Math.max(0, idleExternalAmt - safetyAttributedThisTickPct);
        recordExternalDelta(extAmt);
        clearRaySamplingTrackers();
        eventKind = 'external_usage';
      } else if (!hasLocalPoolActivity && (!allowExternal || isBufferedIdleNoise || isExplainedByLocalCycle || localScanIncomplete || suppressIdleExternal)) {
        eventKind = 'idle';
      } else if (detectedWithRate || detectedColdStart) {
        const leaseRemaining = detectedWithRate ? excessPct : coldStartDeltaPct;
        const isTentative = externalActiveRecently || (st.hasExternalUsage && rate === null);
        const fromZeroCostRayAdvance = Boolean(isOnPoolRay && effectiveDeltaCost <= 1e-6 && hasRunningLocalSession);
        const bootstrapCandidate = Boolean(detectedColdStart && isCandidateBootstrapRayTick && rawDeltaCost >= 0.04);
        qrPushCappedLease(st, {
          amountPct: leaseRemaining, remainingPct: leaseRemaining,
          createdAtMs: nowMs, lastTouchedMs: nowMs, sessionCount: Math.max(1, safeSess10m || 1),
          confirmed: false, tentative: isTentative,
          ...(fromZeroCostRayAdvance ? { fromZeroCostRayAdvance: true } : {}),
          ...(bootstrapCandidate ? { bootstrapCandidate: true } : {}),
          unabsorbedNormalSteps: 0, unabsorbedExpectedPct: 0,
        });
        clearRaySamplingTrackers();
        eventKind = isTentative ? 'lease_tentative' : 'lease';
      } else if (isSignificantShortfall) {
        recordAbsorbedLeaseConsumption(shortfall, { markLagPromoted: false });
        clearRaySamplingTrackers();
        eventKind = 'consume';
      } else {
        let rejectedLease = false;
        if (st.activeLeases.length > 0 && effectiveDeltaCost >= 0.02 && expectedDeltaPct >= 0.02 && deltaOfficial >= expectedDeltaPct * QR_UNCONFIRMED_RATIO_FLOOR) {
          const maxLocalSessionLeases = Math.max(1, safeSess10m);
          for (let i = 0; i < st.activeLeases.length; ) {
            const lease = st.activeLeases[i];
            const newerLeasesAfter = st.activeLeases.length - 1 - i;
            const isSurplusSharedLease = Boolean(
              allowExternal && !localScanIncomplete && st.hasExternalUsage &&
                newerLeasesAfter >= Math.max(maxLocalSessionLeases, Math.floor(Number(lease.sessionCount) || 1))
            );
            if (!isSurplusSharedLease && (lease.confirmed || (!lease.tentative && safeSess10m > 1))) {
              i += 1;
              continue;
            }
            lease.unabsorbedNormalSteps = (lease.unabsorbedNormalSteps || 0) + 1;
            lease.unabsorbedExpectedPct = (lease.unabsorbedExpectedPct || 0) + expectedDeltaPct;
            let hitEvict = false;
            if (isSurplusSharedLease) {
              hitEvict = lease.unabsorbedNormalSteps >= QR_TENTATIVE_NORMAL_STEPS_EVICT && lease.unabsorbedExpectedPct >= 0.06;
            } else if (lease.tentative) {
              const leaseAgeMs =
                Number(lease.createdAtMs) > 0 && nowMs >= Number(lease.createdAtMs)
                  ? nowMs - Number(lease.createdAtMs)
                  : 0;
              const leaseBaseAmt = Math.max(Number(lease.amountPct) || 0, Number(lease.remainingPct) || 0);
              const isConcurrentTentative = safeSess10m > 1;
              const minTentativeAgeMs = isConcurrentTentative
                ? QR_TENTATIVE_MIN_AGE_CONCURRENT_MS
                : QR_TENTATIVE_MIN_AGE_SOLO_MS;
              const minTentativeSteps = isConcurrentTentative
                ? QR_TENTATIVE_CONCURRENT_STEPS_EVICT
                : QR_TENTATIVE_NORMAL_STEPS_EVICT;
              const minTentativePct = isConcurrentTentative
                ? Math.max(QR_UNCONFIRMED_NORMAL_PCT_EVICT, leaseBaseAmt * QR_TENTATIVE_CONCURRENT_LEASE_SHARE_EVICT)
                : Math.max(QR_TENTATIVE_NORMAL_PCT_EVICT, leaseBaseAmt * QR_TENTATIVE_SOLO_LEASE_SHARE_EVICT);
              hitEvict =
                leaseAgeMs >= minTentativeAgeMs &&
                lease.unabsorbedNormalSteps >= minTentativeSteps &&
                lease.unabsorbedExpectedPct >= minTentativePct;
            } else {
              hitEvict =
                lease.unabsorbedNormalSteps >= QR_UNCONFIRMED_NORMAL_STEPS_EVICT &&
                lease.unabsorbedExpectedPct >= QR_UNCONFIRMED_NORMAL_PCT_EVICT;
            }
            if (hitEvict) {
              const droppedPct = Math.max(0, Number(lease.remainingPct) || 0);
              const hadOtherConfirmedLease = st.activeLeases.some((l, idx) => idx !== i && l.confirmed);
              st.activeLeases.splice(i, 1);
              const effectiveLocalExp = st.ratePctPerUsd !== null && safeUnpriced === 0
                ? qrEstimateModelWeightedPct(st, safeModelCosts, safeCost, st.ratePctPerUsd, syntheticModelRates)
                : null;
              const remainingLeaseSum = qrSumLeases(st.activeLeases, { includeTentative: true });
              const safetyReviewPct = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
              const effectiveUnexplained = effectiveLocalExp !== null ? Math.max(0, safeUsed - remainingLeaseSum - safetyReviewPct - effectiveLocalExp) : null;
              const leaseRejectTol = Math.max(QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT, Math.max(0, Number(effectiveLocalExp) || 0) * QR_LEASE_REJECT_SURPLUS_RATIO);
              if (allowExternal && !localScanIncomplete && safeUnpriced === 0 && st.ratePctPerUsd !== null &&
                  (lease.tentative || isSurplusSharedLease || !hadOtherConfirmedLease) && effectiveUnexplained !== null && effectiveUnexplained >= leaseRejectTol) {
                const addableExt = Math.min(droppedPct, Math.max(0, effectiveUnexplained - Math.max(0, Number(st.externalUsedPct) || 0)));
                if (addableExt >= QR_MIN_DISPLAY_RESERVED_PCT) recordExternalDelta(addableExt);
              }
              rejectedLease = true;
            } else {
              i += 1;
            }
          }
        }
        if (rejectedLease) {
          st.recentAbsorbedLagPct = 0;
          st.lastAbsorbedLagAtMs = 0;
          st.lastAbsorbedLeaseMeta = null;
          clearRaySamplingTrackers();
        }

        let skipDirectRateSampleThisTick = false;
        const stepModelsCalibrated = qrAreStepModelsCalibrated(st, rawDeltaModelCosts, syntheticModelRates);
        if (!st.pendingRecalibration && !usedCarryOver && stepModelsCalibrated && st.activeLeases.length === 0 &&
            rawDeltaCost >= 0.04 && rate !== null && rawExpectedDeltaPct > deltaOfficial + 0.05 && deltaOfficial < rawExpectedDeltaPct * 0.7) {
          const unsettledRatio = qrClamp((rawExpectedDeltaPct - deltaOfficial) / rawExpectedDeltaPct, 0, 1);
          if (unsettledRatio * rawDeltaCost >= 0.01) {
            st.carryOverCostUsd = rawDeltaCost * unsettledRatio;
            st.carryOverAtMs = nowMs;
            st.carryOverModelCostsUsd = qrAddCostMapInto({}, rawDeltaModelCosts, unsettledRatio);
            skipDirectRateSampleThisTick = true;
          }
        }

        const suspiciousExternalInflation = Boolean(
          externalActiveRecently && rate !== null && expectedDeltaPct > 0 &&
            ((Array.isArray(st.rateWindow) && st.rateWindow.length >= 3 && excessPct >= Math.max(0.02, idleMinPct * 0.5) && deltaOfficial > expectedDeltaPct * 1.12) ||
              (excessPct >= (logWin === 'weekly' ? 0.02 : 0.05) && deltaOfficial > expectedDeltaPct * 1.45))
        );
        if (suspiciousExternalInflation) skipSlopeUpdate = true;

        const hasSafetyInterference = safetyAttributedThisTickPct > 0 || unmatchedSafetyCount > 0;
        const sampleOpts = { blockUpwardDriftReset: externalActiveRecently, useLowerCluster: externalActiveRecently };
        const sampleTarget = recal || st;
        const isCleanSampleMagnitude =
          isPlausibleRecalRateStep || deltaOfficial < QR_MIN_JUMP_EXCESS_PCT ||
          (rate !== null && Array.isArray(st.rateWindow) && st.rateWindow.length >= 1 && excessPct < QR_MIN_JUMP_EXCESS_PCT &&
            (deltaOfficial < 2.5 || (st.rateWindow.length >= 4 && Math.abs(excessPct) < Math.max(QR_MIN_JUMP_EXCESS_PCT, expectedDeltaPct * 0.25))));
        const hasNonAbsorbingConfirmedLeases =
          st.activeLeases.length > 0 && st.activeLeases.every((l) => l.confirmed && !l.tentative) &&
          rate !== null && expectedDeltaPct >= 0.08 && deltaOfficial >= expectedDeltaPct * 0.9 && deltaOfficial <= expectedDeltaPct * 1.12 && Math.abs(excessPct) < 0.05;

        let recordedDirectSample = false;
        if (!hasSafetyInterference && !rejectedLease && !suspiciousExternalInflation && !usedCarryOver && !skipDirectRateSampleThisTick &&
            (st.activeLeases.length === 0 || hasNonAbsorbingConfirmedLeases) && outsideBounceCooldown && !pendingValid &&
            rawDeltaCost >= 0.04 && deltaUnpriced === 0 && deltaOfficial > 0.005 && isCleanSampleMagnitude) {
          qrRecordRateSample(sampleTarget, deltaOfficial / rawDeltaCost, sampleOpts);
          if (isPureSingleModelStep) {
            const mr = qrGetOrCreateModelRate(sampleTarget, dominantModelKey, nowMs);
            qrRecordRateSample(mr, deltaOfficial / dominantModelDeltaUsd, sampleOpts);
            mr.lastSeenMs = nowMs;
          }
          recordedDirectSample = true;
        }

        const noModelBreakdown = Object.keys(safeModelCosts).length === 0;
        if (!hasSafetyInterference && !rejectedLease && !suspiciousExternalInflation && st.activeLeases.length === 0 &&
            outsideBounceCooldown && deltaUnpriced === 0 && deltaOfficial > 0.005 && (isPureSingleModelStep || noModelBreakdown) &&
            (isOnPoolRay || !dualWindowAvailable)) {
          qrSampleHighBurnRayStep(st, sampleTarget, {
            isPureSingleModelStep, dominantModelKey, dominantModelDeltaUsd, rawDeltaCost, deltaOfficial,
            pendingValid, isOnPoolRay, externalActiveRecently, recordedDirectSample, sampleOpts, nowMs,
          });
        } else if (hasSafetyInterference || suspiciousExternalInflation) {
          clearRaySamplingTrackers();
        }
        eventKind = rejectedLease ? 'lease_rejected' : 'normal';
      }
      clearPendingCost();
    }

    function observeLaggedCost() {
      const arrivedForIdleOffset = rate !== null ? qrEstimateModelWeightedPct(st, rawDeltaModelCosts, rawDeltaCost, rate, syntheticModelRates) : 0;
      if ((Number(st.idleUnexplainedAccumPct) || 0) > 0 && arrivedForIdleOffset > 0) {
        st.idleUnexplainedAccumPct = Math.max(0, (Number(st.idleUnexplainedAccumPct) || 0) - arrivedForIdleOffset);
        if (st.idleUnexplainedAccumPct < 1e-4) st.idleUnexplainedAccumPct = 0;
      } else {
        st.idleUnexplainedAccumPct = 0;
      }
      const hasBufferedLeaseCost = st.pendingCostUsd > 0 && st.pendingCostSinceMs > 0;
      if (st.activeLeases.length > 0) {
        const accCost = rawDeltaCost + (hasBufferedLeaseCost ? st.pendingCostUsd : 0);
        const accModelCosts = { ...rawDeltaModelCosts };
        if (hasBufferedLeaseCost) qrAddCostMapInto(accModelCosts, st.pendingModelCostsUsd);
        const sinceMs = hasBufferedLeaseCost ? st.pendingCostSinceMs : nowMs;
        if (nowMs - sinceMs >= QR_CONSUME_LAG_GRACE_MS) {
          const consumedPct = qrEstimateModelWeightedPct(st, accModelCosts, accCost, rate, syntheticModelRates);
          expectedDeltaPct = consumedPct;
          excessPct = deltaOfficial - expectedDeltaPct;
          if (consumedPct > 0) recordAbsorbedLeaseConsumption(consumedPct, { markLagPromoted: true });
          clearPendingCost();
          eventKind = 'consume';
        } else {
          st.pendingCostUsd = accCost;
          st.pendingCostAtMs = nowMs;
          st.pendingCostSinceMs = sinceMs;
          st.pendingModelCostsUsd = accModelCosts;
          eventKind = 'lag_pending';
        }
      } else {
        const fullCyclePreview = qrComputeCycleUnexplained(st, safeUsed, safeCost, safeModelCosts, safeUnpriced, syntheticModelRates);
        const fitsInsideCurrentOfficial =
          !fullCyclePreview.isCalibrated ||
          fullCyclePreview.localExpectedPct <= safeUsed + fullCyclePreview.localCoverTolerance;
        const withinScanLagWindow =
          fitsInsideCurrentOfficial &&
          (Number(st.externalUsedPct) || 0) > 0 && st.lastExternalUsageAtMs > 0 &&
          nowMs >= st.lastExternalUsageAtMs && nowMs - st.lastExternalUsageAtMs <= QR_EXTERNAL_SCAN_LAG_RECONCILE_MS && rate !== null;
        let remainingLagCost = baseDeltaCost;
        if (withinScanLagWindow) {
          const arrivedLocalPct = qrEstimateModelWeightedPct(st, rawDeltaModelCosts, rawDeltaCost, rate, syntheticModelRates);
          if (arrivedLocalPct > 0) {
            const prevExtPct = Number(st.externalUsedPct) || 0;
            const offsetPct = Math.min(prevExtPct, arrivedLocalPct);
            st.externalUsedPct = Math.max(0, prevExtPct - offsetPct);
            if (st.externalUsedPct < QR_MIN_DISPLAY_RESERVED_PCT) {
              st.externalUsedPct = 0;
              if ((Number(st.externalEvents) || 0) <= 1) {
                st.hasExternalUsage = false;
                st.externalEvents = 0;
                st.lastExternalUsageAtMs = 0;
              }
            }
            remainingLagCost = Math.max(0, baseDeltaCost - rawDeltaCost * Math.min(1, offsetPct / arrivedLocalPct));
          }
        }
        if (remainingLagCost > 1e-6) {
          st.pendingCostUsd = remainingLagCost;
          st.pendingCostAtMs = nowMs;
          st.pendingCostSinceMs = pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
          st.pendingModelCostsUsd = remainingLagCost >= baseDeltaCost - 1e-6 ? baseDeltaModelCosts : {};
          eventKind = 'lag_pending';
        } else {
          clearPendingCost();
          eventKind = 'normal';
        }
      }
    }

    function observeBufferedLeaseCost() {
      const consumedPct = qrEstimateModelWeightedPct(st, st.pendingModelCostsUsd, st.pendingCostUsd, rate, syntheticModelRates);
      expectedDeltaPct = consumedPct;
      excessPct = deltaOfficial - expectedDeltaPct;
      if (consumedPct > 0) recordAbsorbedLeaseConsumption(consumedPct, { markLagPromoted: true });
      clearPendingCost();
      eventKind = 'consume';
    }

    function finalizeBucketObservation() {
      st.lastQuotaTs = safeFetchTs;
      st.lastOfficialUsedPct = safeUsed;
      st.lastCycleCostUsd = safeCost;
      st.lastCycleCalls = safeCalls;
      st.lastPricedTokens = safePricedTokens;
      st.lastModelCostsUsd = safeModelCosts;
      st.lastUnpricedCalls = safeUnpriced;

      const pruneRes = qrPruneExpiredLeases(st, nowMs);
      qrRecordExpiredConfirmedLeaseBuffer(st, pruneRes.expiredConfirmedPct, nowMs);
      const tentativeAttributedPct = allowExternal && pruneRes.expiredTentativePct > 0
        ? qrReconcileExpiredTentativeLeases(st, {
            expiredTentativePct: pruneRes.expiredTentativePct, latestTentativeCreatedAtMs: pruneRes.latestTentativeCreatedAtMs,
            safeUsed, safeCost, safeModelCosts, safeUnpriced, localScanIncomplete, syntheticModelRates, nowMs,
          })
        : 0;
      const trimRes = qrTrimSurplusSharedLeases(st, {
        safeUsed, safeCost, safeModelCosts, safeUnpriced, safeSess10m,
        localScanIncomplete, allowExternal, syntheticModelRates, nowMs,
      });
      const totalAttributedExt = tentativeAttributedPct + trimRes.trimmedAttributedPct;
      const totalPrunedLeases = pruneRes.prunedCount + trimRes.trimmedCount;
      if (totalAttributedExt > 0 && eventKind === 'idle') eventKind = 'external_usage';
      else if (totalPrunedLeases > 0 && eventKind === 'idle') eventKind = 'expire';

      const prevDensity = st.usdPerMTok;
      qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
      const extReconciled = qrReconcileExternalUsageBound(st, safeUsed, safeCost, safeModelCosts, nowMs, {
        localScanIncomplete, hasRunningLocalSession, suppressIdleExternal, peerHasExternalUsage: resolveEffectivePeerExt(),
        observedCycleSafetyPct, observedSafetyLatestMs, hasObservedSafetyAuthority,
        safeCalls, detectExternalUsage: allowExternal, syntheticModelRates,
      });
      const netLocalUsed = qrComputeNetLocalUsedPct(st, safeUsed);
      if (totalPrunedLeases > 0) qrResetSlopeAnchor(st, netLocalUsed, safeCost, safeCalls, safeUnpriced);
      else if (!skipSlopeUpdate) qrUpdateSlopeSamples(st, netLocalUsed, safeCost, safeCalls, safeUnpriced);

      if (!deferRecalCommit && st.pendingRecalibration && qrIsPendingRecalReady(st) && qrCommitPendingRecalibration(st)) {
        eventKind = 'recalibrate';
      }

      const out = qrFormatOutput(st, safeUsed, syntheticModelRates);
      if (eventKind !== 'idle') {
        recordLog(eventKind, { deltaOfficial, rawDeltaCost, expectedDeltaPct, excessPct, ...out });
      } else if (extReconciled) {
        persistIfNeeded('external_usage', nowMs);
      } else if (clearedDisabledExternal || (prevDensity === null && st.usdPerMTok !== null)) {
        persistIfNeeded('normal', nowMs);
      }
      return out;
    }
  }

  return observeBucket;
}
