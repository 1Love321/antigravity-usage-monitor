/**
 * @fileoverview 遥测载荷组装器与并发请求合并入口。
 *
 * 将遥测构建拆解为清晰的子阶段：
 * 1. 拉取用户状态、轨迹摘要与官方实时配额摘要（含账号切换缓存校验）；
 * 2. 调用 `buildOfficialQuotaPools` 构建动态模型映射与多模型配额池；
 * 3. 调用 `enumerateAndSyncConversations` 枚举会话并增量更新轨迹缓存；
 * 4. 调用 `enrichActiveConversationSteps` 与 `extractActiveContextTelemetry` 计算当前活跃会话指标与 10 通道上下文拆解；
 * 5. 调用 `aggregateMultiWindowUsage` 完成全量多窗口聚合，并组装精简的前端遥测 JSON。
 */

import { CLI_STATUS_SNAPSHOT_FILE, lsRuntimeEndpoint } from '../core/environment.mjs';
import {
  isAccountSwitchFeatureActive,
  normalizeAccountAutoSwitchThreshold,
  normalizeNetworkProxyMode,
  resolveConsumptionComputeFlags,
} from '../../shared/settings-normalization.mjs';
import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { handleAccountCredentialAction, normalizeAccountEmail } from '../accounts/actions.mjs';
import {
  mergeAccountQuotaSnapshots,
  resolveAutoSwitchTargetPool,
  resolvePoolUsedPct,
  selectAutoSwitchCandidate,
} from '../accounts/credentials.mjs';
import { isAccountPlatformSupported } from '../accounts/keyring.mjs';
import {
  SM_DAY_MS,
  SM_RETENTION_MS,
  summarizeSafetyMonitorForRange,
} from '../safety/log-format.mjs';
import { aggregateMultiWindowUsage } from '../usage/full.mjs';
import {
  appendSafetyModelsToBreakdown,
  attachSafetyReviewsToActiveConversation,
  buildActivePoolAndWeeklyQuotas,
  buildConversationListViews,
  buildExternalChannelsView,
  buildRunningConversationViews,
  buildWeeklyCapacityEstimate,
  createEmptyCycleSummary,
  createTelemetryQuickStats,
  enrichTopConversationTitles,
  enrichTopWorkspaces,
  resolveActivePoolKeyFromStep,
} from './views.mjs';
import {
  buildActiveConversationAssembly,
  clearConversationAssemblyMemo,
  deleteConversationAssembliesByPrefix,
} from './agents.mjs';
import { buildKnownUpstreamModelMap, findTrajectoryCacheEntry } from './steps.mjs';
import { buildOfficialQuotaPools, selectVisibleQuotaPools } from '../quota/pools.mjs';
import {
  callLsRpc,
  getCliFallbackQuotaSummary,
  getContextModelCatalog,
  getOfficialQuotaSummary,
  readCliBillingProviderMode,
} from '../upstream/rpc.mjs';
import {
  clearCompletedTelemetrySnapshots,
  deleteCompletedTelemetrySnapshot,
  getCompletedTelemetrySnapshot,
  prepareCompletedTelemetrySnapshot,
  rememberCompletedTelemetrySnapshot,
  tryBuildConsumptionPresetsPayload,
  tryBuildFastConsumptionPayload,
  tryBuildFastConversationPayload,
} from './fast-scopes.mjs';
import { clearUsageAggregatorMemo } from '../usage/snapshots.mjs';
import { computeRuntimeCodeVersion } from '../core/runtime-version.mjs';
import { createStepModelResolver } from '../pricing/model-pricing.mjs';
import { ensureLsEndpointDiscovered } from '../upstream/discovery.mjs';
import { enumerateAndSyncConversations } from '../scanner/scan-conversations.mjs';
import { getCliStatusLineRuntimeStatus } from '../cli/install.mjs';
import { getCliUsageHookRuntimeStatus } from '../cli/usage-hook-config.mjs';
import {
  getCloudStatus,
  getPricingPhaseEpoch,
  pricingCatalogRevision,
} from '../pricing/catalog.mjs';
import { getContextWindowGroups, getContextWindowModels } from '../settings/schema.mjs';
import { getDefaultCloudCodeProxyStatus } from '../bridge/cloudcode-proxy.mjs';
import { getDefaultWindowBridgeStatus } from '../bridge/controller.mjs';
import {
  getDeveloperRadarTelemetrySummary,
  maybeScheduleBackgroundDeveloperRadarCheck,
} from '../bridge/hot-update-radar.mjs';
import {
  getCachedOsSystemProxyUrl,
  inspectNetworkProxyRuntime,
} from '../proxy/system-proxy.mjs';
import { getEffectiveHostTheme } from '../host/theme-store.mjs';
import { getEndpointCacheStore, isTrueRemoteEndpoint } from '../upstream/endpoints.mjs';
import { mergeLocalAndHubSummaries, UUID_RE } from '../scanner/local-sources.mjs';
import { getFxStatus } from '../pricing/fx-rates.mjs';
import {
  getLocalCacheRebuildStatus,
  getLocalRebuildGeneration,
  setLocalBackgroundRebuildHook,
} from '../scanner/background-drain.mjs';
import { saveCliStatusSnapshotWithPolicy } from '../storage/cache/json-files.mjs';
import { loadSettings } from '../settings/store.mjs';
import { localSummaryMemo, readLocalSummarySnapshot } from '../storage/sqlite/native-summary.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import {
  flushAccountQuotaHistoryNow,
  getAccountLatestQuotaSnapshots,
  recordAccountQuotaSnapshot,
  resolveExternalBillingRuntimeContext,
} from '../quota/account-history.mjs';
import { refreshSafetyMonitorTelemetry } from '../safety/scanner.mjs';
import { updatePoolQuotaReservationEstimates } from '../quota/reservation-tracker.mjs';

/** 并发请求去重表（防止同一参数并发重复拉取）。 */
export const inFlightRequests = new Map();

const CLI_STATUS_SNAPSHOT_HEARTBEAT_MS = 8000;
const CLI_STATUS_SNAPSHOT_LIVE_MIN_INTERVAL_MS = 3000;
const CLI_STATUS_SNAPSHOT_QUOTA_ONLY_HEARTBEAT_MS = 5 * 60_000;
const POOL_PRIORITY_ORDER = ['Gemini', 'Argon', 'Carbon', 'Claude & GPT'];
const inFlightTelemetrySources = new Map();

const AUTO_SWITCH_COOLDOWN_MS = 180_000;
const AUTO_SWITCH_RETRY_BACKOFF_MS = 30_000;
const AUTO_SWITCH_NO_CANDIDATE_BACKOFF_MS = 15_000;
const AUTO_SWITCH_CANDIDATE_FAIL_TTL_MS = 10 * 60_000;
const AUTO_SWITCH_MAX_FAILED_CANDIDATES = 32;

