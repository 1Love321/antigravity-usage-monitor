import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { checkBackend, readHarnessModuleFiles, scanBackendModule } from '../scripts/check-backend.mjs';
import { backendHarness, DEFAULT_METRICS_BINDINGS } from './backend-harness.mjs';
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';
import { BRIDGE_API_ROUTE_DEFS } from '../shared/window-bridge-protocol.mjs';
import { isLocalHostRequest } from '../backend/core/http-helpers.mjs';
import { withWritableSqliteDb } from '../backend/storage/sqlite/client.mjs';
import { createTrajectoryCacheStore } from '../backend/storage/cache/store.mjs';

const PANEL_DIR = fileURLToPath(new URL('../', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'um-backend-compat-'));
  const panel = join(root, 'sidecars', 'panel');
  mkdirSync(join(panel, 'scripts'), { recursive: true });
  mkdirSync(join(panel, 'test'));
  for (const name of ['backend', 'shared']) cpSync(join(PANEL_DIR, name), join(panel, name), { recursive: true });
  for (const name of ['main.mjs', 'mcp-entry.mjs', 'bridge-daemon.mjs', 'standalone.mjs', 'cli-statusline.mjs', 'cli-usage.mjs', 'cli-usage-hook.mjs', 'package.json', 'scripts/backend-layout.json', 'test/backend-harness.mjs']) {
    cpSync(join(PANEL_DIR, name), join(panel, name));
  }
  cpSync(join(PANEL_DIR, '../../pricing-catalog.json'), join(root, 'pricing-catalog.json'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return panel;
}

test('backend Wave 13 exact graph, original VM injection and native-only boundaries pass', () => {
  const result = checkBackend();
  assert.deepEqual(result, { wave: 13, modules: 159, vmModules: 116, nativeModules: 37, remainingLegacyFiles: 0, expectedLegacyImports: 0 });
  const harness = readFileSync(new URL('./backend-harness.mjs', import.meta.url), 'utf8');
  const files = readHarnessModuleFiles(harness);
  assert.ok(files.includes('backend/core/paths.mjs'));
  assert.ok(!files.includes('backend/runtime/standalone-server.mjs'));
  assert.ok(files.includes('backend/pricing/catalog.mjs'));
  for (const file of ['upstream/discovery', 'upstream/rpc', 'upstream/endpoints', 'upstream/proxy-transport', 'remote/ide-ssh', 'remote/ssh-probe']) {
    assert.ok(files.includes('backend/' + file + '.mjs'), file);
  }
  for (const file of ['cli/install', 'cli/terminal', 'cli/render', 'host/devtools-port-probe', 'host/theme-store']) {
    assert.ok(files.includes('backend/' + file + '.mjs'), file);
  }
  for (const file of ['launcher/common', 'launcher/windows', 'launcher/posix', 'launcher/configure', 'launcher/ide-argv',
    'host-i18n/http-fetch', 'host-i18n/rules', 'host-i18n/pack-manager', 'host-i18n/runtime-translator', 'host-i18n/service']) {
    assert.ok(files.includes('backend/' + file + '.mjs'), file);
  }
  const bridgeFiles = ['cloudcode-rewrites', 'cloudcode-proxy', 'targets', 'page-scripts', 'transports', 'window-rpc', 'context-sync', 'overlay-sync', 'window-sync', 'controller', 'hot-update-diff', 'hot-update-radar'];
  for (const file of bridgeFiles) {
    assert.ok(files.includes('backend/bridge/' + file + '.mjs'), file);
  }
  for (const file of ['safety/log-format', 'safety/log-reader', 'safety/scanner', 'quota/pools', 'quota/account-history',
    'quota/reservation-math', 'quota/reservation-estimates', 'quota/reservation-observe', 'quota/reservation-tracker']) {
    assert.ok(files.includes('backend/' + file + '.mjs'), file);
  }
  for (const file of ['scanner/local-sources', 'scanner/transcript-recovery', 'scanner/trajectory-steps', 'scanner/incremental-activity',
    'scanner/trajectory-refresh', 'scanner/conversation-family', 'scanner/background-drain', 'scanner/scan-conversations',
    'usage/calculation', 'usage/snapshots', 'usage/full', 'usage/selected']) {
    assert.ok(files.includes('backend/' + file + '.mjs'), file);
  }
  for (const file of ['accounts/credentials', 'accounts/keyring', 'accounts/vault-store', 'accounts/login', 'accounts/oauth/native-clients', 'accounts/oauth/requests', 'accounts/actions']) {
    assert.ok(files.includes('backend/' + file + '.mjs'), file);
  }
  const bridgeModules = bridgeFiles.map(file => [file, scanBackendModule(readFileSync(join(PANEL_DIR, 'backend/bridge', file + '.mjs'), 'utf8'))]);
  for (const symbol of ['resolveDevToolsPortCandidates', 'isSwarmBoardTarget']) {
    assert.deepEqual(bridgeModules.filter(([, module]) => module.exports.has(symbol)).map(([file]) => file), ['targets'], symbol);
  }
  for (const symbol of ['hasAnyLocalVsCodeAntigravityExtension', 'hasLocalAgyCli', 'hasLocalAgyCliPlugin',
    'hasVsCodeAntigravityExtension', 'hasVsCodeAntigravitySupport', 'hasVsCodeRemoteSshExtension', 'resolveVsCodeDevToolsPortCandidates']) {
    assert.ok(bridgeModules.every(([, module]) => !module.exports.has(symbol)), symbol);
  }
  assert.ok(!files.some(file => file.startsWith('backend/metrics/')));
  for (const file of ['backend/accounts/oauth/http.mjs', 'backend/runtime/sidecar-worker.mjs', 'backend/storage/cache/file-writer.mjs']) assert.ok(!files.includes(file));
  for (const file of ['cli/local-session', 'cli/statusline', 'host/vscode-support']) assert.ok(!files.includes('backend/' + file + '.mjs'), file);
  for (const file of [
    'backend/sessions/artifact-index.mjs',
    'backend/sessions/cleanup/artifacts.mjs',
    'backend/sessions/cleanup/family.mjs',
    'backend/sessions/cleanup/transaction.mjs',
    'backend/sessions/migration/artifacts.mjs',
    'backend/sessions/migration/catalog.mjs',
    'backend/sessions/migration/migrate.mjs',
    'backend/sessions/online-delete.mjs',
    'backend/sessions/pages.mjs',
    'backend/sessions/preview.mjs',
    'backend/sessions/readers.mjs',
    'backend/sessions/scan.mjs',
    'backend/sessions/storage/artifacts.mjs',
    'backend/sessions/storage/layout.mjs',
    'backend/sessions/storage/processes.mjs',
    'backend/runtime/session-page-worker.mjs',
    'backend/api/session-commands.mjs',
  ]) assert.ok(!files.includes(file), file);
  for (const file of [
    'backend/telemetry/agents.mjs',
    'backend/telemetry/fast-scopes.mjs',
    'backend/telemetry/service.mjs',
    'backend/telemetry/steps.mjs',
    'backend/telemetry/views.mjs',
  ]) assert.ok(files.includes(file), file);
  assert.equal(existsSync(join(PANEL_DIR, 'backend/config.mjs')), false);
  assert.equal(existsSync(join(PANEL_DIR, 'backend/telemetry-builder.mjs')), false);
  const service = scanBackendModule(readFileSync(join(PANEL_DIR, 'backend/telemetry/service.mjs'), 'utf8'));
  assert.ok(service.exports.has('inFlightRequests'));
  const api = scanBackendModule(readFileSync(join(PANEL_DIR, 'backend/api/telemetry.mjs'), 'utf8'));
  assert.ok(api.imports.some(item => item.specifier === '../telemetry/service.mjs' && item.clause.includes('inFlightRequests')));
  for (const file of [
    'backend/updater/staged-apply.mjs',
    'backend/updater/plugin-updater.mjs',
    'backend/api/accounts.mjs',
    'backend/api/router.mjs',
    'backend/api/sessions.mjs',
    'backend/api/settings.mjs',
    'backend/api/telemetry.mjs',
  ]) assert.ok(files.includes(file), file);
  assert.ok(!files.includes('backend/api/local-files.mjs'));
  const runtime = backendHarness();
  assert.equal(typeof runtime.executeTelemetryAction, 'function');
  assert.equal(typeof runtime.loadSettings(), 'object');
});

test('launcher common stays a leaf beneath platform adapters and configuration', () => {
  const common = scanBackendModule(readFileSync(join(PANEL_DIR, 'backend/launcher/common.mjs'), 'utf8'));
  for (const dependency of common.imports.filter(item => item.specifier.startsWith('.'))) {
    const target = posix.normalize(posix.join('backend/launcher', dependency.specifier));
    assert.doesNotMatch(target, /^backend\/launcher\/(?:configure|windows|posix)\.mjs$/, target);
  }
});

test('CLI installer stays independent of terminal copy and rendering modules', () => {
  const closure = new Set();
  function visit(file) {
    if (closure.has(file)) return;
    closure.add(file);
    const module = scanBackendModule(readFileSync(join(PANEL_DIR, file), 'utf8'));
    for (const dependency of module.imports.filter(item => item.specifier.startsWith('.'))) {
      visit(posix.normalize(posix.join(posix.dirname(file), dependency.specifier)));
    }
  }
  visit('backend/cli/install.mjs');
  assert.equal(closure.has('backend/cli/terminal.mjs'), false);
  assert.equal(closure.has('backend/cli/render.mjs'), false);
});

test('bridge constructor registers RPC synchronously and start/stop retain one owned initial timer', async t => {
  const panel = fixture(t);
  const script = `
    import assert from 'node:assert/strict';
    import { createWindowBridgeController } from ${JSON.stringify(pathToFileURL(join(panel, 'backend/bridge/controller.mjs')).href)};
    import { getRemoteWindowRpcInvoker } from ${JSON.stringify(pathToFileURL(join(panel, 'backend/upstream/endpoints.mjs')).href)};
    const active = new Set();
    const delays = [];
    const nativeSetTimeout = globalThis.setTimeout;
    const nativeClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (callback, delay, ...args) => {
      const timer = nativeSetTimeout(callback, delay, ...args);
      active.add(timer); delays.push(delay); return timer;
    };
    globalThis.clearTimeout = timer => { active.delete(timer); nativeClearTimeout(timer); };
    const controller = createWindowBridgeController({
      env: {}, homeDir: ${JSON.stringify(join(panel, '.host'))}, existsHostFn: () => false,
      getSettingsFn: () => ({ enableWindowOverlay: false, windowMountMode: 'sidebar' }),
      getBundleVersionFn: () => '1', bindRemoteRpcInvoker: true,
      handleApiRequest: async () => ({ status: 200, body: '{}' }), readAssetFn: async () => '',
    });
    assert.equal(getRemoteWindowRpcInvoker(), controller.invokeRemoteWindowRpc);
    assert.equal(active.size, 0);
    controller.start();
    assert.equal(getRemoteWindowRpcInvoker(), controller.invokeRemoteWindowRpc);
    assert.deepEqual(delays, [120]);
    assert.equal(active.size, 1);
    await controller.stop();
    assert.equal(active.size, 0);
    assert.equal(getRemoteWindowRpcInvoker(), null);
    globalThis.setTimeout = nativeSetTimeout;
    globalThis.clearTimeout = nativeClearTimeout;
    console.log('bridge-lifecycle-ok');
  `;
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, USAGE_MONITOR_DATA_DIR: join(panel, '.data'), ANTIGRAVITY_GEMINI_DIR: join(panel, '.gemini'),
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid' }, timeout: 15000,
  });
  assert.match(result.stdout, /bridge-lifecycle-ok/);
});

