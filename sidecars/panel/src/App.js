/**
 * @fileoverview Root Application Shell (App.js).
 * Combines the compact dual-layer header (TopSessionHeader + TopLongPillNav)
 * and single-viewport functional views.
 */

import { AppToast } from './components/ui/AppToast.js';
import { defineComponent } from './core/component.js';
import { copyPlainTextToClipboard } from './core/browserIO.js';
import { h, patchAttr } from './core/domPatch.js';
import { isWindowOverlayMode } from './core/httpClient.js';
import { i18nStore, t } from './i18n/index.js';
import {
  isContextWindowFeatureActive,
  normalizeConsumptionModules,
  normalizePromptCacheOverlayAlert,
  normalizeWindowMountMode as normalizeClientWindowMountMode,
} from '../shared/settings-normalization.mjs';
import {
  evaluatePromptCacheAutoCompactStatus,
  evaluatePromptCacheStatus,
  formatPromptCacheContextSummary,
  formatPromptCacheCountdown,
} from '../shared/telemetry-display-rules.mjs';
import { fetchTelemetry } from './store/telemetryActions.js';
import { skipPromptCacheAutoCompactCycle } from './store/settingsActions.js';
import { getDefaultCtxInspectorAgentId, resolveScopedConversation } from './domain/telemetrySelectors.js';
import { telemetryStore } from './store/telemetryState.js';
import { dismissUiToast, getViewTabs, showUiToast, uiStore } from './store/uiStore.js';
import { BridgeStatusNotice } from './components/settings/BridgeStatusNotice.js';
import { TopSessionHeader } from './components/layout/TopSessionHeader.js';
import { TopLongPillNav } from './components/ui/TopLongPillNav.js';
import { LiveOverviewView } from './views/LiveOverviewView.js';
import { ConsumptionView } from './views/ConsumptionView.js';
import { StepsDetailView } from './views/StepsDetailView.js';
import { SettingsView } from './views/SettingsView.js';

const APP_VIEW_SHORTCUT_KEYS = Object.freeze(['1', '2', '3', '4']);

function isEditableKeyTarget(e) {
  const path = typeof e?.composedPath === 'function' ? e.composedPath() : null;
  const target = (Array.isArray(path) && path[0]) || e?.target;
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (typeof target.getAttribute === 'function') {
    const ce = target.getAttribute('contenteditable');
    if (ce === '' || ce === 'true') return true;
  }
  return false;
}

