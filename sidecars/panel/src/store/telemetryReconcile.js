/**
 * @fileoverview Telemetry comparison and reference-preserving projections.
 */

import { getTaskStepsSignature } from '../domain/agentPresentation.js';
import { normalizeDisplayCurrency } from '../../shared/currency-catalog.mjs';
import {
  DEFAULT_STEP_TOKEN_COMBO_FORMAT,
  normalizeAccountAutoSwitchThreshold,
  normalizeAccountQuotaRefreshMinutes,
  normalizeAutoConfigureLaunch,
  normalizeCapsuleClickAction,
  normalizeCapsuleHoverMode,
  normalizeConsumptionDefaultRange,
  normalizeContextAgentMode,
  normalizeEnableRemoteSshTelemetry,
  normalizeExperimentalQuotaReservation,
  normalizeHoverInteractive,
  buildModelDisplaySettingsSig,
  normalizeHoverMetricRows,
  normalizeHoverMetricStyle,
  normalizeHoverMetricTextMode,
  normalizeHoverSyncOverviewMetrics,
  normalizeMetricCardSizes,
  normalizeModelDisplayMode,
  normalizeMultiSessionCapsuleStyle,
  normalizeOverviewMetricRows,
  normalizeOverviewMetricStyle,
  normalizeOverviewMetricTextMode,
  normalizePopoverWidth,
  normalizePopoverWidthMode,
  normalizeQuotaDisplayMode,
  normalizeQuotaPaceMarker,
  normalizeQuotaResetTimeFormat,
  normalizeTokenUnitMode,
  normalizeTopbarMultiSessionMode,
  normalizeVsCodeMountMode,
  normalizeWindowMountMode,
} from '../../shared/settings-normalization.mjs';
import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { getHostThemeSignature } from '../../shared/host-theme.mjs';


