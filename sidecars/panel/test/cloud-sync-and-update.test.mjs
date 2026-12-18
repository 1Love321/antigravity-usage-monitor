import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { on } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { deflateRawSync } from 'node:zlib';
import { BACKEND_MODULE_FILES, backendHarness } from './backend-harness.mjs';
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';
import {
  applyExtractedPluginUpdate,
  cleanupStaleUpdateStagingDirs,
  extractZipArchive,
  extractZipWithNodeBuiltin,
} from '../backend/updater/plugin-updater.mjs';
import {
  applyStagedGitFastForwardUpdate,
  inspectGitPorcelainWorktree,
  inspectPluginInstallHealth,
  isGitUpdateRecoveryInFlight,
  isPluginUpdateBusy,
  parseGitDiffTreeNameStatusZ,
  recoverStagedGitFastForwardUpdate,
  runUpdaterExecFile,
  sweepStaleUpdateTempFiles,
} from '../backend/updater/staged-apply.mjs';
import {
  inspectGitUpdateClaims,
  isGitUpdateClaimActiveOnDisk,
  pluginUpdateState,
  setActiveSamePidWorkerThreads,
} from '../backend/pricing/catalog.mjs';

const createdAtMs = Date.now() - 20_000;
function makeStep(index, modelKey, responseModel = '') {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: index },
      createdAt: new Date(createdAtMs).toISOString(),
      completedAt: new Date(createdAtMs + 5_000).toISOString(),
      modelUsage: {
        model: modelKey,
        ...(responseModel ? { responseModel } : {}),
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '100000',
        cacheReadTokens: '400000',
        outputTokens: '50000',
      },
    },
  };
}

test('sanitizeCatalogPayload filters malformed/null/zero entries, untrusted URLs, and preserves valid pricing', () => {
  const { sanitizeCatalogPayload } = backendHarness();
  assert.equal(sanitizeCatalogPayload(null), null);
  assert.equal(sanitizeCatalogPayload({ pricing: {} }), null);

  const sanitized = sanitizeCatalogPayload({
    schemaVersion: 1,
    catalogVersion: '2026.11.03.9',
    updatedAt: '2026-11-03T15:00:00Z',
    latestPluginVersion: '1.5.0',
    downloadUrl: 'https://evil.example.com/malware.zip',
    pricing: {
      'gemini-4.5-ultra': {
        input: 3.5,
        cache: 0.35,
        output: 15.0,
        short: 'ultra-4.5',
        family: 'Gemini',
        phases: [
          { until: '2026-12-01T00:00:00Z', input: 1.75, cache: 0.175, output: 7.5 },
          { from: '2026-12-01T00:00:00Z', input: 3.5, cache: 0.35, output: 15.0 },
          { until: 'not-a-date', input: 1.0, cache: 0.1, output: 5.0 },
          { from: '2026-12-10T00:00:00Z', until: '2026-12-01T00:00:00Z', input: 1.0, cache: 0.1, output: 5.0 },
          { input: 1.0, cache: 0.1, output: 5.0 },
          { until: '2026-12-01T00:00:00Z', input: -1, cache: 0.1, output: 5.0 },
          { until: '2026-12-01T00:00:00Z', input: 0, cache: 0, output: 0 },
          { until: '2026-12-01T00:00:00Z', input: '1.0', cache: 0.1, output: 5.0 },
        ],
      },
      'broken-negative': { input: -1, cache: 0.1, output: 5, short: 'bad', family: 'Gemini' },
      'broken-nan': { input: 'NaN', cache: 0.1, output: 5, short: 'bad', family: 'Gemini' },
      'broken-null': { input: null, cache: null, output: null, short: 'bad', family: 'Gemini' },
      'broken-zero': { input: 0, cache: 0, output: 0, short: 'bad', family: 'Gemini' },
      'broken-string-num': { input: '1.5', cache: 0.1, output: 5, short: 'bad', family: 'Gemini' },
      'broken-missing-short': { input: 1, cache: 0.1, output: 5, short: '', family: 'Gemini' },
    },
    placeholders: {
      MODEL_PLACEHOLDER_M999: { modelId: 'gemini-4.5-ultra', label: 'Gemini 4.5 Ultra' },
      MODEL_BROKEN: { modelId: '', label: 'Broken' },
    },
  });

  assert.ok(sanitized);
  assert.equal(sanitized.catalogVersion, '2026.11.03.9');
  assert.equal(sanitized.latestPluginVersion, '1.5.0');
  assert.ok(sanitized.downloadUrl.startsWith('https://github.com/yuhuan-dev/'));
  assert.deepEqual(Object.keys(sanitized.pricing), ['gemini-4.5-ultra']);
  assert.equal(sanitized.pricing['gemini-4.5-ultra'].phases.length, 2);
  assert.equal(sanitized.pricing['gemini-4.5-ultra'].phases[0].input, 1.75);
  assert.equal(sanitized.pricing['gemini-4.5-ultra'].phases[1].input, 3.5);
  assert.deepEqual(Object.keys(sanitized.placeholders), ['MODEL_PLACEHOLDER_M999']);
});

test('time-phased promotional pricing resolves exact rates across Carbon/Argon (Dec 1) and 3.6-3.8 Flash (Jan 1) boundaries while preserving historical costs and flat models', async () => {
  let now = Date.parse('2026-11-30T23:59:59.000Z');
  const makeTimedStep = (idx, model, isoStart, inTok = 1_000_000, cacheTok = 1_000_000, outTok = 1_000_000) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: idx },
      createdAt: isoStart,
      completedAt: new Date(Date.parse(isoStart) + 1_000).toISOString(),
      modelUsage: {
        model,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: String(inTok),
        cacheReadTokens: String(cacheTok),
        outputTokens: String(outTok),
      },
    },
  });

  const steps = [
    // Step 1: Carbon High right before Nov 30 cutoff -> $2.0 + $0.1 + $10.0 = $12.10 (saved: $1.90)
    makeTimedStep(1, 'MODEL_PLACEHOLDER_M429', '2026-11-30T23:59:59.999Z'),
    // Step 2: Carbon High at exact Dec 1 cutoff -> $4.0 + $0.2 + $20.0 = $24.20 (saved: $3.80)
    makeTimedStep(2, 'MODEL_PLACEHOLDER_M429', '2026-12-01T00:00:00.000Z'),
    // Step 3: Orchestrator (Argon) in Nov promo -> $2.0 + $0.1 + $10.0 = $12.10
    makeTimedStep(3, 'MODEL_PLACEHOLDER_M681', '2026-11-20T10:00:00.000Z'),
    // Step 4: Orchestrator (Argon) in Dec standard -> $4.0 + $0.2 + $20.0 = $24.20
    makeTimedStep(4, 'MODEL_PLACEHOLDER_M681', '2026-12-05T10:00:00.000Z'),
    // Step 5: Gemini 3.8 Flash (High) in Dec (still promo!) -> $0.75 + $0.075 + $3.75 = $4.575
    makeTimedStep(5, 'MODEL_PLACEHOLDER_M318', '2026-12-31T23:59:59.999Z'),
    // Step 6: Gemini 3.8 Flash (High) on Jan 1, 2027 (standard!) -> $1.50 + $0.15 + $7.50 = $9.15
    makeTimedStep(6, 'MODEL_PLACEHOLDER_M318', '2027-01-01T00:00:00.000Z'),
    // Step 7: Gemini 3.8 Flash (Low) in Jan 2027 (flat, no doubling!) -> $0.30 + $0.03 + $2.50 = $2.83
    makeTimedStep(7, 'MODEL_PLACEHOLDER_M320', '2027-01-15T00:00:00.000Z'),
    // Step 8: Gemini 3.5 Flash in Nov 2026 (no half-price promo!) -> $1.50 + $0.15 + $9.00 = $10.65
    makeTimedStep(8, 'MODEL_PLACEHOLDER_M149', '2026-11-17T00:00:00.000Z'),
    // Step 9: Gemini 3.6 Flash in Jan 2027 -> $1.50 + $0.15 + $7.50 = $9.15
    makeTimedStep(9, 'MODEL_PLACEHOLDER_M71', '2027-01-02T00:00:00.000Z'),
    // Step 10: Gemini 3.7 Flash in Nov 2026 -> $0.75 + $0.075 + $3.75 = $4.575
    makeTimedStep(10, 'MODEL_PLACEHOLDER_M298', '2026-11-17T00:00:00.000Z'),
  ];

  // Advance clock to 2027-01-20: historical Nov & Dec steps must NOT be overwritten with 2027 rates!
  now = Date.parse('2027-01-20T12:00:00Z');
  const h = backendHarness({
    clock: () => now,
    summaries: { convPhase: { stepCount: steps.length, lastModifiedTime: '2027-01-15T00:00:01Z' } },
    trajectories: { convPhase: { trajectory: { steps } } },
  });

  // Direct resolveModelInfo without timestamp uses current clock (2027-01-20 -> post-promo for all phased models)
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M429').pricing.input, 4.0);
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M417').pricing.output, 20.0);
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M318').pricing.input, 1.5);
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M318').pricing.output, 7.5);
  // Explicit historical timestamp still resolves promo pricing
  assert.equal(
    h.resolveModelInfo('MODEL_PLACEHOLDER_M429', new Map(), '', '', '', '2026-11-17T00:00:00Z').pricing.input,
    2.0
  );
  assert.equal(
    h.resolveModelInfo('MODEL_PLACEHOLDER_M318', new Map(), '', '', '', '2026-12-15T00:00:00Z').pricing.input,
    0.75
  );

  // computeStepCost honors step timestamp even when passed post-promo pricing object
  const postPromoCarbonPricing = h.resolveModelInfo('MODEL_PLACEHOLDER_M429').pricing;
  assert.equal(
    h.computeStepCost(
      { createdAtMs: Date.parse('2026-11-15T00:00:00Z'), inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 },
      postPromoCarbonPricing
    ),
    2.0
  );
  assert.equal(
    h.computeStepCost(
      { createdAtMs: Date.parse('2026-12-15T00:00:00Z'), inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 },
      postPromoCarbonPricing
    ),
    4.0
  );

  const p = await h.buildTelemetryPayloadInternal('convPhase');
  const byIdx = new Map(p.activeConversation.recentSteps.map((s) => [s.stepIndex, s]));

  assert.equal(byIdx.get(1).costUsd, 12.1);
  assert.equal(byIdx.get(1).inCostUsd, 2.0);
  assert.equal(byIdx.get(1).cacheCostUsd, 0.1);
  assert.equal(byIdx.get(1).outCostUsd, 10.0);

  assert.equal(byIdx.get(2).costUsd, 24.2);
  assert.equal(byIdx.get(2).inCostUsd, 4.0);
  assert.equal(byIdx.get(2).cacheCostUsd, 0.2);
  assert.equal(byIdx.get(2).outCostUsd, 20.0);

  assert.equal(byIdx.get(3).costUsd, 12.1);
  assert.equal(byIdx.get(4).costUsd, 24.2);
  assert.equal(byIdx.get(5).costUsd, 4.575);
  assert.equal(byIdx.get(6).costUsd, 9.15);
  assert.equal(byIdx.get(7).costUsd, 2.83);
  assert.equal(byIdx.get(8).costUsd, 10.65);
  assert.equal(byIdx.get(9).costUsd, 9.15);
  assert.equal(byIdx.get(10).costUsd, 4.575);

  // Total across all 10 steps = 12.1 + 24.2 + 12.1 + 24.2 + 4.575 + 9.15 + 2.83 + 10.65 + 9.15 + 4.575 = 113.53
  assert.equal(p.activeConversation.sessionCostUsd, 113.53);
  assert.equal(p.consumption.account.costUsd, 113.53);

  // Verify getPricingPhaseEpoch advances across boundaries (0 -> 1 -> 2) and invalidates cached snapshots for timestamp-less steps
  assert.equal(h.getPricingPhaseEpoch(Date.parse('2026-11-30T23:59:59Z')), 0);
  assert.equal(h.getPricingPhaseEpoch(Date.parse('2026-12-15T00:00:00Z')), 1);
  assert.equal(h.getPricingPhaseEpoch(Date.parse('2027-01-01T00:00:00Z')), 2);

  let dynamicClock = Date.parse('2026-11-30T23:59:59Z');
  const hBoundary = backendHarness({
    clock: () => dynamicClock,
    summaries: { cZeroTs: { stepCount: 1 } },
    cache: {
      cZeroTs: {
        signature: 'v10-model-identity:disk:0',
        contextLimitTelemetry: true,
        turnRailTelemetry: true,
        contextGroupsTelemetry: true,
        speedClearedTelemetry: true,
        subagentRefs: [],
        steps: [
          {
            stepIndex: 1,
            createdAtMs: 0,
            modelKey: 'MODEL_PLACEHOLDER_M429',
            modelIdentityVersion: 1,
            modelSource: 'usage.model',
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            inputTokens: 1_000_000,
            cacheReadTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            responseTokens: 0,
          },
        ],
      },
    },
  });
  const beforeCutoff = await hBoundary.buildTelemetryPayloadInternal('cZeroTs');
  assert.equal(beforeCutoff.activeConversation.latestStepCostUsd, 2.0);
  assert.equal(beforeCutoff.consumption.account.costUsd, 2.0);

  dynamicClock = Date.parse('2026-12-01T00:00:01Z');
  const afterCutoff = await hBoundary.buildTelemetryPayloadInternal('cZeroTs');
  assert.equal(afterCutoff.activeConversation.latestStepCostUsd, 4.0);
  assert.equal(afterCutoff.consumption.account.costUsd, 4.0);
});

