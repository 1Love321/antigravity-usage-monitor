/**
 * @fileoverview sessionApi business requests.
 */

import { callSidecarApiWithCompatibility } from '../core/httpClient.js';

export function requestMigrationCatalog(context) {
  return callSidecarApiWithCompatibility('/api/session-migration/catalog', {
    method: 'GET',
    compatibilityBody: { __sessionMigrationAction: 'catalog' },
    context,
  });
}
export function requestSessionMigration(payload, context) {
  return callSidecarApiWithCompatibility('/api/session-migration/migrate', {
    method: 'POST',
    body: payload,
    compatibilityBody: { __sessionMigrationAction: 'migrate', payload },
    context,
    businessResult: true,
  });
}
export function requestLocalSessionsList(context) {
  return callSidecarApiWithCompatibility('/api/sessions/list', {
    method: 'GET',
    compatibilityBody: { __sessionManagerAction: 'list' },
    context,
    businessResult: true,
  });
}
export async function requestLocalSessionsPage(payload, context) {
  const compatibilityBody = { __sessionManagerAction: 'list', payload: payload || {} };
  try {
    return await callSidecarApiWithCompatibility('/api/sessions/list', {
      method: 'POST',
      body: payload || {},
      compatibilityBody,
      context,
      businessResult: true,
    });
  } catch (error) {
    if (payload?.stream && Number(error?.httpStatus) === 405) {
      return callSidecarApiWithCompatibility('/api/settings', {
        method: 'POST',
        body: compatibilityBody,
        context,
        businessResult: true,
      });
    }
    throw error;
  }
}
export function requestSessionCleanupPreview(payload, context) {
  return callSidecarApiWithCompatibility('/api/sessions/cleanup-preview', {
    method: 'POST',
    body: payload,
    compatibilityBody: { __sessionManagerAction: 'cleanup_preview', payload },
    context,
    businessResult: true,
  });
}
export function requestLocalSessionsDelete(payload, context) {
  return callSidecarApiWithCompatibility('/api/sessions/delete', {
    method: 'POST',
    body: payload,
    compatibilityBody: { __sessionManagerAction: 'delete', payload },
    context,
    businessResult: true,
  });
}
export function requestLocalLedgerRedaction(context) {
  return callSidecarApiWithCompatibility('/api/sessions/redact-ledger', {
    method: 'POST',
    body: {},
    compatibilityBody: { __sessionManagerAction: 'redact_ledger', payload: {} },
    context,
    businessResult: true,
  });
}
export function requestLocalSessionsSearch(params = {}, context) {
  const qs = new URLSearchParams();
  const q = String(params?.q ?? params?.query ?? '').trim();
  if (q) qs.set('q', q);
  const rawLimit = params?.limit;
  let safeLimit;
  if (rawLimit !== undefined && rawLimit !== null && Number.isFinite(Number(rawLimit))) {
    safeLimit = Math.max(1, Math.min(100, Math.floor(Number(rawLimit))));
    qs.set('limit', String(safeLimit));
  }
  const source = String(params?.source || '').trim();
  if (source && source !== 'all') qs.set('source', source);
  const queryString = qs.toString();
  const path = queryString ? `/api/sessions/search?${queryString}` : '/api/sessions/search';
  return callSidecarApiWithCompatibility(path, {
    method: 'GET',
    abortKey: 'sessions-search',
    compatibilityBody: {
      __sessionManagerAction: 'search',
      payload: {
        q,
        ...(safeLimit !== undefined ? { limit: safeLimit } : {}),
        ...(source && source !== 'all' ? { source } : {}),
      },
    },
    context,
    businessResult: true,
  });
}
