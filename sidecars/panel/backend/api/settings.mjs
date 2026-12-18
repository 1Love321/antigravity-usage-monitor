/** @fileoverview 偏好、上下文、启动配置、CLI、多语言动作和独立端口监听器。 */

import { resolveConsumptionComputeFlags } from '../../shared/settings-normalization.mjs';
import { SETTINGS_FILE, detectRemoteHostEnvironment } from '../core/environment.mjs';
import {
  buildEndpointErrorResponse,
  resolveActionEndpoint,
  stripEndpointField,
  trackEndpointRequestEnd,
  trackEndpointRequestStart,
} from '../upstream/endpoints.mjs';
import { callLsRpc, getContextModelCatalog } from '../upstream/rpc.mjs';
import {
  clearPromptCacheAutoCompactTimers,
  clearPromptCacheDesktopAlerts,
} from './telemetry.mjs';
import { isPromptCacheAutoCompactActive } from '../../shared/settings-normalization.mjs';
import { clearTelemetryBuilderMemo, inFlightRequests } from '../telemetry/service.mjs';
import {
  collectHostI18nUntranslatedFromActiveTargets,
  getDefaultWindowBridgeStatus,
  notifyHostI18nChanged,
  notifyModelContextWindowsChanged,
  notifyOverlaySettingsChanged,
  notifyWindowOverlaySetting,
} from '../bridge/controller.mjs';
import {
  createDefaultSettingsObject,
  getContextWindowGroups,
  getContextWindowModels,
  hasActiveComposerZoneItems,
  hasActiveTopbarZoneItems,
  isAccountSwitchFeatureActive,
  isContextWindowFeatureActive,
  isDeveloperExperimentFeatureActive,
  isContextWindowOption,
  isContextWindowSettingId,
  normalizeFullSettings,
  normalizeMetricCardStyle,
  normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix,
  normalizeModelHideVendorPrefix,
  normalizeModelPlaceholderCodeMode,
  normalizeModernUi,
  normalizePluginUpdateMode,
  normalizeTopbarMultiSessionMode,
  normalizeVsCodeMountMode,
  normalizeWindowMountMode,
  resolveContextWindowOption,
} from '../settings/schema.mjs';
import {
  createMacOsLaunchWrapper,
  inspectMacOsLaunchWrapperStatus,
  removeMacOsLaunchWrapper,
} from '../launcher/posix.mjs';
import { ensureCliStatusLineConfigured, getCliStatusLineRuntimeStatus } from '../cli/install.mjs';
import { ensureCliUsageHookConfigured } from '../cli/usage-hook-config.mjs';
import { detectCurrentHostProduct } from '../launcher/common.mjs';
import { ensureDesktopLaunchEntriesConfigured, triggerDesktopHostRelaunch } from '../launcher/configure.mjs';
import { ensureIdeRemoteDebuggingArgv } from '../launcher/ide-argv.mjs';
import { handleHostI18nGetRequest, handleHostI18nPostAction } from '../host-i18n/service.mjs';
import { isPlainObject } from '../core/http-helpers.mjs';
import { loadSettings } from '../settings/store.mjs';
import { invalidateDefaultCloudCodeProxyUpstreamCache } from '../bridge/cloudcode-proxy.mjs';
import { clearOsSystemProxyCache } from '../proxy/system-proxy.mjs';
import { resolveDevToolsPortCandidates } from '../bridge/targets.mjs';
import { saveJson } from '../storage/cache/json-files.mjs';

let standalonePortListener = null;

export function setStandalonePortListener(listener) {
  standalonePortListener = typeof listener === 'function' ? listener : null;
}


