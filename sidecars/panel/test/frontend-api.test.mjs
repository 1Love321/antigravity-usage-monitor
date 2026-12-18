import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { saveSettingsPatch, resetAllSettings } from '../src/store/settingsActions.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { captureEndpointContext, resetTelemetryForEndpointSwitch, stopAsyncTelemetryLoop, fetchTelemetry, prefetchConsumptionPresets, selectConsumptionTimeRange } from '../src/store/telemetryActions.js';
import { recordConsumptionSliceToCache, recordConversationViewToCache, getConsumptionRangeCacheEntry, getConversationViewCacheEntry } from '../src/store/telemetryCache.js';
import { callSidecarApi, canSafelyReloadSidecarWindow, deliverCdpBridgeResponses } from '../src/core/httpClient.js';
import {
  SIDEBAR_HOT_RELOAD_ATTR,
  SIDEBAR_HOT_RELOAD_RUNTIME_KEY,
  reloadSidecarBundleInPlace,
  resetSidebarHotReloadState,
} from '../src/core/sidebarHotReload.js';
import { requestSessionMigration } from '../src/api/sessionApi.js';
import { submitAccountAction } from '../src/api/accountApi.js';
import {
  postBridgeRelaunch,
  postCacheRebuild,
  postCloudSync,
  postFxSync,
  postPluginUpdate,
} from '../src/api/maintenanceApi.js';
import { triggerPluginUpdate } from '../src/store/maintenanceActions.js';
import { uiStore } from '../src/store/uiStore.js';
import { WINDOW_BRIDGE_KEY } from '../shared/window-bridge-protocol.mjs';
import { createTelemetryPolling } from '../src/store/telemetryPolling.js';

function installWindow(t, window) {
  const previous = globalThis.window;
  globalThis.window = window;
  t.after(() => { globalThis.window = previous; });
}
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

test('frontend:F01: local and remote polling preserve idle, hidden, running, rebuild and recovery delays', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const previousDocument = globalThis.document;
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const bridge = { port: 12345, token: 'test', isRemoteEndpoint: true };
  installWindow(t, { [WINDOW_BRIDGE_KEY]: bridge });
  let context, calls = 0;
  const polling = createTelemetryPolling({ runPoll: async () => { calls++; }, getContext: () => context, onStop() {} });
  t.after(() => { polling.stop(); globalThis.document = previousDocument; });
  for (const [remote, hidden, running, rebuild, failures, delay] of [
    [false, false, false, false, 0, 6500],
    [true, false, false, false, 0, 6000],
    [true, true, false, false, 0, 10000],
    [true, false, true, false, 0, 2000],
    [true, true, false, true, 0, 800],
    [true, false, false, false, 1, 2000],
  ]) {
    bridge.isRemoteEndpoint = remote;
    document.hidden = hidden;
    context = { activeForceCount: 0, consecutivePollFailures: failures, telemetry: { runningConversations: running ? [{}] : [], cacheRebuild: { active: rebuild } } };
    calls = 0;
    polling.start();
    await setImmediate();
    t.mock.timers.tick(delay - 1);
    await setImmediate();
    assert.equal(calls, 1);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(calls, 2);
    polling.stop();
  }
});

test('frontend:F01: prefetched range hits use zero requests and stale revisions revalidate once', async (t) => {
  const previous = telemetryStore.getState();
  resetTelemetryForEndpointSwitch();
  t.after(() => { resetTelemetryForEndpointSwitch(); stopAsyncTelemetryLoop(); telemetryStore.setState(previous, { sync: true }); });
  const slice = (key, revision) => ({ selectedRange: { key }, revision, account: { totalTokens: revision * 100 }, trendSeries: [], topWorkspaces: [], topConversations: [], sourcesBreakdown: [] });
  telemetryStore.setState({ selectedTimeRange: 'today', selectedCyclePool: 'all', telemetry: { consumption: slice('today', 7) } });
  const calls = [];
  installWindow(t, { sidecar: { fetch: async path => {
    const params = new URL(path, 'http://local').searchParams;
    calls.push(params);
    if (params.get('scope') === 'consumption-presets') return response({ scope: 'consumption-presets', usageRevision: 7, ranges: Object.fromEntries(['cycle', 'today', '24h', '7d', '14d', '30d', 'all'].map(key => [key, { ...slice(key, 7), modelBreakdown: [] }])) });
    return response({ scope: 'consumption', usageRevision: 8, consumption: slice(params.get('range'), 8), modelBreakdown: [] });
  } } });
  assert.equal(await prefetchConsumptionPresets(), true);
  assert.equal(calls.length, 1);
  await selectConsumptionTimeRange('7d');
  await prefetchConsumptionPresets();
  assert.equal(calls.length, 1);
  assert.equal(telemetryStore.getState().telemetry.consumption.selectedRange.key, '7d');
  telemetryStore.setState(state => ({ telemetry: { ...state.telemetry, consumption: { ...state.telemetry.consumption, revision: 8 } } }));
  const refresh = selectConsumptionTimeRange('today');
  assert.equal(telemetryStore.getState().telemetry.consumption.account.totalTokens, 700);
  await refresh;
  assert.equal(calls.length, 2);
  assert.equal(calls[1].get('scope'), 'consumption');
  assert.equal(telemetryStore.getState().telemetry.consumption.account.totalTokens, 800);
  assert.equal(getConsumptionRangeCacheEntry('today').revision, 8);
});

test('frontend:F01: account, endpoint, catalog, mode and completed rebuild invalidate both caches', async (t) => {
  const previous = telemetryStore.getState();
  resetTelemetryForEndpointSwitch();
  t.after(() => { resetTelemetryForEndpointSwitch(); stopAsyncTelemetryLoop(); telemetryStore.setState(previous, { sync: true }); });
  let payload = { endpoint: { id: 'local' }, account: { status: 'ok', email: 'first@example.test' }, settings: { weeklyLimitMode: 'tokens' }, cloudStatus: { catalogVersion: 'one' }, activeConversation: { cascadeId: 'current', agents: [], recentSteps: [] }, consumption: { selectedRange: { key: 'today' }, revision: 1 } };
  installWindow(t, { sidecar: { fetch: async () => response(payload) } });
  telemetryStore.setState({ selectedTimeRange: 'today', hostRouteConversationId: '' });
  await fetchTelemetry();
  for (const change of [
    value => ({ ...value, account: { ...value.account, email: 'second@example.test' } }),
    value => ({ ...value, endpoint: { id: 'remote' } }),
    value => ({ ...value, cloudStatus: { catalogVersion: 'two' } }),
    value => ({ ...value, settings: { weeklyLimitMode: 'cost' } }),
    value => ({ ...value, cacheRebuild: { active: false } }),
  ]) {
    if (payload.settings.weeklyLimitMode === 'cost') { payload = { ...payload, cacheRebuild: { active: true } }; await fetchTelemetry(); }
    recordConsumptionSliceToCache({ selectedRange: { key: 'all' }, revision: 1 }, []);
    recordConversationViewToCache({ activeConversation: { cascadeId: 'other', agents: [], recentSteps: [] } });
    assert.ok(getConsumptionRangeCacheEntry('all'));
    assert.ok(getConversationViewCacheEntry('other'));
    payload = change(payload);
    await fetchTelemetry();
    assert.equal(getConsumptionRangeCacheEntry('all'), undefined);
    assert.equal(getConversationViewCacheEntry('other'), undefined);
    assert.ok(getConversationViewCacheEntry('current'));
  }
});

