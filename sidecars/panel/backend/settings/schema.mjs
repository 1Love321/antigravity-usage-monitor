/**
 * @fileoverview 用户偏好设置完整 Schema、默认对象工厂与带上下文窗口校验的整表归一化器。
 *
 * 所有跨端通用枚举与单项纯函数归一化规则统一源自 `../shared/settings-normalization.mjs`。
 */

import {
  DEFAULT_DISPLAY_CURRENCY, SUPPORTED_DISPLAY_CURRENCIES, normalizeDisplayCurrency,
  } from '../../shared/currency-catalog.mjs';
import {
  ACCOUNT_AUTO_SWITCH_THRESHOLDS,
  ACCOUNT_QUOTA_REFRESH_MINUTES, BUILT_IN_STRUCTURE_PRESETS, CAPSULE_CLICK_ACTIONS,
  CAPSULE_GRAPHIC_MODES, CAPSULE_HOVER_MODES, CAPSULE_MOUNT_ZONES, CAPSULE_PCT_SLOT_KEYS,
  CAPSULE_ZONE_ITEM_KEYS, CLI_GRAPHIC_MODES, CLI_STATUSLINE_PRESETS, COMPOSER_MOUNT_ZONES,
  CONTEXT_AGENT_MODES, CONTEXT_UI_CHANNEL_KEYS, DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD,
  DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES, DEFAULT_CAPSULE_CLICK_ACTION, DEFAULT_CAPSULE_HOVER_MODE,
  DEFAULT_CLI_STATUSLINE_SLOTS, DEFAULT_COMPOSER_MOUNT_ZONE, DEFAULT_CONTEXT_AGENT_MODE,
  DEFAULT_HOVER_INTERACTIVE, DEFAULT_HOVER_METRICS, DEFAULT_HOVER_METRIC_ROWS,
  DEFAULT_HOVER_METRIC_SIZES, DEFAULT_HOVER_METRIC_STYLE, DEFAULT_HOVER_METRIC_TEXT_MODE,
  DEFAULT_HOVER_MODULES, DEFAULT_HOVER_MODULE_CONFIGS, DEFAULT_HOVER_SYNC_OVERVIEW_METRICS,
  DEFAULT_METRIC_ROWS, DEFAULT_METRIC_TEXT_MODE, DEFAULT_MODEL_PLACEHOLDER_CODE_MODE,
  DEFAULT_MODULE_CONFIGS, DEFAULT_MULTI_SESSION_CAPSULE_STYLE, DEFAULT_NETWORK_PROXY_BYPASS,
  DEFAULT_NETWORK_PROXY_MODE, DEFAULT_OVERVIEW_METRICS, DEFAULT_OVERVIEW_METRIC_ROWS,
  DEFAULT_OVERVIEW_METRIC_SIZES, DEFAULT_OVERVIEW_METRIC_STYLE, DEFAULT_OVERVIEW_METRIC_TEXT_MODE,
  DEFAULT_OVERVIEW_MODULES, DEFAULT_POPOVER_WIDTH, DEFAULT_PROMPT_CACHE_ALERT_ENABLED,
  DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC, DEFAULT_PROMPT_CACHE_AUTO_COMPACT_ENABLED,
  DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT, DEFAULT_PROMPT_CACHE_DESKTOP_NOTIFY,
  DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC, DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT,
  DEFAULT_PROMPT_CACHE_OVERLAY_ALERT, DEFAULT_PROMPT_CACHE_OVERLAY_GLOW,
  DEFAULT_PROMPT_CACHE_WARN_BEFORE_SEC, DEFAULT_QUOTA_DISPLAY_MODE, DEFAULT_QUOTA_PACE_MARKER,
  DEFAULT_QUOTA_RESET_TIME_FORMAT, DEFAULT_STEP_TABLE_COLUMNS, DEFAULT_STEP_TOKEN_COMBO_FORMAT,
  DEFAULT_TOKEN_UNIT_MODE, DEFAULT_TOPBAR_MULTI_SESSION_MODE, DEFAULT_TOPBAR_SLOTS, DEFAULT_VSCODE_MOUNT_MODE,
  DEVELOPER_EXPERIMENT_VALUE_TYPES, FONT_SCALE_KEYS, HOVER_METRIC_STYLES, MAX_CLI_STATUSLINE_SLOTS,
  MAX_CUSTOM_STRUCTURE_PRESETS, MAX_LARGE_METRIC_SLOTS, MAX_OVERVIEW_METRICS, MAX_POPOVER_WIDTH,
  MAX_TOPBAR_SLOTS, METRIC_CARD_SIZES, METRIC_CARD_STYLES, METRIC_GRID_COLS, METRIC_GRID_ROWS,
  METRIC_STAGE_FAMILY_DEFS, METRIC_STAGE_FAMILY_KEYS, METRIC_TEXT_MODES, MIN_CLI_STATUSLINE_SLOTS,
  MIN_POPOVER_WIDTH, MIN_TOPBAR_SLOTS, MODEL_DISPLAY_MODES, MODEL_PLACEHOLDER_CODE_MODES,
  MULTI_SESSION_CAPSULE_STYLES, NETWORK_PROXY_MODES, OVERVIEW_METRIC_KEYS, OVERVIEW_MODULE_KEYS,
  POPOVER_WIDTH_MODES, QUOTA_DISPLAY_MODES, QUOTA_LEGEND_ITEM_KEYS, QUOTA_PACE_MARKER_MODES,
  QUOTA_RESET_TIME_FORMATS, SLOT_DENSITY_MODES, STAGE_COLOR_TOKENS, STEP_COLORABLE_COLUMN_KEYS,
  STEP_DENSITY_COLUMN_KEYS, STEP_TABLE_COLUMN_KEYS, STEP_TOKEN_SEGMENT_ALIASES, STEP_UNIT_COLUMN_KEYS,
  SUPPORTED_LANGUAGES, THEME_ACCENT_KEYS, TOKEN_UNIT_MODES, TOPBAR_MULTI_SESSION_MODES, TOPBAR_SLOT_KEYS,
  VSCODE_MOUNT_MODES, buildModelDisplaySettingsSig, cloneDefaultHoverModuleConfigs,
  deriveMetricCardStyleFromLayout, deriveMountSettingsFromItemZones, getDefaultCapsuleSlotConfig,
  getDefaultCliSlotConfig, getDefaultMetricStageRule, countDeveloperExperimentOverrides,
  getActiveDeveloperExperimentOverrides, getActiveDeveloperProxyOptions, groupCapsuleItemsByZone,
  hasActiveComposerZoneItems, hasActiveDeveloperExperimentOverrides, hasActiveTopbarZoneItems,
  hasDeveloperExperimentOverrides, isAccountSwitchFeatureActive, isComposerMountZone,
  isContextWindowFeatureActive, isDefaultMetricStageRule, isDeveloperExperimentFeatureActive,
  isNetworkProxyFeatureActive, isNetworkProxyGateOpen, isRiskyAccountEntryOpen,
  isRiskyAutoCompactEntryOpen, isRiskyContextWindowEntryOpen, isRiskyFeaturesGateOpen,
  isTopbarMultiSessionVisible, isValidCapsuleMountZone, isValidNetworkProxyBypass,
  isValidNetworkProxyUrl, maskNetworkProxyUrl, normalizeAccountAutoSwitchThreshold,
  normalizeAccountQuotaRefreshMinutes, normalizeAutoConfigureLaunch, normalizeCapsuleClickAction,
  normalizeCapsuleHoverMode, normalizeCapsuleItemZones, normalizeCapsuleSlotConfigs,
  normalizeCliSlotConfigs, normalizeCliStatusLineSlots, normalizeContextAgentMode,
  normalizeContextChannelColors, normalizeDeveloperExperimentOverrides, normalizeDeveloperModeEnabled,
  normalizeEnableCliUsageHook, normalizeEnableRemoteSshTelemetry, normalizeExperimentalModernUi,
  normalizeExperimentalQuotaReservation, normalizeFontScale, normalizeHoverInteractive,
  normalizeHoverMetricRows, normalizeHoverMetricSizes, normalizeHoverMetricStyle,
  normalizeHoverMetricTextMode, normalizeHoverMetrics, normalizeHoverModules,
  normalizeHoverModuleConfigs, normalizeHoverSyncOverviewMetrics, normalizeLanguageSetting,
  normalizeMetricCardSize, normalizeMetricCardSizes, normalizeMetricCardStyle, normalizeMetricGridRows,
  normalizeMetricStageRules, normalizeMetricTextMode, normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix, normalizeModelHideVendorPrefix, normalizeModelPlaceholderCodeMode,
  normalizeModernUi, normalizeModuleConfigs, normalizeMultiSessionCapsuleStyle,
  normalizeNetworkProxyBypass, normalizeNetworkProxyMode, normalizeNetworkProxyUrl,
  normalizeOverviewMetricRows, normalizeOverviewMetricSizes, normalizeOverviewMetricStyle,
  normalizeOverviewMetricTextMode, normalizeOverviewMetrics, normalizeOverviewModules,
  normalizePluginUpdateMode, normalizePopoverWidth, normalizePopoverWidthMode,
  normalizePromptCacheAlertEnabled, normalizePromptCacheAutoCompactBeforeSec,
  normalizePromptCacheAutoCompactEnabled, normalizePromptCacheAutoCompactMinContextPct,
  normalizePromptCacheDesktopNotify, normalizePromptCacheFamilyTtlSec,
  normalizePromptCacheMinContextPct, normalizePromptCacheModelTtlSec, normalizePromptCacheOverlayAlert,
  normalizePromptCacheOverlayGlow, normalizePromptCacheWarnBeforeSec, normalizeQuotaDisplayMode,
  normalizeQuotaPaceMarker, normalizeQuotaResetTimeFormat, normalizeRiskyFeaturesEnabled,
  normalizeRiskySubFeatureEnabled, normalizeSingleMetricStageRule, normalizeStageColorValue,
  normalizeStandalonePort, normalizeStepColumnConfigs, normalizeStepTableColumns,
  normalizeStepTokenComboFormat, normalizeStructurePresetSnapshot, normalizeStructurePresets,
  normalizeThemeAccent, normalizeTokenUnitMode, normalizeTopbarCapsuleSlots, normalizeTopbarMultiSessionMode,
  normalizeVsCodeMountMode, normalizeWeeklyLimitMode, normalizeWindowMountMode, packMetricBentoLayout,
  parseStepTokenComboSegments, resolveCapsuleSlotConfig, resolveCliSlotConfig,
  resolveEffectiveCapsuleItemZone, resolveEffectiveCliStatusLineSlots,
  resolveEffectiveModelDisplaySettings, resolveEffectiveMetricMatrixConfig,
  resolveEffectiveModuleConfigs, CONSUMPTION_DEFAULT_RANGE_KEYS, CONSUMPTION_HEATMAP_MODES,
  CONSUMPTION_LIST_LIMIT_OPTIONS, CONSUMPTION_MODELS_SORT_KEYS, CONSUMPTION_MODULE_KEYS,
  CONSUMPTION_OTHER_SORT_KEYS, CONSUMPTION_OVERVIEW_METRIC_KEYS, CONSUMPTION_RANKING_TAB_KEYS,
  CONSUMPTION_TIME_RANGE_KEYS, CONSUMPTION_TREND_THRESHOLD_MODES, DEFAULT_CONSUMPTION_DEFAULT_RANGE,
  DEFAULT_CONSUMPTION_MODULE_CONFIGS, DEFAULT_CONSUMPTION_MODULES, DEFAULT_CONSUMPTION_OVERVIEW_METRICS,
  DEFAULT_CONSUMPTION_TIME_RANGES, MAX_CONSUMPTION_OVERVIEW_METRICS, MIN_CONSUMPTION_OVERVIEW_METRICS,
  normalizeConsumptionDefaultRange, normalizeConsumptionModuleConfigs, normalizeConsumptionModules,
  normalizeConsumptionOverviewMetrics, normalizeConsumptionTimeRanges,
  resolveEffectiveConsumptionModuleConfigs, resolveMetricStageFamilyForKey, resolveMetricStageRule,
} from "../../shared/settings-normalization.mjs";

