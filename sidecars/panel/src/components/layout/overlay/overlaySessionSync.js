/**
 * @fileoverview Host route, bridge endpoint and mount-mode transitions.
 */

import { LOCAL_ENDPOINT_ID, WINDOW_BRIDGE_ENDPOINT_KEY, WINDOW_BRIDGE_KEY, isForceTopbarOverlay, isVsCodeExtensionHost, readInjectedWindowBridge, resolveClientEffectiveOverlayMountMode } from '../../../../shared/window-bridge-protocol.mjs';
import { normalizeVsCodeMountMode as normalizeClientVsCodeMountMode, normalizeWindowMountMode as normalizeClientWindowMountMode } from '../../../../shared/settings-normalization.mjs';
import { extractHostRouteCascadeId } from '../../../core/hostRoute.js';
import { applyExternalSettingsPush, areSettingValuesEqual } from '../../../store/settingsTransactions.js';
import { fetchTelemetry, resetTelemetryForEndpointSwitch, selectConversation } from '../../../store/telemetryActions.js';
import { getDefaultCtxInspectorAgentId, resolveHostRouteMatch } from '../../../domain/telemetrySelectors.js';
import { telemetryStore } from '../../../store/telemetryState.js';
import { uiStore } from '../../../store/uiStore.js';

