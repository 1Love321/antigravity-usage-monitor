/**
 * @fileoverview Telemetry requests, endpoint generations and selection coordination.
 */

import {
  abortSidecarApiKey,
  getWindowBridgeConfig,
  isWindowOverlayMode,
} from '../core/httpClient.js';
import { triggerSidecarBundleReload } from '../core/sidebarHotReload.js';
import { LOCAL_ENDPOINT_ID, WINDOW_BRIDGE_ENDPOINT_KEY } from '../../shared/window-bridge-protocol.mjs';
import { normalizeConsumptionModules } from '../../shared/settings-normalization.mjs';
import { queryTelemetry } from '../api/telemetryApi.js';
import { telemetryStore } from './telemetryState.js';
import { extractHostRouteCascadeId } from '../core/hostRoute.js';
import { getSettingsRevision, reconcileIncomingTelemetrySettings } from './settingsTransactions.js';
import { createTelemetryPolling } from './telemetryPolling.js';
import {
  isEquivalentTelemetry,
  applyCachedConsumptionSlice,
  applyConversationSliceToTelemetry,
  readDisplaySteps,
} from './telemetryReconcile.js';
import {
  makeConsumptionRangeCacheKey,
  getConsumptionCacheEpoch,
  advanceConsumptionCacheEpoch,
  invalidateConsumptionCache,
  invalidateConversationCache,
  trackConsumptionCacheScope,
  resetConsumptionCacheScope,
  getConsumptionRangeCacheEntry,
  getConversationViewCacheEntry,
  recordConversationViewToCache,
  resolveCachedConversationRootId,
  recordConsumptionSliceToCache,
  hasAllPresetRangesCached,
} from './telemetryCache.js';
let feedbackTimer = null;
let deferredConvSyncTimer = null;
let activeBundleVersion = 0;
let latestRequestSeq = 0;
let latestConsumptionReqSeq = 0;
let latestConversationSwitchSeq = 0;
let endpointSwitchEpoch = 0;
let telemetryReadEpoch = 0;
let overlayStepsDemanded = false;
const forceDelays = new Map();

export function seedActiveBundleVersion(version) {
  activeBundleVersion = version || 0;
}

export function setOverlayStepsDemand(needed) {
  overlayStepsDemanded = Boolean(needed);
}

function shouldOmitOverlaySteps() {
  return isWindowOverlayMode() && !overlayStepsDemanded;
}

export function captureEndpointContext(isCurrent = () => true, scope = {}) {
  const epoch = endpointSwitchEpoch;
  return { scope, epoch, isValid: () => epoch === endpointSwitchEpoch && isCurrent() };
}
let activeForceCount = 0;
let consecutivePollFailures = 0;
let inFlightTelemetryPoll = null;
let inFlightPresetsPrefetch = null;
let lastPrefetchedUsageRevision = 0;
let lastReceivedSteps = null;
let lastReceivedConversationList = null;
let lastReceivedUsageDisplay = null;

function reconcileSelectedCyclePool(payload) {
  const curPool = telemetryStore.getState().selectedCyclePool || 'all';
  if (curPool === 'all') return;
  const pools = payload?.quotas?.pools;
  if (!Array.isArray(pools) || pools.length === 0) return;
  const exists = pools.some((p) => String(p?.poolKey || p?.family || '') === curPool);
  if (!exists) {
    telemetryStore.setState({ selectedCyclePool: 'all' });
  }
}

function syncConsumptionCacheScope(payload) {
  if (trackConsumptionCacheScope(payload)) {
    clearConsumptionRangeCache();
    clearConversationViewCache();
  }
  reconcileSelectedCyclePool(payload);
}
export function resetTelemetryForEndpointSwitch() {
  endpointSwitchEpoch += 1;
  telemetryReadEpoch += 1;
  latestRequestSeq += 1;
  latestConsumptionReqSeq += 1;
  latestConversationSwitchSeq += 1;
  activeForceCount = 0;
  lastReceivedSteps = null;
  lastReceivedConversationList = null;
  lastReceivedUsageDisplay = null;
  inFlightTelemetryPoll = null;
  consecutivePollFailures = 0;
  for (const [timer, resolve] of forceDelays) {
    clearTimeout(timer);
    resolve();
  }
  forceDelays.clear();
  resetConsumptionCacheScope();
  abortSidecarApiKey('telemetry-poll');
  abortSidecarApiKey('telemetry-force');
  abortSidecarApiKey('telemetry-update-poll');
  abortSidecarApiKey('consumption-range');
  abortSidecarApiKey('consumption-presets');
  abortSidecarApiKey('conversation-switch');
  clearConsumptionRangeCache();
  clearConversationViewCache();
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  telemetryStore.setState({
    endpointEpoch: endpointSwitchEpoch,
    selectedConversationId: '',
    telemetry: null,
    syncState: 'idle',
  }, { sync: true });
}