test('frontend:F01: revision-only telemetry reuses omitted arrays and explicit empty arrays clear them', async (t) => {
  const previous = telemetryStore.getState();
  resetTelemetryForEndpointSwitch();
  t.after(() => { resetTelemetryForEndpointSwitch(); stopAsyncTelemetryLoop(); telemetryStore.setState(previous, { sync: true }); });
  const steps = [{ stepIndex: 1 }], childSteps = [{ stepIndex: 2 }], conversations = [{ cascadeId: 'same', title: 'Session' }];
  const payloads = [
    { stepRevision: 'steps-one', conversationsRevision: 'list-one', activeConversation: { cascadeId: 'same', recentSteps: steps, agents: [{ agentId: 'child', recentSteps: childSteps }] }, conversations },
    { stepRevision: 'steps-one', conversationsRevision: 'list-one', stepsUnchanged: true, conversationsUnchanged: true, activeConversation: { cascadeId: 'same', agents: [{ agentId: 'child' }] } },
    { stepRevision: 'steps-two', conversationsRevision: 'list-two', activeConversation: { cascadeId: 'same', recentSteps: [], agents: [{ agentId: 'child', recentSteps: [] }] }, conversations: [] },
  ];
  const calls = [];
  installWindow(t, { sidecar: { fetch: async path => { calls.push(new URL(path, 'http://local').searchParams); return response(payloads.shift()); } } });
  telemetryStore.setState({ selectedTimeRange: 'today', hostRouteConversationId: '' });
  await fetchTelemetry();
  const second = await fetchTelemetry();
  assert.equal(calls[1].get('stepRevision'), 'steps-one');
  assert.equal(calls[1].get('conversationsRevision'), 'list-one');
  assert.equal(second.activeConversation.recentSteps, steps);
  assert.equal(second.activeConversation.agents[0].recentSteps, childSteps);
  assert.equal(second.conversations, conversations);
  await fetchTelemetry();
  const state = telemetryStore.getState().telemetry;
  assert.deepEqual(state.activeConversation.recentSteps, []);
  assert.deepEqual(state.activeConversation.agents[0].recentSteps, []);
  assert.deepEqual(state.conversations, []);
});

test('frontend:F02: malformed JSON and unknown failures retain their original errors without fallback', async (t) => {
  const failure = new SyntaxError('invalid response');
  let calls = 0;
  installWindow(t, { sidecar: { fetch: async () => { calls++; return { ok: true, status: 200, json: async () => { throw failure; } }; } } });
  await assert.rejects(callSidecarApi('/api/telemetry'), (error) => error === failure && error.stack === failure.stack);
  assert.equal(calls, 1);
  const programError = new Error('unexpected transport implementation failure');
  globalThis.window.sidecar.fetch = async () => { calls++; throw programError; };
  await assert.rejects(requestSessionMigration({ ids: ['fake'] }), (error) => error === programError);
  assert.equal(calls, 2);
  const typeError = new TypeError('unexpected GET implementation failure', { cause: programError });
  globalThis.window.sidecar.fetch = async () => { calls++; throw typeError; };
  await assert.rejects(callSidecarApi('/api/telemetry'), error => error === typeError && error.cause === programError);
  assert.equal(calls, 3);
});

test('frontend:F02: a replacement abortKey cancels the old request and dispatches only the new one', async (t) => {
  const calls = [];
  installWindow(t, { sidecar: { fetch: (_path, options) => {
    calls.push(options.signal);
    if (calls.length > 1) return Promise.resolve(response({ current: true }));
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Replaced', 'AbortError')), { once: true }));
  } } });
  const first = assert.rejects(callSidecarApi('/api/telemetry', { abortKey: 'replace-test' }), { name: 'AbortError' });
  const second = callSidecarApi('/api/telemetry', { abortKey: 'replace-test' });
  await first;
  assert.deepEqual(await second, { current: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].aborted, true);
  assert.equal(calls[1].aborted, false);
});

test('frontend:F02: compatibility dispatches once only for an unregistered route', async (t) => {
  const requests = [];
  installWindow(t, { sidecar: { fetch: async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return requests.length === 1 ? response({ error: 'Not found' }, 404) : response({ ok: true });
  } } });
  await requestSessionMigration({ cascadeIds: ['fake'] });
  assert.deepEqual(requests.map((request) => request.url), ['/api/session-migration/migrate', '/api/settings']);
  assert.equal(requests[1].body.__sessionMigrationAction, 'migrate');
  for (const status of [400, 403, 500, 503]) {
    requests.length = 0;
    globalThis.window.sidecar.fetch = async () => { requests.push(status); return response({ error: 'business failure' }, status); };
    await assert.rejects(requestSessionMigration({}), (error) => error.httpStatus === status);
    assert.equal(requests.length, 1);
  }
});

test('frontend:F02: expired contexts prevent delayed GET and compatibility dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let valid = true;
  let calls = 0;
  const context = { epoch: 1, isValid: () => valid };
  installWindow(t, { sidecar: { fetch: async () => { calls++; throw new TypeError('Failed to fetch'); } } });
  const pending = assert.rejects(callSidecarApi('/api/telemetry', { context }), { name: 'AbortError' });
  await setImmediate();
  valid = false;
  t.mock.timers.tick(180);
  await pending;
  assert.equal(calls, 1);
  valid = true;
  globalThis.window.sidecar.fetch = async () => { calls++; valid = false; return response({ error: 'Not found' }, 404); };
  await assert.rejects(requestSessionMigration({}, context), { name: 'AbortError' });
  assert.equal(calls, 2);
});

test('frontend:F02: GET deduplication separates lifecycle scopes and endpoint epochs', async (t) => {
  const finish = [];
  installWindow(t, { sidecar: { fetch: () => new Promise((resolve) => finish.push(resolve)) } });
  const scope = {};
  const one = { scope, epoch: 1, isValid: () => true };
  const a = callSidecarApi('/api/context-dedup', { context: one });
  const b = callSidecarApi('/api/context-dedup', { context: one });
  const c = callSidecarApi('/api/context-dedup', { context: { scope, epoch: 2, isValid: () => true } });
  const d = callSidecarApi('/api/context-dedup', { context: { epoch: 1, isValid: () => true } });
  assert.equal(finish.length, 3);
  finish.forEach((resolve) => resolve(response({ ok: true })));
  await Promise.all([a, b, c, d]);
});

test('frontend:F02: CDP write timeouts never replay through HTTP', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let httpCalls = 0;
  const bridge = { port: 12345, token: 'test', transportMode: 'cdp', endpointId: 'local' };
  installWindow(t, { [WINDOW_BRIDGE_KEY]: bridge, fetch: async () => { httpCalls++; return response({ ok: true }); } });
  const pending = assert.rejects(callSidecarApi('/api/settings', { method: 'POST', body: {}, cdpTimeoutMs: 20 }), { code: 'CDP_TIMEOUT' });
  assert.equal(bridge.rpcQueue.length, 1);
  t.mock.timers.tick(20);
  await pending;
  assert.equal(httpCalls, 0);
  assert.equal(bridge.rpcQueue.length, 0);
});