function sanitizePositiveSettingNumber(val, fallback) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function executeSettingsAction(data) {
  const current = loadSettings();
  const payload = isPlainObject(data) ? stripEndpointField(data) : {};
  const nextPluginUpdateMode =
    payload.pluginUpdateMode !== undefined
      ? normalizePluginUpdateMode(payload.pluginUpdateMode)
      : typeof payload.autoUpdatePlugin === 'boolean'
        ? payload.autoUpdatePlugin
          ? 'auto'
          : 'manual'
        : normalizePluginUpdateMode(current.pluginUpdateMode, current.autoUpdatePlugin);
  const nextWindowMountMode =
    payload.windowMountMode !== undefined
      ? normalizeWindowMountMode(payload.windowMountMode)
      : typeof payload.enableWindowOverlay === 'boolean'
        ? payload.enableWindowOverlay
          ? current.windowMountMode === 'composer'
            ? 'composer'
            : 'dual'
          : 'sidebar'
        : normalizeWindowMountMode(current.windowMountMode, current.enableWindowOverlay);
  const nextVsCodeMountMode =
    payload.vsCodeMountMode !== undefined
      ? normalizeVsCodeMountMode(payload.vsCodeMountMode)
      : normalizeVsCodeMountMode(current.vsCodeMountMode);
  let nextModelDisplayMode =
    payload.modelDisplayMode !== undefined
      ? normalizeModelDisplayMode(payload.modelDisplayMode)
      : typeof payload.showUpstreamModel === 'boolean'
        ? payload.showUpstreamModel
          ? 'upstream'
          : 'label'
        : normalizeModelDisplayMode(current.modelDisplayMode, current.showUpstreamModel);
  let nextModelHideVendorPrefix =
    payload.modelHideVendorPrefix !== undefined
      ? normalizeModelHideVendorPrefix(payload.modelHideVendorPrefix)
      : payload.modelDisplayMode !== undefined
        ? nextModelDisplayMode === 'upstream_compact'
          ? true
          : current.modelDisplayMode === 'upstream_compact' && nextModelDisplayMode === 'upstream'
            ? false
            : normalizeModelHideVendorPrefix(current.modelHideVendorPrefix, current.modelDisplayMode)
        : normalizeModelHideVendorPrefix(current.modelHideVendorPrefix, current.modelDisplayMode);
  if (
    payload.modelHideVendorPrefix !== undefined &&
    payload.modelDisplayMode === undefined &&
    nextModelDisplayMode === 'upstream_compact' &&
    !nextModelHideVendorPrefix
  ) {
    nextModelDisplayMode = 'upstream';
  }
  const nextModelPlaceholderCodeMode =
    payload.modelPlaceholderCodeMode !== undefined
      ? normalizeModelPlaceholderCodeMode(payload.modelPlaceholderCodeMode)
      : normalizeModelPlaceholderCodeMode(current.modelPlaceholderCodeMode);
  const nextModelHideEffortSuffix =
    payload.modelHideEffortSuffix !== undefined
      ? normalizeModelHideEffortSuffix(payload.modelHideEffortSuffix)
      : normalizeModelHideEffortSuffix(current.modelHideEffortSuffix);
  const nextModernUi = normalizeModernUi(
    payload.modernUi ?? payload.experimentalModernUi ?? current.modernUi
  );
  const nextTopbarMultiSessionMode =
    payload.topbarMultiSessionMode !== undefined
      ? normalizeTopbarMultiSessionMode(
          payload.topbarMultiSessionMode,
          payload.showTopbarMultiSession
        )
      : typeof payload.showTopbarMultiSession === 'boolean'
        ? payload.showTopbarMultiSession
          ? 'show'
          : 'hide'
        : normalizeTopbarMultiSessionMode(
            current.topbarMultiSessionMode,
            current.showTopbarMultiSession
          );
  const legacyOverviewStyleOnly =
    payload.overviewMetricStyle !== undefined &&
    payload.overviewMetricRows === undefined &&
    payload.overviewMetricSizes === undefined &&
    (payload.overviewMetrics === undefined ||
      normalizeMetricCardStyle(payload.overviewMetricStyle) !== current.overviewMetricStyle);
  const legacyHoverStyleOnly =
    payload.hoverMetricStyle !== undefined &&
    payload.hoverMetricRows === undefined &&
    payload.hoverMetricSizes === undefined &&
    (payload.hoverMetrics === undefined ||
      normalizeMetricCardStyle(payload.hoverMetricStyle) !== current.hoverMetricStyle);
  const mergedForNorm = {
    ...current,
    ...payload,
    ...(legacyOverviewStyleOnly
      ? { overviewMetricRows: undefined, overviewMetricSizes: undefined }
      : {}),
    ...(legacyHoverStyleOnly
      ? { hoverMetricRows: undefined, hoverMetricSizes: undefined }
      : {}),
    modernUi: nextModernUi,
    topbarMultiSessionMode: nextTopbarMultiSessionMode,
    showTopbarMultiSession: nextTopbarMultiSessionMode !== 'hide',
    modelContextWindows: current.modelContextWindows,
    weeklyTokenBudget: sanitizePositiveSettingNumber(
      payload.weeklyTokenBudget ?? payload.weeklyTokenLimit,
      current.weeklyTokenBudget
    ),
    weeklyCostBudget: sanitizePositiveSettingNumber(
      payload.weeklyCostBudget,
      current.weeklyCostBudget
    ),
    modelDisplayMode: nextModelDisplayMode,
    modelHideVendorPrefix: nextModelHideVendorPrefix,
    modelPlaceholderCodeMode: nextModelPlaceholderCodeMode,
    modelHideEffortSuffix: nextModelHideEffortSuffix,
    pluginUpdateMode: nextPluginUpdateMode,
    windowMountMode: nextWindowMountMode,
    vsCodeMountMode: nextVsCodeMountMode,
  };
  // 兼容旧调用方直接提交 *RiskAccepted: true（未显式携带子入口开关）的场景
  if (
    payload.riskyAccountEnabled === undefined &&
    payload.accountSwitchRiskAccepted === true &&
    mergedForNorm.riskyFeaturesEnabled !== false
  ) {
    mergedForNorm.riskyAccountEnabled = true;
  }
  if (
    payload.riskyContextWindowEnabled === undefined &&
    payload.contextWindowRiskAccepted === true &&
    mergedForNorm.riskyFeaturesEnabled !== false
  ) {
    mergedForNorm.riskyContextWindowEnabled = true;
  }
  if (
    payload.riskyAutoCompactEnabled === undefined &&
    payload.promptCacheAutoCompactRiskAccepted === true &&
    mergedForNorm.riskyFeaturesEnabled !== false
  ) {
    mergedForNorm.riskyAutoCompactEnabled = true;
  }
  const updated = normalizeFullSettings(mergedForNorm);
  if (!saveJson(SETTINGS_FILE, updated)) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to persist settings' }),
    };
  }
  const prevMountMode = normalizeWindowMountMode(
    current.windowMountMode,
    current.enableWindowOverlay
  );
  const prevVsCodeMountMode = normalizeVsCodeMountMode(current.vsCodeMountMode);
  const prevAccountActive = isAccountSwitchFeatureActive(current);
  const nextAccountActive = isAccountSwitchFeatureActive(updated);
  const prevContextActive = isContextWindowFeatureActive(current);
  const nextContextActive = isContextWindowFeatureActive(updated);
  const prevDevExpActive = isDeveloperExperimentFeatureActive(current);
  const nextDevExpActive = isDeveloperExperimentFeatureActive(updated);
  const riskyGateChanged =
    prevAccountActive !== nextAccountActive ||
    prevContextActive !== nextContextActive ||
    prevDevExpActive !== nextDevExpActive;
  const devExpOverridesChanged =
    Boolean(updated.developerProxyObserveEnabled) !==
      Boolean(current.developerProxyObserveEnabled) ||
    Boolean(updated.developerProxyBlockTelemetry) !==
      Boolean(current.developerProxyBlockTelemetry) ||
    JSON.stringify(updated.developerExperimentOverrides || {}) !==
      JSON.stringify(current.developerExperimentOverrides || {});
  const contextWindowScopeChanged =
    prevContextActive !== nextContextActive ||
    (updated.contextWindowMainEnabled !== false) !== (current.contextWindowMainEnabled !== false) ||
    (updated.contextWindowSwarmEnabled === true) !== (current.contextWindowSwarmEnabled === true) ||
    prevDevExpActive !== nextDevExpActive ||
    devExpOverridesChanged;
  const bridgeAuxChanged =
    (updated.autoConfigureLaunch !== false) !== (current.autoConfigureLaunch !== false) ||
    (updated.enableRemoteSshTelemetry !== false) !== (current.enableRemoteSshTelemetry !== false);
  const cliConfigChanged =
    (updated.enableCliStatusLine !== false) !== (current.enableCliStatusLine !== false) ||
    (updated.enableCliUsageHook === true) !== (current.enableCliUsageHook === true);
  const networkProxyChanged =
    String(updated.networkProxyMode || 'system') !== String(current.networkProxyMode || 'system') ||
    String(updated.networkProxyUrl || '') !== String(current.networkProxyUrl || '') ||
    String(updated.networkProxyBypass || '') !== String(current.networkProxyBypass || '');
  const consumptionComputeChanged =
    resolveConsumptionComputeFlags(updated).sig !== resolveConsumptionComputeFlags(current).sig;
  const affectsBackendTelemetry =
    updated.weeklyLimitMode !== current.weeklyLimitMode ||
    updated.weeklyTokenBudget !== current.weeklyTokenBudget ||
    updated.weeklyCostBudget !== current.weeklyCostBudget ||
    (updated.detectExternalQuotaUsage === true) !== (current.detectExternalQuotaUsage === true) ||
    consumptionComputeChanged ||
    riskyGateChanged ||
    contextWindowScopeChanged ||
    networkProxyChanged ||
    cliConfigChanged;
  inFlightRequests.clear();
  if (networkProxyChanged || riskyGateChanged) {
    invalidateDefaultCloudCodeProxyUpstreamCache();
  }
  if (affectsBackendTelemetry) {
    clearTelemetryBuilderMemo();
  }
  if (
    updated.promptCacheAlertEnabled !== true ||
    updated.promptCacheDesktopNotify !== true
  ) {
    clearPromptCacheDesktopAlerts();
  }
  if (!isPromptCacheAutoCompactActive(updated)) {
    clearPromptCacheAutoCompactTimers();
  }
  void notifyOverlaySettingsChanged(updated);
  const prevHasComposerZones = hasActiveComposerZoneItems(current);
  const nextHasComposerZones = hasActiveComposerZoneItems(updated);
  const prevHasTopbarZones = hasActiveTopbarZoneItems(current);
  const nextHasTopbarZones = hasActiveTopbarZoneItems(updated);
  if (
    updated.enableWindowOverlay !== (current.enableWindowOverlay !== false) ||
    updated.windowMountMode !== prevMountMode ||
    updated.vsCodeMountMode !== prevVsCodeMountMode ||
    nextHasComposerZones !== prevHasComposerZones ||
    nextHasTopbarZones !== prevHasTopbarZones ||
    bridgeAuxChanged
  ) {
    void notifyWindowOverlaySetting(updated.enableWindowOverlay, { bridgeAuxChanged });
  } else if (contextWindowScopeChanged) {
    void notifyModelContextWindowsChanged();
  }
  if ((updated.enableCliStatusLine !== false) !== (current.enableCliStatusLine !== false)) {
    ensureCliStatusLineConfigured({ enabled: updated.enableCliStatusLine !== false });
  }
  if ((updated.enableCliUsageHook === true) !== (current.enableCliUsageHook === true)) {
    ensureCliUsageHookConfigured({ enabled: updated.enableCliUsageHook === true });
  }
  if (
    typeof standalonePortListener === 'function' &&
    Number(updated.standalonePort || 0) !== Number(current.standalonePort || 0)
  ) {
    try {
      standalonePortListener(Number(updated.standalonePort || 0));
    } catch {
      // 忽略独立端口热重载回调异常
    }
  }
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    updated,
    body: JSON.stringify(updated),
  };
}