const autoSwitchRuntimeState = {
  inFlight: false,
  cooldownUntilMs: 0,
  noCandidateUntilMs: 0,
  prevEmail: '',
  prevPoolUsed: new Map(),
  failedCandidates: new Map(),
};

export function resetAccountAutoSwitchRuntimeState() {
  autoSwitchRuntimeState.inFlight = false;
  autoSwitchRuntimeState.cooldownUntilMs = 0;
  autoSwitchRuntimeState.noCandidateUntilMs = 0;
  autoSwitchRuntimeState.prevEmail = '';
  autoSwitchRuntimeState.prevPoolUsed.clear();
  autoSwitchRuntimeState.failedCandidates.clear();
}

function snapshotPoolUsedForAutoSwitch(sortedQuotaPools) {
  const map = new Map();
  for (const pool of Array.isArray(sortedQuotaPools) ? sortedQuotaPools : []) {
    const pk = String(pool?.poolKey || pool?.family || pool?.poolLabel || '').trim().toLowerCase();
    if (!pk || pk === 'unknown') continue;
    map.set(pk, resolvePoolUsedPct(pool));
  }
  return map;
}

function getActiveBlockedAutoSwitchCandidates(nowMs) {
  const blocked = new Set();
  for (const [email, untilMs] of autoSwitchRuntimeState.failedCandidates.entries()) {
    if (untilMs <= nowMs) {
      autoSwitchRuntimeState.failedCandidates.delete(email);
    } else {
      blocked.add(email);
    }
  }
  return blocked;
}

function recordFailedAutoSwitchCandidate(email, nowMs) {
  if (!email) return;
  if (
    !autoSwitchRuntimeState.failedCandidates.has(email) &&
    autoSwitchRuntimeState.failedCandidates.size >= AUTO_SWITCH_MAX_FAILED_CANDIDATES
  ) {
    const oldest = autoSwitchRuntimeState.failedCandidates.keys().next().value;
    if (oldest !== undefined) autoSwitchRuntimeState.failedCandidates.delete(oldest);
  }
  autoSwitchRuntimeState.failedCandidates.set(email, nowMs + AUTO_SWITCH_CANDIDATE_FAIL_TTL_MS);
}

export async function evaluateAndTriggerAccountAutoSwitch({
  settings = null,
  accountStatus = '',
  activeEmail = '',
  activePoolKey = '',
  sortedQuotaPools = [],
  officialQuotaInfo = null,
  isRemote = false,
  nowMs = Date.now(),
  platform = process.platform,
  listAccountsFn = () => handleAccountCredentialAction({ action: 'list', includeSecurity: true }),
  switchAccountFn = ({ email, activeEmail: curEmail }) =>
    handleAccountCredentialAction({ action: 'switch', email, activeEmail: curEmail }),
  getSafeSnapshotsFn = (opts) => getAccountLatestQuotaSnapshots(opts),
  flushHistoryFn = (ts) => flushAccountQuotaHistoryNow(ts),
} = {}) {
  const cleanEmail = normalizeAccountEmail(activeEmail);
  const currentPoolUsed = snapshotPoolUsedForAutoSwitch(sortedQuotaPools);
  const prevPoolUsed =
    cleanEmail && autoSwitchRuntimeState.prevEmail === cleanEmail
      ? autoSwitchRuntimeState.prevPoolUsed
      : null;
  if (cleanEmail) {
    autoSwitchRuntimeState.prevEmail = cleanEmail;
    autoSwitchRuntimeState.prevPoolUsed = currentPoolUsed;
  }

  if (
    isRemote ||
    accountStatus !== 'signedIn' ||
    !cleanEmail ||
    !officialQuotaInfo?.data ||
    officialQuotaInfo.isStale ||
    !isAccountPlatformSupported(platform) ||
    !isAccountSwitchFeatureActive(settings)
  ) {
    return { switched: false, reason: 'ineligible_context' };
  }

  const threshold = normalizeAccountAutoSwitchThreshold(settings?.accountAutoSwitchThreshold);
  if (threshold <= 0) {
    return { switched: false, reason: 'disabled' };
  }
  if (autoSwitchRuntimeState.inFlight || nowMs < autoSwitchRuntimeState.cooldownUntilMs) {
    return { switched: false, reason: 'cooldown' };
  }

  const target = resolveAutoSwitchTargetPool({
    activePoolKey,
    sortedQuotaPools,
    previousUsedByPool: prevPoolUsed,
    threshold,
  });
  if (!target) {
    return { switched: false, reason: 'below_threshold' };
  }
  if (nowMs < autoSwitchRuntimeState.noCandidateUntilMs && target.reason !== 'rising_consumption') {
    return { switched: false, reason: 'no_candidate_backoff' };
  }

  autoSwitchRuntimeState.inFlight = true;
  try {
    const listRes = await listAccountsFn();
    if (!listRes || listRes.error || listRes.supported !== true) {
      autoSwitchRuntimeState.cooldownUntilMs = nowMs + AUTO_SWITCH_RETRY_BACKOFF_MS;
      return { switched: false, reason: 'list_unavailable' };
    }
    if (listRes.security?.enabled && listRes.security.unlocked === false) {
      autoSwitchRuntimeState.cooldownUntilMs = nowMs + AUTO_SWITCH_RETRY_BACKOFF_MS;
      return { switched: false, reason: 'vault_locked' };
    }
    if (listRes.switchState?.state === 'starting' || listRes.switchState?.state === 'written') {
      autoSwitchRuntimeState.cooldownUntilMs = nowMs + AUTO_SWITCH_RETRY_BACKOFF_MS;
      return { switched: false, reason: 'switch_already_pending' };
    }

    const accounts = Array.isArray(listRes.accounts) ? listRes.accounts : [];
    const safeSnapshots = getSafeSnapshotsFn({ allowedEmails: accounts });
    const mergedQuotas = mergeAccountQuotaSnapshots(listRes.quotas, safeSnapshots);
    const blockedEmails = getActiveBlockedAutoSwitchCandidates(nowMs);
    const candidate = selectAutoSwitchCandidate({
      activeEmail: cleanEmail,
      targetPoolKey: target.poolKey,
      threshold,
      accounts,
      quotas: mergedQuotas,
      nowMs,
      blockedEmails,
    });
    if (!candidate) {
      autoSwitchRuntimeState.noCandidateUntilMs = nowMs + AUTO_SWITCH_NO_CANDIDATE_BACKOFF_MS;
      return { switched: false, reason: 'no_eligible_candidate', targetPoolKey: target.poolKey };
    }

    flushHistoryFn(nowMs);
    const switchRes = await switchAccountFn({ email: candidate.email, activeEmail: cleanEmail });
    if (!switchRes || switchRes.error || switchRes.restarting !== true) {
      recordFailedAutoSwitchCandidate(candidate.email, nowMs);
      autoSwitchRuntimeState.cooldownUntilMs = nowMs + AUTO_SWITCH_RETRY_BACKOFF_MS;
      return {
        switched: false,
        reason: 'switch_failed',
        error: switchRes?.error || 'switchStartFailed',
        targetPoolKey: target.poolKey,
        candidateEmail: candidate.email,
      };
    }

    flushHistoryFn(nowMs);
    clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
    autoSwitchRuntimeState.cooldownUntilMs = nowMs + AUTO_SWITCH_COOLDOWN_MS;
    autoSwitchRuntimeState.noCandidateUntilMs = 0;
    return {
      switched: true,
      targetPoolKey: target.poolKey,
      candidateEmail: candidate.email,
      threshold,
    };
  } catch (error) {
    autoSwitchRuntimeState.cooldownUntilMs = nowMs + AUTO_SWITCH_RETRY_BACKOFF_MS;
    console.error('[account-auto-switch] failed:', error);
    return { switched: false, reason: 'error' };
  } finally {
    autoSwitchRuntimeState.inFlight = false;
  }
}
export function clearTelemetryBuilderMemo(endpointId = null) {
  if (endpointId) {
    const epKey = String(endpointId);
    deleteCompletedTelemetrySnapshot(epKey);
    const srcPrefix = `[${JSON.stringify(epKey)},`;
    for (const key of Array.from(inFlightTelemetrySources.keys())) {
      if (key.startsWith(srcPrefix)) {
        inFlightTelemetrySources.delete(key);
      }
    }
    const prefix = `${epKey}::`;
    for (const key of Array.from(inFlightRequests.keys())) {
      if (key.startsWith(prefix)) {
        inFlightRequests.delete(key);
      }
    }
    deleteConversationAssembliesByPrefix(prefix);
    clearUsageAggregatorMemo(epKey);
    return;
  }
  inFlightRequests.clear();
  inFlightTelemetrySources.clear();
  clearConversationAssemblyMemo();
  clearCompletedTelemetrySnapshots();
  clearUsageAggregatorMemo();
}