export {
  ACCOUNT_AUTO_SWITCH_THRESHOLDS, ACCOUNT_QUOTA_REFRESH_MINUTES, BUILT_IN_STRUCTURE_PRESETS,
  CAPSULE_CLICK_ACTIONS, CAPSULE_GRAPHIC_MODES, CAPSULE_HOVER_MODES, CAPSULE_MOUNT_ZONES,
  CAPSULE_PCT_SLOT_KEYS, CAPSULE_ZONE_ITEM_KEYS, CLI_GRAPHIC_MODES, CLI_STATUSLINE_PRESETS,
  COMPOSER_MOUNT_ZONES, CONTEXT_AGENT_MODES, CONTEXT_UI_CHANNEL_KEYS,
  DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD, DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES,
  DEFAULT_CAPSULE_CLICK_ACTION, DEFAULT_CAPSULE_HOVER_MODE, DEFAULT_CLI_STATUSLINE_SLOTS,
  DEFAULT_COMPOSER_MOUNT_ZONE, DEFAULT_CONTEXT_AGENT_MODE, DEFAULT_DISPLAY_CURRENCY,
  DEFAULT_HOVER_INTERACTIVE, DEFAULT_HOVER_METRICS, DEFAULT_HOVER_METRIC_ROWS,
  DEFAULT_HOVER_METRIC_SIZES, DEFAULT_HOVER_METRIC_STYLE, DEFAULT_HOVER_METRIC_TEXT_MODE,
  DEFAULT_HOVER_MODULES, DEFAULT_HOVER_MODULE_CONFIGS, DEFAULT_HOVER_SYNC_OVERVIEW_METRICS,
  DEFAULT_METRIC_ROWS, DEFAULT_METRIC_TEXT_MODE, DEFAULT_MODEL_PLACEHOLDER_CODE_MODE,
  DEFAULT_MODULE_CONFIGS, DEFAULT_MULTI_SESSION_CAPSULE_STYLE, DEFAULT_NETWORK_PROXY_BYPASS,
  DEFAULT_NETWORK_PROXY_MODE, DEFAULT_OVERVIEW_METRICS, DEFAULT_OVERVIEW_METRIC_ROWS,
  DEFAULT_OVERVIEW_METRIC_SIZES, DEFAULT_OVERVIEW_METRIC_STYLE, DEFAULT_OVERVIEW_METRIC_TEXT_MODE,
  DEFAULT_OVERVIEW_MODULES, DEFAULT_POPOVER_WIDTH, DEFAULT_PROMPT_CACHE_ALERT_ENABLED,
  DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC, DEFAULT_PROMPT_CACHE_AUTO_COMPACT_ENABLED,
  DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT, DEFAULT_PROMPT_CACHE_DESKTOP_NOTIFY,
  DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC, DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT,
  DEFAULT_PROMPT_CACHE_OVERLAY_ALERT, DEFAULT_PROMPT_CACHE_OVERLAY_GLOW,
  DEFAULT_PROMPT_CACHE_WARN_BEFORE_SEC, DEFAULT_QUOTA_DISPLAY_MODE, DEFAULT_QUOTA_PACE_MARKER,
  DEFAULT_QUOTA_RESET_TIME_FORMAT, DEFAULT_STEP_TABLE_COLUMNS, DEFAULT_STEP_TOKEN_COMBO_FORMAT,
  DEFAULT_TOKEN_UNIT_MODE, DEFAULT_TOPBAR_MULTI_SESSION_MODE, DEFAULT_TOPBAR_SLOTS, DEFAULT_VSCODE_MOUNT_MODE,
  DEVELOPER_EXPERIMENT_VALUE_TYPES, FONT_SCALE_KEYS, HOVER_METRIC_STYLES, MAX_CLI_STATUSLINE_SLOTS,
  MAX_CUSTOM_STRUCTURE_PRESETS, MAX_LARGE_METRIC_SLOTS, MAX_OVERVIEW_METRICS, MAX_POPOVER_WIDTH,
  MAX_TOPBAR_SLOTS, METRIC_CARD_SIZES, METRIC_CARD_STYLES, METRIC_GRID_COLS, METRIC_GRID_ROWS,
  METRIC_STAGE_FAMILY_DEFS, METRIC_STAGE_FAMILY_KEYS, METRIC_TEXT_MODES, MIN_CLI_STATUSLINE_SLOTS,
  MIN_POPOVER_WIDTH, MIN_TOPBAR_SLOTS, MODEL_DISPLAY_MODES, MODEL_PLACEHOLDER_CODE_MODES,
  MULTI_SESSION_CAPSULE_STYLES, NETWORK_PROXY_MODES, OVERVIEW_METRIC_KEYS, OVERVIEW_MODULE_KEYS,
  POPOVER_WIDTH_MODES, QUOTA_DISPLAY_MODES, QUOTA_LEGEND_ITEM_KEYS, QUOTA_PACE_MARKER_MODES,
  QUOTA_RESET_TIME_FORMATS, SLOT_DENSITY_MODES, STAGE_COLOR_TOKENS, STEP_COLORABLE_COLUMN_KEYS,
  STEP_DENSITY_COLUMN_KEYS, STEP_TABLE_COLUMN_KEYS, STEP_TOKEN_SEGMENT_ALIASES, STEP_UNIT_COLUMN_KEYS,
  SUPPORTED_DISPLAY_CURRENCIES, SUPPORTED_LANGUAGES, THEME_ACCENT_KEYS, TOKEN_UNIT_MODES, TOPBAR_MULTI_SESSION_MODES,
  TOPBAR_SLOT_KEYS, VSCODE_MOUNT_MODES, buildModelDisplaySettingsSig, cloneDefaultHoverModuleConfigs,
  deriveMetricCardStyleFromLayout, deriveMountSettingsFromItemZones, getDefaultCapsuleSlotConfig,
  getDefaultCliSlotConfig, getDefaultMetricStageRule, countDeveloperExperimentOverrides,
  getActiveDeveloperExperimentOverrides, getActiveDeveloperProxyOptions, groupCapsuleItemsByZone,
  hasActiveComposerZoneItems, hasActiveDeveloperExperimentOverrides, hasActiveTopbarZoneItems,
  hasDeveloperExperimentOverrides, isAccountSwitchFeatureActive, isComposerMountZone,
  isContextWindowFeatureActive, isDefaultMetricStageRule, isDeveloperExperimentFeatureActive,
  isNetworkProxyFeatureActive, isNetworkProxyGateOpen, isRiskyAccountEntryOpen,
  isRiskyAutoCompactEntryOpen, isRiskyContextWindowEntryOpen, isRiskyFeaturesGateOpen,
  isTopbarMultiSessionVisible, isValidCapsuleMountZone, isValidNetworkProxyBypass,
  isValidNetworkProxyUrl, maskNetworkProxyUrl, normalizeAccountAutoSwitchThreshold,
  normalizeAccountQuotaRefreshMinutes, normalizeAutoConfigureLaunch, normalizeCapsuleClickAction,
  normalizeCapsuleHoverMode, normalizeCapsuleItemZones, normalizeCapsuleSlotConfigs,
  normalizeCliSlotConfigs, normalizeCliStatusLineSlots, normalizeContextAgentMode,
  normalizeContextChannelColors, normalizeDeveloperExperimentOverrides, normalizeDeveloperModeEnabled,
  normalizeDisplayCurrency, normalizeEnableCliUsageHook, normalizeEnableRemoteSshTelemetry,
  normalizeExperimentalModernUi, normalizeExperimentalQuotaReservation, normalizeFontScale,
  normalizeHoverInteractive, normalizeHoverMetricRows, normalizeHoverMetricSizes,
  normalizeHoverMetricStyle, normalizeHoverMetricTextMode, normalizeHoverMetrics, normalizeHoverModules,
  normalizeHoverModuleConfigs, normalizeHoverSyncOverviewMetrics, normalizeLanguageSetting,
  normalizeMetricCardSize, normalizeMetricCardSizes, normalizeMetricCardStyle, normalizeMetricGridRows,
  normalizeMetricStageRules, normalizeMetricTextMode, normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix, normalizeModelHideVendorPrefix, normalizeModelPlaceholderCodeMode,
  normalizeModernUi, normalizeModuleConfigs, normalizeMultiSessionCapsuleStyle,
  normalizeNetworkProxyBypass, normalizeNetworkProxyMode, normalizeNetworkProxyUrl,
  normalizeOverviewMetricRows, normalizeOverviewMetricSizes, normalizeOverviewMetricStyle,
  normalizeOverviewMetricTextMode, normalizeOverviewMetrics, normalizeOverviewModules,
  normalizePluginUpdateMode, normalizePopoverWidth, normalizePopoverWidthMode,
  normalizePromptCacheAlertEnabled, normalizePromptCacheAutoCompactBeforeSec,
  normalizePromptCacheAutoCompactEnabled, normalizePromptCacheAutoCompactMinContextPct,
  normalizePromptCacheDesktopNotify, normalizePromptCacheFamilyTtlSec,
  normalizePromptCacheMinContextPct, normalizePromptCacheModelTtlSec, normalizePromptCacheOverlayAlert,
  normalizePromptCacheOverlayGlow, normalizePromptCacheWarnBeforeSec, normalizeQuotaDisplayMode,
  normalizeQuotaPaceMarker, normalizeQuotaResetTimeFormat, normalizeRiskyFeaturesEnabled,
  normalizeRiskySubFeatureEnabled, normalizeSingleMetricStageRule, normalizeStageColorValue,
  normalizeStandalonePort, normalizeStepColumnConfigs, normalizeStepTableColumns,
  normalizeStepTokenComboFormat, normalizeStructurePresetSnapshot, normalizeStructurePresets,
  normalizeThemeAccent, normalizeTokenUnitMode, normalizeTopbarCapsuleSlots, normalizeTopbarMultiSessionMode,
  normalizeVsCodeMountMode, normalizeWeeklyLimitMode, normalizeWindowMountMode, packMetricBentoLayout,
  parseStepTokenComboSegments, resolveCapsuleSlotConfig, resolveCliSlotConfig,
  resolveEffectiveCapsuleItemZone, resolveEffectiveCliStatusLineSlots,
  resolveEffectiveModelDisplaySettings, resolveEffectiveMetricMatrixConfig,
  resolveEffectiveModuleConfigs, CONSUMPTION_DEFAULT_RANGE_KEYS, CONSUMPTION_HEATMAP_MODES,
  CONSUMPTION_LIST_LIMIT_OPTIONS, CONSUMPTION_MODELS_SORT_KEYS, CONSUMPTION_MODULE_KEYS,
  CONSUMPTION_OTHER_SORT_KEYS, CONSUMPTION_OVERVIEW_METRIC_KEYS, CONSUMPTION_RANKING_TAB_KEYS,
  CONSUMPTION_TIME_RANGE_KEYS, CONSUMPTION_TREND_THRESHOLD_MODES, DEFAULT_CONSUMPTION_DEFAULT_RANGE,
  DEFAULT_CONSUMPTION_MODULE_CONFIGS, DEFAULT_CONSUMPTION_MODULES, DEFAULT_CONSUMPTION_OVERVIEW_METRICS,
  DEFAULT_CONSUMPTION_TIME_RANGES, MAX_CONSUMPTION_OVERVIEW_METRICS, MIN_CONSUMPTION_OVERVIEW_METRICS,
  normalizeConsumptionDefaultRange, normalizeConsumptionModuleConfigs, normalizeConsumptionModules,
  normalizeConsumptionOverviewMetrics, normalizeConsumptionTimeRanges,
  resolveEffectiveConsumptionModuleConfigs, resolveMetricStageFamilyForKey, resolveMetricStageRule,
};

function isSchemaPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function schemaSanitizePositiveNum(val, fallback) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function normalizeModelContextWindows(value) {
  return Object.fromEntries(
    Object.entries(isSchemaPlainObject(value) ? value : {}).filter(
      ([id, option]) => isContextWindowSettingId(id) && isContextWindowOption(option)
    )
  );
}

export const DEFAULT_SETTINGS_SCHEMA = Object.freeze({
  language: 'auto',
  displayCurrency: DEFAULT_DISPLAY_CURRENCY,
  tokenUnitMode: DEFAULT_TOKEN_UNIT_MODE,
  themeAccent: 'host',
  fontScale: 'md',
  modernUi: true,
  experimentalModernUi: true,
  weeklyTokenBudget: 150000000,
  weeklyCostBudget: 100,
  weeklyLimitMode: 'official',
  modelDisplayMode: 'label',
  showUpstreamModel: false,
  modelHideVendorPrefix: false,
  modelPlaceholderCodeMode: DEFAULT_MODEL_PLACEHOLDER_CODE_MODE,
  modelHideEffortSuffix: false,
  pluginUpdateMode: 'manual',
  autoUpdatePlugin: false,
  windowMountMode: 'dual',
  vsCodeMountMode: DEFAULT_VSCODE_MOUNT_MODE,
  enableWindowOverlay: true,
  popoverWidthMode: 'auto',
  popoverWidth: DEFAULT_POPOVER_WIDTH,
  enableCliStatusLine: true,
  enableCliUsageHook: false,
  cliStatusLineSlots: null,
  cliSlotConfigs: Object.freeze({}),
  standalonePort: 0,
  autoConfigureLaunch: true,
  enableRemoteSshTelemetry: true,
  detectExternalQuotaUsage: false,
  promptCacheAlertEnabled: DEFAULT_PROMPT_CACHE_ALERT_ENABLED,
  promptCacheMinContextPct: DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT,
  promptCacheWarnBeforeSec: DEFAULT_PROMPT_CACHE_WARN_BEFORE_SEC,
  promptCacheOverlayAlert: DEFAULT_PROMPT_CACHE_OVERLAY_ALERT,
  promptCacheOverlayGlow: DEFAULT_PROMPT_CACHE_OVERLAY_GLOW,
  promptCacheDesktopNotify: DEFAULT_PROMPT_CACHE_DESKTOP_NOTIFY,
  promptCacheFamilyTtlSec: DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC,
  promptCacheModelTtlSec: Object.freeze({}),
  topbarMultiSessionMode: DEFAULT_TOPBAR_MULTI_SESSION_MODE,
  showTopbarMultiSession: true,
  multiSessionCapsuleStyle: DEFAULT_MULTI_SESSION_CAPSULE_STYLE,
  contextAgentMode: DEFAULT_CONTEXT_AGENT_MODE,
  topbarCapsuleSlots: DEFAULT_TOPBAR_SLOTS,
  capsuleSlotConfigs: Object.freeze({}),
  capsuleItemZones: Object.freeze({}),
  capsuleHoverMode: DEFAULT_CAPSULE_HOVER_MODE,
  hoverInteractive: DEFAULT_HOVER_INTERACTIVE,
  capsuleClickAction: DEFAULT_CAPSULE_CLICK_ACTION,
  hoverModules: DEFAULT_HOVER_MODULES,
  hoverSyncOverviewMetrics: DEFAULT_HOVER_SYNC_OVERVIEW_METRICS,
  hoverMetricStyle: DEFAULT_HOVER_METRIC_STYLE,
  hoverMetricRows: DEFAULT_HOVER_METRIC_ROWS,
  hoverMetricSizes: DEFAULT_HOVER_METRIC_SIZES,
  hoverMetricTextMode: DEFAULT_HOVER_METRIC_TEXT_MODE,
  hoverMetrics: DEFAULT_HOVER_METRICS,
  hoverModuleConfigs: DEFAULT_HOVER_MODULE_CONFIGS,
  overviewModules: DEFAULT_OVERVIEW_MODULES,
  overviewMetricStyle: DEFAULT_OVERVIEW_METRIC_STYLE,
  overviewMetricRows: DEFAULT_OVERVIEW_METRIC_ROWS,
  overviewMetricSizes: DEFAULT_OVERVIEW_METRIC_SIZES,
  overviewMetricTextMode: DEFAULT_OVERVIEW_METRIC_TEXT_MODE,
  overviewMetrics: DEFAULT_OVERVIEW_METRICS,
  overviewModuleConfigs: Object.freeze({}),
  quotaDisplayMode: DEFAULT_QUOTA_DISPLAY_MODE,
  quotaResetTimeFormat: DEFAULT_QUOTA_RESET_TIME_FORMAT,
  quotaPaceMarker: DEFAULT_QUOTA_PACE_MARKER,
  consumptionModules: DEFAULT_CONSUMPTION_MODULES,
  consumptionOverviewMetrics: DEFAULT_CONSUMPTION_OVERVIEW_METRICS,
  consumptionTimeRanges: DEFAULT_CONSUMPTION_TIME_RANGES,
  consumptionDefaultRange: DEFAULT_CONSUMPTION_DEFAULT_RANGE,
  consumptionModuleConfigs: Object.freeze({}),
  showStepTurnRail: false,
  showStepAgentBadge: true,
  showStepSpeedColor: false,
  showStepFilterToolbar: false,
  showStepSafetyReview: false,
  stepTokenComboFormat: DEFAULT_STEP_TOKEN_COMBO_FORMAT,
  stepTableColumns: DEFAULT_STEP_TABLE_COLUMNS,
  stepColumnConfigs: Object.freeze({}),
  metricStageRules: Object.freeze({}),
  contextChannelColors: Object.freeze({}),
  structurePresets: Object.freeze([]),
  experimentalQuotaReservation: true,
  accountQuotaRefreshMinutes: DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES,
  accountAutoSwitchThreshold: DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD,
  developerModeEnabled: false,
  riskyFeaturesEnabled: false,
  riskyAccountEnabled: false,
  riskyContextWindowEnabled: false,
  riskyAutoCompactEnabled: false,
  networkProxyMode: DEFAULT_NETWORK_PROXY_MODE,
  networkProxyUrl: '',
  networkProxyBypass: DEFAULT_NETWORK_PROXY_BYPASS,
  accountSwitchRiskAccepted: false,
  contextWindowRiskAccepted: false,
  developerExperimentRiskAccepted: false,
  promptCacheAutoCompactRiskAccepted: false,
  promptCacheAutoCompactEnabled: DEFAULT_PROMPT_CACHE_AUTO_COMPACT_ENABLED,
  promptCacheAutoCompactMinContextPct: DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT,
  promptCacheAutoCompactBeforeSec: DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC,
  contextWindowMainEnabled: true,
  contextWindowSwarmEnabled: false,
  modelContextWindows: Object.freeze({}),
  developerExperimentOverrides: Object.freeze({}),
  developerProxyObserveEnabled: false,
  developerProxyBlockTelemetry: false,
});