export async function executeModelContextWindowAction(data, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const { modelId, option } = data || {};
  const respond = (status, payload) => ({
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  });
  if (opts?.bypassRiskCheck !== true && !isContextWindowFeatureActive(loadSettings())) {
    return respond(403, { error: 'riskNotAccepted' });
  }
  if (!isContextWindowSettingId(modelId) || (option !== null && !isContextWindowOption(option))) {
    return respond(400, { error: 'Invalid model context window' });
  }

  async function loadGroupsForEndpoint(targetEndpoint) {
    const [{ userStatus }, catalog] = await Promise.all([
      callLsRpc('GetUserStatus', {}, 5000, targetEndpoint),
      getContextModelCatalog(targetEndpoint),
    ]);
    const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
    if (!Array.isArray(configs) || configs.length === 0) return null;
    const models = getContextWindowModels(configs, catalog);
    return getContextWindowGroups(models);
  }

  let group;
  let verifiedHostConfigs = false;
  trackEndpointRequestStart(epCtx.endpoint);
  try {
    let groups = null;
    try {
      groups = await loadGroupsForEndpoint(epCtx.endpoint);
    } catch {
      groups = null;
    }
    if (epCtx.isRemote && !groups) {
      // 仅在远端 RPC 异常或未返回模型配置时安全回退本机校验；远端已成功返回时绝不放宽其档位限制
      try {
        groups = await loadGroupsForEndpoint(null);
      } catch {
        groups = null;
      }
    }
    if (Array.isArray(groups)) {
      verifiedHostConfigs = true;
      group = groups.find(({ id }) => id === modelId);
    }
  } finally {
    trackEndpointRequestEnd(epCtx.endpoint);
  }
  if (!verifiedHostConfigs) {
    if (option !== null || modelId.startsWith('model:')) {
      return respond(503, { error: 'Unable to verify the host model configuration' });
    }
  }
  if (option !== null && (!group || resolveContextWindowOption(group, option) === null)) {
    return respond(400, { error: 'This context window is not available for the selected model' });
  }
  const current = loadSettings();
  for (const id of group?.members || []) delete current.modelContextWindows[id];
  if (option === null) {
    delete current.modelContextWindows[modelId];
  } else {
    current.modelContextWindows[modelId] = option;
  }
  if (!saveJson(SETTINGS_FILE, current)) {
    return respond(500, { error: 'Failed to persist model context window' });
  }
  inFlightRequests.clear();
  clearTelemetryBuilderMemo();
  void notifyModelContextWindowsChanged();
  return respond(200, { modelContextWindows: current.modelContextWindows });
}

