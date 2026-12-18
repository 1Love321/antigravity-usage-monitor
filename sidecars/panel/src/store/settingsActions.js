/**
 * @fileoverview Settings normalization, queued writes and transaction application.
 */

import { normalizeI18nLanguage } from '../i18n/index.js';
import {
  normalizeClientFontScale,
  normalizeClientThemeAccent,
} from '../core/appearance.js';
import {
  deriveMetricCardStyleFromLayout,
  normalizeAccountAutoSwitchThreshold,
  normalizeAccountQuotaRefreshMinutes,
  normalizeAutoConfigureLaunch,
  normalizeCapsuleItemZones,
  normalizeCliStatusLineSlots,
  normalizeConsumptionDefaultRange,
  normalizeConsumptionModuleConfigs,
  normalizeConsumptionModules,
  normalizeConsumptionOverviewMetrics,
  normalizeConsumptionTimeRanges,
  normalizeContextAgentMode,
  normalizeDeveloperExperimentOverrides,
  normalizeDeveloperModeEnabled,
  normalizeEnableRemoteSshTelemetry,
  normalizeExperimentalQuotaReservation,
  normalizeHoverMetricRows,
  normalizeHoverMetricSizes,
  normalizeHoverMetricStyle,
  normalizeHoverMetricTextMode,
  normalizeHoverMetrics,
  normalizeHoverModules,
  normalizeHoverSyncOverviewMetrics,
  normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix,
  normalizeModelHideVendorPrefix,
  normalizeModelPlaceholderCodeMode,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
  normalizeOverviewMetricRows,
  normalizeOverviewMetricSizes,
  normalizeOverviewMetricStyle,
  normalizeOverviewMetricTextMode,
  normalizeOverviewMetrics,
  normalizeOverviewModules,
  normalizePopoverWidth,
  normalizePopoverWidthMode,
  normalizePromptCacheAutoCompactBeforeSec,
  normalizePromptCacheAutoCompactEnabled,
  normalizePromptCacheAutoCompactMinContextPct,
  normalizePromptCacheOverlayAlert,
  normalizePromptCacheOverlayGlow,
  normalizeQuotaDisplayMode,
  normalizeQuotaPaceMarker,
  normalizeQuotaResetTimeFormat,
  normalizeRiskyFeaturesEnabled,
  normalizeRiskySubFeatureEnabled,
  normalizeStepTableColumns,
  normalizeStepTokenComboFormat,
  normalizeTopbarCapsuleSlots,
  normalizeTopbarMultiSessionMode,
  normalizeVsCodeMountMode,
  normalizeWeeklyLimitMode,
  normalizeWindowMountMode,
  resolveConsumptionComputeFlags,
} from '../../shared/settings-normalization.mjs';
import { assertRequestContext } from '../core/httpClient.js';
import {
  postModelContextWindow,
  postPromptCacheAutoCompactAction,
  postSettingsPatch,
  postSettingsReset,
} from '../api/settingsApi.js';
import { telemetryStore } from './telemetryState.js';
import {
  captureEndpointContext,
  clearConsumptionRangeCache,
  clearConversationViewCache,
  fetchTelemetry,
  invalidateTelemetryPoll,
} from './telemetryActions.js';
import {
  areSettingValuesEqual,
  beginSettingsMutation,
  rollbackSettingsMutation,
  commitSettingsMutation,
  mergeSettingsTransactionResult,
  advanceSettingsRevision,
  commitContextWindow,
  commitSettingsReset,
} from './settingsTransactions.js';
let activeSettingsWrite = null;
let pendingSettingsBatch = null;
let pendingBatchTimer = null;
let settingsBarrierChain = Promise.resolve();
let unloadFlushBound = false;

const TELEMETRY_RECOMPUTE_SETTING_KEYS = new Set([
  'weeklyLimitMode',
  'weeklyTokenBudget',
  'weeklyCostBudget',
  'windowMountMode',
  'vsCodeMountMode',
  'enableWindowOverlay',
  'autoConfigureLaunch',
  'enableRemoteSshTelemetry',
  'detectExternalQuotaUsage',
  'showStepSafetyReview',
  'networkProxyMode',
  'networkProxyUrl',
  'networkProxyBypass',
  'contextWindowRiskAccepted',
  'developerExperimentRiskAccepted',
  'developerProxyObserveEnabled',
  'developerProxyBlockTelemetry',
  'contextWindowMainEnabled',
  'contextWindowSwarmEnabled',
  'developerExperimentOverrides',
]);

// 仅在关闭这些上级高风险入口时（可能级联停用已激活账号/上下文/实验能力）才需要重算遥测；开启纯 UI 入口无需重拉
const TELEMETRY_RECOMPUTE_ON_DISABLE_KEYS = new Set([
  'developerModeEnabled',
  'riskyFeaturesEnabled',
  'riskyAccountEnabled',
  'riskyContextWindowEnabled',
]);