/**
 * 创建一份深拷贝的全新默认偏好设置对象。
 */
export function createDefaultSettingsObject() {
  return {
    ...DEFAULT_SETTINGS_SCHEMA,
    topbarCapsuleSlots: [...DEFAULT_TOPBAR_SLOTS],
    capsuleSlotConfigs: {},
    capsuleItemZones: {},
    cliSlotConfigs: {},
    hoverModules: [...DEFAULT_HOVER_MODULES],
    hoverMetricSizes: {},
    hoverMetrics: [...DEFAULT_HOVER_METRICS],
    hoverModuleConfigs: cloneDefaultHoverModuleConfigs(),
    overviewModules: [...DEFAULT_OVERVIEW_MODULES],
    overviewMetricSizes: {},
    overviewMetrics: [...DEFAULT_OVERVIEW_METRICS],
    overviewModuleConfigs: {},
    consumptionModules: [...DEFAULT_CONSUMPTION_MODULES],
    consumptionOverviewMetrics: [...DEFAULT_CONSUMPTION_OVERVIEW_METRICS],
    consumptionTimeRanges: [...DEFAULT_CONSUMPTION_TIME_RANGES],
    consumptionModuleConfigs: {},
    stepTableColumns: [...DEFAULT_STEP_TABLE_COLUMNS],
    stepColumnConfigs: {},
    metricStageRules: {},
    contextChannelColors: {},
    structurePresets: [],
    promptCacheFamilyTtlSec: { ...DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC },
    promptCacheModelTtlSec: {},
    modelContextWindows: {},
    developerExperimentOverrides: {},
  };
}