export function createOverlaySessionSync({ isDisposed, ensureCapsuleDocked }) {
  let lastObservedRouteId = extractHostRouteCascadeId();
  let lastAppliedMountMode = resolveClientEffectiveOverlayMountMode(
    telemetryStore.getState().telemetry?.settings
  );

  function syncHostRouteIfChanged() {
    if (isDisposed()) return;
    const currentRouteId = extractHostRouteCascadeId();
    if (currentRouteId === lastObservedRouteId) return;
    const prevRouteId = lastObservedRouteId;
    lastObservedRouteId = currentRouteId;
    const st = telemetryStore.getState();
    const activeCascadeId = String(st.telemetry?.activeConversation?.cascadeId || '').trim();
    const isSameActiveRoot =
      Boolean(activeCascadeId) &&
      Boolean(currentRouteId) &&
      currentRouteId.toLowerCase() === activeCascadeId.toLowerCase();
    const isChildOfActiveRoot =
      Boolean(currentRouteId) &&
      Boolean(resolveHostRouteMatch(st.telemetry, currentRouteId)?.isChildRoute);
    const shouldPreserveSameSession =
      !currentRouteId || isSameActiveRoot || isChildOfActiveRoot;
    const selectedMatchesPrevRoute =
      Boolean(prevRouteId) &&
      Boolean(st.selectedConversationId) &&
      st.selectedConversationId.toLowerCase() === prevRouteId.toLowerCase();
    const nextSelectedId =
      st.selectedConversationId &&
      ((currentRouteId &&
        st.selectedConversationId.toLowerCase() !== currentRouteId.toLowerCase()) ||
        (!currentRouteId && selectedMatchesPrevRoute))
        ? ''
        : st.selectedConversationId;
    if (!shouldPreserveSameSession) {
      uiStore.setState({
        selectedAgentScope: 'all',
        ctxInspectorAgentId: getDefaultCtxInspectorAgentId(st.telemetry?.settings),
      });
    }
    void selectConversation(nextSelectedId, { hostRouteConversationId: currentRouteId });
  }

    function updateBridge(nextBridge) {
      if (isDisposed() || !nextBridge || typeof nextBridge !== 'object') return false;
      const port = Number(nextBridge.port || 0);
      const token = String(nextBridge.token || '');
      if (!Number.isInteger(port) || port <= 0 || !token) return false;
      const cur = readInjectedWindowBridge() || {};
      const prevEndpointId = String(cur[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID);
      const nextEndpointId =
        nextBridge[WINDOW_BRIDGE_ENDPOINT_KEY] !== undefined
          ? String(nextBridge[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID)
          : prevEndpointId;
      const portChanged = Number(cur.port || 0) !== port || String(cur.token || '') !== token;
      const endpointChanged = prevEndpointId !== nextEndpointId;
      const prevForceTopbar = Boolean(cur.forceTopbarMode);
      const prevIsVsCodeHost = Boolean(cur.isVsCodeHost);
      cur.port = port;
      cur.token = token;
      cur[WINDOW_BRIDGE_ENDPOINT_KEY] = nextEndpointId;
      if (nextBridge.isVsCodeHost !== undefined) {
        cur.isVsCodeHost = Boolean(nextBridge.isVsCodeHost);
      }
      if (nextBridge.forceTopbarMode !== undefined) {
        cur.forceTopbarMode = Boolean(nextBridge.forceTopbarMode);
      }
      if (nextBridge.isRemoteEndpoint !== undefined) {
        cur.isRemoteEndpoint = Boolean(nextBridge.isRemoteEndpoint);
      }
      if (nextBridge.endpointLabel !== undefined) {
        cur.endpointLabel = String(nextBridge.endpointLabel || '');
      }
      const hostFlagsChanged =
        Boolean(cur.forceTopbarMode) !== prevForceTopbar ||
        Boolean(cur.isVsCodeHost) !== prevIsVsCodeHost;
      if (portChanged || endpointChanged) {
        const keepCdpTransport = Boolean(
          cur.isRemoteEndpoint &&
            typeof window !== 'undefined' &&
            window.location?.protocol === 'https:'
        );
        cur.transportMode = keepCdpTransport ? 'cdp' : 'http';
      }
      if (endpointChanged) {
        if (cur.rpcPending instanceof Map) {
          for (const [id, pending] of cur.rpcPending) {
            const queuedIndex = cur.rpcQueue?.findIndex(item => item.id === id) ?? -1;
            const queuedItem = queuedIndex >= 0 ? cur.rpcQueue[queuedIndex] : null;
            const method = String(pending.method || queuedItem?.method || 'GET').toUpperCase();
            if (pending.endpointBound === false || (queuedIndex < 0 && method !== 'GET')) continue;
            if (queuedIndex >= 0) cur.rpcQueue.splice(queuedIndex, 1);
            cur.rpcPending.delete(id);
            const switchErr = new Error('Bridge endpoint switched');
            switchErr.name = 'AbortError';
            pending.reject(switchErr);
          }
        }
      }
      window[WINDOW_BRIDGE_KEY] = cur;
      if (hostFlagsChanged) {
        lastAppliedMountMode = resolveClientEffectiveOverlayMountMode(
          telemetryStore.getState().telemetry?.settings,
          cur
        );
        ensureCapsuleDocked();
      }
      if (endpointChanged) {
        resetTelemetryForEndpointSwitch();
        void fetchTelemetry({ force: true });
      } else {
        void fetchTelemetry({ force: false });
      }
      return true;
  }
  function applyMountMode(nextMode) {
      if (isDisposed()) return false;
      const bridgeConfig = readInjectedWindowBridge();
      if (isForceTopbarOverlay(bridgeConfig)) {
        if (bridgeConfig) bridgeConfig.mountMode = 'dual';
        lastAppliedMountMode = 'dual';
        return ensureCapsuleDocked();
      }
      if (isVsCodeExtensionHost(bridgeConfig)) {
        const normalizedVsCode = normalizeClientVsCodeMountMode(nextMode);
        if (bridgeConfig) bridgeConfig.mountMode = normalizedVsCode;
        const curTel = telemetryStore.getState().telemetry;
        if (curTel?.settings) {
          telemetryStore.setState({
            telemetry: {
              ...curTel,
              settings: {
                ...curTel.settings,
                vsCodeMountMode: normalizedVsCode,
              },
            },
          });
        }
        lastAppliedMountMode = normalizedVsCode;
        return ensureCapsuleDocked();
      }
      const normalized = normalizeClientWindowMountMode(nextMode, nextMode !== 'sidebar');
      if (bridgeConfig) bridgeConfig.mountMode = normalized;
      const curTel = telemetryStore.getState().telemetry;
      if (curTel?.settings) {
        telemetryStore.setState({
          telemetry: {
            ...curTel,
            settings: {
              ...curTel.settings,
              windowMountMode: normalized,
              enableWindowOverlay: normalized !== 'sidebar',
            },
          },
        });
      }
      lastAppliedMountMode = normalized;
      return ensureCapsuleDocked();
  }
  function applySettings(nextSettings) {
      if (isDisposed() || !nextSettings || typeof nextSettings !== 'object') return false;
      const curTel = telemetryStore.getState().telemetry;
      const bridgeConfig = readInjectedWindowBridge();
      if (!curTel) {
        const nextMode = resolveClientEffectiveOverlayMountMode(nextSettings, bridgeConfig);
        if (bridgeConfig && !isForceTopbarOverlay(bridgeConfig)) {
          bridgeConfig.mountMode = nextMode;
        }
        lastAppliedMountMode = nextMode;
        void fetchTelemetry({ force: false });
        return true;
      }
      const mergedSettings = applyExternalSettingsPush(curTel.settings, nextSettings);
      const nextMode = resolveClientEffectiveOverlayMountMode(mergedSettings, bridgeConfig);
      if (bridgeConfig && !isForceTopbarOverlay(bridgeConfig)) {
        bridgeConfig.mountMode = nextMode;
      }
      if (
        nextMode === lastAppliedMountMode &&
        areSettingValuesEqual(curTel.settings, mergedSettings)
      ) {
        return true;
      }
      telemetryStore.setState(
        {
          telemetry: {
            ...curTel,
            settings: mergedSettings,
          },
        },
        { sync: true }
      );
      return true;
  }

  return { syncHostRouteIfChanged, updateBridge, applyMountMode, applySettings, getMountMode: () => lastAppliedMountMode, setMountMode: mode => { lastAppliedMountMode = mode; } };
}
