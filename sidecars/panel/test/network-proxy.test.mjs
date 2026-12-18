import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';

import {
  DEFAULT_NETWORK_PROXY_BYPASS,
  DEFAULT_NETWORK_PROXY_MODE,
  formatNetworkProxyHost,
  isNetworkProxyFeatureActive,
  isNetworkProxyGateOpen,
  isValidNetworkProxyBypass,
  maskNetworkProxyUrl,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
} from '../shared/settings-normalization.mjs';

import { normalizeFullSettings } from '../backend/settings/schema.mjs';

import {
  clearOsSystemProxyCache,
  detectOsSystemProxySnapshot,
  detectSystemHttpsProxy,
  getCachedOsSystemProxyUrl,
  inspectNetworkProxyRuntime,
  normalizeSystemProxyCandidateUrl,
  parseDarwinScutilProxyOutput,
  parseLinuxGsettingsProxyOutput,
  parseWindowsProxyServerValue,
  resolveEffectivePluginProxyUrl,
  shouldNetworkProxyBypassHost,
} from '../backend/proxy/system-proxy.mjs';

import {
  checkNetworkProxyPortOpen,
  openNetworkProxyTunnelSocket,
  probeNetworkProxyDiagnostics,
} from '../backend/proxy/tunnel.mjs';

import { buildWindowsRelaunchInnerScript } from '../backend/launcher/windows.mjs';
import { triggerDesktopHostRelaunch } from '../backend/launcher/configure.mjs';
import { runPosixCredentialStore } from '../backend/accounts/vault-store.mjs';
import { createStandaloneWebServer } from '../backend/runtime/standalone-server.mjs';

import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