test('cloud catalog sync fetches from GitHub raw URL and dynamically prices newly pushed models', async () => {
  const step = makeStep(1, 'MODEL_PLACEHOLDER_M888');
  let fetchedUrl = '';

  const h = backendHarness({
    pluginManifest: { name: 'usage-monitor', version: '1.4.0' },
    summaries: { conv1: { stepCount: 1 } },
    trajectories: { conv1: { trajectory: { steps: [step] } } },
    remoteFetch: async (url) => {
      fetchedUrl = String(url);
      return {
        ok: true,
        json: async () => ({
          schemaVersion: 1,
          catalogVersion: '2026.11.03.2',
          updatedAt: '2026-11-03T16:00:00Z',
          latestPluginVersion: '1.5.0',
          pricing: {
            'gemini-5-nova': { input: 4.0, cache: 0.4, output: 20.0, short: 'nova-5', family: 'Gemini' },
          },
          placeholders: {
            MODEL_PLACEHOLDER_M888: { modelId: 'gemini-5-nova', label: 'Gemini 5 Nova' },
          },
        }),
      };
    },
  });

  // Before cloud sync: M888 is unknown and unpriced
  const before = await h.buildTelemetryPayloadInternal('conv1');
  assert.equal(before.activeConversation.activeModelShort, 'MODEL_PLACEHOLDER_M888');
  assert.equal(before.activeConversation.latestStepCostUsd, null);
  assert.equal(before.consumption.account.unpricedCalls, 1);
  assert.equal(before.cloudStatus.updateAvailable, false);

  // Sync cloud catalog from GitHub
  const syncStatus = await h.syncCloudCatalog({ force: true });
  assert.ok(fetchedUrl.startsWith('https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/main/pricing-catalog.json'));
  assert.equal(syncStatus.source, 'remote');
  assert.equal(syncStatus.catalogVersion, '2026.11.03.2');
  assert.equal(syncStatus.latestPluginVersion, '1.5.0');
  assert.equal(syncStatus.updateAvailable, true);

  // Immediately re-evaluate payload: M888 is now resolved and priced without clearing trajectoryCache
  const after = await h.buildTelemetryPayloadInternal('conv1');
  assert.equal(after.activeConversation.activeModelShort, 'nova-5');
  assert.equal(after.activeConversation.activeModelLabel, 'Gemini 5 Nova');
  // Cost = 0.1M * $4.0 + 0.4M * $0.4 + 0.05M * $20.0 = 0.4 + 0.16 + 1.0 = $1.56
  assert.equal(after.activeConversation.latestStepCostUsd, 1.56);
  assert.equal(after.consumption.account.unpricedCalls, 0);
  assert.equal(after.consumption.account.costUsd, 1.56);
});

test('cloud catalog sync retries through GitHub Contents API when Raw is unreachable', async () => {
  const requests = [];
  const h = backendHarness({
    pluginManifest: { name: 'usage-monitor', version: '1.5.7' },
    remoteFetch: async (url, { headers }) => {
      const parsed = new URL(url);
      requests.push({ parsed, accept: headers.Accept });
      if (parsed.hostname === 'raw.githubusercontent.com') throw new TypeError('fetch failed');
      return { ok: true, json: async () => ({ latestPluginVersion: '1.5.8' }) };
    },
  });

  const status = await h.syncCloudCatalog({ force: true });
  assert.deepEqual(requests.map(({ parsed, accept }) => [parsed.hostname, accept]), [
    ['raw.githubusercontent.com', 'application/json'],
    ['api.github.com', 'application/vnd.github.raw+json'],
  ]);
  assert.equal(requests[1].parsed.pathname, '/repos/yuhuan-dev/antigravity-usage-monitor/contents/pricing-catalog.json');
  assert.equal(requests[1].parsed.searchParams.get('ref'), 'main');
  assert.equal(requests[1].parsed.searchParams.has('_t'), true);
  assert.equal(status.latestPluginVersion, '1.5.8');
  assert.equal(status.updateAvailable, true);
  assert.equal(status.lastSyncError, null);
});

test('resolveModelInfo falls back to responseModel when placeholder enum is unmapped', async () => {
  const step = makeStep(1, 'MODEL_PLACEHOLDER_M777', 'gemini-4-argon-high');
  const h = backendHarness({
    summaries: { conv1: { stepCount: 1 } },
    trajectories: { conv1: { trajectory: { steps: [step] } } },
  });
  const p = await h.buildTelemetryPayloadInternal('conv1');
  assert.equal(p.activeConversation.activeModelShort, 'argon-4-high');
  assert.equal(p.consumption.account.unpricedCalls, 0);
  assert.ok(p.activeConversation.latestStepCostUsd > 0);
});

test('performPluginUpdate blocks overwriting dirty worktrees (including untracked ?? files) without stashing', async () => {
  for (const [rootPath, porcelainOutput] of [
    ['/workspace/antigravity-usage-monitor', ' M sidecars/panel/main.mjs\n'],
    ['/Users/test/.gemini/config/plugins/usage-monitor', '?? sidecars/panel/backend/config.mjs\n'],
  ]) {
    const gitCalls = [];
    const h = backendHarness({
      hasGitDir: true,
      pluginRootPath: rootPath,
      pluginManifest: { name: 'usage-monitor', version: '1.4.0' },
      execFileImpl: (_cmd, args, opts, cb) => {
        const fn = typeof opts === 'function' ? opts : cb;
        gitCalls.push(args);
        if (args.includes('status')) {
          assert(!args.includes('--untracked-files=no'), 'must inspect untracked files too');
          fn(null, porcelainOutput, '');
          return;
        }
        fn(null, '', '');
      },
    });

    const res = await h.performPluginUpdate({ isAuto: false });
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'dirty_worktree');
    assert.equal(gitCalls.length, 1);
    assert(!gitCalls.some((args) => args.includes('stash')));
  }
});

test('performPluginUpdate blocks non-main branches and diverged git history', async () => {
  const branchH = backendHarness({
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/usage-monitor',
    pluginManifest: { name: 'usage-monitor', version: '1.4.0' },
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      if (args.includes('rev-parse')) {
        fn(null, 'fix/humanize-copy-strings\n', '');
        return;
      }
      fn(null, '', '');
    },
  });
  const branchRes = await branchH.performPluginUpdate({ isAuto: false });
  assert.equal(branchRes.ok, false);
  assert.equal(branchRes.reason, 'not_on_main_branch');

  const divergedH = backendHarness({
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/usage-monitor',
    pluginManifest: { name: 'usage-monitor', version: '1.3.0' },
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      if (args.includes('rev-parse')) {
        fn(null, 'main\n', '');
        return;
      }
      if (args.includes('show')) {
        fn(null, JSON.stringify({ name: 'usage-monitor', version: '1.4.0' }), '');
        return;
      }
      if (args.includes('merge-base')) {
        fn(new Error('not ancestor'));
        return;
      }
      fn(null, '', '');
    },
  });
  const divRes = await divergedH.performPluginUpdate({ isAuto: false });
  assert.equal(divRes.ok, false);
  assert.equal(divRes.reason, 'diverged_worktree');
});

test('performPluginUpdate refuses to downgrade or pull when remote version is older, equal, or unreadable', async () => {
  for (const showOutput of [
    JSON.stringify({ name: 'usage-monitor', version: '1.2.0' }),
    JSON.stringify({ name: 'usage-monitor', version: '1.4.0' }),
    '', // git show failed or empty — must NOT fall back to cloudSyncState.latestPluginVersion
  ]) {
    const gitCalls = [];
    const h = backendHarness({
      hasGitDir: true,
      pluginRootPath: '/Users/test/.gemini/config/plugins/usage-monitor',
      pluginManifest: { name: 'usage-monitor', version: '1.4.0' },
      remoteCatalog: {
        schemaVersion: 1,
        catalogVersion: '2026.11.03.9',
        updatedAt: '2026-11-03T18:00:00Z',
        latestPluginVersion: '1.9.0',
        pricing: { 'gemini-4-argon': { input: 2, cache: 0.1, output: 10, short: 'argon-4', family: 'Gemini' } },
      },
      execFileImpl: (_cmd, args, opts, cb) => {
        const fn = typeof opts === 'function' ? opts : cb;
        gitCalls.push(args);
        if (args.includes('rev-parse')) {
          fn(null, 'main\n', '');
          return;
        }
        if (args.includes('show')) {
          if (!showOutput) {
            fn(new Error('fatal: Path plugin.json does not exist'));
            return;
          }
          fn(null, showOutput, '');
          return;
        }
        fn(null, '', '');
      },
    });

    const res = await h.performPluginUpdate({ isAuto: false });
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
    assert.equal(res.upToDate, true);
    assert.equal(res.reason, 'already_up_to_date');
    assert.equal(res.currentVersion, '1.4.0');
    assert(!gitCalls.some((args) => args.includes('pull')));
  }
});

test('performPluginUpdate uses staged git fast-forward (never raw git pull) when worktree is clean, on main, ancestor, and remote version is newer', async () => {
  const pluginRoot = '/Users/test/.gemini/config/plugins/usage-monitor';
  const vfs = new Map([
    [`${pluginRoot}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.3.1' })],
    [`${pluginRoot}/sidecars/panel/main.mjs`, '// v1.3.1 main'],
    [`${pluginRoot}/sidecars/panel/app.js`, '// v1.3.1 app'],
    [`${pluginRoot}/sidecars/panel/styles.css`, '/* v1.3.1 css */'],
    [`${pluginRoot}/sidecars/panel/index.html`, '<html>v1.3.1</html>'],
  ]);
  const gitCalls = [];
  const h = backendHarness({
    hasGitDir: true,
    pluginRootPath: pluginRoot,
    pluginManifest: { name: 'usage-monitor', version: '1.3.1' },
    virtualFiles: vfs,
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      gitCalls.push(args);
      if (args.includes('rev-parse') && args.includes('--abbrev-ref')) {
        fn(null, 'main\n', '');
        return;
      }
      if (args.includes('rev-parse') && args.includes('--absolute-git-dir')) {
        fn(null, `${pluginRoot}/.git\n${args.includes('HEAD') ? `${'1'.repeat(40)}\n` : ''}`, '');
        return;
      }
      if (args.includes('symbolic-ref')) {
        fn(null, 'refs/heads/main\n', '');
        return;
      }
      if (args.includes('rev-parse') && args.includes('HEAD')) {
        fn(null, '1111111111111111111111111111111111111111\n', '');
        return;
      }
      if (args.includes('rev-parse') && args.some((a) => String(a).includes('^{commit}'))) {
        fn(null, '2222222222222222222222222222222222222222\n', '');
        return;
      }
      if (args.includes('show')) {
        fn(null, JSON.stringify({ name: 'usage-monitor', version: '1.4.0' }), '');
        return;
      }
      if (args.includes('diff-tree')) {
        fn(null, 'M\0sidecars/panel/styles.css\0M\0plugin.json\0', '');
        return;
      }
      if (args.includes('checkout-index')) {
        const wtIdx = args.indexOf('--work-tree');
        const wtDir = String(args[wtIdx + 1]).replace(/\\/g, '/').replace(/\/+$/, '');
        vfs.set(`${wtDir}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.4.0' }));
        vfs.set(`${wtDir}/sidecars/panel/main.mjs`, '// v1.3.1 main');
        vfs.set(`${wtDir}/sidecars/panel/app.js`, '// v1.3.1 app');
        vfs.set(`${wtDir}/sidecars/panel/styles.css`, '/* v1.4.0 css */');
        vfs.set(`${wtDir}/sidecars/panel/index.html`, '<html>v1.3.1</html>');
        fn(null, '', '');
        return;
      }
      fn(null, '', '');
    },
  });

  const res = await h.performPluginUpdate({ isAuto: false });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'git');
  assert.equal(res.previousVersion, '1.3.1');
  assert.equal(res.currentVersion, '1.4.0');
  assert.equal(vfs.get(`${pluginRoot}/sidecars/panel/styles.css`).toString('utf8'), '/* v1.4.0 css */');
  assert(!gitCalls.some((args) => args.includes('pull')), 'must never run raw git pull directly on worktree');
  assert(gitCalls.some((args) => args.includes('checkout-index')), 'must stage tree via checkout-index');
  assert(gitCalls.some((args) => args.includes('update-ref')), 'must advance HEAD via update-ref');
});

