import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createContextWindowSyncExpression } from '../backend/settings/schema.mjs';
import { clearRemoteEndpointRegistry, getRegisteredRemoteEndpoint, registerRemoteEndpoint } from '../backend/upstream/endpoints.mjs';
import {
  buildWindowRemoteRpcExpression,
  registerClassifiedEndpoints,
} from '../backend/bridge/window-rpc.mjs';
import {
  classifyWindowTargetEndpoint,
  extractRemoteHostMetadata,
  readDesktopSshWindowsMetadata,
  resolveDesktopSshHostFromWindows,
} from '../backend/bridge/targets.mjs';
import {
  createWindowBridgeController,
} from '../backend/bridge/controller.mjs';
import {
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  WINDOW_BRIDGE_KEY,
  WINDOW_OVERLAY_KEY,
} from '../shared/window-bridge-protocol.mjs';
import { extractModelSteps } from '../backend/metrics/model-steps.mjs';
import { backendHarness } from './backend-harness.mjs';

test('Desktop SSH rejects ambiguous bounds and isolates concurrent origins before registration', t => {
  clearRemoteEndpointRegistry();
  t.after(() => clearRemoteEndpointRegistry());
  const bounds = { x: 0, y: 0, width: 1400, height: 900 };
  const windows = [{ host: 'a', bounds }, { host: 'b', bounds: { ...bounds, x: 105 } }];
  assert.equal(resolveDesktopSshHostFromWindows(windows, bounds), '');
  windows[1].bounds.x = 1500;
  windows[1].isMaximized = true;
  assert.equal(resolveDesktopSshHostFromWindows(windows, bounds), '');
  const classifiedTargets = [1, 2, 1].map((port, i) => ({
    wsUrl: 'ws://localhost/page/' + i, target: {},
    cls: { isRemote: true, stableHostKey: 'a', origin: 'https://127.0.0.1:5100' + port },
  }));
  const previous = registerRemoteEndpoint({ stableHostKey: 'a', origin: classifiedTargets[0].cls.origin,
    wsUrl: classifiedTargets[0].wsUrl });
  registerClassifiedEndpoints({ classifiedTargets, attachmentState: {}, ideSshGroupsByHostKey: new Map(),
    activeRemoteWsUrls: new Set() });
  const [a, b, same] = classifiedTargets.map(row => getRegisteredRemoteEndpoint(row.target.endpointId));
  assert.equal(previous.targets.size, 0);
  assert.equal(a, same);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.store, b.store);
  assert.notEqual(a.quotaSummaryCache, b.quotaSummaryCache);
});

test('Window classification strictly distinguishes local Desktop/IDE windows from SSH remote windows (including 2.33.0+ without csrfToken)', () => {
  const ideTarget = { isIdeWorkbench: true, url: 'vscode-file://vscode-app/workbench.html' };
  assert.equal(
    classifyWindowTargetEndpoint({
      target: ideTarget,
      probedInfo: { appConfig: { isRemoteControl: true, sshHost: 'remote-box' } },
    }).isRemote,
    false
  );

  // Local window matching local hub httpsPort stays local
  const localHubInfo = {
    allPorts: new Set([41000, 41001]),
    httpPorts: new Set([41000]),
    httpsPorts: new Set([41001]),
    csrfTokens: new Set(['local-csrf']),
  };
  const localWin = classifyWindowTargetEndpoint({
    target: { url: 'https://127.0.0.1:41001/c/11111111-1111-1111-1111-111111111111' },
    probedInfo: { origin: 'https://127.0.0.1:41001', csrfToken: '' },
    localHubInfo,
  });
  assert.equal(localWin.isRemote, false);
  assert.equal(localWin.endpointId, LOCAL_ENDPOINT_ID);

  // SSH window on a different loopback port with explicit sshHost -> remote with stableHostKey
  const sshWinExplicit = classifyWindowTargetEndpoint({
    target: { url: 'https://127.0.0.1:52001/c/22222222-2222-2222-2222-222222222222' },
    probedInfo: {
      origin: 'https://127.0.0.1:52001',
      csrfToken: 'remote-csrf',
      appConfig: { sshHost: 'fuxi-office-4090-test', isRemoteControl: true },
    },
    localHubInfo,
  });
  assert.equal(sshWinExplicit.isRemote, true);
  assert.equal(sshWinExplicit.stableHostKey, 'fuxi-office-4090-test');
  assert.equal(sshWinExplicit.hostLabel, 'fuxi-office-4090-test');

  // 2.33.0+ omitted csrfToken: different port when local httpsPort is known -> remote
  const sshWin233 = classifyWindowTargetEndpoint({
    target: { url: 'https://127.0.0.1:52002/c/33333333-3333-3333-3333-333333333333' },
    probedInfo: { origin: 'https://127.0.0.1:52002', csrfToken: '', appConfig: {} },
    localHubInfo,
  });
  assert.equal(sshWin233.isRemote, true);
  assert.equal(sshWin233.hostLabel, 'SSH:52002');

  // Guard against false positive: lone Desktop window when only httpPort is known (no hub_*.json httpsPort)
  const httpOnlyHubInfo = {
    allPorts: new Set([41000]),
    httpPorts: new Set([41000]),
    httpsPorts: new Set(),
    csrfTokens: new Set(['local-csrf']),
  };
  const loneLocalWin = classifyWindowTargetEndpoint({
    target: { url: 'https://127.0.0.1:41001/c/44444444-4444-4444-4444-444444444444' },
    probedInfo: { origin: 'https://127.0.0.1:41001', csrfToken: '', appConfig: {} },
    localHubInfo: httpOnlyHubInfo,
    confirmedLocalPorts: new Set(),
  });
  assert.equal(loneLocalWin.isRemote, false);

  // extractRemoteHostMetadata cleans ssh-remote+ prefixes and title tags safely
  const meta = extractRemoteHostMetadata({ remoteAuthority: 'ssh-remote+gpu-node-1' }, 'Antigravity');
  assert.equal(meta.hasExplicitRemoteFlag, true);
  assert.equal(meta.stableHostKey, 'gpu-node-1');
  assert.equal(meta.hostLabel, 'gpu-node-1');
});

test('Per-endpoint backend isolation keeps local and multiple SSH windows completely independent (telemetry, analytics, quotas, cache rebuild, and 503 guard)', async () => {
  const nowIso = new Date().toISOString();
  const h = backendHarness({
    userStatus: { email: 'local@example.com', userTier: { name: 'Google AI Pro' } },
    summaries: {
      '11111111-1111-1111-1111-111111111111': {
        annotations: { title: 'Local Session' },
        stepCount: 1,
        lastModifiedTime: nowIso,
        status: 'IDLE',
      },
    },
    trajectories: {
      '11111111-1111-1111-1111-111111111111': {
        trajectory: {
          steps: [
            {
              metadata: {
                createdAt: nowIso,
                finishedGeneratingAt: nowIso,
                modelUsage: { model: 'MODEL_PLACEHOLDER_M427', inputTokens: 1000, outputTokens: 200 },
              },
              plannerResponse: { response: 'local reply' },
            },
          ],
        },
      },
    },
    deepStats: {
      accountName: 'local@example.com',
      perConvo: {
        'ide:99999999-9999-9999-9999-999999999999': {
          appSource: 'ide',
          entries: [{ ts: nowIso, inp: 5000, cache: 0, out: 500, model: 'MODEL_PLACEHOLDER_M427' }],
        },
      },
    },
  });

  const remoteA = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:53001',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-a',
    label: 'gpu-4090',
    stableHostKey: 'gpu-4090',
  });
  const remoteB = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:53002',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-b',
    label: 'cpu-node',
    stableHostKey: 'cpu-node',
  });

  const remoteRpcLog = [];
  h.setRemoteWindowRpcInvoker(async (endpoint, method, body) => {
    remoteRpcLog.push({ id: endpoint.id, method, body });
    if (endpoint.id === remoteA.id) {
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'remote-a@example.com', userTier: { name: 'Google AI Ultra' } } };
      }
      if (method === 'GetAvailableModels') return { response: { models: {} } };
      if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
      if (method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa': {
              annotations: { title: 'SSH-A Training Job' },
              stepCount: 1,
              lastModifiedTime: nowIso,
              status: 'IDLE',
            },
          },
        };
      }
      if (method === 'GetCascadeTrajectory') {
        return {
          trajectory: {
            steps: [
              {
                metadata: {
                  createdAt: nowIso,
                  finishedGeneratingAt: nowIso,
                  modelUsage: { model: 'MODEL_PLACEHOLDER_M427', inputTokens: 3000, outputTokens: 400 },
                },
                plannerResponse: { response: 'remote A reply' },
              },
            ],
          },
        };
      }
    }
    if (endpoint.id === remoteB.id) {
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'remote-b@example.com', userTier: { name: 'Google AI Pro' } } };
      }
      if (method === 'GetAvailableModels') return { response: { models: {} } };
      if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
      if (method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb': {
              annotations: { title: 'SSH-B Kernel Build' },
              stepCount: 1,
              lastModifiedTime: nowIso,
              status: 'IDLE',
            },
          },
        };
      }
      if (method === 'GetCascadeTrajectory') {
        return {
          trajectory: {
            steps: [
              {
                metadata: {
                  createdAt: nowIso,
                  finishedGeneratingAt: nowIso,
                  modelUsage: { model: 'MODEL_PLACEHOLDER_M427', inputTokens: 700, outputTokens: 100 },
                },
                plannerResponse: { response: 'remote B reply' },
              },
            ],
          },
        };
      }
    }
    throw new Error(`Unexpected remote RPC: ${endpoint.id} ${method}`);
  });

  // 1. Unregistered valid remote endpoint -> 503 retryable (never silently leaks local data)
  const pendingRes = await h.executeTelemetryAction({ range: 'today' }, { endpointId: 'remote:ssh-unregistered-1234' });
  assert.equal(pendingRes.status, 503);
  assert.equal(JSON.parse(pendingRes.body).retryable, true);

  // 2. Invalid endpointId -> 400
  const invalidRes = await h.executeTelemetryAction({ range: 'today' }, { endpointId: 'remote:../evil' });
  assert.equal(invalidRes.status, 400);

  // 3. Local, Remote A, Remote B telemetry are completely isolated
  const [localRes, resA, resB] = await Promise.all([
    h.executeTelemetryAction({ range: 'all' }),
    h.executeTelemetryAction({ range: 'all' }, { endpointId: remoteA.id }),
    h.executeTelemetryAction({ range: 'all' }, { endpointId: remoteB.id }),
  ]);
  assert.equal(localRes.status, 200);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);

  const localTel = JSON.parse(localRes.body);
  const telA = JSON.parse(resA.body);
  const telB = JSON.parse(resB.body);

  assert.equal(localTel.endpoint.id, LOCAL_ENDPOINT_ID);
  assert.equal(localTel.endpoint.isRemote, false);
  assert.equal(localTel.account.email, 'local@example.com');
  assert.equal(localTel.activeConversation.cascadeId, '11111111-1111-1111-1111-111111111111');
  // Local includes deepStats (5500) + local session (1200) = 6700
  assert.equal(localTel.consumption.account.totalTokens, 6700);

  assert.equal(telA.endpoint.id, remoteA.id);
  assert.equal(telA.endpoint.isRemote, true);
  assert.equal(telA.endpoint.label, 'gpu-4090');
  assert.equal(telA.account.email, 'remote-a@example.com');
  assert.equal(telA.activeConversation.cascadeId, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  // Remote A excludes local sessions & local deepStats: strictly 3400 tokens
  assert.equal(telA.consumption.account.totalTokens, 3400);
  assert.equal(telA.consumption.sourcesBreakdown[0].name, 'Antigravity SSH');

  assert.equal(telB.endpoint.id, remoteB.id);
  assert.equal(telB.endpoint.isRemote, true);
  assert.equal(telB.account.email, 'remote-b@example.com');
  assert.equal(telB.activeConversation.cascadeId, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  assert.equal(telB.consumption.account.totalTokens, 800);

  // 4. Rebuilding cache on remoteA clears ONLY remoteA, leaving local & remoteB caches intact
  assert.ok(h.getEndpointCacheStore(remoteA).getCachedTrajectory('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'));
  assert.ok(h.getEndpointCacheStore(remoteB).getCachedTrajectory('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'));
  const rebuildRes = h.executeRebuildCacheAction(undefined, { endpointId: remoteA.id });
  assert.equal(rebuildRes.status, 200);
  assert.equal(h.getEndpointCacheStore(remoteA).getCachedTrajectory('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), undefined);
  assert.ok(h.getEndpointCacheStore(remoteB).getCachedTrajectory('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'));
  assert.ok(h.getCachedTrajectory('11111111-1111-1111-1111-111111111111'));
  assert.ok(remoteRpcLog.some((c) => c.id === remoteA.id && c.method === 'GetAllCascadeTrajectories'));
});

test('Tier-1 loopback HTTPS falls back with 60s circuit breaker to Tier-2 window RPC, and stateless window RPC falls back from fetch 401 to /connect-websocket', async () => {
  const h = backendHarness({});
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:54111',
    baseUrl: 'https://127.0.0.1:54111',
    csrfToken: 'stale-csrf',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-fallback',
    label: 'fallback-host',
    stableHostKey: 'fallback-host',
  });

  let tier1Calls = 0;
  let tier2Calls = 0;
  h.setLoopbackHttpsRequester((_opts, cb) => {
    tier1Calls += 1;
    const listeners = {};
    const req = {
      setTimeout() {},
      on(ev, fn) { listeners[ev] = fn; },
      write() {},
      end() {
        const resListeners = {};
        const res = {
          statusCode: 403,
          on(ev, fn) { resListeners[ev] = fn; },
        };
        cb(res);
        resListeners.data?.(Buffer.from('forbidden'));
        resListeners.end?.();
      },
      destroy() {},
    };
    return req;
  });
  h.setRemoteWindowRpcInvoker(async (_endpoint, method) => {
    tier2Calls += 1;
    if (method === 'GetUserStatus') return { userStatus: { email: 'tier2@example.com' } };
    if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: {} };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAvailableModels') return { response: { models: {} } };
    return {};
  });

  const first = await h.executeTelemetryAction({ range: 'today' }, { endpointId: ep.id });
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.body).account.email, 'tier2@example.com');
  assert.equal(tier1Calls, 1); // Circuit breaker tripped after first 403!
  assert.ok(tier2Calls >= 2);

  // Subsequent poll skips Tier-1 completely while circuit breaker is open
  const prevTier1 = tier1Calls;
  await h.executeTelemetryAction({ range: 'today', force: '1' }, { endpointId: ep.id });
  assert.equal(tier1Calls, prevTier1);

  // Verify stateless window RPC expression: fetch 401 -> /connect-websocket fallback with clean ws.close()
  let wsClosed = false;
  let sentFrame = null;
  class MockConnectWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      sentFrame = JSON.parse(raw);
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({
            streamId: sentFrame.streamId,
            payload: { userStatus: { email: 'ws-fallback@example.com' } },
          }),
        })
      );
    }
    close() {
      wsClosed = true;
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }
  const winCtx = vm.createContext({
    window: {
      location: new URL('https://127.0.0.1:54111/c/abc'),
      __APP_CONFIG__: {},
      fetch: async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }),
      WebSocket: MockConnectWebSocket,
    },
    AbortSignal,
    setTimeout,
    clearTimeout,
  });
  const rpcRes = await vm.runInContext(
    buildWindowRemoteRpcExpression('GetUserStatus', {}, 2000),
    winCtx
  );
  assert.equal(rpcRes.ok, true);
  assert.equal(rpcRes.transport, 'ws');
  assert.equal(rpcRes.data.userStatus.email, 'ws-fallback@example.com');
  assert.equal(wsClosed, true);
  assert.equal(sentFrame.procedure, '/exa.language_server_pb.LanguageServerService/GetUserStatus');
});

test('Context window overrides activate in SSH windows when allowRemoteHost=true and stay disabled when allowRemoteHost=false', async () => {
  const sendPath = '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage';
  const carbon = 'MODEL_PLACEHOLDER_M427';
  const host = 'https://127.0.0.1:55190';
  const nativeFetch = async (_url, init) => init;
  class MockWS {
    constructor(url) { this.url = url; }
    send(data) { return data; }
  }
  const win = {
    location: new URL(host),
    fetch: nativeFetch,
    WebSocket: MockWS,
    __APP_CONFIG__: { isRemoteControl: true, sshHost: 'fuxi-office-4090-test' },
  };
  const ctx = vm.createContext({
    window: win,
    URL,
    TextEncoder,
    TextDecoder,
    Headers,
    Uint8Array,
    AbortSignal,
    setTimeout,
    clearTimeout,
  });

  const prefs = { 'model:gemini-4-carbon': '256000' };
  const fallbackRules = { [carbon]: 256000 };

  // Default allowRemoteHost=false keeps legacy skip behavior for isRemoteControl
  const skipped = await vm.runInContext(
    createContextWindowSyncExpression(prefs, 'boot-ssh-1', fallbackRules, false),
    ctx
  );
  assert.equal(skipped.attached, false);
  assert.equal(win.fetch, nativeFetch);

  // Desktop SSH loopback window with allowRemoteHost=true attaches, rewrites, and passively observes CSRF
  const attached = await vm.runInContext(
    createContextWindowSyncExpression(prefs, 'boot-ssh-1', fallbackRules, true),
    ctx
  );
  assert.equal(attached.attached, true);
  assert.equal(attached.ruleCount, 1);

  const payload = {
    cascadeConfig: {
      plannerConfig: { planModel: carbon },
      checkpointConfig: { maxTokenLimit: 512000 },
    },
  };
  const out = await win.fetch(host + sendPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': 'observed-ssh-csrf' },
    body: JSON.stringify(payload),
  });
  assert.equal(JSON.parse(out.body).cascadeConfig.checkpointConfig.maxTokenLimit, 256000);
  assert.equal(win.__AGUsageMonitorContextWindows.observedCsrfToken, 'observed-ssh-csrf');

  // Clean dispose restores exact nativeFetch reference
  await vm.runInContext(createContextWindowSyncExpression({}, 'boot-ssh-1', {}, true), ctx);
  assert.equal(win.fetch, nativeFetch);
});