test('fixed CLI entry preserves the original public functions as direct owner bindings', async t => {
  const panel = fixture(t);
  const script = `
    import assert from 'node:assert/strict';
    import * as entry from ${JSON.stringify(pathToFileURL(join(panel, 'cli-statusline.mjs')).href)};
    import * as local from ${JSON.stringify(pathToFileURL(join(panel, 'backend/cli/local-session.mjs')).href)};
    import * as statusline from ${JSON.stringify(pathToFileURL(join(panel, 'backend/cli/statusline.mjs')).href)};
    assert.deepEqual(Object.keys(entry).sort(), ['resolveCliLocalSessionMetrics', 'parseCliStatusLineArgs',
      'buildPersistableStatusLineFlags', 'buildMergedCliCapsuleContext', 'runCliStatusLineMain'].sort());
    assert.equal(entry.resolveCliLocalSessionMetrics, local.resolveCliLocalSessionMetrics);
    for (const name of ['parseCliStatusLineArgs', 'buildPersistableStatusLineFlags', 'buildMergedCliCapsuleContext', 'runCliStatusLineMain']) {
      assert.equal(entry[name], statusline[name], name);
    }
    console.log('cli-entry-ok');
  `;
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, USAGE_MONITOR_DATA_DIR: join(panel, '.data'), ANTIGRAVITY_GEMINI_DIR: join(panel, '.gemini'),
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid' }, timeout: 15000,
  });
  assert.match(result.stdout, /cli-entry-ok/);
});