export async function fetchTelemetry({ force = false, silent = false } = {}) {
  if (!force && !silent && activeForceCount > 0) {
    return telemetryStore.getState().telemetry;
  }

  const overlay = isWindowOverlayMode();
  if (overlay) {
    const st = telemetryStore.getState();
    const liveRouteId = extractHostRouteCascadeId();
    if (liveRouteId !== st.hostRouteConversationId) {
      const patch = { hostRouteConversationId: liveRouteId };
      if (liveRouteId && st.selectedConversationId && st.selectedConversationId !== liveRouteId) {
        patch.selectedConversationId = '';
      }
      telemetryStore.setState(patch);
    }
  }
  const current = telemetryStore.getState();
  const effectiveConvId = current.selectedConversationId || current.hostRouteConversationId || '';
  const params = new URLSearchParams();
  if (effectiveConvId) params.set('conversationId', effectiveConvId);
  if (current.selectedTimeRange) params.set('range', current.selectedTimeRange);
  if (
    current.selectedTimeRange === 'cycle' &&
    current.selectedCyclePool &&
    current.selectedCyclePool !== 'all'
  ) {
    params.set('pool', current.selectedCyclePool);
  }
  if (current.selectedTimeRange === 'custom') {
    if (current.customStartMs > 0) params.set('startMs', String(current.customStartMs));
    if (current.customEndMs > 0) params.set('endMs', String(current.customEndMs));
  }
  if (force && !silent) params.set('force', '1');
  params.set('stepDetails', 'display');
  if (shouldOmitOverlaySteps()) {
    params.set('includeSteps', '0');
  }

  if (silent) {
    const silentEpoch = telemetryReadEpoch;
    const silentCtx = captureEndpointContext(() => silentEpoch === telemetryReadEpoch);
    const silentParams = new URLSearchParams();
    silentParams.set('includeSteps', '0');
    if (lastReceivedConversationList?.revision) {
      silentParams.set('conversationsRevision', lastReceivedConversationList.revision);
    }
    if (lastReceivedUsageDisplay?.revision) {
      silentParams.set('usageDisplayRevision', lastReceivedUsageDisplay.revision);
    }
    try {
      const payload = await queryTelemetry(silentParams, 'telemetry-update-poll', silentCtx, {
        cdpTimeoutMs: 10000,
      });
      if (!silentCtx.isValid() || !payload || typeof payload !== 'object') return null;
      if (payload.cloudStatus) {
        const cur = telemetryStore.getState().telemetry;
        if (cur) {
          telemetryStore.setState({ telemetry: { ...cur, cloudStatus: payload.cloudStatus } });
        }
      }
      return payload;
    } catch {
      return null;
    }
  }
  if (force) {
    inFlightTelemetryPoll = null;
    return requestTelemetry(params, true);
  }
  const query = params.toString();
  const bridge = overlay ? getWindowBridgeConfig() : null;
  const endpointId = bridge?.[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID;
  const existing = inFlightTelemetryPoll;
  if (
    existing?.query === query &&
    existing.port === bridge?.port &&
    existing.token === bridge?.token &&
    existing.endpointId === endpointId
  ) {
    return existing.promise;
  }
  const poll = { query, port: bridge?.port, token: bridge?.token, endpointId, promise: null };
  poll.promise = requestTelemetry(params, false).finally(() => {
    if (inFlightTelemetryPoll === poll) inFlightTelemetryPoll = null;
  });
  inFlightTelemetryPoll = poll;
  return poll.promise;
}
function clearCachesIfRebuildFinished(prevTelemetry, nextPayload) {
  if (Boolean(prevTelemetry?.cacheRebuild?.active) && !nextPayload?.cacheRebuild?.active) {
    clearConsumptionRangeCache();
    clearConversationViewCache();
  }
}

async function requestTelemetry(params, force) {
  const reqSeq = ++latestRequestSeq;
  const readEpoch = telemetryReadEpoch;
  const context = captureEndpointContext(() => reqSeq === latestRequestSeq && readEpoch === telemetryReadEpoch);
  const reqSettingsRev = getSettingsRevision();
  const reqRange = String(params.get('range') || '');
  const reqPool = String(params.get('pool') || 'all');
  const reqStartMs = Number(params.get('startMs') || 0);
  const reqEndMs = Number(params.get('endMs') || 0);
  const startMs = Date.now();
  const abortKey = force ? 'telemetry-force' : 'telemetry-poll';

  if (force) {
    activeForceCount += 1;
    polling.pause();
    telemetryStore.setState({ syncState: 'syncing' });
  }

  try {
    const omitSteps = params.get('includeSteps') === '0' || shouldOmitOverlaySteps();
    const previousSteps = omitSteps
      ? null
      : lastReceivedSteps || readDisplaySteps(telemetryStore.getState().telemetry);
    if (omitSteps) {
      params.set('includeSteps', '0');
      params.delete('stepRevision');
    } else {
      params.delete('includeSteps');
      params.set('stepRevision', previousSteps?.revision || '');
    }
    const previousList = force ? null : lastReceivedConversationList;
    params.set('conversationsRevision', previousList?.revision || '');
    const previousUsageDisplay = force ? null : lastReceivedUsageDisplay;
    params.set('usageDisplayRevision', previousUsageDisplay?.revision || '');
    const cdpTimeoutMs = force ? 20000 : 10000;
    let payload = await queryTelemetry(params, abortKey, context, {
      cdpTimeoutMs,
    });
    if (!context.isValid()) return null;

    const stepsMismatch =
      Boolean(payload?.stepsUnchanged) &&
      (!payload.activeConversation || !previousSteps || payload.stepRevision !== previousSteps.revision);
    const listMismatch =
      Boolean(payload?.conversationsUnchanged) &&
      (!previousList || payload.conversationsRevision !== previousList.revision);
    const usageDisplayMismatch =
      Boolean(payload?.usageDisplayUnchanged) &&
      (!payload.consumption || !previousUsageDisplay || payload.usageDisplayRevision !== previousUsageDisplay.revision);
    if (stepsMismatch || listMismatch || usageDisplayMismatch) {
      if (stepsMismatch && reqSeq === latestRequestSeq) lastReceivedSteps = null;
      if (listMismatch && reqSeq === latestRequestSeq) lastReceivedConversationList = null;
      if (usageDisplayMismatch && reqSeq === latestRequestSeq) lastReceivedUsageDisplay = null;
      const fullParams = new URLSearchParams(params);
      if (stepsMismatch) fullParams.set('stepRevision', '');
      if (listMismatch) fullParams.set('conversationsRevision', '');
      if (usageDisplayMismatch) fullParams.set('usageDisplayRevision', '');
      payload = await queryTelemetry(fullParams, abortKey, context, {
        cdpTimeoutMs,
      });
      if (!context.isValid()) return null;
    }

    if (force && Date.now() - startMs < 220) {
      await new Promise(resolve => {
        const timer = setTimeout(() => { forceDelays.delete(timer); resolve(); }, 220 - (Date.now() - startMs));
        forceDelays.set(timer, resolve);
      });
      if (!context.isValid()) return null;
    }

    const active = payload?.activeConversation;
    if (payload?.stepsUnchanged) {
      if (!active || !previousSteps || payload.stepRevision !== previousSteps.revision) {
        if (reqSeq === latestRequestSeq) lastReceivedSteps = null;
        throw new Error('Telemetry step revision mismatch');
      }
      active.recentSteps = previousSteps.recentSteps;
      active.agents.forEach((agent, index) => {
        const steps = previousSteps.agentSteps[index];
        if (steps) agent.recentSteps = steps;
      });
    }
    if (payload?.conversationsUnchanged) {
      if (!previousList || payload.conversationsRevision !== previousList.revision) {
        if (reqSeq === latestRequestSeq) lastReceivedConversationList = null;
        throw new Error('Telemetry conversations revision mismatch');
      }
      payload.conversations = previousList.conversations;
    }
    if (payload?.usageDisplayUnchanged) {
      if (!payload.consumption || !previousUsageDisplay || payload.usageDisplayRevision !== previousUsageDisplay.revision) {
        if (reqSeq === latestRequestSeq) lastReceivedUsageDisplay = null;
        throw new Error('Telemetry usage display revision mismatch');
      }
      if (previousUsageDisplay.trendSeries !== null) payload.consumption.trendSeries = previousUsageDisplay.trendSeries;
      if (previousUsageDisplay.monthlySeries !== null) payload.consumption.monthlySeries = previousUsageDisplay.monthlySeries;
      if (previousUsageDisplay.sourcesBreakdown !== null) payload.consumption.sourcesBreakdown = previousUsageDisplay.sourcesBreakdown;
    }
    if (reqSeq !== latestRequestSeq) {
      return payload;
    }
    lastReceivedSteps = payload?.stepsOmitted ? null : readDisplaySteps(payload);
    lastReceivedConversationList = payload?.conversationsRevision && Array.isArray(payload.conversations)
      ? { revision: payload.conversationsRevision, conversations: payload.conversations }
      : null;
    lastReceivedUsageDisplay = payload?.usageDisplayRevision && payload?.consumption
      ? {
          revision: payload.usageDisplayRevision,
          trendSeries: Array.isArray(payload.consumption.trendSeries) ? payload.consumption.trendSeries : null,
          monthlySeries: Array.isArray(payload.consumption.monthlySeries) ? payload.consumption.monthlySeries : null,
          sourcesBreakdown: Array.isArray(payload.consumption.sourcesBreakdown) ? payload.consumption.sourcesBreakdown : null,
        }
      : null;

    if (payload?.uiBundleVersion) {
      if (activeBundleVersion && activeBundleVersion !== payload.uiBundleVersion) {
        const reloadAction = triggerSidecarBundleReload(payload.uiBundleVersion);
        if (reloadAction.mode === 'location') {
          return payload;
        }
        if (reloadAction.mode === 'skip') {
          activeBundleVersion = payload.uiBundleVersion;
        }
      } else {
        activeBundleVersion = payload.uiBundleVersion;
      }
    }
    consecutivePollFailures = 0;

    let resolvedPayload = reconcileIncomingTelemetrySettings(payload, reqSettingsRev);
    clearCachesIfRebuildFinished(telemetryStore.getState().telemetry, resolvedPayload);
    syncConsumptionCacheScope(resolvedPayload);
    recordConversationViewToCache(resolvedPayload);
    if (resolvedPayload?.consumption) {
      recordConsumptionSliceToCache(resolvedPayload.consumption, resolvedPayload.modelBreakdown, {
        customStartMs: reqStartMs,
        customEndMs: reqEndMs,
        cyclePool: reqPool,
        conversationId: resolvedPayload.activeConversation?.cascadeId || '',
      });
    }

    const latestSt = telemetryStore.getState();
    const incomingRev = Number(resolvedPayload?.consumption?.revision || 0);
    const activePoolPref = latestSt.selectedCyclePool || 'all';
    const matchesCurrentRange =
      !reqRange ||
      (reqRange === latestSt.selectedTimeRange &&
        (reqRange !== 'cycle' || reqPool === activePoolPref) &&
        (reqRange !== 'custom' ||
          (reqStartMs === Number(latestSt.customStartMs || 0) &&
            reqEndMs === Number(latestSt.customEndMs || 0))));

    // 请求在途期间若用户已通过前端缓存瞬切到其他时间段，保留用户当前选中的范围不回跳，
    // 若后端 usageRevision 已推进则静默补发一次轻量范围校准。
    let needsSilentRangeRevalidate = false;
    if (!matchesCurrentRange && resolvedPayload?.consumption) {
      const activeKey = makeConsumptionRangeCacheKey(
        latestSt.selectedTimeRange,
        latestSt.customStartMs,
        latestSt.customEndMs,
        activePoolPref
      );
      const cachedActive = getConsumptionRangeCacheEntry(activeKey);
      if (cachedActive) {
        resolvedPayload = applyCachedConsumptionSlice(resolvedPayload, cachedActive, incomingRev);
        if (incomingRev > 0 && cachedActive.revision !== incomingRev) {
          needsSilentRangeRevalidate = true;
        }
      } else if (
        latestSt.telemetry?.consumption?.selectedRange?.key === latestSt.selectedTimeRange &&
        (latestSt.selectedTimeRange !== 'cycle' ||
          (latestSt.telemetry?.consumption?.selectedRange?.pool || 'all') === activePoolPref)
      ) {
        resolvedPayload = {
          ...resolvedPayload,
          consumption: {
            ...resolvedPayload.consumption,
            selectedRange: latestSt.telemetry.consumption.selectedRange,
            session: latestSt.telemetry.consumption.session,
            account: latestSt.telemetry.consumption.account,
            trendSeries: latestSt.telemetry.consumption.trendSeries,
            sourcesBreakdown: latestSt.telemetry.consumption.sourcesBreakdown,
            topConversations: latestSt.telemetry.consumption.topConversations,
            topWorkspaces: latestSt.telemetry.consumption.topWorkspaces,
            modelCongestion: latestSt.telemetry.consumption.modelCongestion,
            ...(latestSt.telemetry.consumption.safetyRange !== undefined
              ? { safetyRange: latestSt.telemetry.consumption.safetyRange }
              : {}),
          },
          modelBreakdown: latestSt.telemetry.modelBreakdown,
        };
      }
    }

    if (force) {
      if (feedbackTimer) clearTimeout(feedbackTimer);
      telemetryStore.setState({
        telemetry: resolvedPayload,
        minuteTick: Math.floor(Date.now() / 30000),
        syncState: 'synced',
      });
      feedbackTimer = setTimeout(() => {
        feedbackTimer = null;
        if (readEpoch === telemetryReadEpoch && context.epoch === endpointSwitchEpoch) telemetryStore.setState({ syncState: 'idle' });
      }, 1100);
    } else {
      const isSame = isEquivalentTelemetry(latestSt.telemetry, resolvedPayload);
      const nextTelemetry = isSame ? latestSt.telemetry : resolvedPayload;
      telemetryStore.setState({
        telemetry: nextTelemetry,
        minuteTick: Math.floor(Date.now() / 30000),
        syncState: latestSt.syncState === 'synced' ? 'synced' : 'idle',
      });
    }
    if (needsSilentRangeRevalidate) {
      void fetchConsumptionRangeSlice({
        range: latestSt.selectedTimeRange,
        customStartMs: latestSt.customStartMs,
        customEndMs: latestSt.customEndMs,
        cyclePool: latestSt.selectedCyclePool || 'all',
      });
    }
    return resolvedPayload;
  } catch (err) {
    if (err?.name === 'AbortError') return null;
    if (reqSeq !== latestRequestSeq) return null;
    console.error('Telemetry request failed', err);
    consecutivePollFailures += 1;
    if (force || consecutivePollFailures >= 2 || !telemetryStore.getState().telemetry) {
      telemetryStore.setState({ syncState: 'error' });
    }
    return null;
  } finally {
    if (force && readEpoch === telemetryReadEpoch) {
      activeForceCount = Math.max(0, activeForceCount - 1);
      polling.resume();
    }
  }
}

async function fetchConsumptionRangeSlice({
  range,
  customStartMs = 0,
  customEndMs = 0,
  cyclePool = 'all',
} = {}) {
  const reqEpoch = endpointSwitchEpoch;
  const cacheEpoch = getConsumptionCacheEpoch();
  const conversationSeq = latestConversationSwitchSeq;
  const reqSettingsRev = getSettingsRevision();
  const reqSeq = ++latestConsumptionReqSeq;
  const targetRange = String(range || 'today');
  const targetPool = targetRange === 'cycle' ? String(cyclePool || 'all') : 'all';
  const current = telemetryStore.getState();
  const effectiveConvId = current.selectedConversationId || current.hostRouteConversationId || '';
  const params = new URLSearchParams();
  if (effectiveConvId) params.set('conversationId', effectiveConvId);
  params.set('range', targetRange);
  if (targetRange === 'cycle' && targetPool !== 'all') {
    params.set('pool', targetPool);
  }
  if (targetRange === 'custom') {
    if (customStartMs > 0) params.set('startMs', String(customStartMs));
    if (customEndMs > 0) params.set('endMs', String(customEndMs));
  }
  params.set('scope', 'consumption');

  try {
    let payload = await queryTelemetry(params, 'consumption-range', captureEndpointContext(() => reqSeq === latestConsumptionReqSeq && cacheEpoch === getConsumptionCacheEpoch()));
    if (!payload || typeof payload !== 'object' || reqEpoch !== endpointSwitchEpoch || cacheEpoch !== getConsumptionCacheEpoch() || conversationSeq !== latestConversationSwitchSeq) return null;
    payload = reconcileIncomingTelemetrySettings(payload, reqSettingsRev);

    if (payload.scope === 'consumption' && payload.consumption) {
      const usageRev = Number(payload.usageRevision ?? payload.consumption.revision ?? 0);
      recordConsumptionSliceToCache(payload.consumption, payload.modelBreakdown, {
        customStartMs,
        customEndMs,
        cyclePool: targetPool,
        usageRevision: usageRev,
        conversationId: current.telemetry?.activeConversation?.cascadeId || '',
      });
      if (reqSeq !== latestConsumptionReqSeq) return payload;

      const latestSt = telemetryStore.getState();
      const stillMatches =
        latestSt.selectedTimeRange === targetRange &&
        (targetRange !== 'cycle' || (latestSt.selectedCyclePool || 'all') === targetPool) &&
        (targetRange !== 'custom' ||
          (Number(latestSt.customStartMs || 0) === Number(customStartMs || 0) &&
            Number(latestSt.customEndMs || 0) === Number(customEndMs || 0)));
      if (!stillMatches) return payload;

      const prevTelemetry = latestSt.telemetry;
      if (prevTelemetry) {
        const nextTelemetry = {
          ...prevTelemetry,
          consumption: {
            ...(prevTelemetry.consumption || {}),
            ...payload.consumption,
            ...(usageRev > 0 ? { revision: usageRev } : {}),
          },
          modelBreakdown: Array.isArray(payload.modelBreakdown)
            ? payload.modelBreakdown
            : prevTelemetry.modelBreakdown,
        };
        if (!isEquivalentTelemetry(prevTelemetry, nextTelemetry)) {
          telemetryStore.setState({ telemetry: nextTelemetry });
        }
      }
      return payload;
    }

    // 冷启动阶段后端尚无基础快照时会回退返回完整 telemetry，直接平滑复用现有状态合并
    if (payload.consumption) {
      if (reqSeq !== latestConsumptionReqSeq) return payload;
      clearCachesIfRebuildFinished(telemetryStore.getState().telemetry, payload);
      syncConsumptionCacheScope(payload);
      recordConsumptionSliceToCache(payload.consumption, payload.modelBreakdown, {
        customStartMs,
        customEndMs,
        conversationId: payload.activeConversation?.cascadeId || '',
      });
      const latestSt = telemetryStore.getState();
      if (!isEquivalentTelemetry(latestSt.telemetry, payload)) {
        telemetryStore.setState({ telemetry: payload });
      }
    }
    return payload;
  } catch (err) {
    if (err?.name === 'AbortError') return null;
    console.error('Consumption range request failed', err);
    return null;
  }
}

/**
 * 快速切换当前查看的会话：
 * - 命中前端 `conversationViewCache` 时，0ms 原子切换当前会话快照，并静默走轻量 `scope=conversation` 校准；
 * - 未命中缓存时直接走零 LS RPC、零全盘扫描的 `scope=conversation` 通道；
 * - 若后端提示该会话需要补读最新运行态或懒迁移字段（`needsBackgroundSync`），展示后再在后台静默补齐。
 */
export async function selectConversation(
  nextConvId,
  { hostRouteConversationId = undefined } = {}
) {
  const switchSeq = ++latestConversationSwitchSeq;
  latestRequestSeq += 1;
  inFlightTelemetryPoll = null;
  abortSidecarApiKey('telemetry-poll');
  if (deferredConvSyncTimer) {
    clearTimeout(deferredConvSyncTimer);
    deferredConvSyncTimer = null;
  }

  const targetSelectedId = String(nextConvId || '').trim();
  const prevSt = telemetryStore.getState();
  const nextHostRouteId =
    hostRouteConversationId !== undefined
      ? String(hostRouteConversationId || '').trim()
      : prevSt.hostRouteConversationId;
  const effectiveConvId = targetSelectedId || nextHostRouteId || '';
  const statePatch = {
    selectedConversationId: targetSelectedId,
    ...(hostRouteConversationId !== undefined ? { hostRouteConversationId: nextHostRouteId } : {}),
  };

  const prevTelemetry = prevSt.telemetry;
  const lookupRootId = resolveCachedConversationRootId(prevTelemetry, effectiveConvId);
  const cachedEntry = lookupRootId ? getConversationViewCacheEntry(lookupRootId) : null;
  const cachedSteps =
    cachedEntry && cachedEntry.stepRevision
      ? readDisplaySteps({
          stepRevision: cachedEntry.stepRevision,
          activeConversation: cachedEntry.activeConversation,
        })
      : null;

  if (cachedEntry && prevTelemetry) {
    const optimisticTelemetry = applyConversationSliceToTelemetry(prevTelemetry, cachedEntry);
    if (cachedSteps) {
      lastReceivedSteps = cachedSteps;
    }
    telemetryStore.setState({
      ...statePatch,
      telemetry: optimisticTelemetry,
    });
  } else {
    telemetryStore.setState(statePatch);
  }

  const current = telemetryStore.getState();
  const params = new URLSearchParams();
  if (effectiveConvId) params.set('conversationId', effectiveConvId);
  if (current.selectedTimeRange) params.set('range', current.selectedTimeRange);
  if (
    current.selectedTimeRange === 'cycle' &&
    current.selectedCyclePool &&
    current.selectedCyclePool !== 'all'
  ) {
    params.set('pool', current.selectedCyclePool);
  }
  if (current.selectedTimeRange === 'custom') {
    if (current.customStartMs > 0) params.set('startMs', String(current.customStartMs));
    if (current.customEndMs > 0) params.set('endMs', String(current.customEndMs));
  }
  params.set('stepDetails', 'display');
  const omitStepsOnSwitch = shouldOmitOverlaySteps();
  if (omitStepsOnSwitch) {
    params.set('includeSteps', '0');
  } else {
    params.set('stepRevision', cachedSteps?.revision || '');
  }
  params.set('scope', 'conversation');

  const reqEpoch = endpointSwitchEpoch;
  const reqSettingsRev = getSettingsRevision();
  try {
    const payload = await queryTelemetry(params, 'conversation-switch', captureEndpointContext(() => switchSeq === latestConversationSwitchSeq));
    if (!payload || typeof payload !== 'object' || reqEpoch !== endpointSwitchEpoch) return null;
    if (switchSeq !== latestConversationSwitchSeq) return payload;

    const latestSt = telemetryStore.getState();
    const latestEffectiveId =
      String(latestSt.selectedConversationId || latestSt.hostRouteConversationId || '').trim();
    if (latestEffectiveId !== effectiveConvId) return payload;

    const active = payload.activeConversation;
    if (payload.stepsUnchanged) {
      const stepsSource =
        (cachedSteps && payload.stepRevision === cachedSteps.revision ? cachedSteps : null) ||
        (lastReceivedSteps && payload.stepRevision === lastReceivedSteps.revision
          ? lastReceivedSteps
          : null);
      if (!active || !stepsSource) {
        return fetchTelemetry({ force: false });
      }
      active.recentSteps = stepsSource.recentSteps;
      active.agents.forEach((agent, index) => {
        const steps = stepsSource.agentSteps[index];
        if (steps) agent.recentSteps = steps;
      });
    }

    if (payload.scope === 'conversation' && active) {
      lastReceivedSteps = payload.stepsOmitted
        ? null
        : readDisplaySteps(payload) || lastReceivedSteps;
      recordConversationViewToCache(payload);
      const baseTelemetry = latestSt.telemetry;
      if (baseTelemetry) {
        const mergedTelemetry = applyConversationSliceToTelemetry(baseTelemetry, {
          activeConversation: active,
          activePool: payload.quotas?.activePool || null,
          weekly: payload.quotas?.weekly || null,
          sessionConsumption: payload.consumption?.session || null,
          sessionPresets: payload.consumption?.sessionPresets || null,
          stepRevision: payload.stepRevision || '',
          stepsOmitted: Boolean(payload.stepsOmitted),
        });
        if (!isEquivalentTelemetry(baseTelemetry, mergedTelemetry)) {
          telemetryStore.setState({
            telemetry: mergedTelemetry,
            minuteTick: Math.floor(Date.now() / 30000),
          });
        }
      } else {
        return fetchTelemetry({ force: false });
      }
      if (payload.needsBackgroundSync && polling.isActive() && typeof setTimeout === 'function') {
        deferredConvSyncTimer = setTimeout(() => {
          deferredConvSyncTimer = null;
          if (switchSeq === latestConversationSwitchSeq && polling.isActive()) {
            void fetchTelemetry({ force: false });
          }
        }, 35);
      }
      return payload;
    }

    // 冷启动或全新未入缓存会话回退至完整载荷
    const resolvedPayload = reconcileIncomingTelemetrySettings(payload, reqSettingsRev);
    clearCachesIfRebuildFinished(telemetryStore.getState().telemetry, resolvedPayload);
    syncConsumptionCacheScope(resolvedPayload);
    lastReceivedSteps = resolvedPayload?.stepsOmitted
      ? null
      : readDisplaySteps(resolvedPayload) || lastReceivedSteps;
    recordConversationViewToCache(resolvedPayload);
    if (resolvedPayload?.consumption) {
      recordConsumptionSliceToCache(resolvedPayload.consumption, resolvedPayload.modelBreakdown, {
        customStartMs: Number(current.customStartMs || 0),
        customEndMs: Number(current.customEndMs || 0),
        conversationId: resolvedPayload.activeConversation?.cascadeId || '',
      });
    }
    if (!isEquivalentTelemetry(latestSt.telemetry, resolvedPayload)) {
      telemetryStore.setState({
        telemetry: resolvedPayload,
        minuteTick: Math.floor(Date.now() / 30000),
        syncState: latestSt.syncState === 'synced' ? 'synced' : 'idle',
      });
    }
    return resolvedPayload;
  } catch (err) {
    if (err?.name === 'AbortError') return null;
    console.error('Conversation request failed', err);
    return null;
  } finally {
    if (switchSeq === latestConversationSwitchSeq && polling.hasPending()) {
      polling.resume();
    }
  }
}

/**
 * 切换「用量统计」时间范围：
 * - 命中前端 rangeCache 时，在单次 setState 内 0ms 原子更新概览/趋势/模型/来源（若 usageRevision 一致则 0 次 HTTP 请求）；
 * - 若后台数据已更新则先 0ms 展示缓存，再静默发起轻量 `scope=consumption` 校准；
 * - 未命中缓存（如自定义时段或进页首 20ms 抢点）则直接走 `<5ms` 的 `scope=consumption` 通道。
 */
export function selectConsumptionTimeRange(
  nextRange,
  { customStartMs = undefined, customEndMs = undefined, cyclePool = undefined } = {}
) {
  const targetRange = String(nextRange || 'today');
  const prevSt = telemetryStore.getState();
  const nextStartMs =
    targetRange === 'custom'
      ? Number(customStartMs !== undefined ? customStartMs : prevSt.customStartMs || 0)
      : prevSt.customStartMs;
  const nextEndMs =
    targetRange === 'custom'
      ? Number(customEndMs !== undefined ? customEndMs : prevSt.customEndMs || 0)
      : prevSt.customEndMs;
  const nextCyclePool =
    targetRange === 'cycle'
      ? String(cyclePool !== undefined ? cyclePool || 'all' : prevSt.selectedCyclePool || 'all')
      : prevSt.selectedCyclePool || 'all';

  const statePatch = { selectedTimeRange: targetRange };
  if (targetRange !== 'custom') {
    try {
      globalThis.localStorage?.setItem('ag.consumption.lastRange', targetRange);
    } catch {
      // Ignore storage access errors in sandboxed webviews or unit tests.
    }
  }
  if (cyclePool !== undefined) {
    statePatch.selectedCyclePool = nextCyclePool;
  }
  if (targetRange === 'custom') {
    statePatch.customStartMs = nextStartMs;
    statePatch.customEndMs = nextEndMs;
  }

  const cacheKey = makeConsumptionRangeCacheKey(
    targetRange,
    nextStartMs,
    nextEndMs,
    targetRange === 'cycle' ? nextCyclePool : 'all'
  );
  const cached = getConsumptionRangeCacheEntry(cacheKey);
  const prevTelemetry = prevSt.telemetry;

  if (cached && prevTelemetry) {
    const currentRev = Number(prevTelemetry.consumption?.revision || 0);
    const nextTelemetry = applyCachedConsumptionSlice(
      prevTelemetry,
      cached,
      currentRev > 0 ? currentRev : cached.revision
    );
    telemetryStore.setState({ ...statePatch, telemetry: nextTelemetry });
    if (currentRev > 0 && cached.revision === currentRev) {
      return Promise.resolve(nextTelemetry);
    }
    return fetchConsumptionRangeSlice({
      range: targetRange,
      customStartMs: nextStartMs,
      customEndMs: nextEndMs,
      cyclePool: nextCyclePool,
    });
  }

  telemetryStore.setState(statePatch);
  return fetchConsumptionRangeSlice({
    range: targetRange,
    customStartMs: nextStartMs,
    customEndMs: nextEndMs,
    cyclePool: nextCyclePool,
  });
}

export function selectConsumptionCyclePool(nextPool = 'all') {
  return selectConsumptionTimeRange('cycle', { cyclePool: String(nextPool || 'all') });
}

/**
 * 仅在进入「用量统计」视图时触发一次静默后台预取，拉齐全部 7 个预设区间到前端缓存以实现 0ms 瞬切。
 */
export function prefetchConsumptionPresets() {
  const prevTelemetry = telemetryStore.getState().telemetry;
  if (
    prevTelemetry?.settings &&
    normalizeConsumptionModules(prevTelemetry.settings.consumptionModules).length === 0
  ) {
    return Promise.resolve(false);
  }
  const currentRev = Number(prevTelemetry?.consumption?.revision || 0);
  if (currentRev > 0 && lastPrefetchedUsageRevision === currentRev && hasAllPresetRangesCached(currentRev)) {
    return Promise.resolve(true);
  }
  if (inFlightPresetsPrefetch) {
    return inFlightPresetsPrefetch;
  }

  const current = telemetryStore.getState();
  const effectiveConvId = current.selectedConversationId || current.hostRouteConversationId || '';
  const params = new URLSearchParams();
  if (effectiveConvId) params.set('conversationId', effectiveConvId);
  params.set('scope', 'consumption-presets');

  const reqEpoch = endpointSwitchEpoch;
  const cacheEpoch = getConsumptionCacheEpoch();
  const task = queryTelemetry(params, 'consumption-presets', captureEndpointContext(() => cacheEpoch === getConsumptionCacheEpoch()))
    .then((payload) => {
      if (reqEpoch !== endpointSwitchEpoch || cacheEpoch !== getConsumptionCacheEpoch()) return false;
      if (payload?.scope === 'consumption-presets' && payload.ranges && typeof payload.ranges === 'object') {
        const rev = Number(payload.usageRevision || currentRev || 0);
        for (const [rangeKey, entry] of Object.entries(payload.ranges)) {
          if (!entry || typeof entry !== 'object') continue;
          recordConsumptionSliceToCache(
            { ...entry, revision: rev },
            entry.modelBreakdown,
            { usageRevision: rev, conversationId: current.telemetry?.activeConversation?.cascadeId || '' }
          );
        }
        if (rev > 0) {
          lastPrefetchedUsageRevision = rev;
        }
        return true;
      }
      return false;
    })
    .catch((error) => {
      if (error?.name !== 'AbortError') console.error('Consumption prefetch failed', error);
      return false;
    })
    .finally(() => {
      if (inFlightPresetsPrefetch === task) {
        inFlightPresetsPrefetch = null;
      }
    });

  inFlightPresetsPrefetch = task;
  return task;
}

export function invalidateTelemetryPoll() { inFlightTelemetryPoll = null; }
export function clearConsumptionRangeCache() {
  latestConsumptionReqSeq += 1;
  abortSidecarApiKey('consumption-range');
  abortSidecarApiKey('consumption-presets');
  invalidateConsumptionCache();
  lastPrefetchedUsageRevision = 0;
  inFlightPresetsPrefetch = null;
}
export function clearConversationViewCache() {
  invalidateConversationCache();
  if (deferredConvSyncTimer) clearTimeout(deferredConvSyncTimer);
  deferredConvSyncTimer = null;
}
const polling = createTelemetryPolling({
  runPoll: () => fetchTelemetry({ force: false }),
  getContext: () => ({ telemetry: telemetryStore.getState().telemetry, activeForceCount, consecutivePollFailures }),
  onStop: () => {
    telemetryReadEpoch += 1;
    latestRequestSeq += 1;
    latestConsumptionReqSeq += 1;
    latestConversationSwitchSeq += 1;
    inFlightTelemetryPoll = null;
    activeForceCount = 0;
    for (const key of ['telemetry-poll', 'telemetry-force', 'conversation-switch', 'consumption-range', 'consumption-presets']) abortSidecarApiKey(key);
    advanceConsumptionCacheEpoch();
    inFlightPresetsPrefetch = null;
    for (const [timer, resolve] of forceDelays) { clearTimeout(timer); resolve(); }
    forceDelays.clear();
    if (feedbackTimer) clearTimeout(feedbackTimer);
    if (deferredConvSyncTimer) clearTimeout(deferredConvSyncTimer);
    feedbackTimer = null;
    deferredConvSyncTimer = null;
  },
});
export function startAsyncTelemetryLoop(intervalMs = 2000) { return polling.start(intervalMs); }
export function stopAsyncTelemetryLoop() { polling.stop(); }
