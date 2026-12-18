/**
 * @fileoverview Preferences Tab 1: `SettingsGeneralTab.js` ("常规").
 * Manages UI Language (`zh-CN` / `en-US` / `auto`), Theme Accent (`host` + 6 swatches),
 * Panel Font Scale (`sm` / `md` / `lg` / `xl`), Pricing Sync, and Plugin Updates.
 */

import { Panel } from '../../components/ui/Panel.js';
import { InlineFeedback } from '../../components/ui/InlineFeedback.js';
import { SettingRow } from '../../components/settings/SettingRow.js';
import { defineComponent } from '../../core/component.js';
import {
  normalizeClientFontScale,
  normalizeClientThemeAccent,
} from '../../core/appearance.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { formatFxRateCaption, setTokenUnitMode } from '../../core/formatters.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  getEffectiveLocale,
  normalizeI18nLanguage,
  setI18nLanguage,
  t,
} from '../../i18n/index.js';
import {
  CURRENCY_CATALOG,
  DEFAULT_DISPLAY_CURRENCY,
  SUPPORTED_CURRENCY_CODES,
  formatFxRateValue,
  normalizeDisplayCurrency as normalizeClientDisplayCurrency,
  resolveCurrencyRateInfo,
  resolveEffectiveCurrency,
} from '../../../shared/currency-catalog.mjs';
import {
  DEFAULT_TOKEN_UNIT_MODE,
  SUPPORTED_LOCALE_ENTRIES,
  deriveMetricCardStyleFromLayout,
  normalizePluginUpdateMode as normalizeClientUpdateMode,
  normalizeStructurePresetSnapshot,
  normalizeStructurePresets,
  normalizeTokenUnitMode as normalizeClientTokenUnitMode,
} from '../../../shared/settings-normalization.mjs';
import {
  CN_TOKEN_UNITS,
  resolveTokenUnitProfile,
} from '../../../shared/telemetry-display-rules.mjs';
import { saveSettingsPatch } from '../../store/settingsActions.js';
import { triggerCloudSync, triggerFxSync, triggerPluginUpdate } from '../../store/maintenanceActions.js';
import { telemetryStore } from '../../store/telemetryState.js';
import {
  DEEP_DEVELOPER_UNLOCK_TAPS,
  clearPluginUpdateNotice,
  setPluginUpdateNotice,
  uiStore,
  unlockDeepDeveloperMode,
} from '../../store/uiStore.js';
import { ThemeColorPicker } from '../../components/settings/ThemeColorPicker.js';
import {
  StructurePresetBar,
  resolveMatchingStructurePresetId,
} from '../../components/settings/StructurePresetBar.js';
import { HostI18nCard } from '../../components/settings/HostI18nCard.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';

const FX_AUTO_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const DEEP_DEV_TAP_RESET_MS = 1800;

function getLanguageOptions() {
  return [
    { value: 'auto', label: t('settings.gen.langAuto') },
    ...SUPPORTED_LOCALE_ENTRIES.map(({ locale, nativeName }) => ({
      value: locale,
      label: nativeName,
    })),
  ];
}

const currencyDisplayNameCache = new Map();

function getLocalizedCurrencyName(code, locale) {
  const key = `${locale}:${code}`;
  if (currencyDisplayNameCache.has(key)) return currencyDisplayNameCache.get(key);
  let resolved = '';
  if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    try {
      const dn = new Intl.DisplayNames([locale], { type: 'currency' });
      const name = dn.of(code);
      if (name && name !== code) resolved = name;
    } catch {
      resolved = '';
    }
  }
  currencyDisplayNameCache.set(key, resolved);
  return resolved;
}

function getDisplayCurrencyOptions(fxStatus = null) {
  const locale = getEffectiveLocale();
  const autoCode = resolveEffectiveCurrency(DEFAULT_DISPLAY_CURRENCY, locale);
  const autoProfile = CURRENCY_CATALOG[autoCode] || CURRENCY_CATALOG.USD;
  const autoLabel =
    autoCode === 'USD'
      ? t('settings.gen.currencyAutoUsd')
      : t('settings.gen.currencyAuto', {
          code: autoCode,
          symbol: autoProfile.symbol.trim(),
        });
  const autoCaption = formatFxRateCaption({
    displayCurrency: DEFAULT_DISPLAY_CURRENCY,
    locale,
    fxStatus,
  });
  const autoRateInfo = autoCode === 'USD' ? null : resolveCurrencyRateInfo(autoCode, fxStatus);
  const autoRateStr = autoRateInfo
    ? formatFxRateValue(autoRateInfo.rate, autoRateInfo.zeroDecimal)
    : '';
  const usdHint = t('settings.gen.currencyUsdOnlyHint');
  const opts = [
    {
      value: DEFAULT_DISPLAY_CURRENCY,
      label: autoLabel,
      shortLabel: autoLabel,
      subLabel: autoCaption,
      meta: autoRateStr ? `≈ ${autoRateStr}` : '',
      title: autoCaption,
    },
    {
      value: 'USD',
      label: t('settings.gen.currencyUsdOnly'),
      subLabel: usdHint,
      title: usdHint,
      dividerAfter: true,
    },
  ];
  for (const code of SUPPORTED_CURRENCY_CODES) {
    if (code === 'USD') continue;
    const profile = CURRENCY_CATALOG[code];
    const sym = profile?.symbol ? profile.symbol.trim() : '';
    const locName = getLocalizedCurrencyName(code, locale);
    const label = locName ? `${code} (${sym}) · ${locName}` : `${code} (${sym})`;
    const info = resolveCurrencyRateInfo(code, fxStatus);
    const rateStr = formatFxRateValue(info.rate, info.zeroDecimal);
    const caption = formatFxRateCaption({
      displayCurrency: code,
      locale,
      fxStatus,
    });
    opts.push({
      value: code,
      label,
      shortLabel: `${code} (${sym})`,
      subLabel: caption,
      meta: `≈ ${rateStr}`,
      title: caption,
    });
  }
  return opts;
}