test('writable SQLite retries the complete callback and closes each handle without replacing the final error', () => {
  const previous = globalThis.DatabaseSync;
  let opened = 0, closed = 0, callbacks = 0;
  const pragmas = [];
  globalThis.DatabaseSync = class {
    constructor() { this.id = ++opened; }
    exec(sql) { pragmas.push(sql); }
    close() { closed++; }
  };
  try {
    const result = withWritableSqliteDb('fixture.db', db => {
      callbacks++;
      if (callbacks === 1) throw new Error('SQLITE_BUSY: database is locked');
      return db.id;
    });
    assert.equal(result, 2);
    assert.equal(callbacks, 2);
    assert.equal(opened, 2);
    assert.equal(closed, 2);
    assert.deepEqual(pragmas, ['PRAGMA busy_timeout = 3000;', 'PRAGMA busy_timeout = 3000;']);
    const finalError = new Error('SQLITE_BUSY: still locked');
    assert.throws(() => withWritableSqliteDb('fixture.db', () => { throw finalError; }, { maxAttempts: 2 }), error => error === finalError);
    assert.equal(opened, 4);
    assert.equal(closed, 4);
  } finally {
    if (previous === undefined) delete globalThis.DatabaseSync;
    else globalThis.DatabaseSync = previous;
  }
});