export function executeResetSettingsAction() {
  const current = loadSettings();
  const updated = createDefaultSettingsObject();
  if (!saveJson(SETTINGS_FILE, updated)) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to reset settings' }),
    };
  }
  inFlightRequests.clear();
  invalidateDefaultCloudCodeProxyUpstreamCache();
  clearOsSystemProxyCache();
  clearTelemetryBuilderMemo();
  clearPromptCacheDesktopAlerts();
  clearPromptCacheAutoCompactTimers();
  const prevMountMode = normalizeWindowMountMode(
    current.windowMountMode,
    current.enableWindowOverlay
  );
  const prevVsCodeMountMode = normalizeVsCodeMountMode(current.vsCodeMountMode);
  const bridgeAuxChanged =
    (updated.autoConfigureLaunch !== false) !== (current.autoConfigureLaunch !== false) ||
    (updated.enableRemoteSshTelemetry !== false) !== (current.enableRemoteSshTelemetry !== false);
  void notifyOverlaySettingsChanged(updated);
  const prevHasComposerZones = hasActiveComposerZoneItems(current);
  const nextHasComposerZones = hasActiveComposerZoneItems(updated);
  const prevHasTopbarZones = hasActiveTopbarZoneItems(current);
  const nextHasTopbarZones = hasActiveTopbarZoneItems(updated);
  if (
    updated.enableWindowOverlay !== (current.enableWindowOverlay !== false) ||
    updated.windowMountMode !== prevMountMode ||
    updated.vsCodeMountMode !== prevVsCodeMountMode ||
    nextHasComposerZones !== prevHasComposerZones ||
    nextHasTopbarZones !== prevHasTopbarZones ||
    bridgeAuxChanged
  ) {
    void notifyWindowOverlaySetting(updated.enableWindowOverlay, { bridgeAuxChanged });
  } else if (
    isContextWindowFeatureActive(current) ||
    Object.keys(current.modelContextWindows).length ||
    current.contextWindowMainEnabled === false ||
    current.contextWindowSwarmEnabled === true
  ) {
    void notifyModelContextWindowsChanged();
  }
  if ((updated.enableCliStatusLine !== false) !== (current.enableCliStatusLine !== false)) {
    ensureCliStatusLineConfigured({ enabled: updated.enableCliStatusLine !== false });
  }
  if ((updated.enableCliUsageHook === true) !== (current.enableCliUsageHook === true)) {
    ensureCliUsageHookConfigured({ enabled: updated.enableCliUsageHook === true });
  }
  if (
    typeof standalonePortListener === 'function' &&
    Number(updated.standalonePort || 0) !== Number(current.standalonePort || 0)
  ) {
    try {
      standalonePortListener(Number(updated.standalonePort || 0));
    } catch {
      // 忽略独立端口热重载回调异常
    }
  }
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    updated,
    body: JSON.stringify(updated),
  };
}