test('CDP bridge classifies local + SSH windows simultaneously, prefetches per-endpoint initialTelemetry, routes X-Usage-Monitor-Endpoint header, and supports SSH context windows in sidebar mode', async () => {
  clearRemoteEndpointRegistry();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-ssh-cdp-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');

  const localWinObj = {
    location: new URL('https://127.0.0.1:61001/c/11111111-1111-1111-1111-111111111111'),
    __APP_CONFIG__: { csrfToken: 'local-hub-csrf' },
    fetch: async (_u, init) => init,
    WebSocket: class { constructor(u) { this.url = u; } send(d) { return d; } },
    URL, TextEncoder, TextDecoder, Headers, Uint8Array, AbortSignal, setTimeout, clearTimeout,
  };
  localWinObj.window = localWinObj;
  localWinObj.globalThis = localWinObj;

  const sshWinObj = {
    location: new URL('https://127.0.0.1:62001/c/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    __APP_CONFIG__: { isRemoteControl: true, sshHost: 'fuxi-office-4090-test' },
    fetch: async (_u, init) => init,
    WebSocket: class { constructor(u) { this.url = u; } send(d) { return d; } },
    URL, TextEncoder, TextDecoder, Headers, Uint8Array, AbortSignal, setTimeout, clearTimeout,
  };
  sshWinObj.window = sshWinObj;
  sshWinObj.globalThis = sshWinObj;

  const windowContexts = new Map([
    ['win-local', vm.createContext(localWinObj)],
    ['win-ssh', vm.createContext(sshWinObj)],
  ]);

  class MockCdpWebSocket {
    constructor(url) {
      this.url = url;
      this.targetId = url.split('/').pop();
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate') {
        const ctx = windowContexts.get(this.targetId);
        const value = vm.runInContext(msg.params.expression, ctx);
        Promise.resolve(value).then((result) =>
          this._emit('message', {
            data: JSON.stringify({ id: msg.id, result: { result: { value: result } } }),
          })
        );
      }
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpHttpServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const cdpPort = cdpHttpServer.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'win-local',
            type: 'page',
            url: 'https://127.0.0.1:61001/c/11111111-1111-1111-1111-111111111111',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win-local`,
          },
          {
            id: 'win-ssh',
            type: 'page',
            url: 'https://127.0.0.1:62001/c/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win-ssh`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => cdpHttpServer.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${cdpHttpServer.address().port}\n/devtools/browser/mock`, 'utf8');

  const apiCalls = [];
  let overlayEnabled = false; // First verify sidebar mode still registers SSH + attaches context windows!
  const mockAppJs = `
    (() => {
      window.__AGUsageMonitorOverlay?.dispose?.();
      const br = window.__AGUsageMonitorBridge;
      let alive = true;
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => alive,
        updateBridge: (next) => { Object.assign(window.__AGUsageMonitorBridge, next); },
        dispose: () => { alive = false; },
      };
    })();
  `;

  const controller = createWindowBridgeController({
    handleApiRequest: async (pathname, method, data, ctx) => {
      apiCalls.push({ pathname, method, data, endpointId: ctx?.endpointId || LOCAL_ENDPOINT_ID });
      return {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          endpoint: { id: ctx?.endpointId || LOCAL_ENDPOINT_ID, isRemote: Boolean(ctx?.endpointId) },
          ok: true,
        }),
      };
    },
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
    getSettingsFn: () => ({
      enableWindowOverlay: overlayEnabled,
      windowMountMode: overlayEnabled ? 'dual' : 'sidebar',
      modelContextWindows: { 'model:gemini-4-carbon': '256000' },
    }),
    getBundleVersionFn: () => 'v-ssh-1',
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
    WebSocketImpl: MockCdpWebSocket,
    getLocalHubPortsFn: () => ({
      allPorts: new Set([61000, 61001]),
      httpPorts: new Set([61000]),
      httpsPorts: new Set([61001]),
      csrfTokens: new Set(['local-hub-csrf']),
    }),
  });

  try {
    // 1. Even in sidebar-only mode, SSH endpoint is classified & registered before early return
    const sidebarSync = await controller.syncAllWindows();
    assert.equal(sidebarSync.enabled, false);

    // 2. Enable overlay mode -> injects both windows with separate endpointIds & initialTelemetry
    overlayEnabled = true;
    const dualSync = await controller.syncAllWindows();
    assert.equal(dualSync.ok, true);
    assert.equal(dualSync.injected, 2);

    const localBridge = localWinObj[WINDOW_BRIDGE_KEY];
    const sshBridge = sshWinObj[WINDOW_BRIDGE_KEY];
    assert.equal(localBridge[WINDOW_BRIDGE_ENDPOINT_KEY], LOCAL_ENDPOINT_ID);
    assert.equal(localBridge.isRemoteEndpoint, false);
    assert.equal(localBridge.initialTelemetry.endpoint.id, LOCAL_ENDPOINT_ID);

    assert.match(sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY], /^remote:ssh-fuxi-office-4090-test-/);
    assert.equal(sshBridge.isRemoteEndpoint, true);
    assert.equal(sshBridge.endpointLabel, 'fuxi-office-4090-test');
    assert.equal(sshBridge.initialTelemetry.endpoint.id, sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY]);
    assert.ok(getRegisteredRemoteEndpoint(sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY]));

    // 3. HTTP bridge routes X-Usage-Monitor-Endpoint header to the remote endpoint
    const { port, token } = controller.getBridgeInfo();
    const httpRes = await fetch(`http://127.0.0.1:${port}/api/telemetry?range=today`, {
      headers: {
        Origin: 'https://127.0.0.1:62001',
        'X-Usage-Monitor-Token': token,
        [WINDOW_BRIDGE_ENDPOINT_HEADER]: sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY],
      },
    });
    assert.equal(httpRes.status, 200);
    const body = await httpRes.json();
    assert.equal(body.endpoint.id, sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY]);
    assert.equal(body.endpoint.isRemote, true);
  } finally {
    await controller.stop();
    clearRemoteEndpointRegistry();
    cdpHttpServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('httpClient attaches X-Usage-Monitor-Endpoint and does NOT downgrade to CDP on HTTP 503 retryable responses', async () => {
  const { callSidecarApi } = await import('../src/core/httpClient.js');
  const prevWindow = globalThis.window;
  const seenHeaders = [];
  const mockBridge = {
    port: 18765,
    token: 'tok-123',
    [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-gpu-1234567890ab',
    transportMode: 'http',
  };
  globalThis.window = {
    [WINDOW_BRIDGE_KEY]: mockBridge,
    fetch: async (_url, init) => {
      seenHeaders.push(init.headers);
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: 'Remote endpoint initializing', retryable: true }),
      };
    },
  };
  try {
    await assert.rejects(
      () => callSidecarApi('/api/telemetry?range=today', { abortKey: 'test-503' }),
      (err) => err.httpStatus === 503 && err.retryable === true
    );
    assert.equal(mockBridge.transportMode, 'http'); // Must NOT flip to slow CDP mode!
    assert.equal(seenHeaders[0][WINDOW_BRIDGE_ENDPOINT_HEADER], 'remote:ssh-gpu-1234567890ab');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('Remote executeModelContextWindowAction & executeAccountCredentialAction enforce strict endpoint boundaries', async () => {
  const carbon = 'MODEL_PLACEHOLDER_M427';
  const h = backendHarness({
    settings: {
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      contextWindowRiskAccepted: true,
    },
    availableModels: {
      'gemini-4-carbon-high': { model: carbon, maxTokens: 1048576, maxOutputTokens: 262144 },
    },
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Carbon (High)',
            modelId: 'gemini-4-carbon-high',
            modelOrAlias: { model: carbon },
            contextWindowOptions: [{ name: '256K' }, { name: '900K' }],
          },
        ],
      },
    },
  });

  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:56101',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-ctx',
    label: 'strict-remote',
    stableHostKey: 'strict-remote',
  });

  let remoteShouldThrow = false;
  h.setRemoteWindowRpcInvoker(async (_endpoint, method) => {
    if (remoteShouldThrow) throw new Error('remote offline');
    if (method === 'GetUserStatus') {
      return {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini 4 Carbon (High)',
                modelId: 'gemini-4-carbon-high',
                modelOrAlias: { model: carbon },
                contextWindowOptions: [{ name: '256K' }], // Remote does NOT allow 900K!
              },
            ],
          },
        },
      };
    }
    if (method === 'GetAvailableModels') return { response: { models: {} } };
    return {};
  });

  // 1. Remote accepts supported 256K
  const okRes = await h.executeModelContextWindowAction(
    { modelId: 'model:gemini-4-carbon', option: '256K' },
    { endpointId: ep.id }
  );
  assert.equal(okRes.status, 200);

  // 2. Remote rejects 900K -> MUST return 400 and NEVER fall back to more permissive local config
  const rejectedRes = await h.executeModelContextWindowAction(
    { modelId: 'model:gemini-4-carbon', option: '900K' },
    { endpointId: ep.id }
  );
  assert.equal(rejectedRes.status, 400);

  // 3. When remote RPC fails/throws, falls back safely to local validation
  remoteShouldThrow = true;
  const fallbackRes = await h.executeModelContextWindowAction(
    { modelId: 'model:gemini-4-carbon', option: '900K' },
    { endpointId: ep.id }
  );
  assert.equal(fallbackRes.status, 200);

  // 4. Unregistered / invalid endpoints on modelContextWindow and account credentials -> 503 / 400 (zero local leak)
  const pendingCtx = await h.executeModelContextWindowAction(
    { modelId: 'model:gemini-4-carbon', option: '256K' },
    { endpointId: 'remote:ssh-missing-1111' }
  );
  assert.equal(pendingCtx.status, 503);

  const remoteAcct = await h.executeAccountCredentialAction(undefined, { endpointId: ep.id });
  assert.equal(remoteAcct.status, 200);
  assert.equal(JSON.parse(remoteAcct.body).supported, false);

  const pendingAcct = await h.executeAccountCredentialAction(undefined, {
    endpointId: 'remote:ssh-missing-1111',
  });
  assert.equal(pendingAcct.status, 503);

  const invalidAcct = await h.executeAccountCredentialAction(undefined, {
    endpointId: 'remote:../bad',
  });
  assert.equal(invalidAcct.status, 400);

  // 5. Authoritative 'local' in opts cannot be spoofed by body/query endpointId
  const spoofedRes = await h.dispatchBridgeApiRequest(
    '/api/telemetry',
    'GET',
    { endpointId: ep.id, range: 'today' },
    { endpointId: LOCAL_ENDPOINT_ID }
  );
  assert.equal(spoofedRes.status, 200);
  assert.equal(JSON.parse(spoofedRes.body).endpoint.id, LOCAL_ENDPOINT_ID);
});

test('Multi-window same-SSH-host preserves Tier-2 circuit breaker, clears stale CSRF on port change, fails over across live wsUrls, and guards pruning during inFlightCount > 0', async () => {
  const h = backendHarness({});
  const ep1 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57101',
    baseUrl: 'https://127.0.0.1:57101',
    csrfToken: 'tok-a',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w1',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  const ep2 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57102',
    baseUrl: 'https://127.0.0.1:57102',
    csrfToken: 'tok-b',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w2',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  assert.equal(ep1.id, ep2.id);
  assert.equal(ep1.targets.size, 2);

  // Tripping circuit breaker stays tripped across repeated polls alternating between the two known windows
  h.markRemoteEndpointPreferTier2(ep1, 60_000);
  assert.equal(h.shouldRemoteEndpointPreferTier2(ep1), true);
  h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57101',
    baseUrl: 'https://127.0.0.1:57101',
    csrfToken: 'tok-a',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w1',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57102',
    baseUrl: 'https://127.0.0.1:57102',
    csrfToken: 'tok-b',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w2',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  assert.equal(h.shouldRemoteEndpointPreferTier2(ep1), true);

  // Reconnecting to a brand new port without CSRF clears stale csrfToken
  h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57999',
    baseUrl: 'https://127.0.0.1:57999',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w1',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  assert.equal(ep1.csrfToken, '');

  // inFlightCount > 0 blocks pruning even when TTL=0; dropping to 0 allows clean prune
  h.trackEndpointRequestStart(ep1);
  ep1.lastSeenMs = Date.now() - 120_000;
  h.pruneStaleRemoteEndpoints(new Set(), 1000);
  assert.ok(h.getRegisteredRemoteEndpoint(ep1.id));
  h.trackEndpointRequestEnd(ep1);
  h.pruneStaleRemoteEndpoints(new Set(), 1000);
  assert.equal(h.getRegisteredRemoteEndpoint(ep1.id), null);
});

test('ls-rpc security & transport guards: rejects non-allowlisted remote RPC, non-loopback HTTPS, oversized Tier-1 responses, and avoids circuit-breaking on GetCascadeTrajectory 404', async () => {
  const h = backendHarness({});
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:58101',
    baseUrl: 'https://127.0.0.1:58101',
    csrfToken: 'tok-sec',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/sec',
    label: 'sec-host',
    stableHostKey: 'sec-host',
  });

  // 1. Disallowed mutating RPC method rejected immediately
  await assert.rejects(
    () => h.callLsRpc('SendUserCascadeMessage', {}, 1000, ep),
    /not allowed on remote endpoints/i
  );

  // 2. GetCascadeTrajectory 404 does NOT trip Tier-2 circuit breaker
  let tier2Invoked = false;
  h.setRemoteWindowRpcInvoker(async () => {
    tier2Invoked = true;
    return {};
  });
  h.setLoopbackHttpsRequester((_opts, cb) => ({
    setTimeout() {},
    on() {},
    write() {},
    end() {
      const resListeners = {};
      cb({ statusCode: 404, on(ev, fn) { resListeners[ev] = fn; } });
      resListeners.data?.(Buffer.from('not found'));
      resListeners.end?.();
    },
    destroy() {},
  }));
  await assert.rejects(
    () => h.callLsRpc('GetCascadeTrajectory', { cascadeId: 'missing' }, 1000, ep),
    /failed \(404\)/i
  );
  assert.equal(tier2Invoked, false);
  assert.equal(h.shouldRemoteEndpointPreferTier2(ep), false);

  // 3. Oversized Tier-1 response (>32MB) rejects cleanly without resolving truncated body
  h.setRemoteWindowRpcInvoker(null);
  h.setLoopbackHttpsRequester((_opts, cb) => ({
    setTimeout() {},
    on() {},
    write() {},
    end() {
      const resListeners = {};
      cb({ statusCode: 200, on(ev, fn) { resListeners[ev] = fn; } });
      resListeners.data?.(Buffer.alloc(33 * 1024 * 1024));
      resListeners.end?.();
    },
    destroy() {},
  }));
  await assert.rejects(
    () => h.callLsRpc('GetUserStatus', {}, 1000, ep),
    /exceeded size limit/i
  );
});

test('Multi-window Tier-2 failover switches from a dead wsUrl to a live wsUrl on the same SSH host', async () => {
  clearRemoteEndpointRegistry();
  const ep = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:59101',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/dead-win',
    label: 'failover-ssh',
    stableHostKey: 'failover-ssh',
  });
  // Register second live window slightly later (or higher lastSeenMs); simulate first attempt failing
  registerRemoteEndpoint({
    origin: 'https://127.0.0.1:59101',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/live-win',
    label: 'failover-ssh',
    stableHostKey: 'failover-ssh',
  });
  ep.targets.get('ws://127.0.0.1:9222/devtools/page/dead-win').lastSeenMs = Date.now() + 1000;

  const attemptedTargets = [];
  class FailoverMockWS {
    constructor(url) {
      this.url = url;
      this.targetId = url.split('/').pop();
      this.listeners = new Map();
      attemptedTargets.push(this.targetId);
      queueMicrotask(() => {
        if (this.targetId === 'dead-win') {
          this._emit('error', new Error('target closed'));
        } else {
          this._emit('open', {});
        }
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({
            id: msg.id,
            result: {
              result: { value: { ok: true, status: 200, data: { userStatus: { email: 'live@ssh' } } } },
            },
          }),
        })
      );
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const controller = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    WebSocketImpl: FailoverMockWS,
  });
  try {
    const out = await controller.invokeRemoteWindowRpc(ep, 'GetUserStatus', {}, 1500);
    assert.deepEqual(attemptedTargets, ['dead-win', 'live-win']);
    assert.equal(out.userStatus.email, 'live@ssh');
  } finally {
    await controller.stop();
    clearRemoteEndpointRegistry();
  }
});

