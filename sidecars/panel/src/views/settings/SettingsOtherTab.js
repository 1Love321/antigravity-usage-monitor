/**
 * @fileoverview Preferences Tab 3: `SettingsOtherTab.js` ("其他").
 * Houses Model Identifier Formatting, Per-Model Context Windows,
 * Local Trajectory Cache Rebuild, and Two-Step Factory Preference Reset.
 */

import { Panel } from '../../components/ui/Panel.js';
import { InlineFeedback } from '../../components/ui/InlineFeedback.js';
import { SettingRow } from '../../components/settings/SettingRow.js';
import { captureEndpointContext } from '../../store/telemetryActions.js';
import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { setTokenUnitMode } from '../../core/formatters.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { setI18nLanguage, t } from '../../i18n/index.js';
import {
  isRiskyAccountEntryOpen,
  isRiskyAutoCompactEntryOpen,
  isRiskyContextWindowEntryOpen,
  normalizeAutoConfigureLaunch as normalizeClientAutoConfigureLaunch,
  normalizeEnableRemoteSshTelemetry as normalizeClientEnableRemoteSshTelemetry,
  normalizeExperimentalQuotaReservation as normalizeClientExperimentalQuotaReservation,
} from '../../../shared/settings-normalization.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../../core/settingsBackup.js';
import {
  copyTextWithFeedback,
  exportTextFileWithFeedback,
} from '../../core/fileExportClient.js';
import { fetchQuotaReservationLog } from '../../store/sessionActions.js';
import { rebuildTrajectoryCache, triggerBridgeHostRelaunch } from '../../store/maintenanceActions.js';
import { resetAllSettings, saveModelContextWindow, saveSettingsPatch } from '../../store/settingsActions.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import { BridgeStatusNotice } from '../../components/settings/BridgeStatusNotice.js';
import { ModelDisplayCard } from '../../components/settings/ModelDisplayCard.js';
import { NetworkProxyCard } from '../../components/settings/NetworkProxyCard.js';
import { PromptCacheAlertConfig } from '../../components/settings/PromptCacheAlertConfig.js';
import { lockDeepDeveloperMode } from '../../store/uiStore.js';

function formatQuotaReservationLogForClipboard(snapshot) {
  const safe = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const buckets = Array.isArray(safe.buckets) ? safe.buckets : [];
  const events = Array.isArray(safe.events) ? safe.events : [];
  const bucketLines = buckets.map((b) => `    ${JSON.stringify(b)}`).join(',\n');
  const eventLines = events.map((e) => `    ${JSON.stringify(e)}`).join(',\n');
  return [
    '{',
    `  "generatedAt": ${JSON.stringify(safe.generatedAt || new Date().toISOString())},`,
    `  "count": ${events.length},`,
    `  "buckets": [${bucketLines ? `\n${bucketLines}\n  ` : ''}],`,
    `  "events": [${eventLines ? `\n${eventLines}\n  ` : ''}]`,
    '}',
  ].join('\n');
}

