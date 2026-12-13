/**
 * @fileoverview 实验性配额预占估算器（`quota/reservation-tracker.mjs`）。
 *
 * 基于分布式配额租约、双窗 2D 真实消耗射线和五层守恒状态机：
 * 1. 5h 桶和周限桶独立追踪租约，在线求解池结构比并回溯解锁高权重模型冷启动；
 * 2. 多高消耗会话并发时支持多笔租约线性叠加，真实消耗按换算率扣减或可逆回充；
 * 3. 上游退还租约时结合已结算花费和对侧窗口印证按 FIFO 核销；
 * 4. 轻量 O(1) 状态机配合 DATA_DIR 节流持久化，重启和热更新后自动恢复。
 */

import {
  QR_EXTERNAL_ACTIVE_WINDOW_MS, QR_EXTERNAL_MIN_IDLE_5H_DELTA_PCT, QR_MAX_EVENT_LOG, QR_MAX_TRACKED_BUCKETS,
  QR_MIN_DISPLAY_RESERVED_PCT, QR_MODEL_RATE_MIN_UI_SAMPLES, QR_PERSIST_MIN_INTERVAL_MS, QR_RATE_WINDOW_SIZE,
  QR_RECAL_SOLO_FALLBACK_SAMPLES, QR_STATE_SCHEMA_VERSION,
  qrClamp, qrClampRate, qrClampUsdPerMTok, qrCommitPendingRecalibration, qrComputeMedian,
  qrCreateEmptyBucketState, qrCreatePendingRecalibration, qrDetectBucketReset, qrEmptyBucketOutput, qrFormatOutput,
  qrGetPendingRecalSampleCount, qrHasCalibratedHistory, qrIsPendingRecalReady,
  qrResolveActiveExpiredLeaseBuffer, qrResolveBucketEffectiveDeltaCost, qrResolveExactUsedPct,
  qrSanitizeModelCosts, qrSanitizeModelDensities, qrSanitizePersistedLeases, qrSanitizePersistedModelRates,
  qrSanitizePersistedPendingDrop, qrSanitizePersistedPendingRecalibration, qrSanitizeSlopeSamples,
  qrSerializePendingRecalibration,
} from './reservation-math.mjs';
import {
  qrApplyRetroactiveBootstrapMatch, qrArePlanTiersIncompatible, qrBuildCrossWindowSyntheticModelRates,
  qrBuildPoolRateEstimate, qrCollectUnmatchedHeavySafetyEvents, qrComputeObservedCycleSafetyPct,
  qrComputeSiblingConfirmedSpend, qrDecomposeDualWindowTick, qrDetectCrossWindowRateInversion,
  qrDetectProportionalExternalJump, qrDetectStaleFiveHRateDeadlock, qrIsSafetyReviewEligiblePool,
  qrMergeCompatiblePlanTier, qrNormalizePlanTier, qrReconcileExternalUsageBound,
  qrResetBucketForRegimeChange, qrResolvePoolWindowRatio,
} from './reservation-estimates.mjs';
import { createQuotaBucketObserver } from './reservation-observe.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { QUOTA_RESERVATION_STATE_FILE, lsRuntimeEndpoint } from '../core/environment.mjs';
import { createDeferredPersistTimer, loadJson, saveJson } from '../storage/cache/json-files.mjs';

function qrSanitizePersistedBucket(raw, { preserveRate = true } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const lastOfficial = raw.lastOfficialUsedPct !== undefined && raw.lastOfficialUsedPct !== null && Number.isFinite(Number(raw.lastOfficialUsedPct))
    ? qrClamp(Number(raw.lastOfficialUsedPct), 0, 100)
    : null;
  const rateWindow = preserveRate && Array.isArray(raw.rateWindow)
    ? raw.rateWindow.map((v) => qrClampRate(Number(v))).filter((v) => v !== null).slice(-QR_RATE_WINDOW_SIZE)
    : [];
  const rate = preserveRate
    ? rateWindow.length > 0
      ? qrClampRate(qrComputeMedian(rateWindow))
      : raw.ratePctPerUsd !== undefined && raw.ratePctPerUsd !== null ? qrClampRate(Number(raw.ratePctPerUsd)) : null
    : null;
  return {
    ...qrCreateEmptyBucketState(),
    planTier: qrNormalizePlanTier(raw.planTier),
    resetTimeMs: Math.max(0, Number(raw.resetTimeMs) || 0),
    lastQuotaTs: Math.max(0, Number(raw.lastQuotaTs) || 0),
    lastOfficialUsedPct: lastOfficial,
    lastCycleCostUsd: Math.max(0, Number(raw.lastCycleCostUsd) || 0),
    lastCycleCalls: Math.max(0, Math.floor(Number(raw.lastCycleCalls) || 0)),
    lastPricedTokens: Math.max(0, Math.floor(Number(raw.lastPricedTokens) || 0)),
    lastModelCostsUsd: qrSanitizeModelCosts(raw.lastModelCostsUsd),
    lastUnpricedCalls: Math.max(0, Number(raw.lastUnpricedCalls) || 0),
    usdPerMTok: preserveRate ? qrClampUsdPerMTok(raw.usdPerMTok) : null,
    priorUsdPerMTok: preserveRate ? qrClampUsdPerMTok(raw.priorUsdPerMTok ?? raw.usdPerMTok) : null,
    modelUsdPerMTok: qrSanitizeModelDensities(raw.modelUsdPerMTok, { preserveRate }),
    priorModelUsdPerMTok: qrSanitizeModelDensities(raw.priorModelUsdPerMTok ?? raw.modelUsdPerMTok, { preserveRate }),
    slopeSamples: preserveRate ? qrSanitizeSlopeSamples(raw.slopeSamples) : [],
    ratePctPerUsd: rate,
    rateSamples: preserveRate ? Math.max(rateWindow.length, Math.floor(Number(raw.rateSamples) || 0)) : 0,
    rateWindow,
    modelRates: qrSanitizePersistedModelRates(raw.modelRates, { preserveRate }),
    pendingRecalibration: qrSanitizePersistedPendingRecalibration(raw.pendingRecalibration, { preserveRate }),
    activeLeases: qrSanitizePersistedLeases(raw.activeLeases),
    pendingDrop: preserveRate ? qrSanitizePersistedPendingDrop(raw.pendingDrop) : null,
    lastBounceAtMs: Math.max(0, Number(raw.lastBounceAtMs) || 0),
    lastRefundAtMs: Math.max(0, Number(raw.lastRefundAtMs) || 0),
    lastRefundPct: Math.max(0, Number(raw.lastRefundPct) || 0),
    lastRefundHighWaterPct: qrClamp(Math.max(0, Number(raw.lastRefundHighWaterPct) || 0), 0, 100),
    hasExternalUsage: raw.hasExternalUsage === true,
    lastExternalUsageAtMs: Math.max(0, Number(raw.lastExternalUsageAtMs) || 0),
    externalUsedPct: Math.max(0, Number(raw.externalUsedPct) || 0),
    externalEvents: Math.max(0, Math.floor(Number(raw.externalEvents) || 0)),
    safetyReviewUsedPct: Math.max(0, Number(raw.safetyReviewUsedPct) || 0),
    safetyReviewEvents: Math.max(0, Math.floor(Number(raw.safetyReviewEvents) || 0)),
    lastSafetyReviewAtMs: Math.max(0, Number(raw.lastSafetyReviewAtMs) || 0),
    lastAttributedSafetyEventMs: Math.max(0, Number(raw.lastAttributedSafetyEventMs) || 0),
    expiredLeaseBufferPct: Math.max(0, Number(raw.expiredLeaseBufferPct) || 0),
    expiredLeaseAtMs: Math.max(0, Number(raw.expiredLeaseAtMs) || 0),
    cleanLiveResetAtMs: Math.max(0, Number(raw.cleanLiveResetAtMs) || 0),
  };
}