const IMMEDIATE_BARRIER_SETTING_KEYS = new Set([
  'developerModeEnabled',
  'riskyFeaturesEnabled',
  'riskyAccountEnabled',
  'riskyContextWindowEnabled',
  'riskyAutoCompactEnabled',
  'accountSwitchRiskAccepted',
  'contextWindowRiskAccepted',
  'developerExperimentRiskAccepted',
  'promptCacheAutoCompactRiskAccepted',
  'promptCacheAutoCompactEnabled',
]);

function clearPendingBatchTimer() {
  if (pendingBatchTimer !== null) {
    clearTimeout(pendingBatchTimer);
    pendingBatchTimer = null;
  }
}

function flushSoonOnUnload() {
  void flushPendingSettingsWrites();
}

function ensureUnloadFlushHook() {
  if (unloadFlushBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return;
  }
  unloadFlushBound = true;
  window.addEventListener('pagehide', flushSoonOnUnload);
  window.addEventListener('beforeunload', flushSoonOnUnload);
}

function releaseUnloadFlushHookIfIdle() {
  if (!unloadFlushBound || activeSettingsWrite || pendingSettingsBatch) return;
  unloadFlushBound = false;
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('pagehide', flushSoonOnUnload);
    window.removeEventListener('beforeunload', flushSoonOnUnload);
  }
}

function rollbackBatchTransactions(batch) {
  const rollbackTargets = new Map();
  for (let i = batch.transactions.length - 1; i >= 0; i -= 1) {
    const tx = batch.transactions[i];
    const rolledKeys = rollbackSettingsMutation(tx);
    for (const key of rolledKeys) {
      if (!rollbackTargets.has(key)) {
        rollbackTargets.set(key, tx.previousValues.get(key));
      }
    }
  }
  if (rollbackTargets.size > 0) {
    const curTelemetry = telemetryStore.getState().telemetry;
    if (
      batch.baseTelemetry?.settings &&
      curTelemetry === batch.optimisticTelemetry &&
      rollbackTargets.size === Object.keys(batch.patch).length
    ) {
      let baseMatchesRollback = true;
      for (const [key, prevVal] of rollbackTargets.entries()) {
        if (!Object.is(batch.baseTelemetry.settings[key], prevVal)) {
          baseMatchesRollback = false;
          break;
        }
      }
      if (baseMatchesRollback) {
        telemetryStore.setState({ telemetry: batch.baseTelemetry });
        return;
      }
    }
    if (curTelemetry?.settings) {
      const rolledBackSettings = { ...curTelemetry.settings };
      for (const [key, prevVal] of rollbackTargets.entries()) {
        rolledBackSettings[key] = prevVal;
      }
      telemetryStore.setState({
        telemetry: { ...curTelemetry, settings: rolledBackSettings },
      });
    }
  }
}

function finalizeCommittedBatch(batch, res) {
  const serverSettings = extractReturnedSettings(res);
  let committedRev = 0;
  for (let i = 0; i < batch.transactions.length; i += 1) {
    committedRev = commitSettingsMutation(batch.transactions[i], serverSettings);
  }

  const curTelemetry = telemetryStore.getState().telemetry;
  const prevConsumptionComputeSig = curTelemetry?.settings
    ? resolveConsumptionComputeFlags(curTelemetry.settings).sig
    : '';
  let nextConsumptionComputeSig = prevConsumptionComputeSig;
  if (curTelemetry?.settings) {
    const nextSettings = mergeSettingsTransactionResult(
      curTelemetry.settings,
      { ...batch.patch, ...serverSettings },
      committedRev
    );
    nextConsumptionComputeSig = resolveConsumptionComputeFlags(nextSettings).sig;
    if (!areSettingValuesEqual(curTelemetry.settings, nextSettings)) {
      telemetryStore.setState({
        telemetry: { ...curTelemetry, settings: nextSettings },
      });
    }
  }

  const patchKeys = Object.keys(batch.patch);
  const consumptionComputeChanged = nextConsumptionComputeSig !== prevConsumptionComputeSig;
  const needsTelemetryRecompute =
    consumptionComputeChanged ||
    patchKeys.some(
      (k) =>
        TELEMETRY_RECOMPUTE_SETTING_KEYS.has(k) ||
        (TELEMETRY_RECOMPUTE_ON_DISABLE_KEYS.has(k) && batch.patch[k] === false)
    );
  if (
    Object.prototype.hasOwnProperty.call(batch.patch, 'weeklyLimitMode') ||
    Object.prototype.hasOwnProperty.call(batch.patch, 'weeklyTokenBudget') ||
    Object.prototype.hasOwnProperty.call(batch.patch, 'weeklyCostBudget')
  ) {
    clearConsumptionRangeCache();
    clearConversationViewCache();
  } else if (consumptionComputeChanged) {
    clearConsumptionRangeCache();
  } else if (Object.prototype.hasOwnProperty.call(batch.patch, 'showStepSafetyReview')) {
    clearConversationViewCache();
  }
  if (needsTelemetryRecompute) {
    invalidateTelemetryPoll();
    void fetchTelemetry({ force: false });
  }
  return serverSettings || batch.patch;
}