/**
 * 将原始持久化对象或增量合并结果完整归一化为合法偏好对象。
 *
 * @param {unknown} rawInput
 */
export function normalizeFullSettings(rawInput) {
  const safeRaw = isSchemaPlainObject(rawInput) ? rawInput : {};
  const pluginUpdateMode = normalizePluginUpdateMode(
    safeRaw.pluginUpdateMode,
    safeRaw.autoUpdatePlugin
  );
  const windowMountMode = normalizeWindowMountMode(
    safeRaw.windowMountMode,
    safeRaw.enableWindowOverlay
  );
  const modelDisplayMode = normalizeModelDisplayMode(
    safeRaw.modelDisplayMode,
    safeRaw.showUpstreamModel
  );
  const modelHideVendorPrefix = normalizeModelHideVendorPrefix(
    safeRaw.modelHideVendorPrefix,
    modelDisplayMode
  );
  const modelPlaceholderCodeMode = normalizeModelPlaceholderCodeMode(
    safeRaw.modelPlaceholderCodeMode
  );
  const modelHideEffortSuffix = normalizeModelHideEffortSuffix(safeRaw.modelHideEffortSuffix);
  const topbarMultiSessionMode = normalizeTopbarMultiSessionMode(
    safeRaw.topbarMultiSessionMode,
    safeRaw.showTopbarMultiSession
  );
  const modernUi = normalizeModernUi(safeRaw.modernUi);
  const developerModeEnabled = normalizeDeveloperModeEnabled(safeRaw.developerModeEnabled);
  const riskyFeaturesEnabled = normalizeRiskyFeaturesEnabled(
    safeRaw.riskyFeaturesEnabled,
    developerModeEnabled
  );
  const riskyAccountEnabled = normalizeRiskySubFeatureEnabled(
    safeRaw.riskyAccountEnabled,
    riskyFeaturesEnabled,
    safeRaw.accountSwitchRiskAccepted
  );
  const riskyContextWindowEnabled = normalizeRiskySubFeatureEnabled(
    safeRaw.riskyContextWindowEnabled,
    riskyFeaturesEnabled,
    safeRaw.contextWindowRiskAccepted
  );
  const riskyAutoCompactEnabled = normalizeRiskySubFeatureEnabled(
    safeRaw.riskyAutoCompactEnabled,
    riskyFeaturesEnabled,
    safeRaw.promptCacheAutoCompactRiskAccepted
  );
  const hoverMetrics = normalizeHoverMetrics(
    safeRaw.hoverMetrics !== undefined
      ? safeRaw.hoverMetrics
      : Array.isArray(safeRaw.hoverLargeMetrics)
        ? [...safeRaw.hoverLargeMetrics, ...DEFAULT_HOVER_METRICS]
        : undefined
  );
  const hasExplicitHoverBento =
    safeRaw.hoverMetricRows !== undefined || safeRaw.hoverMetricSizes !== undefined;
  const hoverMetricRows = normalizeHoverMetricRows(
    safeRaw.hoverMetricRows,
    hasExplicitHoverBento ? undefined : safeRaw.hoverMetricStyle
  );
  const hoverMetricSizes = normalizeHoverMetricSizes(
    safeRaw.hoverMetricSizes,
    hoverMetrics,
    hasExplicitHoverBento ? undefined : safeRaw.hoverMetricStyle
  );
  const hoverMetricStyle = deriveMetricCardStyleFromLayout(
    hoverMetricRows,
    hoverMetrics,
    hoverMetricSizes
  );
  const hoverMetricTextMode = normalizeHoverMetricTextMode(safeRaw.hoverMetricTextMode);
  const overviewMetrics = normalizeOverviewMetrics(safeRaw.overviewMetrics);
  const hasExplicitOverviewBento =
    safeRaw.overviewMetricRows !== undefined || safeRaw.overviewMetricSizes !== undefined;
  const overviewMetricRows = normalizeOverviewMetricRows(
    safeRaw.overviewMetricRows,
    hasExplicitOverviewBento ? undefined : safeRaw.overviewMetricStyle
  );
  const overviewMetricSizes = normalizeOverviewMetricSizes(
    safeRaw.overviewMetricSizes,
    overviewMetrics,
    hasExplicitOverviewBento ? undefined : safeRaw.overviewMetricStyle
  );
  const overviewMetricStyle = deriveMetricCardStyleFromLayout(
    overviewMetricRows,
    overviewMetrics,
    overviewMetricSizes
  );
  const overviewMetricTextMode = normalizeOverviewMetricTextMode(safeRaw.overviewMetricTextMode);
  return {
    language: normalizeLanguageSetting(safeRaw.language),
    displayCurrency: normalizeDisplayCurrency(safeRaw.displayCurrency),
    tokenUnitMode: normalizeTokenUnitMode(safeRaw.tokenUnitMode),
    themeAccent: normalizeThemeAccent(safeRaw.themeAccent),
    fontScale: normalizeFontScale(safeRaw.fontScale),
    modernUi,
    experimentalModernUi: modernUi,
    weeklyTokenBudget: schemaSanitizePositiveNum(
      safeRaw.weeklyTokenBudget ?? safeRaw.weeklyTokenLimit,
      DEFAULT_SETTINGS_SCHEMA.weeklyTokenBudget
    ),
    weeklyCostBudget: schemaSanitizePositiveNum(
      safeRaw.weeklyCostBudget,
      DEFAULT_SETTINGS_SCHEMA.weeklyCostBudget
    ),
    weeklyLimitMode: normalizeWeeklyLimitMode(safeRaw.weeklyLimitMode),
    modelDisplayMode,
    showUpstreamModel: modelDisplayMode === 'upstream' || modelDisplayMode === 'upstream_compact',
    modelHideVendorPrefix,
    modelPlaceholderCodeMode,
    modelHideEffortSuffix,
    pluginUpdateMode,
    autoUpdatePlugin: pluginUpdateMode === 'auto',
    windowMountMode,
    vsCodeMountMode: normalizeVsCodeMountMode(safeRaw.vsCodeMountMode),
    enableWindowOverlay: windowMountMode !== 'sidebar',
    popoverWidthMode: normalizePopoverWidthMode(safeRaw.popoverWidthMode),
    popoverWidth: normalizePopoverWidth(safeRaw.popoverWidth),
    enableCliStatusLine: safeRaw.enableCliStatusLine !== false,
    enableCliUsageHook: normalizeEnableCliUsageHook(safeRaw.enableCliUsageHook),
    cliStatusLineSlots: normalizeCliStatusLineSlots(safeRaw.cliStatusLineSlots),
    cliSlotConfigs: normalizeCliSlotConfigs(safeRaw.cliSlotConfigs),
    standalonePort: normalizeStandalonePort(safeRaw.standalonePort),
    autoConfigureLaunch: normalizeAutoConfigureLaunch(safeRaw.autoConfigureLaunch),
    enableRemoteSshTelemetry: normalizeEnableRemoteSshTelemetry(safeRaw.enableRemoteSshTelemetry),
    detectExternalQuotaUsage: safeRaw.detectExternalQuotaUsage === true,
    promptCacheAlertEnabled: normalizePromptCacheAlertEnabled(safeRaw.promptCacheAlertEnabled),
    promptCacheMinContextPct: normalizePromptCacheMinContextPct(
      safeRaw.promptCacheMinContextPct
    ),
    promptCacheWarnBeforeSec: normalizePromptCacheWarnBeforeSec(safeRaw.promptCacheWarnBeforeSec),
    promptCacheOverlayAlert: normalizePromptCacheOverlayAlert(safeRaw.promptCacheOverlayAlert),
    promptCacheOverlayGlow: normalizePromptCacheOverlayGlow(
      safeRaw.promptCacheOverlayGlow,
      normalizePromptCacheOverlayAlert(safeRaw.promptCacheOverlayAlert)
    ),
    promptCacheDesktopNotify: normalizePromptCacheDesktopNotify(safeRaw.promptCacheDesktopNotify),
    promptCacheFamilyTtlSec: normalizePromptCacheFamilyTtlSec(safeRaw.promptCacheFamilyTtlSec),
    promptCacheModelTtlSec: normalizePromptCacheModelTtlSec(safeRaw.promptCacheModelTtlSec),
    topbarMultiSessionMode,
    showTopbarMultiSession: topbarMultiSessionMode !== 'hide',
    multiSessionCapsuleStyle: normalizeMultiSessionCapsuleStyle(safeRaw.multiSessionCapsuleStyle),
    contextAgentMode: normalizeContextAgentMode(safeRaw.contextAgentMode),
    topbarCapsuleSlots: normalizeTopbarCapsuleSlots(safeRaw.topbarCapsuleSlots),
    capsuleSlotConfigs: normalizeCapsuleSlotConfigs(safeRaw.capsuleSlotConfigs),
    capsuleItemZones: normalizeCapsuleItemZones(safeRaw.capsuleItemZones),
    capsuleHoverMode: normalizeCapsuleHoverMode(safeRaw.capsuleHoverMode),
    hoverInteractive: normalizeHoverInteractive(safeRaw.hoverInteractive),
    capsuleClickAction: normalizeCapsuleClickAction(safeRaw.capsuleClickAction),
    hoverModules: normalizeHoverModules(safeRaw.hoverModules),
    hoverSyncOverviewMetrics: normalizeHoverSyncOverviewMetrics(safeRaw.hoverSyncOverviewMetrics),
    hoverMetricStyle,
    hoverMetricRows,
    hoverMetricSizes,
    hoverMetricTextMode,
    hoverMetrics,
    hoverModuleConfigs: normalizeHoverModuleConfigs(safeRaw.hoverModuleConfigs),
    overviewModules: normalizeOverviewModules(safeRaw.overviewModules),
    overviewMetricStyle,
    overviewMetricRows,
    overviewMetricSizes,
    overviewMetricTextMode,
    overviewMetrics,
    overviewModuleConfigs: normalizeModuleConfigs(safeRaw.overviewModuleConfigs),
    quotaDisplayMode: normalizeQuotaDisplayMode(safeRaw.quotaDisplayMode),
    quotaResetTimeFormat: normalizeQuotaResetTimeFormat(safeRaw.quotaResetTimeFormat),
    quotaPaceMarker: normalizeQuotaPaceMarker(
      safeRaw.quotaPaceMarker !== undefined
        ? safeRaw.quotaPaceMarker
        : safeRaw.showQuotaPaceMarker
    ),
    consumptionModules: normalizeConsumptionModules(safeRaw.consumptionModules),
    consumptionOverviewMetrics: normalizeConsumptionOverviewMetrics(safeRaw.consumptionOverviewMetrics),
    consumptionTimeRanges: normalizeConsumptionTimeRanges(safeRaw.consumptionTimeRanges),
    consumptionDefaultRange: normalizeConsumptionDefaultRange(safeRaw.consumptionDefaultRange),
    consumptionModuleConfigs: normalizeConsumptionModuleConfigs(safeRaw.consumptionModuleConfigs),
    showStepTurnRail: safeRaw.showStepTurnRail === true,
    showStepAgentBadge: safeRaw.showStepAgentBadge !== false,
    showStepSpeedColor: safeRaw.showStepSpeedColor === true,
    showStepFilterToolbar: safeRaw.showStepFilterToolbar === true,
    showStepSafetyReview: safeRaw.showStepSafetyReview === true,
    stepTokenComboFormat: normalizeStepTokenComboFormat(safeRaw.stepTokenComboFormat),
    stepTableColumns: normalizeStepTableColumns(safeRaw.stepTableColumns),
    stepColumnConfigs: normalizeStepColumnConfigs(safeRaw.stepColumnConfigs),
    metricStageRules: normalizeMetricStageRules(safeRaw.metricStageRules),
    contextChannelColors: normalizeContextChannelColors(safeRaw.contextChannelColors),
    structurePresets: normalizeStructurePresets(safeRaw.structurePresets),
    experimentalQuotaReservation: normalizeExperimentalQuotaReservation(
      safeRaw.experimentalQuotaReservation
    ),
    accountQuotaRefreshMinutes: normalizeAccountQuotaRefreshMinutes(
      safeRaw.accountQuotaRefreshMinutes
    ),
    accountAutoSwitchThreshold:
      riskyAccountEnabled && safeRaw.accountSwitchRiskAccepted === true
        ? normalizeAccountAutoSwitchThreshold(safeRaw.accountAutoSwitchThreshold)
        : 0,
    developerModeEnabled,
    riskyFeaturesEnabled,
    riskyAccountEnabled,
    riskyContextWindowEnabled,
    riskyAutoCompactEnabled,
    networkProxyMode: normalizeNetworkProxyMode(safeRaw.networkProxyMode),
    networkProxyUrl: normalizeNetworkProxyUrl(safeRaw.networkProxyUrl),
    networkProxyBypass: normalizeNetworkProxyBypass(safeRaw.networkProxyBypass),
    accountSwitchRiskAccepted: riskyAccountEnabled && safeRaw.accountSwitchRiskAccepted === true,
    contextWindowRiskAccepted: riskyContextWindowEnabled && safeRaw.contextWindowRiskAccepted === true,
    developerExperimentRiskAccepted:
      riskyFeaturesEnabled && safeRaw.developerExperimentRiskAccepted === true,
    promptCacheAutoCompactRiskAccepted:
      riskyAutoCompactEnabled && safeRaw.promptCacheAutoCompactRiskAccepted === true,
    promptCacheAutoCompactEnabled:
      riskyAutoCompactEnabled &&
      safeRaw.promptCacheAutoCompactRiskAccepted === true &&
      normalizePromptCacheAutoCompactEnabled(safeRaw.promptCacheAutoCompactEnabled),
    promptCacheAutoCompactMinContextPct: normalizePromptCacheAutoCompactMinContextPct(
      safeRaw.promptCacheAutoCompactMinContextPct
    ),
    promptCacheAutoCompactBeforeSec: normalizePromptCacheAutoCompactBeforeSec(
      safeRaw.promptCacheAutoCompactBeforeSec
    ),
    contextWindowMainEnabled: safeRaw.contextWindowMainEnabled !== false,
    contextWindowSwarmEnabled:
      riskyContextWindowEnabled && safeRaw.contextWindowSwarmEnabled === true,
    modelContextWindows: normalizeModelContextWindows(safeRaw.modelContextWindows),
    developerExperimentOverrides: normalizeDeveloperExperimentOverrides(
      safeRaw.developerExperimentOverrides
    ),
    developerProxyObserveEnabled: safeRaw.developerProxyObserveEnabled === true,
    developerProxyBlockTelemetry: safeRaw.developerProxyBlockTelemetry === true,
  };
}