test('Multi-file atomic cache writes preserve independent local and remote_caches files without clobbering byte reuse', async () => {
  const { writeTrajectoryCacheFile } = await import('../backend/storage/cache/file-writer.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-multicache-'));
  const localFile = path.join(tmpDir, 'trajectory_usage_cache.json');
  const remoteFile = path.join(tmpDir, 'ssh-gpu-abcdef123456.json');
  try {
    const localSteps = [{ stepIndex: 1, inputTokens: 111, outputTokens: 22 }];
    const remoteSteps = [{ stepIndex: 1, inputTokens: 999, outputTokens: 88 }];
    writeTrajectoryCacheFile(localFile, { c1: { title: 'local', steps: localSteps } });
    writeTrajectoryCacheFile(remoteFile, { r1: { title: 'remote', steps: remoteSteps } });
    // Interleaved second writes keep exact data integrity in both files
    writeTrajectoryCacheFile(localFile, { c1: { title: 'local-v2', steps: localSteps } });
    writeTrajectoryCacheFile(remoteFile, { r1: { title: 'remote-v2', steps: remoteSteps } });

    const parsedLocal = JSON.parse(fs.readFileSync(localFile, 'utf8'));
    const parsedRemote = JSON.parse(fs.readFileSync(remoteFile, 'utf8'));
    assert.equal(parsedLocal.c1.title, 'local-v2');
    assert.equal(parsedLocal.c1.steps[0].inputTokens, 111);
    assert.equal(parsedRemote.r1.title, 'remote-v2');
    assert.equal(parsedRemote.r1.steps[0].inputTokens, 999);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WindowOverlayShell updateBridge rejects stale CDP rpcQueue on endpoint switch and TopSessionHeader renders SSH badge', async () => {
  const { createMockDom } = await import('./mock-dom.mjs');
  const bundleCode = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const { document } = createMockDom();
  let fetchSeq = 0;
  let staleRejected = false;
  const staleRpcPending = new Map([
    ['old-req-1', { resolve: () => {}, reject: () => { staleRejected = true; } }],
  ]);
  const mockWin = {
    innerWidth: 1280,
    innerHeight: 820,
    location: { pathname: '/c/11111111-2222-3333-4444-555555555555', search: '' },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '', display: 'flex', flexDirection: 'row' }),
    [WINDOW_BRIDGE_KEY]: {
      port: 19001,
      token: 'tok-overlay',
      bundleVersion: 'v-ui-1',
      mountMode: 'dual',
      [WINDOW_BRIDGE_ENDPOINT_KEY]: LOCAL_ENDPOINT_ID,
      isRemoteEndpoint: false,
      endpointLabel: '',
      stylesCss: ':host{}',
      rpcQueue: [{ id: 'old-req-1', path: '/api/telemetry', method: 'GET' }],
      rpcPending: staleRpcPending,
    },
    fetch: async (_url, init) => {
      const seq = ++fetchSeq;
      const epHeader = init?.headers?.[WINDOW_BRIDGE_ENDPOINT_HEADER] || LOCAL_ENDPOINT_ID;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          endpoint: {
            id: epHeader,
            isRemote: epHeader !== LOCAL_ENDPOINT_ID,
            label: epHeader !== LOCAL_ENDPOINT_ID ? 'gpu-4090' : '',
          },
          account: { status: 'signedIn', email: `${epHeader}@example.com` },
          conversations: [],
          runningConversations: [],
          activeConversation: { cascadeId: `conv-${seq}`, title: `Title-${epHeader}`, steps: [], agents: [] },
          quotas: { pools: [], meta: {} },
          consumption: { selectedRange: { key: 'today' }, session: {}, account: {}, presets: {}, trendSeries: [], sourcesBreakdown: [], monthlySeries: [] },
          settings: { language: 'zh-CN', windowMountMode: 'dual', enableWindowOverlay: true },
        }),
      };
    },
  };

  const sandbox = vm.createContext({
    window: mockWin,
    document,
    navigator: { language: 'zh-CN' },
    globalThis: mockWin,
    console,
    URL,
    URLSearchParams,
    AbortController,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Promise,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
  });
  vm.runInContext(bundleCode, sandbox);
  const overlay = mockWin.__AGUsageMonitorOverlay;
  assert.ok(overlay);

  // Switch endpoint from local -> SSH remote via updateBridge
  overlay.updateBridge({
    port: 19001,
    token: 'tok-overlay',
    [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-gpu-4090-1234567890ab',
    isRemoteEndpoint: true,
    endpointLabel: 'gpu-4090',
  });
  assert.equal(staleRejected, true);
  assert.equal(mockWin[WINDOW_BRIDGE_KEY].rpcQueue.length, 0);
  assert.equal(mockWin[WINDOW_BRIDGE_KEY].rpcPending.size, 0);

  // Allow force fetch to resolve and verify SSH badge renders in TopSessionHeader
  await new Promise((r) => setTimeout(r, 260));
  overlay.open();
  await new Promise((r) => setTimeout(r, 30));
  const portalHost = document.getElementById('ag-usage-monitor-portal');
  const sshBadge = portalHost?.shadowRoot?.querySelector?.('.endpoint-ssh-badge');
  assert.ok(sshBadge, 'Expected .endpoint-ssh-badge inside mounted portal');
  assert.equal(sshBadge.getAttribute('hidden'), null);
  assert.equal(sshBadge.getAttribute('title'), 'SSH · gpu-4090');

  overlay.dispose();
});

test('window-bridge does NOT leak localFallbackRules into SSH window when remote host verifies its models and rejects the override', async () => {
  clearRemoteEndpointRegistry();
  const { setRemoteWindowRpcInvoker } = await import('../backend/upstream/endpoints.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-ssh-ctx-iso-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  const carbon = 'MODEL_PLACEHOLDER_M427';

  const sshWinObj = {
    location: new URL('https://127.0.0.1:63001/c/cccccccc-cccc-cccc-cccc-cccccccccccc'),
    __APP_CONFIG__: { isRemoteControl: true, sshHost: 'small-tier-ssh' },
    fetch: async (_u, init) => init,
    WebSocket: class { constructor(u) { this.url = u; } send(d) { return d; } },
    URL, TextEncoder, TextDecoder, Headers, Uint8Array, AbortSignal, setTimeout, clearTimeout,
  };
  sshWinObj.window = sshWinObj;
  sshWinObj.globalThis = sshWinObj;
  const sshCtx = vm.createContext(sshWinObj);

  class MockWS {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const value = vm.runInContext(msg.params.expression, sshCtx);
      Promise.resolve(value).then((result) =>
        this._emit('message', {
          data: JSON.stringify({ id: msg.id, result: { result: { value: result } } }),
        })
      );
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const p = cdpServer.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'ssh-small',
            type: 'page',
            url: 'https://127.0.0.1:63001/c/cccccccc-cccc-cccc-cccc-cccccccccccc',
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/ssh-small`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => cdpServer.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${cdpServer.address().port}\n/devtools/browser/mock`, 'utf8');

  // Remote host returns valid configs that do NOT include 900K option -> verified empty rules {}
  setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'GetUserStatus') {
      return {
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini 4 Carbon (High)',
                modelId: 'gemini-4-carbon-high',
                modelOrAlias: { model: carbon },
                contextWindowOptions: [{ name: '256K' }],
              },
            ],
          },
        },
      };
    }
    return { response: { models: {} } };
  });

  const controller = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    getSettingsFn: () => ({
      enableWindowOverlay: false,
      windowMountMode: 'sidebar',
      modelContextWindows: { 'model:gemini-4-carbon': '900K' },
    }),
    getBundleVersionFn: () => 'v-iso',
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
    WebSocketImpl: MockWS,
  });

  try {
    await controller.syncAllWindows();
    // Because remote verified its models and rejected 900K, fallbackRules is {} and no override is attached
    assert.equal(sshWinObj.__AGUsageMonitorContextWindows, undefined);
  } finally {
    setRemoteWindowRpcInvoker(null);
    await controller.stop();
    clearRemoteEndpointRegistry();
    cdpServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SSH remote endpoints isolate v1.5.2 fast paths (scope=consumption, consumption-presets cold/warm, conversation) and local Swarm manifests/transcripts', async () => {
  const nowIso = new Date().toISOString();
  const sharedCid = 'eeeeeeee-1111-2222-3333-444444444444';
  const remoteCid2 = 'ffffffff-1111-2222-3333-444444444444';

  const makeStep = (inputTokens, outputTokens) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: nowIso,
      generatorModel: 'MODEL_PLACEHOLDER_M37',
      modelUsage: {
        model: 'gemini-2.5-pro',
        inputTokens: String(inputTokens),
        outputTokens: String(outputTokens),
        cacheReadTokens: '0',
      },
    },
    plannerResponse: { response: 'ok' },
  });

  const h = backendHarness({
    userStatus: { email: 'shared@example.com', name: 'Shared User' },
    diskDirs: { '/test-home/.gemini/antigravity/brain': [sharedCid] },
    summaries: {
      [sharedCid]: {
        summary: 'Local Session With Same ID',
        stepCount: 1,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: nowIso,
      },
    },
    trajectories: {
      [sharedCid]: { trajectory: { steps: [makeStep(9000, 1000)] } },
    },
    swarmMembers: {
      [sharedCid]: {
        title: 'Local Swarm Should Not Leak To SSH',
        coordinator: { cascadeId: sharedCid, killed: false },
        members: {
          w1: { cascadeId: '11111111-2222-3333-4444-555555555555', memberName: 'local-bee' },
        },
      },
    },
    transcripts: {
      [sharedCid]: [
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          content: 'local transcript should not leak',
          created_at: nowIso,
        },
      ],
    },
  });

  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:64101',
    baseUrl: 'https://127.0.0.1:64101',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/fast',
    label: 'gpu-fast',
    stableHostKey: 'gpu-fast',
  });

  let remoteRpcCount = 0;
  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    remoteRpcCount += 1;
    if (method === 'GetUserStatus') {
      return { userStatus: { email: 'shared@example.com', name: 'Shared User' } };
    }
    if (method === 'RetrieveUserQuotaSummary') {
      return { response: { groups: [] } };
    }
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [sharedCid]: {
            summary: 'Remote Primary Session',
            stepCount: 1,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: nowIso,
          },
          [remoteCid2]: {
            summary: 'Remote Secondary Session',
            stepCount: 1,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: nowIso,
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      if (body?.cascadeId === sharedCid) {
        return { trajectory: { steps: [makeStep(200, 50)] } };
      }
      if (body?.cascadeId === remoteCid2) {
        return { trajectory: { steps: [makeStep(500, 100)] } };
      }
    }
    return {};
  });

  // 1. Populate local fast snapshot first (10,000 tokens + local swarm title)
  const localFullRes = await h.executeTelemetryAction(
    { conversationId: sharedCid, range: 'today' },
    { endpointId: LOCAL_ENDPOINT_ID }
  );
  assert.equal(localFullRes.status, 200);
  const localFull = JSON.parse(localFullRes.body);
  assert.equal(localFull.consumption.account.totalTokens, 10000);
  assert.equal(localFull.activeConversation.swarmTitle, 'Local Swarm Should Not Leak To SSH');

  // 2. Cold scope=consumption-presets on remote endpoint MUST build remote snapshot (850 tokens, SSH source), NOT read local snapshot!
  const remoteColdPresetsRes = await h.executeTelemetryAction(
    { scope: 'consumption-presets', conversationId: sharedCid },
    { endpointId: ep.id }
  );
  assert.equal(remoteColdPresetsRes.status, 200);
  const remoteColdPresets = JSON.parse(remoteColdPresetsRes.body);
  assert.equal(remoteColdPresets.scope, 'consumption-presets');
  assert.equal(remoteColdPresets.endpoint.id, ep.id);
  assert.equal(remoteColdPresets.ranges.today.account.totalTokens, 850);
  assert.equal(remoteColdPresets.ranges.today.sourcesBreakdown.length, 1);
  assert.equal(remoteColdPresets.ranges.today.sourcesBreakdown[0].name, 'Antigravity SSH');

  // 3. Warm scope=consumption on remote endpoint returns ONLY remote tokens (850), local still returns 10000
  const remoteConsRes = await h.executeTelemetryAction(
    { scope: 'consumption', range: '7d' },
    { endpointId: ep.id }
  );
  const remoteCons = JSON.parse(remoteConsRes.body);
  assert.equal(remoteCons.scope, 'consumption');
  assert.equal(remoteCons.endpoint.id, ep.id);
  assert.equal(remoteCons.consumption.account.totalTokens, 850);
  assert.equal(remoteCons.consumption.sourcesBreakdown[0].name, 'Antigravity SSH');

  const localConsRes = await h.executeTelemetryAction(
    { scope: 'consumption', range: '7d' },
    { endpointId: LOCAL_ENDPOINT_ID }
  );
  const localCons = JSON.parse(localConsRes.body);
  assert.equal(localCons.consumption.account.totalTokens, 10000);

  // 4. Remote scope=conversation switches to remoteCid2 with ZERO remote LS RPCs and NO local swarmTitle leakage
  const rpcBeforeConvSwitch = remoteRpcCount;
  const remoteConvRes = await h.executeTelemetryAction(
    { scope: 'conversation', conversationId: remoteCid2, range: 'today' },
    { endpointId: ep.id }
  );
  assert.equal(remoteConvRes.status, 200);
  const remoteConv = JSON.parse(remoteConvRes.body);
  assert.equal(remoteConv.scope, 'conversation');
  assert.equal(remoteConv.endpoint.id, ep.id);
  assert.equal(remoteConv.activeCascadeId, remoteCid2);
  assert.equal(remoteConv.activeConversation.title, 'Remote Secondary Session');
  assert.equal(remoteConv.activeConversation.totalTokens, 600);
  assert.equal(remoteConv.consumption.session.totalTokens, 600);
  assert.equal(remoteRpcCount, rpcBeforeConvSwitch);

  // 5. Remote scope=conversation for sharedCid does NOT inherit local swarmTitle or local 10000 tokens
  const remoteSharedConvRes = await h.executeTelemetryAction(
    { scope: 'conversation', conversationId: sharedCid, range: 'today' },
    { endpointId: ep.id }
  );
  const remoteSharedConv = JSON.parse(remoteSharedConvRes.body);
  assert.equal(remoteSharedConv.activeConversation.title, 'Remote Primary Session');
  assert.equal(remoteSharedConv.activeConversation.swarmTitle, undefined);
  assert.equal(remoteSharedConv.activeConversation.totalTokens, 250);
});

test('Frontend resetTelemetryForEndpointSwitch clears consumption/conversation caches and discards late in-flight fast-scope responses', async () => {
  const { telemetryStore } = await import('../src/store/telemetryState.js');
  const { resetTelemetryForEndpointSwitch, prefetchConsumptionPresets, selectConsumptionTimeRange, fetchTelemetry } = await import('../src/store/telemetryActions.js');

  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  let resolveLatePresets;
  let apiCalls = 0;

  globalThis.window = {
    location: { pathname: '/' },
    fetch: async (url) => {
      apiCalls += 1;
      const u = String(url);
      if (u.includes('scope=consumption-presets')) {
        return new Promise((resolve) => {
          resolveLatePresets = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                scope: 'consumption-presets',
                usageRevision: 9,
                ranges: {
                  '7d': {
                    selectedRange: { key: '7d', label: '7天' },
                    account: { totalTokens: 999999 },
                    session: { totalTokens: 999999 },
                    trendSeries: [],
                    sourcesBreakdown: [{ name: 'Stale Local' }],
                    modelBreakdown: [],
                  },
                },
              }),
            });
        });
      }
      if (u.includes('scope=consumption')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            scope: 'consumption',
            usageRevision: 2,
            consumption: {
              revision: 2,
              selectedRange: { key: '7d', label: '7天' },
              account: { totalTokens: 42 },
              session: { totalTokens: 42 },
              trendSeries: [],
              sourcesBreakdown: [{ name: 'Antigravity SSH' }],
            },
            modelBreakdown: [],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          endpoint: { id: 'remote:ssh-clean', isRemote: true, label: 'ssh-clean' },
          account: { status: 'signedIn', email: 'u@example.com' },
          settings: { weeklyLimitMode: 'official' },
          activeConversation: { cascadeId: 'c1', recentSteps: [], agents: [] },
          consumption: {
            revision: 2,
            selectedRange: { key: 'today', label: '今天' },
            account: { totalTokens: 42 },
            session: { totalTokens: 42 },
            trendSeries: [],
            sourcesBreakdown: [{ name: 'Antigravity SSH' }],
          },
          modelBreakdown: [],
        }),
      };
    },
  };
  globalThis.fetch = globalThis.window.fetch;

  try {
    resetTelemetryForEndpointSwitch();
    const latePrefetchPromise = prefetchConsumptionPresets();
    // Switch endpoints BEFORE the previous endpoint's presets prefetch resolves
    resetTelemetryForEndpointSwitch();
    resolveLatePresets?.();
    const prefetchRes = await latePrefetchPromise;
    assert.equal(prefetchRes, false);

    // Load fresh remote endpoint telemetry, then switch to '7d' — MUST NOT hit stale 999999 cache!
    await fetchTelemetry({ force: false });
    const callsBeforeRangeSwitch = apiCalls;
    await selectConsumptionTimeRange('7d');
    assert.ok(apiCalls > callsBeforeRangeSwitch);
    assert.equal(telemetryStore.getState().telemetry.consumption.account.totalTokens, 42);
  } finally {
    resetTelemetryForEndpointSwitch();
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});

test('httpClient does NOT replay rejected or timed-out CDP requests over HTTP after bridge endpoint switch', async () => {
  const { callSidecarApi } = await import('../src/core/httpClient.js');
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  let httpReplays = 0;

  const bridge = {
    port: 49901,
    token: 'tok-cdp-switch',
    transportMode: 'cdp',
    [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-old',
    rpcQueue: [],
    rpcPending: new Map(),
  };

  globalThis.window = {
    [WINDOW_BRIDGE_KEY]: bridge,
    fetch: async () => {
      httpReplays += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  };
  globalThis.fetch = globalThis.window.fetch;

  try {
    // Case 1: Mutating POST with NO abortKey rejected by updateBridge switch -> must NOT replay over HTTP to new endpoint
    const postPromise = callSidecarApi('/api/cache/rebuild', {
      method: 'POST',
      body: {},
      cdpTimeoutMs: 500,
    });
    assert.equal(bridge.rpcQueue.length, 1);
    bridge[WINDOW_BRIDGE_ENDPOINT_KEY] = 'remote:ssh-new';
    for (const pending of bridge.rpcPending.values()) {
      const err = new Error('Bridge endpoint switched');
      err.name = 'AbortError';
      pending.reject(err);
    }
    bridge.rpcPending.clear();
    bridge.rpcQueue.length = 0;
    await assert.rejects(() => postPromise, (err) => err?.name === 'AbortError');
    assert.equal(httpReplays, 0);

    // Case 2: Even if a CDP request times out (plain Error) after endpoint changed, fallbackViaCdpWithRecovery must NOT replay over HTTP
    bridge.transportMode = 'cdp';
    bridge[WINDOW_BRIDGE_ENDPOINT_KEY] = 'remote:ssh-old-2';
    const timeoutPromise = callSidecarApi('/api/context-window', {
      method: 'POST',
      body: { modelId: 'm1', option: '500K' },
      cdpTimeoutMs: 30,
    });
    bridge[WINDOW_BRIDGE_ENDPOINT_KEY] = LOCAL_ENDPOINT_ID;
    await assert.rejects(() => timeoutPromise, (err) => err?.name === 'AbortError');
    assert.equal(httpReplays, 0);
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});

test('Fast snapshot invalidates when a remote endpoint is pruned and re-registered on the same baseUrl', async () => {
  const nowIso = new Date().toISOString();
  const cid = 'abababab-1111-2222-3333-444444444444';
  let currentRemoteTokens = 250;

  const h = backendHarness({
    userStatus: { email: 'u@example.com' },
  });

  const makeRemoteStep = (total) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: nowIso,
      generatorModel: 'MODEL_PLACEHOLDER_M37',
      modelUsage: {
        model: 'gemini-2.5-pro',
        inputTokens: String(total - 50),
        outputTokens: '50',
        cacheReadTokens: '0',
      },
    },
    plannerResponse: { response: 'ok' },
  });

  h.setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'u@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [cid]: {
            summary: 'Static Forward SSH',
            stepCount: 1,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: nowIso,
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      return { trajectory: { steps: [makeRemoteStep(currentRemoteTokens)] } };
    }
    return {};
  });

  const ep1 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:64201',
    baseUrl: 'https://127.0.0.1:64201',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/static1',
    label: 'static-ssh',
    stableHostKey: 'static-ssh',
  });

  const firstRes = await h.executeTelemetryAction(
    { conversationId: cid, range: 'today' },
    { endpointId: ep1.id }
  );
  assert.equal(JSON.parse(firstRes.body).consumption.account.totalTokens, 250);

  // Prune endpoint, change remote data, and re-register on the exact same baseUrl
  ep1.lastSeenMs = Date.now() - 120_000;
  h.pruneStaleRemoteEndpoints(new Set(), 1000);
  assert.equal(h.getRegisteredRemoteEndpoint(ep1.id), null);

  currentRemoteTokens = 900;
  const ep2 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:64201',
    baseUrl: 'https://127.0.0.1:64201',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/static2',
    label: 'static-ssh',
    stableHostKey: 'static-ssh',
  });
  assert.equal(ep2.id, ep1.id);
  assert.notEqual(ep2.instanceId, ep1.instanceId);

  // Fast-path scope=consumption MUST NOT serve stale 250-token snapshot from ep1!
  const afterReRegRes = await h.executeTelemetryAction(
    { scope: 'consumption', range: 'today' },
    { endpointId: ep2.id }
  );
  const afterReReg = JSON.parse(afterReRegRes.body);
  assert.equal(afterReReg.consumption.account.totalTokens, 900);
});