test('repository migration: scrubs legacy yuhuan2498281558 cache URLs/TTL and migrates git origin remote to yuhuan-dev', async () => {
  let fetchedNewRepoUrl = '';
  const cacheH = backendHarness({
    pluginManifest: { name: 'usage-monitor', version: '1.4.4' },
    remoteCatalog: {
      schemaVersion: 1,
      catalogVersion: '2026.11.11.4',
      updatedAt: '2026-11-11T23:20:00+09:00',
      latestPluginVersion: '1.4.4',
      releaseUrl: 'https://github.com/yuhuan2498281558/antigravity-usage-monitor/releases/latest',
      downloadUrl: 'https://github.com/yuhuan2498281558/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip',
      archiveFallbackUrl: 'https://codeload.github.com/yuhuan2498281558/antigravity-usage-monitor/zip/refs/heads/main',
      sourceUrl: 'https://raw.githubusercontent.com/yuhuan2498281558/antigravity-usage-monitor/main/pricing-catalog.json',
      fetchedAtMs: Date.now() - 60_000,
      pricing: {
        'gemini-4-carbon-high': { input: 2.0, cache: 0.1, output: 10.0, short: 'carbon-4-high', family: 'Gemini' },
      },
    },
    remoteFetch: async (url) => {
      fetchedNewRepoUrl = String(url);
      return {
        ok: true,
        json: async () => ({
          schemaVersion: 1,
          catalogVersion: '2026.11.12.1',
          updatedAt: '2026-11-12T10:00:00+09:00',
          latestPluginVersion: '1.4.5',
          pricing: {
            'gemini-4-carbon-high': { input: 2.0, cache: 0.1, output: 10.0, short: 'carbon-4-high', family: 'Gemini' },
          },
        }),
      };
    },
  });

  const initialStatus = cacheH.getCloudStatus();
  assert.equal(initialStatus.releaseUrl, 'https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest');
  assert.equal(initialStatus.downloadUrl, 'https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip');
  assert.equal(initialStatus.lastSyncedAtMs, 0, 'legacy repo cache TTL must be invalidated so new repo syncs immediately');

  const synced = await cacheH.syncCloudCatalog({ force: false });
  assert.equal(
    fetchedNewRepoUrl,
    'https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/main/pricing-catalog.json'
  );
  assert.equal(synced.catalogVersion, '2026.11.12.1');
  assert.equal(synced.latestPluginVersion, '1.4.5');

  assert.equal(
    cacheH.resolveMigratedGitRemoteUrl('https://github.com/yuhuan2498281558/antigravity-usage-monitor.git'),
    'https://github.com/yuhuan-dev/antigravity-usage-monitor.git'
  );
  assert.equal(
    cacheH.resolveMigratedGitRemoteUrl('git@github.com:yuhuan2498281558/antigravity-usage-monitor.git'),
    'git@github.com:yuhuan-dev/antigravity-usage-monitor.git'
  );
  assert.equal(
    cacheH.resolveMigratedGitRemoteUrl('https://github.com/custom-fork/antigravity-usage-monitor.git'),
    ''
  );

  const migrateRoot = '/Users/test/.gemini/config/plugins/usage-monitor';
  const migrateVfs = new Map([
    [`${migrateRoot}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.4.3' })],
    [`${migrateRoot}/sidecars/panel/main.mjs`, '// v1.4.3 main'],
    [`${migrateRoot}/sidecars/panel/app.js`, '// v1.4.3 app'],
    [`${migrateRoot}/sidecars/panel/styles.css`, '/* v1.4.3 css */'],
    [`${migrateRoot}/sidecars/panel/index.html`, '<html>v1.4.3</html>'],
  ]);
  const gitCalls = [];
  const migrateH = backendHarness({
    hasGitDir: true,
    pluginRootPath: migrateRoot,
    pluginManifest: { name: 'usage-monitor', version: '1.4.3' },
    virtualFiles: migrateVfs,
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      gitCalls.push(args);
      if (args.includes('rev-parse') && args.includes('--abbrev-ref')) {
        fn(null, 'main\n', '');
        return;
      }
      if (args.includes('rev-parse') && args.includes('--absolute-git-dir')) {
        fn(null, `${migrateRoot}/.git\n${args.includes('HEAD') ? `${'a'.repeat(40)}\n` : ''}`, '');
        return;
      }
      if (args.includes('symbolic-ref')) {
        fn(null, 'refs/heads/main\n', '');
        return;
      }
      if (args.includes('rev-parse') && args.includes('HEAD')) {
        fn(null, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', '');
        return;
      }
      if (args.includes('rev-parse') && args.some((a) => String(a).includes('^{commit}'))) {
        fn(null, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n', '');
        return;
      }
      if (args.includes('remote') && args.includes('get-url')) {
        fn(null, 'https://github.com/yuhuan2498281558/antigravity-usage-monitor.git\n', '');
        return;
      }
      if (args.includes('show')) {
        fn(null, JSON.stringify({ name: 'usage-monitor', version: '1.4.4' }), '');
        return;
      }
      if (args.includes('diff-tree')) {
        fn(null, 'M\0plugin.json\0', '');
        return;
      }
      if (args.includes('checkout-index')) {
        const wtIdx = args.indexOf('--work-tree');
        const wtDir = String(args[wtIdx + 1]).replace(/\\/g, '/').replace(/\/+$/, '');
        migrateVfs.set(`${wtDir}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.4.4' }));
        migrateVfs.set(`${wtDir}/sidecars/panel/main.mjs`, '// v1.4.3 main');
        migrateVfs.set(`${wtDir}/sidecars/panel/app.js`, '// v1.4.3 app');
        migrateVfs.set(`${wtDir}/sidecars/panel/styles.css`, '/* v1.4.3 css */');
        migrateVfs.set(`${wtDir}/sidecars/panel/index.html`, '<html>v1.4.3</html>');
        fn(null, '', '');
        return;
      }
      fn(null, '', '');
    },
  });

  const updRes = await migrateH.performPluginUpdate({ isAuto: false });
  assert.equal(updRes.ok, true);
  assert.equal(updRes.currentVersion, '1.4.4');
  const setUrlCall = gitCalls.find((args) => args.includes('remote') && args.includes('set-url'));
  assert.ok(setUrlCall, 'must run git remote set-url origin before fetching');
  assert.equal(setUrlCall[setUrlCall.length - 1], 'https://github.com/yuhuan-dev/antigravity-usage-monitor.git');
});

test('pluginUpdateMode supports manual (default), auto, and off with legacy autoUpdatePlugin compatibility', async () => {
  const defaultH = backendHarness();
  assert.equal(defaultH.loadSettings().pluginUpdateMode, 'manual');
  assert.equal(defaultH.loadSettings().autoUpdatePlugin, false);

  const legacyAutoH = backendHarness({ settings: { autoUpdatePlugin: true } });
  assert.equal(legacyAutoH.loadSettings().pluginUpdateMode, 'auto');
  assert.equal(legacyAutoH.loadSettings().autoUpdatePlugin, true);

  const offSettings = {};
  let gitTriggered = false;
  const offH = backendHarness({
    settings: offSettings,
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/usage-monitor',
    pluginManifest: { name: 'usage-monitor', version: '1.4.0' },
    remoteFetch: async () => ({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        catalogVersion: '2026.11.11.9',
        updatedAt: '2026-11-11T22:00:00+09:00',
        latestPluginVersion: '1.5.0',
        pricing: {
          'gemini-4-argon': { input: 2.0, cache: 0.1, output: 10.0, short: 'argon-4', family: 'Gemini' },
        },
      }),
    }),
    execFileImpl: (_cmd, _args, opts, cb) => {
      gitTriggered = true;
      const fn = typeof opts === 'function' ? opts : cb;
      fn(null, '', '');
    },
  });

  const saveOff = offH.executeSettingsAction({ pluginUpdateMode: 'off' }).updated;
  assert.equal(saveOff.pluginUpdateMode, 'off');
  assert.equal(saveOff.autoUpdatePlugin, false);
  Object.assign(offSettings, saveOff);

  await offH.syncCloudCatalog({ force: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gitTriggered, false, 'pluginUpdateMode=off must never trigger auto update');

  const saveAuto = offH.executeSettingsAction({ pluginUpdateMode: 'auto' }).updated;
  assert.equal(saveAuto.pluginUpdateMode, 'auto');
  assert.equal(saveAuto.autoUpdatePlugin, true);
  Object.assign(offSettings, saveAuto);

  await offH.syncCloudCatalog({ force: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gitTriggered, true, 'pluginUpdateMode=auto triggers background update check');
});

test('argon-b / argon-trial deployment shards resolve phased pricing without wildcarding unknown single-letter suffixes, and custom Git forks suppress upstream update badges', async () => {
  const hPromo = backendHarness({ clock: () => Date.parse('2026-11-20T00:00:00Z') });
  for (const shardSlug of ['gemini-4-argon-b', 'gemini-4-argon-trial']) {
    const promoInfo = hPromo.resolveModelInfo(shardSlug);
    assert.equal(promoInfo.label, 'Gemini 4 Argon');
    assert.equal(promoInfo.shortName, 'argon-4');
    assert.equal(promoInfo.pricing.input, 2.0);
    assert.equal(promoInfo.pricing.output, 10.0);

    const postInfo = hPromo.resolveModelInfo(shardSlug, new Map(), '', '', '', '2026-12-05T00:00:00Z');
    assert.equal(postInfo.pricing.input, 4.0);
    assert.equal(postInfo.pricing.output, 20.0);
  }

  // Unverified single-letter shard must NOT recklessly fall back to base model pricing
  const unknownShard = hPromo.resolveModelInfo('gemini-4-argon-z');
  assert.equal(unknownShard.pricing, null);

  // Custom Git fork: upstream cloud catalog sync updates model pricing, while suppressing upstream version badge
  const forkH = backendHarness({
    hasGitDir: true,
    gitConfigText: '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/custom-contributor/antigravity-usage-monitor.git\n',
    pluginManifest: { name: 'usage-monitor', version: '1.5.0' },
    remoteFetch: async () => ({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        catalogVersion: '2026.12.10.1',
        updatedAt: '2026-12-10T10:00:00Z',
        latestPluginVersion: '1.9.0',
        pricing: {
          'gemini-5-experimental': {
            input: 6.0,
            cache: 0.3,
            output: 30.0,
            short: 'gem-5-exp',
            family: 'Gemini',
          },
        },
      }),
    }),
  });

  assert.equal(forkH.detectCustomGitForkRepo(), 'custom-contributor/antigravity-usage-monitor');
  const statusAfterSync = await forkH.syncCloudCatalog({ force: true });
  assert.equal(statusAfterSync.catalogVersion, '2026.12.10.1');
  assert.equal(statusAfterSync.updateAvailable, false, 'custom fork must not show false update badge from upstream repo');
  assert.equal(statusAfterSync.latestPluginVersion, '1.5.0');
  assert.equal(
    statusAfterSync.releaseUrl,
    'https://github.com/custom-contributor/antigravity-usage-monitor/releases/latest'
  );
  assert.equal(forkH.resolveModelInfo('gemini-5-experimental').pricing.input, 6.0);
});

test('applyExtractedPluginUpdate defers host-watched trigger files until after prune & temp cleanup, with full rollback on failure', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-zip-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const pluginRoot = join(root, 'plugin');
  const stagingDir = join(root, '.update-staging-1');
  const extractedRoot = join(stagingDir, 'extracted', 'usage-monitor');
  const backupDir = join(stagingDir, 'backup');
  const zipFile = join(stagingDir, 'bundle.zip');

  // Seed v1.5.9 installed tree with an obsolete flat backend file and preserved .data
  mkdirSync(join(pluginRoot, 'sidecars', 'panel', 'backend'), { recursive: true });
  mkdirSync(join(pluginRoot, 'sidecars', 'panel', '.data'), { recursive: true });
  writeFileSync(join(pluginRoot, 'plugin.json'), '{"version":"1.5.9"}', 'utf8');
  writeFileSync(join(pluginRoot, 'mcp_config.json'), '{"v":1}', 'utf8');
  writeFileSync(join(pluginRoot, 'sidecars', 'panel', 'sidecar.json'), '{"v":1}', 'utf8');
  writeFileSync(join(pluginRoot, 'sidecars', 'panel', 'main.mjs'), '// v1.5.9 main', 'utf8');
  writeFileSync(join(pluginRoot, 'sidecars', 'panel', 'app.js'), '// v1.5.9 app', 'utf8');
  writeFileSync(join(pluginRoot, 'sidecars', 'panel', 'backend', 'legacy-old.mjs'), '// old', 'utf8');
  writeFileSync(join(pluginRoot, 'sidecars', 'panel', '.data', 'keep.txt'), 'user-data', 'utf8');

  // Seed v1.6.0 extracted tree
  mkdirSync(join(extractedRoot, 'sidecars', 'panel', 'backend', 'runtime'), { recursive: true });
  writeFileSync(zipFile, 'PK-mock', 'utf8');
  writeFileSync(join(extractedRoot, 'plugin.json'), '{"version":"1.6.0"}', 'utf8');
  writeFileSync(join(extractedRoot, 'mcp_config.json'), '{"v":2}', 'utf8');
  writeFileSync(join(extractedRoot, 'sidecars', 'panel', 'sidecar.json'), '{"v":2}', 'utf8');
  writeFileSync(join(extractedRoot, 'sidecars', 'panel', 'main.mjs'), '// v1.6.0 main', 'utf8');
  writeFileSync(join(extractedRoot, 'sidecars', 'panel', 'app.js'), '// v1.6.0 app', 'utf8');
  writeFileSync(
    join(extractedRoot, 'sidecars', 'panel', 'backend', 'runtime', 'sidecar-worker.mjs'),
    '// v1.6.0 worker',
    'utf8'
  );

  const deferredOrder = [];
  applyExtractedPluginUpdate({
    extractedRoot,
    pluginRoot,
    backupDir,
    stagingDir,
    zipFile,
    extractDir: join(stagingDir, 'extracted'),
    onBeforeWriteFile: (relPath) => {
      deferredOrder.push(relPath);
      // Before ANY host-watched trigger file is overwritten:
      // 1) new non-trigger code must already be in place
      assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'panel', 'app.js'), 'utf8'), '// v1.6.0 app');
      assert.equal(
        existsSync(join(pluginRoot, 'sidecars', 'panel', 'backend', 'runtime', 'sidecar-worker.mjs')),
        true
      );
      // 2) obsolete v1.5.9 files must ALREADY be pruned
      assert.equal(existsSync(join(pluginRoot, 'sidecars', 'panel', 'backend', 'legacy-old.mjs')), false);
      // 3) plugin.json must STILL be v1.5.9 until its own turn last
      assert.equal(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'), '{"version":"1.5.9"}');
      // 4) large temp artifacts must already be removed while backupDir remains for rollback
      assert.equal(existsSync(zipFile), false);
      assert.equal(existsSync(join(stagingDir, 'extracted')), false);
      assert.equal(existsSync(backupDir), true);
    },
  });

  assert.deepEqual(deferredOrder, [
    'sidecars/panel/main.mjs',
    'sidecars/panel/sidecar.json',
    'mcp_config.json',
    'plugin.json',
  ]);
  assert.equal(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'), '{"version":"1.6.0"}');
  assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'panel', '.data', 'keep.txt'), 'utf8'), 'user-data');
  assert.equal(existsSync(stagingDir), false);

  // Rollback verification: failure while writing final plugin.json restores full v1.6.0 tree cleanly
  const staging2 = join(root, '.update-staging-2');
  const extracted2 = join(staging2, 'extracted', 'usage-monitor');
  const backup2 = join(staging2, 'backup');
  mkdirSync(join(extracted2, 'sidecars', 'panel', 'backend'), { recursive: true });
  writeFileSync(join(extracted2, 'plugin.json'), '{"version":"1.7.0"}', 'utf8');
  writeFileSync(join(extracted2, 'sidecars', 'panel', 'app.js'), '// v1.7.0 app', 'utf8');
  writeFileSync(join(extracted2, 'sidecars', 'panel', 'backend', 'brand-new.mjs'), '// new', 'utf8');

  assert.throws(() => {
    applyExtractedPluginUpdate({
      extractedRoot: extracted2,
      pluginRoot,
      backupDir: backup2,
      stagingDir: staging2,
      onBeforeWriteFile: (relPath) => {
        if (relPath === 'plugin.json') {
          throw new Error('simulated EPERM on plugin.json');
        }
      },
    });
  }, /simulated EPERM/);

  assert.equal(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'), '{"version":"1.6.0"}');
  assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'panel', 'app.js'), 'utf8'), '// v1.6.0 app');
  assert.equal(existsSync(join(pluginRoot, 'sidecars', 'panel', 'backend', 'brand-new.mjs')), false);
  assert.equal(
    existsSync(join(pluginRoot, 'sidecars', 'panel', 'backend', 'runtime', 'sidecar-worker.mjs')),
    true
  );
});

