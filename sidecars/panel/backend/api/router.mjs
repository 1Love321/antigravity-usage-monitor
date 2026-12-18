/**
 * @fileoverview Sidecar Webview 与主窗口双栖桥接共享的 API 路由分发与运行时引导层。
 *
 * 与 `sidecar_sdk` 完全解耦，使同一套遥测聚合、偏好持久化、云端目录同步与自更新逻辑可同时服务于：
 * 1. Antigravity 2.0 客户端右侧辅助栏 (`main.mjs` -> `SidecarApp`)；
 * 2. Antigravity IDE / 2.0 后台守护桥接进程 (`mcp-entry.mjs` -> `bridge-daemon.mjs`)。
 */

import { BRIDGE_API_ROUTE_DEFS } from '../../shared/window-bridge-protocol.mjs';
import {
  bootBundleVersion,
  executePromptCacheAutoCompactAction,
  executeQuotaReservationLogAction,
  executeRebuildCacheAction,
  executeTelemetryAction,
} from './telemetry.mjs';
import { clearTelemetryBuilderMemo } from '../telemetry/service.mjs';
import { ensureCliStatusLineConfigured } from '../cli/install.mjs';
import { ensureCliUsageHookConfigured } from '../cli/usage-hook-config.mjs';
import { ensureLsEndpointDiscovered } from '../upstream/discovery.mjs';
import { executeAccountCredentialAction } from './accounts.mjs';
import {
  executeBridgeRelaunchAction,
  executeCliStatusLineAction,
  executeHostI18nGetAction,
  executeHostI18nPostAction,
  executeModelContextWindowAction,
  executeResetSettingsAction,
  executeSettingsAction,
} from './settings.mjs';
import {
  executeNetworkProxyGetAction,
  executeNetworkProxyPostAction,
} from './network-proxy.mjs';
import {
  executeDeveloperRadarGetAction,
  executeDeveloperRadarPostAction,
} from './developer-radar.mjs';
import {
  executeSessionMigrationCatalogAction,
  executeSessionMigrationMigrateAction,
  executeSessionsCleanupPreviewAction,
  executeSessionsDeleteAction,
  executeSessionsListAction,
  executeSessionsRedactLedgerAction,
  executeSessionsRevealAction,
  executeSessionsSearchAction,
} from './sessions.mjs';
import { getCloudStatus, pluginUpdateState, readInstalledPluginVersion, rebuildActiveCatalog } from '../pricing/catalog.mjs';
import { getEffectiveHostTheme, recordPreloadHostTheme } from '../host/theme-store.mjs';
import { isAccountSwitchFeatureActive } from '../settings/schema.mjs';
import { isPlainObject, readLocalAsync } from '../core/http-helpers.mjs';
import { loadSettings } from '../settings/store.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import {
  cleanupStaleUpdateStagingDirs,
  performPluginUpdate,
  scheduleSidecarRestart,
  setSidecarRestartHandler,
  syncCloudCatalog,
} from '../updater/plugin-updater.mjs';
import {
  inspectPluginInstallHealth,
  isPluginUpdateBusy,
  recoverStagedGitFastForwardUpdate,
} from '../updater/staged-apply.mjs';
import { revealLocalExportFile, writeLocalExportFile } from './local-files.mjs';
import { startDefaultWindowBridge } from '../bridge/controller.mjs';
import { syncFxRates } from '../pricing/fx-rates.mjs';
import { warmAccountPublicListCache } from '../accounts/actions.mjs';

export async function executeCloudSyncAction() {
  const cloudStatus = await syncCloudCatalog({ force: true });
  clearTelemetryBuilderMemo();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: !cloudStatus.lastSyncError, cloudStatus }),
  };
}

export async function executeFxSyncAction(opts = {}) {
  const syncFn = typeof opts?.syncFxRatesFn === 'function' ? opts.syncFxRatesFn : syncFxRates;
  const fxStatus = await syncFn({ force: true });
  clearTelemetryBuilderMemo();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: !fxStatus.lastError, fxStatus }),
  };
}

const PLUGIN_UPDATE_ACCEPT_GRACE_MS = 150;

export async function executePluginUpdateAction() {
  const startedAtMs = Date.now();
  const previousVersion = readInstalledPluginVersion();
  const wasAlreadyUpdating = Boolean(pluginUpdateState.isUpdating || isPluginUpdateBusy());
  const updatePromise = performPluginUpdate({ isAuto: false });
  const raceResult = await Promise.race([
    updatePromise.then((result) => ({ settled: true, result })),
    new Promise((resolve) => setTimeout(() => resolve({ settled: false }), PLUGIN_UPDATE_ACCEPT_GRACE_MS)),
  ]);
  if (raceResult.settled && !raceResult.result?.inProgress) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ...raceResult.result, cloudStatus: getCloudStatus() }),
    };
  }
  if (!raceResult.settled) {
    updatePromise.catch(() => {});
  }
  const alreadyUpdating = Boolean(
    wasAlreadyUpdating || (raceResult.settled && raceResult.result?.inProgress)
  );
  const statusNow = getCloudStatus();
  return {
    status: 202,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok: true,
      accepted: true,
      inProgress: true,
      ...(alreadyUpdating ? { alreadyUpdating: true } : {}),
      previousVersion,
      currentVersion: statusNow.currentPluginVersion || previousVersion,
      startedAtMs,
      message: alreadyUpdating
        ? raceResult.result?.message || '已有插件更新任务正在后台执行…'
        : '正在后台执行插件更新…',
      cloudStatus: { ...statusNow, isUpdating: true },
    }),
  };
}