export function isEquivalentTelemetry(prev, next) {
  if (!prev || !next) return false;
  if (prev === next) return true;
  if (Boolean(prev.stepsOmitted) !== Boolean(next.stepsOmitted)) return false;

  const sameDetailList = (a, b) => {
    if (a === b) return true;
    const la = Array.isArray(a) ? a : null;
    const lb = Array.isArray(b) ? b : null;
    if (!la || !lb) return (!la || la.length === 0) && (!lb || lb.length === 0);
    if (la.length !== lb.length) return false;
    for (let i = 0; i < la.length; i += 1) {
      const ia = la[i];
      const ib = lb[i];
      if (
        ia?.name !== ib?.name ||
        ia?.tokens !== ib?.tokens ||
        ia?.scope !== ib?.scope ||
        ia?.pluginName !== ib?.pluginName ||
        ia?.toolCount !== ib?.toolCount ||
        Boolean(ia?.exact) !== Boolean(ib?.exact)
      ) {
        return false;
      }
    }
    return true;
  };
  const sameChannelDetails = (a, b) => {
    if (a === b) return true;
    if (!a && !b) return true;
    if (!a || !b) return false;
    return (
      sameDetailList(a.skills, b.skills) &&
      sameDetailList(a.userRules, b.userRules) &&
      sameDetailList(a.mcpTools, b.mcpTools) &&
      sameDetailList(a.systemTools, b.systemTools) &&
      sameDetailList(a.systemPrompt, b.systemPrompt)
    );
  };
  const sameArr = (a, b) => {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  };
  const sameCacheMissSummary = (a, b) => {
    if (a === b) return true;
    const ac = Number(a?.totalCount || 0);
    const bc = Number(b?.totalCount || 0);
    if (ac === 0 && bc === 0) return true;
    if (
      ac !== bc ||
      Number(a?.totalPenaltyUsd || 0) !== Number(b?.totalPenaltyUsd || 0) ||
      Number(a?.totalMissedTokens || 0) !== Number(b?.totalMissedTokens || 0)
    ) {
      return false;
    }
    const ar = Array.isArray(a?.byReason) ? a.byReason : [];
    const br = Array.isArray(b?.byReason) ? b.byReason : [];
    if (ar.length !== br.length) return false;
    for (let i = 0; i < ar.length; i += 1) {
      if (
        ar[i]?.kind !== br[i]?.kind ||
        Number(ar[i]?.count || 0) !== Number(br[i]?.count || 0) ||
        Number(ar[i]?.penaltyUsd || 0) !== Number(br[i]?.penaltyUsd || 0) ||
        Number(ar[i]?.missedTokens || 0) !== Number(br[i]?.missedTokens || 0) ||
        Number(ar[i]?.sharePct || 0) !== Number(br[i]?.sharePct || 0)
      ) {
        return false;
      }
    }
    return true;
  };
  // 1. 比对系统设置项（外观语言/主题/字号、模型显示策略、更新策略、挂载与结构布局配置）
  const pAct = prev.activeConversation;
  const nAct = next.activeConversation;
  const pSet = prev.settings;
  const nSet = next.settings;

  if ((pSet?.language ?? 'auto') !== (nSet?.language ?? 'auto')) return false;
  if (
    normalizeDisplayCurrency(pSet?.displayCurrency) !==
    normalizeDisplayCurrency(nSet?.displayCurrency)
  ) {
    return false;
  }
  if (
    normalizeTokenUnitMode(pSet?.tokenUnitMode) !==
    normalizeTokenUnitMode(nSet?.tokenUnitMode)
  ) {
    return false;
  }
  if ((pSet?.themeAccent ?? 'host') !== (nSet?.themeAccent ?? 'host')) return false;
  if ((pSet?.fontScale ?? 'md') !== (nSet?.fontScale ?? 'md')) return false;
  if ((prev.hostPlatform || '') !== (next.hostPlatform || '')) return false;
  if (getHostThemeSignature(prev.hostTheme) !== getHostThemeSignature(next.hostTheme)) return false;
  if (
    (prev.endpoint?.id || LOCAL_ENDPOINT_ID) !== (next.endpoint?.id || LOCAL_ENDPOINT_ID) ||
    Boolean(prev.endpoint?.isRemote) !== Boolean(next.endpoint?.isRemote) ||
    (prev.endpoint?.label || '') !== (next.endpoint?.label || '')
  ) {
    return false;
  }
  if (
    Boolean(pSet?.developerModeEnabled) !== Boolean(nSet?.developerModeEnabled) ||
    Boolean(pSet?.riskyFeaturesEnabled) !== Boolean(nSet?.riskyFeaturesEnabled) ||
    Boolean(pSet?.riskyAccountEnabled) !== Boolean(nSet?.riskyAccountEnabled) ||
    Boolean(pSet?.riskyContextWindowEnabled) !== Boolean(nSet?.riskyContextWindowEnabled) ||
    Boolean(pSet?.riskyAutoCompactEnabled) !== Boolean(nSet?.riskyAutoCompactEnabled)
  ) {
    return false;
  }
  if (
    Boolean(pSet?.contextWindowRiskAccepted) !== Boolean(nSet?.contextWindowRiskAccepted) ||
    Boolean(pSet?.developerExperimentRiskAccepted) !==
      Boolean(nSet?.developerExperimentRiskAccepted) ||
    Boolean(pSet?.promptCacheAlertEnabled) !== Boolean(nSet?.promptCacheAlertEnabled) ||
    Number(pSet?.promptCacheMinContextPct ?? 50) !== Number(nSet?.promptCacheMinContextPct ?? 50) ||
    Number(pSet?.promptCacheWarnBeforeSec ?? 60) !== Number(nSet?.promptCacheWarnBeforeSec ?? 60) ||
    (pSet?.promptCacheOverlayAlert !== false) !== (nSet?.promptCacheOverlayAlert !== false) ||
    (pSet?.promptCacheOverlayGlow !== false) !== (nSet?.promptCacheOverlayGlow !== false) ||
    Boolean(pSet?.promptCacheDesktopNotify) !== Boolean(nSet?.promptCacheDesktopNotify) ||
    Boolean(pSet?.promptCacheAutoCompactRiskAccepted) !==
      Boolean(nSet?.promptCacheAutoCompactRiskAccepted) ||
    Boolean(pSet?.promptCacheAutoCompactEnabled) !== Boolean(nSet?.promptCacheAutoCompactEnabled) ||
    Number(pSet?.promptCacheAutoCompactMinContextPct ?? 60) !==
      Number(nSet?.promptCacheAutoCompactMinContextPct ?? 60) ||
    Number(pSet?.promptCacheAutoCompactBeforeSec ?? 30) !==
      Number(nSet?.promptCacheAutoCompactBeforeSec ?? 30) ||
    Boolean(pSet?.developerProxyObserveEnabled) !==
      Boolean(nSet?.developerProxyObserveEnabled) ||
    Boolean(pSet?.developerProxyBlockTelemetry) !==
      Boolean(nSet?.developerProxyBlockTelemetry)
  ) {
    return false;
  }
  if (
    (pSet?.contextWindowMainEnabled !== false) !== (nSet?.contextWindowMainEnabled !== false) ||
    Boolean(pSet?.contextWindowSwarmEnabled) !== Boolean(nSet?.contextWindowSwarmEnabled)
  ) {
    return false;
  }
  if (
    (prev.cloudCodeProxy?.state || 'disabled') !== (next.cloudCodeProxy?.state || 'disabled') ||
    Number(prev.cloudCodeProxy?.ruleCount || 0) !== Number(next.cloudCodeProxy?.ruleCount || 0) ||
    Number(prev.cloudCodeProxy?.overrideCount || 0) !==
      Number(next.cloudCodeProxy?.overrideCount || 0) ||
    String(prev.cloudCodeProxy?.error || '') !== String(next.cloudCodeProxy?.error || '') ||
    Number(prev.cloudCodeProxy?.syncedAtMs || 0) !== Number(next.cloudCodeProxy?.syncedAtMs || 0)
  ) {
    return false;
  }
  if (
    Boolean(prev.developerRadar?.enabled) !== Boolean(next.developerRadar?.enabled) ||
    Number(prev.developerRadar?.unreadCount || 0) !==
      Number(next.developerRadar?.unreadCount || 0) ||
    Number(prev.developerRadar?.lastCheckedAtMs || 0) !==
      Number(next.developerRadar?.lastCheckedAtMs || 0) ||
    Number(prev.developerRadar?.lastChangeAtMs || 0) !==
      Number(next.developerRadar?.lastChangeAtMs || 0) ||
    Number(prev.developerRadar?.overrideCount || 0) !==
      Number(next.developerRadar?.overrideCount || 0)
  ) {
    return false;
  }
  if (
    String(pSet?.networkProxyMode || 'off') !== String(nSet?.networkProxyMode || 'off') ||
    String(pSet?.networkProxyUrl || '') !== String(nSet?.networkProxyUrl || '') ||
    String(pSet?.networkProxyBypass || '') !== String(nSet?.networkProxyBypass || '') ||
    String(prev.networkProxy?.state || 'direct') !== String(next.networkProxy?.state || 'direct') ||
    String(prev.networkProxy?.configuredUrl || '') !== String(next.networkProxy?.configuredUrl || '') ||
    String(prev.networkProxy?.systemProxyDetected || '') !==
      String(next.networkProxy?.systemProxyDetected || '') ||
    Boolean(prev.networkProxy?.pluginActive) !== Boolean(next.networkProxy?.pluginActive) ||
    String(prev.networkProxy?.pluginUrl || '') !== String(next.networkProxy?.pluginUrl || '') ||
    String(prev.networkProxy?.pluginSource || '') !== String(next.networkProxy?.pluginSource || '')
  ) {
    return false;
  }
  if (
    JSON.stringify(pSet?.modelContextWindows) !== JSON.stringify(nSet?.modelContextWindows) ||
    JSON.stringify(pSet?.developerExperimentOverrides) !==
      JSON.stringify(nSet?.developerExperimentOverrides) ||
    JSON.stringify(prev.contextWindowModels) !== JSON.stringify(next.contextWindowModels)
  ) {
    return false;
  }
  if (
    normalizeModelDisplayMode(pSet?.modelDisplayMode, pSet?.showUpstreamModel) !==
    normalizeModelDisplayMode(nSet?.modelDisplayMode, nSet?.showUpstreamModel) ||
    buildModelDisplaySettingsSig(pSet) !== buildModelDisplaySettingsSig(nSet)
  ) {
    return false;
  }
  if (pSet?.showUpstreamModel !== nSet?.showUpstreamModel) return false;
  if (normalizePopoverWidthMode(pSet?.popoverWidthMode) !== normalizePopoverWidthMode(nSet?.popoverWidthMode)) {
    return false;
  }
  if (normalizePopoverWidth(pSet?.popoverWidth) !== normalizePopoverWidth(nSet?.popoverWidth)) {
    return false;
  }
  if (
    String(pSet?.stepTokenComboFormat ?? DEFAULT_STEP_TOKEN_COMBO_FORMAT).trim() !==
    String(nSet?.stepTokenComboFormat ?? DEFAULT_STEP_TOKEN_COMBO_FORMAT).trim()
  ) {
    return false;
  }
  if (pSet?.weeklyLimitMode !== nSet?.weeklyLimitMode) return false;
  if (pSet?.weeklyTokenBudget !== nSet?.weeklyTokenBudget) return false;
  if (pSet?.weeklyCostBudget !== nSet?.weeklyCostBudget) return false;
  if ((pSet?.pluginUpdateMode ?? '') !== (nSet?.pluginUpdateMode ?? '')) return false;
  if (pSet?.autoUpdatePlugin !== nSet?.autoUpdatePlugin) return false;
  if (
    normalizeWindowMountMode(pSet?.windowMountMode, pSet?.enableWindowOverlay) !==
    normalizeWindowMountMode(nSet?.windowMountMode, nSet?.enableWindowOverlay)
  ) {
    return false;
  }
  if (
    normalizeVsCodeMountMode(pSet?.vsCodeMountMode) !==
    normalizeVsCodeMountMode(nSet?.vsCodeMountMode)
  ) {
    return false;
  }
  if (pSet?.enableWindowOverlay !== nSet?.enableWindowOverlay) return false;
  if ((pSet?.enableCliStatusLine !== false) !== (nSet?.enableCliStatusLine !== false)) {
    return false;
  }
  if ((pSet?.enableCliUsageHook === true) !== (nSet?.enableCliUsageHook === true)) {
    return false;
  }
  if (!sameArr(pSet?.cliStatusLineSlots, nSet?.cliStatusLineSlots)) return false;
  if (
    normalizeTopbarMultiSessionMode(
      pSet?.topbarMultiSessionMode,
      pSet?.showTopbarMultiSession
    ) !==
    normalizeTopbarMultiSessionMode(
      nSet?.topbarMultiSessionMode,
      nSet?.showTopbarMultiSession
    )
  ) {
    return false;
  }
  if ((pSet?.showTopbarMultiSession !== false) !== (nSet?.showTopbarMultiSession !== false)) {
    return false;
  }
  if (
    normalizeContextAgentMode(pSet?.contextAgentMode) !==
    normalizeContextAgentMode(nSet?.contextAgentMode)
  ) {
    return false;
  }
  if (Boolean(pSet?.showStepTurnRail) !== Boolean(nSet?.showStepTurnRail)) {
    return false;
  }
  if ((pSet?.showStepAgentBadge !== false) !== (nSet?.showStepAgentBadge !== false)) {
    return false;
  }
  if (Boolean(pSet?.showStepSpeedColor) !== Boolean(nSet?.showStepSpeedColor)) {
    return false;
  }
  if (Boolean(pSet?.showStepFilterToolbar) !== Boolean(nSet?.showStepFilterToolbar)) {
    return false;
  }
  if (Boolean(pSet?.showStepSafetyReview) !== Boolean(nSet?.showStepSafetyReview)) {
    return false;
  }
  if (
    normalizeQuotaDisplayMode(pSet?.quotaDisplayMode) !==
    normalizeQuotaDisplayMode(nSet?.quotaDisplayMode)
  ) {
    return false;
  }
  if (
    normalizeQuotaResetTimeFormat(pSet?.quotaResetTimeFormat) !==
    normalizeQuotaResetTimeFormat(nSet?.quotaResetTimeFormat)
  ) {
    return false;
  }
  if (
    normalizeQuotaPaceMarker(pSet?.quotaPaceMarker) !==
    normalizeQuotaPaceMarker(nSet?.quotaPaceMarker)
  ) {
    return false;
  }
  if (
    normalizeExperimentalQuotaReservation(pSet?.experimentalQuotaReservation) !==
    normalizeExperimentalQuotaReservation(nSet?.experimentalQuotaReservation)
  ) {
    return false;
  }
  if (
    normalizeAccountQuotaRefreshMinutes(pSet?.accountQuotaRefreshMinutes) !==
    normalizeAccountQuotaRefreshMinutes(nSet?.accountQuotaRefreshMinutes)
  ) {
    return false;
  }
  if (
    normalizeAccountAutoSwitchThreshold(pSet?.accountAutoSwitchThreshold) !==
    normalizeAccountAutoSwitchThreshold(nSet?.accountAutoSwitchThreshold)
  ) {
    return false;
  }
  if (Boolean(pSet?.accountSwitchRiskAccepted) !== Boolean(nSet?.accountSwitchRiskAccepted)) {
    return false;
  }
  if (Number(pSet?.standalonePort || 0) !== Number(nSet?.standalonePort || 0)) {
    return false;
  }
  if (
    normalizeAutoConfigureLaunch(pSet?.autoConfigureLaunch) !==
    normalizeAutoConfigureLaunch(nSet?.autoConfigureLaunch)
  ) {
    return false;
  }
  if (
    normalizeEnableRemoteSshTelemetry(pSet?.enableRemoteSshTelemetry) !==
    normalizeEnableRemoteSshTelemetry(nSet?.enableRemoteSshTelemetry)
  ) {
    return false;
  }
  if (Boolean(pSet?.detectExternalQuotaUsage) !== Boolean(nSet?.detectExternalQuotaUsage)) {
    return false;
  }
  if (!sameArr(pSet?.topbarCapsuleSlots, nSet?.topbarCapsuleSlots)) return false;
  if (!sameArr(pSet?.hoverModules, nSet?.hoverModules)) return false;
  if (
    normalizeHoverSyncOverviewMetrics(pSet?.hoverSyncOverviewMetrics) !==
    normalizeHoverSyncOverviewMetrics(nSet?.hoverSyncOverviewMetrics)
  ) {
    return false;
  }
  const sameSizeMap = (a, b) => {
    const na = normalizeMetricCardSizes(a);
    const nb = normalizeMetricCardSizes(b);
    const ka = Object.keys(na);
    const kb = Object.keys(nb);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i += 1) {
      if (na[ka[i]] !== nb[ka[i]]) return false;
    }
    return true;
  };
  if (
    normalizeHoverMetricStyle(pSet?.hoverMetricStyle) !==
    normalizeHoverMetricStyle(nSet?.hoverMetricStyle)
  ) {
    return false;
  }
  if (
    normalizeHoverMetricRows(pSet?.hoverMetricRows, pSet?.hoverMetricStyle) !==
    normalizeHoverMetricRows(nSet?.hoverMetricRows, nSet?.hoverMetricStyle)
  ) {
    return false;
  }
  if (!sameSizeMap(pSet?.hoverMetricSizes, nSet?.hoverMetricSizes)) return false;
  if (
    normalizeHoverMetricTextMode(pSet?.hoverMetricTextMode) !==
    normalizeHoverMetricTextMode(nSet?.hoverMetricTextMode)
  ) {
    return false;
  }
  if (!sameArr(pSet?.hoverMetrics, nSet?.hoverMetrics)) return false;
  if (!sameArr(pSet?.overviewModules, nSet?.overviewModules)) return false;
  if (
    normalizeOverviewMetricStyle(pSet?.overviewMetricStyle) !==
    normalizeOverviewMetricStyle(nSet?.overviewMetricStyle)
  ) {
    return false;
  }
  if (
    normalizeOverviewMetricRows(pSet?.overviewMetricRows, pSet?.overviewMetricStyle) !==
    normalizeOverviewMetricRows(nSet?.overviewMetricRows, nSet?.overviewMetricStyle)
  ) {
    return false;
  }
  if (!sameSizeMap(pSet?.overviewMetricSizes, nSet?.overviewMetricSizes)) return false;
  if (
    normalizeOverviewMetricTextMode(pSet?.overviewMetricTextMode) !==
    normalizeOverviewMetricTextMode(nSet?.overviewMetricTextMode)
  ) {
    return false;
  }
  if (!sameArr(pSet?.overviewMetrics, nSet?.overviewMetrics)) return false;
  if (!sameArr(pSet?.consumptionModules, nSet?.consumptionModules)) return false;
  if (!sameArr(pSet?.consumptionOverviewMetrics, nSet?.consumptionOverviewMetrics)) return false;
  if (!sameArr(pSet?.consumptionTimeRanges, nSet?.consumptionTimeRanges)) return false;
  if (
    normalizeConsumptionDefaultRange(pSet?.consumptionDefaultRange) !==
    normalizeConsumptionDefaultRange(nSet?.consumptionDefaultRange)
  ) {
    return false;
  }
  if (!sameArr(pSet?.stepTableColumns, nSet?.stepTableColumns)) return false;
  if (
    normalizeCapsuleHoverMode(pSet?.capsuleHoverMode) !==
    normalizeCapsuleHoverMode(nSet?.capsuleHoverMode)
  ) {
    return false;
  }
  if (
    normalizeHoverInteractive(pSet?.hoverInteractive) !==
    normalizeHoverInteractive(nSet?.hoverInteractive)
  ) {
    return false;
  }
  if (
    normalizeCapsuleClickAction(pSet?.capsuleClickAction) !==
    normalizeCapsuleClickAction(nSet?.capsuleClickAction)
  ) {
    return false;
  }
  if (
    normalizeMultiSessionCapsuleStyle(pSet?.multiSessionCapsuleStyle) !==
    normalizeMultiSessionCapsuleStyle(nSet?.multiSessionCapsuleStyle)
  ) {
    return false;
  }
  const sameJsonField = (a, b) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (
    !sameJsonField(pSet?.metricStageRules, nSet?.metricStageRules) ||
    !sameJsonField(pSet?.contextChannelColors, nSet?.contextChannelColors) ||
    !sameJsonField(pSet?.capsuleSlotConfigs, nSet?.capsuleSlotConfigs) ||
    !sameJsonField(pSet?.capsuleItemZones, nSet?.capsuleItemZones) ||
    !sameJsonField(pSet?.cliSlotConfigs, nSet?.cliSlotConfigs) ||
    !sameJsonField(pSet?.overviewModuleConfigs, nSet?.overviewModuleConfigs) ||
    !sameJsonField(pSet?.hoverModuleConfigs, nSet?.hoverModuleConfigs) ||
    !sameJsonField(pSet?.consumptionModuleConfigs, nSet?.consumptionModuleConfigs) ||
    !sameJsonField(pSet?.stepColumnConfigs, nSet?.stepColumnConfigs) ||
    !sameJsonField(pSet?.structurePresets, nSet?.structurePresets) ||
    !sameJsonField(pSet?.promptCacheFamilyTtlSec, nSet?.promptCacheFamilyTtlSec) ||
    !sameJsonField(pSet?.promptCacheModelTtlSec, nSet?.promptCacheModelTtlSec)
  ) {
    return false;
  }

  // 2. 比对云端状态与桥接健康度
  const pWb = prev.windowBridge;
  const nWb = next.windowBridge;
  if (
    (pWb?.state || '') !== (nWb?.state || '') ||
    Boolean(pWb?.argvUpdatedThisBoot) !== Boolean(nWb?.argvUpdatedThisBoot) ||
    Boolean(pWb?.argvConfigured) !== Boolean(nWb?.argvConfigured) ||
    Boolean(pWb?.launcherConfigured) !== Boolean(nWb?.launcherConfigured) ||
    Boolean(pWb?.hasReadOnlyShortcuts) !== Boolean(nWb?.hasReadOnlyShortcuts) ||
    Boolean(pWb?.stalePortDetected) !== Boolean(nWb?.stalePortDetected) ||
    String(pWb?.targetProduct || 'auto') !== String(nWb?.targetProduct || 'auto') ||
    Boolean(pWb?.macWrapperExists) !== Boolean(nWb?.macWrapperExists) ||
    Boolean(pWb?.macDesktopWrapperExists) !== Boolean(nWb?.macDesktopWrapperExists) ||
    Boolean(pWb?.macIdeWrapperExists) !== Boolean(nWb?.macIdeWrapperExists) ||
    Boolean(pWb?.canRelaunch) !== Boolean(nWb?.canRelaunch) ||
    Boolean(pWb?.isRemoteHost) !== Boolean(nWb?.isRemoteHost) ||
    Boolean(pWb?.isWslRemote) !== Boolean(nWb?.isWslRemote) ||
    String(pWb?.remoteKind || '') !== String(nWb?.remoteKind || '') ||
    Number(pWb?.aliveCount || 0) !== Number(nWb?.aliveCount || 0)
  ) {
    return false;
  }
  const pCli = prev.cliStatusLine;
  const nCli = next.cliStatusLine;
  if (
    Boolean(pCli?.installed) !== Boolean(nCli?.installed) ||
    Boolean(pCli?.configured) !== Boolean(nCli?.configured) ||
    Boolean(pCli?.preservedCustom) !== Boolean(nCli?.preservedCustom) ||
    String(pCli?.managedFlags || '') !== String(nCli?.managedFlags || '') ||
    String(pCli?.error || '') !== String(nCli?.error || '')
  ) {
    return false;
  }
  const pHook = prev.cliUsageHook;
  const nHook = next.cliUsageHook;
  if (
    Boolean(pHook?.cliInstalled) !== Boolean(nHook?.cliInstalled) ||
    Boolean(pHook?.configured) !== Boolean(nHook?.configured) ||
    Boolean(pHook?.preservedCustom) !== Boolean(nHook?.preservedCustom)
  ) {
    return false;
  }
  const pSm = prev.safetyMonitor;
  const nSm = next.safetyMonitor;
  if (Boolean(pSm) !== Boolean(nSm)) {
    return false;
  }
  if (pSm && nSm) {
    const p5 = pSm.window5h;
    const n5 = nSm.window5h;
    const p24 = pSm.window24h;
    const n24 = nSm.window24h;
    if (
      Number(pSm.sourceCount || 0) !== Number(nSm.sourceCount || 0) ||
      Number(p5?.totalStreamGen || 0) !== Number(n5?.totalStreamGen || 0) ||
      Number(p5?.hiddenStreamGen || 0) !== Number(n5?.hiddenStreamGen || 0) ||
      Number(p5?.flashLiteCalls || 0) !== Number(n5?.flashLiteCalls || 0) ||
      Number(p5?.heavyCalls || 0) !== Number(n5?.heavyCalls || 0) ||
      Number(p5?.heavyTrajChars || 0) !== Number(n5?.heavyTrajChars || 0) ||
      Number(p5?.blockedMs || 0) !== Number(n5?.blockedMs || 0) ||
      Number(p5?.rateLimit429Count || 0) !== Number(n5?.rateLimit429Count || 0) ||
      Number(p5?.fallbackCount || 0) !== Number(n5?.fallbackCount || 0) ||
      Number(p24?.flashLiteCalls || 0) !== Number(n24?.flashLiteCalls || 0) ||
      Number(p24?.heavyCalls || 0) !== Number(n24?.heavyCalls || 0) ||
      Number(p24?.heavyTrajChars || 0) !== Number(n24?.heavyTrajChars || 0) ||
      Boolean(pSm.alerts?.has429Fallback) !== Boolean(nSm.alerts?.has429Fallback) ||
      Boolean(pSm.alerts?.hasHeavyBurst) !== Boolean(nSm.alerts?.hasHeavyBurst) ||
      Boolean(pSm.alerts?.nearFlashLiteLimit) !== Boolean(nSm.alerts?.nearFlashLiteLimit)
    ) {
      return false;
    }
  }
  const pSr = prev.consumption?.safetyRange;
  const nSr = next.consumption?.safetyRange;
  if (Boolean(pSr) !== Boolean(nSr)) {
    return false;
  }
  if (pSr && nSr) {
    if (
      String(pSr.rangeKey || '') !== String(nSr.rangeKey || '') ||
      Boolean(pSr.isRetentionCapped) !== Boolean(nSr.isRetentionCapped) ||
      Number(pSr.totalStreamGen || 0) !== Number(nSr.totalStreamGen || 0) ||
      Number(pSr.hiddenStreamGen || 0) !== Number(nSr.hiddenStreamGen || 0) ||
      Number(pSr.flashLiteCalls || 0) !== Number(nSr.flashLiteCalls || 0) ||
      Number(pSr.heavyCalls || 0) !== Number(nSr.heavyCalls || 0) ||
      Number(pSr.heavyTriggered || 0) !== Number(nSr.heavyTriggered || 0) ||
      Number(pSr.heavyTrajChars || 0) !== Number(nSr.heavyTrajChars || 0) ||
      Number(pSr.blockedMs || 0) !== Number(nSr.blockedMs || 0) ||
      Number(pSr.rateLimit429Count || 0) !== Number(nSr.rateLimit429Count || 0) ||
      Number(pSr.fallbackCount || 0) !== Number(nSr.fallbackCount || 0)
    ) {
      return false;
    }
  }
  const pCloud = prev.cloudStatus;
  const nCloud = next.cloudStatus;
  if (
    pCloud?.currentPluginVersion !== nCloud?.currentPluginVersion ||
    pCloud?.latestPluginVersion !== nCloud?.latestPluginVersion ||
    pCloud?.updateAvailable !== nCloud?.updateAvailable ||
    pCloud?.installMode !== nCloud?.installMode ||
    pCloud?.catalogVersion !== nCloud?.catalogVersion ||
    pCloud?.source !== nCloud?.source ||
    pCloud?.lastSyncedAtMs !== nCloud?.lastSyncedAtMs ||
    pCloud?.modelCount !== nCloud?.modelCount ||
    pCloud?.isSyncing !== nCloud?.isSyncing ||
    pCloud?.isUpdating !== nCloud?.isUpdating ||
    pCloud?.lastSyncError !== nCloud?.lastSyncError ||
    pCloud?.lastUpdateError !== nCloud?.lastUpdateError ||
    pCloud?.lastUpdateResult?.updatedAtMs !== nCloud?.lastUpdateResult?.updatedAtMs
  ) {
    return false;
  }

  const pFx = prev.fxStatus;
  const nFx = next.fxStatus;
  if (
    pFx?.source !== nFx?.source ||
    pFx?.date !== nFx?.date ||
    Number(pFx?.fetchedAtMs || 0) !== Number(nFx?.fetchedAtMs || 0) ||
    Boolean(pFx?.isSyncing) !== Boolean(nFx?.isSyncing) ||
    (pFx?.lastError || null) !== (nFx?.lastError || null)
  ) {
    return false;
  }

  const pReb = prev.cacheRebuild;
  const nReb = next.cacheRebuild;
  if (
    Boolean(pReb?.active) !== Boolean(nReb?.active) ||
    Number(pReb?.completed || 0) !== Number(nReb?.completed || 0) ||
    Number(pReb?.total || 0) !== Number(nReb?.total || 0)
  ) {
    return false;
  }

  // 3. 比对活跃会话的实时测速指标
  if (pAct?.cascadeId !== nAct?.cascadeId) return false;
  if (pAct?.stepCount !== nAct?.stepCount) return false;
  if (pAct?.subagentCount !== nAct?.subagentCount) return false;
  if ((pAct?.swarmCount || 0) !== (nAct?.swarmCount || 0)) return false;
  const pAc = pAct?.promptCache?.autoCompact;
  const nAc = nAct?.promptCache?.autoCompact;
  if (
    Boolean(pAc?.active) !== Boolean(nAc?.active) ||
    String(pAc?.state || '') !== String(nAc?.state || '') ||
    Boolean(pAc?.skipped) !== Boolean(nAc?.skipped) ||
    Boolean(pAc?.supportedEndpoint !== false) !== Boolean(nAc?.supportedEndpoint !== false) ||
    String(pAc?.lastResult?.cycleKey || '') !== String(nAc?.lastResult?.cycleKey || '') ||
    String(pAc?.lastResult?.status || '') !== String(nAc?.lastResult?.status || '') ||
    Number(pAc?.lastResult?.atMs || 0) !== Number(nAc?.lastResult?.atMs || 0)
  ) {
    return false;
  }
  if ((pAct?.swarmTitle || '') !== (nAct?.swarmTitle || '')) return false;
  if (pAct?.totalStepsAllAgents !== nAct?.totalStepsAllAgents) return false;
  if (pAct?.isRunning !== nAct?.isRunning) return false;
  if (
    pAct?.inputTokens !== nAct?.inputTokens ||
    pAct?.cacheReadTokens !== nAct?.cacheReadTokens ||
    pAct?.outputTokens !== nAct?.outputTokens ||
    pAct?.totalTokens !== nAct?.totalTokens
  ) {
    return false;
  }
  if (
    pAct?.liveActivity?.signature !== nAct?.liveActivity?.signature ||
    pAct?.liveActivity?.startedAtMs !== nAct?.liveActivity?.startedAtMs ||
    getTaskStepsSignature(pAct?.liveActivity?.taskSteps) !==
      getTaskStepsSignature(nAct?.liveActivity?.taskSteps)
  ) {
    return false;
  }
  if (pAct?.aggregated?.isRunning !== nAct?.aggregated?.isRunning) return false;
  if (
    pAct?.aggregated?.inputTokens !== nAct?.aggregated?.inputTokens ||
    pAct?.aggregated?.cacheReadTokens !== nAct?.aggregated?.cacheReadTokens ||
    pAct?.aggregated?.outputTokens !== nAct?.aggregated?.outputTokens ||
    pAct?.aggregated?.totalTokens !== nAct?.aggregated?.totalTokens
  ) {
    return false;
  }
  if (
    pAct?.aggregated?.liveActivity?.signature !== nAct?.aggregated?.liveActivity?.signature ||
    pAct?.aggregated?.liveActivity?.startedAtMs !== nAct?.aggregated?.liveActivity?.startedAtMs ||
    getTaskStepsSignature(pAct?.aggregated?.liveActivity?.taskSteps) !==
      getTaskStepsSignature(nAct?.aggregated?.liveActivity?.taskSteps)
  ) {
    return false;
  }
  if (pAct?.aggregated?.liveActivity?.agentId !== nAct?.aggregated?.liveActivity?.agentId) return false;
  if (pAct?.aggregated?.activeAgentId !== nAct?.aggregated?.activeAgentId) return false;
  if (pAct?.aggregated?.activeAgentBadge !== nAct?.aggregated?.activeAgentBadge) return false;
  if (pAct?.aggregated?.latestTokPerSec !== nAct?.aggregated?.latestTokPerSec) return false;
  if (pAct?.aggregated?.latestStreamTokPerSec !== nAct?.aggregated?.latestStreamTokPerSec) return false;
  if (pAct?.aggregated?.latestStreamSec !== nAct?.aggregated?.latestStreamSec) return false;
  if (pAct?.aggregated?.latestStreamSpeedReason !== nAct?.aggregated?.latestStreamSpeedReason) return false;
  if (Boolean(pAct?.aggregated?.latestStreamBufferedHint) !== Boolean(nAct?.aggregated?.latestStreamBufferedHint)) return false;
  if (pAct?.aggregated?.latestOutputTokens !== nAct?.aggregated?.latestOutputTokens) return false;
  if (pAct?.aggregated?.latestThinkingTokens !== nAct?.aggregated?.latestThinkingTokens) return false;
  if (pAct?.aggregated?.latestTtftSec !== nAct?.aggregated?.latestTtftSec) return false;
  if (pAct?.aggregated?.lastKnownTtftSec !== nAct?.aggregated?.lastKnownTtftSec) return false;
  if (pAct?.aggregated?.avgTokPerSec !== nAct?.aggregated?.avgTokPerSec) return false;
  if (pAct?.aggregated?.latestStepCostUsd !== nAct?.aggregated?.latestStepCostUsd) return false;
  if (pAct?.aggregated?.sessionCostUsd !== nAct?.aggregated?.sessionCostUsd) return false;
  if (pAct?.aggregated?.sessionUnpricedCalls !== nAct?.aggregated?.sessionUnpricedCalls) return false;
  if (pAct?.aggregated?.sessionCacheHitPct !== nAct?.aggregated?.sessionCacheHitPct) return false;
  if (pAct?.aggregated?.activeModelKey !== nAct?.aggregated?.activeModelKey) return false;
  if (pAct?.aggregated?.activeModelShort !== nAct?.aggregated?.activeModelShort) return false;
  if (pAct?.aggregated?.activeModelUpstream !== nAct?.aggregated?.activeModelUpstream) return false;
  if (pAct?.aggregated?.latestCacheHitPct !== nAct?.aggregated?.latestCacheHitPct) return false;
  if (pAct?.aggregated?.latestSpeedReason !== nAct?.aggregated?.latestSpeedReason) return false;
  if (!sameCacheMissSummary(pAct?.aggregated?.cacheMissSummary, nAct?.aggregated?.cacheMissSummary)) {
    return false;
  }
  if (pAct?.latestTokPerSec !== nAct?.latestTokPerSec) return false;
  if (pAct?.latestStreamTokPerSec !== nAct?.latestStreamTokPerSec) return false;
  if (pAct?.latestStreamSec !== nAct?.latestStreamSec) return false;
  if (pAct?.latestStreamSpeedReason !== nAct?.latestStreamSpeedReason) return false;
  if (Boolean(pAct?.latestStreamBufferedHint) !== Boolean(nAct?.latestStreamBufferedHint)) return false;
  if (pAct?.latestOutputTokens !== nAct?.latestOutputTokens) return false;
  if (pAct?.latestThinkingTokens !== nAct?.latestThinkingTokens) return false;
  if (pAct?.latestTtftSec !== nAct?.latestTtftSec) return false;
  if (pAct?.lastKnownTtftSec !== nAct?.lastKnownTtftSec) return false;
  if (pAct?.avgTokPerSec !== nAct?.avgTokPerSec) return false;
  if (pAct?.latestCacheHitPct !== nAct?.latestCacheHitPct) return false;
  if (pAct?.sessionCacheHitPct !== nAct?.sessionCacheHitPct) return false;
  if (pAct?.latestSpeedReason !== nAct?.latestSpeedReason) return false;
  if (pAct?.ttftSummary?.avgSec !== nAct?.ttftSummary?.avgSec) return false;
  if (pAct?.speedSummary?.sampleCount !== nAct?.speedSummary?.sampleCount) return false;
  if (
    pAct?.activeModelKey !== nAct?.activeModelKey ||
    pAct?.activeModelShort !== nAct?.activeModelShort ||
    pAct?.activeModelLabel !== nAct?.activeModelLabel ||
    pAct?.activeModelUpstream !== nAct?.activeModelUpstream
  ) {
    return false;
  }
  if (
    pAct?.latestStepCostUsd !== nAct?.latestStepCostUsd ||
    pAct?.sessionCostUsd !== nAct?.sessionCostUsd ||
    pAct?.sessionUnpricedCalls !== nAct?.sessionUnpricedCalls ||
    !sameCacheMissSummary(pAct?.cacheMissSummary, nAct?.cacheMissSummary)
  ) {
    return false;
  }

  const pAgents = pAct?.agents || [];
  const nAgents = nAct?.agents || [];
  if (pAgents.length !== nAgents.length) return false;
  for (let i = 0; i < pAgents.length; i++) {
    const pa = pAgents[i];
    const na = nAgents[i];
    if (
      pa?.agentId !== na?.agentId ||
      pa?.agentKind !== na?.agentKind ||
      pa?.agentOrdinal !== na?.agentOrdinal ||
      (pa?.swarmState || '') !== (na?.swarmState || '') ||
      pa?.role !== na?.role ||
      pa?.stepCount !== na?.stepCount ||
      pa?.isRunning !== na?.isRunning ||
      pa?.liveActivity?.signature !== na?.liveActivity?.signature ||
      getTaskStepsSignature(pa?.liveActivity?.taskSteps) !==
        getTaskStepsSignature(na?.liveActivity?.taskSteps) ||
      pa?.latestTokPerSec !== na?.latestTokPerSec ||
      pa?.latestStreamTokPerSec !== na?.latestStreamTokPerSec ||
      pa?.latestStreamSec !== na?.latestStreamSec ||
      pa?.latestStreamSpeedReason !== na?.latestStreamSpeedReason ||
      Boolean(pa?.latestStreamBufferedHint) !== Boolean(na?.latestStreamBufferedHint) ||
      pa?.latestOutputTokens !== na?.latestOutputTokens ||
      pa?.latestThinkingTokens !== na?.latestThinkingTokens ||
      pa?.latestTtftSec !== na?.latestTtftSec ||
      pa?.lastKnownTtftSec !== na?.lastKnownTtftSec ||
      pa?.avgTokPerSec !== na?.avgTokPerSec ||
      pa?.latestCacheHitPct !== na?.latestCacheHitPct ||
      pa?.sessionCacheHitPct !== na?.sessionCacheHitPct ||
      pa?.latestSpeedReason !== na?.latestSpeedReason ||
      pa?.latestStepCostUsd !== na?.latestStepCostUsd ||
      pa?.sessionCostUsd !== na?.sessionCostUsd ||
      pa?.sessionUnpricedCalls !== na?.sessionUnpricedCalls ||
      pa?.activeModelKey !== na?.activeModelKey ||
      pa?.activeModelShort !== na?.activeModelShort ||
      pa?.activeModelUpstream !== na?.activeModelUpstream ||
      pa?.context?.totalTokens !== na?.context?.totalTokens ||
      pa?.context?.compactionLimitTokens !== na?.context?.compactionLimitTokens ||
      pa?.context?.limitTokens !== na?.context?.limitTokens ||
      pa?.context?.messagesTokens !== na?.context?.messagesTokens ||
      pa?.context?.toolResultsTokens !== na?.context?.toolResultsTokens ||
      pa?.context?.assistantTokens !== na?.context?.assistantTokens ||
      pa?.context?.userInputTokens !== na?.context?.userInputTokens ||
      pa?.context?.subagentTokens !== na?.context?.subagentTokens ||
      pa?.context?.checkpointTokens !== na?.context?.checkpointTokens ||
      pa?.context?.systemToolsTokens !== na?.context?.systemToolsTokens ||
      pa?.context?.mcpToolsTokens !== na?.context?.mcpToolsTokens ||
      pa?.context?.skillsTokens !== na?.context?.skillsTokens ||
      pa?.context?.systemPromptTokens !== na?.context?.systemPromptTokens ||
      pa?.context?.userRulesTokens !== na?.context?.userRulesTokens ||
      !sameChannelDetails(pa?.context?.channelDetails, na?.context?.channelDetails) ||
      !sameCacheMissSummary(pa?.cacheMissSummary, na?.cacheMissSummary)
    ) {
      return false;
    }
    // 主代理步骤由根会话统一比对，避免明细视图组装后的引用造成重复比对。
    const paSteps = pa?.isMain && pAct?.recentSteps ? [] : pa?.recentSteps || [];
    const naSteps = na?.isMain && nAct?.recentSteps ? [] : na?.recentSteps || [];
    if (paSteps.length !== naSteps.length) return false;
    for (let j = 0; paSteps !== naSteps && j < paSteps.length; j++) {
      const bs = paSteps[j];
      const as = naSteps[j];
      if (
        bs?.stepIndex !== as?.stepIndex ||
        bs?.createdAtMs !== as?.createdAtMs ||
        bs?.totalDurationSec !== as?.totalDurationSec ||
        bs?.streamDurationSec !== as?.streamDurationSec ||
        bs?.nativeStreamSec !== as?.nativeStreamSec ||
        bs?.thinkingDurationSec !== as?.thinkingDurationSec ||
        Boolean(bs?.hasToolCalls) !== Boolean(as?.hasToolCalls) ||
        bs?.modelKey !== as?.modelKey ||
        bs?.modelShort !== as?.modelShort ||
        bs?.modelLabel !== as?.modelLabel ||
        bs?.modelUpstream !== as?.modelUpstream ||
        bs?.responseModel !== as?.responseModel ||
        bs?.modelSource !== as?.modelSource ||
        bs?.costUsd !== as?.costUsd ||
        bs?.tokPerSec !== as?.tokPerSec ||
        bs?.streamTokPerSec !== as?.streamTokPerSec ||
        bs?.streamSpeedReason !== as?.streamSpeedReason ||
        Boolean(bs?.streamBufferedHint) !== Boolean(as?.streamBufferedHint) ||
        bs?.ttftSec !== as?.ttftSec ||
        bs?.outputTokens !== as?.outputTokens ||
        bs?.thinkingTokens !== as?.thinkingTokens ||
        bs?.responseTokens !== as?.responseTokens ||
        bs?.inputTokens !== as?.inputTokens ||
        bs?.cacheReadTokens !== as?.cacheReadTokens ||
        bs?.contextTokens !== as?.contextTokens ||
        bs?.cacheHitPct !== as?.cacheHitPct ||
        bs?.selectedSpeedReason !== as?.selectedSpeedReason ||
        bs?.anomalySig !== as?.anomalySig ||
        bs?.safetyReviewSig !== as?.safetyReviewSig ||
        bs?.cacheDiagnosisSig !== as?.cacheDiagnosisSig ||
        bs?.turnIndex !== as?.turnIndex ||
        bs?.rootTurnIndex !== as?.rootTurnIndex ||
        bs?.isTurnStart !== as?.isTurnStart ||
        bs?.isRootTurnStart !== as?.isRootTurnStart ||
        bs?.isLatestTurn !== as?.isLatestTurn ||
        bs?.isRootLatestTurn !== as?.isRootLatestTurn ||
        bs?.turnPrompt !== as?.turnPrompt ||
        bs?.rootTurnPrompt !== as?.rootTurnPrompt
      ) {
        return false;
      }
    }
  }

  // 4. 比对 10 通道上下文窗口构成及近期步骤明细
  const pCtx = pAct?.context;
  const nCtx = nAct?.context;
  if (pCtx?.totalTokens !== nCtx?.totalTokens) return false;
  if (pCtx?.compactionLimitTokens !== nCtx?.compactionLimitTokens) return false;
  if (pCtx?.limitTokens !== nCtx?.limitTokens) return false;
  if (pCtx?.messagesTokens !== nCtx?.messagesTokens) return false;
  if (pCtx?.assistantTokens !== nCtx?.assistantTokens) return false;
  if (pCtx?.toolResultsTokens !== nCtx?.toolResultsTokens) return false;
  if (pCtx?.userInputTokens !== nCtx?.userInputTokens) return false;
  if (pCtx?.subagentTokens !== nCtx?.subagentTokens) return false;
  if (pCtx?.checkpointTokens !== nCtx?.checkpointTokens) return false;
  if (pCtx?.systemToolsTokens !== nCtx?.systemToolsTokens) return false;
  if (pCtx?.mcpToolsTokens !== nCtx?.mcpToolsTokens) return false;
  if (pCtx?.skillsTokens !== nCtx?.skillsTokens) return false;
  if (pCtx?.systemPromptTokens !== nCtx?.systemPromptTokens) return false;
  if (pCtx?.userRulesTokens !== nCtx?.userRulesTokens) return false;
  if (!sameChannelDetails(pCtx?.channelDetails, nCtx?.channelDetails)) return false;
  if ((pAct?.recentSteps?.length || 0) !== (nAct?.recentSteps?.length || 0)) return false;
  for (let i = 0; pAct?.recentSteps !== nAct?.recentSteps && i < (pAct?.recentSteps?.length || 0); i++) {
    const before = pAct.recentSteps[i], after = nAct.recentSteps[i];
    if (
      before.stepIndex !== after.stepIndex ||
      before.createdAtMs !== after.createdAtMs ||
      before.totalDurationSec !== after.totalDurationSec ||
      before.streamDurationSec !== after.streamDurationSec ||
      before.nativeStreamSec !== after.nativeStreamSec ||
      before.thinkingDurationSec !== after.thinkingDurationSec ||
      Boolean(before.hasToolCalls) !== Boolean(after.hasToolCalls) ||
      before.modelKey !== after.modelKey ||
      before.modelShort !== after.modelShort ||
      before.modelLabel !== after.modelLabel ||
      before.modelUpstream !== after.modelUpstream ||
      before.responseModel !== after.responseModel ||
      before.modelSource !== after.modelSource ||
      before.costUsd !== after.costUsd ||
      before.tokPerSec !== after.tokPerSec ||
      before.streamTokPerSec !== after.streamTokPerSec ||
      before.streamSpeedReason !== after.streamSpeedReason ||
      Boolean(before.streamBufferedHint) !== Boolean(after.streamBufferedHint) ||
      before.ttftSec !== after.ttftSec ||
      before.outputTokens !== after.outputTokens ||
      before.thinkingTokens !== after.thinkingTokens ||
      before.responseTokens !== after.responseTokens ||
      before.inputTokens !== after.inputTokens ||
      before.cacheReadTokens !== after.cacheReadTokens ||
      before.contextTokens !== after.contextTokens ||
      before.cacheHitPct !== after.cacheHitPct ||
      before.selectedSpeedReason !== after.selectedSpeedReason ||
      before.anomalySig !== after.anomalySig ||
      before.safetyReviewSig !== after.safetyReviewSig ||
      before.cacheDiagnosisSig !== after.cacheDiagnosisSig ||
      before.turnIndex !== after.turnIndex ||
      before.rootTurnIndex !== after.rootTurnIndex ||
      before.isTurnStart !== after.isTurnStart ||
      before.isRootTurnStart !== after.isRootTurnStart ||
      before.isLatestTurn !== after.isLatestTurn ||
      before.isRootLatestTurn !== after.isRootLatestTurn ||
      before.turnPrompt !== after.turnPrompt ||
      before.rootTurnPrompt !== after.rootTurnPrompt
    ) {
      return false;
    }
  }
  const pSpark = pAct?.sparklineSteps;
  const nSpark = nAct?.sparklineSteps;
  if ((pSpark?.length || 0) !== (nSpark?.length || 0)) return false;
  for (let i = 0; pSpark !== nSpark && i < (pSpark?.length || 0); i += 1) {
    const bs = pSpark[i];
    const as = nSpark[i];
    if (
      bs?.tokPerSec !== as?.tokPerSec ||
      bs?.streamTokPerSec !== as?.streamTokPerSec ||
      bs?.ttftSec !== as?.ttftSec ||
      bs?.costUsd !== as?.costUsd ||
      bs?.cacheHitPct !== as?.cacheHitPct ||
      bs?.contextTokens !== as?.contextTokens ||
      bs?.inputTokens !== as?.inputTokens ||
      bs?.cacheReadTokens !== as?.cacheReadTokens ||
      bs?.outputTokens !== as?.outputTokens
    ) {
      return false;
    }
  }

  // 5. 比对消费统计所选时间区间、当前会话累计消费和账号全局累计消费
  const pRange = prev.consumption?.selectedRange;
  const nRange = next.consumption?.selectedRange;
  if (pRange?.key !== nRange?.key) return false;
  if ((pRange?.pool || 'all') !== (nRange?.pool || 'all')) return false;
  if ((pRange?.label || '') !== (nRange?.label || '')) return false;
  if (Boolean(pRange?.isFallbackWeek) !== Boolean(nRange?.isFallbackWeek)) return false;
  if (nRange?.key === 'custom' || nRange?.key === 'cycle') {
    if (pRange?.startMs !== nRange?.startMs || pRange?.endMs !== nRange?.endMs) return false;
  }

  const pCons = prev.consumption?.session;
  const nCons = next.consumption?.session;
  if (pCons?.totalTokens !== nCons?.totalTokens) return false;
  if (pCons?.costUsd !== nCons?.costUsd) return false;
  if (pCons?.unpricedCalls !== nCons?.unpricedCalls) return false;

  const pAcct = prev.consumption?.account;
  const nAcct = next.consumption?.account;
  if (pAcct?.totalTokens !== nAcct?.totalTokens) return false;
  if (pAcct?.inputTokens !== nAcct?.inputTokens) return false;
  if (pAcct?.cacheReadTokens !== nAcct?.cacheReadTokens) return false;
  if (pAcct?.outputTokens !== nAcct?.outputTokens) return false;
  if (pAcct?.calls !== nAcct?.calls) return false;
  if (pAcct?.costUsd !== nAcct?.costUsd) return false;
  if (pAcct?.savedCostUsd !== nAcct?.savedCostUsd) return false;
  if (pAcct?.cacheHitPct !== nAcct?.cacheHitPct) return false;
  if (pAcct?.unpricedCalls !== nAcct?.unpricedCalls) return false;

  // 6. 比对历史趋势时间分桶序列与年度分月序列
  const areModelSlicesEqual = (pList, nList) => {
    if (pList === nList) return true;
    const a = pList || [];
    const b = nList || [];
    if (a.length !== b.length) return false;
    for (let k = 0; k < a.length; k++) {
      const pKeys = Array.isArray(a[k]?.modelKeys) ? a[k].modelKeys.join(',') : '';
      const nKeys = Array.isArray(b[k]?.modelKeys) ? b[k].modelKeys.join(',') : '';
      if (
        a[k]?.label !== b[k]?.label ||
        a[k]?.shortName !== b[k]?.shortName ||
        a[k]?.upstreamName !== b[k]?.upstreamName ||
        (a[k]?.modelKey || '') !== (b[k]?.modelKey || '') ||
        pKeys !== nKeys ||
        a[k]?.costUsd !== b[k]?.costUsd ||
        a[k]?.unpricedCalls !== b[k]?.unpricedCalls ||
        a[k]?.totalTokens !== b[k]?.totalTokens ||
        a[k]?.inputTokens !== b[k]?.inputTokens ||
        a[k]?.cacheReadTokens !== b[k]?.cacheReadTokens ||
        a[k]?.thinkingTokens !== b[k]?.thinkingTokens ||
        a[k]?.responseTokens !== b[k]?.responseTokens ||
        a[k]?.calls !== b[k]?.calls ||
        (a[k]?.avgTokPerSec ?? null) !== (b[k]?.avgTokPerSec ?? null) ||
        (a[k]?.avgTtftSec ?? null) !== (b[k]?.avgTtftSec ?? null) ||
        (a[k]?.cacheHitPct ?? null) !== (b[k]?.cacheHitPct ?? null) ||
        Boolean(a[k]?.isSafetyMonitor) !== Boolean(b[k]?.isSafetyMonitor) ||
        Number(a[k]?.safetyBlockedMs || 0) !== Number(b[k]?.safetyBlockedMs || 0) ||
        Number(a[k]?.estInputTokensUpper || 0) !== Number(b[k]?.estInputTokensUpper || 0) ||
        Number(a[k]?.estOutputTokensUpper || 0) !== Number(b[k]?.estOutputTokensUpper || 0) ||
        Number(a[k]?.anomalyCount || 0) !== Number(b[k]?.anomalyCount || 0) ||
        Number(a[k]?.anomalySteps || 0) !== Number(b[k]?.anomalySteps || 0)
      ) {
        return false;
      }
    }
    return true;
  };

  const pTrend = prev.consumption?.trendSeries || [];
  const nTrend = next.consumption?.trendSeries || [];
  if (pTrend !== nTrend) {
    if (pTrend.length !== nTrend.length) return false;
    for (let i = 0; i < pTrend.length; i++) {
      if (
        pTrend[i]?.tokens !== nTrend[i]?.tokens ||
        pTrend[i]?.inputTokens !== nTrend[i]?.inputTokens ||
        pTrend[i]?.cacheReadTokens !== nTrend[i]?.cacheReadTokens ||
        pTrend[i]?.thinkingTokens !== nTrend[i]?.thinkingTokens ||
        pTrend[i]?.responseTokens !== nTrend[i]?.responseTokens ||
        pTrend[i]?.calls !== nTrend[i]?.calls ||
        pTrend[i]?.granularity !== nTrend[i]?.granularity ||
        pTrend[i]?.stepMinutes !== nTrend[i]?.stepMinutes ||
        pTrend[i]?.label !== nTrend[i]?.label ||
        pTrend[i]?.fullLabel !== nTrend[i]?.fullLabel ||
        !areModelSlicesEqual(pTrend[i]?.models, nTrend[i]?.models)
      ) {
        return false;
      }
    }
  }
  if (prev.consumption?.monthlyYear !== next.consumption?.monthlyYear) return false;

  const pMonthly = prev.consumption?.monthlySeries || [];
  const nMonthly = next.consumption?.monthlySeries || [];
  if (pMonthly !== nMonthly) {
    if (pMonthly.length !== nMonthly.length) return false;
    for (let i = 0; i < pMonthly.length; i++) {
      if (
        pMonthly[i]?.totalTokens !== nMonthly[i]?.totalTokens ||
        pMonthly[i]?.costUsd !== nMonthly[i]?.costUsd ||
        pMonthly[i]?.calls !== nMonthly[i]?.calls ||
        !areModelSlicesEqual(pMonthly[i]?.models, nMonthly[i]?.models)
      ) {
        return false;
      }
    }
  }

  // 7. 比对按模型汇总明细与数据来源汇总明细
  if (!areModelSlicesEqual(pAct?.modelBreakdown, nAct?.modelBreakdown)) {
    return false;
  }
  if (!areModelSlicesEqual(prev.modelBreakdown, next.modelBreakdown)) {
    return false;
  }

  const pSources = prev.consumption?.sourcesBreakdown || [];
  const nSources = next.consumption?.sourcesBreakdown || [];
  if (pSources !== nSources) {
    if (pSources.length !== nSources.length) return false;
    for (let i = 0; i < pSources.length; i++) {
      if (
        pSources[i]?.name !== nSources[i]?.name ||
        pSources[i]?.costUsd !== nSources[i]?.costUsd ||
        pSources[i]?.unpricedCalls !== nSources[i]?.unpricedCalls ||
        pSources[i]?.totalTokens !== nSources[i]?.totalTokens ||
        pSources[i]?.calls !== nSources[i]?.calls ||
        !areModelSlicesEqual(pSources[i]?.models, nSources[i]?.models)
      ) {
        return false;
      }
    }
  }

  const pTopConvs = prev.consumption?.topConversations || [];
  const nTopConvs = next.consumption?.topConversations || [];
  if (pTopConvs !== nTopConvs) {
    if (pTopConvs.length !== nTopConvs.length) return false;
    for (let i = 0; i < pTopConvs.length; i++) {
      if (
        pTopConvs[i]?.cascadeId !== nTopConvs[i]?.cascadeId ||
        pTopConvs[i]?.title !== nTopConvs[i]?.title ||
        pTopConvs[i]?.totalTokens !== nTopConvs[i]?.totalTokens ||
        pTopConvs[i]?.costUsd !== nTopConvs[i]?.costUsd ||
        pTopConvs[i]?.calls !== nTopConvs[i]?.calls ||
        !areModelSlicesEqual(pTopConvs[i]?.models, nTopConvs[i]?.models)
      ) {
        return false;
      }
    }
  }

  const pTopWs = prev.consumption?.topWorkspaces || [];
  const nTopWs = next.consumption?.topWorkspaces || [];
  if (pTopWs !== nTopWs) {
    if (pTopWs.length !== nTopWs.length) return false;
    for (let i = 0; i < pTopWs.length; i++) {
      if (
        pTopWs[i]?.workspaceKey !== nTopWs[i]?.workspaceKey ||
        pTopWs[i]?.label !== nTopWs[i]?.label ||
        pTopWs[i]?.sessionCount !== nTopWs[i]?.sessionCount ||
        pTopWs[i]?.totalTokens !== nTopWs[i]?.totalTokens ||
        pTopWs[i]?.costUsd !== nTopWs[i]?.costUsd ||
        pTopWs[i]?.calls !== nTopWs[i]?.calls ||
        !areModelSlicesEqual(pTopWs[i]?.models, nTopWs[i]?.models)
      ) {
        return false;
      }
    }
  }

  const pCong = prev.consumption?.modelCongestion || [];
  const nCong = next.consumption?.modelCongestion || [];
  if (pCong.length !== nCong.length) return false;
  for (let i = 0; pCong !== nCong && i < pCong.length; i++) {
    const a = pCong[i];
    const b = nCong[i];
    if (
      a?.label !== b?.label ||
      a?.baseLabel !== b?.baseLabel ||
      a?.shortName !== b?.shortName ||
      a?.upstreamName !== b?.upstreamName ||
      a?.modelKey !== b?.modelKey ||
      a?.calls !== b?.calls ||
      (a?.baselineTtftSec ?? null) !== (b?.baselineTtftSec ?? null) ||
      (a?.baselineP90TtftSec ?? null) !== (b?.baselineP90TtftSec ?? null) ||
      Number(a?.baselineSamples || 0) !== Number(b?.baselineSamples || 0) ||
      Number(a?.rateLimitCount || 0) !== Number(b?.rateLimitCount || 0) ||
      Number(a?.severeAnomalyCount || 0) !== Number(b?.severeAnomalyCount || 0)
    ) {
      return false;
    }
    const ah = Array.isArray(a?.hourly) ? a.hourly : [];
    const bh = Array.isArray(b?.hourly) ? b.hourly : [];
    if (ah.length !== bh.length) return false;
    for (let j = 0; ah !== bh && j < ah.length; j++) {
      const ha = ah[j];
      const hb = bh[j];
      if (
        ha?.hour !== hb?.hour ||
        ha?.calls !== hb?.calls ||
        Number(ha?.ttftSamples || 0) !== Number(hb?.ttftSamples || 0) ||
        (ha?.p50TtftSec ?? null) !== (hb?.p50TtftSec ?? null) ||
        (ha?.p90TtftSec ?? null) !== (hb?.p90TtftSec ?? null) ||
        (ha?.avgTtftSec ?? null) !== (hb?.avgTtftSec ?? null) ||
        (ha?.avgTps ?? null) !== (hb?.avgTps ?? null) ||
        Number(ha?.rateLimitCount || 0) !== Number(hb?.rateLimitCount || 0) ||
        Number(ha?.severeAnomalyCount || 0) !== Number(hb?.severeAnomalyCount || 0) ||
        (ha?.congestionScore ?? null) !== (hb?.congestionScore ?? null)
      ) {
        return false;
      }
    }
  }

  // 8. 比对账号订阅档位与动态多配额池
  if (
    prev.account?.email !== next.account?.email ||
    prev.account?.name !== next.account?.name ||
    prev.account?.status !== next.account?.status ||
    prev.account?.tierId !== next.account?.tierId ||
    prev.account?.tierName !== next.account?.tierName ||
    prev.account?.tierMultiplier !== next.account?.tierMultiplier ||
    prev.account?.planName !== next.account?.planName ||
    prev.account?.aiCredits !== next.account?.aiCredits
  ) {
    return false;
  }

  if (
    prev.quotas?.meta?.refreshFailed !== next.quotas?.meta?.refreshFailed ||
    prev.quotas?.meta?.isStale !== next.quotas?.meta?.isStale
  ) {
    return false;
  }

  const pQuot = prev.quotas?.activePool;
  const nQuot = next.quotas?.activePool;
  if (pQuot?.family !== nQuot?.family) return false;
  if (pQuot?.usedPct !== nQuot?.usedPct) return false;
  if (pQuot?.remainingPct !== nQuot?.remainingPct) return false;
  if (pQuot?.weeklyUsedPct !== nQuot?.weeklyUsedPct) return false;
  if (pQuot?.weeklyRemainingPct !== nQuot?.weeklyRemainingPct) return false;
  if (prev.quotas?.weekly?.usedPct !== next.quotas?.weekly?.usedPct) return false;
  if (prev.quotas?.weekly?.remainingPct !== next.quotas?.weekly?.remainingPct) return false;
  if (prev.quotas?.weekly?.tokens !== next.quotas?.weekly?.tokens) return false;
  if (prev.quotas?.weekly?.costUsd !== next.quotas?.weekly?.costUsd) return false;
  if (prev.quotas?.weekly?.calls !== next.quotas?.weekly?.calls) return false;
  if (prev.quotas?.weekly?.unpricedCalls !== next.quotas?.weekly?.unpricedCalls) return false;
  if (prev.quotas?.weekly?.resetTime !== next.quotas?.weekly?.resetTime) return false;

  const pPools = prev.quotas?.pools || [];
  const nPools = next.quotas?.pools || [];
  if (pPools.length !== nPools.length) return false;
  for (let i = 0; i < pPools.length; i++) {
    if (
      pPools[i]?.poolKey !== nPools[i]?.poolKey ||
      pPools[i]?.poolLabel !== nPools[i]?.poolLabel ||
      pPools[i]?.usedPct !== nPools[i]?.usedPct ||
      pPools[i]?.remainingPct !== nPools[i]?.remainingPct ||
      pPools[i]?.reservedPct !== nPools[i]?.reservedPct ||
      pPools[i]?.reservedLeaseCount !== nPools[i]?.reservedLeaseCount ||
      pPools[i]?.externalUsedPct !== nPools[i]?.externalUsedPct ||
      pPools[i]?.resetTime !== nPools[i]?.resetTime ||
      pPools[i]?.weeklyUsedPct !== nPools[i]?.weeklyUsedPct ||
      pPools[i]?.weeklyRemainingPct !== nPools[i]?.weeklyRemainingPct ||
      pPools[i]?.weeklyReservedPct !== nPools[i]?.weeklyReservedPct ||
      pPools[i]?.weeklyReservedLeaseCount !== nPools[i]?.weeklyReservedLeaseCount ||
      pPools[i]?.weeklyExternalUsedPct !== nPools[i]?.weeklyExternalUsedPct ||
      pPools[i]?.weeklyResetTime !== nPools[i]?.weeklyResetTime ||
      pPools[i]?.cycle5h?.tokens !== nPools[i]?.cycle5h?.tokens ||
      pPools[i]?.cycle5h?.costUsd !== nPools[i]?.cycle5h?.costUsd ||
      pPools[i]?.cycle5h?.calls !== nPools[i]?.cycle5h?.calls ||
      pPools[i]?.cycleWeekly?.tokens !== nPools[i]?.cycleWeekly?.tokens ||
      pPools[i]?.cycleWeekly?.costUsd !== nPools[i]?.cycleWeekly?.costUsd ||
      pPools[i]?.cycleWeekly?.calls !== nPools[i]?.cycleWeekly?.calls ||
      JSON.stringify(pPools[i]?.rateEstimate || null) !==
        JSON.stringify(nPools[i]?.rateEstimate || null)
    ) {
      return false;
    }
  }
  if (
    JSON.stringify(prev.quotas?.weeklyCapacityEstimate || null) !==
    JSON.stringify(next.quotas?.weeklyCapacityEstimate || null)
  ) {
    return false;
  }
  if (
    JSON.stringify(prev.quotas?.externalChannels || null) !==
    JSON.stringify(next.quotas?.externalChannels || null)
  ) {
    return false;
  }

  const pConvs = prev.conversations || [];
  const nConvs = next.conversations || [];
  if (pConvs !== nConvs) {
    if (pConvs.length !== nConvs.length) return false;
    for (let i = 0; i < pConvs.length; i++) {
      if (
        pConvs[i]?.cascadeId !== nConvs[i]?.cascadeId ||
        pConvs[i]?.title !== nConvs[i]?.title ||
        pConvs[i]?.status !== nConvs[i]?.status ||
        pConvs[i]?.stepCount !== nConvs[i]?.stepCount ||
        pConvs[i]?.subagentCount !== nConvs[i]?.subagentCount ||
        (pConvs[i]?.swarmCount || 0) !== (nConvs[i]?.swarmCount || 0) ||
        (pConvs[i]?.swarmTitle || '') !== (nConvs[i]?.swarmTitle || '') ||
        (pConvs[i]?.workspaceName || '') !== (nConvs[i]?.workspaceName || '') ||
        pConvs[i]?.totalStepCount !== nConvs[i]?.totalStepCount
      ) {
        return false;
      }
    }
  }

  const pRunning = prev.runningConversations || [];
  const nRunning = next.runningConversations || [];
  if (pRunning.length !== nRunning.length) return false;
  for (let i = 0; i < pRunning.length; i++) {
    const pr = pRunning[i];
    const nr = nRunning[i];
    if (
      pr?.cascadeId !== nr?.cascadeId ||
      pr?.title !== nr?.title ||
      pr?.isCurrentSelected !== nr?.isCurrentSelected ||
      pr?.isMainRunning !== nr?.isMainRunning ||
      pr?.subagentCount !== nr?.subagentCount ||
      (pr?.swarmCount || 0) !== (nr?.swarmCount || 0) ||
      pr?.runningSubagentCount !== nr?.runningSubagentCount ||
      (pr?.runningSwarmCount || 0) !== (nr?.runningSwarmCount || 0) ||
      pr?.latestTokPerSec !== nr?.latestTokPerSec ||
      pr?.contextUsedPct !== nr?.contextUsedPct ||
      pr?.mainActivity?.signature !== nr?.mainActivity?.signature ||
      pr?.mainActivity?.startedAtMs !== nr?.mainActivity?.startedAtMs ||
      getTaskStepsSignature(pr?.mainActivity?.taskSteps) !==
        getTaskStepsSignature(nr?.mainActivity?.taskSteps)
    ) {
      return false;
    }
    const pSubs = pr?.subagents || [];
    const nSubs = nr?.subagents || [];
    if (pSubs.length !== nSubs.length) return false;
    for (let j = 0; j < pSubs.length; j++) {
      if (
        pSubs[j]?.cascadeId !== nSubs[j]?.cascadeId ||
        pSubs[j]?.agentKind !== nSubs[j]?.agentKind ||
        (pSubs[j]?.swarmState || '') !== (nSubs[j]?.swarmState || '') ||
        pSubs[j]?.role !== nSubs[j]?.role ||
        pSubs[j]?.isRunning !== nSubs[j]?.isRunning ||
        pSubs[j]?.stepCount !== nSubs[j]?.stepCount ||
        pSubs[j]?.contextUsedPct !== nSubs[j]?.contextUsedPct ||
        pSubs[j]?.liveActivity?.signature !== nSubs[j]?.liveActivity?.signature ||
        pSubs[j]?.liveActivity?.startedAtMs !== nSubs[j]?.liveActivity?.startedAtMs ||
        getTaskStepsSignature(pSubs[j]?.liveActivity?.taskSteps) !==
          getTaskStepsSignature(nSubs[j]?.liveActivity?.taskSteps)
      ) {
        return false;
      }
    }
  }

  return true;
}
export function applyConversationSliceToTelemetry(baseTelemetry, slice) {
  if (!baseTelemetry || !slice?.activeConversation) return baseTelemetry;
  const activeCidLower = String(slice.activeConversation.cascadeId || '').toLowerCase();
  const prevQuotas = baseTelemetry.quotas || {};
  const nextQuotas =
    slice.activePool || slice.weekly
      ? {
          ...prevQuotas,
          ...(slice.activePool ? { activePool: slice.activePool } : {}),
          ...(slice.weekly ? { weekly: slice.weekly } : {}),
        }
      : prevQuotas;

  const prevCons = baseTelemetry.consumption || {};
  let nextPresets = prevCons.presets;
  if (slice.sessionPresets && prevCons.presets && typeof prevCons.presets === 'object') {
    nextPresets = { ...prevCons.presets };
    for (const [k, sBucket] of Object.entries(slice.sessionPresets)) {
      if (sBucket && nextPresets[k]) {
        nextPresets[k] = { ...nextPresets[k], session: sBucket };
      }
    }
  }
  const nextCons =
    slice.sessionConsumption || slice.sessionPresets || nextPresets !== prevCons.presets
      ? {
          ...prevCons,
          ...(slice.sessionConsumption ? { session: slice.sessionConsumption } : {}),
          ...(slice.sessionPresets ? { sessionPresets: slice.sessionPresets } : {}),
          ...(nextPresets !== prevCons.presets ? { presets: nextPresets } : {}),
        }
      : prevCons;

  const prevRunning = Array.isArray(baseTelemetry.runningConversations)
    ? baseTelemetry.runningConversations
    : null;
  let nextRunning = prevRunning;
  if (prevRunning && prevRunning.length > 0 && activeCidLower) {
    let anyChanged = false;
    const mapped = prevRunning.map((item) => {
      const shouldSelect = String(item?.cascadeId || '').toLowerCase() === activeCidLower;
      if (Boolean(item?.isCurrentSelected) === shouldSelect) return item;
      anyChanged = true;
      return { ...item, isCurrentSelected: shouldSelect };
    });
    if (anyChanged) nextRunning = mapped;
  }

  return {
    ...baseTelemetry,
    ...(slice.stepRevision ? { stepRevision: slice.stepRevision } : {}),
    ...(slice.stepsOmitted !== undefined ? { stepsOmitted: Boolean(slice.stepsOmitted) } : {}),
    activeConversation: slice.activeConversation,
    quotas: nextQuotas,
    consumption: nextCons,
    ...(nextRunning ? { runningConversations: nextRunning } : {}),
  };
}
export function applyCachedConsumptionSlice(baseTelemetry, cachedEntry, targetRevision = 0) {
  if (!baseTelemetry || !cachedEntry) return baseTelemetry;
  const prevCons = baseTelemetry.consumption || {};
  const sameConversation = (baseTelemetry.activeConversation?.cascadeId || '') === cachedEntry.conversationId;
  const session = sameConversation
    ? cachedEntry.session
    : prevCons.sessionPresets?.[cachedEntry.selectedRange?.key] ?? prevCons.presets?.[cachedEntry.selectedRange?.key]?.session;
  return {
    ...baseTelemetry,
    consumption: {
      ...prevCons,
      ...(targetRevision > 0 ? { revision: targetRevision } : {}),
      selectedRange: cachedEntry.selectedRange,
      session: session ?? prevCons.session,
      account: cachedEntry.account ?? prevCons.account,
      trendSeries: cachedEntry.trendSeries,
      sourcesBreakdown: cachedEntry.sourcesBreakdown,
      topConversations: Array.isArray(cachedEntry.topConversations)
        ? cachedEntry.topConversations
        : [],
      topWorkspaces: Array.isArray(cachedEntry.topWorkspaces) ? cachedEntry.topWorkspaces : [],
      modelCongestion: Array.isArray(cachedEntry.modelCongestion)
        ? cachedEntry.modelCongestion
        : [],
      ...(cachedEntry.safetyRange !== undefined
        ? { safetyRange: cachedEntry.safetyRange }
        : prevCons.safetyRange !== undefined
          ? { safetyRange: prevCons.safetyRange }
          : {}),
    },
    modelBreakdown: cachedEntry.modelBreakdown,
  };
}
export function readDisplaySteps(payload) {
  const active = payload?.activeConversation;
  if (!payload?.stepRevision || !Array.isArray(active?.recentSteps)) return null;
  return {
    revision: payload.stepRevision,
    recentSteps: active.recentSteps,
    agentSteps: active.agents.map((agent) => agent.recentSteps === active.recentSteps
      ? undefined
      : agent.recentSteps),
  };
}