/** @fileoverview 宿主上报的模型上下文档位与逐次请求配置。 */

import { CONTEXT_WINDOWS_GLOBAL_KEY } from '../../shared/window-bridge-protocol.mjs';

export function isContextWindowModelId(value) {
  return typeof value === 'string' && /^MODEL_[A-Z0-9_]{1,120}$/.test(value) &&
    value !== 'MODEL_UNSPECIFIED' && value !== 'MODEL_UNKNOWN';
}

export function isContextWindowSettingId(value) {
  return isContextWindowModelId(value) || (typeof value === 'string' && /^model:[a-z0-9][a-z0-9._-]{0,119}$/.test(value));
}

export function isContextWindowOption(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 80 &&
    value.trim() === value && value.toLowerCase() !== 'default' && !/[\x00-\x1f\x7f]/.test(value);
}

export function getContextWindowModels(clientConfigs, catalog) {
  const capacities = new Map();
  const upstreamIds = new Map();
  const thinkingLevels = new Set();
  for (const [key, info] of Object.entries(catalog || {})) {
    const { model, maxTokens, maxOutputTokens } = info || {};
    if (isContextWindowModelId(model)) upstreamIds.set(model, upstreamIds.has(model) ? '' : key);
    if (Number.isInteger(info?.thinkingLevel) && info.thinkingLevel > 0) thinkingLevels.add(model);
    if (!Number.isSafeInteger(maxTokens) || !Number.isSafeInteger(maxOutputTokens) ||
        maxOutputTokens <= 0 || maxTokens <= maxOutputTokens) continue;
    // 宿主校验压缩阈值时会从模型总窗口中扣除输出预算。
    const capacity = maxTokens - maxOutputTokens;
    capacities.set(model, Math.min(capacity, capacities.get(model) ?? capacity));
  }
  const models = new Map();
  for (const config of Array.isArray(clientConfigs) ? clientConfigs : []) {
    const id = config?.modelOrAlias?.model;
    if (!isContextWindowModelId(id) || config.disabled || models.has(id)) continue;
    const options = Array.isArray(config.contextWindowOptions) ? config.contextWindowOptions : [];
    const byName = new Map();
    for (const option of options) {
      if (!isContextWindowOption(option?.name) || byName.has(option.name)) continue;
      byName.set(option.name, {
        name: option.name,
        expensive: option.expensive === true,
      });
    }
    const reportedId = typeof config.modelId === 'string' ? config.modelId.trim() : '';
    const upstreamId = (reportedId && reportedId !== id ? reportedId : upstreamIds.get(id) || '').toLowerCase();
    const label = config.label || id;
    const effort = upstreamId.match(/-(low|medium|high|xhigh|extra-high|extra|max)$/);
    const labelEffort = typeof label === 'string' && label.match(/\s+\((low|medium|high|xhigh|extra[ -]high|extra|max)\)$/i);
    const isEffortVariant = effort && (thinkingLevels.has(id) ||
      labelEffort && effort[1].replace('-', '') === labelEffort[1].toLowerCase().replace(/[ -]/g, ''));
    const baseId = isEffortVariant ? upstreamId.slice(0, effort.index) : upstreamId;
    const groupId = `model:${baseId}`;
    models.set(id, {
      id,
      groupId: isContextWindowSettingId(groupId) ? groupId : id,
      label: isEffortVariant ? (labelEffort ? label.slice(0, labelEffort.index) : baseId) : label,
      capacity: capacities.get(id) || 0,
      options: [...byName.values()],
    });
  }
  return [...models.values()];
}