export const SettingsOtherTab = defineComponent({
  name: 'SettingsOtherTab',
  setup({ onCleanup, getProps }) {
    let disposed = false;
    let draftAutoConfigureLaunch = true;
    let draftEnableRemoteSshTelemetry = true;
    let draftDetectExternalQuotaUsage = false;
    let draftEnableCliUsageHook = false;
    let draftExperimentalQuotaReservation = true;
    let draftDeveloperModeEnabled = false;
    let draftRiskyFeaturesEnabled = false;
    let draftRiskyContextWindowEnabled = false;
    let draftRiskyAutoCompactEnabled = false;
    let draftRiskyAccountEnabled = false;
    let savingDeveloperGate = false;
    let draftContextRiskAccepted = false;
    let acceptingContextRisk = false;
    let draftContextMainEnabled = true;
    let draftContextSwarmEnabled = false;
    let savingContextScope = false;
    let latestSettings = null;
    let latestWindowBridge = null;
    let latestCloudCodeProxy = null;
    let latestCacheRebuild = null;
    let latestNetworkProxy = null;
    let latestCliStatusLine = null;
    let latestCliUsageHook = null;
    let latestHostPlatform = 'win32';
    let contextWindowModels = [];
    let contextModelId = '';
    let savingContextWindow = false;
    let contextFeedback = '';
    let resetConfirmTimer = null;
    let resetConfirmArmed = false;
    let isRebuilding = false;
    let wasBackgroundRebuilding = false;
    let isResetting = false;
    let isRemovingMacWrapper = false;

    const modelStatusText = h('span', {
      className: 'text-muted settings-feedback-text',
      text: '',
    });
    const hostStatusText = h('span', {
      className: 'text-muted settings-panel-status',
      text: '',
    });
    const expStatusText = h('span', {
      className: 'text-muted settings-feedback-text',
      text: '',
    });
    const maintStatusText = h('span', {
      className: 'text-muted settings-panel-status',
      text: '',
    });

    const showExpFeedback = InlineFeedback({
      durationMs: 1500, onCleanup,
      node: expStatusText,
    }).show;
    const showModelFeedback = InlineFeedback({
      durationMs: 1500, onCleanup,
      node: modelStatusText,
    }).show;
    const showMaintFeedback = InlineFeedback({
      durationMs: 2500, onCleanup,
      onChange: (text) => { patchText(maintStatusText, text); patchAttr(maintStatusText, 'title', text || null); },
    }).show;
    const showDevFeedback = showMaintFeedback;
    const showHostFeedback = InlineFeedback({
      durationMs: 1800, onCleanup,
      onChange: (text) => { patchText(hostStatusText, text); patchAttr(hostStatusText, 'title', text || null); },
    }).show;

    const preferenceSaveSeqByFeedback = new WeakMap();
    async function savePreferencePatch(patch, showFeedback) {
      const saveToken = (preferenceSaveSeqByFeedback.get(showFeedback) || 0) + 1;
      preferenceSaveSeqByFeedback.set(showFeedback, saveToken);
      showFeedback(t('settings.saving'), 0);
      try {
        await saveSettingsPatch(patch);
        if (!disposed && preferenceSaveSeqByFeedback.get(showFeedback) === saveToken) {
          showFeedback(t('settings.saved'), 1500);
        }
      } catch (error) {
        console.error('Preference setting save failed', Object.keys(patch), error);
        if (disposed) return;
        if (latestSettings) renderSettings(latestSettings);
        if (preferenceSaveSeqByFeedback.get(showFeedback) === saveToken) {
          showFeedback(t('settings.saveFailed'), 2500);
        }
      }
    }

    // --- Card 1: 模型标识显示 ---
    const modelDisplayCard = ModelDisplayCard({
      statusEl: modelStatusText,
      onSavePatch: (patch) => savePreferencePatch(patch, showModelFeedback),
    });
    const modelPanel = modelDisplayCard.el;
    const stepModelSelect = modelDisplayCard.refs.stepModelSelect;

    // --- Card 1.5: 宿主启动自愈与 IDE Remote-SSH ---
    const hostPanelTitleEl = h('span', { text: t('settings.oth.hostTitle') });
    const autoLaunchLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.autoLaunchLabel'),
    });
    const autoLaunchDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.autoLaunchDesc'),
    });
    const autoLaunchToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.autoLaunchLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextEnabled = val === 'on';
        draftAutoConfigureLaunch = nextEnabled;
        autoLaunchToggle.setProps({ modelValue: nextEnabled ? 'on' : 'off' });
        await savePreferencePatch({ autoConfigureLaunch: nextEnabled }, showHostFeedback);
      },
    });

    const remoteSshLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.remoteSshLabel'),
    });
    const remoteSshDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.remoteSshDesc'),
    });
    const remoteSshToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.remoteSshLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextEnabled = val === 'on';
        draftEnableRemoteSshTelemetry = nextEnabled;
        remoteSshToggle.setProps({ modelValue: nextEnabled ? 'on' : 'off' });
        await savePreferencePatch({ enableRemoteSshTelemetry: nextEnabled }, showHostFeedback);
      },
    });

    const detectExternalQuotaLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.detectExternalQuotaLabel'),
    });
    const detectExternalQuotaDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.detectExternalQuotaDesc'),
    });
    const detectExternalQuotaToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.detectExternalQuotaLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextEnabled = val === 'on';
        draftDetectExternalQuotaUsage = nextEnabled;
        detectExternalQuotaToggle.setProps({ modelValue: nextEnabled ? 'on' : 'off' });
        await savePreferencePatch({ detectExternalQuotaUsage: nextEnabled }, showHostFeedback);
      },
    });

    const promptCacheConfig = PromptCacheAlertConfig({
      onLayoutChange: () => getProps().onLayoutChange?.(),
      onSavePatch: (patch) => savePreferencePatch(patch, showHostFeedback),
    });

    const cliUsageHookLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.str.cliUsageHookToggle'),
    });
    const cliUsageHookDescEl = h('span', {
      className: 'settings-action-desc cli-status-hint',
      text: t('settings.str.cliUsageHookHint'),
    });
    const cliUsageHookToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.str.cliUsageHookToggle',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextEnabled = val === 'on';
        draftEnableCliUsageHook = nextEnabled;
        cliUsageHookToggle.setProps({ modelValue: nextEnabled ? 'on' : 'off' });
        syncHostIntegrationRows();
        await savePreferencePatch({ enableCliUsageHook: nextEnabled }, showHostFeedback);
      },
    });
    const cliUsageHookRow = h(
      'div',
      { className: 'settings-action-block', hidden: true },
      [
        h('div', { className: 'settings-action-info' }, [cliUsageHookLabelEl, cliUsageHookDescEl]),
        cliUsageHookToggle.el,
      ]
    );

    const macWrapperLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.macWrapperLabel'),
    });
    const macWrapperDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.macWrapperDesc'),
    });
    const macWrapperRemoveBtnText = h('span', {
      text: t('settings.oth.macRemoveWrapperBtn'),
    });
    const macWrapperRemoveBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (isRemovingMacWrapper) return;
          isRemovingMacWrapper = true;
          patchAttr(macWrapperRemoveBtn, 'disabled', true);
          showHostFeedback(t('settings.saving'), 0);
          try {
            const res = await triggerBridgeHostRelaunch({
              action: 'remove_macos_wrapper',
              product: 'both',
            });
            if (disposed) return;
            if (res && res.ok !== false) {
              latestWindowBridge = {
                ...(latestWindowBridge || {}),
                macWrapperExists: Boolean(res.macWrapperExists),
                macWrapperPaths: Array.isArray(res.macWrapperPaths) ? res.macWrapperPaths : [],
              };
              syncHostIntegrationRows();
              showHostFeedback(t('settings.oth.macWrapperRemovedDone'), 2500);
            } else {
              showHostFeedback(t('settings.saveFailed'), 2500);
            }
          } catch (error) {
            if (error.name !== 'AbortError') console.error('Other setting operation failed', error);
            if (disposed || error.name === 'AbortError') return;
            showHostFeedback(t('settings.saveFailed'), 2500);
          } finally {
            if (!disposed) {
              isRemovingMacWrapper = false;
              patchAttr(macWrapperRemoveBtn, 'disabled', false);
            }
          }
        },
      },
      [createSvgIcon('close', { size: 12 }), macWrapperRemoveBtnText]
    );
    const macWrapperCleanRow = h(
      'div',
      { className: 'settings-action-block', hidden: true },
      [
        h('div', { className: 'settings-action-info' }, [macWrapperLabelEl, macWrapperDescEl]),
        macWrapperRemoveBtn,
      ]
    );

    function syncHostIntegrationRows() {
      const cliInstalled = Boolean(
        latestCliUsageHook?.cliInstalled || latestCliStatusLine?.installed
      );
      patchAttr(cliUsageHookRow, 'hidden', !cliInstalled);
      const hookPreservedCustom = Boolean(latestCliUsageHook?.preservedCustom);
      const hookNotSynced =
        Boolean(latestCliUsageHook) &&
        draftEnableCliUsageHook &&
        !hookPreservedCustom &&
        cliInstalled &&
        !latestCliUsageHook.configured;
      patchClasses(cliUsageHookDescEl, { 'is-warn': hookPreservedCustom || hookNotSynced });
      patchText(
        cliUsageHookDescEl,
        hookPreservedCustom
          ? t('settings.str.cliUsageHookCustomHint')
          : hookNotSynced
            ? t('settings.str.cliUsageHookNotSyncedHint')
            : t('settings.str.cliUsageHookHint')
      );
      const showMacClean =
        String(latestHostPlatform || '').toLowerCase() === 'darwin' &&
        Boolean(latestWindowBridge?.macWrapperExists);
      patchAttr(macWrapperCleanRow, 'hidden', !showMacClean);
    }

    const hostIntegrationPanel = Panel({
      headerClass: 'settings-panel-header',
      title: [createSvgIcon('bolt', { size: 13 }), hostPanelTitleEl],
      actions: hostStatusText,
      content: [
        h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [autoLaunchLabelEl, autoLaunchDescEl]),
          autoLaunchToggle.el,
        ]),
        h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [remoteSshLabelEl, remoteSshDescEl]),
          remoteSshToggle.el,
        ]),
        h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [
            detectExternalQuotaLabelEl,
            detectExternalQuotaDescEl,
          ]),
          detectExternalQuotaToggle.el,
        ]),
        promptCacheConfig.el,
        cliUsageHookRow,
        macWrapperCleanRow,
      ],
    }).el;

    // --- Card 2: 试验性功能 ---
    const expTitleEl = h('span', { text: t('settings.oth.expTitle') });
    const quotaReserveLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.quotaReserveLabel'),
    });
    const quotaReserveBadgeEl = h('span', {
      className: 'settings-experimental-badge',
      text: t('settings.oth.expBadge'),
    });
    const quotaReserveDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.quotaReserveDesc'),
    });
    const quotaReserveLogLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.quotaReserveLogLabel'),
    });
    const quotaReserveLogDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.quotaReserveLogDesc'),
    });
    const exportReserveLogBtnText = h('span', {
      text: t('settings.oth.exportReserveLogBtn'),
    });
    let isExportingReserveLog = false;

    const exportReserveLogBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (isExportingReserveLog) return;
          isExportingReserveLog = true;
          patchAttr(exportReserveLogBtn, 'disabled', true);
          try {
            const snapshot = await fetchQuotaReservationLog();
            if (disposed) return;
            const text = formatQuotaReservationLogForClipboard(snapshot);
            const count = Array.isArray(snapshot?.events) ? snapshot.events.length : 0;
            const successMsg =
              count > 0
                ? t('settings.oth.exportReserveLogCopied', { count })
                : t('settings.oth.exportReserveLogEmpty');
            const ok = await copyTextWithFeedback(text, successMsg);
            if (disposed) return;
            showExpFeedback(ok ? successMsg : t('settings.oth.exportReserveLogFailed'), 2800);
          } catch (error) {
            if (error.name !== 'AbortError') console.error('Other setting operation failed', error);
            if (disposed || error.name === 'AbortError') return;
            showExpFeedback(t('settings.oth.exportReserveLogFailed'), 2800);
          } finally {
            if (!disposed) {
              isExportingReserveLog = false;
              patchAttr(exportReserveLogBtn, 'disabled', false);
            }
          }
        },
      },
      [createSvgIcon('copy', { size: 12 }), exportReserveLogBtnText]
    );

    const quotaReserveToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.quotaReserveLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextEnabled = val === 'on';
        draftExperimentalQuotaReservation = nextEnabled;
        quotaReserveToggle.setProps({
          modelValue: nextEnabled ? 'on' : 'off',
        });
        await savePreferencePatch({ experimentalQuotaReservation: nextEnabled }, showExpFeedback);
      },
    });

    const experimentalPanel = Panel({
      hidden: true,
      title: [createSvgIcon('pulse', { size: 13 }), expTitleEl],
      actions: expStatusText,
      content: [
        h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [
            h('div', { className: 'settings-experimental-label-group' }, [
              quotaReserveLabelEl,
              quotaReserveBadgeEl,
            ]),
            quotaReserveDescEl,
          ]),
          quotaReserveToggle.el,
        ]),
        h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [
            quotaReserveLogLabelEl,
            quotaReserveLogDescEl,
          ]),
          exportReserveLogBtn,
        ]),
      ],
    }).el;

    // --- Developer Options (mounted at the bottom of Cache & Reset card) ---
    const devTitleEl = h('span', {
      className: 'settings-subsection-title',
      text: t('settings.oth.devTitle'),
    });
    const devModeLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.devModeLabel'),
    });
    const riskyFeaturesLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.riskyFeaturesLabel'),
    });
    const riskyFeaturesDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.riskyFeaturesDesc'),
    });
    const riskyContextLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.riskyContextLabel'),
    });
    const riskyContextDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.riskyContextDesc'),
    });
    const riskyAutoCompactLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.riskyAutoCompactLabel'),
    });
    const riskyAutoCompactDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.riskyAutoCompactDesc'),
    });
    const riskyAccountLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.riskyAccountLabel'),
    });
    const riskyAccountDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.riskyAccountDesc'),
    });

    const developerModeToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.devModeLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (savingDeveloperGate) return;
        const nextDev = val === 'on';
        const prevDev = draftDeveloperModeEnabled;
        const prevRisky = draftRiskyFeaturesEnabled;
        const prevRiskyCtx = draftRiskyContextWindowEnabled;
        const prevRiskyAuto = draftRiskyAutoCompactEnabled;
        const prevRiskyAcc = draftRiskyAccountEnabled;
        const prevCtxRisk = draftContextRiskAccepted;
        const prevSwarm = draftContextSwarmEnabled;
        const prevSettings = latestSettings;
        savingDeveloperGate = true;
        draftDeveloperModeEnabled = nextDev;
        if (!nextDev) {
          lockDeepDeveloperMode({ fallbackSubTab: 'other' });
          draftRiskyFeaturesEnabled = false;
          draftRiskyContextWindowEnabled = false;
          draftRiskyAutoCompactEnabled = false;
          draftRiskyAccountEnabled = false;
          draftContextRiskAccepted = false;
          draftContextSwarmEnabled = false;
          latestSettings = {
            ...(latestSettings || {}),
            developerModeEnabled: false,
            riskyFeaturesEnabled: false,
            riskyAccountEnabled: false,
            riskyContextWindowEnabled: false,
            riskyAutoCompactEnabled: false,
            accountSwitchRiskAccepted: false,
            accountAutoSwitchThreshold: 0,
            contextWindowRiskAccepted: false,
            contextWindowSwarmEnabled: false,
            developerExperimentRiskAccepted: false,
            promptCacheAutoCompactRiskAccepted: false,
            promptCacheAutoCompactEnabled: false,
          };
        } else {
          latestSettings = { ...(latestSettings || {}), developerModeEnabled: true };
        }
        renderDeveloperOptions();
        renderContextWindows();
        promptCacheConfig.refs.update({ settings: latestSettings });
        showDevFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ developerModeEnabled: nextDev });
          if (disposed) return;
          showDevFeedback(t('settings.saved'), 1500);
        } catch (error) {
          console.error('Developer mode save failed', error);
          if (disposed) return;
          draftDeveloperModeEnabled = prevDev;
          draftRiskyFeaturesEnabled = prevRisky;
          draftRiskyContextWindowEnabled = prevRiskyCtx;
          draftRiskyAutoCompactEnabled = prevRiskyAuto;
          draftRiskyAccountEnabled = prevRiskyAcc;
          draftContextRiskAccepted = prevCtxRisk;
          draftContextSwarmEnabled = prevSwarm;
          latestSettings = prevSettings;
          showDevFeedback(t('settings.saveFailed'), 2500);
        } finally {
          if (!disposed) {
            savingDeveloperGate = false;
            renderDeveloperOptions();
            renderContextWindows();
            promptCacheConfig.refs.update({ settings: latestSettings });
          }
        }
      },
    });

    const riskyFeaturesToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.riskyFeaturesLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (savingDeveloperGate || !draftDeveloperModeEnabled) return;
        const nextRisky = val === 'on';
        const prevRisky = draftRiskyFeaturesEnabled;
        const prevRiskyCtx = draftRiskyContextWindowEnabled;
        const prevRiskyAuto = draftRiskyAutoCompactEnabled;
        const prevRiskyAcc = draftRiskyAccountEnabled;
        const prevCtxRisk = draftContextRiskAccepted;
        const prevSwarm = draftContextSwarmEnabled;
        const prevSettings = latestSettings;
        savingDeveloperGate = true;
        draftRiskyFeaturesEnabled = nextRisky;
        if (!nextRisky) {
          draftRiskyContextWindowEnabled = false;
          draftRiskyAutoCompactEnabled = false;
          draftRiskyAccountEnabled = false;
          draftContextRiskAccepted = false;
          draftContextSwarmEnabled = false;
          latestSettings = {
            ...(latestSettings || {}),
            riskyFeaturesEnabled: false,
            riskyAccountEnabled: false,
            riskyContextWindowEnabled: false,
            riskyAutoCompactEnabled: false,
            accountSwitchRiskAccepted: false,
            accountAutoSwitchThreshold: 0,
            contextWindowRiskAccepted: false,
            contextWindowSwarmEnabled: false,
            developerExperimentRiskAccepted: false,
            promptCacheAutoCompactRiskAccepted: false,
            promptCacheAutoCompactEnabled: false,
          };
        } else {
          latestSettings = { ...(latestSettings || {}), riskyFeaturesEnabled: true };
        }
        renderDeveloperOptions();
        renderContextWindows();
        promptCacheConfig.refs.update({ settings: latestSettings });
        showDevFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ riskyFeaturesEnabled: nextRisky });
          if (disposed) return;
          showDevFeedback(t('settings.saved'), 1500);
        } catch (error) {
          console.error('Risky features save failed', error);
          if (disposed) return;
          draftRiskyFeaturesEnabled = prevRisky;
          draftRiskyContextWindowEnabled = prevRiskyCtx;
          draftRiskyAutoCompactEnabled = prevRiskyAuto;
          draftRiskyAccountEnabled = prevRiskyAcc;
          draftContextRiskAccepted = prevCtxRisk;
          draftContextSwarmEnabled = prevSwarm;
          latestSettings = prevSettings;
          showDevFeedback(t('settings.saveFailed'), 2500);
        } finally {
          if (!disposed) {
            savingDeveloperGate = false;
            renderDeveloperOptions();
            renderContextWindows();
            promptCacheConfig.refs.update({ settings: latestSettings });
          }
        }
      },
    });

    const riskyContextWindowToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.riskyContextLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (savingDeveloperGate || !draftDeveloperModeEnabled || !draftRiskyFeaturesEnabled) return;
        const nextVal = val === 'on';
        const prevVal = draftRiskyContextWindowEnabled;
        const prevCtxRisk = draftContextRiskAccepted;
        const prevSwarm = draftContextSwarmEnabled;
        const prevSettings = latestSettings;
        savingDeveloperGate = true;
        draftRiskyContextWindowEnabled = nextVal;
        if (!nextVal) {
          draftContextRiskAccepted = false;
          draftContextSwarmEnabled = false;
          latestSettings = {
            ...(latestSettings || {}),
            riskyContextWindowEnabled: false,
            contextWindowRiskAccepted: false,
            contextWindowSwarmEnabled: false,
          };
        } else {
          latestSettings = { ...(latestSettings || {}), riskyContextWindowEnabled: true };
        }
        renderDeveloperOptions();
        renderContextWindows();
        showDevFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ riskyContextWindowEnabled: nextVal });
          if (disposed) return;
          showDevFeedback(t('settings.saved'), 1500);
        } catch (error) {
          console.error('Risky context window entry save failed', error);
          if (disposed) return;
          draftRiskyContextWindowEnabled = prevVal;
          draftContextRiskAccepted = prevCtxRisk;
          draftContextSwarmEnabled = prevSwarm;
          latestSettings = prevSettings;
          showDevFeedback(t('settings.saveFailed'), 2500);
        } finally {
          if (!disposed) {
            savingDeveloperGate = false;
            renderDeveloperOptions();
            renderContextWindows();
          }
        }
      },
    });

    const riskyAutoCompactToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.riskyAutoCompactLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (savingDeveloperGate || !draftDeveloperModeEnabled || !draftRiskyFeaturesEnabled) return;
        const nextVal = val === 'on';
        const prevVal = draftRiskyAutoCompactEnabled;
        const prevSettings = latestSettings;
        savingDeveloperGate = true;
        draftRiskyAutoCompactEnabled = nextVal;
        latestSettings = nextVal
          ? { ...(latestSettings || {}), riskyAutoCompactEnabled: true }
          : {
              ...(latestSettings || {}),
              riskyAutoCompactEnabled: false,
              promptCacheAutoCompactRiskAccepted: false,
              promptCacheAutoCompactEnabled: false,
            };
        renderDeveloperOptions();
        promptCacheConfig.refs.update({ settings: latestSettings });
        if (nextVal) {
          promptCacheConfig.refs.expandForAutoCompact?.();
        }
        showDevFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ riskyAutoCompactEnabled: nextVal });
          if (disposed) return;
          showDevFeedback(t('settings.saved'), 1500);
        } catch (error) {
          console.error('Risky auto-compact entry save failed', error);
          if (disposed) return;
          draftRiskyAutoCompactEnabled = prevVal;
          latestSettings = prevSettings;
          showDevFeedback(t('settings.saveFailed'), 2500);
        } finally {
          if (!disposed) {
            savingDeveloperGate = false;
            renderDeveloperOptions();
            promptCacheConfig.refs.update({ settings: latestSettings });
          }
        }
      },
    });

    const riskyAccountToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.riskyAccountLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (savingDeveloperGate || !draftDeveloperModeEnabled || !draftRiskyFeaturesEnabled) return;
        const nextVal = val === 'on';
        const prevVal = draftRiskyAccountEnabled;
        const prevSettings = latestSettings;
        savingDeveloperGate = true;
        draftRiskyAccountEnabled = nextVal;
        latestSettings = nextVal
          ? { ...(latestSettings || {}), riskyAccountEnabled: true }
          : {
              ...(latestSettings || {}),
              riskyAccountEnabled: false,
              accountSwitchRiskAccepted: false,
              accountAutoSwitchThreshold: 0,
            };
        renderDeveloperOptions();
        showDevFeedback(t('settings.saving'), 0);
        try {
          await saveSettingsPatch({ riskyAccountEnabled: nextVal });
          if (disposed) return;
          showDevFeedback(t('settings.saved'), 1500);
        } catch (error) {
          console.error('Risky account entry save failed', error);
          if (disposed) return;
          draftRiskyAccountEnabled = prevVal;
          latestSettings = prevSettings;
          showDevFeedback(t('settings.saveFailed'), 2500);
        } finally {
          if (!disposed) {
            savingDeveloperGate = false;
            renderDeveloperOptions();
          }
        }
      },
    });

    const devModeRow = h('div', { className: 'settings-action-block settings-dev-mode-row' }, [
      h('div', { className: 'settings-action-info' }, [devModeLabelEl]),
      developerModeToggle.el,
    ]);
    const riskyFeaturesRow = h(
      'div',
      { className: 'settings-action-block settings-risky-features-row', hidden: true },
      [
        h('div', { className: 'settings-action-info' }, [
          riskyFeaturesLabelEl,
          riskyFeaturesDescEl,
        ]),
        riskyFeaturesToggle.el,
      ]
    );
    const riskyContextWindowRow = h(
      'div',
      { className: 'settings-action-block settings-risky-subrow settings-risky-context-row' },
      [
        h('div', { className: 'settings-action-info' }, [riskyContextLabelEl, riskyContextDescEl]),
        riskyContextWindowToggle.el,
      ]
    );
    const riskyAutoCompactRow = h(
      'div',
      { className: 'settings-action-block settings-risky-subrow settings-risky-autocompact-row' },
      [
        h('div', { className: 'settings-action-info' }, [
          riskyAutoCompactLabelEl,
          riskyAutoCompactDescEl,
        ]),
        riskyAutoCompactToggle.el,
      ]
    );
    const riskyAccountRow = h(
      'div',
      { className: 'settings-action-block settings-risky-subrow settings-risky-account-row' },
      [
        h('div', { className: 'settings-action-info' }, [riskyAccountLabelEl, riskyAccountDescEl]),
        riskyAccountToggle.el,
      ]
    );
    const riskySubFeaturesBox = h(
      'div',
      { className: 'settings-risky-subfeatures', hidden: true },
      [riskyContextWindowRow, riskyAutoCompactRow, riskyAccountRow]
    );

    let lastDevLayoutSig = '';
    function renderDeveloperOptions() {
      const devEnabled = Boolean(draftDeveloperModeEnabled);
      const riskyEnabled = devEnabled && Boolean(draftRiskyFeaturesEnabled);
      developerModeToggle.setProps({ modelValue: devEnabled ? 'on' : 'off' });
      riskyFeaturesToggle.setProps({ modelValue: riskyEnabled ? 'on' : 'off' });
      riskyContextWindowToggle.setProps({
        modelValue: riskyEnabled && draftRiskyContextWindowEnabled ? 'on' : 'off',
      });
      riskyAutoCompactToggle.setProps({
        modelValue: riskyEnabled && draftRiskyAutoCompactEnabled ? 'on' : 'off',
      });
      riskyAccountToggle.setProps({
        modelValue: riskyEnabled && draftRiskyAccountEnabled ? 'on' : 'off',
      });
      patchAttr(riskyFeaturesRow, 'hidden', !devEnabled);
      patchAttr(riskySubFeaturesBox, 'hidden', !riskyEnabled);
      const nextDevLayoutSig = `${devEnabled ? 1 : 0}|${riskyEnabled ? 1 : 0}`;
      if (nextDevLayoutSig !== lastDevLayoutSig) {
        lastDevLayoutSig = nextDevLayoutSig;
        getProps().onLayoutChange?.();
      }
    }

    const developerSection = h('div', { className: 'settings-developer-section' }, [
      h('div', { className: 'settings-card-divider' }),
      devTitleEl,
      devModeRow,
      riskyFeaturesRow,
      riskySubFeaturesBox,
    ]);

    // --- Card 1.2: 插件代理（常规设置，位于运行设置上方） ---
    const networkProxyCard = NetworkProxyCard({
      onLayoutChange: () => getProps().onLayoutChange?.(),
    });

    // --- Card 2: 按模型设置上下文窗口 ---
    const baselineTitleEl = h('span', { text: t('settings.oth.baselineTitle') });
    const ctxModelLabel = h('span', { className: 'form-label' });
    const ctxWindowLabel = h('span', { className: 'form-label' });
    const ctxHint = h('span', { className: 'settings-hint-text' });
    const ctxStatus = h('span', {
      className: 'text-muted settings-panel-status',
      role: 'status',
    });
    const ctxModelSelect = CustomSelect({
      className: 'settings-context-model',
      searchable: true,
      searchThreshold: 8,
      options: [],
      onUpdateModelValue: (id) => {
        if (!draftContextRiskAccepted || savingContextWindow) return;
        contextModelId = id;
        contextFeedback = '';
        renderContextWindows();
      },
    });
    const ctxWindowSelect = CustomSelect({
      options: [],
      onUpdateModelValue: async (value) => {
        if (!draftContextRiskAccepted || savingContextWindow || !contextModelId) return;
        const context = captureEndpointContext(() => !disposed);
        savingContextWindow = true;
        contextFeedback = 'settings.saving';
        renderContextWindows();
        try {
          const modelContextWindows = await saveModelContextWindow(contextModelId, value || null);
          if (!context.isValid()) return;
          latestSettings = { ...latestSettings, modelContextWindows };
          contextFeedback = 'settings.saved';
        } catch (error) {
          if (error?.name !== 'AbortError') console.error('Model context window save failed', error);
          if (disposed) return;
          contextFeedback = error?.name === 'AbortError' ? '' : 'settings.saveFailed';
        } finally {
          if (!disposed) {
            savingContextWindow = false;
            if (!context.isValid()) contextFeedback = '';
            renderContextWindows();
          }
        }
      },
    });
    const ctxBridgeNotice = BridgeStatusNotice({ contextMode: true });
    const ctxMainLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.ctxMainLabel'),
    });
    const ctxMainToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.ctxMainLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (!draftContextRiskAccepted || savingContextScope) return;
        const nextEnabled = val === 'on';
        const prevEnabled = draftContextMainEnabled;
        savingContextScope = true;
        draftContextMainEnabled = nextEnabled;
        latestSettings = { ...(latestSettings || {}), contextWindowMainEnabled: nextEnabled };
        contextFeedback = 'settings.saving';
        renderContextWindows();
        try {
          await saveSettingsPatch({ contextWindowMainEnabled: nextEnabled });
          if (disposed) return;
          contextFeedback = 'settings.saved';
        } catch (error) {
          console.error('Main context window scope save failed', error);
          if (disposed) return;
          draftContextMainEnabled = prevEnabled;
          latestSettings = { ...(latestSettings || {}), contextWindowMainEnabled: prevEnabled };
          contextFeedback = 'settings.saveFailed';
        } finally {
          if (!disposed) {
            savingContextScope = false;
            renderContextWindows();
          }
        }
      },
    });
    const ctxSwarmLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.ctxSwarmLabel'),
    });
    const ctxSwarmToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.ctxSwarmLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (!draftContextRiskAccepted || savingContextScope) return;
        const nextEnabled = val === 'on';
        const prevEnabled = draftContextSwarmEnabled;
        savingContextScope = true;
        draftContextSwarmEnabled = nextEnabled;
        latestSettings = { ...(latestSettings || {}), contextWindowSwarmEnabled: nextEnabled };
        contextFeedback = 'settings.saving';
        renderContextWindows();
        try {
          await saveSettingsPatch({ contextWindowSwarmEnabled: nextEnabled });
          if (disposed) return;
          contextFeedback = 'settings.saved';
        } catch (error) {
          console.error('Swarm context window scope save failed', error);
          if (disposed) return;
          draftContextSwarmEnabled = prevEnabled;
          latestSettings = { ...(latestSettings || {}), contextWindowSwarmEnabled: prevEnabled };
          contextFeedback = 'settings.saveFailed';
        } finally {
          if (!disposed) {
            savingContextScope = false;
            renderContextWindows();
          }
        }
      },
    });
    const ctxMainRow = SettingRow({ label: ctxMainLabelEl, control: ctxMainToggle.el, inline: true }).el;
    const ctxSwarmRow = SettingRow({ label: ctxSwarmLabelEl, control: ctxSwarmToggle.el, inline: true }).el;
    const ctxSyncStatusEl = h('span', {
      className: 'settings-hint-text ctx-sync-status is-error',
      hidden: true,
    });
    const ctxModelRow = SettingRow({ label: ctxModelLabel, control: ctxModelSelect.el, inline: true }).el;
    const ctxWindowRow = SettingRow({ label: ctxWindowLabel, control: ctxWindowSelect.el, inline: true }).el;
    const ctxControlsBody = h('div', { className: 'ctx-controls-body is-locked' }, [
      ctxBridgeNotice.el,
      ctxMainRow,
      ctxSwarmRow,
      ctxSyncStatusEl,
      ctxModelRow,
      ctxWindowRow,
      h('div', { className: 'form-row' }, [ctxHint]),
    ]);

    const ctxRiskTitleEl = h('strong', {
      className: 'ctx-risk-title',
      text: t('settings.oth.ctxRiskTitle'),
    });
    const ctxRiskBodyEl = h('p', {
      className: 'ctx-risk-desc',
      text: t('settings.oth.ctxRiskBody'),
    });
    const ctxRiskAcceptBtnText = h('span', { text: t('settings.oth.ctxRiskAcceptBtn') });
    const ctxRiskAcceptBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary btn-danger-confirm ctx-risk-accept-btn',
        onClick: async () => {
          if (
            acceptingContextRisk ||
            draftContextRiskAccepted ||
            !isRiskyContextWindowEntryOpen({
              developerModeEnabled: draftDeveloperModeEnabled,
              riskyFeaturesEnabled: draftRiskyFeaturesEnabled,
              riskyContextWindowEnabled: draftRiskyContextWindowEnabled,
            })
          ) {
            return;
          }
          acceptingContextRisk = true;
          draftContextRiskAccepted = true;
          latestSettings = { ...(latestSettings || {}), contextWindowRiskAccepted: true };
          contextFeedback = 'settings.saving';
          renderContextWindows();
          try {
            await saveSettingsPatch({ contextWindowRiskAccepted: true });
            if (disposed) return;
            contextFeedback = 'settings.saved';
          } catch (error) {
            console.error('Context window risk acceptance save failed', error);
            if (disposed) return;
            draftContextRiskAccepted = false;
            latestSettings = { ...(latestSettings || {}), contextWindowRiskAccepted: false };
            contextFeedback = 'settings.saveFailed';
          } finally {
            if (!disposed) {
              acceptingContextRisk = false;
              renderContextWindows();
            }
          }
        },
      },
      [createSvgIcon('warning', { size: 12 }), ctxRiskAcceptBtnText]
    );
    const ctxRiskMask = h(
      'div',
      {
        className: 'ctx-risk-mask',
        role: 'region',
        'aria-label': t('settings.oth.ctxRiskTitle'),
      },
      [
        h('div', { className: 'ctx-risk-head' }, [
          createSvgIcon('warning', { size: 14, className: 'ctx-risk-icon' }),
          ctxRiskTitleEl,
        ]),
        ctxRiskBodyEl,
        ctxRiskAcceptBtn,
      ]
    );
    const ctxRiskStage = h('div', { className: 'ctx-risk-stage' }, [ctxControlsBody, ctxRiskMask]);

    let lastCtxLayoutSig = '';
    function renderContextWindows() {
      const gateOpen = isRiskyContextWindowEntryOpen({
        developerModeEnabled: draftDeveloperModeEnabled,
        riskyFeaturesEnabled: draftRiskyFeaturesEnabled,
        riskyContextWindowEnabled: draftRiskyContextWindowEnabled,
      });
      patchAttr(baselinePanel, 'hidden', !gateOpen);
      const unlocked = gateOpen && Boolean(draftContextRiskAccepted);
      if (!unlocked) {
        ctxModelSelect.close();
        ctxWindowSelect.close();
      }
      patchClasses(ctxControlsBody, { 'is-locked': !unlocked });
      patchAttr(ctxControlsBody, 'inert', !unlocked);
      patchAttr(ctxControlsBody, 'aria-hidden', unlocked ? null : 'true');
      patchAttr(ctxRiskMask, 'hidden', unlocked);
      patchAttr(ctxRiskMask, 'aria-label', t('settings.oth.ctxRiskTitle'));
      patchText(ctxRiskTitleEl, t('settings.oth.ctxRiskTitle'));
      patchText(ctxRiskBodyEl, t('settings.oth.ctxRiskBody'));
      patchText(ctxRiskAcceptBtnText, t('settings.oth.ctxRiskAcceptBtn'));
      patchAttr(ctxRiskAcceptBtn, 'disabled', acceptingContextRisk);

      const saved = latestSettings?.modelContextWindows || {};
      const wbState = String(latestWindowBridge?.state || '').trim();
      const isBridgeMissing = wbState === 'no_devtools_port' || wbState === 'cdp_unreachable';
      const proxyState = String(latestCloudCodeProxy?.state || 'disabled');
      const isProxyActive = Boolean(latestCloudCodeProxy?.active && proxyState === 'active');

      patchText(ctxMainLabelEl, t('settings.oth.ctxMainLabel'));
      ctxMainToggle.setProps({
        modelValue: draftContextMainEnabled ? 'on' : 'off',
      });
      patchText(ctxSwarmLabelEl, t('settings.oth.ctxSwarmLabel'));
      ctxSwarmToggle.setProps({
        modelValue: draftContextSwarmEnabled ? 'on' : 'off',
      });

      const syncErrorText =
        draftContextSwarmEnabled && proxyState === 'error' && latestCloudCodeProxy?.error
          ? t('settings.oth.ctxSwarmError', { error: latestCloudCodeProxy.error })
          : '';
      patchAttr(ctxSyncStatusEl, 'hidden', !syncErrorText);
      patchText(ctxSyncStatusEl, syncErrorText);

      ctxBridgeNotice.refs.update({
        visible: unlocked && draftContextMainEnabled,
        windowBridge: latestWindowBridge,
        hostPlatform: latestHostPlatform,
      });
      const models = new Map(contextWindowModels.map((model) => [model.id, model]));
      const knownIds = new Set(contextWindowModels.flatMap(({ id, members = [] }) => [id, ...members]));
      for (const id of Object.keys(saved)) {
        if (!knownIds.has(id)) models.set(id, { id, label: id.replace(/^model:/, ''), options: [] });
      }
      if (!models.has(contextModelId)) contextModelId = '';
      const mixed = '\u0000mixed';
      const getSelection = ({ id, members = [] }) => {
        const legacy = new Set(members.map((member) => saved[member]).filter(Boolean));
        return saved[id] || (legacy.size > 1 ? mixed : legacy.values().next().value) || '';
      };
      const formatLimit = (value) => /^\d+$/.test(value) ? t('settings.oth.ctxTokens', { count: Number(value).toLocaleString() }) : value;
      const isAvailable = (model, value) => model.options.some(({ name }) => name === value) ||
        (/^[1-9]\d*$/.test(value) && Number(value) <= model.capacity);
      const current = models.get(contextModelId);
      const options = current?.options || [];
      const selected = current ? getSelection(current) : '';
      const choices = [
        { value: '', label: t('settings.oth.ctxDefault') },
        ...options.map(({ name, expensive, tokens }) => ({
          value: name,
          label: tokens ? formatLimit(name) :
            (expensive ? t('settings.oth.ctxExpensive', { name }) : name),
        })),
      ];
      if (selected && !choices.some((item) => item.value === selected)) {
        let label = t('settings.oth.ctxMixed');
        if (selected !== mixed) {
          const name = formatLimit(selected);
          label = isAvailable(current, selected) ? name : t('settings.oth.ctxUnavailable', { name });
        }
        choices.push({ value: selected, label, disabled: true });
      }
      ctxModelSelect.setProps({
        disabled: !unlocked || savingContextWindow,
        ariaLabel: t('settings.oth.ctxModel'),
        modelValue: contextModelId,
        options: [
          { value: '', label: t('settings.oth.ctxChooseModel') },
          ...[...models.values()].map((model) => {
            const value = getSelection(model);
            let meta = t('settings.oth.ctxDefault');
            if (value === mixed) meta = t('settings.oth.ctxMixed');
            else if (value) {
              const name = formatLimit(value);
              if (!isAvailable(model, value)) meta = t('settings.oth.ctxUnavailable', { name });
              else if (
                isBridgeMissing &&
                draftContextMainEnabled &&
                !(draftContextSwarmEnabled && isProxyActive)
              ) {
                meta = t('settings.oth.ctxPendingBridge', { name });
              }
              else if (/^\d+$/.test(value) && model.reportedLimitTokens && Number(value) !== model.reportedLimitTokens) {
                meta = t('settings.oth.ctxConfiguredReported', {
                  name,
                  reported: formatLimit(String(model.reportedLimitTokens)),
                });
              } else meta = t('settings.oth.ctxConfigured', { name });
            }
            else if (model.reportedLimitTokens) meta = t('settings.oth.ctxDefaultReported', { name: formatLimit(String(model.reportedLimitTokens)) });
            return { value: model.id, label: model.label, meta };
          }),
        ],
      });
      ctxWindowSelect.setProps({
        modelValue: selected, options: choices,
        disabled: !unlocked || savingContextWindow || (!options.length && !selected),
        ariaLabel: t('settings.oth.ctxBaselineLabel'),
      });
      patchAttr(ctxModelRow, 'hidden', !models.size);
      patchAttr(ctxWindowRow, 'hidden', !contextModelId);
      patchText(ctxModelLabel, t('settings.oth.ctxModel'));
      patchText(ctxWindowLabel, t('settings.oth.ctxBaselineLabel'));
      const hint = !models.size ? 'ctxNoModels' : selected === mixed ? 'ctxMixedHint' :
        contextModelId && !options.length ? 'ctxNoOptions' : 'ctxBaselineHint';
      const reported = current?.reportedLimitTokens;
      patchText(ctxHint, [t(`settings.oth.${hint}`), reported &&
        t('settings.oth.ctxReported', { name: formatLimit(String(reported)) })].filter(Boolean).join(' '));
      patchText(ctxStatus, contextFeedback ? t(contextFeedback) : '');
      const nextCtxLayoutSig = `${gateOpen ? 1 : 0}|${unlocked ? 1 : 0}|${models.size > 0 ? 1 : 0}|${contextModelId ? 1 : 0}|${syncErrorText ? 1 : 0}`;
      if (nextCtxLayoutSig !== lastCtxLayoutSig) {
        lastCtxLayoutSig = nextCtxLayoutSig;
        getProps().onLayoutChange?.();
      }
    }

    const baselinePanel = Panel({
      className: 'settings-context-panel', headerClass: 'settings-panel-header', hidden: true,
      title: [createSvgIcon('layers', { size: 13 }), baselineTitleEl], actions: ctxStatus,
      content: [ctxRiskStage],
    }).el;
    renderDeveloperOptions();
    renderContextWindows();

    // --- Card 3: 缓存与重置 ---
    const maintTitleEl = h('span', { text: t('settings.oth.maintTitle') });
    const cacheLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.cacheLabel'),
    });
    const cacheDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.cacheDesc'),
    });

    function formatRebuildProgressLabel(reb) {
      const total = Number(reb?.total || 0);
      const completed = Math.min(total, Math.max(0, Number(reb?.completed || 0)));
      return total > 0
        ? t('settings.oth.rebuildingProgress', { completed, total })
        : t('settings.oth.rebuildingBtn');
    }

    const rebuildBtnText = h('span', { text: t('settings.oth.rebuildBtn') });
    const rebuildCacheBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (isRebuilding || latestCacheRebuild?.active) return;
          isRebuilding = true;
          patchAttr(rebuildCacheBtn, 'disabled', true);
          patchText(rebuildBtnText, t('settings.oth.rebuildingBtn'));
          showMaintFeedback(t('settings.oth.rebuildingBtn'), 0);
          try {
            const res = await rebuildTrajectoryCache();
            if (disposed) return;
            if (res?.ok !== false) {
              if (res?.cacheRebuild) {
                latestCacheRebuild = res.cacheRebuild;
              }
              if (latestCacheRebuild?.active) {
                wasBackgroundRebuilding = true;
                showMaintFeedback(formatRebuildProgressLabel(latestCacheRebuild), 0);
              } else {
                wasBackgroundRebuilding = false;
                showMaintFeedback(t('settings.oth.rebuildDone'), 2800);
              }
            } else {
              wasBackgroundRebuilding = false;
              showMaintFeedback(t('settings.oth.rebuildFailed'), 3000);
            }
          } catch (error) {
            if (error?.name !== 'AbortError') console.error('Trajectory cache rebuild failed', error);
            if (disposed || error?.name === 'AbortError') return;
            wasBackgroundRebuilding = false;
            showMaintFeedback(t('settings.oth.rebuildFailed'), 3000);
          } finally {
            if (!disposed) {
              isRebuilding = false;
              syncRebuildButtonState();
            }
          }
        },
      },
      [rebuildBtnText]
    );

    function syncRebuildButtonState() {
      const bgActive = Boolean(latestCacheRebuild?.active);
      const busy = isRebuilding || bgActive;
      patchAttr(rebuildCacheBtn, 'disabled', busy);
      patchText(
        rebuildBtnText,
        busy
          ? bgActive
            ? formatRebuildProgressLabel(latestCacheRebuild)
            : t('settings.oth.rebuildingBtn')
          : t('settings.oth.rebuildBtn')
      );
      if (bgActive) {
        wasBackgroundRebuilding = true;
        showMaintFeedback(formatRebuildProgressLabel(latestCacheRebuild), 0);
      } else if (wasBackgroundRebuilding && !isRebuilding) {
        wasBackgroundRebuilding = false;
        showMaintFeedback(t('settings.oth.rebuildDone'), 2800);
      }
    }

    const resetLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.resetLabel'),
    });
    const resetDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.resetDesc'),
    });

    const resetBtnText = h('span', { text: t('settings.oth.resetAllBtn') });

    function disarmResetConfirm() {
      resetConfirmArmed = false;
      if (resetConfirmTimer) {
        clearTimeout(resetConfirmTimer);
        resetConfirmTimer = null;
      }
      patchClasses(resetAllBtn, { 'btn-danger-confirm': false });
      if (!isResetting) {
        patchText(resetBtnText, t('settings.oth.resetAllBtn'));
      }
    }

    const resetAllBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (isResetting) return;
          if (!resetConfirmArmed) {
            resetConfirmArmed = true;
            patchClasses(resetAllBtn, { 'btn-danger-confirm': true });
            patchText(resetBtnText, t('settings.oth.resetConfirmBtn'));
            if (resetConfirmTimer) clearTimeout(resetConfirmTimer);
            resetConfirmTimer = setTimeout(() => {
              disarmResetConfirm();
            }, 3000);
            return;
          }

          disarmResetConfirm();
          isResetting = true;
          patchAttr(resetAllBtn, 'disabled', true);
          patchText(resetBtnText, t('settings.oth.resettingBtn'));
          showMaintFeedback(t('settings.oth.resettingBtn'), 0);
          try {
            const res = await resetAllSettings();
            if (disposed) return;
            setI18nLanguage(res?.settings?.language || 'auto');
            setTokenUnitMode(res?.settings?.tokenUnitMode);
            showMaintFeedback(t('settings.oth.resetAllDone'), 2800);
          } catch (error) {
            console.error('Settings reset failed', error);
            if (disposed) return;
            showMaintFeedback(t('settings.saveFailed'), 2800);
          } finally {
            if (!disposed) {
              isResetting = false;
              patchAttr(resetAllBtn, 'disabled', false);
              patchText(resetBtnText, t('settings.oth.resetAllBtn'));
            }
          }
        },
      },
      [resetBtnText]
    );

    const backupLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.backupLabel'),
    });
    const backupDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.backupDesc'),
    });
    const exportJsonBtnText = h('span', { text: t('settings.oth.exportJsonBtn') });
    const importJsonBtnText = h('span', { text: t('settings.oth.importJsonBtn') });
    let isImportingSettings = false;

    async function applyImportedSettingsText(rawText) {
      const parsed = parseImportedSettingsJson(rawText);
      if (!parsed.ok) {
        showMaintFeedback(t('settings.oth.importInvalid'), 3200);
        return false;
      }
      isImportingSettings = true;
      patchAttr(importJsonBtn, 'disabled', true);
      showMaintFeedback(t('settings.saving'), 0);
      try {
        await saveSettingsPatch(parsed.patch);
        if (disposed) return true;
        if (parsed.patch.language) {
          setI18nLanguage(parsed.patch.language);
        }
        if (parsed.patch.tokenUnitMode) {
          setTokenUnitMode(parsed.patch.tokenUnitMode);
        }
        showMaintFeedback(
          t('settings.oth.importDone', { count: parsed.appliedCount }),
          2800
        );
        return true;
      } catch (error) {
        console.error('Settings import save failed', error);
        if (!disposed) showMaintFeedback(t('settings.saveFailed'), 2800);
        return false;
      } finally {
        if (!disposed) {
          isImportingSettings = false;
          patchAttr(importJsonBtn, 'disabled', false);
        }
      }
    }

    const importFileInput = h('input', {
      type: 'file',
      accept: '.json,application/json',
      className: 'settings-hidden-file-input',
      hidden: true,
    });
    importFileInput.addEventListener?.('change', async () => {
      const file = importFileInput.files?.[0];
      importFileInput.value = '';
      if (!file || isImportingSettings) return;
      try {
        const text =
          typeof file.text === 'function' ? await file.text() : String(file.content || '');
        if (disposed) return;
        await applyImportedSettingsText(text);
      } catch (error) {
        console.error('Settings import file read failed', error);
        if (disposed) return;
        showMaintFeedback(t('settings.oth.importInvalid'), 3200);
      }
    });

    const exportJsonBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          const json = buildExportableSettingsJson(latestSettings || {});
          const res = await exportTextFileWithFeedback(
            'antigravity-usage-monitor-settings.json',
            json,
            'application/json;charset=utf-8'
          );
          if (disposed) return;
          if (res?.ok) {
            showMaintFeedback(
              res.filePath ? `${t('settings.oth.exportDone')} · ${res.filePath}` : t('settings.oth.exportDone'),
              4200
            );
          }
        },
      },
      [createSvgIcon('download', { size: 12 }), exportJsonBtnText]
    );

    const importJsonBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => {
          if (isImportingSettings) return;
          importFileInput.click?.();
        },
      },
      [createSvgIcon('upload', { size: 12 }), importJsonBtnText]
    );

    const backupActionsWrap = h('div', { className: 'settings-backup-actions' }, [
      exportJsonBtn,
      importJsonBtn,
      importFileInput,
    ]);

    const maintPanel = Panel({
      className: 'settings-maint-panel',
      headerClass: 'settings-panel-header',
      title: [createSvgIcon('refresh', { size: 13 }), maintTitleEl],
      actions: maintStatusText,
      content: [
        h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [cacheLabelEl, cacheDescEl]),
          rebuildCacheBtn,
        ]),
        h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [resetLabelEl, resetDescEl]),
          resetAllBtn,
        ]),
        h('div', { className: 'settings-action-block' }, [
          h('div', { className: 'settings-action-info' }, [backupLabelEl, backupDescEl]),
          backupActionsWrap,
        ]),
        developerSection,
      ],
    }).el;

    const rootEl = h('div', { className: 'settings-tab-stack' }, [
      modelPanel,
      networkProxyCard.el,
      hostIntegrationPanel,
      experimentalPanel,
      baselinePanel,
      maintPanel,
    ]);

    function renderSettings(
      settings,
      models = contextWindowModels,
      windowBridge = latestWindowBridge,
      hostPlatform = latestHostPlatform,
      cloudCodeProxy = latestCloudCodeProxy,
      cacheRebuild = latestCacheRebuild,
      networkProxy = latestNetworkProxy,
      cliStatusLine = latestCliStatusLine,
      cliUsageHook = latestCliUsageHook,
      activePromptCache = undefined,
      endpoint = undefined
    ) {
      if (!settings) return;
      latestSettings = settings;
      contextWindowModels = models;
      if (windowBridge !== undefined) latestWindowBridge = windowBridge;
      if (hostPlatform) latestHostPlatform = hostPlatform;
      if (cloudCodeProxy !== undefined) latestCloudCodeProxy = cloudCodeProxy;
      if (cacheRebuild !== undefined) latestCacheRebuild = cacheRebuild;
      if (networkProxy !== undefined) latestNetworkProxy = networkProxy;
      if (cliStatusLine !== undefined) latestCliStatusLine = cliStatusLine;
      if (cliUsageHook !== undefined) latestCliUsageHook = cliUsageHook;
      syncRebuildButtonState();
      modelDisplayCard.refs.renderSettings(settings);
      draftAutoConfigureLaunch = normalizeClientAutoConfigureLaunch(settings.autoConfigureLaunch);
      draftEnableRemoteSshTelemetry = normalizeClientEnableRemoteSshTelemetry(
        settings.enableRemoteSshTelemetry
      );
      draftDetectExternalQuotaUsage = settings.detectExternalQuotaUsage === true;
      draftEnableCliUsageHook = settings.enableCliUsageHook === true;
      draftExperimentalQuotaReservation = normalizeClientExperimentalQuotaReservation(
        settings.experimentalQuotaReservation
      );
      if (!savingDeveloperGate) {
        draftDeveloperModeEnabled = settings.developerModeEnabled === true;
        draftRiskyFeaturesEnabled =
          draftDeveloperModeEnabled && settings.riskyFeaturesEnabled === true;
        draftRiskyContextWindowEnabled = isRiskyContextWindowEntryOpen(settings);
        draftRiskyAutoCompactEnabled = isRiskyAutoCompactEntryOpen(settings);
        draftRiskyAccountEnabled = isRiskyAccountEntryOpen(settings);
      }
      if (!acceptingContextRisk) {
        draftContextRiskAccepted =
          draftDeveloperModeEnabled &&
          draftRiskyFeaturesEnabled &&
          draftRiskyContextWindowEnabled &&
          Boolean(settings.contextWindowRiskAccepted);
      }
      if (!savingContextScope) {
        draftContextMainEnabled = settings.contextWindowMainEnabled !== false;
        draftContextSwarmEnabled =
          draftDeveloperModeEnabled &&
          draftRiskyFeaturesEnabled &&
          draftRiskyContextWindowEnabled &&
          settings.contextWindowSwarmEnabled === true;
      }
      autoLaunchToggle.setProps({
        modelValue: draftAutoConfigureLaunch ? 'on' : 'off',
      });
      remoteSshToggle.setProps({
        modelValue: draftEnableRemoteSshTelemetry ? 'on' : 'off',
      });
      detectExternalQuotaToggle.setProps({
        modelValue: draftDetectExternalQuotaUsage ? 'on' : 'off',
      });
      cliUsageHookToggle.setProps({
        modelValue: draftEnableCliUsageHook ? 'on' : 'off',
      });
      promptCacheConfig.refs.update({
        settings,
        models: contextWindowModels,
        ...(activePromptCache !== undefined ? { promptCache: activePromptCache } : {}),
        ...(endpoint !== undefined ? { endpoint } : {}),
      });
      syncHostIntegrationRows();
      quotaReserveToggle.setProps({
        modelValue: draftExperimentalQuotaReservation ? 'on' : 'off',
      });
      renderDeveloperOptions();
      renderContextWindows();
      networkProxyCard.refs.update({
        settings,
        networkProxy: latestNetworkProxy,
      });
    }

    function refreshLabels() {
      modelDisplayCard.refs.refreshLabels();
      patchText(hostPanelTitleEl, t('settings.oth.hostTitle'));
      patchText(autoLaunchLabelEl, t('settings.oth.autoLaunchLabel'));
      patchText(autoLaunchDescEl, t('settings.oth.autoLaunchDesc'));
      patchText(remoteSshLabelEl, t('settings.oth.remoteSshLabel'));
      patchText(remoteSshDescEl, t('settings.oth.remoteSshDesc'));
      patchText(detectExternalQuotaLabelEl, t('settings.oth.detectExternalQuotaLabel'));
      patchText(detectExternalQuotaDescEl, t('settings.oth.detectExternalQuotaDesc'));
      patchText(cliUsageHookLabelEl, t('settings.str.cliUsageHookToggle'));
      patchText(macWrapperLabelEl, t('settings.oth.macWrapperLabel'));
      patchText(macWrapperDescEl, t('settings.oth.macWrapperDesc'));
      patchText(macWrapperRemoveBtnText, t('settings.oth.macRemoveWrapperBtn'));
      autoLaunchToggle.setProps({
        modelValue: draftAutoConfigureLaunch ? 'on' : 'off',
      });
      remoteSshToggle.setProps({
        modelValue: draftEnableRemoteSshTelemetry ? 'on' : 'off',
      });
      detectExternalQuotaToggle.setProps({
        modelValue: draftDetectExternalQuotaUsage ? 'on' : 'off',
      });
      cliUsageHookToggle.setProps({
        modelValue: draftEnableCliUsageHook ? 'on' : 'off',
      });
      promptCacheConfig.refs.refreshLabels();
      syncHostIntegrationRows();
      patchText(expTitleEl, t('settings.oth.expTitle'));
      patchText(quotaReserveLabelEl, t('settings.oth.quotaReserveLabel'));
      patchText(quotaReserveBadgeEl, t('settings.oth.expBadge'));
      patchText(quotaReserveDescEl, t('settings.oth.quotaReserveDesc'));
      patchText(quotaReserveLogLabelEl, t('settings.oth.quotaReserveLogLabel'));
      patchText(quotaReserveLogDescEl, t('settings.oth.quotaReserveLogDesc'));
      patchText(exportReserveLogBtnText, t('settings.oth.exportReserveLogBtn'));
      quotaReserveToggle.setProps({
        modelValue: draftExperimentalQuotaReservation ? 'on' : 'off',
      });
      patchText(devTitleEl, t('settings.oth.devTitle'));
      patchText(devModeLabelEl, t('settings.oth.devModeLabel'));
      patchText(riskyFeaturesLabelEl, t('settings.oth.riskyFeaturesLabel'));
      patchText(riskyFeaturesDescEl, t('settings.oth.riskyFeaturesDesc'));
      patchText(riskyContextLabelEl, t('settings.oth.riskyContextLabel'));
      patchText(riskyContextDescEl, t('settings.oth.riskyContextDesc'));
      patchText(riskyAutoCompactLabelEl, t('settings.oth.riskyAutoCompactLabel'));
      patchText(riskyAutoCompactDescEl, t('settings.oth.riskyAutoCompactDesc'));
      patchText(riskyAccountLabelEl, t('settings.oth.riskyAccountLabel'));
      patchText(riskyAccountDescEl, t('settings.oth.riskyAccountDesc'));
      renderDeveloperOptions();
      networkProxyCard.refs.refreshLabels();
      patchText(baselineTitleEl, t('settings.oth.baselineTitle'));
      renderContextWindows();
      patchText(maintTitleEl, t('settings.oth.maintTitle'));
      patchText(backupLabelEl, t('settings.oth.backupLabel'));
      patchText(backupDescEl, t('settings.oth.backupDesc'));
      patchText(exportJsonBtnText, t('settings.oth.exportJsonBtn'));
      patchText(importJsonBtnText, t('settings.oth.importJsonBtn'));
      patchText(cacheLabelEl, t('settings.oth.cacheLabel'));
      patchText(cacheDescEl, t('settings.oth.cacheDesc'));
      patchText(resetLabelEl, t('settings.oth.resetLabel'));
      patchText(resetDescEl, t('settings.oth.resetDesc'));

      syncRebuildButtonState();
      if (!isResetting) {
        patchText(
          resetBtnText,
          resetConfirmArmed ? t('settings.oth.resetConfirmBtn') : t('settings.oth.resetAllBtn')
        );
      }
    }

    onCleanup(() => {
      disposed = true;
      if (resetConfirmTimer) clearTimeout(resetConfirmTimer);
      modelDisplayCard.destroy();
      autoLaunchToggle.destroy();
      remoteSshToggle.destroy();
      detectExternalQuotaToggle.destroy();
      promptCacheConfig.destroy();
      cliUsageHookToggle.destroy();
      quotaReserveToggle.destroy();
      developerModeToggle.destroy();
      riskyFeaturesToggle.destroy();
      riskyContextWindowToggle.destroy();
      riskyAutoCompactToggle.destroy();
      riskyAccountToggle.destroy();
      networkProxyCard.destroy();
      ctxBridgeNotice.destroy();
      ctxMainToggle.destroy();
      ctxSwarmToggle.destroy();
      ctxModelSelect.destroy();
      ctxWindowSelect.destroy();
    });

    return {
      el: rootEl,
      refs: {
        stepModelSelect,
        modelDisplayCard,
        autoLaunchToggle,
        remoteSshToggle,
        detectExternalQuotaToggle,
        promptCacheConfig,
        promptCacheAutoCompactCard: promptCacheConfig.refs.autoCompactSection,
        cliUsageHookRow,
        cliUsageHookToggle,
        cliUsageHookDescEl,
        macWrapperRemoveBtn,
        quotaReserveToggle,
        exportReserveLogBtn,
        maintPanel,
        developerSection,
        developerModeToggle,
        riskyFeaturesToggle,
        riskySubFeaturesBox,
        riskyContextWindowToggle,
        riskyAutoCompactToggle,
        riskyAccountToggle,
        networkProxyCard,
        baselinePanel,
        ctxBridgeNotice,
        ctxMainToggle,
        ctxSwarmToggle,
        ctxModelSelect,
        ctxWindowSelect,
        rebuildCacheBtn,
        resetAllBtn,
        exportJsonBtn,
        importJsonBtn,
        importFileInput,
        applyImportedSettingsText,
        renderSettings,
        refreshLabels,
      },
    };
  },
});