test('plugin proxy normalization, password-only auth, CIDR bypass, and settings backup exclusion', () => {
  assert.equal(DEFAULT_NETWORK_PROXY_MODE, 'system');
  assert.equal(normalizeNetworkProxyMode('system'), 'system');
  assert.equal(normalizeNetworkProxyMode('MANUAL'), 'manual');
  assert.equal(normalizeNetworkProxyMode('off'), 'off');
  assert.equal(normalizeNetworkProxyMode(undefined), 'system');
  assert.equal(normalizeNetworkProxyMode('invalid'), 'system');

  const defaults = normalizeFullSettings({});
  assert.equal(defaults.networkProxyMode, 'system');
  assert.equal(Object.hasOwn(defaults, 'networkProxyAutoRelaunch'), false);
  assert.equal(Object.hasOwn(defaults, 'networkProxyForceHttp1'), false);

  assert.equal(formatNetworkProxyHost('::1'), '[::1]');
  assert.equal(formatNetworkProxyHost('[::1]'), '[::1]');
  assert.equal(formatNetworkProxyHost('127.0.0.1'), '127.0.0.1');

  // Strict explicit-scheme URL normalization for user settings
  assert.equal(normalizeNetworkProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeNetworkProxyUrl('SOCKS5://127.0.0.1:7891/'), 'socks5://127.0.0.1:7891');
  assert.equal(normalizeNetworkProxyUrl('http://user:pass@127.0.0.1:8080'), 'http://user:pass@127.0.0.1:8080');
  // Password-only credentials preserved and masked properly
  assert.equal(normalizeNetworkProxyUrl('http://:onlypass@127.0.0.1:8080'), 'http://:onlypass@127.0.0.1:8080');
  assert.equal(maskNetworkProxyUrl('http://:onlypass@127.0.0.1:8080'), 'http://***@127.0.0.1:8080');
  assert.equal(normalizeNetworkProxyUrl('http://[::1]:7890'), 'http://[::1]:7890');
  assert.equal(normalizeNetworkProxyUrl('127.0.0.1:7890'), '');
  assert.equal(normalizeNetworkProxyUrl('ftp://127.0.0.1:21'), '');
  assert.equal(normalizeNetworkProxyUrl('http://127.0.0.1:7890;whoami'), '');
  assert.equal(normalizeNetworkProxyUrl('http://127.0.0.1:7890/path'), '');

  // OS candidate parser tolerates bare host:port & socks://
  assert.equal(normalizeSystemProxyCandidateUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeSystemProxyCandidateUrl('socks://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');

  assert.equal(maskNetworkProxyUrl('http://alice:secret@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');
  assert.equal(maskNetworkProxyUrl('socks5://127.0.0.1:7891'), 'socks5://127.0.0.1:7891');

  assert.equal(normalizeNetworkProxyBypass(''), DEFAULT_NETWORK_PROXY_BYPASS);
  assert.equal(
    normalizeNetworkProxyBypass('*.corp.local, 10.0.0.0/8, localhost'),
    'localhost,127.0.0.1,::1,*.corp.local,10.0.0.0/8'
  );
  assert.equal(isValidNetworkProxyBypass('localhost,*.corp.local'), true);
  assert.equal(isValidNetworkProxyBypass('localhost,"bad;entry"'), false);
  // Unsafe shell/quote characters fall back safely to loopback defaults
  assert.equal(normalizeNetworkProxyBypass('localhost,"bad;entry"'), DEFAULT_NETWORK_PROXY_BYPASS);

  const normalizedBypass = normalizeNetworkProxyBypass('*.corp.local, 10.0.0.0/8');
  assert.equal(shouldNetworkProxyBypassHost('localhost', normalizedBypass), true);
  assert.equal(shouldNetworkProxyBypassHost('127.0.0.1', normalizedBypass), true);
  assert.equal(shouldNetworkProxyBypassHost('::1', normalizedBypass), true);
  assert.equal(shouldNetworkProxyBypassHost('10.24.0.5', normalizedBypass), true);
  assert.equal(shouldNetworkProxyBypassHost('11.24.0.5', normalizedBypass), false);
  assert.equal(shouldNetworkProxyBypassHost('api.corp.local', 'localhost,.corp.local'), true);
  assert.equal(shouldNetworkProxyBypassHost('daily-cloudcode-pa.googleapis.com', 'localhost,.corp.local'), false);

  // Plugin Proxy is a regular setting (works regardless of developerModeEnabled)
  const regularEnabled = normalizeFullSettings({
    developerModeEnabled: false,
    networkProxyMode: 'manual',
    networkProxyUrl: 'http://127.0.0.1:7890',
    networkProxyBypass: 'localhost,*.internal',
  });
  assert.equal(isNetworkProxyGateOpen(regularEnabled), true);
  assert.equal(isNetworkProxyFeatureActive(regularEnabled), true);
  assert.equal(regularEnabled.networkProxyMode, 'manual');
  assert.equal(regularEnabled.networkProxyUrl, 'http://127.0.0.1:7890');

  const unlocked = normalizeFullSettings({
    developerModeEnabled: true,
    networkProxyMode: 'manual',
    networkProxyUrl: 'http://127.0.0.1:7890',
  });
  assert.equal(isNetworkProxyGateOpen(unlocked), true);
  assert.equal(isNetworkProxyFeatureActive(unlocked), true);
  assert.equal(unlocked.networkProxyMode, 'manual');

  // Portable settings backup intentionally excludes machine-local proxy fields
  const exportedJson = buildExportableSettingsJson(unlocked);
  assert.equal(exportedJson.includes('networkProxyMode'), false);
  assert.equal(exportedJson.includes('networkProxyUrl'), false);
  const imported = parseImportedSettingsJson(
    JSON.stringify({
      version: 1,
      settings: {
        language: 'zh-CN',
        networkProxyMode: 'manual',
        networkProxyUrl: 'http://127.0.0.1:7890',
      },
    })
  );
  assert.equal(imported.ok, true);
  assert.equal('networkProxyMode' in imported.patch, false);
  assert.equal('networkProxyUrl' in imported.patch, false);
});

test('OS system proxy parsers (Win/macOS/Linux @as []), plugin runtime state machine, and off=direct precedence', async () => {
  // Windows ProxyServer registry parser
  assert.equal(parseWindowsProxyServerValue('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(
    parseWindowsProxyServerValue('http=127.0.0.1:7890;https=127.0.0.1:7891'),
    'http://127.0.0.1:7891'
  );
  assert.equal(parseWindowsProxyServerValue('socks=127.0.0.1:10808'), 'socks5://127.0.0.1:10808');

  // macOS scutil --proxy parser returns { url, bypass }
  const macOut = [
    '<dictionary> {',
    '  HTTPEnable : 1',
    '  HTTPPort : 7890',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPSEnable : 1',
    '  HTTPSPort : 7891',
    '  HTTPSProxy : 127.0.0.1',
    '}',
  ].join('\n');
  assert.equal(parseDarwinScutilProxyOutput(macOut).url, 'http://127.0.0.1:7891');
  const macSocksOnly = [
    '<dictionary> {',
    '  HTTPEnable : 0',
    '  HTTPSEnable : 0',
    '  SOCKSEnable : 1',
    '  SOCKSPort : 1080',
    '  SOCKSProxy : 127.0.0.1',
    '}',
  ].join('\n');
  assert.equal(parseDarwinScutilProxyOutput(macSocksOnly).url, 'socks5://127.0.0.1:1080');

  // Linux gsettings list-recursively parser handles GVariant @as [] empty ignore-hosts cleanly
  const linuxGsettings = [
    "org.gnome.system.proxy mode 'manual'",
    'org.gnome.system.proxy ignore-hosts @as []',
    "org.gnome.system.proxy.https host '127.0.0.1'",
    'org.gnome.system.proxy.https port 7890',
  ].join('\n');
  assert.deepEqual(parseLinuxGsettingsProxyOutput(linuxGsettings), {
    url: 'http://127.0.0.1:7890',
    bypass: '',
  });

  // External env proxy fallback when OS query fails
  clearOsSystemProxyCache();
  const failExecFile = (_cmd, _args, _opts, cb) => cb(new Error('no gsettings'));
  const snapExternalEnv = await detectOsSystemProxySnapshot({
    forceRefresh: true,
    platform: 'linux',
    execFileFn: failExecFile,
    env: {
      HTTPS_PROXY: 'http://127.0.0.1:9090',
    },
  });
  assert.equal(snapExternalEnv.url, 'http://127.0.0.1:9090');
  assert.equal(snapExternalEnv.source, 'env');

  const sysHttpsEnv = await detectSystemHttpsProxy('daily-cloudcode-pa.googleapis.com', {
    platform: 'linux',
    execFileFn: failExecFile,
    env: { HTTPS_PROXY: 'http://127.0.0.1:9090' },
  });
  assert.equal(sysHttpsEnv, 'http://127.0.0.1:9090');

  // Plugin-only runtime state transitions (no Antigravity host fields)
  const settingsManual = {
    networkProxyMode: 'manual',
    networkProxyUrl: 'http://alice:supersecret@127.0.0.1:7890',
    networkProxyBypass: 'localhost,*.corp',
  };
  const stManual = inspectNetworkProxyRuntime(settingsManual, { systemProxyUrl: '' });
  assert.equal(stManual.state, 'active');
  assert.equal(stManual.pluginActive, true);
  assert.equal(stManual.pluginUrl, 'http://***@127.0.0.1:7890');
  assert.equal(stManual.pluginSource, 'manual');
  assert.equal(Object.hasOwn(stManual, 'hostState'), false);
  assert.equal(Object.hasOwn(stManual, 'hostActive'), false);
  assert.equal(Object.hasOwn(stManual, 'canRelaunch'), false);

  const stSystemOk = inspectNetworkProxyRuntime(
    { networkProxyMode: 'system' },
    { systemProxyUrl: 'http://127.0.0.1:10808' }
  );
  assert.equal(stSystemOk.state, 'active');
  assert.equal(stSystemOk.pluginActive, true);
  assert.equal(stSystemOk.pluginUrl, 'http://127.0.0.1:10808');
  assert.equal(stSystemOk.pluginSource, 'system');

  const stSystemMissing = inspectNetworkProxyRuntime(
    { networkProxyMode: 'system' },
    { systemProxyUrl: '' }
  );
  assert.equal(stSystemMissing.state, 'system_unavailable');
  assert.equal(stSystemMissing.pluginActive, false);
  assert.equal(stSystemMissing.pluginSource, 'direct');

  const stOff = inspectNetworkProxyRuntime(
    { networkProxyMode: 'off' },
    { systemProxyUrl: 'http://127.0.0.1:10808' }
  );
  assert.equal(stOff.state, 'direct');
  assert.equal(stOff.pluginActive, false);
  assert.equal(stOff.pluginUrl, '');
  assert.equal(stOff.pluginSource, 'direct');

  // Plugin effective proxy precedence: manual overrides OS; loopback bypassed; off forces direct even if env has proxy
  assert.equal(
    await resolveEffectivePluginProxyUrl('daily-cloudcode-pa.googleapis.com', {
      settings: settingsManual,
      platform: 'linux',
      execFileFn: failExecFile,
      env: { HTTPS_PROXY: 'http://127.0.0.1:1080' },
    }),
    'http://alice:supersecret@127.0.0.1:7890'
  );
  assert.equal(
    await resolveEffectivePluginProxyUrl('127.0.0.1', {
      settings: settingsManual,
      platform: 'linux',
      execFileFn: failExecFile,
      env: { HTTPS_PROXY: 'http://127.0.0.1:1080' },
    }),
    ''
  );
  assert.equal(
    await resolveEffectivePluginProxyUrl('daily-cloudcode-pa.googleapis.com', {
      settings: { networkProxyMode: 'system' },
      platform: 'linux',
      execFileFn: failExecFile,
      env: { HTTPS_PROXY: 'http://127.0.0.1:1080' },
    }),
    'http://127.0.0.1:1080'
  );
  assert.equal(
    await resolveEffectivePluginProxyUrl('daily-cloudcode-pa.googleapis.com', {
      settings: { networkProxyMode: 'off' },
      platform: 'linux',
      execFileFn: failExecFile,
      env: { HTTPS_PROXY: 'http://127.0.0.1:1080' },
    }),
    ''
  );
});

test('getCachedOsSystemProxyUrl preserves last-known OS proxy across 15s TTL via SWR, ignores transient reg errors, and clears on real ProxyEnable=0', async () => {
  clearOsSystemProxyCache();
  const realDateNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  let queryCount = 0;
  let nextRegResponse = {
    err: null,
    stdout: '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:10808\r\n',
  };
  const mockRegExec = (_cmd, _args, _opts, cb) => {
    queryCount += 1;
    const snap = nextRegResponse;
    queueMicrotask(() => cb(snap.err, snap.stdout));
  };

  try {
    // 1. Initial OS probe populates cache
    const initial = await detectOsSystemProxySnapshot({
      platform: 'win32',
      env: {},
      execFileFn: mockRegExec,
      forceRefresh: true,
      writeSharedCache: true,
    });
    assert.equal(initial.url, 'http://127.0.0.1:10808');
    assert.equal(queryCount, 1);

    // 2. Advance clock past 15s TTL -> SWR returns stale URL immediately (NO flicker to '') & refreshes in background
    fakeNow += 20_000;
    const staleHit = getCachedOsSystemProxyUrl('win32', {
      env: {},
      triggerRefresh: true,
      execFileFn: mockRegExec,
      writeSharedCache: true,
    });
    assert.equal(staleHit, 'http://127.0.0.1:10808');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(queryCount, 2);
    assert.equal(getCachedOsSystemProxyUrl('win32', { env: {} }), 'http://127.0.0.1:10808');

    // 3. Transient OS subprocess error on background refresh does NOT wipe last-known proxy
    fakeNow += 20_000;
    nextRegResponse = { err: new Error('ETIMEDOUT'), stdout: '' };
    assert.equal(
      getCachedOsSystemProxyUrl('win32', {
        env: {},
        triggerRefresh: true,
        execFileFn: mockRegExec,
        writeSharedCache: true,
      }),
      'http://127.0.0.1:10808'
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(queryCount, 3);
    assert.equal(getCachedOsSystemProxyUrl('win32', { env: {} }), 'http://127.0.0.1:10808');

    // 4. Authoritative ProxyEnable=0x0 clears cached URL on next poll
    fakeNow += 20_000;
    nextRegResponse = {
      err: null,
      stdout: '    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:10808\r\n',
    };
    getCachedOsSystemProxyUrl('win32', {
      env: {},
      triggerRefresh: true,
      execFileFn: mockRegExec,
      writeSharedCache: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(queryCount, 4);
    assert.equal(getCachedOsSystemProxyUrl('win32', { env: {} }), '');

    // 5. External env fallback works when OS system proxy is disabled
    assert.equal(
      getCachedOsSystemProxyUrl('win32', { env: { HTTPS_PROXY: 'http://127.0.0.1:9090' } }),
      'http://127.0.0.1:9090'
    );
    assert.equal(
      getCachedOsSystemProxyUrl('win32', {
        env: { HTTPS_PROXY: 'http://127.0.0.1:9090' },
        fallbackExternalEnv: false,
      }),
      ''
    );
  } finally {
    Date.now = realDateNow;
    clearOsSystemProxyCache();
  }
});

test('live loopback TCP, HTTP CONNECT (200 & 407), SOCKS5 auth, and clean SOCKS5 timeout without unhandled rejection', async () => {
  // 1. Local echo target server
  const echoServer = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.on('data', (chunk) => sock.write(chunk));
  });
  const echoPort = await listenEphemeral(echoServer);

  // 2. Local HTTP CONNECT proxy
  const seenAuthHeaders = [];
  const httpProxy = net.createServer((client) => {
    client.on('error', () => {});
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      client.removeListener('data', onData);
      const headerText = buf.slice(0, idx);
      const firstLine = headerText.split('\r\n')[0] || '';
      const authLine = headerText
        .split('\r\n')
        .find((l) => l.toLowerCase().startsWith('proxy-authorization:'));
      if (authLine) seenAuthHeaders.push(authLine.trim());
      if (firstLine.includes('require-auth.test')) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const match = /^CONNECT\s+([^:\s]+):(\d+)/i.exec(firstLine);
      if (!match) {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const targetPort = Number(match[2]);
      const upstream = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(upstream);
        upstream.pipe(client);
      });
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    };
    client.on('data', onData);
  });
  const httpProxyPort = await listenEphemeral(httpProxy);

  // 3. Local SOCKS5 proxy supporting Username/Password auth (method 0x02)
  const socksAuthSeen = [];
  const socksProxy = net.createServer((client) => {
    client.on('error', () => {});
    let stage = 0;
    let acc = Buffer.alloc(0);
    const onData = (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      if (stage === 0) {
        if (acc.length < 2) return;
        const nMethods = acc[1];
        if (acc.length < 2 + nMethods) return;
        const methods = acc.subarray(2, 2 + nMethods);
        acc = acc.subarray(2 + nMethods);
        if (methods.includes(0x02)) {
          stage = 1;
          client.write(Buffer.from([0x05, 0x02]));
        } else {
          stage = 2;
          client.write(Buffer.from([0x05, 0x00]));
        }
      }
      if (stage === 1) {
        if (acc.length < 2) return;
        const uLen = acc[1];
        if (acc.length < 2 + uLen + 1) return;
        const user = acc.subarray(2, 2 + uLen).toString('utf8');
        const pLen = acc[2 + uLen];
        if (acc.length < 2 + uLen + 1 + pLen) return;
        const pass = acc.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        acc = acc.subarray(3 + uLen + pLen);
        socksAuthSeen.push(`${user}:${pass}`);
        stage = 2;
        client.write(Buffer.from([0x01, 0x00]));
      }
      if (stage === 2) {
        if (acc.length < 4) return;
        const atyp = acc[3];
        let hostLen = 0;
        if (atyp === 0x01) hostLen = 4;
        else if (atyp === 0x03) {
          if (acc.length < 5) return;
          hostLen = 1 + acc[4];
        } else if (atyp === 0x04) hostLen = 16;
        if (acc.length < 4 + hostLen + 2) return;
        const port = acc.readUInt16BE(4 + hostLen);
        client.removeListener('data', onData);
        const upstream = net.connect({ host: '127.0.0.1', port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
        client.on('close', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
        upstream.on('error', () => client.destroy());
      }
    };
    client.on('data', onData);
  });
  const socksProxyPort = await listenEphemeral(socksProxy);

  // 4. Hanging TCP server to verify SOCKS5 timeout destroys socket with zero unhandled rejections
  let hangClosedCount = 0;
  const hangServer = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.resume();
    sock.once('close', () => {
      hangClosedCount += 1;
    });
  });
  const hangPort = await listenEphemeral(hangServer);

  const closedDummy = net.createServer();
  const closedPort = await listenEphemeral(closedDummy);
  await closeServer(closedDummy);

  const passthroughTls = {
    connect({ socket }) {
      const wrap = new EventEmitter();
      wrap.rawSocket = socket;
      wrap.write = (...args) => socket.write(...args);
      wrap.destroy = () => socket.destroy();
      socket.on('data', (d) => wrap.emit('data', d));
      socket.on('error', (e) => wrap.emit('error', e));
      socket.resume();
      queueMicrotask(() => wrap.emit('secureConnect'));
      return wrap;
    },
  };

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  try {
    const openRes = await checkNetworkProxyPortOpen(`http://127.0.0.1:${httpProxyPort}`, 1500);
    assert.equal(openRes.ok, true);
    assert.equal(openRes.port, httpProxyPort);

    const closedRes = await checkNetworkProxyPortOpen(`http://127.0.0.1:${closedPort}`, 800);
    assert.equal(closedRes.ok, false);

    // HTTP CONNECT with Basic auth
    const httpSock = await openNetworkProxyTunnelSocket(
      { http, https, net, tls: passthroughTls },
      '127.0.0.1',
      echoPort,
      `http://bob:hunter2@127.0.0.1:${httpProxyPort}`,
      { timeoutMs: 2000 }
    );
    const httpEchoed = await new Promise((resolve, reject) => {
      httpSock.once('error', reject);
      httpSock.once('data', (d) => resolve(d.toString('utf8')));
      httpSock.write('ping-http');
    });
    httpSock.destroy();
    assert.equal(httpEchoed, 'ping-http');
    assert.ok(seenAuthHeaders.some((h) => h.includes(Buffer.from('bob:hunter2').toString('base64'))));

    // SOCKS5 with RFC 1929 auth
    const socksSock = await openNetworkProxyTunnelSocket(
      { http, https, net, tls: passthroughTls },
      'echo.local',
      echoPort,
      `socks5://carol:pw99@127.0.0.1:${socksProxyPort}`,
      { timeoutMs: 2000 }
    );
    const socksEchoed = await new Promise((resolve, reject) => {
      socksSock.once('error', reject);
      socksSock.once('data', (d) => resolve(d.toString('utf8')));
      socksSock.write('ping-socks5');
    });
    socksSock.destroy();
    assert.equal(socksEchoed, 'ping-socks5');
    assert.deepEqual(socksAuthSeen, ['carol:pw99']);

    // Two-stage diagnostic probe: HTTP CONNECT 200 OK
    const diagHttpOk = await probeNetworkProxyDiagnostics(`http://127.0.0.1:${httpProxyPort}`, {
      targetHost: '127.0.0.1',
      targetPort: echoPort,
      timeoutMs: 1500,
    });
    assert.equal(diagHttpOk.ok, true);
    assert.equal(diagHttpOk.stage, 'ok');
    assert.equal(diagHttpOk.statusCode, 200);

    // Two-stage diagnostic probe: SOCKS5 OK
    const diagSocksOk = await probeNetworkProxyDiagnostics(
      `socks5://carol:pw99@127.0.0.1:${socksProxyPort}`,
      { targetHost: 'echo.local', targetPort: echoPort, timeoutMs: 1500 }
    );
    assert.equal(diagSocksOk.ok, true);

    // Two-stage diagnostic probe: SOCKS5 timeout cleanly closes socket with zero unhandledRejection
    const diagSocksTimeout = await probeNetworkProxyDiagnostics(`socks5://127.0.0.1:${hangPort}`, {
      targetHost: 'echo.local',
      targetPort: echoPort,
      timeoutMs: 120,
    });
    assert.equal(diagSocksTimeout.ok, false);
    assert.equal(diagSocksTimeout.tcpOk, true);
    assert.equal(diagSocksTimeout.tunnelOk, false);
    assert.equal(diagSocksTimeout.errorCode, 'tunnel_timeout');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandled.length, 0, 'SOCKS5 timeout must never produce unhandledRejection');
    assert.ok(hangClosedCount >= 2, 'Both TCP probe and SOCKS5 timed-out sockets closed cleanly');

    // Two-stage diagnostic probe: HTTP 407
    const diag407 = await probeNetworkProxyDiagnostics(`http://127.0.0.1:${httpProxyPort}`, {
      targetHost: 'require-auth.test',
      targetPort: 443,
      timeoutMs: 1500,
    });
    assert.equal(diag407.ok, false);
    assert.equal(diag407.stage, 'tunnel');
    assert.equal(diag407.tcpOk, true);
    assert.equal(diag407.errorCode, 'auth_required_407');

    // Two-stage diagnostic probe: closed port
    const diagClosed = await probeNetworkProxyDiagnostics(`http://127.0.0.1:${closedPort}`, {
      timeoutMs: 800,
    });
    assert.equal(diagClosed.ok, false);
    assert.equal(diagClosed.stage, 'tcp');
    assert.equal(diagClosed.tcpOk, false);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await Promise.all([
      closeServer(echoServer),
      closeServer(httpProxy),
      closeServer(socksProxy),
      closeServer(hangServer),
    ]);
  }
});

test('desktop relaunch & POSIX account switch never inject Antigravity host proxy flags or env vars', async () => {
  // 0. POSIX credential store does not forward host proxyProfile into workerJob
  let capturedWorkerJob = null;
  const tempPosixHome = fs.mkdtempSync(join(tmpdir(), 'ag-proxy-posix-'));
  try {
    const posixVault = join(tempPosixHome, 'vault.json');
    const posixStatus = join(tempPosixHome, 'status.json');
    const fakeKeychain = new Map();
    const fakeMacSpawn = (_cmd, args, opts = {}) => {
      if (args[0] === 'find-generic-password') {
        const sIdx = args.indexOf('-s');
        const aIdx = args.indexOf('-a');
        const key = `${args[sIdx + 1]}::${args[aIdx + 1]}`;
        if (!fakeKeychain.has(key)) return { status: 44, stdout: '', stderr: '' };
        return { status: 0, stdout: fakeKeychain.get(key), stderr: '' };
      }
      if (args[0] === '-i') {
        const line = String(opts.input || '');
        const sm = /-s\s+"([^"]+)"/.exec(line);
        const am = /-a\s+"([^"]+)"/.exec(line);
        const wm = /-w\s+"([^"]+)"/.exec(line);
        if (sm && am && wm) fakeKeychain.set(`${sm[1]}::${am[1]}`, wm[1]);
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const posixOpts = {
      platform: 'darwin',
      homeDir: tempPosixHome,
      env: {},
      runSpawn: fakeMacSpawn,
      spawnBackgroundWorker: async (job) => {
        capturedWorkerJob = job;
      },
    };
    await runPosixCredentialStore(
      {
        action: 'save',
        email: 'alice@example.com',
        credential: '{"access_token":"tok"}',
        vault: posixVault,
        statusFile: posixStatus,
        fallbacks: [],
      },
      posixOpts
    );
    const switchRes = await runPosixCredentialStore(
      {
        action: 'scheduleSwitch',
        email: 'alice@example.com',
        credential: '{"access_token":"tok"}',
        vaultCredential: '{"access_token":"tok"}',
        expectedCredential: '{"access_token":"tok"}',
        vault: posixVault,
        statusFile: posixStatus,
        fallbacks: [],
      },
      posixOpts
    );
    assert.equal(switchRes.scheduled, true);
    assert.equal(Object.hasOwn(capturedWorkerJob || {}, 'proxyProfile'), false);
  } finally {
    fs.rmSync(tempPosixHome, { recursive: true, force: true });
  }

  // 1. Windows PowerShell relaunch script emits clean debug-port launch without proxy injection
  const winScript = buildWindowsRelaunchInnerScript(
    'C:\\Program Files\\Antigravity\\Antigravity.exe',
    [],
    'desktop',
    { includeDebugPort: true }
  );
  assert.doesNotMatch(winScript, /--proxy-server=|USAGE_MONITOR_PROXY_SPEC|http2client=0|\$env:HTTPS_PROXY/);

  if (process.platform === 'win32') {
    const ps1Path = fileURLToPath(new URL('../backend/accounts/account-credentials.ps1', import.meta.url));
    const ps1Source = fs.readFileSync(ps1Path, 'utf8');
    for (const [label, code] of [
      ['winScript', winScript],
      ['account-credentials.ps1', ps1Source],
    ]) {
      const check = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$err=$null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$err); if ($err.Count -gt 0) { $err | ForEach-Object { Write-Error $_.Message }; exit 1 }',
        ],
        { input: code, encoding: 'utf8', timeout: 8000 }
      );
      assert.equal(check.status, 0, `${label} failed PowerShell AST parse: ${check.stderr}`);
    }
  }

  // 2. macOS and Linux relaunches never inject proxy env or Chromium proxy flags
  const macSpawns = [];
  const macRes = await triggerDesktopHostRelaunch({
    platform: 'darwin',
    preferredProduct: 'desktop',
    allowInTest: true,
    env: {},
    existsFn: (p) => String(p).includes('Antigravity.app'),
    spawnFn: (cmd, args, opts) => {
      macSpawns.push({ cmd, args, opts });
      return { unref() {} };
    },
  });
  assert.equal(macRes.ok, true);
  assert.equal(macSpawns.length, 1);
  assert.doesNotMatch(macSpawns[0].args[1], /--proxy-server=|AGY_PROXY_|USAGE_MONITOR_PROXY_SPEC/);

  const linuxSpawns = [];
  const linuxRes = await triggerDesktopHostRelaunch({
    platform: 'linux',
    preferredProduct: 'desktop',
    allowInTest: true,
    env: {},
    existsFn: (p) => p === '/usr/bin/antigravity',
    spawnFn: (cmd, args, opts) => {
      linuxSpawns.push({ cmd, args, opts });
      return { unref() {} };
    },
  });
  assert.equal(linuxRes.ok, true);
  assert.equal(linuxSpawns.length, 1);
  assert.doesNotMatch(linuxSpawns[0].args[1], /--proxy-server=|AGY_PROXY_|USAGE_MONITOR_PROXY_SPEC/);
});

