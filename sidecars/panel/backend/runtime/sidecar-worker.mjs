/**
 * @fileoverview Hot-reloadable backend Worker runtime (`sidecar-worker.mjs`) for `main.mjs`.
 *
 * Isolates all ESM backend modules (`api/router.mjs`, `telemetry/service.mjs`, `bridge/controller.mjs`,
 * `pricing/catalog.mjs`, etc.) inside a dedicated V8 Worker isolate so plugin updates (in-app Git/ZIP
 * or external file overwrite while Antigravity is open) can tear down and respawn a fresh Worker
 * without ever exiting the parent `SidecarApp` process or losing its host-assigned HTTP port.
 */

import { parentPort, workerData } from 'node:worker_threads';
import {
  bootBundleVersion,
} from '../api/telemetry.mjs';
import {
  bootWindowBridgeRuntime,
  dispatchBridgeApiRequest,
} from '../api/router.mjs';
import { computeRuntimeCodeVersion } from '../core/runtime-version.mjs';
import { flushAccountQuotaHistoryNow } from '../quota/account-history.mjs';
import { flushQuotaReservationStateNow } from '../quota/reservation-tracker.mjs';
import { flushSafetyMonitorStateNow } from '../safety/scanner.mjs';
import { flushAllEndpointCachesNow } from '../upstream/endpoints.mjs';
import { shutdownSessionPages } from '../sessions/pages.mjs';
import { stopLocalBackgroundCacheRebuild } from '../scanner/background-drain.mjs';
import { setActiveSamePidWorkerThreads } from '../pricing/catalog.mjs';
import { isPluginUpdateBusy } from '../updater/staged-apply.mjs';

let shuttingDown = false;
let reloadRequested = false;

function requestWorkerReload() {
  if (shuttingDown || reloadRequested) return;
  reloadRequested = true;
  try {
    parentPort?.postMessage({ type: 'reload_request' });
  } catch {
    // Ignore postMessage errors if parent is already closing
  }
}

const bridgeController = bootWindowBridgeRuntime({
  allowDynamicLs: true,
  onRestart: requestWorkerReload,
  isInitialBoot: workerData?.isInitialBoot === true,
});

const driftWatchTimer = setInterval(() => {
  if (shuttingDown || reloadRequested || isPluginUpdateBusy()) return;
  try {
    const diskVersion = String(computeRuntimeCodeVersion() || '');
    if (bootBundleVersion && diskVersion && diskVersion !== String(bootBundleVersion)) {
      requestWorkerReload();
    }
  } catch {
    // Ignore transient file stat errors while files are being overwritten
  }
}, 3000);
driftWatchTimer.unref?.();

async function gracefulStop() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(driftWatchTimer);
  try {
    await stopLocalBackgroundCacheRebuild();
  } catch {
    // Ignore background rebuild cancellation errors
  }
  try {
    await shutdownSessionPages();
  } catch {
    // Ignore session scan worker termination errors
  }
  for (const flushFn of [
    flushAccountQuotaHistoryNow,
    flushQuotaReservationStateNow,
    flushSafetyMonitorStateNow,
    flushAllEndpointCachesNow,
  ]) {
    try {
      flushFn();
    } catch {
      // Ignore cache flush errors
    }
  }
  try {
    await bridgeController?.stop?.({ disposeWindows: false });
  } catch {
    // Ignore shutdown errors
  }
}

parentPort?.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'active_workers') {
    setActiveSamePidWorkerThreads(msg.threadIds);
    return;
  }
  if (msg.type === 'shutdown') {
    await gracefulStop();
    try {
      parentPort?.postMessage({ type: 'shutdown_ack', id: msg.id });
    } catch {
      // Ignore closed channel
    }
    return;
  }

  if (msg.type === 'api') {
    const reqId = msg.id;
    try {
      const out = await dispatchBridgeApiRequest(
        String(msg.pathname || ''),
        String(msg.method || 'GET'),
        msg.data,
        { onRestart: requestWorkerReload }
      );
      parentPort?.postMessage({
        type: 'api_result',
        id: reqId,
        ok: true,
        response: {
          status: out?.status || 200,
          contentType: out?.contentType || 'application/json',
          headers: out?.headers || { 'Cache-Control': 'no-store' },
          body: typeof out?.body === 'string' ? out.body : JSON.stringify(out?.body ?? {}),
        },
      });
    } catch (err) {
      parentPort?.postMessage({
        type: 'api_result',
        id: reqId,
        ok: false,
        error: err?.message || 'Worker API execution failed',
      });
    }
  }
});

parentPort?.postMessage({ type: 'ready', bundleVersion: bootBundleVersion });