function getFontScaleOptions() {
  return [
    { value: 'sm', label: t('settings.gen.fontSm') },
    { value: 'md', label: t('settings.gen.fontMd') },
    { value: 'lg', label: t('settings.gen.fontLg') },
    { value: 'xl', label: t('settings.gen.fontXl') },
  ];
}

function getTokenUnitOptions() {
  const locale = getEffectiveLocale();
  const cjkProfile = CN_TOKEN_UNITS[locale] || CN_TOKEN_UNITS['zh-CN'];
  const cjkUnitsText = `${cjkProfile.tenThousand} / ${cjkProfile.hundredMillion}`;
  const autoProfile = resolveTokenUnitProfile('auto', locale);
  const autoActiveText = autoProfile
    ? `${autoProfile.tenThousand} / ${autoProfile.hundredMillion}`
    : 'k / M / B';
  return [
    {
      value: 'compact',
      label: t('settings.gen.tokenUnitCompact'),
      subLabel: t('settings.gen.tokenUnitCompactSub'),
    },
    {
      value: 'cjk',
      label: t('settings.gen.tokenUnitCjk', { units: cjkUnitsText }),
      subLabel: t('settings.gen.tokenUnitCjkSub', {
        tenThousand: cjkProfile.tenThousand,
        hundredMillion: cjkProfile.hundredMillion,
      }),
    },
    {
      value: 'auto',
      label: t('settings.gen.tokenUnitAuto', { active: autoActiveText }),
      subLabel: t('settings.gen.tokenUnitAutoSub'),
    },
  ];
}

function getUpdateModeOptions() {
  return [
    { value: 'manual', label: t('settings.gen.updateManual') },
    { value: 'auto', label: t('settings.gen.updateAuto') },
    { value: 'off', label: t('settings.gen.updateOff') },
  ];
}

function formatCloudSyncTimeText(tsMs, updatedAt) {
  if (Number(tsMs) > 0) {
    const d = new Date(Number(tsMs));
    const pad = (n) => String(n).padStart(2, '0');
    const timeStr = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return t('settings.gen.syncAt', { time: timeStr });
  }
  if (updatedAt) {
    return t('settings.gen.pubAt', { date: String(updatedAt).slice(0, 10) });
  }
  return t('settings.gen.defaultPricing');
}