export function getContextWindowGroups(models) {
  const byId = new Map();
  for (const model of models) {
    const group = byId.get(model.groupId);
    if (group) group.members.push(model);
    else byId.set(model.groupId, { id: model.groupId, label: model.label, members: [model] });
  }
  return [...byId.values()].map(({ id, label, members }) => {
    const options = members[0].options.filter(({ name }) =>
      members.every((member) => member.options.some((option) => option.name === name))
    ).map(({ name }) => ({
      name,
      expensive: members.some(({ options }) => options.some((option) => option.name === name && option.expensive)),
    }));
    const capacity = Math.min(...members.map((member) => member.capacity));
    if (!options.length && capacity) {
      for (const tokens of new Set([128000, 256000, 384000, 512000, 768000, 900000, capacity])) {
        if (tokens <= capacity && !options.some(({ name }) => name === String(tokens))) {
          options.push({ name: String(tokens), tokens });
        }
      }
    }
    return { id, label, members: members.map((member) => member.id), capacity, options };
  });
}

export function resolveContextWindowOption(model, value) {
  if (!value) return null;
  if (model.options.some(({ name, tokens }) => name === value && !tokens)) return value;
  const tokens = Number(value);
  return Number.isSafeInteger(tokens) && String(tokens) === value && tokens > 0 && tokens <= model.capacity ? tokens : null;
}

export function resolveContextWindowRules(models, preferences) {
  const byId = new Map(models.map((model) => [model.id, model]));
  const rules = {};
  for (const group of getContextWindowGroups(models)) {
    const saved = preferences[group.id];
    // 不同推理档的旧设置有冲突时，保留各自的值，直到用户选定统一上限。
    const previous = new Set(group.members.map((id) => preferences[id]).filter(Boolean));
    const shared = saved || (previous.size === 1 ? previous.values().next().value : null);
    if (resolveContextWindowOption(group, shared) !== null) {
      for (const id of group.members) rules[id] = resolveContextWindowOption(byId.get(id), shared);
    } else if (!saved) {
      for (const id of group.members) {
        const option = resolveContextWindowOption(byId.get(id), preferences[id]);
        if (option !== null) rules[id] = option;
      }
    }
  }
  return rules;
}

