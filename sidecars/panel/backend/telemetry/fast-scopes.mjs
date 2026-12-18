/** @fileoverview 已完成遥测快照和 conversation/consumption/presets 快路径。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import {
  ALL_CONSUMPTION_COMPUTE_FLAGS,
  resolveConsumptionComputeFlags,
} from '../../shared/settings-normalization.mjs';
import {
  aggregateConsumptionPresetBundle,
  aggregateSelectedWindowUsage,
  aggregateSessionUsageForFamily,
} from '../usage/selected.mjs';
import {
  appendSafetyModelsToBreakdown,
  attachSafetyReviewsToActiveConversation,
  buildActivePoolAndWeeklyQuotas,
  enrichTopConversationTitles,
  enrichTopWorkspaces,
  resolveActivePoolKeyFromStep,
} from './views.mjs';
import { buildActiveConversationAssembly } from './agents.mjs';
import { computeRuntimeCodeVersion } from '../core/runtime-version.mjs';
import { findTrajectoryCacheEntry } from './steps.mjs';
import { getEndpointCacheStore } from '../upstream/endpoints.mjs';
import { getPricingPhaseEpoch, pricingCatalogRevision } from '../pricing/catalog.mjs';
import { loadSettings } from '../settings/store.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { summarizeSafetyMonitorForRange } from '../safety/log-format.mjs';

const MAX_TELEMETRY_SNAPSHOT_ENDPOINTS = 8;
const lastCompletedTelemetrySnapshotsByEndpoint = new Map();

function resolveValidFastSnapshot(endpoint = null) {
  const isRemote = Boolean(endpoint?.isRemote);
  const endpointId = isRemote ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const snap = lastCompletedTelemetrySnapshotsByEndpoint.get(endpointId);
  if (!snap || !snap.basePayload || !snap.aggContext) return null;
  const expectedSig = isRemote
    ? `${Number(endpoint?.instanceId || 0)}|${String(endpoint?.baseUrl || '')}|${String(endpoint?.csrfToken || '')}`
    : String(lsRuntimeEndpoint.addr || '');
  if (snap.endpointSig !== expectedSig) return null;
  if (
    snap.catalogRevision !== pricingCatalogRevision ||
    snap.phaseEpoch !== getPricingPhaseEpoch()
  ) {
    return null;
  }
  const latestSettings = loadSettings();
  const latestCacheTtlSig = JSON.stringify([
    latestSettings.promptCacheFamilyTtlSec || null,
    latestSettings.promptCacheModelTtlSec || null,
  ]);
  if (
    latestSettings.weeklyLimitMode !== snap.weeklyLimitMode ||
    latestSettings.weeklyTokenBudget !== snap.weeklyTokenBudget ||
    latestSettings.weeklyCostBudget !== snap.weeklyCostBudget ||
    latestCacheTtlSig !== (snap.promptCacheTtlSig || '') ||
    resolveConsumptionComputeFlags(latestSettings).sig !== (snap.consumptionFlagsSig || '')
  ) {
    return null;
  }
  return snap;
}

function entryNeedsLazyTelemetryUpgrade(entry) {
  if (!entry || entry.archived || !Array.isArray(entry.steps)) {
    return false;
  }
  if (entry.steps.length === 0) {
    return Number(entry.rawStepCount) > 0 && Number(entry.anomalyTelemetry || 0) < 2;
  }
  const grpVer = Number(entry.contextGroupsTelemetry || 0);
  const needsUndoCtxUpgrade =
    grpVer < 2 || (grpVer === 2 && !entry.steps.some((st) => Boolean(st?.contextBreakdown)));
  let needsContextDetailsUpgrade = false;
  if (!entry.offlineTranscriptFallback && Number(entry.contextDetailsTelemetry || 0) < 1) {
    for (let i = entry.steps.length - 1; i >= 0; i--) {
      const cb = entry.steps[i]?.contextBreakdown;
      if (!cb || typeof cb !== 'object') continue;
      if (!cb.details) {
        const staticSum =
          Number(cb.systemToolsTokens || 0) +
          Number(cb.mcpToolsTokens || 0) +
          Number(cb.skillsTokens || 0) +
          Number(cb.systemPromptTokens || 0) +
          Number(cb.userRulesTokens || 0);
        needsContextDetailsUpgrade = staticSum > 0;
      }
      break;
    }
  }
  return (
    !entry.turnRailTelemetry ||
    Number(entry.anomalyTelemetry || 0) < 2 ||
    needsUndoCtxUpgrade ||
    needsContextDetailsUpgrade
  );
}

export function tryBuildFastConversationPayload(requestedConvId, filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const endpointId = endpoint ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const cacheStore = getEndpointCacheStore(endpoint);
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap || !Array.isArray(snap.sessions?.conversations)) return null;

  const convList = snap.sessions.conversations;
  const reqLower = String(requestedConvId || '').trim().toLowerCase();
  const activeConvSummary = reqLower
    ? convList.find((c) => String(c?.cascadeId || '').toLowerCase() === reqLower) ||
      convList.find((c) =>
        (c?.subagents || []).some((s) => String(s?.cascadeId || '').toLowerCase() === reqLower)
      ) ||
      null
    : convList[0] || null;
  if (!activeConvSummary?.cascadeId) return null;

  const activeCascadeId = activeConvSummary.cascadeId;
  if (
    snap.deferredCascadeIds instanceof Set &&
    (snap.deferredCascadeIds.has(String(activeCascadeId).toLowerCase()) ||
      (reqLower && snap.deferredCascadeIds.has(reqLower)))
  ) {
    return null;
  }
  const activeEntry = findTrajectoryCacheEntry(activeCascadeId, cacheStore, { hydrate: true });
  if (!activeEntry) return null;

  const subagentSummaries = Array.isArray(activeConvSummary.subagents)
    ? activeConvSummary.subagents
    : [];
  let needsBackgroundSync =
    activeConvSummary.status === 'CASCADE_RUN_STATUS_RUNNING' ||
    entryNeedsLazyTelemetryUpgrade(activeEntry);
  if (!needsBackgroundSync) {
    for (const subSum of subagentSummaries) {
      if (subSum?.status === 'CASCADE_RUN_STATUS_RUNNING') {
        needsBackgroundSync = true;
        break;
      }
      const subEntry = findTrajectoryCacheEntry(subSum?.cascadeId, cacheStore, { hydrate: true });
      if (!subEntry || entryNeedsLazyTelemetryUpgrade(subEntry)) {
        needsBackgroundSync = true;
        break;
      }
    }
  }

  const settings = loadSettings();
  const {
    activeConversation: assembledFastConversation,
    activeFamilyCascadeIds,
    latestFamilyStep,
  } = buildActiveConversationAssembly({
    activeCascadeId,
    activeConvSummary,
    activeEntry,
    resolveStepModel: snap.aggContext.resolveStepModel,
    knownUpstreamByModelKey: snap.knownUpstreamByModelKey,
    modelInputs: snap.aggContext.modelInputs,
    accountScope: snap.aggContext.currentAccountName,
    endpointId,
    cacheStore,
  });
  const activeConversation = attachSafetyReviewsToActiveConversation(assembledFastConversation, {
    enabled: settings.showStepSafetyReview === true,
    isRemote: Boolean(snap.basePayload?.endpoint?.isRemote),
    safetyMonitorSnapshot: snap.safetyMonitorSnapshot,
    activeFamilyCascadeIds,
    conversations: snap.sessions?.conversations,
    cacheStore,
  });

  const { activePoolKey, activeLive5h, activeLiveWeekly } = resolveActivePoolKeyFromStep(
    latestFamilyStep,
    snap.quotaContext.quotaPoolsMap
  );
  const { activePoolQuota, weeklyQuota } = buildActivePoolAndWeeklyQuotas({
    activePoolKey,
    activeLive5h,
    activeLiveWeekly,
    quotaPoolsMap: snap.quotaContext.quotaPoolsMap,
    isCustomWeeklyMode: snap.quotaContext.isCustomWeeklyMode,
    settings,
    weekBucket: snap.quotaContext.weekBucket,
    quotaWeekBucket: snap.quotaContext.quotaWeekBucket,
    poolsWeeklySummary: snap.quotaContext.poolsWeeklySummary,
  });

  const sessionUsage = aggregateSessionUsageForFamily({
    filterOpts,
    cycleAnchors: snap.aggContext.cycleAnchors,
    isCustomWeeklyMode: snap.aggContext.isCustomWeeklyMode,
    currentAccountName: snap.aggContext.currentAccountName,
    activeCascadeId,
    activeFamilyCascadeIds,
    resolveStepModel: snap.aggContext.resolveStepModel,
    quotaPoolsMap: snap.quotaContext.quotaPoolsMap,
    modelInputs: snap.aggContext.modelInputs,
    endpoint,
  });

  return {
    scope: 'conversation',
    timestamp: new Date().toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    account: snap.basePayload.account,
    activeCascadeId,
    activeConversation,
    quotas: {
      activePool: activePoolQuota,
      weekly: weeklyQuota,
      weeklyCapacityEstimate: snap.basePayload.quotas?.weeklyCapacityEstimate || null,
      ...(snap.basePayload.quotas?.externalChannels?.length > 0
        ? { externalChannels: snap.basePayload.quotas.externalChannels }
        : {}),
    },
    consumption: {
      session: sessionUsage.finalizedSelectedSession,
      sessionPresets: sessionUsage.sessionPresets,
    },
    needsBackgroundSync,
  };
}

export function tryBuildFastConsumptionPayload(filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap) return null;
  const cf = snap.aggContext?.modelInputs?.consumptionFlags || ALL_CONSUMPTION_COMPUTE_FLAGS;
  const nowMs = Date.now();
  if (!cf.any) {
    return {
      scope: 'consumption',
      timestamp: new Date(nowMs).toISOString(),
      endpoint: snap.basePayload.endpoint,
      uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
      usageRevision: 0,
      consumption: {
        revision: 0,
        selectedRange: { key: filterOpts.range || 'all', label: '', startMs: 0, endMs: 0 },
        session: {},
        account: {},
        trendSeries: [],
        sourcesBreakdown: [],
        topConversations: [],
        topWorkspaces: [],
        modelCongestion: [],
      },
      modelBreakdown: [],
    };
  }
  const agg = aggregateSelectedWindowUsage({
    filterOpts,
    ...snap.aggContext,
    endpoint,
  });
  const safetyRange =
    snap.safetyMonitorSnapshot && (cf.safety || cf.ranking)
      ? summarizeSafetyMonitorForRange(
          snap.safetyMonitorSnapshot,
          { key: agg.selectedWindow.key, startMs: agg.trendStartMs, endMs: agg.trendEndMs },
          nowMs
        )
      : null;
  return {
    scope: 'consumption',
    timestamp: new Date(nowMs).toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    usageRevision: agg.usageRevision,
    consumption: {
      revision: agg.usageRevision,
      selectedRange: {
        key: agg.selectedWindow.key,
        ...(agg.selectedWindow.pool ? { pool: agg.selectedWindow.pool } : {}),
        ...(agg.selectedWindow.poolLabel ? { poolLabel: agg.selectedWindow.poolLabel } : {}),
        ...(agg.selectedWindow.isFallbackWeek ? { isFallbackWeek: true } : {}),
        label: agg.selectedWindow.label,
        startMs: agg.trendStartMs,
        endMs: agg.trendEndMs,
      },
      session: agg.finalizedSelectedSession,
      account: agg.finalizedSelectedAccount,
      trendSeries: agg.trendSeries,
      sourcesBreakdown: agg.sourcesBreakdown,
      topConversations: cf.topConversations
        ? enrichTopConversationTitles(agg.topConversations, snap.sessions?.conversations)
        : [],
      topWorkspaces: cf.topWorkspaces
        ? enrichTopWorkspaces(agg.topWorkspaces, snap.sessions?.conversations)
        : [],
      modelCongestion: agg.modelCongestion || [],
      ...(cf.safety && safetyRange ? { safetyRange } : {}),
    },
    modelBreakdown: cf.modelBreakdown
      ? appendSafetyModelsToBreakdown(agg.modelBreakdown, safetyRange, agg.selectedWindow.pool)
      : [],
  };
}

export function tryBuildConsumptionPresetsPayload(filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap) return null;
  const cf = snap.aggContext?.modelInputs?.consumptionFlags || ALL_CONSUMPTION_COMPUTE_FLAGS;
  const nowMs = Date.now();
  if (!cf.any) {
    return {
      scope: 'consumption-presets',
      timestamp: new Date(nowMs).toISOString(),
      endpoint: snap.basePayload.endpoint,
      uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
      usageRevision: 0,
      ranges: {},
    };
  }
  const bundle = aggregateConsumptionPresetBundle({
    ...snap.aggContext,
    endpoint,
  });
  const enrichedRanges = {};
  for (const [rangeKey, entry] of Object.entries(bundle.ranges || {})) {
    const safetyRange =
      snap.safetyMonitorSnapshot && (cf.safety || cf.ranking)
        ? summarizeSafetyMonitorForRange(
            snap.safetyMonitorSnapshot,
            {
              key: entry?.selectedRange?.key || rangeKey,
              startMs: entry?.selectedRange?.startMs || 0,
              endMs: entry?.selectedRange?.endMs || 0,
            },
            nowMs
          )
        : null;
    enrichedRanges[rangeKey] = {
      ...entry,
      modelBreakdown: cf.modelBreakdown
        ? appendSafetyModelsToBreakdown(
            entry?.modelBreakdown,
            safetyRange,
            entry?.selectedRange?.pool
          )
        : [],
      topConversations: cf.topConversations
        ? enrichTopConversationTitles(entry?.topConversations, snap.sessions?.conversations)
        : [],
      topWorkspaces: cf.topWorkspaces
        ? enrichTopWorkspaces(entry?.topWorkspaces, snap.sessions?.conversations)
        : [],
      modelCongestion: entry?.modelCongestion || [],
      ...(cf.safety && safetyRange ? { safetyRange } : {}),
    };
  }
  return {
    scope: 'consumption-presets',
    timestamp: new Date(nowMs).toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    usageRevision: bundle.usageRevision,
    ranges: enrichedRanges,
  };
}

export function deleteCompletedTelemetrySnapshot(endpointId) {
  lastCompletedTelemetrySnapshotsByEndpoint.delete(endpointId);
}

export function clearCompletedTelemetrySnapshots() {
  lastCompletedTelemetrySnapshotsByEndpoint.clear();
}

export function getCompletedTelemetrySnapshot(endpointId) {
  return lastCompletedTelemetrySnapshotsByEndpoint.get(endpointId);
}

export function prepareCompletedTelemetrySnapshot(endpointId) {
  lastCompletedTelemetrySnapshotsByEndpoint.delete(endpointId);
  if (lastCompletedTelemetrySnapshotsByEndpoint.size >= MAX_TELEMETRY_SNAPSHOT_ENDPOINTS) {
    const oldestKey = lastCompletedTelemetrySnapshotsByEndpoint.keys().next().value;
    if (oldestKey !== undefined) {
      lastCompletedTelemetrySnapshotsByEndpoint.delete(oldestKey);
    }
  }
}

export function rememberCompletedTelemetrySnapshot(endpointId, snapshot) {
  lastCompletedTelemetrySnapshotsByEndpoint.set(endpointId, snapshot);
}
