/**
 * @fileoverview Bounded conversation and consumption caches.
 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { resolveConsumptionComputeFlags } from '../../shared/settings-normalization.mjs';


const MAX_CONSUMPTION_RANGE_CACHE = 24;
const MAX_CONVERSATION_VIEW_CACHE = 12;
const MAX_CONVERSATION_VIEW_CACHE_STEPS = 10000;
const CONSUMPTION_PRESET_KEYS = ['cycle', 'today', '24h', '7d', '14d', '30d', 'all'];
const consumptionRangeCache = new Map();
const conversationViewCache = new Map();
export function makeConsumptionRangeCacheKey(
  range,
  customStartMs = 0,
  customEndMs = 0,
  cyclePool = 'all'
) {
  const key = String(range || 'all');
  if (key === 'custom') {
    return `custom:${Number(customStartMs || 0)}:${Number(customEndMs || 0)}`;
  }
  if (key === 'cycle' && cyclePool && cyclePool !== 'all') {
    return `cycle:${String(cyclePool)}`;
  }
  return key;
}

let consumptionCacheEpoch = 0;

export function getConsumptionCacheEpoch() {
  return consumptionCacheEpoch;
}

export function advanceConsumptionCacheEpoch() {
  consumptionCacheEpoch += 1;
  return consumptionCacheEpoch;
}

export function invalidateConsumptionCache() {
  consumptionCacheEpoch += 1;
  consumptionRangeCache.clear();
}

export function invalidateConversationCache() {
  conversationViewCache.clear();
}

function buildConsumptionScopeSig(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const ep = payload.endpoint || {};
  const acct = payload.account || {};
  const set = payload.settings || {};
  const cloud = payload.cloudStatus || {};
  return `${String(ep.id || LOCAL_ENDPOINT_ID)}|${String(acct.status || '')}|${String(acct.email || acct.name || '').toLowerCase()}|${String(set.weeklyLimitMode || '')}|${String(cloud.catalogVersion || '')}|${JSON.stringify(set.promptCacheFamilyTtlSec || null)}|${JSON.stringify(set.promptCacheModelTtlSec || null)}|${resolveConsumptionComputeFlags(set).sig}`;
}
export function recordConversationViewToCache(payload) {
  const active = payload?.activeConversation;
  const cidLower = String(active?.cascadeId || '').trim().toLowerCase();
  if (!cidLower || payload?.stepsOmitted || !Array.isArray(active?.recentSteps)) return;
  let stepCount = Array.isArray(active?.recentSteps) ? active.recentSteps.length : 0;
  if (Array.isArray(active?.agents)) {
    for (const ag of active.agents) {
      if (Array.isArray(ag?.recentSteps)) stepCount += ag.recentSteps.length;
    }
  }
  const entry = {
    cascadeId: active.cascadeId,
    activeConversation: active,
    activePool: payload.quotas?.activePool || null,
    weekly: payload.quotas?.weekly || null,
    sessionConsumption: payload.consumption?.session || null,
    sessionPresets:
      payload.consumption?.sessionPresets ||
      (payload.consumption?.presets
        ? Object.fromEntries(
            Object.entries(payload.consumption.presets).map(([k, v]) => [k, v?.session || null])
          )
        : null),
    stepRevision: String(payload.stepRevision || ''),
    stepCount,
    cachedAtMs: Date.now(),
  };
  conversationViewCache.delete(cidLower);
  conversationViewCache.set(cidLower, entry);
  let totalCachedSteps = 0;
  for (const rec of conversationViewCache.values()) {
    totalCachedSteps += Number(rec?.stepCount || 0);
  }
  while (
    conversationViewCache.size > MAX_CONVERSATION_VIEW_CACHE ||
    (conversationViewCache.size > 2 && totalCachedSteps > MAX_CONVERSATION_VIEW_CACHE_STEPS)
  ) {
    const oldestKey = conversationViewCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = conversationViewCache.get(oldestKey);
    conversationViewCache.delete(oldestKey);
    totalCachedSteps -= Number(evicted?.stepCount || 0);
  }
}

export function resolveCachedConversationRootId(telemetry, effectiveConvId) {
  const target = String(effectiveConvId || '').trim();
  const convs = Array.isArray(telemetry?.conversations) ? telemetry.conversations : [];
  if (!target) {
    return String(convs[0]?.cascadeId || '').trim().toLowerCase();
  }
  const lower = target.toLowerCase();
  if (conversationViewCache.has(lower)) return lower;
  const matchedRoot = convs.find(
    (c) =>
      String(c?.cascadeId || '').toLowerCase() === lower ||
      (Array.isArray(c?.memberCascadeIds) &&
        c.memberCascadeIds.some((m) => String(m || '').toLowerCase() === lower))
  );
  return String(matchedRoot?.cascadeId || lower).trim().toLowerCase();
}
function putConsumptionRangeCacheEntry(cacheKey, entry) {
  if (!cacheKey || !entry) return;
  consumptionRangeCache.delete(cacheKey);
  consumptionRangeCache.set(cacheKey, entry);
  while (consumptionRangeCache.size > MAX_CONSUMPTION_RANGE_CACHE) {
    consumptionRangeCache.delete(consumptionRangeCache.keys().next().value);
  }
}

export function recordConsumptionSliceToCache(
  cons,
  modelBreakdown,
  { customStartMs = 0, customEndMs = 0, cyclePool = 'all', usageRevision = 0, conversationId = '' } = {}
) {
  const rangeKey = String(cons?.selectedRange?.key || '');
  if (!rangeKey) return;
  const resolvedPool =
    rangeKey === 'cycle'
      ? String(cons?.selectedRange?.pool || cyclePool || 'all')
      : 'all';
  const cacheKey = makeConsumptionRangeCacheKey(
    rangeKey,
    rangeKey === 'custom' ? customStartMs || cons.selectedRange?.startMs || 0 : 0,
    rangeKey === 'custom' ? customEndMs || cons.selectedRange?.endMs || 0 : 0,
    resolvedPool
  );
  putConsumptionRangeCacheEntry(cacheKey, {
    revision: Number(cons.revision ?? usageRevision ?? 0),
    selectedRange: cons.selectedRange,
    session: cons.session,
    conversationId,
    account: cons.account,
    trendSeries: Array.isArray(cons.trendSeries) ? cons.trendSeries : [],
    sourcesBreakdown: Array.isArray(cons.sourcesBreakdown) ? cons.sourcesBreakdown : [],
    topConversations: Array.isArray(cons.topConversations) ? cons.topConversations : [],
    topWorkspaces: Array.isArray(cons.topWorkspaces) ? cons.topWorkspaces : [],
    modelCongestion: Array.isArray(cons.modelCongestion) ? cons.modelCongestion : [],
    safetyRange: cons.safetyRange ?? null,
    modelBreakdown: Array.isArray(modelBreakdown) ? modelBreakdown : [],
  });
}
export function hasAllPresetRangesCached(expectedRevision) {
  for (const key of CONSUMPTION_PRESET_KEYS) {
    const entry = consumptionRangeCache.get(key);
    if (!entry) return false;
    if (expectedRevision > 0 && entry.revision !== expectedRevision) return false;
  }
  return true;
}

let consumptionCacheScopeSig = '';
export function trackConsumptionCacheScope(payload) {
  const next = buildConsumptionScopeSig(payload);
  if (!next) return false;
  const changed = Boolean(consumptionCacheScopeSig && consumptionCacheScopeSig !== next);
  consumptionCacheScopeSig = next;
  return changed;
}
export function resetConsumptionCacheScope() { consumptionCacheScopeSig = ''; }
export function getConsumptionRangeCacheEntry(key) { return consumptionRangeCache.get(key); }
export function getConversationViewCacheEntry(key) { return conversationViewCache.get(key); }