function pumpSettingsWriteQueue({ forceFlushTimer = false } = {}) {
  if (activeSettingsWrite || !pendingSettingsBatch) return;
  if (pendingBatchTimer !== null) {
    if (!forceFlushTimer) return;
    clearPendingBatchTimer();
  }
  const batch = pendingSettingsBatch;
  pendingSettingsBatch = null;

  const run = (async () => {
    let res = null;
    try {
      res = await postSettingsPatch(batch.patch);
    } catch (err) {
      rollbackBatchTransactions(batch);
      batch.reject(err);
      return;
    }
    const result = finalizeCommittedBatch(batch, res);
    batch.resolve(result);
  })();

  const tracked = run.finally(() => {
    if (activeSettingsWrite === tracked) {
      activeSettingsWrite = null;
    }
    if (pendingSettingsBatch && pendingBatchTimer === null) {
      pumpSettingsWriteQueue();
    } else {
      releaseUnloadFlushHookIfIdle();
    }
  });
  activeSettingsWrite = tracked;
}

export async function flushPendingSettingsWrites() {
  clearPendingBatchTimer();
  if (!activeSettingsWrite && pendingSettingsBatch) {
    pumpSettingsWriteQueue({ forceFlushTimer: true });
  }
  while (activeSettingsWrite || pendingSettingsBatch) {
    if (activeSettingsWrite) {
      await activeSettingsWrite.catch(() => {});
    }
    if (!activeSettingsWrite && pendingSettingsBatch) {
      pumpSettingsWriteQueue({ forceFlushTimer: true });
    }
  }
}

function enqueueSettingsBarrier(task) {
  const run = settingsBarrierChain.then(
    async () => {
      await flushPendingSettingsWrites();
      return task();
    },
    async () => {
      await flushPendingSettingsWrites();
      return task();
    }
  );
  settingsBarrierChain = run.catch(() => {});
  return run;
}