test('SSH tunnel handshake preserves protocol priority, 150ms retries and the original rejection', async () => {
  const source = readFileSync(new URL('../backend/remote/ssh-probe.mjs', import.meta.url), 'utf8');
  const delays = [];
  const { handshakeIdeSshTunnel } = runInNewContext(stripModuleSyntax(source) + '\n({ handshakeIdeSshTunnel });', {
    setTimeout(callback, delay) { delays.push(delay); callback(); },
  });
  const calls = [];
  const result = await handshakeIdeSshTunnel(async (...args) => {
    calls.push(args);
    return calls.length === 4;
  }, 45001, 9443, new Set([9443]), 'fixture-token');
  assert.equal(result, 'http://127.0.0.1:45001');
  assert.deepEqual(calls, [
    ['https://127.0.0.1:45001', 'fixture-token', 1200],
    ['https://127.0.0.1:45001', 'fixture-token', 1200],
    ['http://127.0.0.1:45001', 'fixture-token', 1200],
    ['http://127.0.0.1:45001', 'fixture-token', 1200],
  ]);
  assert.deepEqual(delays, [150, 150]);
  const sentinel = new Error('handshake failure');
  await assert.rejects(handshakeIdeSshTunnel(async () => { throw sentinel; }, 45001, 9000, new Set(), ''), error => error === sentinel);
});

test('accounting revisions remain monotonic across cache instances and clears', () => {
  const a = createTrajectoryCacheStore({}), b = createTrajectoryCacheStore({});
  const first = { steps: [] }, second = { steps: [] }, third = { steps: [] };
  a.setCachedTrajectory('a', first);
  b.setCachedTrajectory('b', second);
  assert.ok(first._accountingRev > 0);
  assert.ok(second._accountingRev > first._accountingRev);
  a.clearCache();
  a.setCachedTrajectory('c', third);
  assert.ok(third._accountingRev > second._accountingRev);
  assert.equal(Object.keys(third).includes('_accountingRev'), false);
});

test('metrics VM bindings contain the original public API plus roundMetric and support partial overrides', async () => {
  const names = ['MEASUREMENT_VERSION', 'MODEL_IDENTITY_VERSION', 'MIN_SPEED_DURATION_SECONDS', 'MIN_MEAN_OUTPUT_TOKENS',
    'parseIsoMs', 'extractContextBreakdown', 'classifyStepAnomalyError', 'estimateImageGenStepUsage', 'extractModelSteps',
    'inferCompactionStepModels', 'normalizeCachedStep', 'speedMetric', 'streamSpeedMetric', 'createSpeedAccumulator',
    'accumulateSpeed', 'finishSpeed', 'summarizeSpeed', 'summarizeTtft', 'extractLatestTaskSteps', 'summarizeToolCall',
    'getMaxMeaningfulStepIndex', 'isDaemonBackgroundTaskStep', 'extractActiveBackgroundTasks', 'extractLiveActivity',
    'parseSwarmWorkerRole', 'isParkedOnSwarmWait', 'extractSwarmMetaFromSteps', 'roundMetric',
    'CACHE_MISS_REASON_KEYS', 'CACHE_MISS_MIN_PROMPT_TOKENS', 'CACHE_MISS_MIN_UNCACHED_INPUT_TOKENS',
    'CACHE_MISS_LOW_HIT_RATE_PCT', 'CACHE_MISS_DROP_PP', 'CACHE_STATIC_CHANNEL_FIELDS',
    'formatCacheDiagnosisSig', 'diagnoseStepCacheMiss', 'createCacheAttributionTracker',
    'createCacheMissAccumulator', 'accumulateCacheDiagnosis', 'finalizeCacheMissSummary',
    'mergeCacheMissSummaries', 'annotateStepsWithCacheDiagnosis'];
  assert.deepEqual(Object.keys(DEFAULT_METRICS_BINDINGS).sort(), names.sort());
  let calls = 0;
  const now = Date.now(), createdAt = new Date(now - 4000).toISOString(), completedAt = new Date(now - 2000).toISOString();
  const runtime = backendHarness({
    metricsImplementation: { extractModelSteps(...args) { calls++; return DEFAULT_METRICS_BINDINGS.extractModelSteps(...args); } },
    trajectories: { partial: { trajectory: { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt, finishedGeneratingAt: completedAt, modelUsage: { model: 'MODEL_GEMINI_2_5_PRO', inputTokens: 100, outputTokens: 200 } },
      plannerResponse: { response: 'completed' } }] } } },
    summaries: { partial: { stepCount: 1, lastModifiedTime: completedAt, status: 'CASCADE_RUN_STATUS_IDLE' } },
  });
  const result = await runtime.executeTelemetryAction({ conversationId: 'partial', range: 'all', stepDetails: 'full', forceRefresh: true });
  assert.equal(result.status, 200);
  assert.ok(calls > 0);
  assert.equal(JSON.parse(result.body).activeConversation.recentSteps[0].tokPerSec, 100);
});

