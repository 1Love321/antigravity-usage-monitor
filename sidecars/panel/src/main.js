/**
 * @fileoverview Async entry point for Antigravity Usage & Speed Monitor.
 * Automatically branches between Auxiliary Sidebar Webview mode (`#app-root`)
 * and Main Window Dual-Mount Overlay mode (`window.__AGUsageMonitorBridge`).
 */

import {
  HOST_THEME_FALLBACK_STYLE_ID,
  getHostThemeSignature,
} from '../shared/host-theme.mjs';
import { App } from './App.js';
import { mountWindowOverlay } from './components/layout/WindowOverlayShell.js';
import { applyAppearanceToRoot, syncHostThemeFallback } from './core/appearance.js';
import { setTokenUnitMode } from './core/formatters.js';
import { createDisposableScope } from './core/disposableScope.js';
import { isWindowOverlayMode } from './core/httpClient.js';
import {
  SIDEBAR_HOT_RELOAD_ATTR,
  SIDEBAR_HOT_RELOAD_RUNTIME_KEY,
} from './core/sidebarHotReload.js';
import { cacheHostThemeSnapshot } from './api/settingsApi.js';
import { i18nStore, setI18nLanguage, syncDocumentLocale } from './i18n/index.js';
import {
  seedActiveBundleVersion,
  startAsyncTelemetryLoop,
} from './store/telemetryActions.js';
import { telemetryStore } from './store/telemetryState.js';
import { uiStore } from './store/uiStore.js';

function isTitleNode(node) {
  return String(node?.tagName || '').toUpperCase() === 'TITLE';
}

function isHotReloadNode(node) {
  if (!node) return false;
  return Boolean(node.getAttribute?.(SIDEBAR_HOT_RELOAD_ATTR) || node.dataset?.agHotReload);
}

function isOwnHeadMutation(record) {
  if (!record) return false;
  if (record.target?.id === HOST_THEME_FALLBACK_STYLE_ID) return true;
  if (record.target?.parentNode?.id === HOST_THEME_FALLBACK_STYLE_ID) return true;
  if (isTitleNode(record.target) || isTitleNode(record.target?.parentNode)) return true;
  if (isHotReloadNode(record.target) || isHotReloadNode(record.target?.parentNode)) return true;
  if (record.type === 'childList') {
    const nodes = [...(record.addedNodes || []), ...(record.removedNodes || [])];
    if (
      nodes.length > 0 &&
      nodes.every((n) => n?.id === HOST_THEME_FALLBACK_STYLE_ID || isTitleNode(n) || isHotReloadNode(n))
    ) {
      return true;
    }
  }
  return false;
}