export const SettingsGeneralTab = defineComponent({
  name: 'SettingsGeneralTab',
  setup({ props, onCleanup }) {
    let disposed = false;
    let draftLanguage = 'auto';
    let draftDisplayCurrency = DEFAULT_DISPLAY_CURRENCY;
    let draftTokenUnitMode = DEFAULT_TOKEN_UNIT_MODE;
    let draftThemeAccent = 'host';
    let draftFontScale = 'md';
    let draftPluginUpdateMode = 'manual';
    let draftStructurePresets = [];
    let activePresetId = '';
    let latestSettings = null;
    let latestCloudStatus = null;
    let latestFxStatus = null;
    let fxAutoSyncInFlight = false;
    let fxAutoSyncAttemptedAt = 0;
    let appearanceSaveSeq = 0;
    let activeCloudErrorSig = '';
    let dismissedCloudErrorSig = '';
    let versionTapCount = 0;
    let lastVersionTapAtMs = 0;
    let versionTapResetTimer = null;

    const appearanceStatusText = h('span', {
      className: 'text-muted settings-feedback-text',
      text: '',
    });
    const cloudStatusMsg = h('span', {
      className: 'text-muted settings-feedback-text',
      text: '',
    });

    const appearanceFeedback = InlineFeedback({ node: appearanceStatusText, onCleanup });
    const cloudFeedback = InlineFeedback({ node: cloudStatusMsg, durationMs: 3500, onCleanup });
    const showAppearanceFeedback = appearanceFeedback.show;
    const showCloudFeedback = cloudFeedback.show;

    // --- Card 1: 界面与外观 ---
    const appearanceTitleEl = h('span', { text: t('settings.gen.appearanceTitle') });
    const langLabelEl = h('span', { className: 'form-label', text: t('settings.gen.language') });
    const langDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.gen.languageDesc'),
    });
    const currencyLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.gen.currencyLabel'),
    });
    const currencyDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.gen.currencyDesc'),
    });
    const tokenUnitLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.gen.tokenUnitLabel'),
    });
    const tokenUnitDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.gen.tokenUnitDesc'),
    });
    const accentLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.gen.themeAccent'),
    });
    const accentDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.gen.themeAccentDesc'),
    });
    const fontLabelEl = h('span', { className: 'form-label', text: t('settings.gen.fontScale') });
    const fontDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.gen.fontScaleDesc'),
    });
    const presetLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.str.presetLabel'),
    });
    const presetDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.gen.presetDesc'),
    });

    async function saveAppearancePatch(patch, { notifyLayout = false } = {}) {
      const saveToken = ++appearanceSaveSeq;
      showAppearanceFeedback(t('settings.saving'), 0);
      try {
        await saveSettingsPatch(patch);
        if (disposed) return;
        if (saveToken === appearanceSaveSeq) showAppearanceFeedback(t('settings.saved'), 1500);
        if (notifyLayout) props.onLayoutChange?.();
      } catch (error) {
        console.error('Appearance setting save failed', Object.keys(patch), error);
        if (disposed) return;
        if (latestSettings) renderSettings(latestSettings);
        if (saveToken === appearanceSaveSeq) showAppearanceFeedback(t('settings.saveFailed'), 2500);
      }
    }

    const languageSwitch = CustomSelect({
      ariaLabel: t('settings.gen.language'),
      icon: 'globe',
      modelValue: draftLanguage,
      options: getLanguageOptions(),
      onUpdateModelValue: async (val) => {
        const nextLang = normalizeI18nLanguage(val);
        draftLanguage = nextLang;
        setI18nLanguage(nextLang);
        languageSwitch.setValue(nextLang);
        syncCurrencyControls();
        syncTokenUnitControls();
        await saveAppearancePatch({ language: nextLang });
      },
    });

    const currencySelect = CustomSelect({
      ariaLabel: t('settings.gen.currencyLabel'),
      modelValue: draftDisplayCurrency,
      options: getDisplayCurrencyOptions(latestFxStatus),
      onUpdateModelValue: async (val) => {
        const nextCurrency = normalizeClientDisplayCurrency(val);
        draftDisplayCurrency = nextCurrency;
        syncCurrencyControls();
        maybeAutoRefreshFx();
        await saveAppearancePatch({ displayCurrency: nextCurrency });
      },
    });

    const tokenUnitSelect = CustomSelect({
      ariaLabel: t('settings.gen.tokenUnitLabel'),
      modelValue: draftTokenUnitMode,
      options: getTokenUnitOptions(),
      onUpdateModelValue: async (val) => {
        const nextMode = normalizeClientTokenUnitMode(val);
        draftTokenUnitMode = nextMode;
        setTokenUnitMode(nextMode);
        syncTokenUnitControls();
        await saveAppearancePatch({ tokenUnitMode: nextMode });
      },
    });

    function isFxStatusStale(fx) {
      if (!fx || typeof fx !== 'object') return true;
      if (fx.source === 'builtin') return true;
      const fetchedAt = Number(fx.fetchedAtMs || 0);
      return !(fetchedAt > 0) || Date.now() - fetchedAt > FX_AUTO_REFRESH_TTL_MS;
    }

    function maybeAutoRefreshFx() {
      if (disposed || fxAutoSyncInFlight) return;
      const effectiveCode = resolveEffectiveCurrency(draftDisplayCurrency, getEffectiveLocale());
      if (effectiveCode === 'USD') return;
      if (!isFxStatusStale(latestFxStatus)) return;
      if (fxAutoSyncAttemptedAt > 0 && Date.now() - fxAutoSyncAttemptedAt < 5 * 60 * 1000) return;
      fxAutoSyncInFlight = true;
      fxAutoSyncAttemptedAt = Date.now();
      Promise.resolve(triggerFxSync())
        .then((res) => {
          if (disposed) return;
          if (res?.fxStatus) {
            latestFxStatus = res.fxStatus;
            syncCurrencyControls();
          }
        })
        .catch(() => {})
        .finally(() => {
          fxAutoSyncInFlight = false;
        });
    }

    function syncCurrencyControls() {
      currencySelect.setProps({
        ariaLabel: t('settings.gen.currencyLabel'),
        modelValue: draftDisplayCurrency,
        options: getDisplayCurrencyOptions(latestFxStatus),
      });
    }

    function syncTokenUnitControls() {
      tokenUnitSelect.setProps({
        ariaLabel: t('settings.gen.tokenUnitLabel'),
        modelValue: draftTokenUnitMode,
        options: getTokenUnitOptions(),
      });
    }

    syncCurrencyControls();
    syncTokenUnitControls();

    const themeColorPicker = ThemeColorPicker({
      modelValue: draftThemeAccent,
      onUpdateModelValue: async (val) => {
        const nextAccent = normalizeClientThemeAccent(val);
        draftThemeAccent = nextAccent;
        themeColorPicker.refs.setValue(nextAccent);
        await saveAppearancePatch({ themeAccent: nextAccent });
      },
    });

    const fontScaleSwitch = SegmentedControl({
      ariaLabel: t('settings.gen.fontScale'),
      modelValue: draftFontScale,
      options: getFontScaleOptions(),
      onUpdateModelValue: async (val) => {
        const nextScale = normalizeClientFontScale(val);
        draftFontScale = nextScale;
        fontScaleSwitch.setValue(nextScale);
        await saveAppearancePatch({ fontScale: nextScale }, { notifyLayout: true });
      },
    });

    const presetBar = StructurePresetBar({
      activePresetId,
      customPresets: draftStructurePresets,
      onApplyPreset: (preset) => {
        const snap = normalizeStructurePresetSnapshot(preset?.snapshot || {});
        const patch = {
          ...snap,
          showTopbarMultiSession: snap.topbarMultiSessionMode !== 'hide',
          overviewMetricStyle: deriveMetricCardStyleFromLayout(
            snap.overviewMetricRows,
            snap.overviewMetrics,
            snap.overviewMetricSizes
          ),
          hoverMetricStyle: deriveMetricCardStyleFromLayout(
            snap.hoverMetricRows,
            snap.hoverMetrics,
            snap.hoverMetricSizes
          ),
        };
        activePresetId = String(preset?.id || '');
        latestSettings = { ...(latestSettings || {}), ...patch };
        presetBar.setProps({ activePresetId, customPresets: draftStructurePresets });
        void saveAppearancePatch(patch, { notifyLayout: true });
      },
      onSavePreset: (name) => {
        const snapshot = normalizeStructurePresetSnapshot(latestSettings || {});
        const id = `custom_${Date.now().toString(36)}`;
        draftStructurePresets = normalizeStructurePresets([
          ...draftStructurePresets,
          { id, name, snapshot },
        ]);
        activePresetId = id;
        latestSettings = { ...(latestSettings || {}), structurePresets: draftStructurePresets };
        presetBar.setProps({ activePresetId, customPresets: draftStructurePresets });
        void saveAppearancePatch({ structurePresets: draftStructurePresets });
      },
      onDeletePreset: (id) => {
        draftStructurePresets = draftStructurePresets.filter((p) => p.id !== id);
        if (activePresetId === id) {
          activePresetId = resolveMatchingStructurePresetId(latestSettings, draftStructurePresets);
        }
        latestSettings = { ...(latestSettings || {}), structurePresets: draftStructurePresets };
        presetBar.setProps({ activePresetId, customPresets: draftStructurePresets });
        void saveAppearancePatch({ structurePresets: draftStructurePresets });
      },
    });

    const appearancePanel = Panel({
      title: [createSvgIcon('sliders', { size: 13 }), appearanceTitleEl],
      actions: appearanceStatusText,
      content: [
      SettingRow({
        label: langLabelEl,
        subtitle: langDescEl,
        control: languageSwitch.el,
        inline: true,
        wrapNarrow: true,
      }).el,
      SettingRow({
        label: currencyLabelEl,
        subtitle: currencyDescEl,
        control: currencySelect.el,
        inline: true,
        wrapNarrow: true,
      }).el,
      SettingRow({
        label: tokenUnitLabelEl,
        subtitle: tokenUnitDescEl,
        control: tokenUnitSelect.el,
        inline: true,
        wrapNarrow: true,
      }).el,
      SettingRow({
        label: accentLabelEl,
        subtitle: accentDescEl,
        control: themeColorPicker.el,
        inline: true,
        wrapNarrow: true,
      }).el,
      SettingRow({
        label: fontLabelEl,
        subtitle: fontDescEl,
        control: fontScaleSwitch.el,
        inline: true,
        wrapNarrow: true,
      }).el,
      SettingRow({
        label: presetLabelEl,
        subtitle: presetDescEl,
        control: presetBar.el,
        inline: true,
        wrapNarrow: true,
      }).el,
    ] }).el;

    // --- Card 2: 版本更新 ---
    const updateTitleEl = h('span', { text: t('settings.gen.updateTitle') });
    const updateModeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.gen.updateMode'),
    });
    const pricingCellLabelEl = h('span', {
      className: 'cell-label',
      text: t('settings.gen.pricingLabel'),
    });
    const versionCellLabelEl = h('span', {
      className: 'cell-label',
      text: t('settings.gen.versionLabel'),
    });

    const autoUpdateSelect = CustomSelect({
      modelValue: 'manual',
      icon: 'refresh',
      options: getUpdateModeOptions(),
      onUpdateModelValue: async (val) => {
        const nextMode = normalizeClientUpdateMode(val);
        draftPluginUpdateMode = nextMode;
        autoUpdateSelect.setValue(nextMode);
        if (latestCloudStatus) {
          renderCloudStatus(latestCloudStatus);
        }
        showCloudFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({
            pluginUpdateMode: nextMode,
            autoUpdatePlugin: nextMode === 'auto',
          });
          if (disposed) return;
          showCloudFeedback(t('settings.saved'), 1800);
        } catch (error) {
          console.error('General setting operation failed', error);
          if (disposed) return;
          if (latestSettings) renderSettings(latestSettings);
          if (latestCloudStatus) renderCloudStatus(latestCloudStatus);
          showCloudFeedback(t('settings.saveFailed'), 2500);
        }
      },
    });

    const pricingCountVal = h('strong', { className: 'cell-value', text: '—' });
    const pricingSyncSub = h('span', { className: 'cell-sub', text: t('quota.loading') });
    const versionVal = h('strong', { className: 'cell-value', text: '—' });
    const versionSub = h('span', { className: 'cell-sub', text: t('settings.gen.checkingBtn') });

    const syncPricingBtnText = h('span', { text: t('settings.gen.syncBtn') });
    const syncPricingBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          patchAttr(syncPricingBtn, 'disabled', true);
          patchText(syncPricingBtnText, t('settings.gen.syncingBtn'));
          showCloudFeedback(t('settings.gen.syncingMsg'), 0);
          try {
            const res = await triggerCloudSync();
            if (disposed) return;
            const cs = res?.cloudStatus;
            if (res?.ok && cs) {
              showCloudFeedback(t('settings.gen.syncedMsg', { count: cs.modelCount }), 3500);
            } else {
              showCloudFeedback(cs?.lastSyncError || t('settings.gen.syncFallbackMsg'), 4500);
            }
          } catch (err) {
            console.error('General setting operation failed', err);
            if (disposed) return;
            showCloudFeedback(err?.message || t('settings.gen.syncFallbackMsg'), 4500);
          } finally {
            if (!disposed) {
              patchAttr(syncPricingBtn, 'disabled', false);
              patchText(syncPricingBtnText, t('settings.gen.syncBtn'));
            }
          }
        },
      },
      [createSvgIcon('refresh', { size: 12 }), syncPricingBtnText]
    );

    let isUpdateClickBusy = false;
    const updatePluginBtnText = h('span', { text: t('settings.gen.checkUpdateBtn') });
    const updatePluginBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (isUpdateClickBusy) return;
          isUpdateClickBusy = true;
          patchAttr(updatePluginBtn, 'disabled', true);
          try {
            if (!latestCloudStatus?.updateAvailable) {
              patchText(updatePluginBtnText, t('settings.gen.checkingBtn'));
              showCloudFeedback(t('settings.gen.checkingMsg'), 0);
              const syncRes = await triggerCloudSync();
              if (disposed) return;
              const cs = syncRes?.cloudStatus || latestCloudStatus;
              if (cs) {
                latestCloudStatus = cs;
                renderCloudStatus(cs);
              }
              if (!syncRes?.ok && cs?.lastSyncError) {
                showCloudFeedback(
                  t('settings.gen.checkFailedMsg', { err: cs.lastSyncError }),
                  5000
                );
                return;
              }
              if (!cs?.updateAvailable) {
                const curVer = cs?.currentPluginVersion || '1.4.4';
                showCloudFeedback(t('settings.gen.upToDateMsg', { ver: curVer }), 4500);
                return;
              }
            }
            patchText(updatePluginBtnText, t('capsule.updating'));
            clearPluginUpdateNotice();
            showCloudFeedback(t('settings.gen.downloadingMsg'), 0);
            const res = await triggerPluginUpdate();
            if (disposed) return;
            if (res?.cloudStatus) {
              latestCloudStatus = res.cloudStatus;
            }
            if (res?.ok) {
              clearPluginUpdateNotice();
              dismissedCloudErrorSig = activeCloudErrorSig;
              showCloudFeedback(res.message || t('settings.gen.updatedRestartMsg'), 5000);
            } else {
              cloudFeedback.clear();
              setPluginUpdateNotice(res?.message || t('settings.gen.updateSkippedMsg'), {
                tone: res?.skipped ? 'warn' : 'error',
              });
            }
          } catch (err) {
            console.error('General setting operation failed', err);
            if (disposed) return;
            cloudFeedback.clear();
            setPluginUpdateNotice(err?.message || t('settings.gen.updateFailedMsg'), {
              tone: 'error',
            });
          } finally {
            isUpdateClickBusy = false;
            if (!disposed) {
              patchAttr(updatePluginBtn, 'disabled', false);
              renderCloudStatus(latestCloudStatus);
            }
          }
        },
      },
      [createSvgIcon('arrow-down', { size: 12 }), updatePluginBtnText]
    );

    const updateAlertText = h('span', { className: 'cloud-update-alert-text', text: '' });
    const updateAlertCloseBtn = h(
      'button',
      {
        type: 'button',
        className: 'cloud-update-alert-close',
        'aria-label': t('export.closeToast'),
        title: t('export.closeToast'),
        onClick: () => {
          dismissedCloudErrorSig = activeCloudErrorSig;
          clearPluginUpdateNotice();
          renderUpdateAlert();
        },
      },
      [createSvgIcon('close', { size: 11 })]
    );
    const updateAlertBox = h(
      'div',
      {
        className: 'cloud-update-alert',
        role: 'alert',
        hidden: true,
      },
      [createSvgIcon('warning', { size: 13 }), updateAlertText, updateAlertCloseBtn]
    );

    function clearVersionTapSequence() {
      versionTapCount = 0;
      lastVersionTapAtMs = 0;
      if (versionTapResetTimer) {
        clearTimeout(versionTapResetTimer);
        versionTapResetTimer = null;
      }
    }

    function handleVersionCellTap() {
      const devModeOn = Boolean(
        latestSettings?.developerModeEnabled === true ||
          telemetryStore.getState().telemetry?.settings?.developerModeEnabled === true
      );
      if (!devModeOn) {
        clearVersionTapSequence();
        return;
      }
      const now = Date.now();
      if (!lastVersionTapAtMs || now - lastVersionTapAtMs > DEEP_DEV_TAP_RESET_MS) {
        versionTapCount = 0;
      }
      lastVersionTapAtMs = now;
      versionTapCount += 1;
      if (versionTapResetTimer) {
        clearTimeout(versionTapResetTimer);
      }
      versionTapResetTimer = setTimeout(() => {
        versionTapResetTimer = null;
        versionTapCount = 0;
        lastVersionTapAtMs = 0;
      }, DEEP_DEV_TAP_RESET_MS);

      if (uiStore.getState().deepDeveloperUnlocked === true) {
        if (versionTapCount >= DEEP_DEVELOPER_UNLOCK_TAPS) {
          clearVersionTapSequence();
          unlockDeepDeveloperMode({ navigate: true });
        } else if (versionTapCount >= 4) {
          showCloudFeedback(t('settings.gen.deepDevAlreadyOpen'), 1600);
        }
        return;
      }

      if (versionTapCount < 4) return;
      if (versionTapCount < DEEP_DEVELOPER_UNLOCK_TAPS) {
        const remaining = DEEP_DEVELOPER_UNLOCK_TAPS - versionTapCount;
        showCloudFeedback(t('settings.gen.deepDevTapHint', { count: remaining }), 1600);
        return;
      }
      clearVersionTapSequence();
      showCloudFeedback(t('settings.gen.deepDevUnlocked'), 2200);
      unlockDeepDeveloperMode({ navigate: true });
    }

    const versionCellEl = h(
      'div',
      {
        className: 'matrix-cell',
        onMouseDown: (e) => {
          if (Number(e?.detail || 0) > 1 && typeof e?.preventDefault === 'function') {
            e.preventDefault();
          }
        },
        onClick: handleVersionCellTap,
      },
      [versionCellLabelEl, versionVal, versionSub]
    );

    const cloudPanel = Panel({
      title: [createSvgIcon('bolt', { size: 13 }), updateTitleEl],
      actions: cloudStatusMsg,
      content: [
      SettingRow({ label: updateModeLabelEl, control: autoUpdateSelect.el, inline: true }).el,
      h('div', { className: 'dual-grid' }, [
        h('div', { className: 'matrix-cell' }, [
          pricingCellLabelEl,
          pricingCountVal,
          pricingSyncSub,
        ]),
        versionCellEl,
      ]),
      updateAlertBox,
      h('div', { className: 'cloud-actions-row' }, [syncPricingBtn, updatePluginBtn]),
    ] }).el;

    const hostI18nCard = HostI18nCard({
      onLayoutChange: () => props.onLayoutChange?.(),
    });

    const rootEl = h('div', { className: 'settings-tab-stack' }, [
      appearancePanel,
      hostI18nCard.el,
      cloudPanel,
    ]);

    function renderSettings(settings, windowBridge = null, hostPlatform = 'win32') {
      if (windowBridge || hostPlatform) {
        hostI18nCard.refs.renderBridgeStatus(windowBridge, hostPlatform);
      }
      if (!settings) return;
      latestSettings = settings;
      draftLanguage = normalizeI18nLanguage(settings.language);
      draftDisplayCurrency = normalizeClientDisplayCurrency(settings.displayCurrency);
      draftTokenUnitMode = normalizeClientTokenUnitMode(settings.tokenUnitMode);
      setTokenUnitMode(draftTokenUnitMode);
      draftThemeAccent = normalizeClientThemeAccent(settings.themeAccent);
      draftFontScale = normalizeClientFontScale(settings.fontScale);
      draftPluginUpdateMode = normalizeClientUpdateMode(
        settings.pluginUpdateMode,
        settings.autoUpdatePlugin
      );
      draftStructurePresets = normalizeStructurePresets(settings.structurePresets);
      activePresetId = resolveMatchingStructurePresetId(
        settings,
        draftStructurePresets,
        activePresetId
      );

      languageSwitch.setProps({
        ariaLabel: t('settings.gen.language'),
        modelValue: draftLanguage,
        options: getLanguageOptions(),
      });
      syncCurrencyControls();
      syncTokenUnitControls();
      themeColorPicker.refs.setValue(draftThemeAccent);
      fontScaleSwitch.setProps({
        modelValue: draftFontScale,
        options: getFontScaleOptions(),
      });
      presetBar.setProps({
        activePresetId,
        customPresets: draftStructurePresets,
      });
      autoUpdateSelect.setProps({
        modelValue: draftPluginUpdateMode,
        options: getUpdateModeOptions(),
      });
    }

    function renderFxStatus(fx) {
      if (!fx) return;
      latestFxStatus = fx;
      syncCurrencyControls();
      maybeAutoRefreshFx();
    }

    function resolveBackendUpdateFailure(cs) {
      if (!cs) return null;
      const msg =
        cs.lastUpdateError ||
        (cs.lastUpdateResult?.ok === false && cs.lastUpdateResult?.message
          ? cs.lastUpdateResult.message
          : '');
      if (!msg) return null;
      return {
        message: String(msg),
        tone: cs.lastUpdateResult?.skipped ? 'warn' : 'error',
        sig: `${Number(cs.lastUpdateResult?.updatedAtMs || 0)}|${msg}`,
      };
    }

    function renderUpdateAlert() {
      const uiNotice = uiStore.getState().pluginUpdateNotice;
      const backendFail = resolveBackendUpdateFailure(latestCloudStatus);
      activeCloudErrorSig = backendFail?.sig || '';
      const active =
        uiNotice?.message
          ? { message: uiNotice.message, tone: uiNotice.tone || 'error' }
          : backendFail && backendFail.sig !== dismissedCloudErrorSig
            ? { message: backendFail.message, tone: backendFail.tone }
            : null;
      const wasHidden = updateAlertBox.hasAttribute('hidden');
      if (!active) {
        patchText(updateAlertText, '');
        patchAttr(updateAlertBox, 'hidden', true);
        patchClasses(updateAlertBox, { 'is-warn': false });
      } else {
        patchText(updateAlertText, active.message);
        patchClasses(updateAlertBox, { 'is-warn': active.tone === 'warn' });
        patchAttr(updateAlertBox, 'hidden', false);
      }
      if (wasHidden !== updateAlertBox.hasAttribute('hidden')) {
        props.onLayoutChange?.();
      }
    }

    function renderCloudStatus(cs) {
      if (!cs) return;
      latestCloudStatus = cs;
      const srcLabel =
        cs.source === 'remote'
          ? t('settings.gen.srcRemote')
          : cs.source === 'local'
            ? t('settings.gen.srcLocal')
            : t('settings.gen.srcDefault');
      patchText(pricingCountVal, t('settings.gen.modelCount', { count: cs.modelCount || 0 }));
      patchText(
        pricingSyncSub,
        `${srcLabel} · ${formatCloudSyncTimeText(cs.lastSyncedAtMs, cs.catalogUpdatedAt)}`
      );

      const curVer = cs.currentPluginVersion || '';
      const latVer = cs.latestPluginVersion || curVer;
      const modeTag = cs.installMode === 'git' ? 'Git' : 'ZIP';
      const updatingNow = isUpdateClickBusy || Boolean(cs.isUpdating);
      patchText(versionVal, curVer ? `v${curVer}` : '—');
      if (cs.updateAvailable && draftPluginUpdateMode !== 'off') {
        patchText(versionSub, t('settings.gen.canUpgradeSub', { ver: latVer, mode: modeTag }));
        patchClasses(versionSub, { 'accent-ok': true });
        patchText(updatePluginBtnText, updatingNow ? t('capsule.updating') : t('settings.gen.upgradeToBtn', { ver: latVer }));
        patchClasses(updatePluginBtn, { 'btn-primary': true, 'btn-secondary': false });
      } else if (draftPluginUpdateMode === 'off') {
        patchText(versionSub, t('settings.gen.updateOffSub', { mode: modeTag }));
        patchClasses(versionSub, { 'accent-ok': false });
        patchText(
          updatePluginBtnText,
          updatingNow
            ? t('capsule.updating')
            : cs.updateAvailable
              ? t('settings.gen.manualUpgradeBtn', { ver: latVer })
              : t('settings.gen.checkUpdateBtn')
        );
        patchClasses(updatePluginBtn, { 'btn-primary': false, 'btn-secondary': true });
      } else {
        patchText(
          versionSub,
          cs.lastSyncError
            ? t('settings.gen.checkFailedMsg', { err: cs.lastSyncError })
            : t('settings.gen.latestSub', { mode: modeTag })
        );
        patchClasses(versionSub, { 'accent-ok': false });
        patchText(updatePluginBtnText, updatingNow ? t('capsule.updating') : t('settings.gen.checkUpdateBtn'));
        patchClasses(updatePluginBtn, { 'btn-primary': false, 'btn-secondary': true });
      }
      patchAttr(updatePluginBtn, 'disabled', updatingNow);

      renderUpdateAlert();
    }

    function refreshLabels() {
      patchText(appearanceTitleEl, t('settings.gen.appearanceTitle'));
      patchText(langLabelEl, t('settings.gen.language'));
      patchText(langDescEl, t('settings.gen.languageDesc'));
      patchText(currencyLabelEl, t('settings.gen.currencyLabel'));
      patchText(currencyDescEl, t('settings.gen.currencyDesc'));
      patchText(tokenUnitLabelEl, t('settings.gen.tokenUnitLabel'));
      patchText(tokenUnitDescEl, t('settings.gen.tokenUnitDesc'));
      patchText(accentLabelEl, t('settings.gen.themeAccent'));
      patchText(accentDescEl, t('settings.gen.themeAccentDesc'));
      patchText(fontLabelEl, t('settings.gen.fontScale'));
      patchText(fontDescEl, t('settings.gen.fontScaleDesc'));
      patchText(presetLabelEl, t('settings.str.presetLabel'));
      patchText(presetDescEl, t('settings.gen.presetDesc'));
      patchText(updateTitleEl, t('settings.gen.updateTitle'));
      patchText(updateModeLabelEl, t('settings.gen.updateMode'));
      patchText(pricingCellLabelEl, t('settings.gen.pricingLabel'));
      patchText(versionCellLabelEl, t('settings.gen.versionLabel'));
      patchAttr(updateAlertCloseBtn, 'aria-label', t('export.closeToast'));
      patchAttr(updateAlertCloseBtn, 'title', t('export.closeToast'));
      if (!syncPricingBtn.hasAttribute('disabled')) {
        patchText(syncPricingBtnText, t('settings.gen.syncBtn'));
      }
      languageSwitch.setProps({
        ariaLabel: t('settings.gen.language'),
        modelValue: draftLanguage,
        options: getLanguageOptions(),
      });
      syncCurrencyControls();
      syncTokenUnitControls();
      themeColorPicker.refs.refreshLabels();
      fontScaleSwitch.setProps({
        modelValue: draftFontScale,
        options: getFontScaleOptions(),
      });
      autoUpdateSelect.setProps({
        modelValue: draftPluginUpdateMode,
        options: getUpdateModeOptions(),
      });
      if (latestCloudStatus) {
        renderCloudStatus(latestCloudStatus);
      } else {
        patchText(pricingSyncSub, t('quota.loading'));
      }
      hostI18nCard.refs.refreshLabels();
    }

    const unsubPluginUpdateNotice = uiStore.subscribe(
      (st) => st.pluginUpdateNotice,
      () => renderUpdateAlert()
    );

    onCleanup(() => {
      disposed = true;
      appearanceSaveSeq += 1;
      clearVersionTapSequence();
      unsubPluginUpdateNotice();
      languageSwitch.destroy();
      currencySelect.destroy();
      tokenUnitSelect.destroy();
      themeColorPicker.destroy();
      fontScaleSwitch.destroy();
      presetBar.destroy();
      autoUpdateSelect.destroy();
      hostI18nCard.destroy();
    });

    return {
      el: rootEl,
      refs: {
        languageSwitch,
        currencySelect,
        tokenUnitSelect,
        themeColorPicker,
        fontScaleSwitch,
        presetBar,
        autoUpdateSelect,
        syncPricingBtn,
        updatePluginBtn,
        versionCellEl,
        cloudPanel,
        updateAlertBox,
        hostI18nCard,
        beginHostI18nVisit: () => hostI18nCard.refs.beginVisit(),
        loadHostI18n: (force = false) => hostI18nCard.refs.load(force),
        renderSettings,
        renderFxStatus,
        renderCloudStatus,
        refreshLabels,
      },
    };
  },
});