test('extractSwarmMetaFromSteps parses pure-RPC swarm title & kill calls and ignores failed/canceled calls', async () => {
  const { extractSwarmMetaFromSteps } = await import('../backend/metrics/activity.mjs');

  assert.equal(extractSwarmMetaFromSteps([]), null);
  assert.equal(
    extractSwarmMetaFromSteps([
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { toolCalls: [{ id: 't0', name: 'read_file', argumentsJson: '{}' }] },
      },
    ]),
    null
  );

  const t1 = '2026-11-20T10:00:00Z';
  const t2 = '2026-11-20T10:01:00Z';
  const t3 = '2026-11-20T10:02:00Z';
  const t4 = '2026-11-20T10:03:00Z';
  const meta = extractSwarmMetaFromSteps([
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: t1 },
      plannerResponse: {
        toolCalls: [
          {
            id: 'call-title-1',
            name: 'default_api:swarm',
            argumentsJson: JSON.stringify({ action: 'title', title: 'Initial Swarm' }),
          },
          {
            id: 'call-kill-fail',
            name: 'swarm',
            argumentsJson: JSON.stringify({ action: 'kill', name: '@survivor' }),
          },
        ],
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: {
        createdAt: t2,
        toolCall: {
          id: 'call-kill-fail',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: '@survivor' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t3,
        toolCall: {
          id: 'call-title-2',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'title', title: 'Final GPU Swarm' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t4,
        toolCall: {
          id: 'call-kill-ok',
          name: 'default_api:swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: '@Verifier-FE' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_CANCELED',
      metadata: {
        completedAt: t4,
        toolCall: {
          id: 'call-title-canceled',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'title', title: 'Canceled Title' }),
        },
      },
    },
  ]);

  assert.deepEqual(meta, {
    title: 'Final GPU Swarm',
    killedMembers: {
      'verifier-fe': Date.parse(t4),
    },
  });
});

test('SSH remote Swarm recovers swarmTitle, worker killed state (including helper kills & re-added names), and parked swarm_wait across transient RPC errors without remote disk access', async () => {
  const baseMs = Date.parse('2026-11-20T10:00:00Z');
  const isoAt = (sec) => new Date(baseMs + sec * 1000).toISOString();

  const rootCid = 'aaaa1111-1111-4111-8111-111111111111';
  const deadOldCid = 'bbbb2222-2222-4222-8222-222222222222';
  const respawnedCid = 'cccc3333-3333-4333-8333-333333333333';
  const parkedCid = 'dddd4444-4444-4444-8444-444444444444';
  const parentWorkerCid = 'eeee5555-5555-4555-8555-555555555555';
  const killedHelperCid = 'ffff6666-6666-4666-8666-666666666666';

  const makeModelStep = (idx, sec, inTok, outTok) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: isoAt(sec),
      completedAt: isoAt(sec + 1),
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M37',
        inputTokens: String(inTok),
        cacheReadTokens: '0',
        outputTokens: String(outTok),
      },
    },
  });

  let failParkedFetch = false;
  const h = backendHarness({
    clock: () => baseMs + 120_000,
    userStatus: { email: 'ssh-swarm@example.com' },
    // Intentionally put conflicting local swarmMembers for the same rootCid to ensure SSH ignores local disk
    swarmMembers: {
      [rootCid]: {
        title: 'LOCAL DISK SWARM MUST NOT BE READ',
        members: {},
      },
    },
  });

  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:64301',
    baseUrl: 'https://127.0.0.1:64301',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-swarm',
    label: 'gpu-swarm',
    stableHostKey: 'gpu-swarm',
  });

  const remoteTrajectories = {
    [rootCid]: {
      trajectory: {
        steps: [
          makeModelStep(0, 1, 500, 100),
          {
            type: 'CORTEX_STEP_TYPE_GENERIC',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              completedAt: isoAt(5),
              toolCall: {
                id: 'sw-title',
                name: 'swarm',
                argumentsJson: JSON.stringify({
                  action: 'title',
                  title: 'Remote GPU Swarm Audit',
                }),
              },
            },
          },
          {
            type: 'CORTEX_STEP_TYPE_GENERIC',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              completedAt: isoAt(30),
              toolCall: {
                id: 'sw-kill-dead',
                name: 'swarm',
                argumentsJson: JSON.stringify({ action: 'kill', name: 'dead-bee' }),
              },
            },
          },
        ],
      },
    },
    [deadOldCid]: {
      trajectory: { steps: [makeModelStep(0, 10, 300, 50)] },
    },
    [respawnedCid]: {
      trajectory: { steps: [makeModelStep(0, 45, 400, 80)] },
    },
    [parkedCid]: {
      trajectory: {
        steps: [
          makeModelStep(0, 15, 250, 40),
          {
            type: 'CORTEX_STEP_TYPE_GENERIC',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              completedAt: isoAt(18),
              toolCall: { name: 'swarm_wait', argumentsJson: '{"since":5}' },
            },
          },
        ],
      },
    },
    [parentWorkerCid]: {
      trajectory: {
        steps: [
          makeModelStep(0, 12, 200, 30),
          {
            type: 'CORTEX_STEP_TYPE_GENERIC',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              completedAt: isoAt(35),
              toolCall: {
                id: 'sw-kill-helper',
                name: 'swarm',
                argumentsJson: JSON.stringify({ action: 'kill', name: 'helper-bee' }),
              },
            },
          },
        ],
      },
    },
    [killedHelperCid]: {
      trajectory: { steps: [makeModelStep(0, 20, 150, 20)] },
    },
  };

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'ssh-swarm@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [rootCid]: {
            annotations: { title: '' },
            stepCount: 3,
            createdTime: isoAt(0),
            lastModifiedTime: isoAt(30),
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
          [deadOldCid]: {
            stepCount: 1,
            createdTime: isoAt(10),
            lastModifiedTime: isoAt(12),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (dead-bee)' },
            },
          },
          [respawnedCid]: {
            stepCount: 1,
            createdTime: isoAt(40), // Created AFTER kill at t=30 -> must stay alive
            lastModifiedTime: isoAt(46),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (dead-bee)' },
            },
          },
          [parkedCid]: {
            stepCount: 2,
            createdTime: isoAt(14),
            lastModifiedTime: isoAt(18),
            status: 'CASCADE_RUN_STATUS_RUNNING', // Parked on swarm_wait -> must downgrade!
            trajectoryMetadata: {
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (parked-bee)' },
            },
          },
          [parentWorkerCid]: {
            stepCount: 2,
            createdTime: isoAt(11),
            lastModifiedTime: isoAt(35),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (lead-bee)' },
            },
          },
          [killedHelperCid]: {
            stepCount: 1,
            createdTime: isoAt(19),
            lastModifiedTime: isoAt(21),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              parentConversationId: parentWorkerCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (helper-bee)' },
            },
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      if (failParkedFetch && body?.cascadeId === parkedCid) {
        throw new Error('transient SSH RPC timeout');
      }
      return remoteTrajectories[body?.cascadeId] || {};
    }
    return {};
  });

  // Poll 1: Full RPC fetch recovers swarmTitle, killed states, and downgrades parked-bee
  const res1 = await h.executeTelemetryAction(
    { conversationId: rootCid, range: 'today' },
    { endpointId: ep.id }
  );
  assert.equal(res1.status, 200);
  const p1 = JSON.parse(res1.body);
  assert.equal(p1.activeConversation.swarmTitle, 'Remote GPU Swarm Audit');
  assert.equal(p1.activeConversation.title, 'Remote GPU Swarm Audit');
  assert.equal(p1.runningConversations.length, 0);

  const byCid = new Map(p1.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(byCid.get(deadOldCid)?.swarmState, 'killed');
  assert.equal(byCid.get(respawnedCid)?.swarmState, 'waiting');
  assert.equal(byCid.get(parkedCid)?.swarmState, 'waiting');
  assert.equal(byCid.get(parkedCid)?.isRunning, false);
  assert.equal(byCid.get(killedHelperCid)?.swarmState, 'killed');

  // Poll 2: Transient RPC failure on parked-bee with unchanged signature MUST NOT flicker it back to RUNNING
  failParkedFetch = true;
  const res2 = await h.executeTelemetryAction(
    { conversationId: rootCid, range: 'today' },
    { endpointId: ep.id }
  );
  assert.equal(res2.status, 200);
  const p2 = JSON.parse(res2.body);
  assert.equal(p2.runningConversations.length, 0);
  const byCid2 = new Map(p2.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(byCid2.get(parkedCid)?.swarmState, 'waiting');
  assert.equal(byCid2.get(parkedCid)?.isRunning, false);
  assert.equal(byCid2.get(deadOldCid)?.swarmState, 'killed');

  // Poll 3: Fast scope=conversation preserves RPC-derived swarmTitle & killed states
  const convRes = await h.executeTelemetryAction(
    { scope: 'conversation', conversationId: rootCid, range: 'today' },
    { endpointId: ep.id }
  );
  const convPayload = JSON.parse(convRes.body);
  assert.equal(convPayload.scope, 'conversation');
  assert.equal(convPayload.activeConversation.swarmTitle, 'Remote GPU Swarm Audit');
  const byCid3 = new Map(convPayload.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(byCid3.get(deadOldCid)?.swarmState, 'killed');
  assert.equal(byCid3.get(killedHelperCid)?.swarmState, 'killed');
});

test('extractSwarmMetaFromSteps guards prototype keys, non-string args, pending/waiting calls, and ID-less failed calls', async () => {
  const { isDeepStrictEqual } = await import('node:util');
  const { extractSwarmMetaFromSteps } = await import('../backend/metrics/activity.mjs');

  const t1 = '2026-11-20T11:00:00Z';
  const t2 = '2026-11-20T11:01:00Z';
  const t3 = '2026-11-20T11:02:00Z';
  const meta = extractSwarmMetaFromSteps([
    // Non-string malformed fields must be ignored (never coerced to '[object Object]')
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t1,
        toolCall: {
          id: 'bad-args-1',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'title', title: { bad: 1 } }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t1,
        toolCall: {
          id: 'bad-args-2',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: ['not-a-string'] }),
        },
      },
    },
    // Pending / waiting execution steps (both with ID and without ID) must NOT be applied
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: t1 },
      plannerResponse: {
        toolCalls: [
          {
            id: 'pending-id',
            name: 'swarm',
            argumentsJson: JSON.stringify({ action: 'kill', name: 'still-running' }),
          },
          {
            name: 'swarm',
            argumentsJson: JSON.stringify({ action: 'kill', name: 'idless-failed' }),
          },
          {
            name: 'swarm',
            argumentsJson: JSON.stringify({ action: 'title', title: 'Pending Title' }),
          },
        ],
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_WAITING',
      metadata: {
        createdAt: t2,
        toolCall: {
          id: 'pending-id',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: 'still-running' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: {
        createdAt: t2,
        toolCall: {
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: 'idless-failed' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      metadata: {
        createdAt: t2,
        toolCall: {
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'title', title: 'Pending Title' }),
        },
      },
    },
    // Prototype-colliding member names ('constructor', 'toString', '__proto__') must work safely
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t3,
        toolCall: {
          id: 'proto-1',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: 'constructor' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t3,
        toolCall: {
          id: 'proto-2',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: 'toString' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t3,
        toolCall: {
          id: 'proto-3',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: '__proto__' }),
        },
      },
    },
  ]);

  assert.ok(meta);
  assert.equal(meta.title, undefined);
  assert.equal(Object.getPrototypeOf(meta.killedMembers), Object.prototype);
  assert.equal(meta.killedMembers.constructor, Date.parse(t3));
  assert.equal(meta.killedMembers.tostring, Date.parse(t3));
  assert.equal(Object.getOwnPropertyDescriptor(meta.killedMembers, '__proto__')?.value, Date.parse(t3));
  assert.equal(meta.killedMembers['still-running'], undefined);
  assert.equal(meta.killedMembers['idless-failed'], undefined);
  // JSON round-trip preserves exact structural equality (no NaN -> null corruption)
  const roundTripped = JSON.parse(JSON.stringify(meta));
  assert.equal(isDeepStrictEqual(meta, roundTripped), true);
});

test('Local Swarm ground truth (members.json killed=false & live transcript.jsonl wakeup) takes precedence over RPC/cache fallbacks', async () => {
  const baseMs = Date.parse('2026-11-20T12:00:00Z');
  const isoAt = (sec) => new Date(baseMs + sec * 1000).toISOString();

  const rootCid = '10101010-1111-4111-8111-111111111111';
  const aliveCid = '20202020-2222-4222-8222-222222222222';
  const wakingCid = '30303030-3333-4333-8333-333333333333';

  const makeModelStep = (idx, sec) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: isoAt(sec),
      completedAt: isoAt(sec + 1),
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M37',
        inputTokens: '200',
        cacheReadTokens: '0',
        outputTokens: '50',
      },
    },
  });

  const h = backendHarness({
    clock: () => baseMs + 120_000,
    userStatus: { email: 'local-swarm@example.com' },
    diskDirs: { '/test-home/.gemini/antigravity/brain': [rootCid] },
    swarmMembers: {
      [rootCid]: {
        title: 'Local Manifest Title',
        members: {
          'reused-bee': {
            conversation_id: aliveCid,
            role: 'Swarm Worker (reused-bee)',
            killed: false,
          },
          'waking-bee': {
            conversation_id: wakingCid,
            role: 'Swarm Worker (waking-bee)',
            killed: false,
          },
        },
      },
    },
    summaries: {
      [rootCid]: {
        stepCount: 2,
        createdTime: isoAt(0),
        lastModifiedTime: isoAt(30),
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
      [aliveCid]: {
        stepCount: 1,
        // Intentionally omit createdTime & use earlier step time to test mEntry.killed=false precedence
        lastModifiedTime: isoAt(10),
        status: 'CASCADE_RUN_STATUS_IDLE',
        trajectoryMetadata: {
          parentConversationId: rootCid,
          subagentSpec: { typeName: 'worker', role: 'Swarm Worker (reused-bee)' },
        },
      },
      [wakingCid]: {
        stepCount: 2,
        createdTime: isoAt(12),
        lastModifiedTime: isoAt(18),
        status: 'CASCADE_RUN_STATUS_RUNNING',
        trajectoryMetadata: {
          parentConversationId: rootCid,
          subagentSpec: { typeName: 'worker', role: 'Swarm Worker (waking-bee)' },
        },
      },
    },
    trajectories: {
      [rootCid]: {
        trajectory: {
          steps: [
            makeModelStep(0, 1),
            {
              type: 'CORTEX_STEP_TYPE_GENERIC',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                completedAt: isoAt(30),
                toolCall: {
                  id: 'kill-reused',
                  name: 'swarm',
                  argumentsJson: JSON.stringify({ action: 'kill', name: 'reused-bee' }),
                },
              },
            },
          ],
        },
      },
      [aliveCid]: { trajectory: { steps: [makeModelStep(0, 5)] } },
      [wakingCid]: {
        trajectory: {
          steps: [
            makeModelStep(0, 15),
            {
              type: 'CORTEX_STEP_TYPE_GENERIC',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                completedAt: isoAt(18),
                toolCall: { name: 'swarm_wait', argumentsJson: '{"since":1}' },
              },
            },
          ],
        },
      },
    },
    transcripts: {},
  });

  // Poll 1: wakingCid is parked on swarm_wait; aliveCid has mEntry.killed=false despite RPC kill
  const p1 = await h.buildTelemetryPayloadInternal(rootCid, false, { range: 'today' });
  const byCid1 = new Map(p1.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(p1.activeConversation.swarmTitle, 'Local Manifest Title');
  assert.equal(byCid1.get(aliveCid)?.swarmState, 'waiting');
  assert.equal(byCid1.get(wakingCid)?.swarmState, 'waiting');
  assert.equal(byCid1.get(wakingCid)?.isRunning, false);

  // Poll 2: Simulate wakingCid RPC failing (enters cooldown / skips fetch) WHILE local transcript.jsonl records a wakeup!
  h.state.trajectories[wakingCid] = new Error('transient local RPC stall');
  h.state.transcripts[wakingCid] = [
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      content: '[swarm] new board message #9',
      created_at: isoAt(60),
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      tool_calls: [{ name: 'read_file', argumentsJson: '{"Path":"main.mjs"}' }],
      created_at: isoAt(61),
    },
  ];
  h.state.transcriptMtimeMs = 2;

  const p2 = await h.buildTelemetryPayloadInternal(rootCid, false, { range: 'today' });
  const byCid2 = new Map(p2.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(byCid2.get(wakingCid)?.isRunning, true);
  assert.equal(byCid2.get(wakingCid)?.swarmState, 'working');
});