test('frontend:F02: business 403 and unknown write network results never switch channels', async (t) => {
  const bridge = { port: 12345, token: 'test', transportMode: 'http', endpointId: 'local' };
  installWindow(t, { [WINDOW_BRIDGE_KEY]: bridge, fetch: async () => response({ error: 'Forbidden origin' }, 403) });
  await assert.rejects(callSidecarApi('/api/settings', { method: 'POST', body: {} }), { httpStatus: 403 });
  assert.equal(bridge.rpcQueue, undefined);
  const networkError = new TypeError('Failed to fetch');
  globalThis.window.fetch = async () => { throw networkError; };
  await assert.rejects(callSidecarApi('/api/settings', { method: 'POST', body: {} }), (error) => error === networkError);
  assert.equal(bridge.rpcQueue, undefined);
});

test('frontend:F02: account nonce retry needs a returned nonce and a live operation', async (t) => {
  const requests = [];
  let valid = true;
  installWindow(t, { sidecar: { fetch: async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return response(requests.length === 1 ? { error: 'invalidActionNonce', actionNonce: 'new' } : { ok: true });
  } } });
  const context = { isValid: () => valid };
  const { nonce } = await submitAccountAction('quota', { email: 'fake' }, 'old', context);
  assert.deepEqual(requests.map((request) => request.actionNonce), ['old', 'new']);
  assert.equal(nonce, 'new');
  requests.length = 0;
  globalThis.window.sidecar.fetch = async () => { requests.push(1); valid = false; return response({ error: 'invalidActionNonce', actionNonce: 'new' }); };
  await assert.rejects(submitAccountAction('quota', {}, 'old', context), { name: 'AbortError' });
  assert.equal(requests.length, 1);
});


test('frontend:F02: endpoint A-B-A invalidates captured operations and CDP recovery checks ownership', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const bridge = { port: 12345, token: 'test', endpointId: 'A', transportMode: 'cdp' };
  installWindow(t, { [WINDOW_BRIDGE_KEY]: bridge, fetch: async () => { calls++; return response({ ok: true }); } });
  const previousState = telemetryStore.getState();
  t.after(() => { stopAsyncTelemetryLoop(); telemetryStore.setState(previousState, { sync: true }); });
  const context = captureEndpointContext();
  const pending = assert.rejects(callSidecarApi('/api/telemetry', { context, cdpTimeoutMs: 20 }), { name: 'AbortError' });
  bridge.endpointId = 'B';
  resetTelemetryForEndpointSwitch();
  bridge.endpointId = 'A';
  resetTelemetryForEndpointSwitch();
  t.mock.timers.tick(20);
  await pending;
  assert.equal(calls, 0);
  assert.equal(context.isValid(), false);
  const read = callSidecarApi('/api/telemetry', { context: captureEndpointContext(), cdpTimeoutMs: 20 });
  t.mock.timers.tick(20);
  assert.deepEqual(await read, { ok: true });
  assert.equal(calls, 1);
});

test('frontend:F01: queued global saves and reset survive endpoint changes in their original order', async (t) => {
  const previousState = telemetryStore.getState();
  t.after(() => { stopAsyncTelemetryLoop(); telemetryStore.setState(previousState, { sync: true }); });
  telemetryStore.setState({ telemetry: { settings: { themeAccent: 'blue' } } }, { sync: true });
  const sent = [];
  let finishFirst;
  installWindow(t, { sidecar: { fetch: async (url, options) => {
    if (url.startsWith('/api/telemetry')) return response({ settings: { themeAccent: 'blue' }, activeConversation: { agents: [], recentSteps: [] }, conversations: [] });
    sent.push({ url, body: JSON.parse(options.body) });
    if (sent.length === 1) return new Promise((resolve) => { finishFirst = resolve; });
    return response({ settings: { themeAccent: 'blue' } });
  } } });
  const first = saveSettingsPatch({ themeAccent: 'violet' });
  const second = saveSettingsPatch({ themeAccent: 'emerald' });
  const reset = resetAllSettings();
  await setImmediate();
  assert.equal(sent.length, 1);
  resetTelemetryForEndpointSwitch();
  finishFirst(response({ settings: { themeAccent: 'violet' } }));
  await Promise.all([first, second, reset]);
  assert.deepEqual(sent.map((request) => request.url), ['/api/settings', '/api/settings', '/api/settings/reset']);
  assert.deepEqual(sent.slice(0, 2).map((request) => request.body.themeAccent), ['violet', 'emerald']);
});


test('frontend:F02: malformed 404 bodies do not impersonate unregistered routes', async (t) => {
  let calls = 0;
  installWindow(t, { sidecar: { fetch: async () => { calls++; return new Response('{broken', { status: 404 }); } } });
  await assert.rejects(requestSessionMigration({}), (error) => error.httpStatus === 404 && error.cause instanceof SyntaxError);
  assert.equal(calls, 1);
  calls = 0;
  globalThis.window.sidecar.fetch = async () => { calls++; return calls === 1 ? new Response('Not found', { status: 404 }) : response({ ok: true }); };
  assert.deepEqual(await requestSessionMigration({}), { ok: true });
  assert.equal(calls, 2);
});


test('frontend:F01: failed queued saves preserve newer values and other optimistic fields', async (t) => {
  const previousState = telemetryStore.getState();
  t.after(() => { stopAsyncTelemetryLoop(); telemetryStore.setState(previousState, { sync: true }); });
  for (const secondPatch of [{ fontScale: 'lg' }, { themeAccent: 'emerald' }]) {
    telemetryStore.setState({ telemetry: { settings: { themeAccent: 'blue', fontScale: 'md' } } }, { sync: true });
    let rejectFirst;
    let calls = 0;
    const failure = new Error('first save failed');
    const previousWindow = globalThis.window;
    globalThis.window = { sidecar: { fetch: async (_url, options) => {
      calls++;
      if (calls === 1) return new Promise((_resolve, reject) => { rejectFirst = reject; });
      return response({ settings: JSON.parse(options.body) });
    } } };
    try {
      const first = assert.rejects(saveSettingsPatch({ themeAccent: 'violet' }), (error) => error === failure);
      const second = saveSettingsPatch(secondPatch);
      await setImmediate();
      rejectFirst(failure);
      await Promise.all([first, second]);
      assert.equal(calls, 2);
      const settings = telemetryStore.getState().telemetry.settings;
      for (const [key, value] of Object.entries(secondPatch)) assert.equal(settings[key], value);
      if (!secondPatch.themeAccent) assert.equal(settings.themeAccent, 'blue');
    } finally {
      globalThis.window = previousWindow;
    }
  }
});


test('frontend:F01: settings wrapper, legacy direct result and no-echo result keep their contracts', async (t) => {
  const previousState = telemetryStore.getState();
  t.after(() => { stopAsyncTelemetryLoop(); telemetryStore.setState(previousState, { sync: true }); });
  let currentResult;
  installWindow(t, { sidecar: { fetch: async () => response(currentResult) } });
  for (const result of [{ settings: { language: 'en-US' } }, { language: 'en-US' }, { ok: true }]) {
    currentResult = result;
    telemetryStore.setState({ telemetry: { settings: { language: 'zh-CN', fontScale: 'md' } } }, { sync: true });
    await saveSettingsPatch({ language: 'en-US' });
    assert.equal(telemetryStore.getState().telemetry.settings.language, 'en-US');
    assert.equal(telemetryStore.getState().telemetry.settings.fontScale, 'md');
  }
});

