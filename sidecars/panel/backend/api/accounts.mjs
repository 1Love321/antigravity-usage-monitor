/** @fileoverview 账号凭据动作、风险确认和 nonce 校验。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import {
  buildEndpointErrorResponse,
  resolveActionEndpoint,
  stripEndpointField,
} from '../upstream/endpoints.mjs';
import { clearTelemetryBuilderMemo } from '../telemetry/service.mjs';
import {
  flushAccountQuotaHistoryNow,
  getAccountLatestQuotaSnapshots,
  getAccountQuotaHistoryPayload,
  getLatestRecordedHostEmail,
} from '../quota/account-history.mjs';
import { handleAccountCredentialAction } from '../accounts/actions.mjs';
import { isAccountPlatformSupported } from '../accounts/keyring.mjs';
import { isAccountSwitchFeatureActive } from '../settings/schema.mjs';
import { isPlainObject } from '../core/http-helpers.mjs';
import {
  issueAccountActionNonce,
  mergeAccountQuotaSnapshots,
  verifyAccountActionNonce,
} from '../accounts/credentials.mjs';
import { loadSettings } from '../settings/store.mjs';

const NONCE_PROTECTED_ACCOUNT_ACTIONS = new Set([
  'save',
  'capture',
  'switch',
  'remove',
  'loginStart',
  'setPassword',
  'unlockVault',
  'lockVault',
  'changePassword',
  'disablePassword',
  'resetVault',
]);

function mergeSafeHostQuotas(vaultQuotas, accounts) {
  const safeSnapshots = getAccountLatestQuotaSnapshots({
    allowedEmails: Array.isArray(accounts) ? accounts : [],
  });
  return mergeAccountQuotaSnapshots(vaultQuotas, safeSnapshots);
}

export async function executeAccountCredentialAction(data, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  if (epCtx.isTrueRemote) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ supported: false, accounts: [], error: 'unsupported' }),
    };
  }
  const cleanData = stripEndpointField(data);
  const action = cleanData?.action || 'list';
  const loadSettingsImpl =
    typeof opts?.loadSettingsFn === 'function' ? opts.loadSettingsFn : loadSettings;
  const riskAccepted =
    opts?.bypassRiskCheck === true || isAccountSwitchFeatureActive(loadSettingsImpl());
  if (!riskAccepted) {
    if (action !== 'list') {
      return {
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify({
          error: 'riskNotAccepted',
          actionNonce: issueAccountActionNonce(),
        }),
      };
    }
    const hostEmail = getLatestRecordedHostEmail();
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        supported: isAccountPlatformSupported(process.platform),
        riskLocked: true,
        accounts: [],
        selectedEmail: '',
        quotas: {},
        quotaHistory: getAccountQuotaHistoryPayload({
          allowedEmails: hostEmail ? [hostEmail] : [],
        }),
        actionNonce: issueAccountActionNonce(),
      }),
    };
  }
  if (NONCE_PROTECTED_ACCOUNT_ACTIONS.has(action) && !verifyAccountActionNonce(cleanData?.actionNonce)) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        error: 'invalidActionNonce',
        actionNonce: issueAccountActionNonce(),
      }),
    };
  }
  if (action === 'switch' || action === 'capture') {
    flushAccountQuotaHistoryNow();
  }
  const result = await handleAccountCredentialAction({
    ...(isPlainObject(cleanData) ? cleanData : {}),
    action,
    includeSecurity: true,
  });
  if (action === 'switch' && !result?.error) {
    flushAccountQuotaHistoryNow();
    clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
  }
  const hostEmail = getLatestRecordedHostEmail();
  const allowedHistoryEmails = Array.isArray(result?.accounts)
    ? [...new Set([...result.accounts, ...(hostEmail ? [hostEmail] : [])])]
    : hostEmail
      ? [hostEmail]
      : null;
  const mergedQuotas =
    result && typeof result === 'object' && Array.isArray(result.accounts)
      ? mergeSafeHostQuotas(result.quotas, result.accounts)
      : null;
  const enriched =
    result && typeof result === 'object'
      ? {
          ...result,
          ...(mergedQuotas ? { quotas: mergedQuotas } : {}),
          ...(action === 'list' || Array.isArray(result.accounts)
            ? {
                quotaHistory: getAccountQuotaHistoryPayload({
                  allowedEmails: allowedHistoryEmails,
                }),
              }
            : {}),
          actionNonce: issueAccountActionNonce(),
        }
      : result;
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(enriched),
  };
}