test('backend /api/network-proxy exposes plugin-only status & test, blocks SSRF & removed relaunch actions, and enforces loopback isolation', async () => {
  const h = backendHarness();

  // Regular feature: GET /api/network-proxy defaults to system mode even when developerModeEnabled is false
  const initialGet = await h.executeNetworkProxyGetAction({});
  assert.equal(initialGet.status, 200);
  const initialBody = JSON.parse(initialGet.body);
  assert.equal(initialBody.ok, true);
  assert.equal(initialBody.mode, 'system');
  assert.equal(initialBody.state, 'system_unavailable');
  assert.equal(Object.hasOwn(initialBody, 'hostState'), false);
  assert.equal(Object.hasOwn(initialBody, 'canRelaunch'), false);

  const saveRes = h.executeSettingsAction({
    developerModeEnabled: false,
    windowMountMode: 'sidebar',
    networkProxyMode: 'manual',
    networkProxyUrl: 'http://127.0.0.1:7890',
    networkProxyBypass: 'localhost,*.corp',
  });
  assert.equal(saveRes.updated.developerModeEnabled, false);
  assert.equal(saveRes.updated.networkProxyMode, 'manual');

  // Query param refresh='0' vs refresh='1' parsed accurately (P1 regression)
  const seenRefreshFlags = [];
  await h.executeNetworkProxyGetAction(
    { refresh: '0' },
    {
      detectSystemProxyFn: async ({ forceRefresh }) => {
        seenRefreshFlags.push(forceRefresh);
        return '';
      },
    }
  );
  await h.executeNetworkProxyGetAction(
    { refresh: '1' },
    {
      detectSystemProxyFn: async ({ forceRefresh }) => {
        seenRefreshFlags.push(forceRefresh);
        return '';
      },
    }
  );
  assert.deepEqual(seenRefreshFlags, [false, true]);

  // action: 'test' ignores untrusted HTTP body targetHost/targetPort (P0 SSRF regression)
  let capturedProbeOpts = null;
  const testRes = await h.executeNetworkProxyPostAction(
    {
      action: 'test',
      mode: 'manual',
      proxyUrl: 'http://127.0.0.1:7890',
      targetHost: '169.254.169.254',
      targetPort: 80,
    },
    {
      probeProxyFn: async (_url, opts) => {
        capturedProbeOpts = opts;
        return { ok: true, tcpOk: true, tunnelOk: true };
      },
    }
  );
  assert.equal(testRes.status, 200);
  assert.equal(capturedProbeOpts?.targetHost, undefined);
  assert.equal(capturedProbeOpts?.targetPort, undefined);

  // Removed host-proxy actions return HTTP 400 unsupported_action
  for (const removedAction of ['relaunch', 'restore_direct']) {
    const removedRes = await h.executeNetworkProxyPostAction({ action: removedAction });
    assert.equal(removedRes.status, 400);
    assert.equal(JSON.parse(removedRes.body).error, 'unsupported_action');
  }

  // Standalone server enforces loopback-only access for /api/network-proxy & /api/bridge/relaunch
  const srv = createStandaloneWebServer({
    port: 0,
    host: '127.0.0.1',
    token: 'test-token',
    skipStartupDiscovery: true,
    handleApiRequest: async () => ({ status: 200, body: '{"ok":true}' }),
    readAssetFn: async () => 'ok',
  });
  const srvStatus = await srv.start();
  try {
    const loopbackRes = await fetch(`${srvStatus.url}/api/network-proxy`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(loopbackRes.status, 200);
    const standaloneSrc = fs.readFileSync(
      fileURLToPath(new URL('../backend/runtime/standalone-server.mjs', import.meta.url)),
      'utf8'
    );
    assert.ok(standaloneSrc.includes("pathname === '/api/network-proxy'"));
    assert.ok(standaloneSrc.includes("pathname === '/api/bridge/relaunch'"));
    assert.ok(standaloneSrc.includes("typeof data.__networkProxyAction === 'string'"));
    assert.ok(standaloneSrc.includes("typeof data.__bridgeAction === 'string'"));
  } finally {
    await srv.stop();
  }

  // Turning off developerModeEnabled does NOT reset user's regular networkProxyMode setting
  const keepProxy = h.executeSettingsAction({ developerModeEnabled: false });
  assert.equal(keepProxy.updated.networkProxyMode, 'manual');
  const afterDevOffGet = await h.executeNetworkProxyGetAction({});
  assert.equal(afterDevOffGet.status, 200);
});

test('SettingsOtherTab & NetworkProxyCard expose Plugin Proxy only (single plugin pill, immediate save, connectivity test)', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const savedPatches = [];
  const fetchHits = [];

  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    fetchHits.push(`${method} ${u.replace(/^https?:\/\/[^/]+/, '')}`);
    if (u.includes('/api/settings') && method === 'POST') {
      const patch = JSON.parse(init.body || '{}');
      savedPatches.push(patch);
      return { ok: true, status: 200, json: async () => ({ ...patch }) };
    }
    if (u.includes('/api/network-proxy') && method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          tcpOk: true,
          tunnelOk: true,
          tcpLatencyMs: 8,
          tunnelLatencyMs: 145,
        }),
      };
    }
    if (u.includes('/api/network-proxy') && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          mode: 'off',
          state: 'direct',
          configuredUrl: '',
          systemProxyDetected: '',
          pluginActive: false,
          pluginUrl: '',
          pluginSource: 'direct',
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const [{ setI18nLanguage }, { SettingsOtherTab }] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/views/settings/SettingsOtherTab.js'),
    ]);
    setI18nLanguage('zh-CN');
    const tab = SettingsOtherTab({ onLayoutChange: () => {} });
    const proxyCard = tab.refs.networkProxyCard;
    assert.ok(proxyCard);

    // Mounted directly above Runtime Settings (index 1, right after Model Display)
    const children = tab.el.children;
    const proxyIdx = children.indexOf(proxyCard.el);
    assert.equal(proxyIdx, 1);
    assert.ok(children[proxyIdx + 1].textContent.includes('运行设置'));
    assert.equal(proxyCard.el.querySelector('.panel-title').textContent.trim(), '插件代理');
    // Zero Antigravity host proxy controls remain
    assert.equal(proxyCard.refs.hostPillEl, undefined);
    assert.equal(proxyCard.refs.applyBtn, undefined);
    assert.equal(proxyCard.refs.restoreDirectBtn, undefined);
    assert.equal(proxyCard.refs.autoRelaunchToggle, undefined);
    assert.equal(proxyCard.refs.forceHttp1Toggle, undefined);

    // Direct status in off mode
    tab.refs.renderSettings(
      { developerModeEnabled: false, riskyFeaturesEnabled: false, networkProxyMode: 'off' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        mode: 'off',
        state: 'direct',
        pluginActive: false,
        pluginUrl: '',
        pluginSource: 'direct',
      }
    );
    assert.equal(proxyCard.el.hasAttribute('hidden'), false);
    assert.equal(tab.refs.baselinePanel.hasAttribute('hidden'), true);
    assert.equal(proxyCard.refs.actionsRowEl.children[0], proxyCard.refs.testBtn);
    assert.equal(proxyCard.refs.actionsRowEl.children[1], proxyCard.refs.saveBtn);
    assert.equal(proxyCard.refs.actionsRowEl.children.length, 2);
    assert.equal(proxyCard.refs.actionsRowEl.hasAttribute('hidden'), true);
    assert.equal(proxyCard.refs.testBtn.hasAttribute('hidden'), true);
    assert.equal(proxyCard.refs.saveBtn.hasAttribute('hidden'), true);

    // System proxy detected vs missing
    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'system' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        mode: 'system',
        state: 'active',
        configuredUrl: 'http://127.0.0.1:10808',
        pluginActive: true,
        pluginUrl: 'http://127.0.0.1:10808',
        pluginSource: 'system',
      }
    );
    assert.equal(proxyCard.refs.actionsRowEl.hasAttribute('hidden'), false);
    assert.equal(proxyCard.refs.testBtn.hasAttribute('hidden'), false);
    assert.equal(proxyCard.refs.saveBtn.hasAttribute('hidden'), true);

    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'system' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        mode: 'system',
        state: 'system_unavailable',
        pluginActive: false,
        pluginUrl: '',
        pluginSource: 'direct',
      }
    );
    assert.equal(proxyCard.refs.actionsRowEl.hasAttribute('hidden'), false);

    // Reset back to off before testing manual draft preservation across polls
    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'off' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      { mode: 'off', state: 'direct', pluginActive: false, pluginUrl: '', pluginSource: 'direct' }
    );

    // P0 #2 regression: switching to Manual survives subsequent 2s telemetry poll reporting networkProxyMode='off'
    const manualSegBtn = proxyCard.refs.modeSwitch.el.querySelectorAll('button')[2];
    manualSegBtn.dispatchEvent({ type: 'click', target: manualSegBtn, stopPropagation() {} });
    tab.refs.renderSettings({ developerModeEnabled: false, networkProxyMode: 'off' });
    assert.equal(
      proxyCard.refs.hostInput.parentNode.parentNode.hasAttribute('hidden'),
      false,
      'Manual inputs stay open across telemetry polls before saving'
    );

    // P1 #9 regression: mid-keystroke input '127.0.0.1:7' is NOT hijacked
    proxyCard.refs.hostInput.value = '127.0.0.1:7';
    proxyCard.refs.hostInput.dispatchEvent({ type: 'input' });
    assert.equal(proxyCard.refs.hostInput.value, '127.0.0.1:7');
    assert.equal(proxyCard.refs.portInput.value, '');

    // P0 #5 + P1 #9: paste splits credentials/host/port, masks preview, and editing host clears stale draftAuth
    let prevented = false;
    proxyCard.refs.hostInput.dispatchEvent({
      type: 'paste',
      clipboardData: { getData: () => 'socks5://alice:topsecret@127.0.0.1:7891' },
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(proxyCard.refs.hostInput.value, '127.0.0.1');
    assert.equal(proxyCard.refs.portInput.value, '7891');
    const previewEl = proxyCard.el.querySelector('.proxy-url-preview');
    assert.equal(previewEl.textContent, 'socks5://***@127.0.0.1:7891');
    assert.equal(proxyCard.refs.clearAuthBtn.hasAttribute('hidden'), false);

    // Editing host to proxyB.local MUST wipe stale draftAuth so proxyA's secret never leaks!
    proxyCard.refs.hostInput.value = 'proxyB.local';
    proxyCard.refs.hostInput.dispatchEvent({ type: 'input' });
    assert.equal(proxyCard.refs.clearAuthBtn.hasAttribute('hidden'), true);
    assert.equal(previewEl.textContent, 'socks5://proxyB.local:7891');

    // Paste IPv6 [::1]:7890 keeps current SOCKS5 protocol, and :443 default port populates cleanly
    proxyCard.refs.hostInput.dispatchEvent({
      type: 'paste',
      clipboardData: { getData: () => '[::1]:7890' },
      preventDefault() {},
    });
    assert.equal(proxyCard.refs.hostInput.value, '::1');
    assert.equal(proxyCard.refs.portInput.value, '7890');
    assert.equal(previewEl.textContent, 'socks5://[::1]:7890');

    proxyCard.refs.hostInput.dispatchEvent({
      type: 'paste',
      clipboardData: { getData: () => 'https://proxy.corp:443' },
      preventDefault() {},
    });
    assert.equal(proxyCard.refs.hostInput.value, 'proxy.corp');
    assert.equal(proxyCard.refs.portInput.value, '443');

    // P2 #22: invalid bypass disables Save and shows error hint only while invalid
    const bypassHintEl = proxyCard.refs.bypassInput.parentNode.querySelector('.settings-hint-text');
    assert.equal(bypassHintEl.hasAttribute('hidden'), true, 'Bypass hint stays hidden when valid');
    proxyCard.refs.bypassInput.value = 'localhost,"bad"';
    proxyCard.refs.bypassInput.dispatchEvent({ type: 'input' });
    assert.equal(proxyCard.refs.saveBtn.hasAttribute('disabled'), true);
    assert.equal(bypassHintEl.hasAttribute('hidden'), false, 'Invalid bypass reveals error hint');
    proxyCard.refs.bypassInput.value = 'localhost,127.0.0.1,::1';
    proxyCard.refs.bypassInput.dispatchEvent({ type: 'input' });
    assert.equal(proxyCard.refs.saveBtn.hasAttribute('disabled'), false);
    assert.equal(bypassHintEl.hasAttribute('hidden'), true, 'Valid bypass hides hint again');

    // Clicking Test posts action='test' to /api/network-proxy and reports latency inline in header
    fetchHits.length = 0;
    proxyCard.refs.testBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchHits.filter((h) => h === 'POST /api/network-proxy').length, 1);
    assert.equal(proxyCard.refs.headerStatusEl.classList.contains('is-ok'), true);
    assert.ok(proxyCard.refs.headerStatusEl.textContent.includes('8ms'));
    assert.ok(proxyCard.refs.headerStatusEl.textContent.includes('145ms'));

    // Clicking Save persists only plugin proxy fields via /api/settings (zero host-proxy keys)
    savedPatches.length = 0;
    proxyCard.refs.saveBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(savedPatches, [
      {
        networkProxyMode: 'manual',
        networkProxyUrl: 'https://proxy.corp',
        networkProxyBypass: 'localhost,127.0.0.1,::1',
      },
    ]);

    tab.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});
