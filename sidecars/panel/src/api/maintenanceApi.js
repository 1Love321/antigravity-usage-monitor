/**
 * @fileoverview maintenanceApi business requests.
 */

import { callSidecarApi, callSidecarApiWithCompatibility } from '../core/httpClient.js';

export function postCacheRebuild(context) {
  return callSidecarApiWithCompatibility('/api/cache/rebuild', {
    body: {},
    context,
    cdpTimeoutMs: 60000,
  });
}
export function postCloudSync(context) {
  return callSidecarApiWithCompatibility('/api/cloud-sync', {
    body: {},
    context,
    cdpTimeoutMs: 25000,
  });
}
export function postPluginUpdate(context) {
  return callSidecarApiWithCompatibility('/api/plugin-update', {
    body: {},
    context,
    cdpTimeoutMs: 60000,
  });
}
export function postFxSync(context) {
  return callSidecarApiWithCompatibility('/api/fx-sync', {
    body: {},
    compatibilityBody: { __fxAction: 'sync' },
    context,
    cdpTimeoutMs: 20000,
  });
}
export function postBridgeRelaunch(options, context) {
  return callSidecarApiWithCompatibility('/api/bridge/relaunch', {
    body: options,
    compatibilityBody: { ...options, __bridgeAction: 'relaunch' },
    context,
    cdpTimeoutMs: 20000,
  });
}
export function requestQuotaReservationLog(context) {
  return callSidecarApiWithCompatibility('/api/quota-reservation/log', {
    method: 'GET',
    compatibilityBody: { __quotaReservationAction: 'log' },
    context,
  });
}
export async function postCliStatusLineAction(action, context) {
  try {
    return await callSidecarApi('/api/settings', { method: 'POST', body: { __cliStatusLineAction: String(action || 'force_install') }, context });
  } catch (error) {
    if (
      error?.data &&
      typeof error.data === 'object' &&
      error.data.ok === false &&
      ('cliStatusLine' in error.data || 'result' in error.data)
    ) {
      return error.data;
    }
    throw error;
  }
}