test('cleanupStaleUpdateStagingDirs removes expired staging leftovers while preserving fresh or active ones', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'um-staging-clean-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const nowMs = Date.now();
  const staleDir = join(dataDir, `.update-staging-${nowMs - 5 * 60 * 1000}`);
  const freshDir = join(dataDir, `.update-staging-${nowMs - 10 * 1000}`);
  const normalFile = join(dataDir, 'settings.json');
  mkdirSync(staleDir, { recursive: true });
  mkdirSync(freshDir, { recursive: true });
  writeFileSync(join(staleDir, 'bundle.zip'), 'old', 'utf8');
  writeFileSync(join(freshDir, 'bundle.zip'), 'fresh', 'utf8');
  writeFileSync(normalFile, '{}', 'utf8');
  const oldSec = (nowMs - 5 * 60 * 1000) / 1000;
  utimesSync(staleDir, oldSec, oldSec);
  const freshSec = (nowMs - 10 * 1000) / 1000;
  utimesSync(freshDir, freshSec, freshSec);

  // Skip completely while an update is actively in progress
  const prevUpdating = pluginUpdateState.isUpdating;
  pluginUpdateState.isUpdating = true;
  try {
    const duringUpdate = cleanupStaleUpdateStagingDirs({ dataDir, nowMs, maxAgeMs: 120_000 });
    assert.deepEqual(duringUpdate.removed, []);
    assert.equal(existsSync(staleDir), true);
  } finally {
    pluginUpdateState.isUpdating = prevUpdating;
  }

  const res = cleanupStaleUpdateStagingDirs({ dataDir, nowMs, maxAgeMs: 120_000 });
  assert.equal(res.removed.length, 1);
  assert.equal(existsSync(staleDir), false);
  assert.equal(existsSync(freshDir), true);
  assert.equal(existsSync(normalFile), true);
  assert.ok(res.deferredDelayMs > 0 && res.deferredDelayMs <= 120_000);
});

test('parseGitDiffTreeNameStatusZ parses NUL-delimited updates/deletes and rejects unsafe paths or states', () => {
  const parsed = parseGitDiffTreeNameStatusZ(
    'A\0sidecars/panel/test/new.test.mjs\0M\0sidecars/panel/styles.css\0D\0sidecars/panel/old.mjs\0T\0plugin.json\0'
  );
  assert.deepEqual(parsed.updatedPaths, [
    'sidecars/panel/test/new.test.mjs',
    'sidecars/panel/styles.css',
    'plugin.json',
  ]);
  assert.deepEqual(parsed.deletedPaths, ['sidecars/panel/old.mjs']);

  assert.throws(() => parseGitDiffTreeNameStatusZ('M\0../escape.js\0'), /不安全路径/);
  assert.throws(() => parseGitDiffTreeNameStatusZ('M\0.git/hooks/pre-commit\0'), /不安全路径/);
  assert.throws(() => parseGitDiffTreeNameStatusZ('M\0C:/Windows/win.ini\0'), /不安全路径/);
  assert.throws(() => parseGitDiffTreeNameStatusZ('R100\0a.js\0b.js\0'), /格式异常|不支持的状态/);
  assert.throws(() => parseGitDiffTreeNameStatusZ('X\0a.js\0'), /不支持的状态/);
});

test('applyStagedGitFastForwardUpdate writes styles.css and advances HEAD/index before touching plugin.json, preserves ignored files, and rolls back cleanly on error', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-git-staged-ff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const originRepo = join(root, 'origin');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(originRepo, { recursive: true });

  const git = (cwd, args) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();

  // Seed origin repo at v1.5.9
  git(originRepo, ['init', '-b', 'main']);
  git(originRepo, ['config', 'core.autocrlf', 'false']);
  git(originRepo, ['config', 'user.email', 'test@example.com']);
  git(originRepo, ['config', 'user.name', 'Test User']);
  mkdirSync(join(originRepo, 'sidecars', 'panel', 'backend'), { recursive: true });
  mkdirSync(join(originRepo, 'sidecars', 'panel', 'test'), { recursive: true });
  writeFileSync(join(originRepo, '.gitignore'), '.data/\n*.log\n', 'utf8');
  writeFileSync(join(originRepo, 'plugin.json'), JSON.stringify({ name: 'usage-monitor', version: '1.5.9' }), 'utf8');
  writeFileSync(join(originRepo, 'mcp_config.json'), '{"v":1}', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'sidecar.json'), '{"v":1}', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'main.mjs'), 'export const v = "1.5.9";\n', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'app.js'), 'const appVersion = "1.5.9";\n', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'styles.css'), '/* v1.5.9 */\nbody { color: #111; }\n', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'index.html'), '<!doctype html><title>1.5.9</title>', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'backend', 'legacy-old.mjs'), 'export const old = 1;\n', 'utf8');
  git(originRepo, ['add', '.']);
  git(originRepo, ['commit', '-m', 'release v1.5.9']);

  // Exercise a real partial clone with local upload-pack and no external network.
  git(originRepo, ['config', 'uploadpack.allowFilter', 'true']);
  git(originRepo, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  execFileSync('git', ['clone', '--no-local', '--filter=blob:none', '-c', 'core.autocrlf=false', originRepo, pluginRoot], { encoding: 'utf8', windowsHide: true });
  const oldHeadSha = git(pluginRoot, ['rev-parse', '--verify', 'HEAD']);
  const gitDir = git(pluginRoot, ['rev-parse', '--absolute-git-dir']);
  mkdirSync(join(pluginRoot, 'sidecars', 'panel', '.data'), { recursive: true });
  writeFileSync(join(pluginRoot, 'sidecars', 'panel', '.data', 'settings.json'), '{"theme":"dark"}', 'utf8');
  writeFileSync(join(pluginRoot, 'local-debug.log'), 'keep-ignored-log', 'utf8');

  // Advance origin to v1.6.0 with large styles.css, deleted legacy file, and files sorting alphabetically after styles.css
  const v160Css = `/* v1.6.0 */\n${'.panel-card { display: flex; }\n'.repeat(2500)}`;
  writeFileSync(join(originRepo, 'plugin.json'), JSON.stringify({ name: 'usage-monitor', version: '1.6.0' }), 'utf8');
  writeFileSync(join(originRepo, 'mcp_config.json'), '{"v":2}', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'sidecar.json'), '{"v":2}', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'main.mjs'), 'export const v = "1.6.0";\n', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'app.js'), 'const appVersion = "1.6.0";\n', 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'styles.css'), v160Css, 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'index.html'), '<!doctype html><title>1.6.0</title>', 'utf8');
  rmSync(join(originRepo, 'sidecars', 'panel', 'backend', 'legacy-old.mjs'));
  mkdirSync(join(originRepo, 'sidecars', 'panel', 'backend', 'runtime'), { recursive: true });
  writeFileSync(
    join(originRepo, 'sidecars', 'panel', 'backend', 'runtime', 'worker.mjs'),
    'export const worker = true;\n',
    'utf8'
  );
  writeFileSync(
    join(originRepo, 'sidecars', 'panel', 'test', 'z-after-styles.test.mjs'),
    '// alphabetically after styles.css\n',
    'utf8'
  );
  for (let i = 0; i < 159; i++) {
    writeFileSync(join(originRepo, 'sidecars', 'panel', 'test', 'blob-' + i), String(i));
  }
  git(originRepo, ['add', '-A']);
  git(originRepo, ['commit', '-m', 'release v1.6.0']);

  // Fetch into pluginRoot (read-only object fetch, worktree stays at v1.5.9)
  git(pluginRoot, ['fetch', 'origin', 'main']);
  const targetSha = git(pluginRoot, ['rev-parse', '--verify', 'origin/main^{commit}']);

  const missingBlobs = () => git(pluginRoot, ['rev-list', '--objects', '--missing=print', targetSha + '^{tree}'])
    .split(/\r?\n/).filter(line => line.startsWith('?'));
  const missingCount = missingBlobs().length;
  assert.ok(missingCount > 150);
  const batches = [];
  // 1. Verify full rollback when a deferred trigger file write fails (simulated EPERM on plugin.json)
  const writeError = new Error('simulated EPERM on plugin.json');
  await assert.rejects(
    () =>
      applyStagedGitFastForwardUpdate({
        pluginRoot,
        targetBranch: 'main',
        oldHeadSha,
        targetSha,
        gitDir,
        previousVersion: '1.5.9',
        gitNetOpts: { env: { ...process.env, TEST_GIT_NETWORK: 'forwarded' } },
        execGit: (cmd, args, opts) => {
          if (args.includes('fetch')) {
            assert.equal(opts.env.TEST_GIT_NETWORK, 'forwarded');
            batches.push(args.slice(args.indexOf('origin') + 1));
          }
          return runUpdaterExecFile(cmd, args, opts);
        },
        onBeforeWriteFile: (relPath) => {
          if (relPath === 'plugin.json') {
            throw writeError;
          }
        },
      }),
    (err) => err === writeError
  );
  assert.equal(missingBlobs().length, 0);
  assert.equal(batches.length, 2);
  assert.equal(batches.flat().length, missingCount);
  assert.equal(git(pluginRoot, ['rev-parse', 'HEAD']), oldHeadSha, 'HEAD must roll back to v1.5.9');
  assert.equal(git(pluginRoot, ['status', '--porcelain']), '', 'worktree and index must be clean after rollback');
  assert.equal(existsSync(join(gitDir, 'index.lock')), false);
  assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.5.9');
  assert.equal(existsSync(join(pluginRoot, 'sidecars', 'panel', 'backend', 'legacy-old.mjs')), true);
  assert.equal(existsSync(join(pluginRoot, 'sidecars', 'panel', 'test', 'z-after-styles.test.mjs')), false);
  assert.equal(readFileSync(join(pluginRoot, 'local-debug.log'), 'utf8'), 'keep-ignored-log');

  // 2. Verify happy-path ordering & invariants before ANY host-watched trigger file is written
  let sawBeforeUpdateRef = false;
  const deferredOrder = [];
  const res = await applyStagedGitFastForwardUpdate({
    pluginRoot,
    targetBranch: 'main',
    oldHeadSha,
    targetSha,
    gitDir,
    previousVersion: '1.5.9',
    onBeforeUpdateRef: () => {
      sawBeforeUpdateRef = true;
      // Non-trigger files (including styles.css and files sorting after it) are already fully written
      assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'panel', 'styles.css'), 'utf8'), v160Css);
      assert.equal(existsSync(join(pluginRoot, 'sidecars', 'panel', 'test', 'z-after-styles.test.mjs')), true);
      assert.equal(existsSync(join(pluginRoot, 'sidecars', 'panel', 'backend', 'legacy-old.mjs')), false);
      // plugin.json is still old so host has NOT restarted yet
      assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.5.9');
      assert.equal(git(pluginRoot, ['rev-parse', 'HEAD']), oldHeadSha);
    },
    onBeforeWriteFile: (relPath) => {
      deferredOrder.push(relPath);
      // Before ANY trigger file is touched:
      // - styles.css and all non-trigger files are already complete
      assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'panel', 'styles.css'), 'utf8'), v160Css);
      assert.equal(existsSync(join(pluginRoot, 'sidecars', 'panel', 'test', 'z-after-styles.test.mjs')), true);
      // - HEAD & index are ALREADY advanced and .git/index.lock is GONE (safe even if host kills sidecar right after plugin.json write!)
      assert.equal(git(pluginRoot, ['rev-parse', 'HEAD']), targetSha);
      assert.equal(existsSync(join(gitDir, 'index.lock')), false);
      // - plugin.json is STILL v1.5.9 until its own turn last
      assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.5.9');
    },
  });

  assert.equal(sawBeforeUpdateRef, true);
  assert.deepEqual(deferredOrder, [
    'sidecars/panel/main.mjs',
    'sidecars/panel/sidecar.json',
    'mcp_config.json',
    'plugin.json',
  ]);
  assert.deepEqual(res.deferredFiles, deferredOrder);
  assert.equal(git(pluginRoot, ['rev-parse', 'HEAD']), targetSha);
  assert.equal(git(pluginRoot, ['symbolic-ref', 'HEAD']), 'refs/heads/main');
  assert.equal(git(pluginRoot, ['status', '--porcelain']), '', 'repo must be 100% clean immediately after plugin.json lands');
  assert.equal(existsSync(join(gitDir, 'index.lock')), false);
  assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.6.0');
  assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'panel', 'styles.css'), 'utf8'), v160Css);
  assert.equal(readFileSync(join(pluginRoot, 'local-debug.log'), 'utf8'), 'keep-ignored-log');
  assert.equal(
    readFileSync(join(pluginRoot, 'sidecars', 'panel', '.data', 'settings.json'), 'utf8'),
    '{"theme":"dark"}'
  );

  // 3. Reject a corrupted upstream commit with 0-byte styles.css BEFORE modifying pluginRoot at all
  writeFileSync(join(originRepo, 'plugin.json'), JSON.stringify({ name: 'usage-monitor', version: '1.6.1' }), 'utf8');
  writeFileSync(join(originRepo, 'sidecars', 'panel', 'styles.css'), '', 'utf8');
  git(originRepo, ['add', '-A']);
  git(originRepo, ['commit', '-m', 'broken 0-byte css']);
  git(pluginRoot, ['fetch', 'origin', 'main']);
  const brokenSha = git(pluginRoot, ['rev-parse', '--verify', 'origin/main^{commit}']);

  await assert.rejects(
    () =>
      applyStagedGitFastForwardUpdate({
        pluginRoot,
        targetBranch: 'main',
        oldHeadSha: targetSha,
        targetSha: brokenSha,
        gitDir,
        previousVersion: '1.6.0',
      }),
    /空文件\(0 字节\): sidecars\/panel\/styles\.css/
  );
  assert.equal(git(pluginRoot, ['rev-parse', 'HEAD']), targetSha);
  assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'panel', 'styles.css'), 'utf8'), v160Css);
  assert.equal(git(pluginRoot, ['status', '--porcelain']), '');
});