setLocalBackgroundRebuildHook(({ finished } = {}) => {
  clearUsageAggregatorMemo(LOCAL_ENDPOINT_ID);
  if (finished) {
    clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
  }
});

async function readTelemetrySources(
  requestedConvId,
  forceQuotaRefresh,
  currentAccountName,
  accountScope,
  userStatus,
  endpoint = null,
  progressiveLocalSync = false,
  expectedGeneration = null
) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const isTrueRemote = isTrueRemoteEndpoint(endpoint);
  const skipRedundantSummaryForce =
    Boolean(localSummaryMemo.available) &&
    Date.now() - Number(localSummaryMemo.refreshedAtMs || 0) < 1500;
  const localSummaries = isTrueRemote
    ? { available: false, summariesObj: {}, sideQuestionParents: {} }
    : readLocalSummarySnapshot(undefined, {
        forceRefresh: Boolean(forceQuotaRefresh && !skipRedundantSummaryForce),
      });
  const requestedId = String(requestedConvId || '').trim().toLowerCase();
  const missingId = !isRemote && localSummaries.available &&
    UUID_RE.test(requestedId) && !localSummaries.byId.has(requestedId) ? requestedId : '';
  const needsHub = !localSummaries.available || endpoint?.isLocalVsCode || missingId;
  const [allTrajRes, officialQuotaInfo, contextModelCatalog] = await Promise.all([
    needsHub ? callLsRpc('GetAllCascadeTrajectories', {}, 5000, endpoint).catch(() => ({})) : null,
    userStatus
      ? getOfficialQuotaSummary(forceQuotaRefresh, currentAccountName, endpoint)
      : !isRemote && lsRuntimeEndpoint.addr !== 'test.invalid'
        ? getCliFallbackQuotaSummary(forceQuotaRefresh, {
            onUpdate: () => clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID),
          })
        : null,
    getContextModelCatalog(endpoint),
  ]);

  const liveBillingChannel =
    !isTrueRemote &&
    (officialQuotaInfo?.geminiApiKeyStatus?.active || userStatus?.isUsingLocalGeminiApiKey)
      ? 'gemini_api'
      : userStatus?.isAdc || officialQuotaInfo?.vertexAdcActive
        ? 'vertex_ai'
        : '';

  const mergedSummariesObj = localSummaries.available
    ? mergeLocalAndHubSummaries(localSummaries.summariesObj, allTrajRes?.trajectorySummaries, missingId)
    : allTrajRes?.trajectorySummaries || {};
  const sessions = await enumerateAndSyncConversations({
    summariesObj: mergedSummariesObj,
    summariesFromLocalDb: localSummaries.available,
    summariesAvailable: Boolean(localSummaries.available || allTrajRes?.trajectorySummaries),
    localSummaryIndex: localSummaries.available ? localSummaries.byId : null,
    sideQuestionParents: localSummaries.available ? localSummaries.sideQuestionParents : {},
    currentAccountName: accountScope,
    activeBillingChannel: liveBillingChannel,
    requestedConvId,
    forceRefresh: forceQuotaRefresh,
    progressiveLocalSync,
    expectedGeneration,
    endpoint,
  });
  return { officialQuotaInfo, contextModelCatalog, sessions };
}

function getTelemetrySources(
  requestedConvId,
  forceQuotaRefresh,
  currentAccountName,
  accountScope,
  userStatus,
  endpoint = null,
  progressiveLocalSync = false,
  expectedGeneration = null
) {
  const endpointKey = endpoint?.isRemote ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const read = () => readTelemetrySources(
    requestedConvId,
    forceQuotaRefresh,
    currentAccountName,
    accountScope,
    userStatus,
    endpoint,
    progressiveLocalSync,
    expectedGeneration
  );
  if (forceQuotaRefresh) return read();
  const key = JSON.stringify([
    endpointKey,
    requestedConvId || '',
    accountScope,
    Boolean(userStatus),
    Boolean(progressiveLocalSync),
    expectedGeneration,
  ]);
  const existing = inFlightTelemetrySources.get(key);
  if (existing) return existing;
  const pending = read().finally(() => {
    inFlightTelemetrySources.delete(key);
  });
  inFlightTelemetrySources.set(key, pending);
  return pending;
}

/**
 * 构建完整的前端遥测载荷（核心内部实现，直接供单元测试沙箱调用）。
 *
 * @param {string} requestedConvId 请求指定的会话 ID（为空时自动选定最近活跃会话）
 * @param {boolean} [forceQuotaRefresh=false] 是否强制穿透官方配额缓存与失败退避
 * @param {{ range?: string, startMs?: number, endMs?: number, endpoint?: object|null }} [filterOpts={}] 时间范围筛选选项与可选远端端点
 * @returns {Promise<object>}
 */