test('remote endpoint caps background history fetches per poll, prioritizes active/selected sessions, records completion-time cooldowns, and trips timeout breaker', async () => {
  let now = Date.UTC(2026, 10, 22, 12, 0, 0);
  const h = backendHarness({ clock: () => now });
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:41999',
    hostLabel: 'slow-ssh-host',
    stableHostKey: 'slow-ssh-host',
  });

  const isoAt = (sec) => new Date(Date.UTC(2026, 10, 22, 11, 0, sec)).toISOString();
  const makeStep = (sec) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: isoAt(sec),
      completedAt: isoAt(sec + 2),
      generatorModel: 'gemini-4-carbon-high',
      modelUsage: {
        model: 'gemini-4-carbon-high',
        inputTokens: '100',
        outputTokens: '50',
      },
    },
  });

  const selectedCid = '11111111-1111-4111-8111-000000000001';
  const runningCid = '11111111-1111-4111-8111-000000000002';
  const hist1 = '11111111-1111-4111-8111-000000000003';
  const hist2 = '11111111-1111-4111-8111-000000000004';
  const hist3 = '11111111-1111-4111-8111-000000000005';
  const hist4 = '11111111-1111-4111-8111-000000000006';

  const fetchedPerPoll = [];
  let currentPollFetches = [];
  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [selectedCid]: { stepCount: 1, createdTime: isoAt(10), lastModifiedTime: isoAt(10), status: 'CASCADE_RUN_STATUS_IDLE' },
          [runningCid]: { stepCount: 1, createdTime: isoAt(20), lastModifiedTime: isoAt(20), status: 'CASCADE_RUN_STATUS_RUNNING' },
          [hist1]: { stepCount: 1, createdTime: isoAt(60), lastModifiedTime: isoAt(60), status: 'CASCADE_RUN_STATUS_IDLE' },
          [hist2]: { stepCount: 1, createdTime: isoAt(50), lastModifiedTime: isoAt(50), status: 'CASCADE_RUN_STATUS_IDLE' },
          [hist3]: { stepCount: 1, createdTime: isoAt(40), lastModifiedTime: isoAt(40), status: 'CASCADE_RUN_STATUS_IDLE' },
          [hist4]: { stepCount: 1, createdTime: isoAt(30), lastModifiedTime: isoAt(30), status: 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      currentPollFetches.push(body?.cascadeId);
      return { trajectory: { steps: [makeStep(1)] } };
    }
    return {};
  });

  // Poll 1: Must fetch selectedCid + runningCid + at most 2 background history items (hist1, hist2)
  currentPollFetches = [];
  await h.executeTelemetryAction({ conversationId: selectedCid, range: 'today' }, { endpointId: ep.id });
  fetchedPerPoll.push([...currentPollFetches]);
  assert.ok(fetchedPerPoll[0].includes(selectedCid));
  assert.ok(fetchedPerPoll[0].includes(runningCid));
  assert.ok(fetchedPerPoll[0].includes(hist1));
  assert.ok(fetchedPerPoll[0].includes(hist2));
  assert.equal(fetchedPerPoll[0].includes(hist3), false, 'hist3 must be deferred to a later poll');
  assert.equal(fetchedPerPoll[0].includes(hist4), false, 'hist4 must be deferred to a later poll');

  // Poll 2: Backfills remaining hist3, hist4 (plus runningCid because it is RUNNING)
  currentPollFetches = [];
  now += 5_000;
  await h.executeTelemetryAction({ conversationId: selectedCid, range: 'today' }, { endpointId: ep.id });
  assert.ok(currentPollFetches.includes(hist3));
  assert.ok(currentPollFetches.includes(hist4));
  assert.equal(currentPollFetches.includes(hist1), false, 'cached hist1 must not be re-fetched');

  // Part 2: Consecutive timeout breaker + completion-time cooldown + 404 long cooldown
  const ep2 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:42000',
    hostLabel: 'timeout-ssh-host',
    stableHostKey: 'timeout-ssh-host',
  });
  const t1 = '22222222-2222-4222-8222-000000000001';
  const t2 = '22222222-2222-4222-8222-000000000002';
  const t3 = '22222222-2222-4222-8222-000000000003';
  const missingCid = '22222222-2222-4222-8222-000000000004';
  const calls2 = [];

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [t1]: { stepCount: 1, createdTime: isoAt(90), lastModifiedTime: isoAt(90), status: 'CASCADE_RUN_STATUS_IDLE' },
          [t2]: { stepCount: 1, createdTime: isoAt(80), lastModifiedTime: isoAt(80), status: 'CASCADE_RUN_STATUS_IDLE' },
          [t3]: { stepCount: 1, createdTime: isoAt(70), lastModifiedTime: isoAt(70), status: 'CASCADE_RUN_STATUS_IDLE' },
          [missingCid]: { stepCount: 1, createdTime: isoAt(60), lastModifiedTime: isoAt(60), status: 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      const cid = body?.cascadeId;
      calls2.push(cid);
      if (cid === missingCid) {
        throw new Error('RPC GetCascadeTrajectory failed (404): not_found');
      }
      // Simulate slow remote RPC advancing the clock by 8s per attempt (within 18s poll budget)
      now += 8_000;
      throw new Error('signal timed out');
    }
    return {};
  });

  // Poll A: t1 (selected, isReq=true -> 30s cooldown, completes at T+8s) and
  // t2 (background -> 15m cooldown, completes at T+16s) both time out ->
  // trips 2-consecutive-timeout breaker, so t3 is NOT attempted.
  await h.executeTelemetryAction({ conversationId: t1, range: 'today' }, { endpointId: ep2.id });
  assert.deepEqual(calls2, [t1, t2]);

  // Poll B (+16s after Poll A finished -> T+32s): if failedAt had wrongly used nowPollMs (T+0),
  // t1's 30s active cooldown would ALREADY be expired (32s >= 30s); with completion-time Date.now()
  // (T+8s), t1 is only 24s old and stays suppressed alongside t2 while t3 + missingCid run.
  calls2.length = 0;
  now += 16_000;
  await h.executeTelemetryAction({ conversationId: t3, range: 'today' }, { endpointId: ep2.id });
  assert.equal(calls2.includes(t1), false, 't1 completion-time 30s cooldown must still hold at T+32s');
  assert.equal(calls2.includes(t2), false, 't2 must stay in 15m remote timeout cooldown');
  assert.ok(calls2.includes(t3), 'selected t3 must be attempted');
  assert.ok(calls2.includes(missingCid), 'missingCid must be attempted after non-timeout or single timeout');

  // Ensure missingCid hits 404 once if deferred by breaker above
  if (!calls2.includes(missingCid)) {
    calls2.length = 0;
    now += 5_000;
    await h.executeTelemetryAction({ conversationId: missingCid, range: 'today' }, { endpointId: ep2.id });
    assert.ok(calls2.includes(missingCid));
  }

  // Poll C (+10 min later): t2 STILL in 15m timeout cooldown, missingCid STILL in 30m 404 cooldown
  calls2.length = 0;
  now += 10 * 60_000;
  await h.executeTelemetryAction({ conversationId: missingCid, range: 'today' }, { endpointId: ep2.id });
  assert.equal(calls2.includes(t2), false, 't2 must remain in 15m remote timeout cooldown');
  assert.equal(calls2.includes(missingCid), false, '404 missingCid must remain in 30m cooldown');

  // Poll D (+10 more min -> 20m since 404): missingCid STILL in 30m 404 cooldown
  calls2.length = 0;
  now += 10 * 60_000;
  await h.executeTelemetryAction({ conversationId: missingCid, range: 'today' }, { endpointId: ep2.id });
  assert.equal(calls2.includes(missingCid), false, '404 missingCid must stay in 30m cooldown after 20m');
});

test('remote RPC enforces single Tier-1->Tier-2 deadline, clamps per-poll trajectory budget, recognizes ETIMEDOUT, and caps Stage 2/3 background fetches', async () => {
  const { callLsRpc } = await import('../backend/upstream/rpc.mjs');
  const { setRemoteWindowRpcInvoker, shouldRemoteEndpointPreferTier2 } = await import(
    '../backend/upstream/endpoints.mjs'
  );

  // 1. Tier-1 timeout consuming the full deadline must NOT double-wait in Tier-2;
  //    fast Tier-1 failure falls back to Tier-2 with remaining deadline only.
  const origDateNow = Date.now;
  const origFetch = globalThis.fetch;
  let fakeNow = Date.UTC(2026, 10, 23, 8, 0, 0);
  Date.now = () => fakeNow;
  const tier2Calls = [];
  setRemoteWindowRpcInvoker(async (_ep, method, _body, timeoutMs) => {
    tier2Calls.push({ method, timeoutMs });
    return { trajectory: { steps: [] } };
  });

  try {
    const epSlowTier1 = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:43101',
      baseUrl: 'http://127.0.0.1:43101',
      csrfToken: 'tok-slow',
      hostLabel: 'tier1-timeout-host',
      stableHostKey: 'tier1-timeout-host',
    });
    globalThis.fetch = async () => {
      fakeNow += 12_000;
      throw new Error('connect ETIMEDOUT 127.0.0.1:43101');
    };
    await assert.rejects(
      () => callLsRpc('GetCascadeTrajectory', { cascadeId: 'cid-1' }, 12_000, epSlowTier1),
      /ETIMEDOUT/
    );
    assert.equal(tier2Calls.length, 0, 'exhausted Tier-1 deadline must skip Tier-2 double-wait');
    assert.equal(shouldRemoteEndpointPreferTier2(epSlowTier1), true, 'endpoint switches to Tier-2 for subsequent calls');

    // Subsequent call on same endpoint goes straight to Tier-2 with full 12s budget
    await callLsRpc('GetCascadeTrajectory', { cascadeId: 'cid-1' }, 12_000, epSlowTier1);
    assert.equal(tier2Calls.length, 1);
    assert.equal(tier2Calls[0].timeoutMs, 12_000);

    // Fast Tier-1 transport failure (200ms) falls back to Tier-2 with reduced remaining timeout
    tier2Calls.length = 0;
    const epFastFail = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:43102',
      baseUrl: 'http://127.0.0.1:43102',
      csrfToken: 'tok-fast',
      hostLabel: 'tier1-fastfail-host',
      stableHostKey: 'tier1-fastfail-host',
    });
    globalThis.fetch = async () => {
      fakeNow += 200;
      throw new Error('ECONNREFUSED');
    };
    await callLsRpc('GetCascadeTrajectory', { cascadeId: 'cid-2' }, 12_000, epFastFail);
    assert.equal(tier2Calls.length, 1);
    assert.equal(tier2Calls[0].timeoutMs, 11_800);
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
    setRemoteWindowRpcInvoker(null);
    clearRemoteEndpointRegistry();
  }

  // 2. Per-poll remote wall-clock budget clamps per-RPC timeoutMs, stops before 30s worker timeout,
  //    and recognizes ETIMEDOUT for breaker counting.
  let now = Date.UTC(2026, 10, 23, 9, 0, 0);
  const h = backendHarness({ clock: () => now });
  const epBudget = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:43103',
    hostLabel: 'budget-ssh-host',
    stableHostKey: 'budget-ssh-host',
  });
  const isoAt = (sec) => new Date(Date.UTC(2026, 10, 23, 8, 0, sec)).toISOString();
  const b1 = '33333333-3333-4333-8333-000000000001';
  const b2 = '33333333-3333-4333-8333-000000000002';
  const b3 = '33333333-3333-4333-8333-000000000003';
  const seenTimeouts = [];

  h.setRemoteWindowRpcInvoker(async (_ep, method, body, timeoutMs) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [b1]: { stepCount: 1, createdTime: isoAt(90), lastModifiedTime: isoAt(90), status: 'CASCADE_RUN_STATUS_RUNNING' },
          [b2]: { stepCount: 1, createdTime: isoAt(80), lastModifiedTime: isoAt(80), status: 'CASCADE_RUN_STATUS_RUNNING' },
          [b3]: { stepCount: 1, createdTime: isoAt(70), lastModifiedTime: isoAt(70), status: 'CASCADE_RUN_STATUS_RUNNING' },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      seenTimeouts.push({ cid: body?.cascadeId, timeoutMs });
      if (body?.cascadeId === b1) {
        now += 10_000;
        throw new Error('connect ETIMEDOUT 127.0.0.1:43103');
      }
      now += 6_000;
      throw new Error('ESOCKETTIMEDOUT');
    }
    return {};
  });

  await h.executeTelemetryAction({ conversationId: b1, range: 'today' }, { endpointId: epBudget.id });
  assert.deepEqual(
    seenTimeouts.map((x) => x.cid),
    [b1, b2],
    'poll stops after 16s elapsed (< 2.5s budget remaining) and ETIMEDOUT breaker'
  );
  assert.equal(seenTimeouts[0].timeoutMs, 12_000, 'first remote trajectory capped at 12s');
  assert.equal(seenTimeouts[1].timeoutMs, 8_000, 'second remote trajectory clamped to remaining 8s budget');

  // 3. Stage 2 (non-selected historical subagents) shares REMOTE_BACKGROUND_FETCH_LIMIT = 2 with Stage 1
  const epSub = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:43104',
    hostLabel: 'subagent-cap-ssh-host',
    stableHostKey: 'subagent-cap-ssh-host',
  });
  const activeSel = '44444444-4444-4444-8444-000000000001';
  const histParent = '44444444-4444-4444-8444-000000000002';
  const subIds = [
    '44444444-4444-4444-8444-000000000011',
    '44444444-4444-4444-8444-000000000012',
    '44444444-4444-4444-8444-000000000013',
    '44444444-4444-4444-8444-000000000014',
    '44444444-4444-4444-8444-000000000015',
  ];
  const makeBasicStep = (sec) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: isoAt(sec),
      completedAt: isoAt(sec + 1),
      generatorModel: 'gemini-4-carbon-high',
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
    },
  });
  const subFetchLog = [];

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [activeSel]: { stepCount: 1, createdTime: isoAt(90), lastModifiedTime: isoAt(90), status: 'CASCADE_RUN_STATUS_IDLE' },
          [histParent]: { stepCount: 6, createdTime: isoAt(80), lastModifiedTime: isoAt(80), status: 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      const cid = body?.cascadeId;
      subFetchLog.push(cid);
      if (cid === histParent) {
        return {
          trajectory: {
            steps: [
              makeBasicStep(1),
              ...subIds.map((sid, idx) => ({
                type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
                status: 'CORTEX_STEP_STATUS_DONE',
                metadata: { createdAt: isoAt(10 + idx) },
                invokeSubagent: {
                  conversationId: sid,
                  subagents: [{ role: `worker-${idx + 1}`, typeName: 'research' }],
                },
              })),
            ],
          },
        };
      }
      return { trajectory: { steps: [makeBasicStep(2)] } };
    }
    return {};
  });

  // Poll 1: activeSel (priority) + histParent (1 background slot in Stage 1) ->
  // Stage 2 has only 1 remaining background slot left, so at most 1 of the 5 historical subagents is fetched!
  await h.executeTelemetryAction({ conversationId: activeSel, range: 'today' }, { endpointId: epSub.id });
  const bgSubFetchedPoll1 = subFetchLog.filter((id) => subIds.includes(id));
  assert.equal(
    bgSubFetchedPoll1.length,
    1,
    `Stage 1 (1 bg) + Stage 2 (${bgSubFetchedPoll1.length} bg) must share the 2-item remote background cap`
  );

  // Poll 2: histParent is now cached, so Stage 2 fetches 2 more background subagents (total 3 of 5)
  subFetchLog.length = 0;
  now += 5_000;
  await h.executeTelemetryAction({ conversationId: activeSel, range: 'today' }, { endpointId: epSub.id });
  const bgSubFetchedPoll2 = subFetchLog.filter((id) => subIds.includes(id));
  assert.equal(bgSubFetchedPoll2.length, 2, 'subsequent poll drains 2 more historical subagents');
});