// 在宿主聊天窗口执行；只改发往当前 LS 的提交请求，模型 ID 必须完全匹配。
export async function syncHostContextWindows(
  rules,
  bootId,
  key = '__AGUsageMonitorContextWindows',
  fallbackRules = {},
  allowRemoteHost = false,
  overrideRules = null
) {
  let state = window[key];
  const appConfig = window.__APP_CONFIG__;
  const csrfToken = appConfig?.csrfToken || state?.observedCsrfToken || '';
  const hasOverrideMode = Boolean(
    overrideRules && typeof overrideRules === 'object' && !Array.isArray(overrideRules)
  );
  const safeOverride = hasOverrideMode ? overrideRules : null;
  const hasPrefs = hasOverrideMode
    ? Object.keys(safeOverride).length > 0
    : Boolean(rules && Object.keys(rules).length > 0);
  const safeFallback =
    fallbackRules && typeof fallbackRules === 'object' && !Array.isArray(fallbackRules)
      ? fallbackRules
      : {};
  const hasFallback = Object.keys(safeFallback).length > 0;
  if (
    !hasPrefs ||
    (!allowRemoteHost && appConfig?.isRemoteControl) ||
    (!hasOverrideMode && !csrfToken && !hasFallback)
  ) {
    state?.dispose();
    return { attached: false, ruleCount: 0 };
  }
  if (state && (state.bootId !== bootId || !state.isAttached?.())) {
    state.dispose();
    state = null;
  }
  if (!state) {
    const servicePath = '/exa.language_server_pb.LanguageServerService/';
    const sendPath = servicePath + 'SendUserCascadeMessage';
    const startPath = servicePath + 'StartCascade';
    const isTargetProcedure = (p) => p === sendPath || p === startPath;
    const nativeFetch = window.fetch;
    const wsProto = window.WebSocket?.prototype;
    const nativeSend = wsProto?.send;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    function updatePayload(payload) {
      const config = payload?.cascadeConfig;
      const model = config?.plannerConfig?.planModel;
      if (typeof model !== 'string' || !Object.hasOwn(state.rules, model)) return false;
      const checkpoint = config.checkpointConfig ??= {};
      if (typeof checkpoint !== 'object' || Array.isArray(checkpoint)) return false;
      const option = state.rules[model];
      if (typeof option === 'number') {
        delete checkpoint.contextWindow;
        checkpoint.maxTokenLimit = option;
      } else {
        delete checkpoint.maxTokenLimit;
        checkpoint.contextWindow = option;
      }
      return true;
    }

    function rewriteBody(body, contentType) {
      if (contentType === 'application/json') {
        if (typeof body === 'string') {
          const json = JSON.parse(body);
          if (updatePayload(json)) return JSON.stringify(json);
        } else if (body instanceof Uint8Array) {
          const json = JSON.parse(decoder.decode(body));
          if (updatePayload(json)) return encoder.encode(JSON.stringify(json));
        }
      } else if (
        (contentType === 'application/grpc-web+json' || contentType === 'application/connect+json') &&
        body instanceof Uint8Array &&
        body.length >= 5 &&
        body[0] === 0
      ) {
        const header = new DataView(body.buffer, body.byteOffset, body.byteLength);
        if (header.getUint32(1) !== body.length - 5) return body;
        const json = JSON.parse(decoder.decode(body.subarray(5)));
        if (!updatePayload(json)) return body;
        const message = encoder.encode(JSON.stringify(json));
        const frame = new Uint8Array(5 + message.length);
        new DataView(frame.buffer).setUint32(1, message.length);
        frame.set(message, 5);
        return frame;
      }
      return body;
    }

    function fetchWithContextWindow(input, init) {
      let nextInit = init;
      try {
        const rawUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : '';
        if (rawUrl && init?.method === 'POST') {
          const url = new URL(rawUrl, window.location.href);
          if (url.origin === window.location.origin && url.pathname.startsWith(servicePath)) {
            const hdrs = new Headers(init.headers);
            const seenCsrf = hdrs.get('x-codeium-csrf-token')?.trim();
            if (seenCsrf && state) {
              state.observedCsrfToken = seenCsrf;
            }
            if (isTargetProcedure(url.pathname)) {
              const type = hdrs.get('content-type')?.split(';')[0].trim();
              const body = rewriteBody(init.body, type);
              if (body !== init.body) nextInit = { ...init, body };
            }
          }
        }
      } catch {
        // 未识别的请求格式交回宿主原样发送。
      }
      return nextInit === init
        ? nativeFetch.apply(this, arguments)
        : nativeFetch.call(this, input, nextInit);
    }

    function sendWithContextWindow(data) {
      let nextData = data;
      try {
        if (typeof data === 'string' && (data.includes(sendPath) || data.includes(startPath))) {
          const url = new URL(this.url);
          const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          if (url.protocol === protocol && url.host === window.location.host &&
              url.pathname === '/connect-websocket') {
            const frame = JSON.parse(data);
            if (frame.type === 'start' && frame.stream === false && isTargetProcedure(frame.procedure) &&
                updatePayload(frame.payload)) {
              nextData = JSON.stringify(frame);
            }
          }
        }
      } catch {
        // 未识别的帧交回宿主原样发送。
      }
      return nativeSend.call(this, nextData);
    }

    state = window[key] = {
      bootId,
      rules: { ...safeFallback },
      serviceUrl: window.location.origin + servicePath,
      isAttached() {
        return (typeof nativeFetch !== 'function' || window.fetch === fetchWithContextWindow) &&
          (typeof nativeSend !== 'function' || wsProto.send === sendWithContextWindow);
      },
      dispose() {
        clearTimeout(state.timer);
        state.rules = {};
        if (window.fetch === fetchWithContextWindow) window.fetch = nativeFetch;
        if (wsProto?.send === sendWithContextWindow) wsProto.send = nativeSend;
        delete window[key];
      },
    };
    if (typeof nativeFetch === 'function') window.fetch = fetchWithContextWindow;
    if (typeof nativeSend === 'function') wsProto.send = sendWithContextWindow;
  }
  state.preferences = rules;
  state.fallbackRules = safeFallback;
  clearTimeout(state.timer);
  state.timer = setTimeout(() => state.dispose(), 15000);

  if (hasOverrideMode) {
    state.rules = { ...safeOverride };
    return { attached: Boolean(state.isAttached?.()), ruleCount: Object.keys(state.rules).length };
  }

  if (!csrfToken) {
    state.rules = { ...safeFallback };
    return { attached: Boolean(state.isAttached?.()), ruleCount: Object.keys(state.rules).length };
  }

  // App 和 IDE 同时打开时，各窗口优先使用自身宿主上报的档位；若窗口内查询异常则回退后端预解析规则。
  if (state.csrfToken !== csrfToken || Date.now() >= state.refreshAt) {
    if (state.csrfToken !== csrfToken) state.rules = { ...safeFallback };
    state.csrfToken = csrfToken;
    state.refreshAt = Date.now() + 10000;
    state.status = (async () => {
      try {
        const init = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrfToken },
          body: '{}',
          signal: AbortSignal.timeout(1500),
        };
        const call = async (method) => {
          const response = await window.fetch(state.serviceUrl + method, init);
          return response.ok ? response.json() : null;
        };
        const [status, catalog] = await Promise.all([
          call('GetUserStatus'),
          call('GetAvailableModels').catch(() => null),
        ]);
        const userStatus = status?.userStatus;
        const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
        if (!Array.isArray(configs)) return null;
        return getContextWindowModels(configs, catalog?.response?.models);
      } catch {
        return null;
      }
    })();
  }
  const status = state.status;
  const models = await status;
  if (window[key] !== state || state.status !== status) {
    return { attached: Boolean(state?.isAttached?.()), ruleCount: Object.keys(state?.rules || {}).length };
  }
  state.rules = Array.isArray(models)
    ? resolveContextWindowRules(models, state.preferences)
    : { ...state.fallbackRules };
  return { attached: Boolean(state.isAttached?.()), ruleCount: Object.keys(state.rules).length };
}

export function createContextWindowSyncExpression(
  preferences,
  bootId,
  fallbackRules = {},
  allowRemoteHost = false,
  overrideRules = null
) {
  const safeOverride =
    overrideRules && typeof overrideRules === 'object' && !Array.isArray(overrideRules)
      ? overrideRules
      : null;
  return `(() => {
    ${isContextWindowModelId.toString()}
    ${isContextWindowSettingId.toString()}
    ${isContextWindowOption.toString()}
    ${getContextWindowModels.toString()}
    ${getContextWindowGroups.toString()}
    ${resolveContextWindowOption.toString()}
    ${resolveContextWindowRules.toString()}
    return (${syncHostContextWindows.toString()})(${JSON.stringify(preferences)}, ${JSON.stringify(bootId)}, ${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}, ${JSON.stringify(fallbackRules || {})}, ${JSON.stringify(Boolean(allowRemoteHost))}, ${JSON.stringify(safeOverride)});
  })()`;
}