export async function buildTelemetryPayloadInternal(
  requestedConvId,
  forceQuotaRefresh = false,
  filterOpts = {}
) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const isRemote = Boolean(endpoint);
  const isTrueRemote = isTrueRemoteEndpoint(endpoint);
  const endpointId = isRemote ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const endpointLabel = isRemote ? String(endpoint.label || 'SSH') : '';
  const cacheStore = getEndpointCacheStore(endpoint);
  const buildGeneration = isTrueRemote ? 0 : getLocalRebuildGeneration();

  const settings = loadSettings();
  let userStatus = await callLsRpc('GetUserStatus', {}, 5000, endpoint)
    .then((data) => data?.userStatus)
    .catch(() => null);
  if (
    !isRemote &&
    !userStatus &&
    lsRuntimeEndpoint.addr !== 'test.invalid' &&
    (!lsRuntimeEndpoint.baseUrl || lsRuntimeEndpoint.isDynamic)
  ) {
    const prevBaseUrl = lsRuntimeEndpoint.baseUrl;
    const prevCsrf = lsRuntimeEndpoint.csrfToken;
    await ensureLsEndpointDiscovered({
      force: true,
      respectCooldown: !forceQuotaRefresh,
    });
    if (
      lsRuntimeEndpoint.baseUrl &&
      (lsRuntimeEndpoint.baseUrl !== prevBaseUrl || lsRuntimeEndpoint.csrfToken !== prevCsrf)
    ) {
      userStatus = await callLsRpc('GetUserStatus', {})
        .then((data) => data?.userStatus)
        .catch(() => null);
    }
  }
  const currentAccountName = userStatus?.email || userStatus?.name || '';
  const accountStatus = currentAccountName ? 'signedIn' :
    userStatus && !userStatus.userTier && !userStatus.planStatus ? 'signedOut' : 'unknown';
  const accountScope = accountStatus === 'signedOut' ? null : currentAccountName;
  const { officialQuotaInfo, contextModelCatalog, sessions } = await getTelemetrySources(
    requestedConvId,
    forceQuotaRefresh,
    currentAccountName,
    accountScope,
    userStatus,
    endpoint,
    Boolean(filterOpts?.progressiveLocalSync),
    isTrueRemote ? null : buildGeneration
  );
  const { conversations, activeConvSummary, activeCascadeId, deferredCascadeIds } = sessions;

  const officialQuota = officialQuotaInfo?.data || null;
  const clientConfigs = userStatus?.cascadeModelConfigData?.clientModelConfigs || [];

  const isGeminiApiKeyActive = Boolean(
    !isTrueRemote && (officialQuotaInfo?.geminiApiKeyStatus?.active || userStatus?.isUsingLocalGeminiApiKey)
  );

  // 1. 构建官方实时配额池与动态模型目录
  const { dynamicModelMap, quotaPoolsMap, detectedExternalCatalog } = buildOfficialQuotaPools(
    officialQuota,
    clientConfigs,
    { availableModelsCatalog: contextModelCatalog, isGeminiApiKeyActive }
  );

  const cliBillingMode = isTrueRemote ? '' : readCliBillingProviderMode();
  const stateEndpointId = isTrueRemote ? endpointId : LOCAL_ENDPOINT_ID;
  const extRuntime = resolveExternalBillingRuntimeContext({
    endpointId: stateEndpointId,
    isRemote: isTrueRemote,
    userStatus,
    officialQuotaInfo,
    clientConfigs,
    contextModelCatalog,
    quotaPoolsMap,
    detectedExternalCatalog,
    cliBillingMode,
    accountScope: accountScope || '',
  });

  const resolveStepModel = createStepModelResolver(dynamicModelMap);

  // 3. 计算当前活跃根会话及其子代理的步骤指标、10 通道上下文拆解与按模型汇总
  const reportedContextLimits = new Map();
  const knownUpstreamByModelKey = buildKnownUpstreamModelMap(reportedContextLimits, cacheStore);
  const activeEntry = findTrajectoryCacheEntry(activeCascadeId, cacheStore, { hydrate: true });
  const promptCacheTtlSettings = {
    promptCacheFamilyTtlSec: settings.promptCacheFamilyTtlSec,
    promptCacheModelTtlSec: settings.promptCacheModelTtlSec,
  };
  const promptCacheTtlSig = JSON.stringify([
    settings.promptCacheFamilyTtlSec || null,
    settings.promptCacheModelTtlSec || null,
  ]);
  const consumptionFlags = resolveConsumptionComputeFlags(settings);
  const modelInputs = {
    catalogRevision: pricingCatalogRevision,
    phaseEpoch: getPricingPhaseEpoch(),
    dynamicModelMap,
    runtimeBillingMode: extRuntime.runtimeBillingMode,
    cliBillingMode,
    hasOfficialSubscriptionBuckets: extRuntime.hasOfficialSubscriptionBuckets,
    externalChannelBindings: extRuntime.externalChannelBindings,
    externalChannelBindingsSig: extRuntime.externalChannelBindingsSig,
    promptCacheTtlSettings,
    promptCacheTtlSig,
    consumptionFlags,
  };
  const {
    activeConversation: assembledActiveConversation,
    activeFamilyCascadeIds,
    latestFamilyStep,
  } = buildActiveConversationAssembly({
    activeCascadeId,
    activeConvSummary,
    activeEntry,
    resolveStepModel,
    knownUpstreamByModelKey,
    modelInputs,
    accountScope,
    endpointId,
    cacheStore,
  });

  // 4. 识别当前活跃会话家族绑定的模型池（与 quota/pools.mjs 保持一致，将 Other 第三方模型归入 Claude & GPT）
  const {
    activePoolKey,
    isExternalChannel: isActiveExternalChannel,
    activeLive5h,
    activeLiveWeekly,
  } = resolveActivePoolKeyFromStep(latestFamilyStep, quotaPoolsMap);

  // 全局账号周期锚点采用稳定的配额池优先级（Gemini -> Argon -> Carbon -> Claude & GPT），
  // 防止切换不同会话时全局消费统计（consumption.presets.week / 5h）因重置时间偏移而突变
  let accountFiveHourResetMs = 0;
  let accountWeeklyResetMs = 0;
  for (const pk of POOL_PRIORITY_ORDER) {
    const pool = quotaPoolsMap.get(pk);
    if (!pool) continue;
    if (!accountFiveHourResetMs && pool.resetTime) {
      accountFiveHourResetMs = parseIsoMs(pool.resetTime);
    }
    if (!accountWeeklyResetMs && pool.weeklyResetTime) {
      accountWeeklyResetMs = parseIsoMs(pool.weeklyResetTime);
    }
  }
  const cycleAnchors = {
    fiveHourResetMs: accountFiveHourResetMs || parseIsoMs(activeLive5h?.resetTime),
    weeklyResetMs: accountWeeklyResetMs || parseIsoMs(activeLiveWeekly?.resetTime),
  };

  const isCustomWeeklyMode =
    settings.weeklyLimitMode === 'custom_tokens' || settings.weeklyLimitMode === 'custom_cost';

  // 5. 多时间窗口聚合（预设窗口 + 当前选定窗口 + 趋势 + 月序列 + 来源与模型拆解 + 各配额池独立周期统计）
  const {
    usageRevision, selectedWindow, trendStartMs, trendEndMs, finalizedSelectedSession,
    finalizedSelectedAccount, finalizedPresets, trendSeries, sourcesBreakdown, currentYear,
    monthlySeries, weekBucket, quotaWeekBucket, modelBreakdown, topConversations,
    topWorkspaces, modelCongestion, poolCycleStats, poolsWeeklySummary, externalChannelStats,
  } = aggregateMultiWindowUsage({
    filterOpts,
    cycleAnchors,
    isCustomWeeklyMode,
    currentAccountName: accountScope,
    activeCascadeId,
    activeFamilyCascadeIds,
    resolveStepModel,
    quotaPoolsMap,
    modelInputs,
    endpoint,
  });

  for (const [pk, poolObj] of quotaPoolsMap.entries()) {
    const pStats = poolCycleStats?.get(pk);
    poolObj.cycle5h = pStats?.cycle5h || createEmptyCycleSummary();
    poolObj.cycleWeekly = pStats?.cycleWeekly || createEmptyCycleSummary();
  }

  const runningPoolKeys = new Set();
  let hasUnknownRunningPool = false;
  for (const rootConv of conversations) {
    const isMainRunning = rootConv?.status === 'CASCADE_RUN_STATUS_RUNNING';
    const rawSubs = Array.isArray(rootConv?.subagents) ? rootConv.subagents : [];
    const runningSubs = rawSubs.filter((s) => s?.status === 'CASCADE_RUN_STATUS_RUNNING');
    if (!isMainRunning && runningSubs.length === 0) continue;

    const recordRunningPool = (cid) => {
      const entry = findTrajectoryCacheEntry(cid, cacheStore);
      const steps = Array.isArray(entry?.steps) ? entry.steps : [];
      const lastStep = steps.length > 0 ? steps[steps.length - 1] : null;
      if (!lastStep) {
        hasUnknownRunningPool = true;
        return;
      }
      const mInfo = resolveStepModel(lastStep);
      const lastBillingChannel = lastStep.billingChannel || mInfo.billingChannel || 'official';
      if (lastBillingChannel !== 'official') {
        return;
      }
      const { activePoolKey: pKey } = resolveActivePoolKeyFromStep(
        {
          modelKey: lastStep.modelKey || mInfo.modelId || 'unknown',
          family: mInfo.family,
          billingChannel: lastBillingChannel,
          modelLabel: mInfo.label,
          modelShort: mInfo.shortName,
          modelUpstream: mInfo.modelId,
        },
        quotaPoolsMap
      );
      if (pKey && pKey !== 'Unknown') {
        runningPoolKeys.add(pKey);
      } else {
        hasUnknownRunningPool = true;
      }
    };

    if (isMainRunning && !rootConv?.isBackgroundTaskOnly) recordRunningPool(rootConv.cascadeId);
    for (const sub of runningSubs) {
      recordRunningPool(sub.cascadeId);
    }
  }

  const localScanIncomplete = Boolean(
    (!isTrueRemote && getLocalCacheRebuildStatus()?.active) ||
      (deferredCascadeIds instanceof Set && deferredCascadeIds.size > 0)
  );

  const rawTierId = String(userStatus?.userTier?.id || '').trim();
  const rawTierName = String(userStatus?.userTier?.name || '').trim();
  const rawTierDesc = String(userStatus?.userTier?.description || '').trim();
  const rawPlanName = String(userStatus?.planStatus?.planInfo?.planName || '').trim();
  const tierIdLower = rawTierId.toLowerCase();
  const tierText = `${rawTierId} ${rawTierName} ${rawTierDesc}`;
  const resolvedTierMultiplier = /(?:^|[-_\s])5x(?:$|[-_\s])|ultra[-_]?lite/i.test(tierText)
    ? '5x'
    : /(?:^|[-_\s])20x(?:$|[-_\s])/i.test(tierText) ||
        tierIdLower === 'g1-ultra-tier' ||
        (/^g1-ultra(?:-[a-z0-9]+)?-tier$/i.test(tierIdLower) && !/lite|5x/i.test(tierIdLower))
      ? '20x'
      : '';
  const resolvedTierName =
    rawTierName ||
    (/ultra/i.test(tierIdLower)
      ? 'Google AI Ultra'
      : /pro/i.test(tierIdLower)
        ? 'Google AI Pro'
        : /free|standard/i.test(tierIdLower)
          ? 'Google AI Free'
          : 'Google AI');
  const isUltraTier = /\bultra\b/i.test(resolvedTierName) || /ultra/i.test(tierIdLower);
  const inferredPlanFallback = /\bfree\b/i.test(resolvedTierName)
    ? 'Free'
    : isUltraTier
      ? resolvedTierMultiplier || 'Ultra'
      : /\bpro\b/i.test(resolvedTierName)
        ? 'Pro'
        : '';
  // Google 上游对 Ultra 订阅的 planStatus.planInfo.planName 仍会返回 "Pro"，按 userTier.id 还原 5x / 20x
  const resolvedPlanName = isUltraTier
    ? resolvedTierMultiplier ||
      (rawPlanName && !/^pro$/i.test(rawPlanName) ? rawPlanName : 'Ultra')
    : rawPlanName || inferredPlanFallback;
  const hasExplicitPlanInfo = Boolean(rawTierId || rawTierName || rawPlanName);
  const quotaPlanTier = !hasExplicitPlanInfo
    ? ''
    : isUltraTier
      ? resolvedTierMultiplier
        ? `ultra-${resolvedTierMultiplier}`
        : 'ultra'
      : /\bfree\b|standard/i.test(`${rawTierId} ${resolvedTierName} ${rawPlanName}`)
        ? 'free'
        : /\bpro\b/i.test(`${rawTierId} ${resolvedTierName} ${rawPlanName}`)
          ? 'pro'
          : String(rawTierId || resolvedPlanName || resolvedTierName)
              .trim()
              .toLowerCase()
              .replace(/\s+/g, '-')
              .slice(0, 32);

  const nowMs = Date.now();
  const safetyMonitorSnapshot = !isTrueRemote
    ? refreshSafetyMonitorTelemetry({ nowMs, accountScope: accountScope || '' })
    : null;

  updatePoolQuotaReservationEstimates({
    endpointId: stateEndpointId,
    accountScope: accountScope || '',
    planTier: quotaPlanTier,
    quotaPoolsMap,
    poolCycleStats,
    runningPoolKeys,
    hasUnknownRunningPool,
    localScanIncomplete,
    detectExternalUsage: settings.detectExternalQuotaUsage === true,
    safetyMonitor: safetyMonitorSnapshot,
    quotaFetchedAtMs: officialQuotaInfo?.fetchedAtMs || 0,
    nowMs,
  });

  // 6. 组装当前活跃配额池与每周限额视图数据
  const { activePoolQuota, weeklyQuota } = buildActivePoolAndWeeklyQuotas({
    activePoolKey,
    activeLive5h,
    activeLiveWeekly,
    quotaPoolsMap,
    isCustomWeeklyMode,
    settings,
    weekBucket,
    quotaWeekBucket,
    poolsWeeklySummary,
  });

  const g1CreditEntry = (userStatus?.userTier?.availableCredits || []).find(
    (c) => c?.creditType === 'GOOGLE_ONE_AI'
  );
  const realAiCredits = Number(g1CreditEntry?.creditAmount || 0);
  const uiBundleVersion = computeRuntimeCodeVersion();

  // 预计算近期会话与运行中会话的轻量缓存速览指标（零额外 RPC 与零 SQLite 冷会话水合开销）
  const lastSnapshot = getCompletedTelemetrySnapshot(endpointId);
  const { quickCosts, getConversationQuickStats } = createTelemetryQuickStats({
    lastSnapshot,
    modelInputs,
    dynamicModelMap,
    resolveStepModel,
    knownUpstreamByModelKey,
    cacheStore,
  });

  // 7. 构建所有正在运行的主进程（根会话）及其子代理缩略状态列表
  const runningConversations = buildRunningConversationViews({
    conversations,
    cacheStore,
    activeCascadeId,
    getConversationQuickStats,
  });

  const sortedQuotaPools = selectVisibleQuotaPools(quotaPoolsMap).sort((a, b) => {
    const order = { Gemini: 0, Argon: 1, Carbon: 2, 'Claude & GPT': 3 };
    return (order[a.family] ?? 99) - (order[b.family] ?? 99);
  });
  if (
    !isRemote &&
    accountStatus === 'signedIn' &&
    userStatus?.email &&
    officialQuotaInfo?.data &&
    !officialQuotaInfo.isStale
  ) {
    recordAccountQuotaSnapshot(
      userStatus.email,
      sortedQuotaPools,
      officialQuotaInfo.fetchedAtMs || Date.now(),
      {
        isActiveHost: true,
        ...(hasExplicitPlanInfo
          ? {
              tierId: rawTierId,
              tierName: resolvedTierName,
              tierMultiplier: resolvedTierMultiplier,
              planName: resolvedPlanName,
            }
          : {}),
      }
    );
    if (!isActiveExternalChannel && lsRuntimeEndpoint.addr !== 'test.invalid') {
      void evaluateAndTriggerAccountAutoSwitch({
        settings,
        accountStatus,
        activeEmail: userStatus.email,
        activePoolKey,
        sortedQuotaPools,
        officialQuotaInfo,
        isRemote,
        nowMs,
      });
    }
  }
  const weeklyCapacityEstimate = buildWeeklyCapacityEstimate({
    sortedPools: sortedQuotaPools,
    isCustomWeeklyMode,
    hasOfficialData: Boolean(officialQuotaInfo?.data),
  });
  const externalChannels = buildExternalChannelsView({
    externalChannelStats,
    detectedExternalCatalog,
    ...extRuntime,
    cliBillingMode,
    hasDesktopUserStatus: Boolean(userStatus),
  });

  const hasSafetyMonitorData = Boolean(
    safetyMonitorSnapshot &&
      (safetyMonitorSnapshot.hasActiveSources ||
        [safetyMonitorSnapshot.window5h, safetyMonitorSnapshot.window24h, safetyMonitorSnapshot.window7d].some(
          (w) => (w?.flashLiteCalls || 0) > 0 || (w?.heavyCalls || 0) > 0
        ))
  );
  const selectedSafetyRange =
    hasSafetyMonitorData && (consumptionFlags.safety || consumptionFlags.ranking)
      ? summarizeSafetyMonitorForRange(safetyMonitorSnapshot, { key: selectedWindow.key, startMs: trendStartMs, endMs: trendEndMs }, nowMs)
      : null;

  const activeConversationWithSafety = attachSafetyReviewsToActiveConversation(
    assembledActiveConversation,
    {
      enabled: settings.showStepSafetyReview === true,
      isRemote: isRemote && !endpoint.isLocalVsCode,
      safetyMonitorSnapshot,
      activeFamilyCascadeIds,
      conversations,
      cacheStore,
    }
  );

  maybeScheduleBackgroundDeveloperRadarCheck(settings, isRemote ? endpoint : null);

  const finalPayload = {
    timestamp: new Date().toISOString(),
    hostPlatform: process.platform || 'unknown',
    endpoint: {
      id: endpointId,
      isRemote: isRemote && !endpoint.isLocalVsCode,
      label: endpoint?.isLocalVsCode ? '' : endpointLabel,
    },
    uiBundleVersion,
    windowBridge: getDefaultWindowBridgeStatus(),
    hostTheme: getEffectiveHostTheme(),
    cloudCodeProxy: getDefaultCloudCodeProxyStatus(),
    developerRadar: getDeveloperRadarTelemetrySummary(settings),
    networkProxy: inspectNetworkProxyRuntime(settings, {
      systemProxyUrl: getCachedOsSystemProxyUrl(process.platform, {
        triggerRefresh:
          normalizeNetworkProxyMode(settings?.networkProxyMode) === 'system' &&
          lsRuntimeEndpoint.addr !== 'test.invalid',
      }),
    }),
    cliStatusLine: getCliStatusLineRuntimeStatus(),
    cliUsageHook: getCliUsageHookRuntimeStatus(),
    ...(hasSafetyMonitorData
      ? {
          safetyMonitor: {
            scannedAtMs: safetyMonitorSnapshot.scannedAtMs,
            sourceCount: safetyMonitorSnapshot.sourceCount,
            retentionDays: Math.round(SM_RETENTION_MS / SM_DAY_MS),
            window5h: safetyMonitorSnapshot.window5h,
            window24h: safetyMonitorSnapshot.window24h,
            window7d: safetyMonitorSnapshot.window7d,
            lastHeavyEventAtMs: safetyMonitorSnapshot.lastHeavyEventAtMs,
            lastFallbackAtMs: safetyMonitorSnapshot.lastFallbackAtMs,
            last429AtMs: safetyMonitorSnapshot.last429AtMs,
            alerts: safetyMonitorSnapshot.alerts,
          },
        }
      : {}),
    settings,
    contextWindowModels: getContextWindowGroups(getContextWindowModels(clientConfigs, contextModelCatalog)).map((group) => {
      const latest = group.members.reduce((previous, id) => {
        const reported = reportedContextLimits.get(id);
        return reported && (!previous || reported.at > previous.at) ? reported : previous;
      }, null);
      return { ...group, reportedLimitTokens: latest?.tokens ?? null };
    }),
    cloudStatus: getCloudStatus(),
    fxStatus: getFxStatus(),
    account: {
      status: accountStatus,
      email: userStatus?.email || '',
      name: userStatus?.name || '',
      tierId: rawTierId,
      tierName: resolvedTierName,
      tierMultiplier: resolvedTierMultiplier,
      planName: resolvedPlanName,
      aiCredits: realAiCredits > 0 ? realAiCredits : null,
      totalConversations: conversations.length,
    },
    runningConversations,
    conversations: buildConversationListViews(conversations, activeCascadeId, cacheStore, getConversationQuickStats),
    activeConversation: activeConversationWithSafety,
    consumption: {
      revision: usageRevision,
      selectedRange: {
        key: selectedWindow.key,
        ...(selectedWindow.pool ? { pool: selectedWindow.pool } : {}),
        ...(selectedWindow.poolLabel ? { poolLabel: selectedWindow.poolLabel } : {}),
        ...(selectedWindow.isFallbackWeek ? { isFallbackWeek: true } : {}),
        label: selectedWindow.label,
        startMs: trendStartMs,
        endMs: trendEndMs,
      },
      session: finalizedSelectedSession,
      account: finalizedSelectedAccount,
      presets: finalizedPresets,
      trendSeries,
      sourcesBreakdown,
      topConversations: enrichTopConversationTitles(topConversations, conversations),
      topWorkspaces: enrichTopWorkspaces(topWorkspaces, conversations),
      modelCongestion,
      ...(consumptionFlags.safety && selectedSafetyRange ? { safetyRange: selectedSafetyRange } : {}),
      monthlyYear: currentYear,
      monthlySeries,
    },
    quotas: {
      meta: {
        fetchedAtMs: officialQuotaInfo?.fetchedAtMs || 0,
        hasOfficialData: Boolean(officialQuotaInfo?.data),
        isStale: Boolean(officialQuotaInfo?.isStale),
        refreshFailed: Boolean(officialQuotaInfo?.refreshFailed),
        error: officialQuotaInfo?.error || null,
        errorMessage: officialQuotaInfo?.error || null,
      },
      activePool: activePoolQuota,
      pools: sortedQuotaPools,
      weekly: weeklyQuota,
      weeklyCapacityEstimate,
      ...(externalChannels.length > 0 ? { externalChannels } : {}),
    },
    ...(!isTrueRemote ? { cacheRebuild: getLocalCacheRebuildStatus() } : {}),
    modelBreakdown: consumptionFlags.modelBreakdown
      ? appendSafetyModelsToBreakdown(modelBreakdown, selectedSafetyRange, selectedWindow.pool)
      : [],
  };

  const endpointSig = isRemote
    ? `${Number(endpoint?.instanceId || 0)}|${String(endpoint?.baseUrl || '')}|${String(endpoint?.csrfToken || '')}`
    : String(lsRuntimeEndpoint.addr || '');
  if (isTrueRemote || buildGeneration === getLocalRebuildGeneration()) {
    prepareCompletedTelemetrySnapshot(endpointId);
    rememberCompletedTelemetrySnapshot(endpointId, {
      quickCosts,
      endpointId,
      isRemote,
      endpointSig,
      weeklyLimitMode: settings.weeklyLimitMode,
      weeklyTokenBudget: settings.weeklyTokenBudget,
      weeklyCostBudget: settings.weeklyCostBudget,
      catalogRevision: modelInputs.catalogRevision,
      phaseEpoch: modelInputs.phaseEpoch,
      promptCacheTtlSig,
      consumptionFlagsSig: consumptionFlags.sig,
      basePayload: {
        endpoint: finalPayload.endpoint,
        uiBundleVersion: finalPayload.uiBundleVersion,
        account: finalPayload.account,
        quotas: {
          weeklyCapacityEstimate: finalPayload.quotas?.weeklyCapacityEstimate || null,
          externalChannels: finalPayload.quotas?.externalChannels || [],
        },
      },
      deferredCascadeIds: deferredCascadeIds instanceof Set ? deferredCascadeIds : null,
      sessions: {
        conversations,
      },
      knownUpstreamByModelKey,
      quotaContext: {
        quotaPoolsMap,
        isCustomWeeklyMode,
        weekBucket,
        quotaWeekBucket,
        poolsWeeklySummary,
      },
      safetyMonitorSnapshot: hasSafetyMonitorData ? safetyMonitorSnapshot : null,
      aggContext: {
        cycleAnchors,
        isCustomWeeklyMode,
        currentAccountName: accountScope,
        activeCascadeId,
        activeFamilyCascadeIds,
        resolveStepModel,
        quotaPoolsMap,
        modelInputs,
        endpoint,
      },
    });

    if (!isRemote && lsRuntimeEndpoint.addr !== 'test.invalid') {
      try {
        persistCliStatusSnapshot(finalPayload, Date.now(), {
          enableCliStatusLine:
            settings.enableCliStatusLine !== false && finalPayload?.cliStatusLine?.installed !== false,
        });
      } catch {
        // 快照落盘属于旁路辅助能力，任何异常绝不阻断主遥测响应
      }
    }
  }

  return finalPayload;
}