function extractReturnedSettings(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.settings && typeof res.settings === 'object' && !Array.isArray(res.settings)) {
    return res.settings;
  }
  if (
    typeof res.language === 'string' ||
    typeof res.themeAccent === 'string' ||
    typeof res.windowMountMode === 'string'
  ) {
    return res;
  }
  return null;
}
export async function saveSettingsPatch(patch, { debounceMs = 0, immediate = false } = {}) {
  const safePatch = patch && typeof patch === 'object' ? { ...patch } : {};
  if (Object.prototype.hasOwnProperty.call(safePatch, 'language')) {
    safePatch.language = normalizeI18nLanguage(safePatch.language);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'themeAccent')) {
    safePatch.themeAccent = normalizeClientThemeAccent(safePatch.themeAccent);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'fontScale')) {
    safePatch.fontScale = normalizeClientFontScale(safePatch.fontScale);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'weeklyLimitMode')) {
    safePatch.weeklyLimitMode = normalizeWeeklyLimitMode(safePatch.weeklyLimitMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'enableCliStatusLine')) {
    safePatch.enableCliStatusLine = Boolean(safePatch.enableCliStatusLine);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'enableCliUsageHook')) {
    safePatch.enableCliUsageHook = Boolean(safePatch.enableCliUsageHook);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'topbarMultiSessionMode')) {
    const normMultiMode = normalizeTopbarMultiSessionMode(
      safePatch.topbarMultiSessionMode,
      safePatch.showTopbarMultiSession
    );
    safePatch.topbarMultiSessionMode = normMultiMode;
    safePatch.showTopbarMultiSession = normMultiMode !== 'hide';
  } else if (Object.prototype.hasOwnProperty.call(safePatch, 'showTopbarMultiSession')) {
    const nextShowMulti = Boolean(safePatch.showTopbarMultiSession);
    safePatch.showTopbarMultiSession = nextShowMulti;
    safePatch.topbarMultiSessionMode = nextShowMulti ? 'show' : 'hide';
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextAgentMode')) {
    safePatch.contextAgentMode = normalizeContextAgentMode(safePatch.contextAgentMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepTurnRail')) {
    safePatch.showStepTurnRail = Boolean(safePatch.showStepTurnRail);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepAgentBadge')) {
    safePatch.showStepAgentBadge = Boolean(safePatch.showStepAgentBadge);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepSpeedColor')) {
    safePatch.showStepSpeedColor = Boolean(safePatch.showStepSpeedColor);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepFilterToolbar')) {
    safePatch.showStepFilterToolbar = Boolean(safePatch.showStepFilterToolbar);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepSafetyReview')) {
    safePatch.showStepSafetyReview = Boolean(safePatch.showStepSafetyReview);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'quotaDisplayMode')) {
    safePatch.quotaDisplayMode = normalizeQuotaDisplayMode(safePatch.quotaDisplayMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'quotaResetTimeFormat')) {
    safePatch.quotaResetTimeFormat = normalizeQuotaResetTimeFormat(safePatch.quotaResetTimeFormat);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'quotaPaceMarker')) {
    safePatch.quotaPaceMarker = normalizeQuotaPaceMarker(safePatch.quotaPaceMarker);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'experimentalQuotaReservation')) {
    safePatch.experimentalQuotaReservation = normalizeExperimentalQuotaReservation(
      safePatch.experimentalQuotaReservation
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'accountQuotaRefreshMinutes')) {
    safePatch.accountQuotaRefreshMinutes = normalizeAccountQuotaRefreshMinutes(
      safePatch.accountQuotaRefreshMinutes
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'accountAutoSwitchThreshold')) {
    safePatch.accountAutoSwitchThreshold = normalizeAccountAutoSwitchThreshold(
      safePatch.accountAutoSwitchThreshold
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'developerModeEnabled')) {
    safePatch.developerModeEnabled = normalizeDeveloperModeEnabled(safePatch.developerModeEnabled);
    if (!safePatch.developerModeEnabled) {
      safePatch.riskyFeaturesEnabled = false;
      safePatch.riskyAccountEnabled = false;
      safePatch.riskyContextWindowEnabled = false;
      safePatch.riskyAutoCompactEnabled = false;
      safePatch.accountSwitchRiskAccepted = false;
      safePatch.accountAutoSwitchThreshold = 0;
      safePatch.contextWindowRiskAccepted = false;
      safePatch.contextWindowSwarmEnabled = false;
      safePatch.developerExperimentRiskAccepted = false;
      safePatch.promptCacheAutoCompactRiskAccepted = false;
      safePatch.promptCacheAutoCompactEnabled = false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'networkProxyMode')) {
    safePatch.networkProxyMode = normalizeNetworkProxyMode(safePatch.networkProxyMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'networkProxyUrl')) {
    safePatch.networkProxyUrl = normalizeNetworkProxyUrl(safePatch.networkProxyUrl);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'networkProxyBypass')) {
    safePatch.networkProxyBypass = normalizeNetworkProxyBypass(safePatch.networkProxyBypass);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'riskyFeaturesEnabled')) {
    const effectiveDevMode = Object.prototype.hasOwnProperty.call(safePatch, 'developerModeEnabled')
      ? safePatch.developerModeEnabled
      : telemetryStore.getState().telemetry?.settings?.developerModeEnabled === true;
    safePatch.riskyFeaturesEnabled = normalizeRiskyFeaturesEnabled(
      safePatch.riskyFeaturesEnabled,
      effectiveDevMode
    );
    if (!safePatch.riskyFeaturesEnabled) {
      safePatch.riskyAccountEnabled = false;
      safePatch.riskyContextWindowEnabled = false;
      safePatch.riskyAutoCompactEnabled = false;
      safePatch.accountSwitchRiskAccepted = false;
      safePatch.accountAutoSwitchThreshold = 0;
      safePatch.contextWindowRiskAccepted = false;
      safePatch.contextWindowSwarmEnabled = false;
      safePatch.developerExperimentRiskAccepted = false;
      safePatch.promptCacheAutoCompactRiskAccepted = false;
      safePatch.promptCacheAutoCompactEnabled = false;
    }
  }
  const effectiveRiskyGate = Object.prototype.hasOwnProperty.call(safePatch, 'riskyFeaturesEnabled')
    ? safePatch.riskyFeaturesEnabled
    : telemetryStore.getState().telemetry?.settings?.developerModeEnabled === true &&
      telemetryStore.getState().telemetry?.settings?.riskyFeaturesEnabled === true;
  if (Object.prototype.hasOwnProperty.call(safePatch, 'riskyAccountEnabled')) {
    safePatch.riskyAccountEnabled = normalizeRiskySubFeatureEnabled(
      safePatch.riskyAccountEnabled,
      effectiveRiskyGate
    );
    if (!safePatch.riskyAccountEnabled) {
      safePatch.accountSwitchRiskAccepted = false;
      safePatch.accountAutoSwitchThreshold = 0;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'riskyContextWindowEnabled')) {
    safePatch.riskyContextWindowEnabled = normalizeRiskySubFeatureEnabled(
      safePatch.riskyContextWindowEnabled,
      effectiveRiskyGate
    );
    if (!safePatch.riskyContextWindowEnabled) {
      safePatch.contextWindowRiskAccepted = false;
      safePatch.contextWindowSwarmEnabled = false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'riskyAutoCompactEnabled')) {
    safePatch.riskyAutoCompactEnabled = normalizeRiskySubFeatureEnabled(
      safePatch.riskyAutoCompactEnabled,
      effectiveRiskyGate
    );
    if (!safePatch.riskyAutoCompactEnabled) {
      safePatch.promptCacheAutoCompactRiskAccepted = false;
      safePatch.promptCacheAutoCompactEnabled = false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'accountSwitchRiskAccepted')) {
    safePatch.accountSwitchRiskAccepted = Boolean(safePatch.accountSwitchRiskAccepted);
    if (!safePatch.accountSwitchRiskAccepted) {
      safePatch.accountAutoSwitchThreshold = 0;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'topbarCapsuleSlots')) {
    safePatch.topbarCapsuleSlots = normalizeTopbarCapsuleSlots(safePatch.topbarCapsuleSlots);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'capsuleItemZones')) {
    safePatch.capsuleItemZones = normalizeCapsuleItemZones(safePatch.capsuleItemZones);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'cliStatusLineSlots')) {
    safePatch.cliStatusLineSlots = normalizeCliStatusLineSlots(safePatch.cliStatusLineSlots);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'hoverModules')) {
    safePatch.hoverModules = normalizeHoverModules(safePatch.hoverModules);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'hoverSyncOverviewMetrics')) {
    safePatch.hoverSyncOverviewMetrics = normalizeHoverSyncOverviewMetrics(
      safePatch.hoverSyncOverviewMetrics
    );
  }
  const curSettings = telemetryStore.getState().telemetry?.settings || {};
  const hasHoverMetrics = Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetrics');
  const hasHoverRows = Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetricRows');
  const hasHoverSizes = Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetricSizes');
  const hasHoverStyle = Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetricStyle');
  if (hasHoverMetrics) {
    safePatch.hoverMetrics = normalizeHoverMetrics(safePatch.hoverMetrics);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetricTextMode')) {
    safePatch.hoverMetricTextMode = normalizeHoverMetricTextMode(
      safePatch.hoverMetricTextMode
    );
  }
  if (hasHoverRows || hasHoverSizes) {
    if (hasHoverRows) {
      safePatch.hoverMetricRows = normalizeHoverMetricRows(safePatch.hoverMetricRows);
    }
    if (hasHoverSizes) {
      safePatch.hoverMetricSizes = normalizeHoverMetricSizes(safePatch.hoverMetricSizes);
    }
    const nextHoverRows = hasHoverRows
      ? safePatch.hoverMetricRows
      : normalizeHoverMetricRows(curSettings.hoverMetricRows, curSettings.hoverMetricStyle);
    const nextHoverMetrics = hasHoverMetrics
      ? safePatch.hoverMetrics
      : normalizeHoverMetrics(curSettings.hoverMetrics);
    const nextHoverSizes = hasHoverSizes
      ? safePatch.hoverMetricSizes
      : normalizeHoverMetricSizes(
          curSettings.hoverMetricSizes,
          nextHoverMetrics,
          curSettings.hoverMetricRows === undefined ? curSettings.hoverMetricStyle : undefined
        );
    safePatch.hoverMetricStyle = deriveMetricCardStyleFromLayout(
      nextHoverRows,
      nextHoverMetrics,
      nextHoverSizes
    );
  } else if (hasHoverStyle) {
    const nextStyle = normalizeHoverMetricStyle(safePatch.hoverMetricStyle);
    const nextHoverMetrics = hasHoverMetrics
      ? safePatch.hoverMetrics
      : normalizeHoverMetrics(curSettings.hoverMetrics);
    safePatch.hoverMetricStyle = nextStyle;
    safePatch.hoverMetricRows = normalizeHoverMetricRows(undefined, nextStyle);
    safePatch.hoverMetricSizes = normalizeHoverMetricSizes(undefined, nextHoverMetrics, nextStyle);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'overviewModules')) {
    safePatch.overviewModules = normalizeOverviewModules(safePatch.overviewModules);
  }
  const hasOverviewMetrics = Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetrics');
  const hasOverviewRows = Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetricRows');
  const hasOverviewSizes = Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetricSizes');
  const hasOverviewStyle = Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetricStyle');
  if (hasOverviewMetrics) {
    safePatch.overviewMetrics = normalizeOverviewMetrics(safePatch.overviewMetrics);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetricTextMode')) {
    safePatch.overviewMetricTextMode = normalizeOverviewMetricTextMode(
      safePatch.overviewMetricTextMode
    );
  }
  if (hasOverviewRows || hasOverviewSizes) {
    if (hasOverviewRows) {
      safePatch.overviewMetricRows = normalizeOverviewMetricRows(safePatch.overviewMetricRows);
    }
    if (hasOverviewSizes) {
      safePatch.overviewMetricSizes = normalizeOverviewMetricSizes(
        safePatch.overviewMetricSizes
      );
    }
    const nextOverviewRows = hasOverviewRows
      ? safePatch.overviewMetricRows
      : normalizeOverviewMetricRows(
          curSettings.overviewMetricRows,
          curSettings.overviewMetricStyle
        );
    const nextOverviewMetrics = hasOverviewMetrics
      ? safePatch.overviewMetrics
      : normalizeOverviewMetrics(curSettings.overviewMetrics);
    const nextOverviewSizes = hasOverviewSizes
      ? safePatch.overviewMetricSizes
      : normalizeOverviewMetricSizes(
          curSettings.overviewMetricSizes,
          nextOverviewMetrics,
          curSettings.overviewMetricRows === undefined ? curSettings.overviewMetricStyle : undefined
        );
    safePatch.overviewMetricStyle = deriveMetricCardStyleFromLayout(
      nextOverviewRows,
      nextOverviewMetrics,
      nextOverviewSizes
    );
  } else if (hasOverviewStyle) {
    const nextStyle = normalizeOverviewMetricStyle(safePatch.overviewMetricStyle);
    const nextOverviewMetrics = hasOverviewMetrics
      ? safePatch.overviewMetrics
      : normalizeOverviewMetrics(curSettings.overviewMetrics);
    safePatch.overviewMetricStyle = nextStyle;
    safePatch.overviewMetricRows = normalizeOverviewMetricRows(undefined, nextStyle);
    safePatch.overviewMetricSizes = normalizeOverviewMetricSizes(
      undefined,
      nextOverviewMetrics,
      nextStyle
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'consumptionModules')) {
    safePatch.consumptionModules = normalizeConsumptionModules(safePatch.consumptionModules);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'consumptionOverviewMetrics')) {
    safePatch.consumptionOverviewMetrics = normalizeConsumptionOverviewMetrics(
      safePatch.consumptionOverviewMetrics
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'consumptionTimeRanges')) {
    safePatch.consumptionTimeRanges = normalizeConsumptionTimeRanges(
      safePatch.consumptionTimeRanges
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'consumptionDefaultRange')) {
    safePatch.consumptionDefaultRange = normalizeConsumptionDefaultRange(
      safePatch.consumptionDefaultRange
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'consumptionModuleConfigs')) {
    safePatch.consumptionModuleConfigs = normalizeConsumptionModuleConfigs(
      safePatch.consumptionModuleConfigs
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'stepTableColumns')) {
    safePatch.stepTableColumns = normalizeStepTableColumns(safePatch.stepTableColumns);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'stepTokenComboFormat')) {
    safePatch.stepTokenComboFormat = normalizeStepTokenComboFormat(
      safePatch.stepTokenComboFormat
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'modelDisplayMode')) {
    const normDisp = normalizeModelDisplayMode(
      safePatch.modelDisplayMode,
      safePatch.showUpstreamModel
    );
    safePatch.modelDisplayMode = normDisp;
    safePatch.showUpstreamModel = normDisp === 'upstream' || normDisp === 'upstream_compact';
  } else if (Object.prototype.hasOwnProperty.call(safePatch, 'showUpstreamModel')) {
    safePatch.showUpstreamModel = Boolean(safePatch.showUpstreamModel);
    safePatch.modelDisplayMode = safePatch.showUpstreamModel ? 'upstream' : 'label';
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'modelHideVendorPrefix')) {
    safePatch.modelHideVendorPrefix = normalizeModelHideVendorPrefix(
      safePatch.modelHideVendorPrefix,
      safePatch.modelDisplayMode
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'modelPlaceholderCodeMode')) {
    safePatch.modelPlaceholderCodeMode = normalizeModelPlaceholderCodeMode(
      safePatch.modelPlaceholderCodeMode
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'modelHideEffortSuffix')) {
    safePatch.modelHideEffortSuffix = normalizeModelHideEffortSuffix(
      safePatch.modelHideEffortSuffix
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'popoverWidthMode')) {
    safePatch.popoverWidthMode = normalizePopoverWidthMode(safePatch.popoverWidthMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'popoverWidth')) {
    safePatch.popoverWidth = normalizePopoverWidth(safePatch.popoverWidth);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowRiskAccepted')) {
    safePatch.contextWindowRiskAccepted = Boolean(safePatch.contextWindowRiskAccepted);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'developerExperimentRiskAccepted')) {
    safePatch.developerExperimentRiskAccepted = Boolean(safePatch.developerExperimentRiskAccepted);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'promptCacheOverlayAlert')) {
    safePatch.promptCacheOverlayAlert = normalizePromptCacheOverlayAlert(
      safePatch.promptCacheOverlayAlert
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'promptCacheOverlayGlow')) {
    safePatch.promptCacheOverlayGlow = normalizePromptCacheOverlayGlow(
      safePatch.promptCacheOverlayGlow
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'promptCacheAutoCompactRiskAccepted')) {
    safePatch.promptCacheAutoCompactRiskAccepted = Boolean(
      safePatch.promptCacheAutoCompactRiskAccepted
    );
    if (!safePatch.promptCacheAutoCompactRiskAccepted) {
      safePatch.promptCacheAutoCompactEnabled = false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'promptCacheAutoCompactEnabled')) {
    safePatch.promptCacheAutoCompactEnabled = normalizePromptCacheAutoCompactEnabled(
      safePatch.promptCacheAutoCompactEnabled
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'promptCacheAutoCompactMinContextPct')) {
    safePatch.promptCacheAutoCompactMinContextPct = normalizePromptCacheAutoCompactMinContextPct(
      safePatch.promptCacheAutoCompactMinContextPct
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'promptCacheAutoCompactBeforeSec')) {
    safePatch.promptCacheAutoCompactBeforeSec = normalizePromptCacheAutoCompactBeforeSec(
      safePatch.promptCacheAutoCompactBeforeSec
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'developerProxyObserveEnabled')) {
    safePatch.developerProxyObserveEnabled = Boolean(safePatch.developerProxyObserveEnabled);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'developerProxyBlockTelemetry')) {
    safePatch.developerProxyBlockTelemetry = Boolean(safePatch.developerProxyBlockTelemetry);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowMainEnabled')) {
    safePatch.contextWindowMainEnabled = Boolean(safePatch.contextWindowMainEnabled);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowSwarmEnabled')) {
    safePatch.contextWindowSwarmEnabled = Boolean(safePatch.contextWindowSwarmEnabled);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'standalonePort')) {
    const numPort = Number(safePatch.standalonePort);
    safePatch.standalonePort =
      Number.isInteger(numPort) && numPort >= 1024 && numPort <= 65535 ? numPort : 0;
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'autoConfigureLaunch')) {
    safePatch.autoConfigureLaunch = normalizeAutoConfigureLaunch(safePatch.autoConfigureLaunch);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'enableRemoteSshTelemetry')) {
    safePatch.enableRemoteSshTelemetry = normalizeEnableRemoteSshTelemetry(
      safePatch.enableRemoteSshTelemetry
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'detectExternalQuotaUsage')) {
    safePatch.detectExternalQuotaUsage = Boolean(safePatch.detectExternalQuotaUsage);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'windowMountMode')) {
    const normMount = normalizeWindowMountMode(
      safePatch.windowMountMode,
      safePatch.enableWindowOverlay
    );
    safePatch.windowMountMode = normMount;
    safePatch.enableWindowOverlay = normMount !== 'sidebar';
  } else if (Object.prototype.hasOwnProperty.call(safePatch, 'enableWindowOverlay')) {
    safePatch.enableWindowOverlay = Boolean(safePatch.enableWindowOverlay);
    safePatch.windowMountMode = safePatch.enableWindowOverlay ? 'dual' : 'sidebar';
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'vsCodeMountMode')) {
    safePatch.vsCodeMountMode = normalizeVsCodeMountMode(safePatch.vsCodeMountMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'developerExperimentOverrides')) {
    safePatch.developerExperimentOverrides = normalizeDeveloperExperimentOverrides(
      safePatch.developerExperimentOverrides
    );
  }
  const patchKeys = Object.keys(safePatch);
  if (patchKeys.length === 0) {
    return telemetryStore.getState().telemetry?.settings || {};
  }
  const prevTelemetry = telemetryStore.getState().telemetry;
  const currentSettingsObj = prevTelemetry?.settings || null;
  if (currentSettingsObj && !immediate) {
    const isNoop = patchKeys.every((key) => {
      const baselineVal =
        pendingSettingsBatch && Object.prototype.hasOwnProperty.call(pendingSettingsBatch.patch, key)
          ? pendingSettingsBatch.patch[key]
          : currentSettingsObj[key];
      return areSettingValuesEqual(baselineVal, safePatch[key]);
    });
    if (isNoop) {
      if (pendingSettingsBatch) return pendingSettingsBatch.promise;
      if (activeSettingsWrite) {
        await activeSettingsWrite.catch(() => {});
      }
      return telemetryStore.getState().telemetry?.settings || safePatch;
    }
  }

  ensureUnloadFlushHook();
  const transaction = beginSettingsMutation(safePatch, currentSettingsObj);
  let optimisticTelemetry = null;
  if (prevTelemetry?.settings) {
    optimisticTelemetry = {
      ...prevTelemetry,
      settings: { ...prevTelemetry.settings, ...safePatch },
    };
    telemetryStore.setState({
      telemetry: optimisticTelemetry,
    });
  }

  if (!pendingSettingsBatch) {
    let resolveBatch;
    let rejectBatch;
    const promise = new Promise((resolve, reject) => {
      resolveBatch = resolve;
      rejectBatch = reject;
    });
    pendingSettingsBatch = {
      patch: {},
      transactions: [],
      baseTelemetry: prevTelemetry,
      optimisticTelemetry,
      promise,
      resolve: resolveBatch,
      reject: rejectBatch,
    };
  } else {
    pendingSettingsBatch.optimisticTelemetry = optimisticTelemetry;
  }
  Object.assign(pendingSettingsBatch.patch, safePatch);
  pendingSettingsBatch.transactions.push(transaction);
  const batchPromise = pendingSettingsBatch.promise;

  const hasBarrierKey = patchKeys.some((k) => IMMEDIATE_BARRIER_SETTING_KEYS.has(k));
  const effectiveDebounceMs =
    immediate || hasBarrierKey ? 0 : Math.max(0, Number(debounceMs) || 0);

  if (effectiveDebounceMs > 0) {
    clearPendingBatchTimer();
    pendingBatchTimer = setTimeout(() => {
      pendingBatchTimer = null;
      pumpSettingsWriteQueue();
    }, effectiveDebounceMs);
  } else {
    clearPendingBatchTimer();
    pumpSettingsWriteQueue({ forceFlushTimer: true });
  }

  return batchPromise;
}