test('in-window GetCascadeTrajectory projection, >1MB chunked CDP transport, and remote incremental stepOffset sync', async (t) => {
  // 1. Verify buildWindowRemoteRpcExpression strips heavy blobs (executorMetadatas/viewFile/codeAction) and chunks >1MB payloads
  const bigBlob = 'A'.repeat(200_000);
  const steps = [];
  for (let i = 0; i < 40; i += 1) {
    if (i % 2 === 0) {
      steps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: {
          response: bigBlob,
          thinkingTokens: 10,
          responseTokens: 40,
          thinkingDuration: '0.5s',
        },
        metadata: {
          createdAt: `2026-12-01T00:00:${String(i).padStart(2, '0')}Z`,
          completedAt: `2026-12-01T00:00:${String(i + 1).padStart(2, '0')}Z`,
          sourceTrajectoryStepInfo: { stepIndex: i },
          modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
        },
      });
    } else {
      steps.push({
        type: 'CORTEX_STEP_TYPE_VIEW_FILE',
        status: 'CORTEX_STEP_STATUS_DONE',
        viewFile: { absolutePathUri: 'file:///tmp/a.txt', content: bigBlob },
        codeAction: { diff: bigBlob },
        metadata: { createdAt: `2026-12-01T00:00:${String(i).padStart(2, '0')}Z` },
      });
    }
  }
  const fakeWindow = {
    location: { origin: 'https://127.0.0.1:39913', host: '127.0.0.1:39913', protocol: 'https:' },
    __APP_CONFIG__: { csrfToken: 'tok-proj' },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        numTotalSteps: steps.length,
        trajectory: {
          cascadeId: 'proj-cid',
          metadata: { createdAt: '2026-12-01T00:00:00Z' },
          executorMetadatas: [{ huge: bigBlob }],
          steps,
          generatorMetadata: [{ stepIndices: [0], chatModel: { model: 'gemini-4-carbon-high', customMetadata: { huge: bigBlob } } }],
        },
      }),
    }),
  };
  const projExpr = buildWindowRemoteRpcExpression('GetCascadeTrajectory', { cascadeId: 'proj-cid' }, 5000, '');
  const projOut = await new Function('window', `return ${projExpr}`)(fakeWindow);
  assert.equal(projOut.ok, true);
  assert.equal(projOut.__chunked, undefined, 'projected 8MB payload shrinks well below 1MB');
  assert.equal(projOut.data.trajectory.executorMetadatas, undefined, 'executorMetadatas stripped');
  assert.equal(projOut.data.trajectory.steps.length, steps.length, 'step array length preserved');
  assert.equal(projOut.data.trajectory.steps[1].viewFile, undefined, 'non-tail viewFile stripped');
  assert.equal(projOut.data.trajectory.steps[0].plannerResponse.response, '1', 'visible text marker preserved without 200KB prose');
  assert.equal(projOut.data.trajectory.generatorMetadata[0].chatModel.customMetadata, undefined, 'customMetadata stripped');

  // Force >1MB slimmed payload via many steps with kept metadata -> returns __chunked descriptor
  const hugeSteps = Array.from({ length: 6000 }, (_, i) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-01T00:00:00Z',
      completedAt: '2026-12-01T00:00:02Z',
      sourceTrajectoryStepInfo: { stepIndex: i },
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
    },
  }));
  fakeWindow.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      numTotalSteps: hugeSteps.length,
      trajectory: { cascadeId: 'huge-cid', steps: hugeSteps, generatorMetadata: [] },
    }),
  });
  const chunkedOut = await new Function('window', `return ${projExpr}`)(fakeWindow);
  assert.equal(chunkedOut.ok, true);
  assert.equal(chunkedOut.__chunked, true, '>1MB projected payload uses __chunked buffer');
  assert.ok(chunkedOut.totalLength > 1_000_000);
  assert.equal(fakeWindow.__agUmCdpReadBuf[chunkedOut.chunkId].length, chunkedOut.totalLength);
  delete fakeWindow.__agUmCdpReadBuf[chunkedOut.chunkId];

  // 2. Verify remote incremental sync uses GetCascadeTrajectorySteps(stepOffset) on subsequent polls
  const h = backendHarness({ userStatus: { email: 'local@example.com' } });
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:43199',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-inc',
    hostLabel: 'inc-ssh-host',
    stableHostKey: 'inc-ssh-host',
  });
  const cid = '55555555-5555-4555-8555-000000000001';
  const makeRemoteStep = (idx) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: new Date(Date.parse('2026-12-01T00:00:00Z') + idx * 2000).toISOString(),
      completedAt: new Date(Date.parse('2026-12-01T00:00:00Z') + idx * 2000 + 1000).toISOString(),
      generatorModel: 'gemini-4-carbon-high',
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
    },
  });
  const allSteps = Array.from({ length: 70 }, (_, i) => makeRemoteStep(i));
  const rpcCalls = [];
  let summaryStepCount = 70;
  let summaryLastMod = '2026-12-01T00:05:00Z';

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    rpcCalls.push({ method, body });
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [cid]: {
            stepCount: summaryStepCount,
            createdTime: '2026-12-01T00:00:00Z',
            lastModifiedTime: summaryLastMod,
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      return {
        numTotalSteps: allSteps.length,
        trajectory: { cascadeId: cid, steps: allSteps, generatorMetadata: [] },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      const off = Number(body?.stepOffset || 0);
      return { steps: allSteps.slice(off) };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      return { generatorMetadata: [] };
    }
    return {};
  });

  // Poll 1: full GetCascadeTrajectory populates remoteIncrementalCursorMap
  const p1Res = await h.executeTelemetryAction({ conversationId: cid, range: 'today' }, { endpointId: ep.id });
  const p1 = JSON.parse(p1Res.body);
  assert.equal(p1.activeConversation.recentSteps.length, 70);
  assert.equal(rpcCalls.filter((c) => c.method === 'GetCascadeTrajectory').length, 1);

  // Poll 2: append 2 new steps -> must use GetCascadeTrajectorySteps(stepOffset) without calling full GetCascadeTrajectory!
  allSteps.push(makeRemoteStep(70), makeRemoteStep(71));
  summaryStepCount = 72;
  summaryLastMod = '2026-12-01T00:06:00Z';
  rpcCalls.length = 0;

  const p2Res = await h.executeTelemetryAction({ conversationId: cid, range: 'today' }, { endpointId: ep.id });
  const p2 = JSON.parse(p2Res.body);
  assert.equal(p2.activeConversation.recentSteps.length, 72);
  assert.equal(rpcCalls.filter((c) => c.method === 'GetCascadeTrajectory').length, 0, 'incremental poll skips full GetCascadeTrajectory');
  const incCall = rpcCalls.find((c) => c.method === 'GetCascadeTrajectorySteps');
  assert.ok(incCall && incCall.body.stepOffset >= 65, 'incremental poll requests only tail via stepOffset');
});

test('HTTPS Remote SSH starts in CDP mode without blocked HTTP fetch, chunks >1MB injection scripts with CSP fallback, backs off failed targets, and fails fast on WS close', async () => {
  const { callSidecarApi } = await import('../src/core/httpClient.js');

  // 1. httpClient must skip doomed http://127.0.0.1:<port> fetch on HTTPS Remote SSH windows
  const prevWindow = globalThis.window;
  let httpFetchCalls = 0;
  const sshHttpsBridge = {
    port: 12742,
    token: 'tok-ssh-https',
    [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-gpu4-deadbeef',
    isRemoteEndpoint: true,
    // Even if transportMode is unset or 'http', HTTPS + isRemoteEndpoint must go straight to CDP
    transportMode: 'http',
    rpcQueue: [],
    rpcPending: new Map(),
  };
  globalThis.window = {
    location: { protocol: 'https:', origin: 'https://127.0.0.1:39913' },
    [WINDOW_BRIDGE_KEY]: sshHttpsBridge,
    fetch: async () => {
      httpFetchCalls += 1;
      throw new TypeError('Blocked by SSH sandbox');
    },
  };
  try {
    const reqPromise = callSidecarApi('/api/telemetry?range=today', {
      abortKey: 'test-https-ssh-direct-cdp',
      cdpTimeoutMs: 500,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(httpFetchCalls, 0, 'Must never send blocked http://127.0.0.1 request from HTTPS Remote SSH window');
    assert.equal(sshHttpsBridge.transportMode, 'cdp');
    assert.equal(sshHttpsBridge.rpcQueue.length, 1);
    const queued = sshHttpsBridge.rpcQueue.shift();
    sshHttpsBridge.rpcPending.get(queued.id)?.resolve?.({ ok: true, via: 'cdp' });
    const out = await reqPromise;
    assert.equal(out.via, 'cdp');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }

  // 2. Chunked >1MB injection, CSP eval fallback, per-target backoff, and WS close fail-fast
  clearRemoteEndpointRegistry();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ssh-chunk-inject-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');

  const sshWinObj = {
    location: new URL('https://127.0.0.1:39913/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
    __APP_CONFIG__: { isRemoteControl: true, sshHost: 'gpu4' },
    URL,
    setTimeout,
    clearTimeout,
  };
  sshWinObj.window = sshWinObj;
  sshWinObj.globalThis = sshWinObj;

  const badWinObj = {
    location: new URL('https://127.0.0.1:39914/c/cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
    __APP_CONFIG__: { isRemoteControl: true, sshHost: 'gpu4-broken' },
    URL,
    setTimeout,
    clearTimeout,
  };
  badWinObj.window = badWinObj;
  badWinObj.globalThis = badWinObj;

  const windowContexts = new Map([
    ['win-ssh-big', vm.createContext(sshWinObj)],
    ['win-ssh-bad', vm.createContext(badWinObj)],
  ]);

  let simulateCspBlockEval = false;
  let forceCloseBadWs = false;
  const evalHistory = [];

  class MockChunkInjectWebSocket {
    constructor(url) {
      this.url = url;
      this.targetId = url.split('/').pop();
      this.listeners = new Map();
      queueMicrotask(() => {
        if (this.targetId === 'win-ssh-bad' && forceCloseBadWs) {
          this._emit('close', {});
          return;
        }
        this._emit('open', {});
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method !== 'Runtime.evaluate') return;
      const expr = String(msg.params.expression || '');
      evalHistory.push({ targetId: this.targetId, len: expr.length, isChunkBuf: expr.includes('__agUmInjectBuf') });
      if (this.targetId === 'win-ssh-big' && simulateCspBlockEval && expr.includes('(0, eval)(code)')) {
        queueMicrotask(() =>
          this._emit('message', {
            data: JSON.stringify({
              id: msg.id,
              result: {
                exceptionDetails: {
                  text: 'Uncaught EvalError: Refused to evaluate a string as JavaScript because unsafe-eval is not allowed by Content Security Policy',
                },
              },
            }),
          })
        );
        return;
      }
      if (this.targetId === 'win-ssh-bad' && (expr.includes('__agUmInjectBuf') || expr.length > 500_000)) {
        // Simulate failed/blank mount where ensureAlive returns false
        queueMicrotask(() =>
          this._emit('message', {
            data: JSON.stringify({
              id: msg.id,
              result: { result: { value: { alive: false, dockKind: '', visible: false } } },
            }),
          })
        );
        return;
      }
      const ctx = windowContexts.get(this.targetId);
      const value = vm.runInContext(expr, ctx);
      Promise.resolve(value).then((result) =>
        this._emit('message', {
          data: JSON.stringify({ id: msg.id, result: { result: { value: result } } }),
        })
      );
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpHttpServer = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/mock' }));
      return;
    }
    if (req.url === '/json/list') {
      const cdpPort = cdpHttpServer.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'win-ssh-big',
            type: 'page',
            url: 'https://127.0.0.1:39913/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win-ssh-big`,
          },
          {
            id: 'win-ssh-bad',
            type: 'page',
            url: 'https://127.0.0.1:39914/c/cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win-ssh-bad`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => cdpHttpServer.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${cdpHttpServer.address().port}\n/devtools/browser/mock`, 'utf8');

  // >1.1MB mock bundle to trigger chunked injection path
  const bigMockAppJs = `(() => {
    const pad = ${JSON.stringify('x'.repeat(1_150_000))};
    void pad;
    const br = window.__AGUsageMonitorBridge;
    window.__AGUsageMonitorOverlay = {
      bundleVersion: br.bundleVersion,
      ensureAlive: () => true,
      getDockKind: () => 'flow',
      getMountMode: () => br.mountMode,
      updateBridge: (next) => Object.assign(window.__AGUsageMonitorBridge, next),
      dispose: () => {},
    };
  })();`;

  const controller = createWindowBridgeController({
    handleApiRequest: async (_p, _m, _d, ctx) => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ endpoint: { id: ctx?.endpointId || LOCAL_ENDPOINT_ID } }),
    }),
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : bigMockAppJs),
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
    getBundleVersionFn: () => 'v-chunk-1',
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
    cdpTimeoutMs: 5000,
    WebSocketImpl: MockChunkInjectWebSocket,
    getLocalHubPortsFn: () => ({
      allPorts: new Set([61000]),
      httpPorts: new Set([61000]),
      httpsPorts: new Set(),
      csrfTokens: new Set(),
    }),
  });

  try {
    // Pass 1: win-ssh-big injects via chunks and gets transportMode='cdp'; win-ssh-bad fails & enters backoff
    const sync1 = await controller.syncAllWindows();
    assert.equal(sync1.ok, true);
    assert.equal(sync1.injected, 1);
    assert.equal(sshWinObj[WINDOW_BRIDGE_KEY].transportMode, 'cdp', 'HTTPS Remote SSH initializes directly in cdp mode');
    assert.equal(sshWinObj.__agUmInjectBuf, undefined, 'Inject chunk buffer cleaned up after eval');
    assert.ok(
      evalHistory.some((e) => e.targetId === 'win-ssh-big' && e.isChunkBuf),
      '>1MB injectionScript uses chunked __agUmInjectBuf transport'
    );

    // Pass 2 (immediate next tick): win-ssh-bad must be skipped due to backoff (ZERO >1MB re-injections!)
    const beforeCount = evalHistory.filter((e) => e.targetId === 'win-ssh-bad' && e.isChunkBuf).length;
    await controller.syncAllWindows();
    const afterCount = evalHistory.filter((e) => e.targetId === 'win-ssh-bad' && e.isChunkBuf).length;
    assert.equal(afterCount, beforeCount, 'Failed target stays in backoff cooldown instead of re-injecting every tick');

    // Pass 3: forceReinject with simulated CSP blocking eval -> falls back to direct Runtime.evaluate
    simulateCspBlockEval = true;
    evalHistory.length = 0;
    const syncCsp = await controller.syncAllWindows({ forceReinject: true });
    assert.equal(syncCsp.ok, true);
    assert.equal(syncCsp.injected, 1);
    assert.ok(
      evalHistory.some((e) => e.targetId === 'win-ssh-big' && !e.isChunkBuf && e.len > 1_000_000),
      'CSP EvalError triggers transparent fallback to direct Runtime.evaluate'
    );

    // Pass 4: evaluateOnTarget fails fast on clean WebSocket close (far below 5000ms cdpTimeoutMs)
    forceCloseBadWs = true;
    const t0 = Date.now();
    await controller.syncAllWindows();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `Expected fast fail on WS close, took ${elapsed}ms`);
  } finally {
    await controller.stop();
    clearRemoteEndpointRegistry();
    cdpHttpServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WindowOverlayShell keeps CDP transport on HTTPS Remote SSH updateBridge, skips layout reflow on synced ensureAlive, and bridge slows polling when CDP targets are hidden', async () => {
  // 1. Verify compiled WindowOverlayShell updateBridge preserves 'cdp' on HTTPS Remote SSH
  //    and ensureAlive() avoids forced layout reflow when dock placement is already synced
  const { createMockDom } = await import('./mock-dom.mjs');
  const appJs = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const { document } = createMockDom();
  const titlebar = document.createElement('div');
  titlebar.className = 'flex items-center @container/titlebar';
  const rightSlot = document.createElement('div');
  rightSlot.className = 'flex items-center gap-1';
  titlebar.appendChild(rightSlot);
  document.body.appendChild(titlebar);

  let rectReads = 0;
  const origGetRect = titlebar.getBoundingClientRect?.bind(titlebar);
  titlebar.getBoundingClientRect = () => {
    rectReads += 1;
    return origGetRect ? origGetRect() : { left: 0, top: 0, right: 1200, bottom: 38, width: 1200, height: 38 };
  };

  let fetchCalls = 0;
  const mockWin = {
    document,
    location: new URL('https://127.0.0.1:39913/c/dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
    innerWidth: 1280,
    innerHeight: 800,
    navigator: { platform: 'Win32' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({
      display: 'flex',
      visibility: 'visible',
      opacity: '1',
      getPropertyValue: () => '',
    }),
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
    fetch: async () => {
      fetchCalls += 1;
      throw new TypeError('Should never call HTTP fetch on HTTPS Remote SSH');
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    ShadowRoot: function ShadowRoot() {},
    HTMLElement: document.body.constructor,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    CSS: { supports: () => true },
    URL,
    URLSearchParams,
    setTimeout: (fn, ms) => {
      const id = setTimeout(fn, ms);
      id.unref?.();
      return id;
    },
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    queueMicrotask,
    performance: { now: () => Date.now() },
    [WINDOW_BRIDGE_KEY]: {
      port: 12742,
      token: 'a'.repeat(64),
      bundleVersion: 'v-shell-cdp',
      mountMode: 'dual',
      transportMode: 'cdp',
      [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-gpu4-1234',
      isRemoteEndpoint: true,
      endpointLabel: 'gpu4',
      stylesCss: '',
    },
  };
  mockWin.window = mockWin;
  mockWin.globalThis = mockWin;
  mockWin.self = mockWin;
  document.defaultView = mockWin;

  const ctx = vm.createContext(mockWin);
  vm.runInContext(appJs, ctx);
  const ov = mockWin[WINDOW_OVERLAY_KEY];
  assert.ok(ov, 'WindowOverlayShell mounted in HTTPS Remote SSH VM');
  try {
    // Heartbeat ensureAlive() when already synced skips ensureCapsuleDocked() / updateResponsiveLayout()
    // (only resolveRuntimeDockTarget checks titlebar visibility once per call, avoiding extra layout reflows)
    const beforeReads = rectReads;
    assert.equal(ov.ensureAlive(), true);
    assert.equal(ov.ensureAlive(), true);
    assert.ok(
      rectReads - beforeReads <= 2,
      `Synced ensureAlive() should skip full updateResponsiveLayout reflows (got ${rectReads - beforeReads} reads for 2 calls)`
    );

    // updateBridge with new port/token on HTTPS Remote SSH must keep transportMode='cdp' and make 0 HTTP calls
    ov.updateBridge({
      port: 14840,
      token: 'b'.repeat(64),
      [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-gpu4-1234',
      isRemoteEndpoint: true,
      endpointLabel: 'gpu4',
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mockWin[WINDOW_BRIDGE_KEY].transportMode, 'cdp', 'HTTPS Remote SSH updateBridge preserves cdp mode');
    assert.equal(fetchCalls, 0, 'No blocked HTTP requests fired after updateBridge');
  } finally {
    ov.dispose();
  }

  // 2. Verify adaptive CDP polling slows down when CDP targets are hidden vs fast burst when active
  clearRemoteEndpointRegistry();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ssh-adapt-poll-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  let targetVisible = false;
  let probeCount = 0;

  class MockHiddenCdpWs {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const expr = String(msg.params?.expression || '');
      let value = null;
      if (expr.includes('appConfig')) {
        value = {
          origin: 'https://127.0.0.1:39913',
          title: 'gpu4',
          csrfToken: '',
          observedCsrfToken: '',
          hostTheme: null,
          appConfig: { isRemoteControl: true, sshHost: 'gpu4' },
        };
      } else {
        probeCount += 1;
        value = {
          alive: true,
          dockKind: 'flow',
          clientMountMode: 'dual',
          visible: targetVisible,
          bundleVersion: 'v-adapt-1',
          bridgePort: 12742,
          hasToken: true,
          transportMode: 'cdp',
          isVsCodeHost: false,
          forceTopbarMode: false,
          endpointId: 'remote:ssh-gpu4-deadbeef',
          endpointLabel: 'gpu4',
          hostRouteCascadeId: '',
          routeCascadeId: '',
          rpcBatch: [],
        };
      }
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({ id: msg.id, result: { result: { value } } }),
        })
      );
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpHttpServer = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/mock' }));
      return;
    }
    if (req.url === '/json/list') {
      const cdpPort = cdpHttpServer.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'win-ssh-hidden',
            type: 'page',
            url: 'https://127.0.0.1:39913/c/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win-ssh-hidden`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => cdpHttpServer.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${cdpHttpServer.address().port}\n/devtools/browser/mock`, 'utf8');

  const ctrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, contentType: 'application/json', body: '{}' }),
    readAssetFn: async () => '',
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
    getBundleVersionFn: () => 'v-adapt-1',
    pollIntervalMs: 350,
    fastPollIntervalMs: 40,
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
    WebSocketImpl: MockHiddenCdpWs,
    getLocalHubPortsFn: () => ({
      allPorts: new Set([61000]),
      httpPorts: new Set([61000]),
      httpsPorts: new Set(),
      csrfTokens: new Set(),
    }),
  });
  try {
    ctrl.start();
    // Wait ~420ms: initialTimer (120ms) runs 1 sync; since targetVisible=false, next poll waits 350ms (NOT 40ms!)
    await new Promise((r) => setTimeout(r, 360));
    assert.ok(probeCount <= 2, `Hidden CDP target must poll at pollIntervalMs (350ms), not 40ms; got ${probeCount} probes`);
  } finally {
    await ctrl.stop();
    clearRemoteEndpointRegistry();
    cdpHttpServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Desktop Remote-SSH resolves stableHostKey from ssh_windows.json (single & multi-host bounds) for persistent remote_caches, and zero-copy CDP relay delivers valid JSON', async () => {
  // 1. Single-host ssh_windows.json gives stableHostKey even when __APP_CONFIG__ omits sshHost (Antigravity 2.37+)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ssh-windows-meta-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  fs.writeFileSync(
    path.join(tmpDir, 'ssh_windows.json'),
    JSON.stringify({
      version: 1,
      windows: [{ host: 'gpu4', bounds: { x: 187, y: 30, width: 1510, height: 1156 } }],
    }),
    'utf8'
  );
  try {
    const loaded = readDesktopSshWindowsMetadata([portFile]);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].host, 'gpu4');

    const cls = classifyWindowTargetEndpoint({
      target: { url: 'https://127.0.0.1:39913/c/11111111-1111-4111-8111-111111111111' },
      probedInfo: { origin: 'https://127.0.0.1:39913', appConfig: null, title: 'Antigravity' },
      localHubInfo: { allPorts: new Set([2802]), httpsPorts: new Set([2802]), csrfTokens: new Set() },
      confirmedLocalPorts: new Set([2802]),
      desktopSshWindows: loaded,
    });
    assert.equal(cls.isRemote, true);
    assert.equal(cls.stableHostKey, 'gpu4');
    assert.equal(cls.hostLabel, 'gpu4');

    // Multi-host disambiguation via windowBounds
    const multi = [
      { host: 'gpu4', bounds: { x: 100, y: 50, width: 1400, height: 1000 } },
      { host: 'gpu5', bounds: { x: 1600, y: 50, width: 1200, height: 900 } },
    ];
    assert.equal(
      resolveDesktopSshHostFromWindows(multi, { x: 1605, y: 52, width: 1200, height: 900 }),
      'gpu5'
    );
    const moved = classifyWindowTargetEndpoint({
      target: { url: 'https://127.0.0.1:39913/' },
      probedInfo: { origin: 'https://127.0.0.1:39913', windowBounds: multi[1].bounds },
      confirmedLocalPorts: new Set([2802]),
      desktopSshWindows: multi,
    });
    assert.equal(moved.hostLabel, 'gpu5');
    assert.equal(moved.stableHostKey, '');
    assert.equal(
      resolveDesktopSshHostFromWindows(multi, { x: 104, y: 48, width: 1402, height: 1000 }),
      'gpu4'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Registering with resolved stableHostKey attaches persistent remote_caches store paths
  clearRemoteEndpointRegistry();
  try {
    const ep = registerRemoteEndpoint({
      origin: 'https://127.0.0.1:39913',
      baseUrl: 'https://127.0.0.1:39913',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/gpu4-persist',
      label: 'gpu4',
      stableHostKey: 'gpu4',
    });
    assert.equal(ep.hasStableHostKey, true);
    assert.equal(ep.stableHostKey, 'gpu4');
    assert.match(ep.id, /^remote:ssh-gpu4-/);
  } finally {
    clearRemoteEndpointRegistry();
  }
});

test('Remote incremental sync survives cold-start/rehydration and running/completed /compact without falling back to full GetCascadeTrajectory', async () => {
  const h = backendHarness({ userStatus: { email: 'local@example.com' } });
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:43201',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-compact-inc',
    hostLabel: 'compact-ssh-host',
    stableHostKey: 'compact-ssh-host',
  });
  const cid = '66666666-6666-4666-8666-000000000001';
  const baseMs = Date.parse('2026-12-03T10:00:00Z');
  const makeRemoteStep = (idx) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: new Date(baseMs + idx * 2000).toISOString(),
      completedAt: new Date(baseMs + idx * 2000 + 1000).toISOString(),
      generatorModel: 'gemini-4-carbon-high',
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '1200', outputTokens: '120' },
    },
  });
  const makeGenMeta = (stepIdx) => ({
    stepIndices: [stepIdx],
    chatModel: {
      model: 'gemini-4-carbon-high',
      usage: { inputTokens: '1200', outputTokens: '120' },
    },
  });

  const allSteps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: { userResponse: 'Investigate remote compact crash' },
      metadata: {
        createdAt: new Date(baseMs - 1000).toISOString(),
        sourceTrajectoryStepInfo: { stepIndex: 0 },
      },
    },
    ...Array.from({ length: 69 }, (_, i) => makeRemoteStep(i + 1)),
  ];
  const allGenMeta = Array.from({ length: 69 }, (_, i) => makeGenMeta(i + 1));
  const rpcCalls = [];
  let summaryStatus = 'CASCADE_RUN_STATUS_IDLE';
  let summaryLastMod = new Date(baseMs + 70 * 2000).toISOString();

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    rpcCalls.push({ method, body });
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [cid]: {
            stepCount: allSteps.length,
            createdTime: new Date(baseMs - 1000).toISOString(),
            lastModifiedTime: summaryLastMod,
            status: summaryStatus,
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      return {
        numTotalSteps: allSteps.length,
        trajectory: { cascadeId: cid, steps: allSteps, generatorMetadata: allGenMeta },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      const off = Number(body?.stepOffset || 0);
      return { steps: allSteps.slice(off) };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      const off = Number(body?.generatorMetadataOffset || 0);
      return { generatorMetadata: allGenMeta.slice(off) };
    }
    return {};
  });

  // Poll 1: initial full fetch builds cache + remoteIncMeta
  const p1 = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: cid, range: 'all' }, { endpointId: ep.id })).body
  );
  assert.equal(p1.activeConversation.recentSteps.length, 69);
  assert.equal(rpcCalls.filter((c) => c.method === 'GetCascadeTrajectory').length, 1);
  const store = h.getEndpointCacheStore(ep.id);
  const cachedAfterP1 = store.getCachedTrajectory(cid);
  assert.ok(cachedAfterP1?.remoteIncMeta, 'remoteIncMeta should be persisted on cacheEntry');
  assert.ok(
    cachedAfterP1.remoteIncMeta.stableGenMetaOffset >= 55,
    `expected persisted stableGenMetaOffset >= 55, got ${cachedAfterP1.remoteIncMeta.stableGenMetaOffset}`
  );

  // Poll 2: running /compact (CHECKPOINT without modelUsage yet) stays incremental (0 full fetches)
  allSteps.push({
    type: 'CORTEX_STEP_TYPE_CHECKPOINT',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    checkpoint: {},
    metadata: {
      createdAt: new Date(baseMs + 70 * 2000).toISOString(),
      sourceTrajectoryStepInfo: { stepIndex: 70 },
    },
  });
  summaryStatus = 'CASCADE_RUN_STATUS_RUNNING';
  summaryLastMod = new Date(baseMs + 71 * 2000).toISOString();
  rpcCalls.length = 0;

  const p2 = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: cid, range: 'all' }, { endpointId: ep.id })).body
  );
  assert.equal(
    rpcCalls.filter((c) => c.method === 'GetCascadeTrajectory').length,
    0,
    'running /compact must not trigger full GetCascadeTrajectory'
  );
  assert.equal(rpcCalls.filter((c) => c.method === 'GetCascadeTrajectorySteps').length, 1);
  assert.equal(p2.activeConversation.recentSteps.length, 69, 'running /compact retains cached model steps');

  // Poll 3 & Poll 4: completed /compact + post-compaction model steps stay incremental and advance past checkpoint
  allSteps[70] = {
    type: 'CORTEX_STEP_TYPE_CHECKPOINT',
    status: 'CORTEX_STEP_STATUS_DONE',
    checkpoint: {},
    metadata: {
      createdAt: new Date(baseMs + 70 * 2000).toISOString(),
      completedAt: new Date(baseMs + 75 * 2000).toISOString(),
      generatorModel: 'gemini-4-carbon-high',
      sourceTrajectoryStepInfo: { stepIndex: 70 },
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '5000', outputTokens: '800' },
    },
  };
  allGenMeta.push(makeGenMeta(70));
  allSteps.push(makeRemoteStep(71), makeRemoteStep(72), makeRemoteStep(73));
  allGenMeta.push(makeGenMeta(71), makeGenMeta(72), makeGenMeta(73));
  summaryStatus = 'CASCADE_RUN_STATUS_IDLE';
  summaryLastMod = new Date(baseMs + 76 * 2000).toISOString();
  rpcCalls.length = 0;

  const p3 = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: cid, range: 'all' }, { endpointId: ep.id })).body
  );
  assert.equal(rpcCalls.filter((c) => c.method === 'GetCascadeTrajectory').length, 0);
  assert.equal(p3.activeConversation.recentSteps.length, 73);
  const compStep = p3.activeConversation.recentSteps.find((s) => s.stepIndex === 70);
  assert.equal(compStep?.isCompactionStep, true, 'compaction step should be extracted incrementally');
  assert.equal(
    store.getCachedTrajectory(cid)?.remoteIncMeta?.lastCompactionStepIdx,
    70,
    'cursor advancing past completed compaction should record lastCompactionStepIdx=70'
  );

  // Poll 5: simulate restart / LRU re-hydration (clear remoteIncrementalCursorMap + clone steps array) WITH remoteIncMeta
  const persistedSnapshot = JSON.parse(JSON.stringify(store.getCachedTrajectory(cid)));
  h.clearRuntimeCaches();
  store.setCachedTrajectory(cid, persistedSnapshot);
  allSteps.push(makeRemoteStep(74));
  allGenMeta.push(makeGenMeta(74));
  summaryLastMod = new Date(baseMs + 78 * 2000).toISOString();
  rpcCalls.length = 0;

  const p5 = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: cid, range: 'all' }, { endpointId: ep.id })).body
  );
  assert.equal(
    rpcCalls.filter((c) => c.method === 'GetCascadeTrajectory').length,
    0,
    'cold-start with persisted remoteIncMeta must seed cursor and skip full GetCascadeTrajectory'
  );
  const gmCallP5 = rpcCalls.find((c) => c.method === 'GetCascadeTrajectoryGeneratorMetadata');
  assert.ok(
    gmCallP5 && Number(gmCallP5.body?.generatorMetadataOffset || 0) >= 60,
    `expected cold-start generatorMetadataOffset >= 60 from remoteIncMeta, got ${gmCallP5?.body?.generatorMetadataOffset}`
  );
  assert.equal(p5.activeConversation.recentSteps.length, 74);

  // Poll 6: simulate cold-start on legacy SQLite cache WITHOUT remoteIncMeta
  const legacySnapshot = JSON.parse(JSON.stringify(store.getCachedTrajectory(cid)));
  delete legacySnapshot.remoteIncMeta;
  h.clearRuntimeCaches();
  store.setCachedTrajectory(cid, legacySnapshot);
  allSteps.push(makeRemoteStep(75));
  allGenMeta.push(makeGenMeta(75));
  summaryLastMod = new Date(baseMs + 80 * 2000).toISOString();
  rpcCalls.length = 0;

  const p6 = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: cid, range: 'all' }, { endpointId: ep.id })).body
  );
  assert.equal(
    rpcCalls.filter((c) => c.method === 'GetCascadeTrajectory').length,
    0,
    'cold-start on legacy cache without remoteIncMeta must still bootstrap incrementally'
  );
  const gmCallP6 = rpcCalls.find((c) => c.method === 'GetCascadeTrajectoryGeneratorMetadata');
  assert.equal(
    Number(gmCallP6?.body?.generatorMetadataOffset ?? -1),
    0,
    'legacy cache bootstrap falls back safely to generatorMetadataOffset=0 once'
  );
  assert.equal(p6.activeConversation.recentSteps.length, 75);
  assert.ok(
    Number(store.getCachedTrajectory(cid)?.remoteIncMeta?.stableGenMetaOffset || 0) >= 65,
    'legacy cache bootstrap must persist upgraded remoteIncMeta for future restarts'
  );
});