test('backend gates reject concrete layout, graph, VM, resource and lifecycle violations', async t => {
  const panel = fixture(t);
  const editJson = fn => source => { const data = JSON.parse(source); fn(data); return JSON.stringify(data); };
  const cases = [
    ['backend/loose.mjs', () => 'export const rogue = 1;', /\[LAYOUT\]|\[ROOT\]/],
    ['scripts/backend-layout.json', editJson(data => { data.targets['backend/runtime/standalone-server.mjs'].wave = 14; }), /\[WAVE\]/],
    ['trajectory-metrics.mjs', () => 'export const oldMetrics = 1;', /\[LAYOUT\]/],
    ['backend/metrics/activity.mjs', s => s + "\nimport { readFileSync } from 'node:fs';\n", /\[PURE\]/],
    ['backend/metrics/model-steps.mjs', s => s + "\nimport { loadSettings } from '../settings/store.mjs';\n", /\[LAYER\]/],
    ['backend/core/paths.mjs', s => s + "\nimport { loadSettings } from '../settings/store.mjs';\n", /\[LAYER\]|\[LIGHT\]/],
    ['backend/core/paths.mjs', s => s + "\nimport { noSuchExport } from './fs-atomic.mjs';\n", /\[EXPORT\]/],
    ['backend/core/paths.mjs', s => s + "\nimport { missing } from './absent.mjs';\n", /\[PATH\]/],
    ['backend/core/paths.mjs', s => s + "\nimport * as forbidden from './fs-atomic.mjs';\n", /\[VM_SYNTAX\]/],
    ['backend/core/paths.mjs', s => s + '\nexport { HERE as otherHere };\n', /\[VM_SYNTAX\]/],
    ['backend/core/paths.mjs', s => s + '\nfunction isSchemaPlainObject() {}\n', /\[DUPLICATE\]/],
    ['backend/core/paths.mjs', s => s + '\n'.repeat(1200), /\[SIZE\]/],
    ['backend/settings/store.mjs', () => "export { normalizeFullSettings } from './schema.mjs';\n", /\[SHELL\]/],
    ['backend/core/fs-atomic.mjs', s => s + "\nconst wrongAnchor = import.meta.url;\n", /\[PATH\]/],
    ['backend/sidecar-worker.mjs', s => s + '// second line\n', /\[COMPAT\]/],
    ['main.mjs', s => s + "\nimport './backend/sidecar-worker.mjs';\n", /\[COMPAT\]/],
    ['standalone.mjs', s => s + "\nasync function importTransitionEntry() { return import('./backend/sidecar-worker.mjs'); }\n", /\[COMPAT\]/],
    ['backend/core/paths.mjs', s => s.replace("'accounts', 'account-credentials.ps1'", "'launcher', 'account-credentials.ps1'"), /\[RESOURCE\]/],
    ['test/backend-harness.mjs', s => s.replace("  '../backend/core/paths.mjs',", "  '../backend/accounts/oauth/http.mjs',"), /\[VM\]|\[NATIVE\]/],
    ['test/backend-harness.mjs', s => s.replace('const ctx={', 'const ctx={promisify:()=>{},'), /\[CTX\]/],
    ['scripts/backend-layout.json', editJson(data => { data.remainingLegacyFiles.push({ file: 'backend/runtime/standalone-server.mjs', expiresWave: 13, maxLines: 1200 }); }), /\[LEGACY\]/],
    ['scripts/backend-layout.json', editJson(data => { data.expectedLegacyImports.push({ from: 'standalone.mjs', to: 'backend/standalone-server.mjs', expiresWave: 13 }); }), /\[LEGACY\]/],
    ['backend/core/paths.mjs', s => s + "\nimport { isLocalHostRequest } from './http-helpers.mjs';\n", /\[CYCLE\]/],
    ['backend/core/fs-atomic.mjs', s => s + "\nimport { isPlainObject } from './http-helpers.mjs';\n", /\[VM_ORDER\]/],
    ['package.json', editJson(data => { data.dependencies = { forbidden: '1' }; }), /\[DEPENDENCY\]/],
  ];
  for (const [file, change, expected] of cases) await t.test(file + ' ' + expected, () => {
    const target = join(panel, file);
    let original;
    try { original = readFileSync(target, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    mkdirSync(dirname(target), { recursive: true });
    try {
      writeFileSync(target, change(original));
      assert.throws(() => checkBackend(panel), expected);
    } finally {
      if (original === undefined) rmSync(target); else writeFileSync(target, original);
    }
  });
  assert.doesNotThrow(() => checkBackend(panel));
});

test('backend scanner ignores commented imports and strings but captures literal dynamic edges', () => {
  const module = scanBackendModule(`
    // import('./commented.mjs');
    const text = "import('./string.mjs')";
    const template = \`import('./template.mjs')\`;
    export async function load() { return import('./actual.mjs'); }
  `);
  assert.deepEqual(module.imports.map(item => item.specifier), ['./actual.mjs']);
  assert.equal(module.unknownDynamic.length, 0);
});

test('core paths resolve exact backend/core suffixes without data or user-directory I/O', () => {
  const source = readFileSync(new URL('../backend/core/paths.mjs', import.meta.url), 'utf8');
  for (const [path, modulePath, expected] of [
    [win32, 'C:\\ancestor\\backend\\中文 空格\\sidecars\\panel\\backend\\core\\paths.mjs', 'C:\\ancestor\\backend\\中文 空格\\sidecars\\panel'],
    [posix, '/ancestor/backend/sidecars/panel/backend/中文 空格/sidecars/panel/backend/core/paths.mjs', '/ancestor/backend/sidecars/panel/backend/中文 空格/sidecars/panel'],
    [posix, '/virtual/sidecars/panel/main.mjs', '/virtual/sidecars/panel'],
  ]) {
    const forbidden = () => { throw new Error('Unexpected path initialization I/O'); };
    const result = runInNewContext(stripModuleSyntax(source).replaceAll('import.meta.url', '"file:///virtual/module.mjs"') + '\n({ HERE, PLUGIN_ROOT });', {
      dirname: path.dirname, join: path.join, fileURLToPath: () => modulePath,
      existsSync: forbidden, readFileSync: forbidden, homedir: forbidden, tmpdir: forbidden, createHash: forbidden,
    });
    assert.equal(result.HERE, expected);
    assert.equal(result.PLUGIN_ROOT, path.dirname(path.dirname(expected)));
  }
});

test('all non-Worker backend modules load through native ESM in an isolated data tree', async t => {
  const panel = fixture(t);
  const dataDir = join(panel, '.test-data');
  mkdirSync(dataDir);
  const layout = JSON.parse(readFileSync(join(panel, 'scripts/backend-layout.json'), 'utf8'));
  const files = [...layout.vmFiles, ...layout.nativeOnly].filter(file => file.startsWith('backend/') && !/(?:^|\/)(?:sidecar-worker|account-switch-posix-worker)\.mjs$/.test(file));
  const script = files.map(file => `await import(${JSON.stringify(pathToFileURL(join(panel, file)).href)});`).join('\n') + '\nconsole.log("native-ok");';
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, USAGE_MONITOR_DATA_DIR: dataDir, ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
      ANTIGRAVITY_GEMINI_DIR: join(panel, '.gemini'), ANTIGRAVITY_LS_ADDRESS: 'test.invalid' }, timeout: 15000,
  });
  assert.match(result.stdout, /native-ok/);
});