export const App = defineComponent({
  name: 'App',
  setup({ getProps, onCleanup }) {
    const onLayoutChange =
      typeof getProps?.()?.onLayoutChange === 'function' ? getProps().onLayoutChange : null;
    function isConsumptionTabEnabled(settings = telemetryStore.getState().telemetry?.settings) {
      return normalizeConsumptionModules(settings?.consumptionModules).length > 0;
    }

    function getVisibleViewTabs(settings = telemetryStore.getState().telemetry?.settings) {
      return getViewTabs({ includeConsumption: isConsumptionTabEnabled(settings) });
    }

    const sessionHeader = TopSessionHeader();
    const topPillNav = TopLongPillNav({
      modelValue: uiStore.getState().activeView,
      items: getVisibleViewTabs(),
      onUpdateModelValue: (nextView) => {
        if (nextView === 'consumption' && !isConsumptionTabEnabled()) return;
        uiStore.setState({ activeView: nextView });
      },
    });

    const overviewView = LiveOverviewView();
    const consumptionView = ConsumptionView();
    const stepsView = StepsDetailView({ onLayoutChange });
    const settingsView = SettingsView();

    const globalBridgeNotice = BridgeStatusNotice({
      dismissible: true,
    });
    const bannerSlotEl = h('div', { className: 'app-bridge-banner-slot', hidden: true }, [
      globalBridgeNotice.el,
    ]);

    function syncGlobalBridgeBanner() {
      const activeView = uiStore.getState().activeView;
      const telemetry = telemetryStore.getState().telemetry;
      const settings = telemetry?.settings;
      const mountMode = settings
        ? normalizeClientWindowMountMode(settings.windowMountMode, settings.enableWindowOverlay)
        : 'sidebar';
      const hasCtxOverrides = Boolean(
        isContextWindowFeatureActive(settings) &&
          settings?.contextWindowMainEnabled !== false &&
          settings?.modelContextWindows &&
          Object.keys(settings.modelContextWindows).length > 0
      );
      const shouldOfferGlobal =
        !isWindowOverlayMode() &&
        activeView !== 'settings' &&
        (mountMode !== 'sidebar' || hasCtxOverrides);
      globalBridgeNotice.refs.update({
        visible: shouldOfferGlobal,
        contextMode: mountMode === 'sidebar' && hasCtxOverrides,
        windowBridge: telemetry?.windowBridge || null,
        hostPlatform: telemetry?.hostPlatform || 'win32',
      });
      patchAttr(bannerSlotEl, 'hidden', globalBridgeNotice.el.hasAttribute('hidden'));
    }

    const viewMap = {
      overview: overviewView.el,
      consumption: consumptionView.el,
      steps: stepsView.el,
      settings: settingsView.el,
    };

    const stageEl = h('div', { className: 'viewport-stage' }, [
      overviewView.el,
      consumptionView.el,
      stepsView.el,
      settingsView.el,
    ]);

    const toastComponent = AppToast({ onDismiss: dismissUiToast });
    const toastEl = toastComponent.el;
    const toastActionBtn = toastComponent.refs.toastActionBtn;
    const syncToastState = (toast) => toastComponent.setProps({ toast });

    const shellEl = h(
      'main',
      {
        className: 'app-shell',
        tabIndex: -1,
        onKeydown: (e) => {
          if (!e || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
          if (isEditableKeyTarget(e)) return;
          const key = String(e.key || '');
          const shortcutIdx = APP_VIEW_SHORTCUT_KEYS.indexOf(key);
          if (shortcutIdx >= 0) {
            const visibleTabs = getVisibleViewTabs();
            const mappedView = visibleTabs[shortcutIdx]?.value || '';
            if (mappedView) {
              e.preventDefault();
              if (uiStore.getState().activeView !== mappedView) {
                uiStore.setState({ activeView: mappedView });
              }
            }
            return;
          }
          if (key === 'r' || key === 'R') {
            e.preventDefault();
            void fetchTelemetry({ force: true });
            return;
          }
          if (key === '/') {
            e.preventDefault();
            sessionHeader.refs?.convSelect?.openAndFocusSearch?.();
          }
        },
      },
      [
        h('div', { className: 'top-deck' }, [sessionHeader.el, topPillNav.el]),
        bannerSlotEl,
        stageEl,
        toastEl,
      ]
    );

    let lastStepsBadgeSig = '';

    function reconcileActiveViewForVisibleTabs(
      settings = telemetryStore.getState().telemetry?.settings
    ) {
      if (!isConsumptionTabEnabled(settings) && uiStore.getState().activeView === 'consumption') {
        uiStore.setState({ activeView: 'overview' });
        return true;
      }
      return false;
    }

    function syncStepsBadge() {
      const uiSt = uiStore.getState();
      const telemetry = telemetryStore.getState().telemetry;
      const scopeForBadge = uiSt.activeView === 'steps' ? uiSt.selectedAgentScope : 'all';
      const { scopedConv } = resolveScopedConversation(
        telemetry,
        scopeForBadge,
        uiSt.ctxInspectorAgentId
      );
      const stepCount = scopedConv?.stepCount ?? 0;
      const tabs = getVisibleViewTabs(telemetry?.settings);
      const badgeSig = `${uiSt.activeView}|${stepCount}|${tabs.map((item) => `${item.value}:${item.label}`).join(',')}`;
      if (badgeSig === lastStepsBadgeSig) return;
      lastStepsBadgeSig = badgeSig;
      topPillNav.setProps({
        modelValue: uiSt.activeView,
        items: tabs.map((tabItem) =>
          tabItem.value === 'steps'
            ? { ...tabItem, badge: stepCount > 0 ? stepCount : '' }
            : tabItem
        ),
      });
    }

    const unsubUi = uiStore.subscribe(
      (st) => st.activeView,
      (activeView) => {
        if (activeView === 'consumption' && !isConsumptionTabEnabled()) {
          uiStore.setState({ activeView: 'overview' });
          return;
        }
        topPillNav.setValue(activeView);
        for (const [key, paneEl] of Object.entries(viewMap)) {
          patchAttr(paneEl, 'hidden', key !== activeView);
        }
        if (activeView === 'overview') {
          overviewView.refs?.viewScrollbar?.refresh();
        } else if (activeView === 'consumption') {
          consumptionView.refs?.viewScrollbar?.refresh();
        } else if (activeView === 'steps') {
          stepsView.refs?.refreshStepTableViewport?.();
          stepsView.refs?.stepsScroll?.refresh();
          stepsView.refs?.modelsScroll?.refresh();
        } else if (activeView === 'settings') {
          settingsView.refs?.viewScrollbar?.refresh();
        }
        syncStepsBadge();
        syncGlobalBridgeBanner();
      }
    );

    let syncedSettingsCtxMode = null;

    function syncContextAgentModeFromSettings(settings) {
      if (!settings || typeof settings !== 'object') return;
      const nextMode = getDefaultCtxInspectorAgentId(settings);
      if (nextMode === syncedSettingsCtxMode) return;
      const prevSynced = syncedSettingsCtxMode;
      syncedSettingsCtxMode = nextMode;
      const curCtx = uiStore.getState().ctxInspectorAgentId;
      if (prevSynced !== null || curCtx === 'main' || curCtx === 'auto') {
        if (curCtx !== nextMode) {
          uiStore.setState({ ctxInspectorAgentId: nextMode });
        }
      }
    }

    syncContextAgentModeFromSettings(telemetryStore.getState().telemetry?.settings);
    reconcileActiveViewForVisibleTabs(telemetryStore.getState().telemetry?.settings);

    // 独立浏览器 / 右侧辅助栏模式：复用全局 AppToast 推送主会话缓存临期提醒（每空闲周期至多一次）
    let standaloneCacheTickTimer = null;
    const notifiedStandaloneCacheCycles = new Set();

    function stopStandaloneCacheTicker() {
      if (standaloneCacheTickTimer) {
        clearInterval(standaloneCacheTickTimer);
        standaloneCacheTickTimer = null;
      }
    }

    function checkStandalonePromptCacheAlert() {
      if (isWindowOverlayMode()) {
        stopStandaloneCacheTicker();
        return;
      }
      const telemetry = telemetryStore.getState().telemetry;
      const settings = telemetry?.settings;
      const promptCache = telemetry?.activeConversation?.promptCache || null;
      const ev = evaluatePromptCacheStatus(promptCache, settings);
      const acEval = evaluatePromptCacheAutoCompactStatus(promptCache, settings);
      const acState = promptCache?.autoCompact || null;
      const overlayAlertEnabled = normalizePromptCacheOverlayAlert(settings?.promptCacheOverlayAlert);
      if (!ev.enabled || !overlayAlertEnabled || !ev.cycleKey) {
        stopStandaloneCacheTicker();
        return;
      }
      if (ev.shouldAlert && !notifiedStandaloneCacheCycles.has(ev.cycleKey)) {
        notifiedStandaloneCacheCycles.add(ev.cycleKey);
        while (notifiedStandaloneCacheCycles.size > 32) {
          const oldest = notifiedStandaloneCacheCycles.values().next().value;
          if (!oldest) break;
          notifiedStandaloneCacheCycles.delete(oldest);
        }
        const canSkipAutoCompact = Boolean(
          acEval.active &&
            acState?.supportedEndpoint !== false &&
            !acState?.skipped &&
            acState?.state !== 'triggered' &&
            acState?.state !== 'unsupported' &&
            (acEval.state === 'scheduled' || acEval.state === 'due')
        );
        let detailText = t('promptCache.alertMeta', {
          model: ev.modelLabel || ev.modelFamily || t('fmt.unknownModel'),
          ctx: formatPromptCacheContextSummary(ev.contextPct, ev.contextTokens),
        });
        if (canSkipAutoCompact && acEval.remainingToTriggerSec > 0) {
          detailText += ` · ${t('promptCache.autoCompactCountdown', {
            time: formatPromptCacheCountdown(acEval.remainingToTriggerSec),
          })}`;
        }
        showUiToast({
          message: t('promptCache.alertExpiringTitle', {
            time: formatPromptCacheCountdown(ev.remainingSec),
          }),
          detail: detailText,
          actionLabel: canSkipAutoCompact
            ? t('promptCache.skipAutoCompactBtn')
            : t('promptCache.copyCompactBtn'),
          onAction: () => {
            if (canSkipAutoCompact) {
              void skipPromptCacheAutoCompactCycle(ev.cycleKey, ev.cascadeId).then(() => {
                showUiToast({
                  message: t('promptCache.skippedAutoCompactToast'),
                  tone: 'ok',
                  durationMs: 2200,
                });
              });
              return;
            }
            void copyPlainTextToClipboard('/compact').then((ok) => {
              if (ok) {
                showUiToast({
                  message: t('promptCache.copiedCompactToast'),
                  tone: 'ok',
                  durationMs: 2200,
                });
              }
            });
          },
          tone: 'warn',
          durationMs: 12000,
        });
      }
      const shouldTick =
        (ev.state === 'warm' || ev.state === 'expiring') &&
        !notifiedStandaloneCacheCycles.has(ev.cycleKey);
      if (shouldTick && !standaloneCacheTickTimer) {
        standaloneCacheTickTimer = setInterval(() => {
          checkStandalonePromptCacheAlert();
        }, 1000);
      } else if (!shouldTick) {
        stopStandaloneCacheTicker();
      }
    }

    const buildAppPromptCacheSig = (pc) => {
      if (!pc || typeof pc !== 'object') return '';
      const ac = pc.autoCompact || null;
      return `${pc.cascadeId || ''}|${Number(pc.lastTouchMs || 0)}|${pc.isMainRunning ? 1 : 0}|${pc.hasRunningSubagents ? 1 : 0}|${pc.waitingApproval ? 1 : 0}|${pc.lastStepIsCompaction ? 1 : 0}|${Math.round(Number(pc.contextPct || 0))}|${pc.modelGroupId || ''}|${ac?.active ? 1 : 0}|${ac?.state || ''}|${ac?.skipped ? 1 : 0}|${ac?.supportedEndpoint === false ? 0 : 1}`;
    };

    const unsubStepCount = telemetryStore.subscribe(
      (st) => ({
        stepCount: st.telemetry?.activeConversation?.stepCount ?? 0,
        totalStepsAllAgents: st.telemetry?.activeConversation?.totalStepsAllAgents ?? 0,
        subagentCount: st.telemetry?.activeConversation?.subagentCount ?? 0,
        promptCacheSig: buildAppPromptCacheSig(st.telemetry?.activeConversation?.promptCache),
        promptCacheAlertEnabled: st.telemetry?.settings?.promptCacheAlertEnabled,
        promptCacheOverlayAlert: st.telemetry?.settings?.promptCacheOverlayAlert,
        promptCacheMinContextPct: st.telemetry?.settings?.promptCacheMinContextPct,
        promptCacheWarnBeforeSec: st.telemetry?.settings?.promptCacheWarnBeforeSec,
        promptCacheFamilyTtlSec: st.telemetry?.settings?.promptCacheFamilyTtlSec,
        promptCacheModelTtlSec: st.telemetry?.settings?.promptCacheModelTtlSec,
        promptCacheAutoCompactRiskAccepted: st.telemetry?.settings?.promptCacheAutoCompactRiskAccepted,
        promptCacheAutoCompactEnabled: st.telemetry?.settings?.promptCacheAutoCompactEnabled,
        promptCacheAutoCompactMinContextPct: st.telemetry?.settings?.promptCacheAutoCompactMinContextPct,
        promptCacheAutoCompactBeforeSec: st.telemetry?.settings?.promptCacheAutoCompactBeforeSec,
        windowMountMode: st.telemetry?.settings?.windowMountMode,
        enableWindowOverlay: st.telemetry?.settings?.enableWindowOverlay,
        contextAgentMode: st.telemetry?.settings?.contextAgentMode,
        developerModeEnabled: st.telemetry?.settings?.developerModeEnabled,
        riskyFeaturesEnabled: st.telemetry?.settings?.riskyFeaturesEnabled,
        contextWindowRiskAccepted: st.telemetry?.settings?.contextWindowRiskAccepted,
        contextWindowMainEnabled: st.telemetry?.settings?.contextWindowMainEnabled,
        modelContextWindows: st.telemetry?.settings?.modelContextWindows,
        consumptionTabVisible: isConsumptionTabEnabled(st.telemetry?.settings),
        windowBridge: st.telemetry?.windowBridge,
        hostPlatform: st.telemetry?.hostPlatform,
      }),
      () => {
        const curSettings = telemetryStore.getState().telemetry?.settings;
        syncContextAgentModeFromSettings(curSettings);
        reconcileActiveViewForVisibleTabs(curSettings);
        syncStepsBadge();
        syncGlobalBridgeBanner();
        checkStandalonePromptCacheAlert();
      }
    );
    checkStandalonePromptCacheAlert();

    const unsubScopeBadge = uiStore.subscribe(
      (st) => st.selectedAgentScope,
      () => syncStepsBadge()
    );

    const unsubToast = uiStore.subscribe(
      (st) => st.toast,
      (toast) => syncToastState(toast)
    );
    syncToastState(uiStore.getState().toast);

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        syncStepsBadge();
        globalBridgeNotice.refs.refreshLabels();
        patchAttr(bannerSlotEl, 'hidden', globalBridgeNotice.el.hasAttribute('hidden'));
      }
    );

    onCleanup(() => {
      stopStandaloneCacheTicker();
      toastComponent.destroy();
      unsubUi();
      unsubStepCount();
      unsubScopeBadge();
      unsubToast();
      unsubI18n();
      globalBridgeNotice.destroy();
      sessionHeader.destroy();
      topPillNav.destroy();
      overviewView.destroy();
      consumptionView.destroy();
      stepsView.destroy();
      settingsView.destroy();
    });

    return {
      el: shellEl,
      refs: {
        sessionHeader,
        topPillNav,
        globalBridgeNotice,
        toastEl,
        toastActionBtn,
        overviewView,
        consumptionView,
        stepsView,
        settingsView,
      },
    };
  },
});