export async function executeBridgeRelaunchAction(data = {}, opts = {}) {
  const payload = isPlainObject(data) ? data : {};
  const action = String(payload.action || 'relaunch').trim().toLowerCase();
  const rawProduct = String(payload.product || 'auto').trim().toLowerCase();
  const env = opts?.env || process.env;
  const platform = opts?.platform || process.platform;
  const bridgeSnap = getDefaultWindowBridgeStatus();
  const remoteHost = detectRemoteHostEnvironment({
    env,
    platform,
    ...(opts?.procVersion !== undefined ? { procVersion: opts.procVersion } : {}),
    ...(typeof opts?.readProcVersion === 'function' ? { readProcVersion: opts.readProcVersion } : {}),
    ...(opts?.execPath !== undefined ? { execPath: opts.execPath } : {}),
  });
  const hasExplicitEnvOverride =
    opts?.env !== undefined ||
    opts?.platform !== undefined ||
    opts?.procVersion !== undefined ||
    typeof opts?.readProcVersion === 'function' ||
    opts?.execPath !== undefined;
  const isRemoteHost = hasExplicitEnvOverride
    ? Boolean(remoteHost.isRemoteHost)
    : Boolean(bridgeSnap?.isRemoteHost || remoteHost.isRemoteHost);
  const isWslRemote = hasExplicitEnvOverride
    ? Boolean(remoteHost.isWslRemote)
    : Boolean(bridgeSnap?.isWslRemote || remoteHost.isWslRemote);
  const remoteKind = isWslRemote
    ? 'wsl'
    : remoteHost.remoteKind || String(bridgeSnap?.remoteKind || '') || (isRemoteHost ? 'ssh' : '');
  if (isRemoteHost) {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        ok: false,
        errorCode: 'unsupported_remote_host',
        isRemoteHost: true,
        isWslRemote,
        remoteKind,
        error: isWslRemote
          ? 'Host relaunch is unavailable inside WSL; manage window mount from the local host'
          : 'Host relaunch is unavailable in a remote SSH environment; manage window mount from the local host',
      }),
    };
  }
  const snapProduct = String(bridgeSnap?.targetProduct || '').trim().toLowerCase();
  const preferredProduct =
    rawProduct === 'ide' || rawProduct === 'desktop'
      ? rawProduct
      : snapProduct === 'ide' || snapProduct === 'desktop'
        ? snapProduct
        : detectCurrentHostProduct() || 'auto';

  if (action === 'create_macos_wrapper') {
    const targetProd = preferredProduct === 'ide' ? 'ide' : 'desktop';
    const created = await createMacOsLaunchWrapper({ product: targetProd });
    const wrapperStatus = inspectMacOsLaunchWrapperStatus();
    clearTelemetryBuilderMemo();
    return {
      status: created.ok ? 200 : Number(created.status || 500),
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        ...created,
        macWrapperExists: Boolean(wrapperStatus.exists),
        macDesktopWrapperExists: Boolean(wrapperStatus.desktopExists),
        macIdeWrapperExists: Boolean(wrapperStatus.ideExists),
        macWrapperPaths: wrapperStatus.paths || [],
      }),
    };
  }

  if (action === 'remove_macos_wrapper') {
    const removeProd =
      rawProduct === 'ide' || rawProduct === 'desktop' ? rawProduct : 'both';
    const removed = removeMacOsLaunchWrapper({ product: removeProd });
    const wrapperStatus = inspectMacOsLaunchWrapperStatus();
    clearTelemetryBuilderMemo();
    return {
      status: removed.ok ? 200 : Number(removed.status || 500),
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        ...removed,
        macWrapperExists: Boolean(wrapperStatus.exists),
        macDesktopWrapperExists: Boolean(wrapperStatus.desktopExists),
        macIdeWrapperExists: Boolean(wrapperStatus.ideExists),
        macWrapperPaths: wrapperStatus.paths || [],
      }),
    };
  }

  if (preferredProduct !== 'desktop') {
    ensureIdeRemoteDebuggingArgv({ enabled: true });
  }
  const launchProduct =
    preferredProduct === 'ide' ? 'ide' : preferredProduct === 'desktop' ? 'desktop' : 'both';
  const launchConfig = await ensureDesktopLaunchEntriesConfigured({
    enabled: true,
    product: launchProduct,
  }).catch(() => null);
  const result = await triggerDesktopHostRelaunch({
    preferredProduct,
    stalePortFiles: resolveDevToolsPortCandidates(),
    readOnlyShortcutPaths: launchConfig?.readOnlyPaths || [],
  });
  return {
    status: result.ok ? 200 : Number(result.status || 500),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeCliStatusLineAction(rawAction) {
  const action = String(rawAction || '').trim();
  if (action !== 'force_install' && action !== 'clear_flags') {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Unsupported CLI statusLine action' }),
    };
  }

  let current = loadSettings();
  if (action === 'force_install' && current.enableCliStatusLine === false) {
    const nextSettings = normalizeFullSettings({
      ...current,
      enableCliStatusLine: true,
    });
    if (saveJson(SETTINGS_FILE, nextSettings)) {
      current = nextSettings;
    }
  }

  const result = ensureCliStatusLineConfigured({
    enabled: true,
    forceReplaceCustom: action === 'force_install',
    preserveManagedFlags: false,
  });
  const cliStatusLine = getCliStatusLineRuntimeStatus();
  const ok = Boolean(result?.updated || result?.alreadyConfigured || cliStatusLine.configured);
  return {
    status: ok ? 200 : 500,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok,
      action,
      result,
      cliStatusLine,
      settings: current,
    }),
  };
}

export async function executeHostI18nGetAction(opts = {}) {
  const result = await handleHostI18nGetRequest({
    bridgeStatus: getDefaultWindowBridgeStatus(),
    ...(opts?.hostI18nManager ? { manager: opts.hostI18nManager } : {}),
  });
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export async function executeHostI18nPostAction(data = {}, opts = {}) {
  const out = await handleHostI18nPostAction(isPlainObject(data) ? data : {}, {
    bridgeStatus: getDefaultWindowBridgeStatus(),
    onChanged: typeof opts?.onHostI18nChanged === 'function' ? opts.onHostI18nChanged : notifyHostI18nChanged,
    collectFromTargets:
      typeof opts?.collectHostI18nUntranslated === 'function'
        ? opts.collectHostI18nUntranslated
        : collectHostI18nUntranslatedFromActiveTargets,
    ...(opts?.hostI18nManager ? { manager: opts.hostI18nManager } : {}),
  });
  return {
    status: Number(out?.status || 200),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(out?.payload || { ok: false, error: 'Invalid host-i18n response' }),
  };
}