test('pricing catalog owns live revision and shared state while telemetry owns request state', async t => {
  const panel = fixture(t);
  const script = `
    import assert from 'node:assert/strict';
    import * as catalog from ${JSON.stringify(pathToFileURL(join(panel, 'backend/pricing/catalog.mjs')).href)};
    import { pricingCatalogRevision } from ${JSON.stringify(pathToFileURL(join(panel, 'backend/pricing/catalog.mjs')).href)};
    import * as requestState from ${JSON.stringify(pathToFileURL(join(panel, 'backend/telemetry/service.mjs')).href)};
    assert.ok(requestState.inFlightRequests instanceof Map);
    assert.equal(pricingCatalogRevision, 1);
    for (const name of ['roundMetric', 'cloudSyncState', 'pluginUpdateState', 'OFFICIAL_GITHUB_REPO',
      'LEGACY_GITHUB_REPOS', 'CLOUD_CATALOG_URLS', 'DEFAULT_RELEASE_URL', 'DEFAULT_DOWNLOAD_URL',
      'DEFAULT_ARCHIVE_FALLBACK_URL', 'detectCustomGitForkRepo', 'CLOUD_SYNC_TTL_MS', 'CLOUD_SYNC_RETRY_COOLDOWN_MS']) {
      assert.equal(Object.hasOwn(requestState, name), false, name);
    }
    const pricing = catalog.MODEL_PRICING, placeholders = catalog.PLACEHOLDER_MAP;
    const cloud = catalog.cloudSyncState, update = catalog.pluginUpdateState;
    catalog.rebuildActiveCatalog();
    assert.equal(pricingCatalogRevision, 2);
    assert.equal(catalog.pricingCatalogRevision, pricingCatalogRevision);
    assert.equal(catalog.MODEL_PRICING, pricing);
    assert.equal(catalog.PLACEHOLDER_MAP, placeholders);
    assert.equal(catalog.cloudSyncState, cloud);
    assert.equal(catalog.pluginUpdateState, update);
    update.lastError = 'fixture-update';
    cloud.lastError = 'fixture-cloud';
    assert.equal(catalog.getCloudStatus().lastUpdateError, 'fixture-update');
    assert.equal(catalog.getCloudStatus().lastSyncError, 'fixture-cloud');
    console.log('pricing-owner-ok');
  `;
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, USAGE_MONITOR_DATA_DIR: join(panel, '.data'), ANTIGRAVITY_GEMINI_DIR: join(panel, '.gemini'),
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid' }, timeout: 15000,
  });
  assert.match(result.stdout, /pricing-owner-ok/);
  for (const file of ['backend/updater/plugin-updater.mjs', 'backend/api/router.mjs']) {
    const module = scanBackendModule(readFileSync(join(panel, file), 'utf8'));
    assert.ok(module.imports.some(item => item.specifier === '../pricing/catalog.mjs'));
  }
});

