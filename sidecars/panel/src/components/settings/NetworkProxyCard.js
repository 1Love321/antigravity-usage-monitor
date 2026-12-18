/**
 * @fileoverview Plugin Proxy card (`NetworkProxyCard.js`).
 *
 * Mounted inside `SettingsOtherTab` directly above Runtime Settings.
 * Supports:
 * - Compact runtime status pill for the plugin's own outbound proxy,
 * - Three modes: `off` (direct) / `system` (OS auto-detect) / `manual` (protocol + host + port),
 * - Loopback-protected `NO_PROXY` bypass list,
 * - Two-stage connectivity diagnostics (TCP port + Google CloudCode tunnel) displayed inline in the header row,
 * - Immediate save & apply with zero host relaunch required.
 */

import {
  DEFAULT_NETWORK_PROXY_BYPASS,
  formatNetworkProxyHost,
  isValidNetworkProxyBypass,
  maskNetworkProxyUrl,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
} from '../../../shared/settings-normalization.mjs';
import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';
import {
  fetchNetworkProxyStatus,
  testNetworkProxyConnectivity,
} from '../../store/networkProxyActions.js';
import { saveSettingsPatch } from '../../store/settingsActions.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { SegmentedControl } from '../ui/SegmentedControl.js';

function defaultPortForProtocol(proto) {
  if (proto === 'https:') return '443';
  if (proto === 'socks5:' || proto === 'socks5h:') return '1080';
  return '80';
}

function parseProxyDraftParts(rawUrl, fallbackProtocol = 'http:') {
  const trimmed = String(rawUrl || '').trim();
  const safeFallback =
    fallbackProtocol === 'socks5:' || fallbackProtocol === 'https:' ? fallbackProtocol : 'http:';
  if (!trimmed) {
    return { protocol: safeFallback, host: '', port: '', auth: '', parsed: false };
  }
  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  let candidate = trimmed;
  if (hasExplicitScheme && /^socks:\/\//i.test(candidate)) {
    candidate = `socks5://${candidate.slice('socks://'.length)}`;
  }
  try {
    const u = new URL(hasExplicitScheme ? candidate : `${safeFallback}//${candidate}`);
    const rawProto = u.protocol.toLowerCase();
    if (
      hasExplicitScheme &&
      rawProto !== 'http:' &&
      rawProto !== 'https:' &&
      rawProto !== 'socks5:' &&
      rawProto !== 'socks5h:'
    ) {
      return { protocol: safeFallback, host: trimmed, port: '', auth: '', parsed: false };
    }
    const protocol = hasExplicitScheme
      ? rawProto === 'socks5:' || rawProto === 'socks5h:'
        ? 'socks5:'
        : rawProto === 'https:'
          ? 'https:'
          : 'http:'
      : safeFallback;
    const auth =
      u.username || u.password
        ? `${u.username}${u.password ? `:${u.password}` : ''}@`
        : '';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    let port = u.port || '';
    if (!port && (hasExplicitScheme || /:\d{1,5}\/?$/.test(trimmed))) {
      // WHATWG URL strips default ports (:80 for http, :443 for https)
      port = defaultPortForProtocol(protocol);
    }
    return { protocol, host, port, auth, parsed: Boolean(host) };
  } catch {
    return { protocol: safeFallback, host: trimmed, port: '', auth: '', parsed: false };
  }
}

function looksLikeCompleteProxyPaste(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^(?:https?|socks5h?|socks):\/\/.+/i.test(trimmed)) return true;
  if (/^\[[0-9a-fA-F:.]+\]:\d{1,5}$/.test(trimmed)) return true;
  if (/^(?:[^:@/\s]+(?::[^@/\s]*)?@)?[^:/\s]+:\d{1,5}$/.test(trimmed)) return true;
  return false;
}