async function bootstrapApp(mountTarget = document.getElementById('app-root')) {
  if (!mountTarget) return null;
  const scope = createDisposableScope('Panel');
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    scope.dispose();
  }
  try {
    const appInstance = App();
    scope.add(() => appInstance.destroy());
    mountTarget.appendChild(appInstance.el);

    let syncingAppearance = false;
    let lastReportedNativeThemeSig = '';
    let nativeReportTimer = null;
    scope.add(() => { if (nativeReportTimer) clearTimeout(nativeReportTimer); nativeReportTimer = null; });

    const scheduleNativeHostThemeCache = (snapshot) => {
      const sig = getHostThemeSignature(snapshot);
      if (!sig || sig === lastReportedNativeThemeSig) return;
      if (typeof window === 'undefined' || !window.sidecar?.fetch) return;
      if (nativeReportTimer) {
        clearTimeout(nativeReportTimer);
      }
      nativeReportTimer = setTimeout(() => {
        nativeReportTimer = null;
        if (disposed || sig === lastReportedNativeThemeSig) return;
        lastReportedNativeThemeSig = sig;
        void cacheHostThemeSnapshot(snapshot).catch((error) => console.error('Host theme cache failed', error));
      }, 250);
    };

    const syncDocAppearance = (settings, hostTheme = telemetryStore.getState().telemetry?.hostTheme) => {
      if (disposed || syncingAppearance) return;
      syncingAppearance = true;
      try {
        setI18nLanguage(settings?.language);
        setTokenUnitMode(settings?.tokenUnitMode);
        syncDocumentLocale(typeof document !== 'undefined' ? document : null);
        if (typeof document !== 'undefined' && document.documentElement) {
          const isStandalone = document.documentElement.getAttribute?.('data-standalone') === 'true';
          const telemetryLoaded = Boolean(telemetryStore.getState().telemetry);
          const fallbackRes = syncHostThemeFallback(hostTheme, {
            doc: document,
            win: typeof window !== 'undefined' ? window : null,
            isStandalone,
            telemetryLoaded,
          });
          applyAppearanceToRoot(document.documentElement, settings, {
            includeFontScale: true,
            fallbackHostTheme: hostTheme || null,
          });
          if (fallbackRes.mode === 'native' && fallbackRes.snapshot && !isStandalone) {
            scheduleNativeHostThemeCache(fallbackRes.snapshot);
          }
        }
      } finally {
        syncingAppearance = false;
      }
    };

    const initialTel = telemetryStore.getState().telemetry;
    syncDocAppearance(initialTel?.settings, initialTel?.hostTheme);

    const unsubDocLocale = i18nStore.subscribe(
      (st) => st.locale,
      () => syncDocumentLocale(typeof document !== 'undefined' ? document : null)
    );
    scope.add(unsubDocLocale);
    const unsubAppearance = telemetryStore.subscribe(
      (st) => st.telemetry?.settings,
      (settings) => syncDocAppearance(settings, telemetryStore.getState().telemetry?.hostTheme)
    );
    scope.add(unsubAppearance);
    const unsubHostTheme = telemetryStore.subscribe(
      (st) => st.telemetry?.hostTheme,
      (hostTheme) => syncDocAppearance(telemetryStore.getState().telemetry?.settings, hostTheme)
    );
    scope.add(unsubHostTheme);

    let hostThemeObserver = null;
    let colorSchemeMql = null;
    const onHostThemeChange = (records) => {
      if (disposed) return;
      if (Array.isArray(records) && records.length > 0 && records.every(isOwnHeadMutation)) {
        return;
      }
      const tel = telemetryStore.getState().telemetry;
      syncDocAppearance(tel?.settings, tel?.hostTheme);
    };
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      hostThemeObserver = new MutationObserver(onHostThemeChange);
      scope.add(() => hostThemeObserver.disconnect());
      if (document.documentElement) {
        hostThemeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'],
        });
      }
      if (document.body) {
        hostThemeObserver.observe(document.body, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'],
        });
      }
      if (document.head) {
        hostThemeObserver.observe(document.head, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      }
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      colorSchemeMql = window.matchMedia('(prefers-color-scheme: dark)');
      colorSchemeMql?.addEventListener?.('change', onHostThemeChange);
      scope.add(() => colorSchemeMql?.removeEventListener?.('change', onHostThemeChange));
    }
    scope.add(startAsyncTelemetryLoop(2000));
    return { appInstance, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

function captureSidebarHotReloadState() {
  const ui = typeof uiStore?.getState === 'function' ? uiStore.getState() : null;
  const tel = typeof telemetryStore?.getState === 'function' ? telemetryStore.getState() : null;
  return {
    ui: ui
      ? {
          activeView: ui.activeView,
          stepsSubTab: ui.stepsSubTab,
          settingsSubTab: ui.settingsSubTab,
          settingsStructureTab: ui.settingsStructureTab,
          selectedAgentScope: ui.selectedAgentScope,
          ctxInspectorAgentId: ui.ctxInspectorAgentId,
        }
      : null,
    telemetry: tel
      ? {
          selectedConversationId: tel.selectedConversationId,
          selectedTimeRange: tel.selectedTimeRange,
          selectedCyclePool: tel.selectedCyclePool,
          customStartMs: tel.customStartMs,
          customEndMs: tel.customEndMs,
          telemetry: tel.telemetry || null,
        }
      : null,
  };
}

function restoreSidebarHotReloadState(snapshot, targetBundleVersion) {
  if (snapshot?.ui && typeof uiStore?.setState === 'function') {
    const patch = {};
    for (const key of [
      'activeView',
      'stepsSubTab',
      'settingsSubTab',
      'settingsStructureTab',
      'selectedAgentScope',
      'ctxInspectorAgentId',
    ]) {
      if (typeof snapshot.ui[key] === 'string' && snapshot.ui[key]) {
        patch[key] = snapshot.ui[key];
      }
    }
    if (Object.keys(patch).length > 0) {
      uiStore.setState(patch, { sync: true });
    }
  }
  if (snapshot?.telemetry && typeof telemetryStore?.setState === 'function') {
    const patch = {};
    if (typeof snapshot.telemetry.selectedConversationId === 'string') {
      patch.selectedConversationId = snapshot.telemetry.selectedConversationId;
    }
    if (
      typeof snapshot.telemetry.selectedTimeRange === 'string' &&
      snapshot.telemetry.selectedTimeRange
    ) {
      patch.selectedTimeRange = snapshot.telemetry.selectedTimeRange;
    }
    if (
      typeof snapshot.telemetry.selectedCyclePool === 'string' &&
      snapshot.telemetry.selectedCyclePool
    ) {
      patch.selectedCyclePool = snapshot.telemetry.selectedCyclePool;
    }
    if (Number.isFinite(snapshot.telemetry.customStartMs)) {
      patch.customStartMs = snapshot.telemetry.customStartMs;
    }
    if (Number.isFinite(snapshot.telemetry.customEndMs)) {
      patch.customEndMs = snapshot.telemetry.customEndMs;
    }
    if (snapshot.telemetry.telemetry && typeof snapshot.telemetry.telemetry === 'object') {
      patch.telemetry = snapshot.telemetry.telemetry;
    }
    if (Object.keys(patch).length > 0) {
      telemetryStore.setState(patch, { sync: true });
    }
  }
  if (targetBundleVersion && typeof seedActiveBundleVersion === 'function') {
    seedActiveBundleVersion(targetBundleVersion);
  }
}

function startEntry() {
  if (isWindowOverlayMode()) {
    mountWindowOverlay();
    return;
  }
  if (
    typeof window !== 'undefined' &&
    !window.sidecar?.fetch &&
    typeof document !== 'undefined' &&
    document.documentElement
  ) {
    document.documentElement.setAttribute('data-standalone', 'true');
  }
  let runtimeGeneration = 1;
  if (typeof window !== 'undefined') {
    const prev = window[SIDEBAR_HOT_RELOAD_RUNTIME_KEY];
    if (prev && typeof prev === 'object') {
      let snapshot = null;
      try {
        snapshot = typeof prev.captureState === 'function' ? prev.captureState() : null;
      } catch {
        snapshot = null;
      }
      const targetBundleVersion = String(prev.pendingTargetBundleVersion || '').trim();
      runtimeGeneration = Math.max(1, Number(prev.generation || 0) + 1);
      try {
        prev.dispose?.();
      } catch (error) {
        console.error('Previous sidebar runtime teardown failed', error);
      }
      restoreSidebarHotReloadState(snapshot, targetBundleVersion);
    }
  }
  const mountTarget = typeof document !== 'undefined' ? document.getElementById('app-root') : null;
  while (mountTarget?.firstChild) {
    mountTarget.firstChild.remove();
  }
  let runtime = null;
  let exited = false;
  let runtimeHandle = null;
  const disposeCurrent = () => {
    if (exited) return;
    exited = true;
    window.removeEventListener('pagehide', onPageHide);
    const active = runtime;
    runtime = null;
    active?.dispose();
    if (
      typeof window !== 'undefined' &&
      window[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] === runtimeHandle
    ) {
      delete window[SIDEBAR_HOT_RELOAD_RUNTIME_KEY];
    }
  };
  const onPageHide = (event) => {
    if (event.persisted) return;
    disposeCurrent();
  };
  runtimeHandle = {
    generation: runtimeGeneration,
    pendingTargetBundleVersion: '',
    dispose: disposeCurrent,
    captureState: captureSidebarHotReloadState,
  };
  if (typeof window !== 'undefined') {
    window[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] = runtimeHandle;
  }
  window.addEventListener('pagehide', onPageHide);
  void bootstrapApp(mountTarget).then(
    (instance) => {
      if (exited) instance?.dispose();
      else runtime = instance;
    },
    (error) => {
      disposeCurrent();
      console.error('Panel startup failed', error);
    }
  );
}

function init() {
  if (typeof document === 'undefined') return;
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', () => {
      startEntry();
    });
  } else {
    startEntry();
  }
}

init();
