/**
 * @fileoverview Maintenance operations and their telemetry refreshes.
 */

import { assertRequestContext } from '../core/httpClient.js';
import { triggerSidecarBundleReload } from '../core/sidebarHotReload.js';
import { getSettingsRevision, reconcileIncomingTelemetrySettings } from './settingsTransactions.js';
import {
  postCacheRebuild,
  postCloudSync,
  postFxSync,
  postBridgeRelaunch,
  postCliStatusLineAction,
  postPluginUpdate,
} from '../api/maintenanceApi.js';
import { telemetryStore } from './telemetryState.js';
import { clearPluginUpdateNotice, setPluginUpdateNotice } from './uiStore.js';
import {
  captureEndpointContext,
  clearConsumptionRangeCache,
  clearConversationViewCache,
  fetchTelemetry,
} from './telemetryActions.js';
export async function rebuildTrajectoryCache() {
  const context = captureEndpointContext();
  const res = await postCacheRebuild(context);
  assertRequestContext(context);
  clearConsumptionRangeCache();
  clearConversationViewCache();
  const latestTelemetry = await fetchTelemetry({ force: true });
  assertRequestContext(context);
  return {
    ...(res && typeof res === 'object' ? res : {}),
    cacheRebuild: latestTelemetry?.cacheRebuild || null,
  };
}

export async function triggerCloudSync() {
  const context = captureEndpointContext();
  const res = await postCloudSync(context);
  assertRequestContext(context);
  clearConsumptionRangeCache();
  clearConversationViewCache();
  await fetchTelemetry({ force: true });
  return res;
}

export async function triggerFxSync() {
  const context = captureEndpointContext();
  const res = await postFxSync(context);
  assertRequestContext(context);
  if (res?.fxStatus) {
    const cur = telemetryStore.getState().telemetry;
    if (cur) {
      telemetryStore.setState({
        telemetry: { ...cur, fxStatus: res.fxStatus },
      });
    }
  }
  return res;
}


export async function triggerBridgeHostRelaunch(options = {}) {
  const context = captureEndpointContext();
  const payload =
    options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const res = await postBridgeRelaunch(payload, context);
  assertRequestContext(context);
  if (
    payload.action === 'create_macos_wrapper' ||
    payload.action === 'remove_macos_wrapper'
  ) {
    const cur = telemetryStore.getState().telemetry;
    if (cur && res && typeof res === 'object' && typeof res.macWrapperExists === 'boolean') {
      telemetryStore.setState({
        telemetry: {
          ...cur,
          windowBridge: {
            ...(cur.windowBridge || {}),
            macWrapperExists: res.macWrapperExists,
            ...(typeof res.macDesktopWrapperExists === 'boolean'
              ? { macDesktopWrapperExists: res.macDesktopWrapperExists }
              : {}),
            ...(typeof res.macIdeWrapperExists === 'boolean'
              ? { macIdeWrapperExists: res.macIdeWrapperExists }
              : {}),
            macWrapperPaths: Array.isArray(res.macWrapperPaths) ? res.macWrapperPaths : [],
          },
        },
      });
    }
    void fetchTelemetry({ force: true });
  }
  return res;
}