test('frontend:F02: explicit bridge token rejection permits one CDP write dispatch', async (t) => {
  let calls = 0;
  const bridge = { port: 12345, token: 'test', transportMode: 'http' };
  installWindow(t, { [WINDOW_BRIDGE_KEY]: bridge, fetch: async () => { calls++; return response({ error: 'Invalid bridge token' }, 403); } });
  const pending = callSidecarApi('/api/settings', { method: 'POST', body: { language: 'en-US' } });
  await setImmediate();
  assert.equal(bridge.rpcQueue.length, 1);
  const request = bridge.rpcQueue.shift();
  deliverCdpBridgeResponses([{ id: request.id, ok: true, data: { ok: true } }]);
  assert.deepEqual(await pending, { ok: true });
  assert.equal(calls, 1);
});

const deferredResponse = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function restoreTelemetry(t) {
  const previous = telemetryStore.getState();
  resetTelemetryForEndpointSwitch();
  t.after(() => { stopAsyncTelemetryLoop(); telemetryStore.setState(previous, { sync: true }); });
}

test('frontend:R01: unknown and business 404 writes are never replayed', async (t) => {
  let calls = 0, body;
  installWindow(t, { sidecar: { fetch: async () => { calls++; return new Response(body, { status: 404 }); } } });
  for (body of ['{"message":"requested session record absent"}', '{}', '', '{"error":"record absent"}', '{"ok":false,"error":"Not found"}']) {
    calls = 0;
    await assert.rejects(requestSessionMigration({}), { httpStatus: 404 });
    assert.equal(calls, 1, body);
  }
});

test('frontend:R14: network recovery followed by definite route 404 still dispatches compatibility once', async (t) => {
  const bridge = { port: 12345, token: 'test', transportMode: 'http' };
  const network = new TypeError('Failed to fetch');
  let calls = 0;
  installWindow(t, { [WINDOW_BRIDGE_KEY]: bridge, fetch: async () => { calls++; throw network; } });
  const task = requestSessionMigration({ ids: ['fake'] });
  // Writes do not recover from unknown network results; use the catalog GET for the recovery path.
  await assert.rejects(task, error => error === network);
  const { requestMigrationCatalog } = await import('../src/api/sessionApi.js');
  const catalog = requestMigrationCatalog();
  await setImmediate();
  const read = bridge.rpcQueue.shift();
  deliverCdpBridgeResponses([{ id: read.id, ok: false, status: 404, error: 'Not found' }]);
  await setImmediate();
  const compatibility = bridge.rpcQueue.shift();
  assert.equal(compatibility.path, '/api/settings');
  assert.equal(compatibility.method, 'POST');
  deliverCdpBridgeResponses([{ id: compatibility.id, ok: true, data: { ok: true } }]);
  assert.deepEqual(await catalog, { ok: true });
  assert.equal(calls, 2);
});

test('frontend:R15: GET recovery and business compatibility retain both original errors and causes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = new TypeError('fetch failed', { cause: Object.assign(new Error('socket one'), { code: 'ECONNRESET' }) });
  const last = new TypeError('fetch failed', { cause: Object.assign(new Error('socket two'), { code: 'ECONNREFUSED' }) });
  let calls = 0;
  installWindow(t, { sidecar: { fetch: async () => { throw ++calls === 1 ? first : last; } } });
  const pending = assert.rejects(callSidecarApi('/api/error-chain'), error => error === last && error.previousErrors[0] === first && error.cause.code === 'ECONNREFUSED' && error.previousErrors[0].cause.code === 'ECONNRESET');
  await setImmediate(); t.mock.timers.tick(180); await pending;
  calls = 0;
  globalThis.window.sidecar.fetch = async () => ++calls === 1 ? response({ error: 'Not found' }, 404) : Promise.reject(last);
  await assert.rejects(requestSessionMigration({}), error => error === last && error.previousErrors.at(-1).httpStatus === 404 && error.cause.code === 'ECONNREFUSED');
});

test('frontend:R02: CDP queued shared saves survive endpoint changes in order without replaying sent writes', async (t) => {
  restoreTelemetry(t);
  const { createOverlaySessionSync } = await import('../src/components/layout/overlay/overlaySessionSync.js');
  const bridge = { port: 12345, token: 'test', transportMode: 'cdp', endpointId: 'local' };
  installWindow(t, { [WINDOW_BRIDGE_KEY]: bridge, fetch: async () => response({ settings: {} }) });
  telemetryStore.setState({ telemetry: { settings: { themeAccent: 'blue', language: 'en-US' } } });
  const sync = createOverlaySessionSync({ isDisposed: () => false, ensureCapsuleDocked() {} });
  const first = saveSettingsPatch({ themeAccent: 'violet' });
  const second = saveSettingsPatch({ language: 'zh-CN' });
  await setImmediate();
  const id = bridge.rpcQueue[0].id;
  sync.updateBridge({ port: bridge.port, token: bridge.token, endpointId: 'remote' });
  assert.equal(bridge.rpcQueue[0].id, id);
  await setImmediate();
  bridge.transportMode = 'cdp';
  const one = bridge.rpcQueue.shift();
  deliverCdpBridgeResponses([{ id: one.id, ok: true, data: { ok: true } }]);
  await first; await setImmediate();
  assert.equal(bridge.rpcQueue[0].body.language, 'zh-CN');
  const two = bridge.rpcQueue.shift();
  sync.updateBridge({ port: bridge.port, token: bridge.token, endpointId: 'local' });
  assert.ok(bridge.rpcPending.has(two.id));
  deliverCdpBridgeResponses([{ id: two.id, ok: true, data: { ok: true } }]);
  await second;
  assert.equal(bridge.rpcQueue.filter(item => item.method === 'POST').length, 0);
});

test('frontend:R07: failed consecutive saves return to confirmed values, including normalized older successes', async (t) => {
  restoreTelemetry(t);
  const requests = [];
  installWindow(t, { sidecar: { fetch: () => { const task = deferredResponse(); requests.push(task); return task.promise; } } });
  for (const firstSucceeds of [false, true]) {
    requests.length = 0;
    telemetryStore.setState({ telemetry: { settings: { themeAccent: 'blue' } } });
    const one = saveSettingsPatch({ themeAccent: 'violet' });
    const two = saveSettingsPatch({ themeAccent: 'emerald' });
    const failure = new Error('save rejected');
    const result = Promise.allSettled([one, two]);
    await setImmediate();
    if (firstSucceeds) requests[0].resolve(response({ settings: { themeAccent: 'amber' } }));
    else requests[0].reject(failure);
    await setImmediate();
    assert.equal(telemetryStore.getState().telemetry.settings.themeAccent, 'emerald');
    requests[1].reject(failure);
    await result;
    assert.equal(telemetryStore.getState().telemetry.settings.themeAccent, firstSucceeds ? 'amber' : 'blue');
  }
});