export function executeExportFileAction(data, opts = {}) {
  const result = writeLocalExportFile(data || {}, {
    ...(opts?.exportDir ? { overrideDir: opts.exportDir } : {}),
    ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts?.fallbackDataDir ? { fallbackDataDir: opts.fallbackDataDir } : {}),
  });
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeRevealFileAction(data, opts = {}) {
  const result = revealLocalExportFile(data?.filePath, {
    ...(opts?.platform ? { platform: opts.platform } : {}),
    ...(typeof opts?.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
  });
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

const BRIDGE_ROUTE_LOOKUP = new Map(
  BRIDGE_API_ROUTE_DEFS.map((r) => [`${r.method}:${r.path}`, r.action])
);

export async function dispatchBridgeApiRequest(pathname, method, data, opts = undefined) {
  const action = BRIDGE_ROUTE_LOOKUP.get(`${String(method || '').toUpperCase()}:${pathname}`);
  switch (action) {
    case 'telemetry':
      return executeTelemetryAction(data, opts);
    case 'settings':
      if (isPlainObject(data) && data.__bridgeAction === 'relaunch') {
        return executeBridgeRelaunchAction(data);
      }
      if (isPlainObject(data) && typeof data.__cliStatusLineAction === 'string') {
        return executeCliStatusLineAction(data.__cliStatusLineAction);
      }
      if (isPlainObject(data) && data.__sessionMigrationAction === 'catalog') {
        return executeSessionMigrationCatalogAction(data, opts);
      }
      if (isPlainObject(data) && data.__sessionMigrationAction === 'migrate') {
        return executeSessionMigrationMigrateAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && typeof data.__sessionManagerAction === 'string') {
        const smPayload = isPlainObject(data.payload) ? data.payload : data;
        if (data.__sessionManagerAction === 'list') {
          return executeSessionsListAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'cleanup_preview') {
          return executeSessionsCleanupPreviewAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'delete') {
          return executeSessionsDeleteAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'redact_ledger') {
          return executeSessionsRedactLedgerAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'reveal') {
          return executeSessionsRevealAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'search') {
          return executeSessionsSearchAction(smPayload, opts);
        }
      }
      if (isPlainObject(data) && data.__exportFileAction === 'save') {
        return executeExportFileAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && data.__exportFileAction === 'reveal') {
        return executeRevealFileAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && data.__quotaReservationAction === 'log') {
        return executeQuotaReservationLogAction();
      }
      if (isPlainObject(data) && typeof data.__hostI18nAction === 'string') {
        if (data.__hostI18nAction === 'get') {
          return executeHostI18nGetAction(opts);
        }
        return executeHostI18nPostAction(
          { ...(isPlainObject(data.payload) ? data.payload : {}), action: data.__hostI18nAction },
          opts
        );
      }
      if (isPlainObject(data) && typeof data.__networkProxyAction === 'string') {
        if (data.__networkProxyAction === 'get') {
          return executeNetworkProxyGetAction(data.payload || data, opts);
        }
        return executeNetworkProxyPostAction(
          { ...(isPlainObject(data.payload) ? data.payload : {}), action: data.__networkProxyAction },
          opts
        );
      }
      if (isPlainObject(data) && typeof data.__developerRadarAction === 'string') {
        if (data.__developerRadarAction === 'get') {
          return executeDeveloperRadarGetAction(data.payload || data, opts);
        }
        return executeDeveloperRadarPostAction(
          { ...(isPlainObject(data.payload) ? data.payload : {}), action: data.__developerRadarAction },
          opts
        );
      }
      if (isPlainObject(data) && data.__fxAction === 'sync') {
        return executeFxSyncAction(opts);
      }
      if (isPlainObject(data) && data.__hostThemeAction === 'cache') {
        const saved = recordPreloadHostTheme(data.payload);
        return {
          status: 200,
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store' },
          body: JSON.stringify({
            ok: Boolean(saved),
            hostTheme: saved || getEffectiveHostTheme(),
          }),
        };
      }
      return executeSettingsAction(data);
    case 'accounts_get':
      return executeAccountCredentialAction(undefined, opts);
    case 'accounts_update':
      return executeAccountCredentialAction(data, opts);
    case 'context_window':
      return executeModelContextWindowAction(data, opts);
    case 'settings_reset':
      return executeResetSettingsAction();
    case 'cache_rebuild':
      return executeRebuildCacheAction(data, opts);
    case 'cloud_sync':
      return executeCloudSyncAction();
    case 'fx_sync':
      return executeFxSyncAction(opts);
    case 'plugin_update':
      return executePluginUpdateAction();
    case 'bridge_relaunch':
      return executeBridgeRelaunchAction(data);
    case 'session_migration_catalog':
      return executeSessionMigrationCatalogAction(data, opts);
    case 'session_migration_migrate':
      return executeSessionMigrationMigrateAction(data, opts);
    case 'export_file':
      return executeExportFileAction(data, opts);
    case 'reveal_file':
      return executeRevealFileAction(data, opts);
    case 'quota_reservation_log':
      return executeQuotaReservationLogAction();
    case 'host_i18n_get':
      return executeHostI18nGetAction(opts);
    case 'host_i18n_action':
      return executeHostI18nPostAction(data, opts);
    case 'network_proxy_get':
      return executeNetworkProxyGetAction(data, opts);
    case 'network_proxy_action':
      return executeNetworkProxyPostAction(data, opts);
    case 'developer_radar_get':
      return executeDeveloperRadarGetAction(data, opts);
    case 'developer_radar_action':
      return executeDeveloperRadarPostAction(data, opts);
    case 'sessions_list_page':
      return executeSessionsListAction({ ...data, stream: true }, opts);
    case 'sessions_list':
      return executeSessionsListAction(data, opts);
    case 'sessions_search':
      return executeSessionsSearchAction(data, opts);
    case 'sessions_cleanup_preview':
      return executeSessionsCleanupPreviewAction(data, opts);
    case 'sessions_delete':
      return executeSessionsDeleteAction(data, opts);
    case 'sessions_redact_ledger':
      return executeSessionsRedactLedgerAction(data, opts);
    case 'sessions_reveal':
      return executeSessionsRevealAction(data, opts);
    case 'prompt_cache_auto_compact':
      return executePromptCacheAutoCompactAction(data, opts);
    default:
      return {
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Not found' }),
      };
  }
}

/**
 * 启动进程级双栖窗口桥接器（兼容 Sidecar 环境与独立后台守护进程环境）。
 *
 * @param {{ allowDynamicLs?: boolean, onRestart?: () => void, isInitialBoot?: boolean }} [options]
 */
export function bootWindowBridgeRuntime({
  allowDynamicLs = false,
  onRestart = null,
  isInitialBoot = false,
} = {}) {
  if (lsRuntimeEndpoint.addr === 'test.invalid') return null;
  if (!allowDynamicLs && !lsRuntimeEndpoint.addr) return null;

  let recoverySettled = false;
  let deferredDriftRestart = false;
  const updateRecovery = recoverStagedGitFastForwardUpdate()
    .then((recovered) => {
      if (recovered) rebuildActiveCatalog();
      return recovered;
    })
    .catch((err) => {
      pluginUpdateState.lastError = err.message;
      console.error(`[usage-monitor] ${err.message}`);
      return false;
    })
    .finally(() => {
      recoverySettled = true;
    });

  setTimeout(() => {
    void updateRecovery.then(() => {
      cleanupStaleUpdateStagingDirs({ scheduleFollowUp: true });
      inspectPluginInstallHealth();
    });
  }, 1500).unref?.();

  const bootSettings = loadSettings();
  ensureCliStatusLineConfigured({ enabled: bootSettings.enableCliStatusLine !== false });
  ensureCliUsageHookConfigured({ enabled: bootSettings.enableCliUsageHook === true });
  if (allowDynamicLs && isAccountSwitchFeatureActive(bootSettings)) {
    setTimeout(() => {
      void warmAccountPublicListCache();
    }, 80).unref?.();
  }

  const triggerRestart =
    typeof onRestart === 'function' ? onRestart : () => scheduleSidecarRestart(150);
  if (typeof onRestart === 'function') {
    setSidecarRestartHandler(onRestart);
  }
  const handleVersionDrift = () => {
    if (!recoverySettled) {
      deferredDriftRestart = true;
      return;
    }
    triggerRestart();
  };

  void updateRecovery
    .then(async (recovered) => {
      if (recovered || deferredDriftRestart) {
        triggerRestart();
        return;
      }
      if (lsRuntimeEndpoint.baseUrl || (await ensureLsEndpointDiscovered({ force: false }))) {
        await syncCloudCatalog({ force: false });
      }
    })
    .catch(() => {});
  syncFxRates({ force: false }).catch(() => {});

  return startDefaultWindowBridge({
    handleApiRequest: (pathname, method, data, ctx) =>
      dispatchBridgeApiRequest(pathname, method, data, {
        onRestart: triggerRestart,
        ...(ctx?.endpointId !== undefined ? { endpointId: ctx.endpointId } : {}),
      }),
    readAssetFn: readLocalAsync,
    bootBundleVersion,
    onVersionDrift: handleVersionDrift,
  });
}