test('staged Git update resumes cleanly after mid-update termination across phases, handles cross-process/worker reloads, and preserves conflicts/user edits', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-git-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const normPath = (p) => {
    const resolved = typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
    const slash = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? slash.toLowerCase() : slash;
  };
  const git = (cwd, ...args) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();

  const origin = join(root, 'origin');
  const mainFile = 'sidecars/panel/main.mjs';
  const sidecarFile = 'sidecars/panel/sidecar.json';
  const cssFile = 'sidecars/panel/styles.css';
  const manifestFile = 'plugin.json';
  const v1 = '{"version":"1.0.0"}';
  const v2 = '{"version":"2.0.0"}';
  mkdirSync(join(origin, 'sidecars', 'panel'), { recursive: true });
  git(origin, 'init', '-b', 'main');
  git(origin, 'config', 'core.autocrlf', 'false');
  git(origin, 'config', 'user.email', 'test@example.com');
  git(origin, 'config', 'user.name', 'Test User');
  for (const [rel, content] of [
    [manifestFile, v1],
    [sidecarFile, v1],
    [mainFile, '// v1\n'],
    [cssFile, '/* v1 */\n'],
    ['sidecars/panel/app.js', '// app\n'],
    ['sidecars/panel/index.html', '<html></html>'],
  ]) {
    writeFileSync(join(origin, rel), content, 'utf8');
  }
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'v1');
  const oldHeadSha = git(origin, 'rev-parse', 'HEAD');
  const oldTree = git(origin, 'rev-parse', 'HEAD^{tree}');
  git(origin, 'checkout', '-b', 'release/2');
  for (const [rel, content] of [
    [manifestFile, v2],
    [sidecarFile, v2],
    [mainFile, '// v2\n'],
    [cssFile, '/* v2 */\n'],
  ]) {
    writeFileSync(join(origin, rel), content, 'utf8');
  }
  git(origin, 'commit', '-am', 'v2');
  const targetSha = git(origin, 'rev-parse', 'HEAD');
  const targetTree = git(origin, 'rev-parse', 'HEAD^{tree}');
  git(origin, 'checkout', 'main');

  const updaterUrl = new URL('../backend/updater/staged-apply.mjs', import.meta.url).href;
  const childScript = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { applyStagedGitFastForwardUpdate, runUpdaterExecFile } from ${JSON.stringify(updaterUrl)};
    const [phase, pluginRoot, gitDir, oldHeadSha, targetSha] = workerData ?? process.argv.slice(1);
    await applyStagedGitFastForwardUpdate({
      pluginRoot, gitDir, oldHeadSha, targetSha,
      execGit(cmd, args, opts) {
        if (args[0] === '-C' && (
          (phase === 'before-ref' && args[2] === 'update-ref') ||
          (phase === 'before-index' && args[2] === 'read-tree')
        )) process.exit(85);
        return runUpdaterExecFile(cmd, args, opts);
      },
      onBeforeWriteFile(rel) {
        if (rel !== ${JSON.stringify(sidecarFile)}) return;
        if (phase === 'partial-triggers') process.exit(85);
        if (phase === 'worker-reload') {
          parentPort.postMessage({ type: 'paused', pid: process.pid });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
      },
    });
  `;

  for (const phase of ['before-ref', 'before-index', 'partial-triggers', 'worker-reload']) {
    await t.test(phase, async (subtest) => {
      const pluginRoot = join(root, phase);
      git(root, 'clone', '-c', 'core.autocrlf=false', origin, pluginRoot);
      const gitDir = git(pluginRoot, 'rev-parse', '--absolute-git-dir');
      const journalPath = join(gitDir, 'usage-monitor-update', 'pending.json');
      const childOptions = {
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          ...process.env,
          USAGE_MONITOR_DATA_DIR: join(root, 'data'),
          ANTIGRAVITY_GEMINI_DIR: join(root, 'gemini'),
          ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
        },
      };

      if (phase === 'worker-reload') {
        const workers = [];
        const resumeScript = `
          import { parentPort, workerData } from 'node:worker_threads';
          import { recoverStagedGitFastForwardUpdate } from ${JSON.stringify(updaterUrl)};
          const recovered = await recoverStagedGitFastForwardUpdate({ pluginRoot: workerData[1] });
          parentPort.postMessage({ type: 'recovered', recovered, pid: process.pid });
          parentPort.on('message', ({ id }) => parentPort.postMessage({ type: 'shutdown_ack', id }));
        `;
        class FixtureWorker extends Worker {
          constructor() {
            super(workers.length ? resumeScript : childScript, {
              eval: true,
              execArgv: [],
              workerData: [phase, pluginRoot, gitDir, oldHeadSha, targetSha],
              env: childOptions.env,
            });
            workers.push(this);
          }
        }
        const waitFor = async (worker, type) => {
          for await (const [message] of on(worker, 'message', { signal: AbortSignal.timeout(10_000) })) {
            if (message.type === type) return message;
          }
        };
        const mainUrl = new URL('../main.mjs', import.meta.url);
        const source = stripModuleSyntax(readFileSync(mainUrl, 'utf8')).replaceAll(
          'import.meta.url',
          JSON.stringify(mainUrl.href)
        );
        const runtime = runInNewContext(
          `${source}
          ({ reloadBackendWorker, async stop() {
            const worker = activeWorker;
            activeWorker = null;
            await stopWorkerGracefully(worker);
          } });`,
          {
            Worker: FixtureWorker,
            SidecarApp: class { page() {} api() {} run() {} },
            BRIDGE_API_ROUTE_DEFS: [],
            PLUGIN_ROOT: pluginRoot,
            URL,
            basename,
            dirname,
            join,
            existsSync,
            readdirSync,
            readFileSync,
            rmSync,
            statSync,
            console,
            clearTimeout,
            setTimeout,
            process: {
              pid: process.pid,
              env: { ANTIGRAVITY_LS_ADDRESS: 'fixture-host' },
              versions: {},
              execArgv: [],
              once() {},
            },
          }
        );
        subtest.after(() => runtime.stop());
        const [first] = workers;
        const firstThread = first.threadId;
        assert.equal((await waitFor(first, 'paused')).pid, process.pid);
        assert.equal(readFileSync(join(pluginRoot, mainFile), 'utf8'), '// v2\n');
        assert.equal(readFileSync(join(pluginRoot, sidecarFile), 'utf8'), v1);
        assert.equal(existsSync(journalPath), true);

        // Unreported same-thread claim (simulates abrupt terminate before postMessage arrives) must be swept on exit,
        // while a sibling worker thread's claim must remain untouched.
        const unreportedOwnClaim = join(
          gitDir,
          `usage-monitor-update-claim-${process.pid}-${firstThread}-11111111-1111-4111-8111-111111111111`
        );
        const otherThreadClaim = join(
          root,
          `usage-monitor-update-claim-${process.pid}-${firstThread + 1}-00000000-0000-0000-0000-000000000000`
        );
        writeFileSync(unreportedOwnClaim, '', 'utf8');
        writeFileSync(otherThreadClaim, '', 'utf8');
        first.emit('message', { type: 'git_update_claim', path: otherThreadClaim });

        const replacement = await runtime.reloadBackendWorker();
        assert.notEqual(replacement.threadId, firstThread);
        assert.deepEqual(await waitFor(replacement, 'recovered'), {
          type: 'recovered',
          recovered: true,
          pid: process.pid,
        });
        assert.equal(existsSync(unreportedOwnClaim), false, 'abrupt-terminate own-thread claim must be swept by prefix');
        assert.equal(existsSync(otherThreadClaim), true, 'other thread claim must never be deleted');
        assert.equal(existsSync(journalPath), false);
        assert.equal(git(pluginRoot, 'status', '--porcelain'), '');
        return;
      }

      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', childScript, phase, pluginRoot, gitDir, oldHeadSha, targetSha],
        childOptions
      );
      assert.equal(result.status, 85, result.stderr);
      const read = (rel) => readFileSync(join(pluginRoot, rel), 'utf8');
      const recover = () => recoverStagedGitFastForwardUpdate({ pluginRoot });
      const partial = phase === 'partial-triggers';

      assert.equal(existsSync(journalPath), true);
      assert.equal(inspectPluginInstallHealth({ pluginRoot, logWarning: false }).ok, false);
      assert.equal(git(pluginRoot, 'rev-parse', 'HEAD'), phase === 'before-ref' ? oldHeadSha : targetSha);
      assert.equal(git(pluginRoot, 'write-tree'), partial ? targetTree : oldTree);
      assert.equal(read(mainFile), partial ? '// v2\n' : '// v1\n');
      assert.equal(read(sidecarFile), v1);
      assert.equal(read(manifestFile), v1);
      assert.equal(read(cssFile), '/* v2 */\n');

      if (phase === 'before-ref') {
        git(pluginRoot, 'branch', 'other');
        git(pluginRoot, 'symbolic-ref', 'HEAD', 'refs/heads/other');
        await assert.rejects(recover, /分支与更新记录不匹配/);
        assert.equal(git(pluginRoot, 'rev-parse', 'HEAD'), oldHeadSha);
        git(pluginRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      }

      if (phase === 'before-index') {
        const indexLock = join(gitDir, 'index.lock');
        writeFileSync(indexLock, '', 'utf8');
        await assert.rejects(recover, /检测到 Git 索引锁/);
        assert.equal(existsSync(indexLock), true);
        rmSync(indexLock);
        git(pluginRoot, 'add', cssFile);
        const userTree = git(pluginRoot, 'write-tree');
        await assert.rejects(recover, /索引与预期提交不匹配/);
        assert.equal(git(pluginRoot, 'write-tree'), userTree);
        assert.equal(read(mainFile), '// v1\n');
        git(pluginRoot, 'read-tree', oldHeadSha);
      }

      if (partial) {
        for (const [rel, original] of [[mainFile, '// v2\n'], [manifestFile, v1]]) {
          writeFileSync(join(pluginRoot, rel), 'user edit', 'utf8');
          await assert.rejects(recover, /触发文件与记录中的更新前、更新后内容均不匹配/);
          assert.equal(read(rel), 'user edit');
          assert.equal(read(sidecarFile), v1);
          assert.equal(existsSync(journalPath), true);
          writeFileSync(join(pluginRoot, rel), original, 'utf8');
        }
        writeFileSync(join(pluginRoot, manifestFile), '', 'utf8');
        const warning = t.mock.method(console, 'error', () => {});
        try {
          const health = inspectPluginInstallHealth({ pluginRoot });
          assert.equal(health.ok, false);
          assert.equal(normPath(health.pendingGitUpdate.path), normPath(journalPath));
          assert.deepEqual(health.emptyFiles, [manifestFile]);
          assert.match(warning.mock.calls[0].arguments[0], /Git 更新待恢复/);
          assert.doesNotMatch(warning.mock.calls[0].arguments[0], /reset --hard/);
        } finally {
          warning.mock.restore();
        }
        writeFileSync(join(pluginRoot, manifestFile), v1, 'utf8');
        writeFileSync(join(pluginRoot, cssFile), '/* user edit */\n', 'utf8');
      }

      // Cross-process + concurrent in-thread recovery: exactly one completes recovery and the others cleanly see false.
      const peerScript = `
        import { recoverStagedGitFastForwardUpdate } from ${JSON.stringify(updaterUrl)};
        console.log(await recoverStagedGitFastForwardUpdate({ pluginRoot: process.argv[1] }));
      `;
      const otherProc = promisify(execFile)(
        process.execPath,
        ['--input-type=module', '-e', peerScript, pluginRoot],
        childOptions
      ).then(({ stdout }) => stdout.trim() === 'true');
      const [localA, localB, remote] = await Promise.all([recover(), recover(), otherProc]);
      assert.deepEqual([localA, localB, remote].sort(), [false, false, true]);
      assert.equal(isGitUpdateRecoveryInFlight(), false);
      assert.equal(await recover(), false);
      assert.equal(existsSync(journalPath), false);
      assert.equal(git(pluginRoot, 'rev-parse', 'HEAD'), targetSha);
      assert.equal(git(pluginRoot, 'write-tree'), targetTree);
      assert.equal(read(mainFile), '// v2\n');
      assert.equal(read(sidecarFile), v2);
      assert.equal(read(manifestFile), v2);
      assert.equal(read(cssFile), partial ? '/* user edit */\n' : '/* v2 */\n');
      assert.equal(git(pluginRoot, 'status', '--porcelain'), partial ? `M ${cssFile}` : '');
    });
  }
});

test('staged Git update tolerates pre-existing pending.json.tmp and case/mixed-slash gitDir paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-git-path-tmp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();

  const origin = join(root, 'origin');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(join(origin, 'sidecars', 'panel'), { recursive: true });
  git(origin, 'init', '-b', 'main');
  git(origin, 'config', 'core.autocrlf', 'false');
  git(origin, 'config', 'user.email', 'test@example.com');
  git(origin, 'config', 'user.name', 'Test User');
  for (const [rel, content] of [
    ['plugin.json', '{"version":"1.0.0"}'],
    ['sidecars/panel/main.mjs', '// v1\n'],
    ['sidecars/panel/app.js', '// app\n'],
    ['sidecars/panel/styles.css', '/* v1 */\n'],
    ['sidecars/panel/index.html', '<html></html>'],
  ]) {
    writeFileSync(join(origin, rel), content, 'utf8');
  }
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'v1');
  const oldHeadSha = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', '-b', 'release/1.1');
  writeFileSync(join(origin, 'plugin.json'), '{"version":"1.1.0"}', 'utf8');
  writeFileSync(join(origin, 'sidecars/panel/main.mjs'), '// v2\n', 'utf8');
  git(origin, 'commit', '-am', 'v2');
  const targetSha = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', 'main');

  git(root, 'clone', '-c', 'core.autocrlf=false', origin, pluginRoot);
  const rawGitDir = git(pluginRoot, 'rev-parse', '--absolute-git-dir');
  const mixedCaseGitDir =
    process.platform === 'win32'
      ? rawGitDir.replace(/^[a-zA-Z]:/, (m) => (m === m.toLowerCase() ? m.toUpperCase() : m.toLowerCase()))
      : rawGitDir;
  mkdirSync(join(rawGitDir, 'usage-monitor-update'), { recursive: true });
  writeFileSync(join(rawGitDir, 'usage-monitor-update', 'pending.json.tmp'), 'stale', 'utf8');

  const res = await applyStagedGitFastForwardUpdate({
    pluginRoot,
    targetBranch: 'main',
    oldHeadSha,
    targetSha,
    gitDir: mixedCaseGitDir,
    previousVersion: '1.0.0',
  });
  assert.equal(res.targetSha, targetSha);
  assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '1.1.0');
  assert.equal(git(pluginRoot, 'status', '--porcelain'), '');
});

test('bridge startup runs maintenance after Git recovery, defers mid-recovery version drift, and reloads once on success', async () => {
  const source = BACKEND_MODULE_FILES.map((rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')).join('\n');
  for (const succeeds of [true, false]) {
    let finishRecovery = null;
    const h = backendHarness({
      sourceText: `${source}
        lsRuntimeEndpoint.addr = 'startup.test';
        ensureCliStatusLineConfigured = () => {};
        ensureCliUsageHookConfigured = () => {};
        let capturedDrift = null;
        startDefaultWindowBridge = (opts) => { capturedDrift = opts.onVersionDrift; return null; };
        ensureLsEndpointDiscovered = async () => false;
        syncFxRates = async () => {};
        recoverStagedGitFastForwardUpdate = () => new Promise((res, rej) => {
          console.error('recover-start');
          setTimeout(() => {
            console.error('recover-end');
            if (${succeeds}) res(true);
            else rej(new Error('recover conflict'));
          }, 9999);
        });
        cleanupStaleUpdateStagingDirs = () => console.error('cleanup');
        inspectPluginInstallHealth = () => console.error('health');
        bootWindowBridgeRuntime({ onRestart: () => console.error('reload') });
        if (${succeeds}) capturedDrift?.();
      `,
      timerApi: {
        setTimeout(callback, delay) {
          if (delay === 1500) callback();
          if (delay === 9999) finishRecovery = callback;
          return { unref() {} };
        },
        clearTimeout() {},
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(typeof finishRecovery, 'function');
    // Mid-recovery drift MUST NOT trigger reload before recovery finishes.
    assert.deepEqual(h.state.errors, ['recover-start']);
    finishRecovery();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      h.state.errors,
      succeeds
        ? ['recover-start', 'recover-end', 'cleanup', 'health', 'reload']
        : ['recover-start', 'recover-end', '[usage-monitor] recover conflict', 'cleanup', 'health']
    );
    assert.equal(h.getCloudStatus().lastUpdateError, succeeds ? null : 'recover conflict');
  }
});

test('inspectPluginInstallHealth detects 0-byte core assets and stale .git/index.lock while ignoring fresh locks, and performPluginUpdate reports lock recovery hint', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-health-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(join(root, 'sidecars', 'panel'), { recursive: true });
  writeFileSync(join(root, 'plugin.json'), '{"version":"1.6.0"}', 'utf8');
  writeFileSync(join(root, 'sidecars', 'panel', 'main.mjs'), '// ok', 'utf8');
  writeFileSync(join(root, 'sidecars', 'panel', 'app.js'), '// ok', 'utf8');
  writeFileSync(join(root, 'sidecars', 'panel', 'styles.css'), 'body{}', 'utf8');
  writeFileSync(join(root, 'sidecars', 'panel', 'index.html'), '<html></html>', 'utf8');

  const nowMs = Date.now();
  const healthy = inspectPluginInstallHealth({ pluginRoot: root, nowMs, logWarning: false });
  assert.equal(healthy.ok, true);
  assert.deepEqual(healthy.missingFiles, []);
  assert.deepEqual(healthy.emptyFiles, []);
  assert.equal(healthy.staleGitIndexLock, null);

  // Fresh index.lock (< grace window) must NOT be flagged as stale
  const lockPath = join(root, '.git', 'index.lock');
  writeFileSync(lockPath, '', 'utf8');
  const freshSec = (nowMs - 10_000) / 1000;
  utimesSync(lockPath, freshSec, freshSec);
  const withFreshLock = inspectPluginInstallHealth({
    pluginRoot: root,
    nowMs,
    staleLockAgeMs: 120_000,
    logWarning: false,
  });
  assert.equal(withFreshLock.ok, true);
  assert.equal(withFreshLock.staleGitIndexLock, null);

  // Truncated 0-byte styles.css + expired .git/index.lock must both be detected without mutating files
  writeFileSync(join(root, 'sidecars', 'panel', 'styles.css'), '', 'utf8');
  const staleSec = (nowMs - 5 * 60 * 1000) / 1000;
  utimesSync(lockPath, staleSec, staleSec);
  const broken = inspectPluginInstallHealth({
    pluginRoot: root,
    nowMs,
    staleLockAgeMs: 120_000,
    logWarning: false,
  });
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.emptyFiles, ['sidecars/panel/styles.css']);
  assert.equal(broken.staleGitIndexLock?.path, lockPath);
  assert.ok(broken.staleGitIndexLock.ageMs >= 120_000);
  assert.equal(existsSync(lockPath), true, 'read-only health inspection must not delete files');

  // performPluginUpdate surfaces actionable Chinese guidance when git status fails due to index.lock
  const lockH = backendHarness({
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/usage-monitor',
    pluginManifest: { name: 'usage-monitor', version: '1.5.9' },
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      if (args.includes('status')) {
        fn(new Error("fatal: Unable to create '.../.git/index.lock': File exists."));
        return;
      }
      fn(null, '', '');
    },
  });
  const lockRes = await lockH.performPluginUpdate({ isAuto: false });
  assert.equal(lockRes.ok, false);
  assert.match(lockRes.message, /\.git\/index\.lock/);
  assert.match(lockRes.message, /git reset --hard/);
});

function crc32ForTest(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const rawData = item.isDir ? Buffer.alloc(0) : Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const method = item.method ?? (item.isDir ? 0 : 8);
    const payload = item.rawPayload
      ? item.rawPayload
      : item.isDir
        ? Buffer.alloc(0)
        : method === 8
          ? deflateRawSync(rawData)
          : rawData;
    const crc = item.crc32Override ?? crc32ForTest(rawData);
    const uncompressedSize = item.uncompressedSizeOverride ?? rawData.length;
    const flags = item.flags ?? 0;
    const versionMadeBy = item.versionMadeBy ?? ((3 << 8) | 20);
    const unixMode = item.unixMode ?? (item.isDir ? 0o040755 : 0o100644);
    const extAttrs = item.extAttrsOverride ?? ((unixMode << 16) >>> 0);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(item.lfhSigOverride ?? 0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(versionMadeBy, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(extAttrs, 38);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('extractZipWithNodeBuiltin extracts STORE/DEFLATE/nested/UTF-8 entries, preserves POSIX exec bit, and rejects unsafe or corrupted archives', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-builtin-zip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const zipBuf = buildTestZip([
    { name: 'usage-monitor/', isDir: true },
    { name: 'usage-monitor/plugin.json', data: '{"name":"usage-monitor","version":"1.6.2"}', method: 0 },
    { name: 'usage-monitor/sidecars/panel/main.mjs', data: 'export const ok = "中文-payload";\n'.repeat(40), method: 8 },
    { name: 'usage-monitor/scripts/run.sh', data: '#!/bin/sh\necho hi\n', method: 8, unixMode: 0o100755 },
    { name: 'usage-monitor/empty.txt', data: '', method: 8 },
  ]);
  const zipFile = join(root, 'release.zip');
  const extractDir = join(root, 'extracted');
  writeFileSync(zipFile, zipBuf);

  const chmodCalls = [];
  const stats = extractZipWithNodeBuiltin(zipFile, extractDir, {
    platform: 'linux',
    chmodFn: (p, mode) => chmodCalls.push({ path: p, mode }),
  });
  assert.equal(stats.extractedFiles, 4);
  assert.equal(stats.extractedDirs, 1);
  assert.equal(
    readFileSync(join(extractDir, 'usage-monitor', 'plugin.json'), 'utf8'),
    '{"name":"usage-monitor","version":"1.6.2"}'
  );
  assert.equal(
    readFileSync(join(extractDir, 'usage-monitor', 'sidecars', 'panel', 'main.mjs'), 'utf8'),
    'export const ok = "中文-payload";\n'.repeat(40)
  );
  assert.equal(readFileSync(join(extractDir, 'usage-monitor', 'empty.txt'), 'utf8'), '');
  assert.equal(chmodCalls.length, 1);
  assert.match(chmodCalls[0].path.replace(/\\/g, '/'), /usage-monitor\/scripts\/run\.sh$/);
  assert.equal(chmodCalls[0].mode, 0o755);

  // On win32, chmodFn is not called
  const winDir = join(root, 'extracted-win');
  const winChmodCalls = [];
  extractZipWithNodeBuiltin(zipFile, winDir, {
    platform: 'win32',
    chmodFn: (p, mode) => winChmodCalls.push({ path: p, mode }),
  });
  assert.equal(winChmodCalls.length, 0);

  // Reject path traversal, absolute/drive paths, NUL bytes, symlinks, encrypted entries, CRC/LFH mismatch, and size bombs
  const unsafeCases = [
    { label: 'zip-slip', zip: buildTestZip([{ name: '../escape.txt', data: 'x' }]), err: /不安全路径/ },
    { label: 'abs-path', zip: buildTestZip([{ name: '/etc/passwd', data: 'x' }]), err: /不安全路径/ },
    { label: 'drive-path', zip: buildTestZip([{ name: 'C:/Windows/win.ini', data: 'x' }]), err: /不安全路径/ },
    { label: 'nul-byte', zip: buildTestZip([{ name: 'bad\0file.txt', data: 'x' }]), err: /不安全路径/ },
    { label: 'symlink', zip: buildTestZip([{ name: 'link', data: '/etc/passwd', unixMode: 0o120777 }]), err: /符号链接/ },
    { label: 'encrypted', zip: buildTestZip([{ name: 'secret.txt', data: 'x', flags: 0x0001 }]), err: /加密条目/ },
    { label: 'bad-crc', zip: buildTestZip([{ name: 'a.txt', data: 'hello', crc32Override: 0x12345678 }]), err: /CRC32/ },
    { label: 'bad-lfh', zip: buildTestZip([{ name: 'a.txt', data: 'hello', lfhSigOverride: 0xdeadbeef }]), err: /本地文件头/ },
    {
      label: 'deflate-bomb-lying-header',
      zip: buildTestZip([{ name: 'bomb.txt', data: 'A'.repeat(4096), uncompressedSizeOverride: 16, method: 8 }]),
      err: /解压体积超出限制|解压长度校验失败/,
      opts: { maxUncompressedBytes: 512 },
    },
  ];
  for (const tc of unsafeCases) {
    const outDir = join(root, `bad-${tc.label}`);
    assert.throws(
      () => extractZipWithNodeBuiltin(zipFile, outDir, { zipBuffer: tc.zip, ...(tc.opts || {}) }),
      tc.err,
      tc.label
    );
  }
});

test('extractZipArchive falls back to Node built-in on missing unzip/PowerShell, chains python3/bsdtar for exotic methods, and surfaces clear guidance', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-zip-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const validZip = buildTestZip([
    { name: 'usage-monitor/plugin.json', data: '{"name":"usage-monitor","version":"1.6.2"}', method: 8 },
    { name: 'usage-monitor/sidecars/panel/app.js', data: 'console.log("ok");', method: 0 },
  ]);
  const zipFile = join(root, 'bundle.zip');
  writeFileSync(zipFile, validZip);

  // 1. Linux without `unzip` (ENOENT) transparently succeeds via pure-Node built-in extractor
  const linuxDir = join(root, 'linux-out');
  const linuxCalls = [];
  const linuxRes = await extractZipArchive(zipFile, linuxDir, {
    platform: 'linux',
    zipBuffer: validZip,
    execFileFn: async (cmd, args) => {
      linuxCalls.push([cmd, args]);
      throw new Error('spawn unzip ENOENT');
    },
  });
  assert.equal(linuxRes.method, 'node-builtin');
  assert.equal(linuxCalls.length, 1);
  assert.equal(linuxCalls[0][0], 'unzip');
  assert.equal(
    readFileSync(join(linuxDir, 'usage-monitor', 'plugin.json'), 'utf8'),
    '{"name":"usage-monitor","version":"1.6.2"}'
  );
  assert.equal(
    readFileSync(join(linuxDir, 'usage-monitor', 'sidecars', 'panel', 'app.js'), 'utf8'),
    'console.log("ok");'
  );

  // 2. Windows PowerShell failure transparently falls back to Node built-in extractor
  const winDir = join(root, 'win-out');
  const winRes = await extractZipArchive(zipFile, winDir, {
    platform: 'win32',
    zipBuffer: validZip,
    execFileFn: async () => {
      throw new Error('powershell restricted');
    },
  });
  assert.equal(winRes.method, 'node-builtin');
  assert.equal(
    readFileSync(join(winDir, 'usage-monitor', 'plugin.json'), 'utf8'),
    '{"name":"usage-monitor","version":"1.6.2"}'
  );

  // 3. Exotic compression method (e.g. Deflate64 = 9) when unzip is missing tries python3 then bsdtar, and shows actionable message when all fail
  const exoticZip = buildTestZip([
    { name: 'usage-monitor/plugin.json', data: '{"version":"1.6.2"}', method: 9, rawPayload: Buffer.from('raw') },
  ]);
  const exoticFile = join(root, 'exotic.zip');
  writeFileSync(exoticFile, exoticZip);

  const triedCmds = [];
  await assert.rejects(
    () =>
      extractZipArchive(exoticFile, join(root, 'exotic-fail'), {
        platform: 'linux',
        zipBuffer: exoticZip,
        execFileFn: async (cmd) => {
          triedCmds.push(cmd);
          throw new Error(`spawn ${cmd} ENOENT`);
        },
      }),
    /未安装 unzip[\s\S]*安装 unzip[\s\S]*Git/
  );
  assert.deepEqual(triedCmds, ['unzip', 'python3', 'bsdtar']);

  // 4. Integrity/security error is immediately rethrown without invoking python3/bsdtar
  const badCrcZip = buildTestZip([{ name: 'a.txt', data: 'abc', crc32Override: 0x01020304 }]);
  const integrityCalls = [];
  await assert.rejects(
    () =>
      extractZipArchive(zipFile, join(root, 'bad-crc'), {
        platform: 'linux',
        zipBuffer: badCrcZip,
        execFileFn: async (cmd) => {
          integrityCalls.push(cmd);
          throw new Error('spawn unzip ENOENT');
        },
      }),
    /CRC32/
  );
  assert.deepEqual(integrityCalls, ['unzip']);
});

test('staged Git update prefetches blob:none partial-clone blobs in one batch before checkout-index and handles >150 OIDs via stdin/chunks', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-partial-clone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const originDir = join(root, 'origin');
  const seedDir = join(root, 'seed');
  const cloneDir = join(root, 'clone');
  const runGit = (args, cwd = root) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  runGit(['init', '--bare', originDir]);
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], originDir);
  runGit(['config', 'uploadpack.allowFilter', 'true'], originDir);
  runGit(['config', 'uploadpack.allowAnySHA1InWant', 'true'], originDir);

  runGit(['clone', originDir, seedDir]);
  runGit(['checkout', '-b', 'main'], seedDir);
  mkdirSync(join(seedDir, 'sidecars', 'panel', 'docs'), { recursive: true });
  writeFileSync(join(seedDir, 'plugin.json'), JSON.stringify({ name: 'usage-monitor', version: '1.6.4' }));
  writeFileSync(join(seedDir, 'sidecars', 'panel', 'main.mjs'), '// v1.6.4 main\n');
  writeFileSync(join(seedDir, 'sidecars', 'panel', 'app.js'), '// v1.6.4 app\n');
  writeFileSync(join(seedDir, 'sidecars', 'panel', 'styles.css'), '/* v1.6.4 */\n');
  writeFileSync(join(seedDir, 'sidecars', 'panel', 'index.html'), '<html>v1.6.4</html>\n');
  runGit(['add', '.'], seedDir);
  runGit(['commit', '-m', 'v1.6.4'], seedDir);
  runGit(['push', '-u', 'origin', 'main'], seedDir);

  runGit(['clone', '--filter=blob:none', '--no-local', originDir, cloneDir]);
  const oldHeadSha = runGit(['rev-parse', 'HEAD'], cloneDir);

  // Push remote commit adding 5 distinct files so blob:none clone lacks those blobs locally
  writeFileSync(join(seedDir, 'plugin.json'), JSON.stringify({ name: 'usage-monitor', version: '1.6.5' }));
  for (let i = 0; i < 5; i += 1) {
    writeFileSync(join(seedDir, 'sidecars', 'panel', 'docs', `note-${i}.txt`), `remote payload chunk ${i} ${'x'.repeat(32)}\n`);
  }
  runGit(['add', '.'], seedDir);
  runGit(['commit', '-m', 'v1.6.5'], seedDir);
  runGit(['push', 'origin', 'main'], seedDir);

  runGit(['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], cloneDir);
  const targetSha = runGit(['rev-parse', 'origin/main^{commit}'], cloneDir);
  const missingBefore = runGit(
    ['rev-list', '-n', '1', '--objects', '--missing=print', targetSha],
    cloneDir
  )
    .split(/\r?\n/)
    .filter((l) => l.startsWith('?'));
  assert.ok(missingBefore.length >= 5, `expected >=5 missing blobs before prefetch, got ${missingBefore.length}`);

  const gitDir = runGit(['rev-parse', '--absolute-git-dir'], cloneDir);
  const res = await applyStagedGitFastForwardUpdate({
    pluginRoot: cloneDir,
    targetBranch: 'main',
    oldHeadSha,
    targetSha,
    gitDir,
    previousVersion: '1.6.4',
  });
  assert.equal(res.targetSha, targetSha);
  assert.ok(res.changedFiles >= 6);
  assert.equal(JSON.parse(readFileSync(join(cloneDir, 'plugin.json'), 'utf8')).version, '1.6.5');
  assert.match(readFileSync(join(cloneDir, 'sidecars', 'panel', 'docs', 'note-4.txt'), 'utf8'), /remote payload chunk 4/);

  // Mocked >150 missing OIDs path: batches missing OIDs in chunks of 150 (no locale-fragile --stdin fallback)
  const fakeOids = Array.from({ length: 165 }, (_, i) => `?${String(i).padStart(40, 'a')}`).join('\n');
  const fetchChunkCounts = [];
  const showSawProxyEnv = [];
  const pluginRoot = '/Users/test/.gemini/config/plugins/usage-monitor';
  const vfs = new Map([
    [`${pluginRoot}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.6.4' })],
    [`${pluginRoot}/sidecars/panel/main.mjs`, '// v1.6.4'],
    [`${pluginRoot}/sidecars/panel/app.js`, '// v1.6.4'],
    [`${pluginRoot}/sidecars/panel/styles.css`, '/* v1.6.4 */'],
    [`${pluginRoot}/sidecars/panel/index.html`, '<html>v1.6.4</html>'],
  ]);
  const hPartial = backendHarness({
    hasGitDir: true,
    pluginRootPath: pluginRoot,
    pluginManifest: { name: 'usage-monitor', version: '1.6.4' },
    virtualFiles: vfs,
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      const callOpts = typeof opts === 'function' ? {} : (opts || {});
      if (args.includes('rev-parse') && args.includes('--abbrev-ref')) return fn(null, 'main\n', '');
      if (args.includes('rev-parse') && args.includes('--absolute-git-dir')) {
        return fn(null, `${pluginRoot}/.git\n${args.includes('HEAD') ? `${'1'.repeat(40)}\n` : ''}`, '');
      }
      if (args.includes('symbolic-ref')) return fn(null, 'refs/heads/main\n', '');
      if (args.includes('rev-parse') && args.includes('HEAD')) return fn(null, '1'.repeat(40) + '\n', '');
      if (args.includes('rev-parse') && args.some((a) => String(a).includes('^{commit}'))) return fn(null, '2'.repeat(40) + '\n', '');
      if (args.includes('show')) {
        showSawProxyEnv.push(Boolean(callOpts));
        return fn(null, JSON.stringify({ name: 'usage-monitor', version: '1.6.5' }), '');
      }
      if (args.includes('rev-list')) return fn(null, fakeOids, '');
      if (args.includes('fetch') && args.includes('--no-write-fetch-head')) {
        const oidArgs = args.filter((a) => /^[a-f0-9]{40}$/i.test(String(a)));
        fetchChunkCounts.push(oidArgs.length);
        return fn(null, '', '');
      }
      if (args.includes('diff-tree')) return fn(null, 'M\0plugin.json\0', '');
      if (args.includes('checkout-index')) {
        assert.equal(callOpts.env?.GIT_NO_LAZY_FETCH, '1', 'checkout-index must set GIT_NO_LAZY_FETCH=1');
        const wtDir = String(args[args.indexOf('--work-tree') + 1]).replace(/\\/g, '/').replace(/\/+$/, '');
        vfs.set(`${wtDir}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.6.5' }));
        vfs.set(`${wtDir}/sidecars/panel/main.mjs`, '// v1.6.4');
        vfs.set(`${wtDir}/sidecars/panel/app.js`, '// v1.6.4');
        vfs.set(`${wtDir}/sidecars/panel/styles.css`, '/* v1.6.4 */');
        vfs.set(`${wtDir}/sidecars/panel/index.html`, '<html>v1.6.4</html>');
      }
      fn(null, '', '');
    },
  });
  const hRes = await hPartial.performPluginUpdate({ isAuto: false });
  assert.equal(hRes.ok, true);
  assert.deepEqual(fetchChunkCounts, [150, 15]);
  assert.equal(showSawProxyEnv.length, 1);
});

test('runUpdaterExecFile kills the full child process tree when a subprocess exceeds timeoutMs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-tree-kill-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const pidFile = join(root, 'grandchild.pid');
  const script = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setTimeout(() => {}, 30000);
  `;
  let caught = null;
  try {
    await runUpdaterExecFile(process.execPath, ['-e', script], { timeout: 250 });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected timeout rejection');
  assert.match(String(caught.message || ''), /命令执行超时|timed out|ETIMEDOUT/i);

  const deadline = Date.now() + 2000;
  let grandchildAlive = true;
  const grandchildPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : 0;
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  while (Date.now() < deadline) {
    try {
      process.kill(grandchildPid, 0);
      await new Promise((r) => setTimeout(r, 40));
    } catch (err) {
      if (err?.code === 'ESRCH') {
        grandchildAlive = false;
        break;
      }
    }
  }
  if (grandchildAlive) {
    try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
  }
  assert.equal(grandchildAlive, false, 'grandchild subprocess must not remain orphaned after timeout');
});

test('JSON update claims enforce 45s heartbeat staleness, same-PID dead worker eviction, cross-process busy visibility, and recovery yield', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-claim-meta-'));
  t.after(() => {
    setActiveSamePidWorkerThreads([]);
    rmSync(root, { recursive: true, force: true });
  });

  const gitDir = join(root, '.git');
  mkdirSync(gitDir, { recursive: true });
  const nowMs = Date.now();

  // 1. Stale heartbeat (>45s even when PID is alive and <10m ceiling) is evicted immediately
  const staleHeartbeatClaim = join(gitDir, `usage-monitor-update-claim-${process.pid}-77-stale`);
  writeFileSync(
    staleHeartbeatClaim,
    JSON.stringify({
      pid: process.pid,
      threadId: 77,
      startedAtMs: nowMs - 60_000,
      heartbeatMs: nowMs - 50_000,
    })
  );
  setActiveSamePidWorkerThreads([77]);
  const staleInspected = inspectGitUpdateClaims(gitDir, { nowMs, removeStale: true });
  assert.equal(staleInspected.activeClaims.length, 0);
  assert.deepEqual(staleInspected.staleRemoved, [basename(staleHeartbeatClaim)]);
  assert.equal(existsSync(staleHeartbeatClaim), false);

  // 2. Same-PID dead worker threadId claim with fresh heartbeat is still evicted as soon as worker exits
  const deadWorkerClaim = join(gitDir, `usage-monitor-update-claim-${process.pid}-88-deadworker`);
  writeFileSync(
    deadWorkerClaim,
    JSON.stringify({
      pid: process.pid,
      threadId: 88,
      startedAtMs: nowMs - 3000,
      heartbeatMs: nowMs - 500,
    })
  );
  setActiveSamePidWorkerThreads([88]);
  assert.equal(isGitUpdateClaimActiveOnDisk(root, { nowMs }), true);
  assert.equal(isPluginUpdateBusy(root), true);

  // Cross-process / co-resident recovery must yield while another worker holds a live claim
  const yielded = await recoverStagedGitFastForwardUpdate({ pluginRoot: root });
  assert.equal(yielded, false);

  // Once worker thread 88 exits from main.mjs active registry, claim is evicted cleanly
  setActiveSamePidWorkerThreads([]);
  const afterExit = inspectGitUpdateClaims(gitDir, { nowMs, removeStale: true });
  assert.equal(afterExit.activeClaims.length, 0);
  assert.deepEqual(afterExit.staleRemoved, [basename(deadWorkerClaim)]);
  assert.equal(isPluginUpdateBusy(root), false);

  // Freshly created claim from an unseen same-PID worker within startup grace must NOT be evicted (TOCTOU guard)
  const freshUnseenClaim = join(gitDir, `usage-monitor-update-claim-${process.pid}-99-fresh`);
  writeFileSync(
    freshUnseenClaim,
    JSON.stringify({
      pid: process.pid,
      threadId: 99,
      startedAtMs: nowMs - 200,
      heartbeatMs: nowMs - 100,
    })
  );
  const freshInspected = inspectGitUpdateClaims(gitDir, { nowMs, removeStale: true });
  assert.equal(freshInspected.activeClaims.length, 1, 'fresh claim from newly spawned worker must survive async broadcast lag');
  assert.equal(existsSync(freshUnseenClaim), true);
  rmSync(freshUnseenClaim, { force: true });
});

test('auto-update clears lastAutoAttemptVersion on transient failure and fetch uses explicit main/release refspecs', async () => {
  const pluginRoot = '/Users/test/.gemini/config/plugins/usage-monitor';
  const vfs = new Map([
    [`${pluginRoot}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.6.4' })],
    [`${pluginRoot}/sidecars/panel/main.mjs`, '// v1.6.4'],
    [`${pluginRoot}/sidecars/panel/app.js`, '// v1.6.4'],
    [`${pluginRoot}/sidecars/panel/styles.css`, '/* v1.6.4 */'],
    [`${pluginRoot}/sidecars/panel/index.html`, '<html>v1.6.4</html>'],
  ]);
  const fetchCommands = [];
  let branchMode = 'release/1.6';
  let transientNetworkFail = true;
  let divergedCheck = false;

  const h = backendHarness({
    hasGitDir: true,
    pluginRootPath: pluginRoot,
    pluginManifest: { name: 'usage-monitor', version: '1.6.4' },
    settings: { pluginUpdateMode: 'auto' },
    virtualFiles: vfs,
    remoteFetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        version: '2026.12.14.1',
        latestPluginVersion: '1.6.5',
        pricing: {
          'gemini-5-nova': { input: 4.0, cache: 0.4, output: 20.0, short: 'nova-5', family: 'Gemini' },
        },
      }),
    }),
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      if (args.includes('fetch')) {
        fetchCommands.push([...args]);
        if (transientNetworkFail) {
          return fn(new Error('fatal: unable to access remote: Connection timed out'), '', '');
        }
      }
      if (args.includes('merge-base') && divergedCheck) {
        return fn(new Error('not ancestor'), '', '');
      }
      if (args.includes('rev-parse') && args.includes('--abbrev-ref')) return fn(null, `${branchMode}\n`, '');
      if (args.includes('rev-parse') && args.includes('--absolute-git-dir')) {
        return fn(null, `${pluginRoot}/.git\n${args.includes('HEAD') ? `${'1'.repeat(40)}\n` : ''}`, '');
      }
      if (args.includes('symbolic-ref')) return fn(null, `refs/heads/${branchMode}\n`, '');
      if (args.includes('rev-parse') && args.includes('HEAD')) return fn(null, '1'.repeat(40) + '\n', '');
      if (args.includes('rev-parse') && args.some((a) => String(a).includes('^{commit}'))) return fn(null, '2'.repeat(40) + '\n', '');
      if (args.includes('show')) return fn(null, JSON.stringify({ name: 'usage-monitor', version: '1.6.5' }), '');
      if (args.includes('diff-tree')) return fn(null, 'M\0plugin.json\0', '');
      if (args.includes('checkout-index')) {
        const wtDir = String(args[args.indexOf('--work-tree') + 1]).replace(/\\/g, '/').replace(/\/+$/, '');
        vfs.set(`${wtDir}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.6.5' }));
        vfs.set(`${wtDir}/sidecars/panel/main.mjs`, '// v1.6.4');
        vfs.set(`${wtDir}/sidecars/panel/app.js`, '// v1.6.4');
        vfs.set(`${wtDir}/sidecars/panel/styles.css`, '/* v1.6.4 */');
        vfs.set(`${wtDir}/sidecars/panel/index.html`, '<html>v1.6.4</html>');
      }
      fn(null, '', '');
    },
  });

  // 1. Transient fetch failure must NOT permanently latch lastAutoAttemptVersion
  await h.syncCloudCatalog({ force: true, urls: ['https://catalog.invalid/pricing.json'] });
  await new Promise((r) => setTimeout(r, 30));
  const firstAttemptFetches = fetchCommands.length;
  assert.ok(firstAttemptFetches >= 1);
  assert.equal(h.getCloudStatus().currentPluginVersion, '1.6.4');

  // 2. Next sync automatically retries because lastAutoAttemptVersion was cleared; succeeds on release/1.6 with explicit refspecs
  transientNetworkFail = false;
  await h.syncCloudCatalog({ force: true, urls: ['https://catalog.invalid/pricing.json'] });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.getCloudStatus().currentPluginVersion, '1.6.5');
  assert.ok(fetchCommands.length > firstAttemptFetches, 'must retry auto-update after transient failure clears latch');
  assert.ok(
    fetchCommands.some((args) => args.includes('+refs/heads/release/1.6:refs/remotes/origin/release/1.6')),
    'must fetch explicit active release/* refspec for --single-branch upgrades without cross-branch fast-forward to main'
  );
  assert.equal(
    fetchCommands.some((args) => args.includes('+refs/heads/main:refs/remotes/origin/main')),
    false,
    'release/* branch must not silently fetch or fast-forward onto origin/main'
  );
  branchMode = 'main';
  void divergedCheck;
});