export async function triggerCliStatusLineAction(action) {
  const context = captureEndpointContext();
  const revision = getSettingsRevision();
  const res = await postCliStatusLineAction(action, context);
  assertRequestContext(context);
  const cur = telemetryStore.getState().telemetry;
  if (cur && res && typeof res === 'object') {
    const nextTelemetry = {
      ...cur,
      ...(res.cliStatusLine ? { cliStatusLine: res.cliStatusLine } : {}),
      ...(res.settings ? reconcileIncomingTelemetrySettings({ settings: { ...cur.settings, ...res.settings } }, revision) : {}),
    };
    telemetryStore.setState({ telemetry: nextTelemetry });
  }
  void fetchTelemetry({ force: true });
  return res;
}
function compareClientSemver(a, b) {
  const parse = (raw) => {
    const cleaned = String(raw || '').trim().replace(/^v/i, '').replace(/\+.*$/, '');
    if (!cleaned) return null;
    const dashIdx = cleaned.indexOf('-');
    const core = (dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned).split('.').map((n) => Number.parseInt(n, 10) || 0);
    const pre = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
    return { core, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length, 3); i += 1) {
    const diff = (pa.core[i] || 0) - (pb.core[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : pa.pre > pb.pre ? 1 : 0;
}

export async function triggerPluginUpdate({ pollIntervalMs = 750, maxWaitMs = 300_000 } = {}) {
  clearPluginUpdateNotice();
  const context = captureEndpointContext();
  let res = await postPluginUpdate(context);
  assertRequestContext(context);
  if (res?.cloudStatus) {
    const cur = telemetryStore.getState().telemetry;
    if (cur) {
      telemetryStore.setState({
        telemetry: { ...cur, cloudStatus: res.cloudStatus },
      });
    }
  }
  if ((res?.accepted || res?.inProgress) && !res?.restarting && res?.ok !== false) {
    const startingVersion =
      res?.previousVersion ||
      res?.cloudStatus?.currentPluginVersion ||
      telemetryStore.getState().telemetry?.cloudStatus?.currentPluginVersion ||
      '';
    const initialLastUpdateError = String(
      res?.cloudStatus?.lastUpdateError ||
        telemetryStore.getState().telemetry?.cloudStatus?.lastUpdateError ||
        ''
    );
    const startedAtMs = Number(res?.startedAtMs || Date.now());
    const deadlineMs = Date.now() + Math.max(1000, Number(maxWaitMs) || 300_000);
    const stepDelayMs = Math.max(10, Number(pollIntervalMs) || 750);
    let consecutiveNulls = 0;
    let consecutiveIdleWithoutResult = 0;
    let settledRes = null;

    while (Date.now() < deadlineMs) {
      await new Promise((r) => setTimeout(r, stepDelayMs));
      assertRequestContext(context);
      const tel = await fetchTelemetry({ silent: true }).catch(() => null);
      assertRequestContext(context);
      if (!tel) {
        consecutiveNulls += 1;
        if (consecutiveNulls >= 30) {
          settledRes = { ok: false, message: '' };
          break;
        }
        continue;
      }
      consecutiveNulls = 0;
      const cs = tel.cloudStatus || null;
      if (
        cs?.currentPluginVersion &&
        startingVersion &&
        compareClientSemver(cs.currentPluginVersion, startingVersion) > 0
      ) {
        settledRes = cs.lastUpdateResult?.ok
          ? { ...cs.lastUpdateResult, cloudStatus: cs }
          : {
              ok: true,
              mode: cs.installMode || 'git',
              previousVersion: startingVersion,
              currentVersion: cs.currentPluginVersion,
              restarting: true,
              message: cs.lastUpdateResult?.message || '',
              cloudStatus: cs,
            };
        break;
      }
      if (cs && !cs.isUpdating) {
        const resAt = Number(cs.lastUpdateResult?.updatedAtMs || 0);
        if (cs.lastUpdateResult && resAt >= startedAtMs - 1500) {
          settledRes = { ...cs.lastUpdateResult, cloudStatus: cs };
          break;
        }
        const errAt = Number(cs.lastUpdateErrorAtMs || 0);
        const isFreshUpdateError =
          errAt > 0
            ? errAt >= startedAtMs - 1500
            : Boolean(cs.lastUpdateError && cs.lastUpdateError !== initialLastUpdateError);
        if (cs.lastUpdateError && isFreshUpdateError) {
          settledRes = { ok: false, message: cs.lastUpdateError, cloudStatus: cs };
          break;
        }
        if (res?.alreadyUpdating) {
          settledRes = {
            ok: false,
            skipped: true,
            message: cs.lastUpdateResult?.message || '',
            cloudStatus: cs,
          };
          break;
        }
        consecutiveIdleWithoutResult += 1;
        if (consecutiveIdleWithoutResult >= 2) {
          settledRes = { ok: false, skipped: true, message: '', cloudStatus: cs };
          break;
        }
      } else {
        consecutiveIdleWithoutResult = 0;
      }
    }
    res = settledRes || { ok: false, message: '' };
  }
  if (!res?.ok) {
    const failureMsg =
      res?.message ||
      res?.cloudStatus?.lastUpdateError ||
      res?.cloudStatus?.lastUpdateResult?.message ||
      '';
    if (failureMsg) {
      setPluginUpdateNotice(failureMsg, { tone: res?.skipped ? 'warn' : 'error' });
    }
    void fetchTelemetry({ force: true }).catch((refreshError) => {
      console.error('Telemetry refresh after plugin update failure failed', refreshError);
    });
    return res;
  }
  if (res?.ok && res?.restarting) {
    await new Promise((r) => setTimeout(r, 1100));
    const reloadAction = triggerSidecarBundleReload(`plugin-update-${Date.now()}`);
    if (reloadAction.mode === 'location') {
      return res;
    }
    if (reloadAction.mode === 'in-place' && (await reloadAction.promise)) {
      return res;
    }
  }
  await fetchTelemetry({ force: true });
  return res;
}