export function persistCliStatusSnapshot(finalPayload, updatedAtMs = Date.now(), options = {}) {
  const snapshot = buildCliStatusSnapshot(finalPayload, updatedAtMs);
  return saveCliStatusSnapshotWithPolicy(CLI_STATUS_SNAPSHOT_FILE, snapshot, updatedAtMs, {
    enableCliStatusLine: options?.enableCliStatusLine !== false,
    heartbeatMs: CLI_STATUS_SNAPSHOT_HEARTBEAT_MS,
    liveMinIntervalMs: CLI_STATUS_SNAPSHOT_LIVE_MIN_INTERVAL_MS,
    quotaOnlyHeartbeatMs: CLI_STATUS_SNAPSHOT_QUOTA_ONLY_HEARTBEAT_MS,
  });
}

export function buildCliStatusSnapshot(finalPayload, updatedAtMs = Date.now()) {
  const ac = finalPayload?.activeConversation || {};
  const capSource = ac.aggregated || ac;
  const ctx = ac.context || {};
  const limitTok = Number(ctx.compactionLimitTokens || ctx.limitTokens || 256000);
  const totalTok = Number(ctx.totalTokens || 0);
  const usedPctVal =
    limitTok > 0 ? Math.min(100, +((totalTok / limitTok) * 100).toFixed(1)) : 0;

  const runningList = Array.isArray(finalPayload?.runningConversations)
    ? finalPayload.runningConversations
    : [];
  const activeSteps = Array.isArray(ac.recentSteps) ? ac.recentSteps : [];
  let sessionAnomalyCount = 0;
  let latestAnomaly = null;
  for (let i = 0; i < activeSteps.length; i += 1) {
    const a = activeSteps[i]?.anomaly;
    if (a && Number(a.count) > 0) {
      sessionAnomalyCount += Number(a.count);
    }
  }
  // ac.recentSteps 按倒序排列（最新步在索引 0）
  const lastStepAnomaly = activeSteps.length > 0 ? activeSteps[0]?.anomaly : null;
  if (lastStepAnomaly && Number(lastStepAnomaly.count) > 0) {
    latestAnomaly = {
      primaryKind: String(lastStepAnomaly.primaryKind || 'error'),
      count: Number(lastStepAnomaly.count),
      severity: lastStepAnomaly.severity === 'danger' ? 'danger' : 'warn',
      totalDelaySec: Number(lastStepAnomaly.totalDelaySec || 0),
    };
  }

  const waitingCascadeIds = runningList
    .filter(
      (item) =>
        item?.mainActivity?.phase === 'waiting' ||
        (Array.isArray(item?.subagents) &&
          item.subagents.some((sub) => sub?.isRunning && sub?.liveActivity?.phase === 'waiting'))
    )
    .map((item) => String(item?.cascadeId || '').toLowerCase())
    .filter(Boolean);

  return {
    updatedAtMs,
    runningCount: runningList.length,
    runningSubCount: runningList.reduce(
      (acc, item) => acc + Number(item?.runningSubagentCount || 0),
      0
    ),
    hasWaiting: waitingCascadeIds.length > 0,
    waitingCascadeIds,
    quotas: finalPayload?.quotas || null,
    activeConversation: {
      cascadeId: ac.cascadeId || '',
      isRunning: Boolean(capSource.isRunning || ac.isRunning),
      stepCount: Number(capSource.stepCount ?? ac.stepCount ?? 0),
      usedPct: usedPctVal,
      latestTokPerSec: capSource.latestTokPerSec ?? ac.latestTokPerSec ?? null,
      lastKnownTokPerSec: capSource.lastKnownTokPerSec ?? ac.lastKnownTokPerSec ?? null,
      latestStreamTokPerSec: capSource.latestStreamTokPerSec ?? ac.latestStreamTokPerSec ?? null,
      avgTokPerSec: capSource.avgTokPerSec ?? ac.avgTokPerSec ?? null,
      latestTtftSec: capSource.latestTtftSec ?? ac.latestTtftSec ?? null,
      lastKnownTtftSec: capSource.lastKnownTtftSec ?? ac.lastKnownTtftSec ?? null,
      latestStepCostUsd: capSource.latestStepCostUsd ?? ac.latestStepCostUsd ?? null,
      sessionCostUsd: capSource.sessionCostUsd ?? ac.sessionCostUsd ?? null,
      latestCacheHitPct: capSource.latestCacheHitPct ?? ac.latestCacheHitPct ?? null,
      latestPromptTokens: Number(capSource.latestPromptTokens ?? ac.latestPromptTokens ?? 0),
      totalTokens: Number(capSource.totalTokens ?? ac.totalTokens ?? 0),
      ...(latestAnomaly ? { latestAnomaly } : {}),
      ...(sessionAnomalyCount > 0 ? { sessionAnomalyCount } : {}),
    },
  };
}