test('frontend:R08: full range and CLI snapshots preserve pending changes and no-echo commits', async (t) => {
  restoreTelemetry(t);
  const { triggerCliStatusLineAction } = await import('../src/store/maintenanceActions.js');
  for (const source of ['range', 'cli']) {
    const save = deferredResponse();
    const full = { settings: { themeAccent: 'blue' }, consumption: { selectedRange: { key: '7d' }, revision: 1 } };
    installWindow(t, { sidecar: { fetch: async (path, options = {}) => {
      if (path === '/api/settings' && JSON.parse(options.body).themeAccent) return save.promise;
      return response(full);
    } } });
    telemetryStore.setState({ selectedTimeRange: 'today', telemetry: { settings: { themeAccent: 'blue' } } });
    const saving = saveSettingsPatch({ themeAccent: 'violet' });
    if (source === 'range') await selectConsumptionTimeRange('7d');
    else await triggerCliStatusLineAction('restore');
    assert.equal(telemetryStore.getState().telemetry.settings.themeAccent, 'violet');
    save.resolve(response({ ok: true })); await saving;
    assert.equal(telemetryStore.getState().telemetry.settings.themeAccent, 'violet');
    stopAsyncTelemetryLoop();
  }
});

test('frontend:R04: invalidation revokes late preset and range producers even at the same usage revision', async (t) => {
  restoreTelemetry(t);
  const { clearConsumptionRangeCache } = await import('../src/store/telemetryActions.js');
  let preset, range;
  let data = { account: { email: 'A' }, settings: {}, consumption: { selectedRange: { key: 'today' }, revision: 42 } };
  installWindow(t, { sidecar: { fetch: async path => {
    const scope = new URL(path, 'http://local').searchParams.get('scope');
    if (scope === 'consumption-presets') { preset = deferredResponse(); return preset.promise; }
    if (scope === 'consumption') { range = deferredResponse(); return range.promise; }
    return response(data);
  } } });
  await fetchTelemetry();
  const prefetch = prefetchConsumptionPresets();
  const selecting = selectConsumptionTimeRange('7d');
  data = { ...data, account: { email: 'B' } };
  await fetchTelemetry();
  preset.resolve(response({ scope: 'consumption-presets', usageRevision: 42, ranges: { '7d': { selectedRange: { key: '7d' }, account: { owner: 'A' } } } }));
  range.resolve(response({ scope: 'consumption', usageRevision: 42, consumption: { selectedRange: { key: '7d' }, account: { owner: 'A' } } }));
  await Promise.all([prefetch, selecting]);
  assert.equal(getConsumptionRangeCacheEntry('7d'), undefined);
  assert.equal(telemetryStore.getState().telemetry.account.email, 'B');
  const next = prefetchConsumptionPresets();
  clearConsumptionRangeCache();
  preset.resolve(response({ scope: 'consumption-presets', ranges: { '7d': { selectedRange: { key: '7d' } } } }));
  assert.equal(await next, false);
});

test('frontend:R05: completed account range caches use the current conversation session presets with zero requests', async (t) => {
  restoreTelemetry(t);
  const { selectConversation } = await import('../src/store/telemetryActions.js');
  let calls = 0;
  telemetryStore.setState({ selectedTimeRange: 'today', telemetry: { activeConversation: { cascadeId: 'A' }, consumption: { revision: 42 } } });
  recordConsumptionSliceToCache({ selectedRange: { key: '7d' }, revision: 42, session: { totalTokens: 71 }, account: { totalTokens: 1000 } }, [], { conversationId: 'A' });
  installWindow(t, { sidecar: { fetch: async () => { calls++; return response({ scope: 'conversation', activeConversation: { cascadeId: 'B', agents: [], recentSteps: [] }, consumption: { session: { totalTokens: 22 }, sessionPresets: { '7d': { totalTokens: 72 } } } }); } } });
  await selectConversation('B');
  await selectConsumptionTimeRange('7d');
  const cons = telemetryStore.getState().telemetry.consumption;
  assert.equal(calls, 1);
  assert.equal(cons.session.totalTokens, 72);
  assert.equal(cons.account.totalTokens, 1000);
});

test('frontend:R09: force refresh projects the current range after its minimum display delay', async (t) => {
  restoreTelemetry(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  telemetryStore.setState({ selectedTimeRange: 'today', telemetry: { consumption: { revision: 42 } } });
  recordConsumptionSliceToCache({ selectedRange: { key: '7d' }, revision: 42, account: { totalTokens: 700 } }, []);
  installWindow(t, { sidecar: { fetch: async () => response({ consumption: { selectedRange: { key: 'today' }, revision: 42, account: { totalTokens: 1 } } }) } });
  const task = fetchTelemetry({ force: true });
  await setImmediate();
  await selectConsumptionTimeRange('7d');
  t.mock.timers.tick(220);
  await task;
  assert.equal(telemetryStore.getState().selectedTimeRange, '7d');
  assert.equal(telemetryStore.getState().telemetry.consumption.selectedRange.key, '7d');
  assert.equal(telemetryStore.getState().telemetry.consumption.account.totalTokens, 700);
});

test('frontend:R10: old endpoint rebuild never clears or refreshes the current endpoint', async (t) => {
  restoreTelemetry(t);
  const { rebuildTrajectoryCache } = await import('../src/store/maintenanceActions.js');
  const rebuild = deferredResponse(), reads = [];
  installWindow(t, { sidecar: { fetch: async path => { reads.push(path); return rebuild.promise; } } });
  const task = assert.rejects(rebuildTrajectoryCache(), { name: 'AbortError' });
  resetTelemetryForEndpointSwitch();
  recordConsumptionSliceToCache({ selectedRange: { key: '7d' }, revision: 3 }, []);
  rebuild.resolve(response({ ok: true, owner: 'A' }));
  await task;
  assert.deepEqual(reads, ['/api/cache/rebuild']);
  assert.equal(getConsumptionRangeCacheEntry('7d').revision, 3);
});

test('frontend:R11: stop revokes ordinary reads, force reads and existing display delays', async (t) => {
  restoreTelemetry(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  for (const timing of ['poll', 'force-read', 'force-delay']) {
    const pending = deferredResponse();
    installWindow(t, { sidecar: { fetch: () => pending.promise } });
    telemetryStore.setState({ telemetry: { settings: { language: 'en-US' } }, syncState: 'idle' });
    const task = fetchTelemetry({ force: timing !== 'poll' });
    if (timing === 'force-delay') {
      pending.resolve(response({ settings: { language: 'zh-CN' } }));
      await setImmediate();
    }
    stopAsyncTelemetryLoop();
    const stopped = telemetryStore.getState();
    pending.resolve(response({ settings: { language: 'zh-CN' } }));
    await task;
    t.mock.timers.tick(10000); await setImmediate();
    assert.equal(telemetryStore.getState(), stopped);
  }
  window.sidecar.fetch = async () => response({ settings: { language: 'ja-JP' } });
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().telemetry.settings.language, 'ja-JP');
});

test('frontend:R16: export and reveal report Forbidden origin once and do not attempt another save path', async (t) => {
  const { exportTextFileWithFeedback, revealExportedFile } = await import('../src/core/fileExportClient.js');
  const { uiStore } = await import('../src/store/uiStore.js');
  const before = uiStore.getState(); t.after(() => uiStore.setState(before, { sync: true }));
  const logged = [], calls = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));
  installWindow(t, { sidecar: { fetch: async path => { calls.push(path); return response({ error: 'Forbidden origin' }, 403); } } });
  assert.equal((await exportTextFileWithFeedback('test.json', '{}')).ok, false);
  assert.equal(await revealExportedFile('fake.json'), false);
  assert.deepEqual(calls, ['/api/export-file', '/api/reveal-file']);
  assert.equal(logged.length, 2);
  assert.ok(logged.every(entry => entry[1].httpStatus === 403 && entry[1].message === 'Forbidden origin'));
  window.sidecar.fetch = async () => response({ fallbackBrowser: true }, 403);
  await exportTextFileWithFeedback('test.json', '{}');
  await revealExportedFile('fake.json');
  assert.equal(logged.length, 2);
});