test('explicit lock/conflict detection, core.autocrlf CRLF-only tolerance, real edit rejection with dirty paths, and stale .tmp sweep', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'um-git-dirty-diag-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const originDir = join(root, 'origin');
  const seedDir = join(root, 'seed');
  const repoDir = join(root, 'repo');
  const runGit = (args, cwd = root) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });

  runGit(['init', '--bare', originDir]);
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], originDir);
  runGit(['clone', originDir, seedDir]);
  runGit(['checkout', '-b', 'main'], seedDir);
  writeFileSync(join(seedDir, '.gitattributes'), '* text=auto eol=lf\n');
  mkdirSync(join(seedDir, 'sidecars', 'panel'), { recursive: true });
  writeFileSync(join(seedDir, 'plugin.json'), '{"name":"usage-monitor","version":"1.6.4"}\n');
  writeFileSync(join(seedDir, 'sidecars', 'panel', 'note.txt'), 'line1\nline2\n');
  runGit(['add', '.'], seedDir);
  runGit(['commit', '-m', 'init'], seedDir);
  runGit(['push', '-u', 'origin', 'main'], seedDir);

  runGit(['-c', 'core.autocrlf=false', 'clone', originDir, repoDir]);
  runGit(['config', 'core.autocrlf', 'true'], repoDir);
  const gitRunner = (...args) => runUpdaterExecFile('git', ['-C', repoDir, ...args]);

  // 1. Simulate Windows CRLF-only checkout drift without actual content changes: git diff --quiet stays clean!
  writeFileSync(join(repoDir, 'sidecars', 'panel', 'note.txt'), 'line1\r\nline2\r\n');
  const crlfRes = await inspectGitPorcelainWorktree(gitRunner);
  assert.equal(crlfRes.dirty, false, 'CRLF-only core.autocrlf stat noise must not trigger dirty_worktree');

  // 2. Real content change still triggers dirty_worktree with trimmed dirtyPaths
  writeFileSync(join(repoDir, 'sidecars', 'panel', 'note.txt'), 'line1\nmodified\n');
  const editedRes = await inspectGitPorcelainWorktree(gitRunner);
  assert.equal(editedRes.dirty, true);
  assert.equal(editedRes.conflicted, false);
  assert.deepEqual(editedRes.dirtyPaths, ['sidecars/panel/note.txt']);

  // 3. Unmerged UU porcelain entry reports conflicted paths explicitly
  const conflictRes = await inspectGitPorcelainWorktree(async (...args) => {
    if (args[0] === 'status') return { stdout: 'UU sidecars/panel/app.js\n M plugin.json\n', stderr: '' };
    return { stdout: '', stderr: '' };
  });
  assert.equal(conflictRes.dirty, true);
  assert.equal(conflictRes.conflicted, true);
  assert.deepEqual(conflictRes.conflictPaths, ['sidecars/panel/app.js']);

  // Restore clean file, verify .usage-monitor-<uuid>-<file>.tmp is swept cleanly
  writeFileSync(join(repoDir, 'sidecars', 'panel', 'note.txt'), 'line1\nline2\n');
  const staleTmpRoot = join(repoDir, '.usage-monitor-1234abcd-plugin.json.tmp');
  const staleTmpPanel = join(repoDir, 'sidecars', 'panel', '.usage-monitor-deadbeef-main.mjs.tmp');
  writeFileSync(staleTmpRoot, 'stale');
  writeFileSync(staleTmpPanel, 'stale');
  const swept = sweepStaleUpdateTempFiles(repoDir);
  assert.deepEqual(swept.sort(), [
    '.usage-monitor-1234abcd-plugin.json.tmp',
    '.usage-monitor-deadbeef-main.mjs.tmp',
  ]);
  assert.equal(existsSync(staleTmpRoot), false);
  assert.equal(existsSync(staleTmpPanel), false);

  // 4. Pre-status MERGE_HEAD and index.lock detection in performPluginUpdate via backendHarness
  const vfsRoot = '/Users/test/.gemini/config/plugins/usage-monitor';
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
    const vfs = new Map([
      [`${vfsRoot}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.6.4' })],
      [`${vfsRoot}/.git/${marker}`, '1'.repeat(40)],
    ]);
    const hMarker = backendHarness({
      hasGitDir: true,
      pluginRootPath: vfsRoot,
      pluginManifest: { name: 'usage-monitor', version: '1.6.4' },
      virtualFiles: vfs,
      execFileImpl: (_c, args, o, cb) => {
        const fn = typeof o === 'function' ? o : cb;
        if (args.includes('rev-parse') && args.includes('--absolute-git-dir')) return fn(null, `${vfsRoot}/.git\n`, '');
        return fn(null, '', '');
      },
    });
    const mRes = await hMarker.performPluginUpdate({ isAuto: false });
    assert.equal(mRes.ok, false);
    assert.equal(mRes.reason, 'merge_or_rebase_in_progress');
    assert.match(mRes.message, new RegExp(marker));
  }

  const lockVfs = new Map([
    [`${vfsRoot}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.6.4' })],
    [`${vfsRoot}/.git/index.lock`, 'locked'],
  ]);
  const hLock = backendHarness({
    hasGitDir: true,
    pluginRootPath: vfsRoot,
    pluginManifest: { name: 'usage-monitor', version: '1.6.4' },
    virtualFiles: lockVfs,
    execFileImpl: (_c, args, o, cb) => {
      const fn = typeof o === 'function' ? o : cb;
      if (args.includes('rev-parse') && args.includes('--absolute-git-dir')) return fn(null, `${vfsRoot}/.git\n`, '');
      return fn(null, '', '');
    },
  });
  const lockRes = await hLock.performPluginUpdate({ isAuto: false });
  assert.equal(lockRes.ok, false);
  assert.match(lockRes.message, /index\.lock/);
});