test('Slim overlay telemetry (includeSteps=0) omits recentSteps across root+subagents, expands SQLite LRU for >64-subagent trees, and enables remote incremental sync at 16+ raw steps', async () => {
  // 1. includeSteps=0 omits recentSteps on root and every subagent while preserving all summary metrics
  const h = backendHarness({ userStatus: { email: 'local@example.com' } });
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:43202',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-slim-inc',
    hostLabel: 'slim-ssh-host',
    stableHostKey: 'slim-ssh-host',
  });
  const cid = '77777777-7777-4777-8777-000000000001';
  const baseMs = Date.parse('2026-12-03T11:00:00Z');
  const makeStep = (idx) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: new Date(baseMs + idx * 1500).toISOString(),
      completedAt: new Date(baseMs + idx * 1500 + 800).toISOString(),
      generatorModel: 'gemini-4-carbon-high',
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '800', outputTokens: '90' },
    },
  });
  // Only 18 raw steps (<64, >=16) to verify lowered remote incremental threshold for subagents
  const steps18 = Array.from({ length: 18 }, (_, i) => makeStep(i));
  const rpcCalls = [];
  let summaryLastMod = new Date(baseMs + 20 * 1500).toISOString();

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    rpcCalls.push({ method, body });
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [cid]: {
            stepCount: steps18.length,
            createdTime: new Date(baseMs).toISOString(),
            lastModifiedTime: summaryLastMod,
            status: 'CASCADE_RUN_STATUS_RUNNING',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      return {
        numTotalSteps: steps18.length,
        trajectory: { cascadeId: cid, steps: steps18, generatorMetadata: [] },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      return { steps: steps18.slice(Number(body?.stepOffset || 0)) };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      return { generatorMetadata: [] };
    }
    return {};
  });

  // Collapsed overlay poll with includeSteps=0 omits recentSteps yet keeps stepCount/tokens/speed
  const slimRes = await h.executeTelemetryAction(
    { conversationId: cid, range: 'all', stepDetails: 'display', includeSteps: '0' },
    { endpointId: ep.id }
  );
  const slimPayload = JSON.parse(slimRes.body);
  assert.equal(slimPayload.stepsOmitted, true);
  assert.equal(slimPayload.activeConversation.recentSteps, undefined);
  assert.ok(Array.isArray(slimPayload.activeConversation.sparklineSteps), 'slim telemetry must retain sparklineSteps for hover preview');
  assert.equal(slimPayload.activeConversation.sparklineSteps.length, 18);
  assert.equal(slimPayload.activeConversation.sparklineSteps[0].turnPrompt, undefined);
  assert.ok(slimPayload.activeConversation.sparklineSteps[0].tokPerSec > 0);
  assert.equal(slimPayload.activeConversation.stepCount, 18);
  assert.ok(slimPayload.activeConversation.totalTokens > 0);
  for (const ag of slimPayload.activeConversation.agents || []) {
    assert.equal(ag.recentSteps, undefined, 'agent recentSteps must be omitted in slim mode');
  }

  // Next poll after appending 2 steps (18 -> 20 raw steps) must already use incremental GetCascadeTrajectorySteps!
  steps18.push(makeStep(18), makeStep(19));
  summaryLastMod = new Date(baseMs + 25 * 1500).toISOString();
  rpcCalls.length = 0;

  const fullRes = await h.executeTelemetryAction(
    { conversationId: cid, range: 'all', stepDetails: 'display', stepRevision: '' },
    { endpointId: ep.id }
  );
  const fullPayload = JSON.parse(fullRes.body);
  assert.equal(fullPayload.stepsOmitted, undefined);
  assert.equal(fullPayload.activeConversation.sparklineSteps, undefined, 'full payload should not duplicate sparklineSteps alongside recentSteps');
  assert.equal(fullPayload.activeConversation.recentSteps.length, 20);
  assert.equal(
    rpcCalls.filter((c) => c.method === 'GetCascadeTrajectory').length,
    0,
    '18+ raw step remote session should switch to incremental GetCascadeTrajectorySteps without waiting for 64 steps'
  );
  assert.equal(rpcCalls.filter((c) => c.method === 'GetCascadeTrajectorySteps').length, 1);

  // 2. Dynamic hot LRU capacity expands cleanly above 64 when active tree exceeds 64 sessions
  const store = h.getEndpointCacheStore(ep.id);
  assert.equal(store.getHotSessionLimit(), 64);
  assert.equal(store.ensureHotSessionCapacity(86), 86);
  assert.equal(store.getHotSessionLimit(), 86);
  assert.equal(store.ensureHotSessionCapacity(500), 256, 'dynamic hot LRU stays capped at 256');
});