test('frontend:R08: an accepted full range response can invalidate its own account scope and still commit', async (t) => {
  restoreTelemetry(t);
  let payload = { account: { email: 'A' }, settings: {}, consumption: { selectedRange: { key: 'today' }, revision: 42 } };
  installWindow(t, { sidecar: { fetch: async () => response(payload) } });
  await fetchTelemetry();
  payload = { account: { email: 'B' }, settings: {}, consumption: { selectedRange: { key: '7d' }, revision: 42 } };
  await selectConsumptionTimeRange('7d');
  assert.equal(telemetryStore.getState().telemetry.account.email, 'B');
  assert.equal(telemetryStore.getState().telemetry.consumption.selectedRange.key, '7d');
});

test('frontend:R11: valid completed range caches survive polling restart and ordinary polls do not strand force feedback', async (t) => {
  restoreTelemetry(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  recordConsumptionSliceToCache({ selectedRange: { key: '7d' }, revision: 1 }, []);
  stopAsyncTelemetryLoop();
  assert.equal(getConsumptionRangeCacheEntry('7d').revision, 1);
  installWindow(t, { sidecar: { fetch: async () => response({ settings: {} }) } });
  const force = fetchTelemetry({ force: true });
  await setImmediate(); t.mock.timers.tick(220); await force;
  assert.equal(telemetryStore.getState().syncState, 'synced');
  await fetchTelemetry();
  t.mock.timers.tick(1100);
  assert.equal(telemetryStore.getState().syncState, 'idle');
});

test('frontend:R15: CDP terminal errors retain the HTTP network error alongside an existing cause', async (t) => {
  const first = new TypeError('fetch failed', { cause: Object.assign(new Error('first socket'), { code: 'ECONNRESET' }) });
  const last = new Error('CDP business failure', { cause: new Error('CDP original cause') });
  const bridge = { port: 12345, token: 'test' };
  installWindow(t, { [WINDOW_BRIDGE_KEY]: bridge, fetch: async () => { throw first; } });
  const rejected = assert.rejects(callSidecarApi('/api/cdp-chain'), error => error === last && error.previousErrors[0] === first && error.cause.message === 'CDP original cause');
  await setImmediate();
  const request = bridge.rpcQueue.shift();
  bridge.rpcPending.get(request.id).reject(last);
  bridge.rpcPending.delete(request.id);
  await rejected;
});

test('frontend:SafeContentFrame: skips location.reload in blob or host-injected frames and reloads standard http pages', async (t) => {
  restoreTelemetry(t);
  let reloads = 0;
  const makeLocation = (overrides = {}) => ({
    protocol: 'http:',
    href: 'http://127.0.0.1:29230/?token=test',
    search: '?token=test',
    reload: () => { reloads += 1; },
    ...overrides,
  });

  // 1. SafeContentFrame blob: document with host-injected sidecar config
  installWindow(t, {
    sidecar: { fetch: async () => response({ ok: true }) },
    __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'host-token' },
    location: makeLocation({ protocol: 'blob:', href: 'blob:http://localhost:29230/uuid-1', search: '' }),
  });
  assert.equal(canSafelyReloadSidecarWindow(), false);

  // 2. Host-injected config with empty query string even under http:
  globalThis.window.location = makeLocation({ protocol: 'http:', href: 'http://localhost:29230/', search: '' });
  assert.equal(canSafelyReloadSidecarWindow(), false);

  // 3. about:srcdoc / data: / blob: href fallback
  globalThis.window.__ANTIGRAVITY_SIDECAR_CONFIG__ = undefined;
  globalThis.window.location = makeLocation({ protocol: '', href: 'blob:https://example.invalid/abc', search: '' });
  assert.equal(canSafelyReloadSidecarWindow(), false);
  globalThis.window.location = makeLocation({ protocol: 'about:', href: 'about:srcdoc', search: '' });
  assert.equal(canSafelyReloadSidecarWindow(), false);

  // 4. Overlay mode never reloads host window
  globalThis.window = {
    [WINDOW_BRIDGE_KEY]: { port: 12345, token: 'bridge-token' },
    location: makeLocation(),
  };
  assert.equal(canSafelyReloadSidecarWindow(), false);

  // 5. fetchTelemetry skips reload inside SafeContentFrame when uiBundleVersion changes, then commits state
  let bundleVer = 1001;
  let nextEmail = 'first@example.test';
  globalThis.window = {
    sidecar: { fetch: async () => response({ uiBundleVersion: bundleVer, account: { email: nextEmail }, settings: {} }) },
    __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'host-token' },
    location: makeLocation({ protocol: 'blob:', href: 'blob:http://localhost:29230/uuid-2', search: '' }),
  };
  await fetchTelemetry();
  bundleVer = 1002;
  nextEmail = 'second@example.test';
  await fetchTelemetry();
  assert.equal(reloads, 0);
  assert.equal(telemetryStore.getState().telemetry.account.email, 'second@example.test');

  // 6. Standard http: page with token query still reloads on uiBundleVersion change
  globalThis.window.__ANTIGRAVITY_SIDECAR_CONFIG__ = undefined;
  globalThis.window.location = makeLocation();
  assert.equal(canSafelyReloadSidecarWindow(), true);
  bundleVer = 1003;
  await fetchTelemetry();
  assert.equal(reloads, 1);
});