function qrIsPeerExternalValidForTarget(allowExternal, targetSt, peerSt, peerExtTs = null) {
  if (!allowExternal || !peerSt?.hasExternalUsage) return false;
  const liveResetMs = Number(targetSt?.cleanLiveResetAtMs) || 0;
  if (!(liveResetMs > 0)) return true;
  const effPeerTs = peerExtTs !== null ? Number(peerExtTs) || 0 : Number(peerSt?.lastExternalUsageAtMs) || 0;
  return effPeerTs >= liveResetMs;
}

/**
 * 创建独立的配额预占状态追踪器（支持可选持久化钩子和单元测试隔离）。
 *
 * @param {{ loadState?: () => object|null, saveState?: (payload: object) => void }} [options]
 */
export function createQuotaReservationTracker({
  loadState = null,
  saveState = null,
  persistMinIntervalMs = QR_PERSIST_MIN_INTERVAL_MS,
  enableTrailingTimer = false,
} = {}) {
  const buckets = new Map();
  const poolBootstraps = new Map();
  const eventLog = [];
  let hydrated = typeof loadState !== 'function';
  let lastPersistMs = 0;
  let dirty = false;
  let batchingDepth = 0;
  let batchPendingEvent = null;
  const minPersistIntervalMs = Math.max(0, Number(persistMinIntervalMs) || 0);
  const persistTimer = createDeferredPersistTimer(() => flush(Date.now()), enableTrailingTimer);

  function ensureHydrated() {
    if (hydrated) return;
    hydrated = true;
    try {
      const persisted = loadState?.();
      if (!persisted || typeof persisted !== 'object') return;
      const isCurrentSchema = Number(persisted.version) === QR_STATE_SCHEMA_VERSION;
      if (persisted.buckets && typeof persisted.buckets === 'object') {
        for (const [k, rawSt] of Object.entries(persisted.buckets).slice(-QR_MAX_TRACKED_BUCKETS)) {
          const clean = qrSanitizePersistedBucket(rawSt, { preserveRate: isCurrentSchema });
          if (k && clean) buckets.set(k, clean);
        }
      }
      if (Array.isArray(persisted.events)) {
        eventLog.push(...persisted.events.filter((e) => e && typeof e === 'object' && typeof e.ts === 'string').slice(-QR_MAX_EVENT_LOG));
      }
    } catch {
      // 忽略损坏的持久化状态，自动从空白基线重建
    }
  }

  function serializeState(nowMs = Date.now()) {
    const serializedBuckets = {};
    for (const [k, st] of buckets.entries()) {
      const serializedModelRates = {};
      for (const [mKey, mr] of Object.entries(st.modelRates || {})) {
        if (!mr || mr.ratePctPerUsd === null) continue;
        serializedModelRates[mKey] = {
          ratePctPerUsd: mr.ratePctPerUsd,
          rateSamples: mr.rateSamples,
          rateWindow: mr.rateWindow,
          lastSeenMs: mr.lastSeenMs,
        };
      }
      const serializedRecal = qrSerializePendingRecalibration(st.pendingRecalibration);
      serializedBuckets[k] = {
        ...(st.planTier ? { planTier: st.planTier } : {}),
        resetTimeMs: st.resetTimeMs,
        lastQuotaTs: st.lastQuotaTs,
        lastOfficialUsedPct: st.lastOfficialUsedPct,
        lastCycleCostUsd: st.lastCycleCostUsd,
        lastCycleCalls: st.lastCycleCalls || 0,
        lastPricedTokens: st.lastPricedTokens || 0,
        lastModelCostsUsd: st.lastModelCostsUsd || {},
        lastUnpricedCalls: st.lastUnpricedCalls,
        ...(st.usdPerMTok !== null && Number.isFinite(st.usdPerMTok) ? { usdPerMTok: +st.usdPerMTok.toFixed(4) } : {}),
        ...(st.priorUsdPerMTok !== null && Number.isFinite(st.priorUsdPerMTok) ? { priorUsdPerMTok: +st.priorUsdPerMTok.toFixed(4) } : {}),
        ...(st.modelUsdPerMTok && Object.keys(st.modelUsdPerMTok).length > 0 ? { modelUsdPerMTok: st.modelUsdPerMTok } : {}),
        ...(st.priorModelUsdPerMTok && Object.keys(st.priorModelUsdPerMTok).length > 0 ? { priorModelUsdPerMTok: st.priorModelUsdPerMTok } : {}),
        ...(Array.isArray(st.slopeSamples) && st.slopeSamples.length > 0 ? { slopeSamples: st.slopeSamples } : {}),
        ratePctPerUsd: st.ratePctPerUsd,
        rateSamples: st.rateSamples,
        rateWindow: st.rateWindow,
        modelRates: serializedModelRates,
        ...(serializedRecal ? { pendingRecalibration: serializedRecal } : {}),
        activeLeases: st.activeLeases,
        pendingDrop: st.pendingDrop,
        lastBounceAtMs: st.lastBounceAtMs,
        lastRefundAtMs: st.lastRefundAtMs,
        lastRefundPct: st.lastRefundPct,
        ...(Number(st.lastRefundHighWaterPct) > 0 ? { lastRefundHighWaterPct: +Number(st.lastRefundHighWaterPct).toFixed(4) } : {}),
        hasExternalUsage: Boolean(st.hasExternalUsage),
        lastExternalUsageAtMs: st.lastExternalUsageAtMs || 0,
        externalUsedPct: +(Number(st.externalUsedPct) || 0).toFixed(3),
        externalEvents: Math.max(0, Math.floor(Number(st.externalEvents) || 0)),
        ...(Number(st.safetyReviewUsedPct) > 0 ? { safetyReviewUsedPct: +(Number(st.safetyReviewUsedPct) || 0).toFixed(3) } : {}),
        ...(Number(st.safetyReviewEvents) > 0 ? { safetyReviewEvents: Math.max(0, Math.floor(Number(st.safetyReviewEvents) || 0)) } : {}),
        ...(Number(st.lastSafetyReviewAtMs) > 0 ? { lastSafetyReviewAtMs: Number(st.lastSafetyReviewAtMs) || 0 } : {}),
        ...(Number(st.lastAttributedSafetyEventMs) > 0 ? { lastAttributedSafetyEventMs: Number(st.lastAttributedSafetyEventMs) || 0 } : {}),
        ...(qrResolveActiveExpiredLeaseBuffer(st, nowMs) > 0
          ? { expiredLeaseBufferPct: +Number(st.expiredLeaseBufferPct || 0).toFixed(4), expiredLeaseAtMs: Number(st.expiredLeaseAtMs) || 0 }
          : {}),
        ...(Number(st.cleanLiveResetAtMs) > 0 ? { cleanLiveResetAtMs: Number(st.cleanLiveResetAtMs) || 0 } : {}),
      };
    }
    return { version: QR_STATE_SCHEMA_VERSION, savedAt: new Date(nowMs).toISOString(), buckets: serializedBuckets, events: eventLog.slice(-QR_MAX_EVENT_LOG) };
  }

  function persistNow(nowMs) {
    if (typeof saveState !== 'function') return false;
    persistTimer.clear();
    lastPersistMs = nowMs;
    dirty = false;
    try {
      saveState(serializeState(nowMs));
      return true;
    } catch {
      // 持久化失败不影响内存态主流程
      return false;
    }
  }

  function persistIfNeeded(eventKind, nowMs) {
    if (typeof saveState !== 'function') return;
    if (!eventKind || eventKind === 'idle' || eventKind === 'lag_pending' || eventKind === 'drop_pending' || eventKind === 'replica_flip' || eventKind === 'lease_tentative') {
      return;
    }
    const isUrgent = eventKind === 'lease' || eventKind === 'lease_rejected' || eventKind === 'external_usage' ||
      eventKind === 'refund' || eventKind === 'reset' || eventKind === 'recalibrate' || eventKind === 'expire';
    if (batchingDepth > 0) {
      if (isUrgent || !batchPendingEvent) batchPendingEvent = isUrgent ? 'lease' : eventKind;
      return;
    }
    dirty = true;
    if (!isUrgent && lastPersistMs > 0 && minPersistIntervalMs > 0) {
      const elapsed = nowMs - lastPersistMs;
      if (elapsed >= 0 && elapsed < minPersistIntervalMs) {
        persistTimer.schedule(minPersistIntervalMs - elapsed);
        return;
      }
    }
    persistNow(nowMs);
  }

  function flush(nowMs = Date.now()) {
    if (!dirty) {
      persistTimer.clear();
      return false;
    }
    return persistNow(nowMs);
  }

  function appendEventLog(entry, nowMs) {
    eventLog.push(entry);
    if (eventLog.length > QR_MAX_EVENT_LOG) eventLog.splice(0, eventLog.length - QR_MAX_EVENT_LOG);
    persistIfNeeded(entry.event, nowMs);
  }

  function getOrCreateBucket(bucketKey) {
    let st = buckets.get(bucketKey);
    if (st) {
      buckets.delete(bucketKey);
      buckets.set(bucketKey, st);
      return st;
    }
    if (buckets.size >= QR_MAX_TRACKED_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
    st = qrCreateEmptyBucketState();
    buckets.set(bucketKey, st);
    return st;
  }

  function getOrCreatePoolBootstrap(poolScopeKey) {
    let boot = poolBootstraps.get(poolScopeKey);
    if (boot) {
      poolBootstraps.delete(poolScopeKey);
      poolBootstraps.set(poolScopeKey, boot);
      return boot;
    }
    if (poolBootstraps.size >= QR_MAX_TRACKED_BUCKETS) {
      const oldestKey = poolBootstraps.keys().next().value;
      if (oldestKey !== undefined) poolBootstraps.delete(oldestKey);
    }
    boot = { lockedRatio: null, ticks: [] };
    poolBootstraps.set(poolScopeKey, boot);
    return boot;
  }

  const observeBucket = createQuotaBucketObserver({ ensureHydrated, getOrCreateBucket, appendEventLog, persistIfNeeded });

  function updatePools({
    endpointId = 'local', accountScope = '', planTier = '', quotaPoolsMap = null, poolCycleStats = null,
    runningPoolKeys = null, hasUnknownRunningPool = false, localScanIncomplete = false, safetyMonitor = null,
    detectExternalUsage = true, quotaFetchedAtMs = 0, nowMs = Date.now(),
  } = {}) {
    if (!(quotaPoolsMap instanceof Map) || quotaPoolsMap.size === 0) return;
    ensureHydrated();
    const allowExternal = detectExternalUsage !== false;
    const normalizedAccountScope = String(accountScope || '').trim().toLowerCase();
    const normalizedPlanTier = qrNormalizePlanTier(planTier);
    const endpointPrefix = `${String(endpointId || 'local')}::`;
    const scopePrefix = `${endpointPrefix}${normalizedAccountScope}`;
    const recentAccountCutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;
    const recentActiveAccounts = new Set();
    if (normalizedAccountScope) recentActiveAccounts.add(normalizedAccountScope);
    for (const [bKey, bSt] of buckets.entries()) {
      if (!bKey.startsWith(endpointPrefix) || !bSt || (Number(bSt.lastQuotaTs) || 0) < recentAccountCutoffMs) continue;
      const bAcct = bKey.slice(endpointPrefix.length).split('::')[0] || '';
      if (bAcct && ((Number(bSt.lastCycleCalls) || 0) > 0 || (Number(bSt.lastOfficialUsedPct) || 0) > 0.05)) {
        recentActiveAccounts.add(bAcct);
      }
    }
    const allowUntaggedSafety = recentActiveAccounts.size <= 1;

    batchingDepth += 1;
    try {
      for (const [poolKey, poolObj] of quotaPoolsMap.entries()) {
        if (!poolObj || typeof poolObj !== 'object' || (!poolObj.has5h && !poolObj.hasWeekly)) continue;
        const pStats = poolCycleStats instanceof Map ? poolCycleStats.get(poolKey) : null;
        const recent10m = pStats?.recent10m || null;
        const poolLastActivityMs = Number(recent10m?.lastActivityMs) || 0;
        const activeSessionCount10m = Number(recent10m?.activeSessionCount) || 0;
        const recent10mCostUsd = Number(recent10m?.costUsd) || 0;
        const hasRunningLocalSession = Boolean(hasUnknownRunningPool || (runningPoolKeys instanceof Set && runningPoolKeys.has(poolKey)));

        const key5h = `${scopePrefix}::${poolKey}::5h`;
        const keyWk = `${scopePrefix}::${poolKey}::weekly`;
        const used5hExact = poolObj.has5h ? qrResolveExactUsedPct(poolObj, '5h') : null;
        const usedWkExact = poolObj.hasWeekly ? qrResolveExactUsedPct(poolObj, 'weekly') : null;
        const reset5hMs = parseIsoMs(poolObj.resetTime);
        const resetWkMs = parseIsoMs(poolObj.weeklyResetTime);
        const cost5hUsd = pStats?.exactCost5hUsd ?? pStats?.cycle5h?.costUsd ?? 0;
        const costWkUsd = pStats?.exactCostWeeklyUsd ?? pStats?.cycleWeekly?.costUsd ?? 0;
        const calls5h = pStats?.cycle5h?.calls || 0;
        const callsWk = pStats?.cycleWeekly?.calls || 0;
        const unpriced5h = pStats?.cycle5h?.unpricedCalls || 0;
        const unpricedWk = pStats?.cycleWeekly?.unpricedCalls || 0;
        const pricedTokens5h = pStats?.pricedTokens5h ?? (unpriced5h === 0 ? pStats?.cycle5h?.tokens || 0 : 0);
        const pricedTokensWk = pStats?.pricedTokensWeekly ?? (unpricedWk === 0 ? pStats?.cycleWeekly?.tokens || 0 : 0);
        const modelCosts5h = pStats?.modelCosts5h || null;
        const modelCostsWk = pStats?.modelCostsWeekly || null;
        const modelTokens5h = pStats?.modelTokens5h || null;
        const modelTokensWk = pStats?.modelTokensWeekly || null;

        const prev5hSt = buckets.get(key5h) || null;
        const prevWkSt = buckets.get(keyWk) || null;
        const isSafetyPool = Boolean(safetyMonitor && qrIsSafetyReviewEligiblePool(poolKey, poolObj));

        const prev5hTier = prev5hSt?.planTier || '';
        const prevWkTier = prevWkSt?.planTier || '';
        const planTierChanged = Boolean(normalizedPlanTier) &&
          (qrArePlanTiersIncompatible(prev5hTier, normalizedPlanTier) || qrArePlanTiersIncompatible(prevWkTier, normalizedPlanTier));
        const crossWindowInverted = !planTierChanged && qrDetectCrossWindowRateInversion(prev5hSt, prevWkSt);
        const poolScopeKey = `${scopePrefix}::${poolKey}`;
        if (planTierChanged || crossWindowInverted) {
          const reason = planTierChanged ? 'plan_tier_change' : 'cross_window_inversion';
          const effectiveTier = normalizedPlanTier || prevWkTier || prev5hTier || '';
          poolBootstraps.delete(poolScopeKey);
          if (prev5hSt) qrResetBucketForRegimeChange(prev5hSt, { nextPlanTier: effectiveTier, resetBaseline: planTierChanged });
          if (prevWkSt) qrResetBucketForRegimeChange(prevWkSt, { nextPlanTier: effectiveTier, resetBaseline: planTierChanged });
          appendEventLog({ ts: new Date(nowMs).toISOString(), pool: poolKey, win: 'pool', event: 'reset', reason, prevTier: prev5hTier || prevWkTier || '', nextTier: effectiveTier }, nowMs);
        } else {
          let tierStamped = false;
          if (prev5hSt && normalizedPlanTier) {
            const next5hTier = qrMergeCompatiblePlanTier(prev5hSt.planTier, normalizedPlanTier);
            if (next5hTier !== prev5hSt.planTier) { prev5hSt.planTier = next5hTier; tierStamped = true; }
          }
          if (prevWkSt && normalizedPlanTier) {
            const nextWkTier = qrMergeCompatiblePlanTier(prevWkSt.planTier, normalizedPlanTier);
            if (nextWkTier !== prevWkSt.planTier) { prevWkSt.planTier = nextWkTier; tierStamped = true; }
          }
          if (tierStamped) persistIfNeeded('normal', nowMs);
        }

        const hasObservedSafetyAuthority = Boolean(isSafetyPool && safetyMonitor?.hasActiveSources === true);
        const unmatchedHeavy5h = isSafetyPool ? qrCollectUnmatchedHeavySafetyEvents(prev5hSt, safetyMonitor, quotaFetchedAtMs, nowMs, { accountScope: normalizedAccountScope }) : { count: 0, latestTsMs: 0, totalChars: 0 };
        const unmatchedHeavyWk = isSafetyPool ? qrCollectUnmatchedHeavySafetyEvents(prevWkSt, safetyMonitor, quotaFetchedAtMs, nowMs, { accountScope: normalizedAccountScope }) : { count: 0, latestTsMs: 0, totalChars: 0 };
        const obsSafety5h = isSafetyPool
          ? qrComputeObservedCycleSafetyPct(prev5hSt, safetyMonitor, '5h', reset5hMs, nowMs, prev5hSt?.ratePctPerUsd, { accountScope: normalizedAccountScope, allowUntagged: allowUntaggedSafety, cycleCalls: calls5h, cycleCostUsd: cost5hUsd })
          : { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
        const obsSafetyWk = isSafetyPool
          ? qrComputeObservedCycleSafetyPct(prevWkSt, safetyMonitor, 'weekly', resetWkMs, nowMs, prevWkSt?.ratePctPerUsd, { accountScope: normalizedAccountScope, allowUntagged: allowUntaggedSafety, cycleCalls: callsWk, cycleCostUsd: costWkUsd })
          : { estPct: 0, latestEventMs: 0, heavyCalls: 0 };

        if (!planTierChanged && !crossWindowInverted && qrDetectStaleFiveHRateDeadlock(prev5hSt, prevWkSt, {
          used5hExact, cost5hUsd, calls5h, unpriced5h, safety5hPct: Math.max(Number(prev5hSt?.safetyReviewUsedPct) || 0, obsSafety5h.estPct || 0),
        })) {
          const effectiveTier = normalizedPlanTier || prev5hSt?.planTier || prevWkSt?.planTier || '';
          qrResetBucketForRegimeChange(prev5hSt, { nextPlanTier: effectiveTier });
          appendEventLog({ ts: new Date(nowMs).toISOString(), pool: poolKey, win: '5h', event: 'reset', reason: 'stale_5h_deadlock', nextTier: effectiveTier }, nowMs);
        }

        const peerExtTs5h = allowExternal ? Number(prevWkSt?.lastExternalUsageAtMs) || 0 : 0;
        const peerExtTsWk = allowExternal ? Number(prev5hSt?.lastExternalUsageAtMs) || 0 : 0;
        const latestPoolExtTs = Math.max(peerExtTs5h, peerExtTsWk);
        const poolExternalActiveRecently = allowExternal && latestPoolExtTs > 0 && nowMs >= latestPoolExtTs && nowMs - latestPoolExtTs <= QR_EXTERNAL_ACTIVE_WINDOW_MS;

        const dualWindowAvailable = used5hExact !== null && usedWkExact !== null;
        const poolBootState = dualWindowAvailable ? getOrCreatePoolBootstrap(poolScopeKey) : null;
        const params5h = { officialUsedPct: used5hExact, resetTimeMs: reset5hMs, quotaFetchedAtMs, cycleCostUsd: cost5hUsd, modelCostsUsd: modelCosts5h, unpricedCalls: unpriced5h, nowMs };
        const paramsWk = { officialUsedPct: usedWkExact, resetTimeMs: resetWkMs, quotaFetchedAtMs, cycleCostUsd: costWkUsd, modelCostsUsd: modelCostsWk, unpricedCalls: unpricedWk, nowMs };
        const dualDecomp = dualWindowAvailable ? qrDecomposeDualWindowTick(prev5hSt, prevWkSt, params5h, paramsWk, poolBootState, { nowMs }) : null;
        if (dualDecomp?.retroactiveBootstrapMatch) {
          qrApplyRetroactiveBootstrapMatch(prev5hSt, prevWkSt, dualDecomp, { poolExternalActiveRecently, nowMs });
        }

        const effPoolRatio = dualDecomp?.poolRatio ?? (dualWindowAvailable ? qrResolvePoolWindowRatio(prev5hSt, prevWkSt, poolBootState).ratio : null);
        const { syn5h, synWk } = dualWindowAvailable ? qrBuildCrossWindowSyntheticModelRates(prev5hSt, prevWkSt, effPoolRatio) : { syn5h: null, synWk: null };

        const suppressProportionalForSafety = isSafetyPool && (unmatchedHeavy5h.count > 0 || unmatchedHeavyWk.count > 0);
        const isProportionalExternal = allowExternal && !suppressProportionalForSafety && dualWindowAvailable
          ? qrDetectProportionalExternalJump(prev5hSt, prevWkSt, params5h, paramsWk, {
              hasRunningLocalSession, externalActiveRecently: poolExternalActiveRecently, localScanIncomplete, dualDecomp, syn5h, synWk,
            })
          : false;

        const isFiveHOnlyServerLease = Boolean(
          dualWindowAvailable && usedWkExact < 99.5 && prev5hSt && prevWkSt &&
            prev5hSt.lastOfficialUsedPct !== null && prevWkSt.lastOfficialUsedPct !== null &&
            prev5hSt.ratePctPerUsd > 0 && prevWkSt.ratePctPerUsd > 0 &&
            Math.max(prev5hSt.rateWindow?.length || 0, prev5hSt.rateSamples || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES &&
            Math.max(prevWkSt.rateWindow?.length || 0, prevWkSt.rateSamples || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES &&
            used5hExact - prev5hSt.lastOfficialUsedPct >= QR_EXTERNAL_MIN_IDLE_5H_DELTA_PCT &&
            ((used5hExact - prev5hSt.lastOfficialUsedPct) / prev5hSt.ratePctPerUsd) * prevWkSt.ratePctPerUsd >= 0.08 &&
            usedWkExact - prevWkSt.lastOfficialUsedPct <= 0.005
        );

        const effCost5h = qrResolveBucketEffectiveDeltaCost(prev5hSt, cost5hUsd, nowMs);
        const effCostWk = qrResolveBucketEffectiveDeltaCost(prevWkSt, costWkUsd, nowMs);
        let isAntiPhaseRise5h = false;
        let isAntiPhaseRiseWk = false;
        let deferAntiPhaseRefund5h = false;
        let deferAntiPhaseRefundWk = false;
        if (
          dualWindowAvailable &&
          prev5hSt &&
          prevWkSt &&
          prev5hSt.lastOfficialUsedPct !== null &&
          prevWkSt.lastOfficialUsedPct !== null &&
          !qrDetectBucketReset(prev5hSt, used5hExact, reset5hMs, '5h').isReset &&
          !qrDetectBucketReset(prevWkSt, usedWkExact, resetWkMs, 'weekly').isReset
        ) {
          const d5Raw = used5hExact - prev5hSt.lastOfficialUsedPct;
          const dWRaw = usedWkExact - prevWkSt.lastOfficialUsedPct;
          const expApprox5 = effCost5h * (Number(prev5hSt.ratePctPerUsd) || 0);
          const expApproxW = effCostWk * (Number(prevWkSt.ratePctPerUsd) || 0);
          const netJump5 = d5Raw - expApprox5;
          const netJumpW = dWRaw - expApproxW;
          if (netJump5 >= 0.2 && netJump5 < 0.9 && dWRaw <= -0.15) {
            isAntiPhaseRise5h = true;
            deferAntiPhaseRefundWk = true;
          } else if (netJumpW >= 0.15 && netJumpW < 0.9 && d5Raw <= -0.15) {
            isAntiPhaseRiseWk = true;
            deferAntiPhaseRefund5h = true;
          }
        }
        const isOnPoolRay = Boolean(!suppressProportionalForSafety && dualDecomp?.noDiscreteLeaseOnTick);
        const isCandidateBootstrapRayTick = Boolean(!suppressProportionalForSafety && dualDecomp?.isCandidateBootstrapRayTick);
        const siblingConfirmedDelta5h = dualWindowAvailable ? qrComputeSiblingConfirmedSpend(prev5hSt, prevWkSt, used5hExact, usedWkExact, resetWkMs, 'weekly', effPoolRatio, true) : null;
        const siblingConfirmedDeltaWk = dualWindowAvailable ? qrComputeSiblingConfirmedSpend(prevWkSt, prev5hSt, usedWkExact, used5hExact, reset5hMs, '5h', effPoolRatio, false) : null;

        const sharedObsOpts = {
          poolKey, quotaFetchedAtMs, poolLastActivityMs, activeSessionCount10m, recent10mCostUsd,
          hasRunningLocalSession, localScanIncomplete, isOnPoolRay, isCandidateBootstrapRayTick,
          rayCorroboratedIdle: isOnPoolRay, dualWindowAvailable, forceExternalJump: isProportionalExternal,
          detectExternalUsage: allowExternal, hasObservedSafetyAuthority, deferRecalCommit: true, nowMs,
        };

        let res5h = used5hExact !== null
          ? observeBucket({
              ...sharedObsOpts, bucketKey: key5h, win: '5h', officialUsedPct: used5hExact, resetTimeMs: reset5hMs,
              cycleCostUsd: cost5hUsd, cycleCalls: calls5h, pricedTokens: pricedTokens5h,
              modelCostsUsd: modelCosts5h, modelTokens: modelTokens5h, unpricedCalls: unpriced5h,
              suppressIdleExternal: isFiveHOnlyServerLease, suppressDiscreteLease: Boolean(isOnPoolRay && effCost5h > 1e-6),
              isAntiPhaseReplicaRise: isAntiPhaseRise5h, deferAntiPhaseRefund: deferAntiPhaseRefund5h,
              syntheticModelRates: syn5h, siblingConfirmedDeltaPct: siblingConfirmedDelta5h,
              peerLastExternalUsageAtMs: peerExtTs5h, peerHasExternalUsage: qrIsPeerExternalValidForTarget(allowExternal, prev5hSt, prevWkSt, peerExtTs5h),
              unmatchedHeavySafety: unmatchedHeavy5h, observedCycleSafetyPct: obsSafety5h.estPct, observedSafetyLatestMs: obsSafety5h.latestEventMs,
            })
          : qrEmptyBucketOutput();

        const updated5hSt = used5hExact !== null ? buckets.get(key5h) || null : null;
        const updated5hExtTs = allowExternal ? Math.max(peerExtTsWk, Number(updated5hSt?.lastExternalUsageAtMs) || 0) : 0;

        let resWk = usedWkExact !== null
          ? observeBucket({
              ...sharedObsOpts, bucketKey: keyWk, win: 'weekly', officialUsedPct: usedWkExact, resetTimeMs: resetWkMs,
              cycleCostUsd: costWkUsd, cycleCalls: callsWk, pricedTokens: pricedTokensWk,
              modelCostsUsd: modelCostsWk, modelTokens: modelTokensWk, unpricedCalls: unpricedWk,
              suppressDiscreteLease: Boolean(isOnPoolRay && effCostWk > 1e-6),
              isAntiPhaseReplicaRise: isAntiPhaseRiseWk, deferAntiPhaseRefund: deferAntiPhaseRefundWk,
              syntheticModelRates: synWk, siblingConfirmedDeltaPct: siblingConfirmedDeltaWk,
              peerLastExternalUsageAtMs: updated5hExtTs, peerHasExternalUsage: qrIsPeerExternalValidForTarget(allowExternal, prevWkSt, updated5hSt, updated5hExtTs),
              unmatchedHeavySafety: unmatchedHeavyWk, observedCycleSafetyPct: obsSafetyWk.estPct, observedSafetyLatestMs: obsSafetyWk.latestEventMs,
            })
          : qrEmptyBucketOutput();

        const st5hNow = used5hExact !== null ? buckets.get(key5h) || null : null;
        const stWkNow = usedWkExact !== null ? buckets.get(keyWk) || null : null;
        if (st5hNow?.pendingDrop && st5hNow.pendingDrop.siblingPreDropUsedPct === undefined && usedWkExact !== null) {
          st5hNow.pendingDrop.siblingPreDropUsedPct = usedWkExact;
        }
        if (stWkNow?.pendingDrop && stWkNow.pendingDrop.siblingPreDropUsedPct === undefined && used5hExact !== null) {
          stWkNow.pendingDrop.siblingPreDropUsedPct = used5hExact;
        }
        if (normalizedPlanTier) {
          if (st5hNow) st5hNow.planTier = qrMergeCompatiblePlanTier(st5hNow.planTier, normalizedPlanTier);
          if (stWkNow) stWkNow.planTier = qrMergeCompatiblePlanTier(stWkNow.planTier, normalizedPlanTier);
        }

        const reconcileAndFormatWindow = (targetSt, peerSt, usedExact, obsSafety, suppressIdle, syntheticRates) => {
          qrReconcileExternalUsageBound(targetSt, usedExact, targetSt.lastCycleCostUsd, targetSt.lastModelCostsUsd, nowMs, {
            localScanIncomplete, hasRunningLocalSession, suppressIdleExternal: suppressIdle,
            peerHasExternalUsage: qrIsPeerExternalValidForTarget(allowExternal, targetSt, peerSt),
            observedCycleSafetyPct: obsSafety.estPct, observedSafetyLatestMs: obsSafety.latestEventMs,
            hasObservedSafetyAuthority, safeCalls: targetSt.lastCycleCalls, detectExternalUsage: allowExternal,
            syntheticModelRates: syntheticRates,
          });
          return qrFormatOutput(targetSt, usedExact, syntheticRates);
        };

        if (allowExternal && st5hNow && stWkNow && !localScanIncomplete && !isFiveHOnlyServerLease &&
            stWkNow.lastExternalUsageAtMs === nowMs && (Number(st5hNow.idleUnexplainedAccumPct) || 0) >= QR_MIN_DISPLAY_RESERVED_PCT) {
          const symAmt = Number(st5hNow.idleUnexplainedAccumPct) || 0;
          st5hNow.idleUnexplainedAccumPct = 0;
          st5hNow.hasExternalUsage = true;
          st5hNow.lastExternalUsageAtMs = nowMs;
          st5hNow.externalUsedPct = Math.min(100, (Number(st5hNow.externalUsedPct) || 0) + symAmt);
          st5hNow.externalEvents = (Number(st5hNow.externalEvents) || 0) + 1;
          const postSyn = dualWindowAvailable
            ? qrBuildCrossWindowSyntheticModelRates(st5hNow, stWkNow, qrResolvePoolWindowRatio(st5hNow, stWkNow, poolBootState).ratio)
            : { syn5h: null };
          res5h = reconcileAndFormatWindow(st5hNow, stWkNow, used5hExact, obsSafety5h, isFiveHOnlyServerLease, postSyn.syn5h);
          persistIfNeeded('external_usage', nowMs);
        }

        if (stWkNow && stWkNow.lastRealResetAtMs === nowMs) {
          stWkNow.lastRealResetAtMs = 0;
          let armedRecal = false;
          const sibling5h = st5hNow || buckets.get(key5h) || null;
          if (sibling5h && qrHasCalibratedHistory(sibling5h)) {
            sibling5h.pendingRecalibration = qrCreatePendingRecalibration(nowMs);
            armedRecal = true;
          }
          if (!stWkNow.pendingRecalibration && qrHasCalibratedHistory(stWkNow)) {
            stWkNow.pendingRecalibration = qrCreatePendingRecalibration(nowMs);
            armedRecal = true;
          }
          if (armedRecal) persistIfNeeded('reset', nowMs);
        }

        const hasRecal5h = Boolean(st5hNow?.pendingRecalibration);
        const hasRecalWk = Boolean(stWkNow?.pendingRecalibration);
        if (hasRecal5h || hasRecalWk) {
          const ready5h = hasRecal5h && qrIsPendingRecalReady(st5hNow);
          const readyWk = hasRecalWk && qrIsPendingRecalReady(stWkNow);
          let shouldCommit5h = false;
          let shouldCommitWk = false;
          if (hasRecal5h && hasRecalWk) {
            if (ready5h && readyWk) {
              shouldCommit5h = true;
              shouldCommitWk = true;
            } else if (ready5h && qrGetPendingRecalSampleCount(st5hNow.pendingRecalibration) >= QR_RECAL_SOLO_FALLBACK_SAMPLES) {
              shouldCommit5h = true;
            } else if (readyWk && qrGetPendingRecalSampleCount(stWkNow.pendingRecalibration) >= QR_RECAL_SOLO_FALLBACK_SAMPLES) {
              shouldCommitWk = true;
            }
          } else {
            shouldCommit5h = ready5h;
            shouldCommitWk = readyWk;
          }
          const committed5h = shouldCommit5h && qrCommitPendingRecalibration(st5hNow);
          const committedWk = shouldCommitWk && qrCommitPendingRecalibration(stWkNow);
          const recalSyn = (committed5h || committedWk) && dualWindowAvailable
            ? qrBuildCrossWindowSyntheticModelRates(st5hNow, stWkNow, qrResolvePoolWindowRatio(st5hNow, stWkNow, poolBootState).ratio)
            : { syn5h: null, synWk: null };
          if (committed5h && used5hExact !== null) {
            res5h = reconcileAndFormatWindow(st5hNow, stWkNow, used5hExact, obsSafety5h, isFiveHOnlyServerLease, recalSyn.syn5h);
          }
          if (committedWk && usedWkExact !== null) {
            resWk = reconcileAndFormatWindow(stWkNow, st5hNow, usedWkExact, obsSafetyWk, false, recalSyn.synWk);
          }
          if (committed5h || committedWk) {
            appendEventLog({
              ts: new Date(nowMs).toISOString(), pool: poolKey,
              win: committed5h && committedWk ? 'pool' : committed5h ? '5h' : 'weekly',
              event: 'recalibrate',
              ...(committed5h ? { rate5h: +st5hNow.ratePctPerUsd.toFixed(4), samples5h: st5hNow.rateSamples } : {}),
              ...(committedWk ? { rateWk: +stWkNow.ratePctPerUsd.toFixed(4), samplesWk: stWkNow.rateSamples } : {}),
            }, nowMs);
          }
        }

        poolObj.reservedPct = res5h.reservedPct;
        poolObj.reservedLeaseCount = res5h.reservedLeaseCount;
        poolObj.reservedExpiresAtMs = res5h.reservedExpiresAtMs;
        poolObj.externalUsedPct = allowExternal ? res5h.externalUsedPct : 0;
        poolObj.safetyReviewUsedPct = res5h.safetyReviewUsedPct;
        poolObj.weeklyReservedPct = resWk.reservedPct;
        poolObj.weeklyReservedLeaseCount = resWk.reservedLeaseCount;
        poolObj.weeklyReservedExpiresAtMs = resWk.reservedExpiresAtMs;
        poolObj.weeklyExternalUsedPct = allowExternal ? resWk.externalUsedPct : 0;
        poolObj.weeklySafetyReviewUsedPct = resWk.safetyReviewUsedPct;
        poolObj.rateEstimate = qrBuildPoolRateEstimate(st5hNow, stWkNow, nowMs, { out5h: res5h, outWk: resWk, detectExternalUsage: allowExternal });
      }
    } finally {
      batchingDepth = Math.max(0, batchingDepth - 1);
      if (batchingDepth === 0) {
        if (batchPendingEvent) {
          const pending = batchPendingEvent;
          batchPendingEvent = null;
          persistIfNeeded(pending, nowMs);
        } else if (dirty) {
          persistIfNeeded('normal', nowMs);
        }
      }
    }
  }

  function getLogSnapshot() {
    ensureHydrated();
    const bucketSummaries = [];
    for (const [key, st] of buckets.entries()) {
      const parts = key.split('::');
      const usedPct = st.lastOfficialUsedPct ?? 0;
      const out = qrFormatOutput(st, usedPct);
      const byModel = {};
      for (const [mKey, mr] of Object.entries(st.modelRates || {})) {
        if (!mr || mr.ratePctPerUsd === null) continue;
        byModel[mKey] = {
          ratePctPerUsd: +mr.ratePctPerUsd.toFixed(4),
          eqFullUsd: +(100 / mr.ratePctPerUsd).toFixed(1),
          samples: mr.rateSamples,
        };
      }
      bucketSummaries.push({
        pool: parts[2] || key, win: parts[3] || '',
        ...(st.planTier ? { planTier: st.planTier } : {}),
        usedPct: +usedPct.toFixed(3), cycleCostUsd: +Number(st.lastCycleCostUsd || 0).toFixed(4),
        ratePctPerUsd: st.ratePctPerUsd !== null ? +st.ratePctPerUsd.toFixed(4) : null,
        rateSamples: st.rateSamples, reservedPct: out.reservedPct, leases: out.reservedLeaseCount,
        ...(st.hasExternalUsage || out.externalUsedPct > 0
          ? { hasExternalUsage: true, externalUsedPct: out.externalUsedPct, externalEvents: Number(st.externalEvents) || 0 }
          : {}),
        ...(out.safetyReviewUsedPct > 0 || (Number(st.safetyReviewEvents) || 0) > 0
          ? { safetyReviewUsedPct: out.safetyReviewUsedPct, safetyReviewEvents: Number(st.safetyReviewEvents) || 0 }
          : {}),
        ...(Object.keys(byModel).length > 0 ? { byModel } : {}),
        ...(st.pendingRecalibration ? { recalibrating: true, recalSamples: qrGetPendingRecalSampleCount(st.pendingRecalibration) } : {}),
      });
    }
    return { generatedAt: new Date().toISOString(), count: eventLog.length, maxEntries: QR_MAX_EVENT_LOG, buckets: bucketSummaries, events: eventLog.slice() };
  }

  function reset() {
    buckets.clear();
    poolBootstraps.clear();
    eventLog.length = 0;
    persistTimer.clear();
    lastPersistMs = 0;
    dirty = false;
    batchingDepth = 0;
    batchPendingEvent = null;
    hydrated = true;
  }

  return { observeBucket, updatePools, getLogSnapshot, flush, reset, _buckets: buckets };
}

function qrIsTestRuntime() {
  return lsRuntimeEndpoint?.addr === 'test.invalid' || String(process?.env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid';
}

const defaultQuotaReservationTracker = createQuotaReservationTracker({
  loadState: () => (qrIsTestRuntime() ? null : loadJson(QUOTA_RESERVATION_STATE_FILE, null)),
  saveState: (payload) => {
    if (!qrIsTestRuntime()) saveJson(QUOTA_RESERVATION_STATE_FILE, payload, { indent: 0 });
  },
  enableTrailingTimer: true,
});

export function updatePoolQuotaReservationEstimates(params) {
  return defaultQuotaReservationTracker.updatePools(params);
}

export function getQuotaReservationLogSnapshot() {
  return defaultQuotaReservationTracker.getLogSnapshot();
}

export function flushQuotaReservationStateNow(nowMs = Date.now()) {
  return defaultQuotaReservationTracker.flush(nowMs);
}

export function resetQuotaReservationState() {
  defaultQuotaReservationTracker.reset();
}