test('non-cache imports stay lightweight while cache consumers initialize one shared default store', async t => {
  const panel = fixture(t), dataDir = join(panel, '.data');
  const lightweight = ['runtime/standalone-server', 'core/paths', 'core/environment', 'core/fs-atomic', 'core/http-helpers', 'core/runtime-version', 'settings/schema', 'settings/store', 'proxy/system-proxy', 'proxy/tunnel', 'pricing/catalog', 'pricing/model-pricing', 'pricing/fx-rates',
    'storage/cache/store', 'storage/cache/json-files', 'storage/ledger/search',
    'cli/install', 'cli/terminal', 'cli/render', 'cli/local-session', 'cli/statusline',
    'host/bundle-fingerprint', 'host/devtools-port-probe', 'host/theme-store', 'host/vscode-support', 'launcher/common', 'launcher/windows', 'launcher/posix', 'launcher/configure', 'launcher/ide-argv',
    'host-i18n/http-fetch', 'host-i18n/rules', 'host-i18n/pack-manager', 'host-i18n/runtime-translator', 'host-i18n/service', 'api/local-files', 'updater/staged-apply', 'updater/plugin-updater', 'upstream/discovery', 'upstream/proxy-transport', 'remote/ide-ssh', 'remote/ssh-probe',
    'bridge/cloudcode-rewrites', 'bridge/hot-update-diff', 'bridge/targets', 'bridge/page-scripts', 'bridge/transports', 'bridge/overlay-sync',
    'safety/log-format', 'safety/log-reader', 'safety/scanner',
    'quota/pools', 'quota/account-history', 'quota/reservation-math', 'quota/reservation-estimates', 'quota/reservation-observe', 'quota/reservation-tracker',
    'scanner/local-sources', 'scanner/transcript-recovery', 'scanner/trajectory-steps', 'scanner/incremental-activity', 'scanner/background-drain', 'usage/calculation',
    'accounts/credentials', 'accounts/keyring', 'accounts/vault-store', 'accounts/login', 'accounts/oauth/http', 'accounts/oauth/native-clients', 'accounts/oauth/requests', 'sessions/artifact-index', 'sessions/pages', 'sessions/storage/layout', 'sessions/storage/processes', 'sessions/storage/artifacts', 'sessions/cleanup/family', 'sessions/cleanup/artifacts', 'sessions/cleanup/transaction', 'sessions/migration/catalog', 'sessions/migration/artifacts', 'sessions/readers'];
  const consumers = ['accounts/actions', 'bridge/cloudcode-proxy', 'bridge/window-rpc', 'bridge/context-sync', 'bridge/window-sync', 'bridge/controller', 'bridge/hot-update-radar', 'upstream/endpoints', 'scanner/trajectory-refresh', 'scanner/conversation-family', 'scanner/scan-conversations', 'usage/snapshots', 'usage/full', 'usage/selected', 'telemetry/agents', 'telemetry/fast-scopes', 'telemetry/service', 'telemetry/steps', 'telemetry/views', 'sessions/online-delete', 'sessions/scan', 'sessions/preview', 'sessions/migration/migrate', 'api/session-commands', 'api/accounts', 'api/developer-radar', 'api/network-proxy', 'api/router', 'api/settings', 'api/sessions', 'api/telemetry'];
  for (const name of [...lightweight, ...consumers]) {
    const configUrl = pathToFileURL(join(panel, 'backend/storage/cache/local-store.mjs')).href;
    const script = `
      // Count the cache factory separately from upstream/endpoints' own exit flush.
      const nativeOnce = process.once;
      let cacheHooks = 0;
      process.once = function (event, listener) {
        if (event === 'exit' && new Error().stack.includes('createTrajectoryCacheStore')) cacheHooks++;
        return Reflect.apply(nativeOnce, this, arguments);
      };
      const before = process.listenerCount('exit');
      await import(${JSON.stringify(pathToFileURL(join(panel, 'backend', name + '.mjs')).href)});
      const total = process.listenerCount('exit') - before;
      const afterConsumer = cacheHooks;
      const { getLocalTrajectoryCacheStore } = await import(${JSON.stringify(configUrl)});
      const store = getLocalTrajectoryCacheStore();
      await import(${JSON.stringify(configUrl)});
      process.once = nativeOnce;
      console.log(JSON.stringify({ total, hooks: afterConsumer, extra: cacheHooks - afterConsumer,
        same: store === getLocalTrajectoryCacheStore() }));
    `;
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, USAGE_MONITOR_DATA_DIR: dataDir, ANTIGRAVITY_GEMINI_DIR: join(panel, '.gemini'),
        ANTIGRAVITY_LS_ADDRESS: 'test.invalid' }, timeout: 15000,
    });
    const consumesCache = consumers.includes(name);
    const { total, ...cache } = JSON.parse(result.stdout.trim());
    assert.deepEqual(cache, { hooks: consumesCache ? 1 : 0, extra: consumesCache ? 0 : 1, same: true }, name);
    if (!consumesCache) assert.equal(total, 0, name);
    if (name === 'upstream/endpoints') assert.equal(total, 2, name);
  }
});