test('Remote GetCascadeTrajectory projection preserves v1.5.9 context details, pre-error model identity, and tail tool metadata while slimming blobs', async () => {
  const hugeSchema = { type: 'object', description: 'X'.repeat(80_000), properties: {} };
  const skillsContent =
    '<skills>\n- git-commit-writing (C:\\Users\\demo\\.gemini\\config\\skills\\git-commit-writing\\SKILL.md): Clean commits.\n' +
    '- host-i18n-sync (f:\\repo\\.agents\\skills\\host-i18n-sync\\SKILL.md): Sync host i18n.\n</skills>';
  const rulesContent =
    '<user_rules>\n<RULE[user_global]>\nBe concise and pragmatic.\n</RULE[user_global]>\n</user_rules>';
  const mcpContent =
    '<mcp_servers>\n# github\nEager:\nget_pull_request\nLazy:\nlist_issues\n</mcp_servers>';
  const rawSteps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: {
        userResponse: 'Investigate SSH projection compatibility',
        userConfig: {
          plannerConfig: {
            planModel: 'MODEL_PLACEHOLDER_M26',
            requestedModel: { model: 'MODEL_PLACEHOLDER_M26', alias: 'claude-opus-4-6-thinking' },
            modelName: 'MODEL_PLACEHOLDER_M26',
            giantExtra: 'Z'.repeat(50_000),
          },
        },
      },
      metadata: {
        createdAt: '2026-12-04T01:00:00Z',
        executionId: 'exec-ok-1',
        sourceTrajectoryStepInfo: { stepIndex: 0 },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: { response: 'Done', responseTokens: 40 },
      metadata: {
        createdAt: '2026-12-04T01:00:01Z',
        completedAt: '2026-12-04T01:00:02Z',
        executionId: 'exec-ok-1',
        sourceTrajectoryStepInfo: { stepIndex: 1 },
        modelUsage: { model: 'MODEL_PLACEHOLDER_M26', inputTokens: '5000', outputTokens: '40' },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GREP_SEARCH',
      status: 'CORTEX_STEP_STATUS_DONE',
      grepSearch: { query: 'resolvePreErrorModelIdentity', searchPath: 'sidecars/panel', rawOutput: 'Y'.repeat(50_000) },
      metadata: {
        createdAt: '2026-12-04T01:00:03Z',
        sourceTrajectoryStepInfo: { stepIndex: 2 },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      runCommand: { commandLine: 'npm run dev', cwd: '/srv/app', blocking: false, isDaemon: true, rawLog: 'W'.repeat(50_000) },
      metadata: {
        createdAt: '2026-12-04T01:00:04Z',
        sourceTrajectoryStepInfo: { stepIndex: 3 },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: {
        userResponse: 'Trigger pre-error failed attempt',
        userConfig: {
          plannerConfig: {
            requestedModel: { model: 'MODEL_PLACEHOLDER_M37', alias: 'gemini-3.1-pro-high' },
          },
        },
      },
      metadata: {
        createdAt: '2026-12-04T01:00:10Z',
        executionId: 'exec-fail-2',
        sourceTrajectoryStepInfo: { stepIndex: 4 },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
      status: 'CORTEX_STEP_STATUS_ERROR',
      errorMessage: { error: { userErrorMessage: 'Service temporarily unavailable', modelErrorMessage: 'HTTP 503' } },
      metadata: {
        createdAt: '2026-12-04T01:00:11Z',
        executionId: 'exec-fail-2',
        sourceTrajectoryStepInfo: { stepIndex: 5 },
      },
    },
  ];
  const rawGenMeta = [
    {
      stepIndices: [1],
      executionId: 'exec-ok-1',
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M26',
        usage: { model: 'MODEL_PLACEHOLDER_M26', inputTokens: '5000', outputTokens: '40' },
        tools: [
          { name: 'read_file', parameters: hugeSchema },
          { name: 'get_pull_request', serverName: 'github', parameters: hugeSchema },
        ],
        promptSections: [
          { title: 'skills', content: skillsContent },
          { title: 'user_rules', content: rulesContent },
          { title: 'mcp_servers', content: mcpContent },
          { title: 'generic_prose', content: 'P'.repeat(10_000) },
        ],
        chatStartMetadata: {
          contextWindowMetadata: {
            tokenBreakdown: {
              groups: [
                {
                  name: 'system_prompt',
                  tokenType: 'TOKEN_TYPE_SYSTEM_PROMPT',
                  tokens: 1800,
                  children: [
                    { name: 'skills', tokens: 600 },
                    { name: 'user_rules', tokens: 400 },
                    { name: 'mcp_servers', tokens: 300 },
                    { name: 'identity', tokens: 500 },
                  ],
                },
                {
                  name: 'tools',
                  tokenType: 'TOKEN_TYPE_TOOLS',
                  tokens: 900,
                  children: [
                    { name: 'read_file', tokens: 500 },
                    { name: 'get_pull_request', tokens: 400 },
                  ],
                },
              ],
            },
          },
        },
      },
    },
    {
      stepIndices: [],
      executionId: 'exec-fail-2',
      lastStepIndex: 4,
      error: { code: 503, message: 'Service temporarily unavailable' },
      plannerConfig: {
        requestedModel: { model: 'MODEL_PLACEHOLDER_M37', alias: 'gemini-3.1-pro-high' },
      },
      chatModel: {
        modelDisplayName: 'Gemini 3.1 Pro (High)',
        customMetadata: { model_enum: 'MODEL_PLACEHOLDER_M37', hugeTrace: 'Q'.repeat(50_000) },
      },
    },
  ];
  const fakeWindow = {
    location: { origin: 'https://127.0.0.1:41999', host: '127.0.0.1:41999', protocol: 'https:' },
    __APP_CONFIG__: { csrfToken: 'tok-v159' },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        numTotalSteps: rawSteps.length,
        executorMetadatas: [
          {
            executionId: 'exec-fail-2',
            cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M37', giant: 'R'.repeat(40_000) } },
            hugeBlob: 'S'.repeat(60_000),
          },
        ],
        trajectory: {
          cascadeId: 'v159-compat-cid',
          metadata: { createdAt: '2026-12-04T01:00:00Z' },
          steps: rawSteps,
          generatorMetadata: rawGenMeta,
        },
      }),
    }),
  };

  const expr = buildWindowRemoteRpcExpression('GetCascadeTrajectory', { cascadeId: 'v159-compat-cid' }, 5000, '');
  const out = await new Function('window', `return ${expr}`)(fakeWindow);
  assert.equal(out.ok, true);
  assert.equal(out.__chunked, undefined);

  // Heavy schemas/blobs are stripped while tiny v1.5.9 metadata survives
  const projectedGm0 = out.data.trajectory.generatorMetadata[0];
  assert.equal(projectedGm0.chatModel.tools.length, 2);
  assert.equal(projectedGm0.chatModel.tools[0].parameters, undefined, 'tool JSON schemas stripped');
  assert.equal(projectedGm0.chatModel.tools[1].serverName, 'github', 'MCP serverName preserved');
  const genericSec = projectedGm0.chatModel.promptSections.find((s) => s.title === 'generic_prose');
  assert.equal(genericSec.content.length, 120, 'non-detail prompt section truncated to 120 chars');
  assert.equal(out.data.trajectory.steps[2].grepSearch.query, 'resolvePreErrorModelIdentity');
  assert.equal(out.data.trajectory.steps[2].grepSearch.rawOutput, undefined);
  assert.equal(out.data.trajectory.steps[3].runCommand.isDaemon, true);
  assert.equal(out.data.executorMetadatas[0].hugeBlob, undefined);

  // End-to-end extraction produces both 5-channel details AND pre-error failed attempt model identity
  const extracted = extractModelSteps(out.data.trajectory.steps, out.data.trajectory.generatorMetadata, {
    executorMetadatas: out.data.executorMetadatas,
  });
  const okStep = extracted.find((s) => !s.isFailedAttemptStep);
  assert.ok(okStep?.contextBreakdown?.details, 'contextBreakdown.details preserved after remote projection');
  assert.deepEqual(
    okStep.contextBreakdown.details.skills.map((x) => x.name),
    ['git-commit-writing', 'host-i18n-sync']
  );
  assert.deepEqual(
    okStep.contextBreakdown.details.userRules.map((x) => x.name),
    ['user_global']
  );
  assert.equal(okStep.contextBreakdown.details.mcpTools[0]?.name, 'github');
  assert.equal(okStep.contextBreakdown.details.systemTools[0]?.name, 'read_file');

  const failedStep = extracted.find((s) => s.isFailedAttemptStep);
  assert.ok(failedStep, 'failed attempt step preserved');
  assert.equal(failedStep.modelKey, 'MODEL_PLACEHOLDER_M37', 'pre-error model identity resolved through projected metadata');
  assert.equal(failedStep.modelDisplayName, 'Gemini 3.1 Pro (High)', 'pre-error modelDisplayName preserved');
});

test('fetchTelemetry does not dedupe an expanded full-steps request against an in-flight collapsed includeSteps=0 poll', async () => {
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const requests = [];
  const resolvers = [];
  try {
    globalThis.window = {
      location: { protocol: 'http:', origin: 'http://127.0.0.1:41000', pathname: '/' },
      [WINDOW_BRIDGE_KEY]: {
        port: 49991,
        token: 'tok-dedupe',
        transportMode: 'http',
        [WINDOW_BRIDGE_ENDPOINT_KEY]: LOCAL_ENDPOINT_ID,
      },
    };
    globalThis.fetch = (url) => {
      requests.push(String(url));
      return new Promise((resolve) => {
        const bodyObj = {
          endpoint: { id: LOCAL_ENDPOINT_ID, isRemote: false, label: '' },
          stepsOmitted: String(url).includes('includeSteps=0') ? true : undefined,
          activeConversation: {
            cascadeId: 'dedupe-cid',
            stepCount: 2,
            recentSteps: String(url).includes('includeSteps=0') ? undefined : [{ stepIndex: 0 }, { stepIndex: 1 }],
            agents: [],
          },
          conversations: [],
          quotas: { pools: [] },
        };
        resolvers.push(() =>
          resolve({
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => bodyObj,
            text: async () => JSON.stringify(bodyObj),
          })
        );
      });
    };
    const { fetchTelemetry, setOverlayStepsDemand, invalidateTelemetryPoll } = await import(
      '../src/store/telemetryActions.js'
    );
    invalidateTelemetryPoll();
    setOverlayStepsDemand(false);
    const pSlim = fetchTelemetry({ force: false });
    assert.equal(requests.length, 1);
    assert.match(requests[0], /includeSteps=0/);

    // User opens popover while slim poll is still in flight -> must NOT reuse pSlim
    setOverlayStepsDemand(true);
    const pFull = fetchTelemetry({ force: false });
    assert.equal(requests.length, 2, 'full-steps demand must issue a new request instead of reusing slim in-flight poll');
    assert.doesNotMatch(requests[1], /includeSteps=0/);

    resolvers.forEach((fn) => fn());
    await Promise.allSettled([pSlim, pFull]);
    setOverlayStepsDemand(false);
    invalidateTelemetryPoll();
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  }
});

test('Slim overlay telemetry (includeSteps=0) caps and merges multi-agent sparklineSteps and detects sparkline changes in isEquivalentTelemetry', async () => {
  const h = backendHarness({ userStatus: { email: 'local@example.com' } });
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:43203',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-slim-spark',
    hostLabel: 'slim-spark-host',
    stableHostKey: 'slim-spark-host',
  });
  const rootCid = '88888888-8888-4888-8888-000000000001';
  const subCid = '88888888-8888-4888-8888-000000000002';
  const baseMs = Date.parse('2026-12-03T12:00:00Z');
  const makeStep = (idx, offsetMs, outTokens) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: new Date(baseMs + offsetMs).toISOString(),
      completedAt: new Date(baseMs + offsetMs + 1000).toISOString(),
      generatorModel: 'gemini-4-carbon-high',
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '900', outputTokens: String(outTokens) },
    },
  });
  const rootSteps = Array.from({ length: 45 }, (_, i) => makeStep(i, i * 2000, 100 + i));
  const subSteps = Array.from({ length: 45 }, (_, i) => makeStep(i, i * 2000 + 1000, 200 + i));

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [rootCid]: {
            stepCount: rootSteps.length,
            createdTime: new Date(baseMs).toISOString(),
            lastModifiedTime: new Date(baseMs + 100000).toISOString(),
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
          [subCid]: {
            stepCount: subSteps.length,
            createdTime: new Date(baseMs + 500).toISOString(),
            lastModifiedTime: new Date(baseMs + 101000).toISOString(),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              rootConversationId: rootCid,
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'research', role: 'Researcher' },
            },
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      const targetId = String(body?.cascadeId || '');
      const list = targetId === subCid ? subSteps : rootSteps;
      return {
        numTotalSteps: list.length,
        trajectory: { cascadeId: targetId, steps: list, generatorMetadata: [] },
      };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      return { generatorMetadata: [] };
    }
    return {};
  });

  const slimRes = await h.executeTelemetryAction(
    { conversationId: rootCid, range: 'all', stepDetails: 'display', includeSteps: '0' },
    { endpointId: ep.id }
  );
  const slimPayload = JSON.parse(slimRes.body);
  assert.equal(slimPayload.stepsOmitted, true);
  assert.equal(slimPayload.activeConversation.recentSteps, undefined);
  assert.equal(slimPayload.activeConversation.hasSubagents, true);
  const spark = slimPayload.activeConversation.sparklineSteps;
  assert.ok(Array.isArray(spark));
  assert.equal(spark.length, 64, 'sparklineSteps must be capped at 64 merged steps across 90 total steps');
  // Newest step is subStep[44] (outTokens=244, 1s -> 244 tok/s), followed by rootStep[44] (144 tok/s)
  assert.equal(spark[0].outputTokens, 244);
  assert.equal(spark[1].outputTokens, 144);
  for (const ag of slimPayload.activeConversation.agents || []) {
    assert.equal(ag.recentSteps, undefined);
  }

  const { resolveScopedConversation } = await import('../src/domain/telemetrySelectors.js');
  const { scopedConv } = resolveScopedConversation(slimPayload, 'all', 'main', true);
  assert.equal(scopedConv.recentSteps, undefined, 'scoped aggregated view should not fabricate empty recentSteps when omitted');
  assert.equal(scopedConv.sparklineSteps?.length, 64, 'scoped aggregated view inherits sparklineSteps for hover trend cards');

  const { isEquivalentTelemetry } = await import('../src/store/telemetryReconcile.js');
  const clonedSame = structuredClone(slimPayload);
  assert.equal(isEquivalentTelemetry(slimPayload, clonedSame), true);
  const clonedDiff = structuredClone(slimPayload);
  clonedDiff.activeConversation.sparklineSteps[0].streamTokPerSec = 999;
  assert.equal(isEquivalentTelemetry(slimPayload, clonedDiff), false, 'isEquivalentTelemetry must detect sparklineSteps changes');
});

test('truncated GetCascadeTrajectory paginates missing tail via GetCascadeTrajectorySteps and multi-endpoint caches avoid thrashing', async () => {
  const h = backendHarness({
    userStatus: { email: 'local@example.com' },
    summaries: {
      '66666666-6666-4666-8666-000000000001': {
        stepCount: 1,
        createdTime: '2026-12-01T00:00:00Z',
        lastModifiedTime: '2026-12-01T00:00:10Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
    },
    trajectories: {
      '66666666-6666-4666-8666-000000000001': {
        numTotalSteps: 1,
        trajectory: {
          cascadeId: '66666666-6666-4666-8666-000000000001',
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                createdAt: '2026-12-01T00:00:00Z',
                completedAt: '2026-12-01T00:00:01Z',
                generatorModel: 'gemini-4-carbon-high',
                sourceTrajectoryStepInfo: { stepIndex: 0 },
                modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
              },
            },
          ],
          generatorMetadata: [],
        },
      },
    },
  });

  const ep = h.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:43210',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-trunc',
    hostLabel: 'trunc-ssh-host',
    stableHostKey: 'trunc-ssh-host',
  });

  const cid = '77777777-7777-4777-8777-000000000001';
  const makeStep = (idx) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: new Date(Date.parse('2026-12-01T00:00:00Z') + idx * 2000).toISOString(),
      completedAt: new Date(Date.parse('2026-12-01T00:00:00Z') + idx * 2000 + 1000).toISOString(),
      generatorModel: 'gemini-4-carbon-high',
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
    },
  });
  const allSteps = Array.from({ length: 100 }, (_, i) => makeStep(i));
  const allGm = Array.from({ length: 100 }, (_, i) => ({
    stepIndices: [i],
    chatModel: { model: 'gemini-4-carbon-high', timeToFirstToken: '0.5s' },
  }));
  const rpcLog = [];
  let summaryStepCount = 100;
  let summaryLastMod = '2026-12-01T00:10:00Z';

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    rpcLog.push({ method, body });
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [cid]: {
            stepCount: summaryStepCount,
            createdTime: '2026-12-01T00:00:00Z',
            lastModifiedTime: summaryLastMod,
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      // Simulate server truncating response at 60 steps and 70 generatorMetadata entries
      return {
        numTotalSteps: allSteps.length,
        numTotalGeneratorMetadata: allGm.length,
        trajectory: {
          cascadeId: cid,
          steps: allSteps.slice(0, 60),
          generatorMetadata: allGm.slice(0, 70),
        },
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      const off = Number(body?.stepOffset || 0);
      // Paginate 25 steps per page to verify multi-page continuation
      return { steps: allSteps.slice(off, off + 25) };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      const off = Number(body?.generatorMetadataOffset || 0);
      return { generatorMetadata: allGm.slice(off) };
    }
    return {};
  });

  // Poll 1: truncated GetCascadeTrajectory (60/100) continues via GetCascadeTrajectorySteps(60, 85) + GM(70)
  const res1 = await h.executeTelemetryAction(
    { conversationId: cid, range: 'all', stepDetails: 'display', stepRevision: '' },
    { endpointId: ep.id }
  );
  const p1 = JSON.parse(res1.body);
  assert.equal(p1.activeConversation.recentSteps.length, 100, 'all 100 steps assembled across truncated continuation pages');
  assert.equal(
    rpcLog.filter((c) => c.method === 'GetCascadeTrajectorySteps').map((c) => c.body.stepOffset).join(','),
    '60,85',
    'paginates missing tail starting from truncated length'
  );
  assert.ok(
    rpcLog.some((c) => c.method === 'GetCascadeTrajectoryGeneratorMetadata' && c.body.generatorMetadataOffset === 70),
    'also continues truncated generatorMetadata'
  );

  // Poll 2: append 2 new steps -> remote incremental sync now succeeds without re-downloading full truncated trajectory
  allSteps.push(makeStep(100), makeStep(101));
  allGm.push(
    { stepIndices: [100], chatModel: { model: 'gemini-4-carbon-high', timeToFirstToken: '0.5s' } },
    { stepIndices: [101], chatModel: { model: 'gemini-4-carbon-high', timeToFirstToken: '0.5s' } }
  );
  summaryStepCount = 102;
  summaryLastMod = '2026-12-01T00:11:00Z';
  rpcLog.length = 0;

  const res2 = await h.executeTelemetryAction(
    { conversationId: cid, range: 'all', stepDetails: 'display', stepRevision: p1.stepRevision },
    { endpointId: ep.id }
  );
  const p2 = JSON.parse(res2.body);
  assert.equal(p2.activeConversation.recentSteps.length, 102);
  assert.equal(
    rpcLog.filter((c) => c.method === 'GetCascadeTrajectory').length,
    0,
    'subsequent poll uses incremental stepOffset instead of re-fetching truncated full trajectory'
  );

  // Poll 3: Interleave a local poll and verify remote display stepRevision is preserved (no cross-endpoint eviction)
  await h.executeTelemetryAction({ conversationId: '66666666-6666-4666-8666-000000000001', range: 'all', stepDetails: 'display', stepRevision: '' });
  const res3 = await h.executeTelemetryAction(
    { conversationId: cid, range: 'all', stepDetails: 'display', stepRevision: p2.stepRevision },
    { endpointId: ep.id }
  );
  const p3 = JSON.parse(res3.body);
  assert.equal(p3.stepsUnchanged, true, 'local poll does not evict remote endpoint display cache');
});