test('POST /api/plugin-update accepts slow updates asynchronously (HTTP 202) and rejects concurrent second click with alreadyUpdating', async () => {
  let releaseGitShow = null;
  const pluginRoot = '/Users/test/.gemini/config/plugins/usage-monitor';
  const vfs = new Map([
    [`${pluginRoot}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.6.4' })],
    [`${pluginRoot}/sidecars/panel/main.mjs`, '// v1.6.4'],
    [`${pluginRoot}/sidecars/panel/app.js`, '// v1.6.4'],
    [`${pluginRoot}/sidecars/panel/styles.css`, '/* v1.6.4 */'],
    [`${pluginRoot}/sidecars/panel/index.html`, '<html>v1.6.4</html>'],
  ]);
  const h = backendHarness({
    hasGitDir: true,
    pluginRootPath: pluginRoot,
    pluginManifest: { name: 'usage-monitor', version: '1.6.4' },
    virtualFiles: vfs,
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      if (args.includes('rev-parse') && args.includes('--abbrev-ref')) return fn(null, 'main\n', '');
      if (args.includes('rev-parse') && args.includes('--absolute-git-dir')) {
        return fn(null, `${pluginRoot}/.git\n${args.includes('HEAD') ? `${'1'.repeat(40)}\n` : ''}`, '');
      }
      if (args.includes('symbolic-ref')) return fn(null, 'refs/heads/main\n', '');
      if (args.includes('rev-parse') && args.includes('HEAD')) return fn(null, '1'.repeat(40) + '\n', '');
      if (args.includes('rev-parse') && args.some((a) => String(a).includes('^{commit}'))) return fn(null, '2'.repeat(40) + '\n', '');
      if (args.includes('show')) {
        if (!releaseGitShow) {
          releaseGitShow = () => fn(null, JSON.stringify({ name: 'usage-monitor', version: '1.6.5' }), '');
          return;
        }
        return fn(null, JSON.stringify({ name: 'usage-monitor', version: '1.6.5' }), '');
      }
      if (args.includes('diff-tree')) return fn(null, 'M\0plugin.json\0', '');
      if (args.includes('checkout-index')) {
        const wtDir = String(args[args.indexOf('--work-tree') + 1]).replace(/\\/g, '/').replace(/\/+$/, '');
        vfs.set(`${wtDir}/plugin.json`, JSON.stringify({ name: 'usage-monitor', version: '1.6.5' }));
        vfs.set(`${wtDir}/sidecars/panel/main.mjs`, '// v1.6.4');
        vfs.set(`${wtDir}/sidecars/panel/app.js`, '// v1.6.4');
        vfs.set(`${wtDir}/sidecars/panel/styles.css`, '/* v1.6.4 */');
        vfs.set(`${wtDir}/sidecars/panel/index.html`, '<html>v1.6.4</html>');
      }
      fn(null, '', '');
    },
  });

  const firstRes = await h.dispatchBridgeApiRequest('/api/plugin-update', 'POST', {});
  assert.equal(firstRes.status, 202);
  const firstBody = JSON.parse(firstRes.body);
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.accepted, true);
  assert.equal(firstBody.inProgress, true);
  assert.equal(firstBody.cloudStatus.isUpdating, true);

  const secondRes = await h.dispatchBridgeApiRequest('/api/plugin-update', 'POST', {});
  assert.equal(secondRes.status, 202);
  const secondBody = JSON.parse(secondRes.body);
  assert.equal(secondBody.accepted, true);
  assert.equal(secondBody.inProgress, true);
  assert.equal(secondBody.alreadyUpdating, true);

  releaseGitShow();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.getCloudStatus().currentPluginVersion, '1.6.5');
  assert.equal(h.getCloudStatus().isUpdating, false);
});