test('old main keeps its in-memory Worker URL across local Git checkout and ZIP copy/prune', async t => {
  for (const mode of ['git', 'zip']) await t.test(mode, async t => {
    const panel = fixture(t), reference = fixture(t);
    const legacyEntry = join(panel, 'backend/sidecar-worker.mjs');
    const newMain = readFileSync(join(panel, 'main.mjs'), 'utf8');
    const oldMain = newMain.replaceAll('./backend/runtime/sidecar-worker.mjs', './backend/sidecar-worker.mjs');
    writeFileSync(join(panel, 'main.mjs'), oldMain);
    writeFileSync(legacyEntry, readFileSync(join(panel, 'backend/runtime/sidecar-worker.mjs'), 'utf8').replace(/(from\s+['"])\.\.\//g, '$1./'));
    writeFileSync(join(panel, 'backend/obsolete.mjs'), 'export const obsolete = true;');
    const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=Backend fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: panel, stdio: 'pipe', windowsHide: true }).toString().trim();
    if (mode === 'git') {
      git('init', '-q'); git('add', '-f', '.'); git('commit', '-qm', 'before');
      const previous = git('rev-parse', 'HEAD');
      writeFileSync(legacyEntry, "import './runtime/sidecar-worker.mjs';\n");
      writeFileSync(join(panel, 'main.mjs'), newMain);
      rmSync(join(panel, 'backend/obsolete.mjs'));
      git('add', '-A'); git('commit', '-qm', 'after');
      git('branch', 'candidate'); git('checkout', '-q', previous);
    }
    const routes = new Map(), workers = [], workerErrors = [];
    let server, listening;
    class FixtureApp {
      page() {}
      api(path, handler, method) { routes.set(method + ' ' + path, handler); }
      run() {
        server = createServer(async (req, res) => {
          try {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const text = Buffer.concat(chunks).toString();
            const response = await routes.get(req.method + ' ' + req.url)(text ? JSON.parse(text) : undefined, { headers: req.headers });
            res.writeHead(response.options.status, { 'Content-Type': response.options.contentType });
            res.end(response.body);
          } catch (error) { res.writeHead(500); res.end(error.stack); }
        });
        listening = once(server, 'listening');
        server.listen(0, '127.0.0.1');
      }
    }
    class FixtureWorker extends Worker {
      constructor(url, options) {
        super(url, { ...options, execArgv: [], env: { ...process.env, USAGE_MONITOR_DATA_DIR: join(panel, '.data'),
          ANTIGRAVITY_GEMINI_DIR: join(panel, '.gemini'), ANTIGRAVITY_LS_ADDRESS: 'test.invalid' } });
        this.ready = once(this, 'message', { signal: AbortSignal.timeout(10000) });
        this.on('error', error => workerErrors.push(error));
        workers.push(this);
      }
    }
    const runtime = runInNewContext(stripModuleSyntax(oldMain).replaceAll('import.meta.url', JSON.stringify(pathToFileURL(join(panel, 'main.mjs')).href)) + `
      ({ reloadBackendWorker, stop: async () => { const worker = activeWorker; activeWorker = null; await stopWorkerGracefully(worker); } });`, {
      Worker: FixtureWorker, SidecarApp: FixtureApp, Response: class { constructor(body, options) { this.body = body; this.options = options; } },
      URL, BRIDGE_API_ROUTE_DEFS, isLocalHostRequest, setTimeout, clearTimeout,
      process: { env: { ANTIGRAVITY_LS_ADDRESS: 'fixture-host' }, versions: {}, execArgv: [], once() {} },
    });
    try {
      await listening;
      assert.equal((await workers[0].ready)[0].type, 'ready');
      const port = server.address().port, parentPid = process.pid, firstThread = workers[0].threadId;
      const request = () => fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelDisplayMode: 'upstream_compact' }) });
      assert.equal((await request()).status, 200);
      if (mode === 'git') git('checkout', '-q', 'candidate');
      else {
        cpSync(reference, panel, { recursive: true });
        const updater = readFileSync(join(PANEL_DIR, 'backend/updater/plugin-updater.mjs'), 'utf8');
        const prune = runInNewContext(stripModuleSyntax(updater) + '\npruneExtraneousFiles;', { existsSync, readdirSync, rmSync, join, basename });
        prune(panel, reference);
      }
      assert.equal(existsSync(join(panel, 'backend/obsolete.mjs')), false);
      assert.equal(readFileSync(legacyEntry, 'utf8').replace(/\r\n/g, '\n'), "import './runtime/sidecar-worker.mjs';\n");
      await runtime.reloadBackendWorker();
      assert.equal((await workers[1].ready)[0].type, 'ready');
      assert.notEqual(workers[1].threadId, firstThread);
      assert.equal(server.address().port, port);
      assert.equal(process.pid, parentPid);
      assert.equal((await request()).status, 200);
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(workers.length, 2, 'No 120ms Worker restart storm');
      assert.deepEqual(workerErrors, []);
    } finally {
      await runtime.stop();
      await Promise.all(workers.map(worker => worker.terminate()));
      await new Promise(resolve => server.close(resolve));
    }
  });
});