/**
 * 带并发请求合并（In-Flight Deduplication）的遥测载荷构建入口。
 *
 * @param {string} requestedConvId
 * @param {boolean} [forceQuotaRefresh=false]
 * @param {{ range?: string, startMs?: number, endMs?: number, scope?: string }} [filterOpts={}]
 * @returns {Promise<object>}
 */
export function buildTelemetryPayload(
  requestedConvId,
  forceQuotaRefresh = false,
  filterOpts = {}
) {
  const endpointKey = filterOpts?.endpoint?.isRemote
    ? String(filterOpts.endpoint.id || 'remote')
    : LOCAL_ENDPOINT_ID;
  if (!forceQuotaRefresh) {
    if (filterOpts?.scope === 'conversation') {
      const convPayload = tryBuildFastConversationPayload(requestedConvId, filterOpts);
      if (convPayload) {
        return Promise.resolve(convPayload);
      }
    }
    if (filterOpts?.scope === 'consumption-presets') {
      const presetsPayload = tryBuildConsumptionPresetsPayload(filterOpts);
      if (presetsPayload) {
        return Promise.resolve(presetsPayload);
      }
      const key = `${endpointKey}::${requestedConvId || '__auto__'}::presets-cold`;
      if (inFlightRequests.has(key)) {
        return inFlightRequests.get(key);
      }
      const coldFilterOpts = filterOpts?.endpoint
        ? { range: 'today', endpoint: filterOpts.endpoint }
        : { range: 'today' };
      const p = buildTelemetryPayloadInternal(requestedConvId, false, coldFilterOpts)
        .then(() => tryBuildConsumptionPresetsPayload(filterOpts))
        .finally(() => {
          if (inFlightRequests.get(key) === p) inFlightRequests.delete(key);
        });
      inFlightRequests.set(key, p);
      return p;
    }
    if (filterOpts?.scope === 'consumption') {
      const litePayload = tryBuildFastConsumptionPayload(filterOpts);
      if (litePayload) {
        return Promise.resolve(litePayload);
      }
    }
  }
  const rangeSig = `${filterOpts.range || 'all'}:${filterOpts.pool || 'all'}:${filterOpts.startMs || 0}:${filterOpts.endMs || 0}`;
  const key = `${endpointKey}::${requestedConvId || '__auto__'}::${forceQuotaRefresh ? 'force' : 'normal'}::${rangeSig}`;
  if (inFlightRequests.has(key)) {
    return inFlightRequests.get(key);
  }
  const p = buildTelemetryPayloadInternal(requestedConvId, forceQuotaRefresh, filterOpts).finally(
    () => {
      if (inFlightRequests.get(key) === p) inFlightRequests.delete(key);
    }
  );
  inFlightRequests.set(key, p);
  return p;
}