test('frontend:SafeContentFrame: in-place hot-reload swaps styles/app atomically with fetch fallback and failure safety', async (t) => {
  const { createMockDom } = await import('./mock-dom.mjs');
  resetSidebarHotReloadState();
  t.after(() => resetSidebarHotReloadState());

  const prevDoc = globalThis.document;
  const prevBlob = globalThis.Blob;
  const prevCreateObjUrl = URL.createObjectURL;
  const prevRevokeObjUrl = URL.revokeObjectURL;
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.Blob = prevBlob;
    URL.createObjectURL = prevCreateObjUrl;
    URL.revokeObjectURL = prevRevokeObjUrl;
  });

  // Case 1: Primary <link> + <script> hot-swap inside blob: SafeContentFrame preserves nonce and removes stale tags
  {
    const { document, makeElement } = createMockDom();
    document.baseURI = 'http://127.0.0.1:29230/';
    const origLink = makeElement('link');
    origLink.rel = 'stylesheet';
    origLink.href = 'http://127.0.0.1:29230/styles.css?v=100';
    origLink.setAttribute('nonce', 'csp-nonce-1');
    document.head.appendChild(origLink);

    const origScript = makeElement('script');
    origScript.src = 'http://127.0.0.1:29230/app.js?v=100';
    origScript.setAttribute('nonce', 'csp-nonce-1');
    document.body.appendChild(origScript);

    let disposedOld = 0;
    let reloads = 0;
    let observedPendingVersion = '';
    const win = {
      sidecar: { fetch: async () => response({ ok: true }) },
      __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'tok' },
      location: { protocol: 'blob:', href: 'blob:http://localhost:29230/u-1', search: '', reload: () => { reloads += 1; } },
    };
    win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] = {
      generation: 1,
      pendingTargetBundleVersion: '',
      dispose: () => { disposedOld += 1; },
      captureState: () => ({ ui: { activeView: 'settings', settingsSubTab: 'other' } }),
    };
    installWindow(t, win);
    globalThis.document = document;

    const origHeadAppend = document.head.appendChild.bind(document.head);
    document.head.appendChild = (node) => {
      origHeadAppend(node);
      if (node.tagName === 'LINK') queueMicrotask(() => node.onload?.());
      return node;
    };
    const origBodyAppend = document.body.appendChild.bind(document.body);
    document.body.appendChild = (node) => {
      origBodyAppend(node);
      if (node.tagName === 'SCRIPT') {
        queueMicrotask(() => {
          const prev = win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY];
          observedPendingVersion = prev.pendingTargetBundleVersion;
          prev.dispose();
          win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] = { generation: 2, dispose() {}, captureState: () => null };
          node.onload?.();
        });
      }
      return node;
    };

    const ok = await reloadSidecarBundleInPlace('200-abc');
    assert.equal(ok, true);
    assert.equal(reloads, 0);
    assert.equal(disposedOld, 1);
    assert.equal(observedPendingVersion, '200-abc');
    const links = document.querySelectorAll('link');
    const scripts = document.querySelectorAll('script');
    assert.equal(links.length, 1);
    assert.equal(links[0].href, 'http://127.0.0.1:29230/styles.css?v=200-abc');
    assert.equal(links[0].getAttribute('nonce'), 'csp-nonce-1');
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].src, 'http://127.0.0.1:29230/app.js?v=200-abc');
    assert.equal(scripts[0].getAttribute('nonce'), 'csp-nonce-1');
  }

  // Case 2: Primary <link>/<script> failure falls back to sidecar.fetch -> <style> + blob: script
  {
    resetSidebarHotReloadState();
    const { document, makeElement } = createMockDom();
    document.baseURI = 'http://127.0.0.1:29230/';
    const origLink = makeElement('link');
    origLink.rel = 'stylesheet';
    origLink.href = '/styles.css?v=200';
    document.head.appendChild(origLink);
    const origScript = makeElement('script');
    origScript.src = '/app.js?v=200';
    document.body.appendChild(origScript);

    const revoked = [];
    URL.createObjectURL = () => 'blob:http://127.0.0.1:29230/hot-js-1';
    URL.revokeObjectURL = (u) => revoked.push(u);

    const fetchedUrls = [];
    const win = {
      sidecar: {
        fetch: async (url) => {
          fetchedUrls.push(String(url));
          if (String(url).includes('styles.css')) return { ok: true, status: 200, text: async () => 'body { color: inherit; }' };
          if (String(url).includes('app.js')) return { ok: true, status: 200, text: async () => '(() => {})();' };
          return { ok: false, status: 404, text: async () => '' };
        },
      },
      __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'tok' },
      location: { protocol: 'blob:', href: 'blob:http://localhost:29230/u-2', search: '' },
    };
    win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] = { generation: 2, pendingTargetBundleVersion: '', dispose() {}, captureState: () => null };
    installWindow(t, win);
    globalThis.document = document;

    const origHeadAppend = document.head.appendChild.bind(document.head);
    document.head.appendChild = (node) => {
      origHeadAppend(node);
      if (node.tagName === 'LINK') queueMicrotask(() => node.onerror?.());
      return node;
    };
    const origBodyAppend = document.body.appendChild.bind(document.body);
    document.body.appendChild = (node) => {
      origBodyAppend(node);
      if (node.tagName === 'SCRIPT') {
        queueMicrotask(() => {
          if (String(node.src || '').startsWith('blob:')) {
            win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] = { generation: 3, dispose() {}, captureState: () => null };
            node.onload?.();
          } else {
            node.onerror?.();
          }
        });
      }
      return node;
    };

    const ok = await reloadSidecarBundleInPlace('300-def');
    assert.equal(ok, true);
    assert.equal(fetchedUrls.length, 2);
    assert.deepEqual(revoked, ['blob:http://127.0.0.1:29230/hot-js-1']);
    assert.equal(document.querySelectorAll('link').length, 0);
    const hotStyles = document.querySelectorAll(`style[${SIDEBAR_HOT_RELOAD_ATTR}="css"]`);
    assert.equal(hotStyles.length, 1);
    assert.equal(hotStyles[0].textContent, 'body { color: inherit; }');
  }

  // Case 3: Script load/handoff failure keeps live runtime intact (zero blank screen) and enforces failure cooldown
  {
    resetSidebarHotReloadState();
    const { document, makeElement } = createMockDom();
    document.baseURI = 'http://127.0.0.1:29230/';
    const origLink = makeElement('link');
    origLink.rel = 'stylesheet';
    origLink.href = '/styles.css?v=300';
    document.head.appendChild(origLink);
    const origScript = makeElement('script');
    origScript.src = '/app.js?v=300';
    document.body.appendChild(origScript);

    let disposedOld = 0;
    const win = {
      sidecar: { fetch: async () => ({ ok: false, status: 503, text: async () => '' }) },
      __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'tok' },
      location: { protocol: 'blob:', href: 'blob:http://localhost:29230/u-3', search: '' },
    };
    const liveHandle = { generation: 3, pendingTargetBundleVersion: '', dispose: () => { disposedOld += 1; } };
    win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY] = liveHandle;
    installWindow(t, win);
    globalThis.document = document;

    const origHeadAppend = document.head.appendChild.bind(document.head);
    document.head.appendChild = (node) => {
      origHeadAppend(node);
      if (node.tagName === 'LINK') queueMicrotask(() => node.onload?.());
      return node;
    };
    let scriptAppends = 0;
    const origBodyAppend = document.body.appendChild.bind(document.body);
    document.body.appendChild = (node) => {
      origBodyAppend(node);
      if (node.tagName === 'SCRIPT') {
        scriptAppends += 1;
        queueMicrotask(() => node.onerror?.());
      }
      return node;
    };

    const first = await reloadSidecarBundleInPlace('400-fail', { nowMs: 50_000 });
    assert.equal(first, false);
    assert.equal(disposedOld, 0);
    assert.equal(win[SIDEBAR_HOT_RELOAD_RUNTIME_KEY], liveHandle);
    assert.equal(liveHandle.pendingTargetBundleVersion, '');
    assert.equal(document.querySelectorAll('script').length, 1);
    assert.equal(document.querySelectorAll('script')[0], origScript);

    // Same version within cooldown is skipped without re-inserting scripts
    const skipped = await reloadSidecarBundleInPlace('400-fail', { nowMs: 52_000 });
    assert.equal(skipped, false);
    assert.equal(scriptAppends, 1);
  }
});