export async function saveModelContextWindow(modelId, option) {
  const myRev = advanceSettingsRevision();
  const context = captureEndpointContext();
  const result = await enqueueSettingsBarrier(() => postModelContextWindow(modelId, option, context));
  assertRequestContext(context);
  if (Object.prototype.hasOwnProperty.call(result || {}, 'modelContextWindows')) {
    commitContextWindow(myRev, result.modelContextWindows);
    const telemetry = telemetryStore.getState().telemetry;
    if (telemetry?.settings) {
      telemetryStore.setState({
        telemetry: {
          ...telemetry,
          settings: { ...telemetry.settings, modelContextWindows: result.modelContextWindows },
        },
      });
    }
    invalidateTelemetryPoll();
    void fetchTelemetry({ force: false });
    return result.modelContextWindows;
  }
  return telemetryStore.getState().telemetry?.settings?.modelContextWindows;
}

export async function resetAllSettings() {
  const myRev = advanceSettingsRevision();
  const res = await enqueueSettingsBarrier(() =>
    postSettingsReset()
  );
  const serverSettings = extractReturnedSettings(res);
  const mergedSettings = commitSettingsReset(myRev, serverSettings);
  const prevTelemetry = telemetryStore.getState().telemetry;
  if (serverSettings && prevTelemetry) {
    telemetryStore.setState({
      telemetry: {
        ...prevTelemetry,
        settings: mergedSettings,
      },
    });
  }
  invalidateTelemetryPoll();
  clearConsumptionRangeCache();
  clearConversationViewCache();
  void fetchTelemetry({ force: false });
  return res;
}

export async function skipPromptCacheAutoCompactCycle(cycleKey, cascadeId = '') {
  const context = captureEndpointContext();
  const res = await postPromptCacheAutoCompactAction(
    {
      action: 'skip_cycle',
      cycleKey: String(cycleKey || ''),
      cascadeId: String(cascadeId || ''),
    },
    context
  );
  assertRequestContext(context);
  const prevTelemetry = telemetryStore.getState().telemetry;
  const activeConv = prevTelemetry?.activeConversation;
  if (activeConv?.promptCache) {
    const prevAc = activeConv.promptCache.autoCompact || {};
    telemetryStore.setState({
      telemetry: {
        ...prevTelemetry,
        activeConversation: {
          ...activeConv,
          promptCache: {
            ...activeConv.promptCache,
            autoCompact: {
              ...prevAc,
              state: 'skipped',
              skipped: true,
              lastResult: res?.result || prevAc.lastResult || null,
            },
          },
        },
      },
    });
  }
  return res;
}