function getProxyModeOptions() {
  return [
    { value: 'off', label: t('settings.oth.proxyModeOff') },
    { value: 'system', label: t('settings.oth.proxyModeSystem') },
    { value: 'manual', label: t('settings.oth.proxyModeManual') },
  ];
}

const PROXY_PROTOCOL_OPTIONS = Object.freeze([
  { value: 'http:', label: 'HTTP' },
  { value: 'socks5:', label: 'SOCKS5' },
  { value: 'https:', label: 'HTTPS' },
]);

export const NetworkProxyCard = defineComponent({
  name: 'NetworkProxyCard',
  setup({ getProps, onCleanup }) {
    let latestSettings = null;
    let latestStatus = null;
    let draftMode = 'system';
    let draftProtocol = 'http:';
    let draftHost = '';
    let draftPort = '';
    let draftAuth = '';
    let draftAuthHost = '';
    let draftBypass = DEFAULT_NETWORK_PROXY_BYPASS;
    let hasEditedMode = false;
    let hasEditedManual = false;
    let hasEditedBypass = false;
    let loadedInitialStatus = false;
    let isSaving = false;
    let isTesting = false;
    let isRefreshingSys = false;
    let isForceRefreshingSys = false;
    let lastExplicitStatusAtMs = 0;
    let headerStatusTimer = null;
    let destroyed = false;

    // Memoized control sync markers to avoid redundant DOM/geometry churn on 2s polls
    let lastModeRenderedValue = null;
    let lastModeRenderedLabelsKey = '';
    let lastProtoRenderedValue = null;
    let lastProtoRenderedAria = '';
    let lastLayoutSig = '';

    const titleEl = h('span', { text: t('settings.oth.proxyTitle') });
    const headerStatusEl = h('span', {
      className: 'text-muted settings-panel-status proxy-header-status',
      text: '',
    });

    function clearHeaderStatusTimer() {
      if (headerStatusTimer) {
        clearTimeout(headerStatusTimer);
        headerStatusTimer = null;
      }
    }

    function showHeaderStatus(text, autoClearMs = 0, tone = '') {
      clearHeaderStatusTimer();
      const str = String(text || '');
      patchText(headerStatusEl, str);
      patchAttr(headerStatusEl, 'title', str || null);
      patchClasses(headerStatusEl, {
        'is-ok': Boolean(str) && tone === 'ok',
        'is-warn': Boolean(str) && tone === 'warn',
        'is-error': Boolean(str) && tone === 'error',
      });
      if (str && autoClearMs > 0) {
        headerStatusTimer = setTimeout(() => {
          headerStatusTimer = null;
          if (!destroyed && headerStatusEl.textContent === str) {
            patchText(headerStatusEl, '');
            patchAttr(headerStatusEl, 'title', null);
            patchClasses(headerStatusEl, { 'is-ok': false, 'is-warn': false, 'is-error': false });
          }
        }, autoClearMs);
      }
    }

    function applySmartSplitIfComplete(rawText) {
      if (!looksLikeCompleteProxyPaste(rawText)) return false;
      const parsed = parseProxyDraftParts(rawText, draftProtocol);
      if (!parsed.parsed || !parsed.host) return false;
      draftProtocol = parsed.protocol;
      draftHost = parsed.host;
      if (parsed.port) {
        draftPort = parsed.port;
      } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(String(rawText || '').trim())) {
        draftPort = defaultPortForProtocol(parsed.protocol);
      }
      draftAuth = parsed.auth;
      draftAuthHost = parsed.auth ? parsed.host : '';
      hostInput.value = draftHost;
      portInput.value = draftPort;
      hasEditedManual = true;
      return true;
    }

    function composeManualUrl() {
      let hostRaw = String(draftHost || '').trim();
      let proto = draftProtocol;
      let portStr = String(draftPort || '').trim();
      let auth = draftAuth;

      if (looksLikeCompleteProxyPaste(hostRaw)) {
        const parsed = parseProxyDraftParts(hostRaw, draftProtocol);
        if (parsed.parsed && parsed.host) {
          proto = parsed.protocol;
          hostRaw = parsed.host;
          if (parsed.port) portStr = parsed.port;
          auth = parsed.auth;
        }
      }

      const host = hostRaw.replace(/^\[|\]$/g, '');
      if (!host && !portStr) return { url: '', errorKey: '' };
      if (!host || /[\x00-\x1f\x7f\s'"`\\;$|&<>\/]/.test(host)) {
        return { url: '', errorKey: 'settings.oth.proxyErrInvalidHost' };
      }
      if (!/^\d{1,5}$/.test(portStr)) {
        return { url: '', errorKey: 'settings.oth.proxyErrInvalidPort' };
      }
      const portNum = Number(portStr);
      if (portNum < 1 || portNum > 65535) {
        return { url: '', errorKey: 'settings.oth.proxyErrInvalidPort' };
      }
      const formattedHost = formatNetworkProxyHost(host);
      const candidate = `${proto}//${auth}${formattedHost}:${portNum}`;
      const normalized = normalizeNetworkProxyUrl(candidate);
      if (!normalized) {
        return { url: '', errorKey: 'settings.oth.proxyErrInvalidHost' };
      }
      return { url: normalized, errorKey: '' };
    }

    function isDraftDirty() {
      if (!latestSettings) return false;
      const savedMode = normalizeNetworkProxyMode(latestSettings.networkProxyMode);
      const savedUrl = normalizeNetworkProxyUrl(latestSettings.networkProxyUrl);
      const savedBypass = normalizeNetworkProxyBypass(latestSettings.networkProxyBypass);
      const built = composeManualUrl();
      if (draftMode !== savedMode) return true;
      if (draftMode === 'manual' && built.url !== savedUrl) return true;
      if (draftMode !== 'off') {
        if (!isValidNetworkProxyBypass(draftBypass)) return true;
        if (normalizeNetworkProxyBypass(draftBypass) !== savedBypass) return true;
      }
      return false;
    }

    // --- Mode Selector ---
    const modeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.proxyModeLabel'),
    });
    const modeSwitch = SegmentedControl({
      ariaLabel: t('settings.oth.proxyModeLabel'),
      modelValue: 'system',
      options: getProxyModeOptions(),
      onUpdateModelValue: async (nextVal) => {
        if (isSaving || destroyed) return;
        const prevMode = draftMode;
        const prevEditedMode = hasEditedMode;
        const nextMode = normalizeNetworkProxyMode(nextVal);
        draftMode = nextMode;
        hasEditedMode = nextMode === 'manual';
        showHeaderStatus('');
        syncView();
        if (nextMode === 'system') {
          void refreshRuntimeStatus(true);
        }
        if (nextMode === 'off' || nextMode === 'system') {
          isSaving = true;
          showHeaderStatus(t('settings.saving'), 0);
          try {
            const saved = await saveSettingsPatch({ networkProxyMode: nextMode });
            if (saved && typeof saved === 'object') {
              latestSettings = { ...(latestSettings || {}), ...saved };
            }
            hasEditedMode = false;
            showHeaderStatus(t('settings.saved'), 1500);
            void refreshRuntimeStatus(nextMode === 'system');
          } catch {
            draftMode = prevMode;
            hasEditedMode = prevEditedMode;
            showHeaderStatus(t('settings.saveFailed'), 2500);
          } finally {
            isSaving = false;
            if (!destroyed) syncView();
          }
        }
      },
    });
    const modeRowEl = h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
      modeLabelEl,
      modeSwitch.el,
    ]);

    // --- Manual Server Grid ---
    const serverLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.proxyServerLabel'),
    });
    const serverPreviewEl = h('span', { className: 'text-muted proxy-url-preview' });
    const clearAuthBtnText = h('span', { text: t('settings.oth.proxyClearAuthBtn') });
    const clearAuthBtn = h(
      'button',
      {
        type: 'button',
        className: 'proxy-clear-auth-btn',
        hidden: true,
        onClick: () => {
          draftAuth = '';
          draftAuthHost = '';
          hasEditedManual = true;
          showHeaderStatus('');
          syncView();
        },
      },
      [clearAuthBtnText]
    );
    const protocolSelect = CustomSelect({
      ariaLabel: t('settings.oth.proxyProtocolAria'),
      className: 'proxy-protocol-select',
      modelValue: 'http:',
      options: [...PROXY_PROTOCOL_OPTIONS],
      onUpdateModelValue: (val) => {
        draftProtocol = val || 'http:';
        hasEditedManual = true;
        showHeaderStatus('');
        syncView();
      },
    });
    const hostInput = h('input', {
      type: 'text',
      className: 'settings-text-input proxy-host-input',
      maxLength: 200,
      placeholder: t('settings.oth.proxyHostPlaceholder'),
      'aria-label': t('settings.oth.proxyServerLabel'),
    });
    hostInput.addEventListener?.('paste', (e) => {
      const pasted = e?.clipboardData?.getData?.('text') || '';
      if (pasted && applySmartSplitIfComplete(pasted)) {
        e?.preventDefault?.();
        showHeaderStatus('');
        syncView();
      }
    });
    hostInput.addEventListener?.('input', () => {
      const raw = String(hostInput.value || '');
      const trimmed = raw.trim();
      hasEditedManual = true;
      showHeaderStatus('');
      if (draftAuth && trimmed !== draftAuthHost) {
        draftAuth = '';
        draftAuthHost = '';
      }
      draftHost = raw;
      syncView();
    });
    hostInput.addEventListener?.('blur', () => {
      const raw = String(hostInput.value || '').trim();
      if (raw && applySmartSplitIfComplete(raw)) {
        showHeaderStatus('');
        syncView();
      }
    });
    const portInput = h('input', {
      type: 'text',
      inputMode: 'numeric',
      className: 'settings-text-input proxy-port-input',
      maxLength: 5,
      placeholder: t('settings.oth.proxyPortPlaceholder'),
      'aria-label': t('settings.oth.proxyPortPlaceholder'),
    });
    portInput.addEventListener?.('input', () => {
      const cleaned = String(portInput.value || '').replace(/[^\d]/g, '').slice(0, 5);
      if (portInput.value !== cleaned) portInput.value = cleaned;
      draftPort = cleaned;
      hasEditedManual = true;
      showHeaderStatus('');
      syncView();
    });
    const manualGroupEl = h('div', { className: 'proxy-field-group', hidden: true }, [
      h('div', { className: 'proxy-field-head' }, [
        serverLabelEl,
        h('div', { className: 'proxy-preview-wrap' }, [serverPreviewEl, clearAuthBtn]),
      ]),
      h('div', { className: 'proxy-server-grid' }, [protocolSelect.el, hostInput, portInput]),
    ]);

    // --- Bypass List ---
    const bypassLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.proxyBypassLabel'),
    });
    const bypassInput = h('input', {
      type: 'text',
      className: 'settings-text-input proxy-bypass-input',
      maxLength: 512,
      placeholder: DEFAULT_NETWORK_PROXY_BYPASS,
      'aria-label': t('settings.oth.proxyBypassLabel'),
    });
    bypassInput.addEventListener?.('input', () => {
      draftBypass = String(bypassInput.value || '');
      hasEditedBypass = true;
      showHeaderStatus('');
      syncView();
    });
    const bypassHintEl = h('span', {
      className: 'settings-hint-text is-error',
      hidden: true,
      text: '',
    });
    const bypassGroupEl = h('div', { className: 'proxy-field-group', hidden: true }, [
      bypassLabelEl,
      bypassInput,
      bypassHintEl,
    ]);

    // --- Actions Row ---
    const testBtnText = h('span', { text: t('settings.oth.proxyTestBtn') });
    const testBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        hidden: true,
        onClick: () => {
          void handleTest();
        },
      },
      [createSvgIcon('pulse', { size: 12 }), testBtnText]
    );

    const saveBtnText = h('span', { text: t('settings.oth.proxySaveBtn') });
    const saveBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary',
        hidden: true,
        onClick: () => {
          void handleSaveDraft();
        },
      },
      [saveBtnText]
    );

    const actionsRowEl = h('div', { className: 'proxy-actions-row' }, [
      testBtn,
      saveBtn,
    ]);

    async function refreshRuntimeStatus(forceRefresh = false) {
      if (isRefreshingSys || destroyed) return;
      isRefreshingSys = true;
      isForceRefreshingSys = Boolean(forceRefresh);
      try {
        const res = await fetchNetworkProxyStatus({ refresh: forceRefresh });
        if (!destroyed && res && typeof res === 'object' && res.state) {
          latestStatus = res;
          lastExplicitStatusAtMs = Date.now();
          syncView();
        }
      } catch {
        // Ignore transient probe errors (e.g. unit-test DOM sandbox without fetch)
      } finally {
        isRefreshingSys = false;
        isForceRefreshingSys = false;
        if (!destroyed) {
          syncView();
        }
      }
    }

    async function handleSaveDraft() {
      if (isSaving || destroyed) return false;
      if (draftMode !== 'off' && !isValidNetworkProxyBypass(draftBypass)) {
        showHeaderStatus(t('settings.oth.proxyErrInvalidBypass'), 0, 'error');
        return false;
      }
      const patch = {
        networkProxyMode: draftMode,
        networkProxyBypass: normalizeNetworkProxyBypass(draftBypass),
      };
      if (draftMode === 'manual') {
        applySmartSplitIfComplete(hostInput.value);
        const built = composeManualUrl();
        if (built.errorKey || !built.url) {
          showHeaderStatus(t(built.errorKey || 'settings.oth.proxyErrInvalidHost'), 0, 'error');
          return false;
        }
        patch.networkProxyUrl = built.url;
      }
      isSaving = true;
      showHeaderStatus(t('settings.saving'), 0);
      syncView();
      try {
        const saved = await saveSettingsPatch(patch);
        if (saved && typeof saved === 'object') {
          latestSettings = { ...(latestSettings || {}), ...saved };
        }
        hasEditedMode = false;
        hasEditedManual = false;
        hasEditedBypass = false;
        showHeaderStatus(t('settings.saved'), 1800, 'ok');
        void refreshRuntimeStatus(draftMode === 'system');
        return true;
      } catch {
        showHeaderStatus(t('settings.saveFailed'), 2500, 'error');
        return false;
      } finally {
        isSaving = false;
        if (!destroyed) syncView();
      }
    }

    async function handleTest() {
      if (isTesting || destroyed) return;
      const reqPayload = { mode: draftMode };
      if (draftMode === 'manual') {
        applySmartSplitIfComplete(hostInput.value);
        const built = composeManualUrl();
        if (built.errorKey || !built.url) {
          showHeaderStatus(t(built.errorKey || 'settings.oth.proxyErrInvalidHost'), 0, 'error');
          return;
        }
        reqPayload.proxyUrl = built.url;
      }
      isTesting = true;
      showHeaderStatus('');
      syncView();
      try {
        const res = await testNetworkProxyConnectivity(reqPayload);
        if (destroyed) return;
        if (res?.ok) {
          showHeaderStatus(
            t('settings.oth.proxyTestOk', {
              tcpMs: Number(res.tcpLatencyMs ?? 0),
              tunnelMs: Number(res.tunnelLatencyMs ?? 0),
            }),
            0,
            'ok'
          );
        } else if (res?.errorCode === 'system_proxy_unavailable') {
          showHeaderStatus(t('settings.oth.proxySystemMissing'), 0, 'warn');
        } else if (res?.errorCode === 'auth_required_407') {
          showHeaderStatus(t('settings.oth.proxyTestAuth407'), 0, 'error');
        } else if (res?.tcpOk && !res?.tunnelOk) {
          showHeaderStatus(
            t('settings.oth.proxyTestTunnelFail', {
              tcpMs: Number(res.tcpLatencyMs ?? 0),
              detail: res.error || res.errorCode || 'tunnel failed',
            }),
            0,
            'error'
          );
        } else {
          showHeaderStatus(
            t('settings.oth.proxyTestPortFail', {
              detail: res?.error || res?.errorCode || 'unreachable',
            }),
            0,
            'error'
          );
        }
      } catch (err) {
        if (!destroyed) {
          showHeaderStatus(
            t('settings.oth.proxyTestPortFail', { detail: err?.message || 'error' }),
            0,
            'error'
          );
        }
      } finally {
        isTesting = false;
        if (!destroyed) syncView();
      }
    }

    function syncView() {
      const st = latestStatus || {};
      patchAttr(panelEl, 'hidden', false);

      const dirty = isDraftDirty();
      const built = composeManualUrl();
      const activeMode = draftMode;
      const bypassInvalid = activeMode !== 'off' && !isValidNetworkProxyBypass(draftBypass);

      const modeOpts = getProxyModeOptions();
      const modeLabelsKey = `${t('settings.oth.proxyModeLabel')}|${modeOpts.map((o) => o.label).join('|')}`;
      if (lastModeRenderedValue !== activeMode || lastModeRenderedLabelsKey !== modeLabelsKey) {
        lastModeRenderedValue = activeMode;
        lastModeRenderedLabelsKey = modeLabelsKey;
        modeSwitch.setProps({
          ariaLabel: t('settings.oth.proxyModeLabel'),
          modelValue: activeMode,
          options: modeOpts,
        });
      }
      const protoAria = t('settings.oth.proxyProtocolAria');
      if (lastProtoRenderedValue !== draftProtocol || lastProtoRenderedAria !== protoAria) {
        lastProtoRenderedValue = draftProtocol;
        lastProtoRenderedAria = protoAria;
        protocolSelect.setProps({
          ariaLabel: protoAria,
          modelValue: draftProtocol,
          options: [...PROXY_PROTOCOL_OPTIONS],
        });
      }
      if (hostInput.value !== draftHost) hostInput.value = draftHost;
      if (portInput.value !== draftPort) portInput.value = draftPort;
      if (bypassInput.value !== draftBypass) bypassInput.value = draftBypass;

      const previewUrl = built.url ? maskNetworkProxyUrl(built.url) : '';
      patchText(serverPreviewEl, previewUrl);
      patchAttr(clearAuthBtn, 'hidden', !draftAuth);
      patchAttr(bypassHintEl, 'hidden', !bypassInvalid);
      patchText(bypassHintEl, bypassInvalid ? t('settings.oth.proxyErrInvalidBypass') : '');

      // Manual / Bypass / Action button visibility
      const showManual = activeMode === 'manual';
      const showSharedConfig = activeMode !== 'off';
      patchAttr(manualGroupEl, 'hidden', !showManual);
      patchAttr(bypassGroupEl, 'hidden', !showSharedConfig);
      patchAttr(actionsRowEl, 'hidden', !showSharedConfig);
      patchAttr(testBtn, 'hidden', !showSharedConfig);
      patchAttr(saveBtn, 'hidden', !showSharedConfig || !dirty);

      if (showSharedConfig) {
        const canTest =
          !isTesting && (activeMode === 'system' || Boolean(built.url && !built.errorKey));
        patchAttr(testBtn, 'disabled', !canTest);
        patchText(
          testBtnText,
          isTesting ? t('settings.oth.proxyTestingBtn') : t('settings.oth.proxyTestBtn')
        );

        patchAttr(
          saveBtn,
          'disabled',
          isSaving ||
            bypassInvalid ||
            (activeMode === 'manual' && (!built.url || Boolean(built.errorKey)))
        );
      }

      const nextLayoutSig = `${activeMode}|${showManual ? 1 : 0}|${showSharedConfig ? 1 : 0}|${bypassInvalid ? 1 : 0}|${dirty ? 1 : 0}`;
      if (nextLayoutSig !== lastLayoutSig) {
        lastLayoutSig = nextLayoutSig;
        getProps().onLayoutChange?.();
      }
    }

    const panelEl = h('section', { className: 'panel settings-proxy-panel' }, [
      h('div', { className: 'panel-header settings-panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('globe', { size: 13 }),
          titleEl,
        ]),
        headerStatusEl,
      ]),
      modeRowEl,
      manualGroupEl,
      bypassGroupEl,
      actionsRowEl,
    ]);

    function update({ settings, networkProxy } = {}) {
      if (networkProxy !== undefined && networkProxy !== null) {
        const recentExplicit =
          lastExplicitStatusAtMs > 0 && Date.now() - lastExplicitStatusAtMs < 2500;
        const preserveFreshSys =
          (isForceRefreshingSys || recentExplicit) &&
          Boolean(String(latestStatus?.systemProxyDetected || latestStatus?.pluginUrl || '').trim()) &&
          !String(networkProxy?.systemProxyDetected || networkProxy?.pluginUrl || '').trim() &&
          (networkProxy?.state === 'system_unavailable' || networkProxy?.mode === 'system');
        if (!preserveFreshSys) {
          latestStatus = networkProxy;
        }
      }
      if (settings) {
        latestSettings = settings;
        if (!isSaving) {
          if (!hasEditedMode) {
            draftMode = normalizeNetworkProxyMode(settings.networkProxyMode);
          }
          if (!hasEditedManual) {
            const parts = parseProxyDraftParts(settings.networkProxyUrl);
            draftProtocol = parts.protocol;
            draftHost = parts.host;
            draftPort = parts.port;
            draftAuth = parts.auth;
            draftAuthHost = parts.auth ? parts.host : '';
          }
          if (!hasEditedBypass) {
            draftBypass = normalizeNetworkProxyBypass(settings.networkProxyBypass);
          }
        }
        if (!loadedInitialStatus) {
          loadedInitialStatus = true;
          void refreshRuntimeStatus(false);
        }
      }
      syncView();
    }

    function refreshLabels() {
      patchText(titleEl, t('settings.oth.proxyTitle'));
      patchText(modeLabelEl, t('settings.oth.proxyModeLabel'));
      patchText(serverLabelEl, t('settings.oth.proxyServerLabel'));
      patchText(clearAuthBtnText, t('settings.oth.proxyClearAuthBtn'));
      patchAttr(hostInput, 'placeholder', t('settings.oth.proxyHostPlaceholder'));
      patchAttr(hostInput, 'aria-label', t('settings.oth.proxyServerLabel'));
      patchAttr(portInput, 'placeholder', t('settings.oth.proxyPortPlaceholder'));
      patchAttr(portInput, 'aria-label', t('settings.oth.proxyPortPlaceholder'));
      patchText(bypassLabelEl, t('settings.oth.proxyBypassLabel'));
      patchAttr(bypassInput, 'aria-label', t('settings.oth.proxyBypassLabel'));
      patchText(saveBtnText, t('settings.oth.proxySaveBtn'));
      syncView();
    }

    onCleanup(() => {
      destroyed = true;
      clearHeaderStatusTimer();
      modeSwitch.destroy();
      protocolSelect.destroy();
    });

    return {
      el: panelEl,
      refs: {
        modeSwitch,
        protocolSelect,
        hostInput,
        portInput,
        bypassInput,
        clearAuthBtn,
        testBtn,
        saveBtn,
        headerStatusEl,
        actionsRowEl,
        update,
        refreshLabels,
      },
    };
  },
});