test('frontend:F02: local HTTPS overlay recovers from CDP timeout back to HTTP while HTTPS Remote-SSH stays strictly in CDP mode', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  // 1. Local Antigravity 2.0 HTTPS window: transient standby network error flips to CDP, then CDP timeout heals back to HTTP
  let localFetchCalls = 0;
  let failFirstHttp = true;
  const localHttpsBridge = {
    port: 43823,
    token: 'local-tok',
    endpointId: 'local',
    isRemoteEndpoint: false,
    transportMode: 'http',
  };
  installWindow(t, {
    location: { protocol: 'https:', origin: 'https://127.0.0.1:49784' },
    [WINDOW_BRIDGE_KEY]: localHttpsBridge,
    fetch: async () => {
      localFetchCalls += 1;
      if (failFirstHttp) {
        failFirstHttp = false;
        throw new TypeError('Failed to fetch');
      }
      return response({ ok: true, recovered: 'http' });
    },
  });

  const localReq = callSidecarApi('/api/telemetry?includeSteps=0', { cdpTimeoutMs: 50 });
  await setImmediate();
  assert.equal(localHttpsBridge.transportMode, 'cdp', 'Transient HTTP failure enters CDP fallback');
  assert.equal(localHttpsBridge.rpcQueue.length, 1);

  t.mock.timers.tick(50);
  const localOut = await localReq;
  assert.deepEqual(localOut, { ok: true, recovered: 'http' });
  assert.equal(localHttpsBridge.transportMode, 'http', 'Local HTTPS window heals back to HTTP after CDP timeout');
  assert.equal(localFetchCalls, 2);

  // 2. HTTPS Remote-SSH window: CDP timeout MUST NOT issue a blocked http://127.0.0.1 fetch
  let remoteFetchCalls = 0;
  const remoteHttpsBridge = {
    port: 43823,
    token: 'remote-tok',
    endpointId: 'remote:ssh-gpu-1',
    isRemoteEndpoint: true,
    transportMode: 'cdp',
  };
  globalThis.window = {
    location: { protocol: 'https:', origin: 'https://127.0.0.1:49785' },
    [WINDOW_BRIDGE_KEY]: remoteHttpsBridge,
    fetch: async () => {
      remoteFetchCalls += 1;
      return response({ ok: true });
    },
  };

  const remoteReq = assert.rejects(
    callSidecarApi('/api/telemetry?includeSteps=0', { cdpTimeoutMs: 50 }),
    { code: 'CDP_TIMEOUT' }
  );
  await setImmediate();
  assert.equal(remoteHttpsBridge.rpcQueue.length, 1);
  t.mock.timers.tick(50);
  await remoteReq;
  assert.equal(remoteFetchCalls, 0, 'HTTPS Remote-SSH must stay strictly in CDP mode on timeout');
  assert.equal(remoteHttpsBridge.transportMode, 'cdp');
});

test('maintenanceApi propagates extended cdpTimeoutMs budgets and triggerPluginUpdate polls async 202 acceptance cleanly', async (t) => {
  // 1. Extended CDP timeouts prevent premature 10s failures on maintenance endpoints
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cdpBridge = {
    port: 43823,
    token: 'cdp-maint-tok',
    endpointId: 'remote:test-node',
    isRemoteEndpoint: true,
    transportMode: 'cdp',
  };
  installWindow(t, {
    location: { protocol: 'https:', origin: 'https://127.0.0.1:49800' },
    [WINDOW_BRIDGE_KEY]: cdpBridge,
    fetch: async () => response({ ok: true }),
  });

  const slowCases = [
    { fn: () => postPluginUpdate(), timeoutMs: 60000, label: 'postPluginUpdate' },
    { fn: () => postCacheRebuild(), timeoutMs: 60000, label: 'postCacheRebuild' },
    { fn: () => postCloudSync(), timeoutMs: 25000, label: 'postCloudSync' },
    { fn: () => postFxSync(), timeoutMs: 20000, label: 'postFxSync' },
    { fn: () => postBridgeRelaunch({ action: 'probe' }), timeoutMs: 20000, label: 'postBridgeRelaunch' },
  ];
  for (const tc of slowCases) {
    let settled = false;
    const promise = tc.fn().catch((err) => {
      settled = true;
      return err;
    });
    await setImmediate();
    t.mock.timers.tick(tc.timeoutMs - 1);
    await setImmediate();
    assert.equal(settled, false, `${tc.label} must not time out before ${tc.timeoutMs}ms`);
    t.mock.timers.tick(1);
    const err = await promise;
    assert.equal(err?.code, 'CDP_TIMEOUT', `${tc.label} should time out cleanly at ${tc.timeoutMs}ms`);
  }
  t.mock.timers.reset();

  // 2. triggerPluginUpdate polls /api/telemetry after 202 accepted and handles upgrade, concurrent click, and error notices
  let telemetryCount = 0;
  let scenario = 'success';
  const httpBridge = {
    port: 43824,
    token: 'http-maint-tok',
    endpointId: 'local',
    isRemoteEndpoint: false,
    transportMode: 'http',
  };
  installWindow(t, {
    location: { protocol: 'http:', origin: 'http://127.0.0.1:43824' },
    [WINDOW_BRIDGE_KEY]: httpBridge,
    fetch: async (url) => {
      const target = String(url || '');
      if (target.includes('/api/plugin-update')) {
        if (scenario === 'concurrent') {
          return response({
            ok: true,
            accepted: true,
            inProgress: true,
            alreadyUpdating: true,
            previousVersion: '1.6.4',
            startedAtMs: Date.now() - 200,
            cloudStatus: { isUpdating: true, currentPluginVersion: '1.6.4' },
          }, 202);
        }
        return response({
          ok: true,
          accepted: true,
          inProgress: true,
          previousVersion: '1.6.4',
          startedAtMs: Date.now(),
          cloudStatus: { isUpdating: true, currentPluginVersion: '1.6.4' },
        }, 202);
      }
      if (target.includes('/api/telemetry')) {
        telemetryCount += 1;
        if (scenario === 'failure') {
          return response({
            cloudStatus: {
              isUpdating: false,
              currentPluginVersion: '1.6.4',
              lastUpdateError: '检测到未提交更改',
              lastUpdateResult: {
                ok: false,
                mode: 'git',
                message: '检测到未提交更改',
                updatedAtMs: Date.now() + 50,
              },
            },
          });
        }
        if (telemetryCount === 1) {
          return response({
            cloudStatus: { isUpdating: true, currentPluginVersion: '1.6.4' },
          });
        }
        return response({
          cloudStatus: {
            isUpdating: false,
            currentPluginVersion: '1.6.5',
            lastUpdateResult: {
              ok: true,
              mode: 'git',
              previousVersion: '1.6.4',
              currentVersion: '1.6.5',
              restarting: false,
              message: '已升级至 v1.6.5',
              updatedAtMs: Date.now() + 50,
            },
          },
        });
      }
      return response({});
    },
  });

  telemetryStore.setState({
    endpointId: 'local',
    telemetry: { cloudStatus: { currentPluginVersion: '1.6.4', isUpdating: false } },
  });
  uiStore.setState({ pluginUpdateNotice: null });

  const okRes = await triggerPluginUpdate({ pollIntervalMs: 15, maxWaitMs: 2000 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.currentVersion, '1.6.5');
  assert.equal(uiStore.getState().pluginUpdateNotice, null);

  scenario = 'failure';
  const failRes = await triggerPluginUpdate({ pollIntervalMs: 15, maxWaitMs: 2000 });
  assert.equal(failRes.ok, false);
  assert.equal(uiStore.getState().pluginUpdateNotice?.message, '检测到未提交更改');

  scenario = 'concurrent';
  telemetryCount = 0;
  const concurrentRes = await triggerPluginUpdate({ pollIntervalMs: 15, maxWaitMs: 2000 });
  assert.equal(concurrentRes.ok, true);
  assert.equal(concurrentRes.currentVersion, '1.6.5');
});
