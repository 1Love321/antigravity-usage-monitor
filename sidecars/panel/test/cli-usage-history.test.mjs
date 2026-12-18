import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  isCliHookPayload,
  mayBeCliUsageTrigger,
  parseCliUsageHookTrigger,
} from '../shared/cli-usage-triggers.mjs';
import {
  CLI_USAGE_HOOK_NAME,
  applyCliUsageHookToHooksObject,
  buildCliUsageHookCommand,
  ensureCliUsageHookConfigured,
  getCliUsageHookRuntimeStatus,
} from '../backend/cli/usage-hook-config.mjs';
import { cliDisplayWidth } from '../backend/cli/terminal.mjs';
import { buildMergedCliCapsuleContext } from '../backend/cli/statusline.mjs';
import { normalizeCliUsageAppSourceKey } from '../backend/cli/usage-dataset.mjs';
import {
  buildCliUsageReport,
  generateCliUsageReport,
  toLocalDayKey,
} from '../backend/cli/usage-report.mjs';
import { renderCliUsageReport } from '../backend/cli/usage-render.mjs';
import { createTrajectorySqliteLedger } from '../backend/storage/ledger/store.mjs';
import {
  getNodeSqliteDatabaseSync,
  hasBuiltinNodeSqlite,
} from '../backend/storage/sqlite/client.mjs';
import { MEASUREMENT_VERSION } from '../backend/metrics/measurement.mjs';
import { extractModelSteps } from '../backend/metrics/model-steps.mjs';
import { parseCliUsageArgs } from '../cli-usage.mjs';
import { normalizeFullSettings } from '../backend/settings/schema.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { createMockDom } from './mock-dom.mjs';

const CLI_USAGE_SCRIPT = fileURLToPath(new URL('../cli-usage.mjs', import.meta.url));
const CLI_HOOK_SCRIPT = fileURLToPath(new URL('../cli-usage-hook.mjs', import.meta.url));

function makeStep(overrides = {}) {
  return {
    stepIndex: 1,
    createdAtMs: Date.now(),
    isCompactionStep: false,
    isImageGenStep: false,
    isComplete: true,
    speedSampleEligible: true,
    hasVisibleText: true,
    hasToolCalls: false,
    modelKey: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
    responseModel: 'gemini-2.5-pro',
    modelDisplayName: 'Gemini 2.5 Pro',
    inputTokens: 1000,
    cacheReadTokens: 4000,
    outputTokens: 500,
    thinkingTokens: 100,
    responseTokens: 400,
    totalDurationSec: 5,
    totalTokPerSec: 100,
    nativeTtftSec: 1.2,
    ttftSec: 1.2,
    measurementVersion: MEASUREMENT_VERSION,
    reportedContextLimitTokens: 200_000,
    ...overrides,
  };
}

test('cli-usage-triggers: strict command grammar (9 locales) and strict CLI origin isolation', () => {
  // Exact triggers & full-width NFKC folding
  assert.deepEqual(parseCliUsageHookTrigger('#usage'), {
    view: 'overview',
    range: '7d',
    rangeExplicit: false,
    source: 'all',
    limit: null,
    language: '',
  });
  assert.equal(parseCliUsageHookTrigger('＃用量')?.view, 'overview');
  assert.equal(parseCliUsageHookTrigger(' #U 30d ')?.range, '30d');
  assert.equal(parseCliUsageHookTrigger('#history')?.view, 'history');
  assert.equal(parseCliUsageHookTrigger('#history')?.range, 'all');
  assert.deepEqual(parseCliUsageHookTrigger('#usage history 15'), {
    view: 'history',
    range: 'all',
    rangeExplicit: false,
    source: 'all',
    limit: 15,
    language: '',
  });
  assert.deepEqual(parseCliUsageHookTrigger('＃历史 cli 8'), {
    view: 'history',
    range: 'all',
    rangeExplicit: false,
    source: 'cli',
    limit: 8,
    language: '',
  });
  assert.deepEqual(parseCliUsageHookTrigger('#models 30d en'), {
    view: 'models',
    range: '30d',
    rangeExplicit: true,
    source: 'all',
    limit: null,
    language: 'en-US',
  });
  assert.equal(parseCliUsageHookTrigger('#models ru')?.language, 'ru-RU');
  assert.equal(parseCliUsageHookTrigger('#models vi')?.language, 'vi-VN');
  assert.equal(parseCliUsageHookTrigger('#models it')?.language, 'it-IT');
  assert.equal(parseCliUsageHookTrigger('#steps')?.view, 'steps');
  assert.equal(parseCliUsageHookTrigger('#明细 20')?.limit, 20);
  assert.equal(parseCliUsageHookTrigger('#额度')?.view, 'quota');

  // Normal prompts and invalid arguments MUST pass through untouched
  for (const rejected of [
    '',
    null,
    'usage',
    '/usage',
    '@usage',
    '#',
    '#usage of fetch()',
    '#history command in bash',
    '#usage please explain',
    '#usage 7d 30d',
    '#history 0',
    '#history 99',
    '#usage ' + 'a'.repeat(80),
  ]) {
    assert.equal(parseCliUsageHookTrigger(rejected), null, `Should not match: ${String(rejected)}`);
  }
  assert.equal(mayBeCliUsageTrigger('fix the failing test'), false);

  // Strict CLI origin check: never triggers on Desktop, IDE, workspace folder named antigravity-cli, or missing paths
  assert.equal(
    isCliHookPayload({
      transcriptPath: 'C:\\Users\\dev\\.gemini\\antigravity-cli\\brain\\abc\\transcript.jsonl',
    }),
    true
  );
  assert.equal(
    isCliHookPayload({
      artifactDirectoryPath: '/tmp/test-root/antigravity-cli/brain/abc',
    }),
    true
  );
  assert.equal(
    isCliHookPayload({
      transcriptPath: '/home/dev/.gemini/antigravity/brain/abc/transcript.jsonl',
    }),
    false
  );
  assert.equal(
    isCliHookPayload({
      transcriptPath: '/home/dev/.gemini/antigravity-ide/brain/abc/transcript.jsonl',
    }),
    false
  );
  assert.equal(
    isCliHookPayload({
      transcriptPath: '/home/dev/repos/antigravity-cli/README.md',
    }),
    false
  );
  assert.equal(isCliHookPayload({}), false);
  assert.equal(isCliHookPayload({ conversationId: 'abc' }), false);
});

test('cli-usage-hook-config: safe relative command, Windows quote-free fallback, and foreign hook protection', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-um-hook-cfg-'));
  try {
    const geminiBase = join(root, '.gemini');
    const cliDir = join(geminiBase, 'antigravity-cli');
    const pluginScript = join(
      geminiBase,
      'config',
      'plugins',
      'usage-monitor',
      'sidecars',
      'panel',
      'cli-usage-hook.mjs'
    );
    mkdirSync(join(geminiBase, 'config', 'plugins', 'usage-monitor', 'sidecars', 'panel'), {
      recursive: true,
    });
    writeFileSync(pluginScript, '// stub\n', 'utf8');

    const hooksPath = join(geminiBase, 'config', 'hooks.json');
    const relCmd = buildCliUsageHookCommand(pluginScript, {
      hooksPath,
      platform: 'win32',
      nodeOnPath: true,
    });
    assert.equal(relCmd, 'node plugins/usage-monitor/sidecars/panel/cli-usage-hook.mjs');

    // Path with spaces & ampersand on Windows produces quote-free import('file:///...#autorun')
    const spaceCmd = buildCliUsageHookCommand('C:\\Users\\A & B\\cli-usage-hook.mjs', {
      hooksPath: 'D:\\other\\hooks.json',
      platform: 'win32',
      nodeOnPath: true,
    });
    assert.equal(spaceCmd.includes('"'), false);
    assert.match(spaceCmd, /--input-type=module -e import\('file:\/\/\/.*#autorun'\)/);

    const env = {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiBase,
      USAGE_MONITOR_ALLOW_TEST_CLI_SETTINGS: '1',
    };

    // Skips enabling when antigravity-cli directory is absent
    const skipped = ensureCliUsageHookConfigured({ enabled: true, env });
    assert.equal(skipped.updated, false);
    assert.equal(skipped.reason, 'cli_dir_missing');
    assert.equal(existsSync(hooksPath), false);

    // Once CLI dir exists, preserves sibling user hooks on install and uninstall
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(
      hooksPath,
      JSON.stringify({
        'user-linter': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: 'lint' }] }] },
      }),
      'utf8'
    );

    const installed = ensureCliUsageHookConfigured({ enabled: true, env });
    assert.equal(installed.updated, true);
    assert.equal(installed.configured, true);
    assert.deepEqual(getCliUsageHookRuntimeStatus({ env }), {
      cliInstalled: true,
      configured: true,
      preservedCustom: false,
    });

    // Idempotent second call
    const second = ensureCliUsageHookConfigured({ enabled: true, env });
    assert.equal(second.updated, false);
    assert.equal(second.alreadyConfigured, true);

    const savedHooks = JSON.parse(readFileSync(hooksPath, 'utf8'));
    assert.ok(savedHooks['user-linter'], 'Unrelated user hooks remain intact');
    assert.equal(savedHooks[CLI_USAGE_HOOK_NAME].PreInvocation[0].command, relCmd);

    // Disabling removes only our entry and keeps sibling hooks
    const removed = ensureCliUsageHookConfigured({ enabled: false, env });
    assert.equal(removed.updated, true);
    assert.equal(removed.removed, true);
    const afterRemove = JSON.parse(readFileSync(hooksPath, 'utf8'));
    assert.deepEqual(Object.keys(afterRemove), ['user-linter']);

    // Foreign hook under the same key is never overwritten or removed
    const foreign = {
      [CLI_USAGE_HOOK_NAME]: { PreInvocation: [{ command: 'custom-user-script' }] },
    };
    const preserveInstall = applyCliUsageHookToHooksObject(foreign, {
      enabled: true,
      command: relCmd,
    });
    assert.equal(preserveInstall.changed, false);
    assert.equal(preserveInstall.preservedCustom, true);

    const preserveRemove = applyCliUsageHookToHooksObject(foreign, { enabled: false });
    assert.equal(preserveRemove.changed, false);
    assert.equal(preserveRemove.preservedCustom, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI quota freshness follows the quota fetch, including stale data in a new snapshot', () => {
  const nowMs = Date.UTC(2026, 11, 7, 12);
  const hourMs = 3_600_000;
  const report = (meta, updatedAtMs = nowMs) =>
    buildCliUsageReport({
      nowMs,
      view: 'quota',
      snapshot: { updatedAtMs, quotas: { meta, pools: [{ poolKey: 'Gemini', remainingPct: 65 }] } },
    });

  const old = report({ fetchedAtMs: nowMs - 9 * hourMs });
  assert.equal(old.quotas.updatedAtMs, nowMs - 9 * hourMs);
  assert.equal(old.quotas.ageMs, 9 * hourMs);
  assert.equal(old.quotas.isStale, true);

  assert.equal(report({ fetchedAtMs: nowMs, isStale: true }).quotas.isStale, true);
  assert.equal(report({ fetchedAtMs: nowMs, refreshFailed: true }).quotas.isStale, true);
  assert.equal(report({ fetchedAtMs: nowMs }).quotas.isStale, false);

  const numericStr = report({ fetchedAtMs: String(nowMs - 2 * hourMs) });
  assert.equal(numericStr.quotas.updatedAtMs, nowMs - 2 * hourMs);
  assert.equal(numericStr.quotas.ageMs, 2 * hourMs);
  assert.equal(numericStr.quotas.isStale, false);

  for (const meta of [
    undefined,
    { fetchedAtMs: 0 },
    { fetchedAtMs: -1000 },
    { fetchedAtMs: '' },
    { fetchedAtMs: '   ' },
    { fetchedAtMs: 'invalid' },
    { fetchedAtMs: null },
    { fetchedAtMs: true },
    { fetchedAtMs: false },
  ]) {
    const legacy = report(meta, nowMs - hourMs);
    assert.equal(legacy.quotas.updatedAtMs, nowMs - hourMs);
    assert.equal(legacy.quotas.ageMs, hourMs);
    assert.equal(legacy.quotas.isStale, false);
  }

  // Bogus boolean `true` must never coerce to timestamp 1ms
  const boolOnly = report({ fetchedAtMs: true }, true);
  assert.equal(boolOnly.quotas.updatedAtMs, null);
  assert.equal(boolOnly.quotas.ageMs, null);
  assert.equal(boolOnly.quotas.isStale, false);

  const undated = report({ isStale: true }, null);
  assert.equal(undated.quotas.updatedAtMs, null);
  assert.equal(undated.quotas.ageMs, null);
  assert.equal(undated.quotas.isStale, true);
  assert.match(renderCliUsageReport(undated, { language: 'en-US', color: false }), /Quota Pools · stale/);
});

test('CLI snapshotOnly quota report projects only the 5 public settings keys matching buildCliUsageReport', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-um-snap-settings-'));
  try {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const nowMs = Date.UTC(2026, 11, 7, 12);
    writeFileSync(
      join(dataDir, 'settings.json'),
      JSON.stringify({
        language: 'en-US',
        displayCurrency: 'JPY',
        quotaDisplayMode: 'used',
        enableCliUsageHook: true,
        networkProxyUrl: 'http://secret:token@127.0.0.1:7890',
        enableNetworkProxy: true,
      }),
      'utf8'
    );
    writeFileSync(
      join(dataDir, 'cli-status-snapshot.json'),
      JSON.stringify({
        updatedAtMs: nowMs,
        quotas: {
          meta: { fetchedAtMs: nowMs - 60_000 },
          pools: [{ poolKey: 'Gemini', remainingPct: 75 }],
        },
      }),
      'utf8'
    );

    const env = { ...process.env, USAGE_MONITOR_DATA_DIR: dataDir };
    const snapOnlyReport = generateCliUsageReport({
      env,
      dataDir,
      view: 'quota',
      snapshotOnly: true,
      nowMs,
    });
    const fullReport = generateCliUsageReport({
      env,
      dataDir,
      geminiBase: join(root, '.gemini'),
      view: 'quota',
      snapshotOnly: false,
      nowMs,
    });

    assert.deepEqual(Object.keys(snapOnlyReport.settings).sort(), [
      'displayCurrency',
      'enableCliUsageHook',
      'language',
      'quotaDisplayMode',
      'tokenUnitMode',
    ]);
    assert.deepEqual(snapOnlyReport.settings, fullReport.settings);
    assert.equal(Object.hasOwn(snapOnlyReport.settings, 'networkProxyUrl'), false);
    assert.equal(Object.hasOwn(snapOnlyReport.settings, 'enableNetworkProxy'), false);
    assert.deepEqual(snapOnlyReport.settings, {
      language: 'en-US',
      displayCurrency: 'JPY',
      tokenUnitMode: 'compact',
      quotaDisplayMode: 'used',
      enableCliUsageHook: true,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('statusline buildMergedCliCapsuleContext uses quotas.meta.fetchedAtMs for quota TTL even when snapshot updatedAtMs is fresh', () => {
  const nowMs = Date.UTC(2026, 11, 7, 12);
  const hourMs = 3_600_000;
  const makeSnap = (meta, updatedAtMs = nowMs) => ({
    updatedAtMs,
    runningCount: 2,
    quotas: {
      meta,
      activePool: { poolKey: 'Gemini', remainingPct: 88 },
      pools: [{ poolKey: 'Gemini', remainingPct: 88 }],
    },
  });

  // Heartbeat-rewritten snapshot (updatedAtMs fresh) with 7h-old fetchedAtMs expires quota while keeping live runningCount
  const expiredNoStdin = buildMergedCliCapsuleContext({
    nowMs,
    snapshot: makeSnap({ fetchedAtMs: nowMs - 7 * hourMs }),
  });
  assert.equal(expiredNoStdin.runningCount, 2);
  assert.equal(expiredNoStdin.quotas, null);

  // When stdin quota exists, expired snapshot quota yields to fresh stdin fallback
  const expiredWithStdin = buildMergedCliCapsuleContext({
    nowMs,
    stdinData: {
      agent_state: 'idle',
      model: { display_name: 'Gemini 4 Neon' },
      quota: { 'gemini-5h': { remaining_fraction: 0.55 } },
    },
    snapshot: makeSnap({ fetchedAtMs: nowMs - 7 * hourMs }),
  });
  assert.equal(expiredWithStdin.runningCount, 2);
  assert.equal(expiredWithStdin.quotas?.activePool?.remainingPct, 55);

  // Fresh fetchedAtMs retains snapshot quota over stdin fallback
  const freshSnap = buildMergedCliCapsuleContext({
    nowMs,
    stdinData: {
      agent_state: 'idle',
      model: { display_name: 'Gemini 4 Neon' },
      quota: { 'gemini-5h': { remaining_fraction: 0.55 } },
    },
    snapshot: makeSnap({ fetchedAtMs: nowMs - hourMs }),
  });
  assert.equal(freshSnap.quotas?.activePool?.remainingPct, 88);

  // Legacy / invalid meta.fetchedAtMs falls back to snapshot.updatedAtMs
  for (const meta of [undefined, { fetchedAtMs: 0 }, { fetchedAtMs: true }, { fetchedAtMs: 'invalid' }]) {
    const legacy = buildMergedCliCapsuleContext({
      nowMs,
      snapshot: makeSnap(meta, nowMs - hourMs),
    });
    assert.equal(legacy.quotas?.activePool?.remainingPct, 88);
  }

  // Bogus boolean timestamps must never coerce to 1ms or pass TTL
  const boolOnly = buildMergedCliCapsuleContext({
    nowMs,
    snapshot: makeSnap({ fetchedAtMs: true }, true),
  });
  assert.equal(boolOnly.runningCount, 0);
  assert.equal(boolOnly.quotas, null);
});

test('cli-usage-report & render: true all-model shares, archived accounting vs hidden history, subagent grouping, failed-attempt filtering, multi-currency and 9 locales', () => {
  const nowMs = Date.parse('2026-11-27T12:00:00');
  const rootCid = '11111111-1111-4111-8111-111111111111';
  const subCid = '22222222-2222-4222-8222-222222222222';
  const appCid = '33333333-3333-4333-8333-333333333333';
  const archivedCid = '44444444-4444-4444-8444-444444444444';

  // 6 distinct models (each 1000 tokens -> 16.7% each) to verify Top-4 display never inflates shares to 100%
  const sixModelSteps = [
    'MODEL_GOOGLE_GEMINI_2_5_PRO',
    'MODEL_GOOGLE_GEMINI_2_5_FLASH',
    'MODEL_CLAUDE_4_SONNET',
    'MODEL_CLAUDE_4_OPUS',
    'MODEL_CLAUDE_4_5_HAIKU',
    'MODEL_OPENAI_GPT_OSS_120B_MEDIUM',
  ].map((modelKey, i) =>
    makeStep({
      stepIndex: i + 1,
      createdAtMs: nowMs - (i + 1) * 60_000,
      modelKey,
      responseModel: '',
      modelDisplayName: '',
      inputTokens: 200,
      cacheReadTokens: 600,
      outputTokens: 200,
      thinkingTokens: 50,
      responseTokens: 150,
      totalTokPerSec: 40,
    })
  );

  const failedAttemptStep = makeStep({
    stepIndex: 99,
    createdAtMs: nowMs - 10_000,
    isFailedAttemptStep: true,
    inputTokens: 9999,
    cacheReadTokens: 0,
    outputTokens: 0,
    anomaly: { count: 1, primaryKind: 'capacity', severity: 'warn' },
  });

  const report = buildCliUsageReport({
    nowMs,
    view: 'overview',
    range: '7d',
    targetConversationId: rootCid,
    settings: { language: 'zh-CN', displayCurrency: 'CNY', quotaDisplayMode: 'remaining' },
    fxStatus: { source: 'frankfurter', rates: { CNY: 7.2 }, date: '2026-11-27' },
    snapshot: {
      updatedAtMs: nowMs - 120_000,
      quotas: {
        pools: [
          {
            poolKey: 'Gemini',
            remainingPct: 82,
            weeklyRemainingPct: 91,
            resetTime: new Date(nowMs + 3 * 3600_000).toISOString(),
          },
          {
            poolKey: 'Claude & GPT',
            remainingPct: 24,
            weeklyRemainingPct: 60,
          },
        ],
      },
    },
    entries: [
      {
        cascadeId: rootCid,
        title: 'CLI Refactor Task',
        appSource: 'cli',
        workspaceUri: 'file:///F:/ppt/1111/antigravity-usage-monitor',
        archived: false,
        lastModifiedMs: nowMs - 60_000,
        steps: [...sixModelSteps.slice(0, 4), failedAttemptStep],
      },
      {
        cascadeId: subCid,
        title: 'Subagent',
        appSource: 'cli',
        rootConversationId: rootCid,
        parentConversationId: rootCid,
        archived: false,
        lastModifiedMs: nowMs - 30_000,
        steps: sixModelSteps.slice(4, 6),
      },
      {
        cascadeId: appCid,
        title: 'Desktop Feature Work',
        appSource: 'standalone',
        workspaceUri: 'file:///F:/ppt/1111/other-app',
        archived: false,
        lastModifiedMs: nowMs - 2 * 86_400_000,
        steps: [
          makeStep({
            createdAtMs: nowMs - 2 * 86_400_000,
            inputTokens: 1000,
            cacheReadTokens: 3000,
            outputTokens: 1000,
          }),
        ],
      },
      {
        cascadeId: archivedCid,
        title: '[Deleted Session]',
        appSource: 'ide',
        archived: true,
        lastModifiedMs: nowMs - 3 * 86_400_000,
        steps: [
          makeStep({
            createdAtMs: nowMs - 3 * 86_400_000,
            inputTokens: 500,
            cacheReadTokens: 1500,
            outputTokens: 500,
          }),
        ],
      },
    ],
  });

  // Subagent steps grouped cleanly into root session; synthetic failed attempt counts anomaly without inflating calls/tokens
  assert.equal(report.isCurrentSession, true);
  assert.equal(report.session.cascadeId, rootCid);
  assert.equal(report.session.stepCount, 6);
  assert.equal(report.session.subagentCount, 1);
  assert.equal(report.session.anomalyCount, 1);
  assert.equal(report.session.totalTokens, 6000);
  assert.equal(report.session.latestTps, 40);
  assert.equal(report.session.avgTps, 40);
  assert.equal(report.session.latestTtftSec, 1.2);
  assert.equal(report.session.avgTtftSec, 1.2);
  assert.equal(report.models[0].avgTps, 113.3);
  assert.equal(report.models[0].avgTtftSec, 1.2);

  // Archived session IS included in multi-window totals, HIDDEN from default history list
  assert.equal(report.windows.today.totalTokens, 6000);
  assert.equal(report.windows['7d'].totalTokens, 6000 + 5000 + 2500);
  assert.equal(report.windows['7d'].sessions, 3);
  assert.equal(report.history.length, 2);
  assert.equal(report.history.some((h) => h.cascadeId === archivedCid), false);

  // 14-day calendar alignment ends on local today key
  assert.equal(report.daily14.length, 14);
  assert.equal(report.daily14[13].date, toLocalDayKey(nowMs));
  assert.equal(report.daily14[13].totalTokens, 6000);

  // True all-model share denominator: top 4 models must NOT sum to 100% when 6 models exist
  assert.equal(report.models.length, 6);
  const top4ShareSum = report.models.slice(0, 4).reduce((acc, m) => acc + m.tokenSharePct, 0);
  assert.ok(top4ShareSum < 90, `Top 4 share should reflect all 6 models, got ${top4ShareSum}%`);

  // Multi-locale rendering across all 9 supported locales + multi-currency secondary amount + ASCII fallback
  for (const locale of [
    'zh-CN',
    'zh-TW',
    'en-US',
    'ja-JP',
    'ko-KR',
    'de-DE',
    'fr-FR',
    'vi-VN',
    'ru-RU',
    'it-IT',
  ]) {
    const out = renderCliUsageReport(report, { language: locale, color: false, ascii: false });
    assert.ok(out.includes('Usage Monitor'), `${locale} should include header`);
    assert.ok(!out.includes('\x1b['), `${locale} monochrome output must have no ANSI`);
  }
  const zhOut = renderCliUsageReport(report, { language: 'zh-CN', color: false, ascii: false });
  assert.match(zhOut, /≈ ¥/);
  assert.match(zhOut, /Gemini/);
  assert.match(zhOut, /Claude & GPT/);

  const ruOut = renderCliUsageReport(report, { language: 'ru-RU', color: false, ascii: false });
  assert.match(ruOut, /Расход и история/);
  const viOut = renderCliUsageReport(report, { language: 'vi-VN', color: false, ascii: false });
  assert.match(viOut, /Mức dùng & Lịch sử/);
  const itOut = renderCliUsageReport(report, { language: 'it-IT', color: false, ascii: false });
  assert.match(itOut, /Utilizzo & Cronologia/);
  assert.match(itOut, /Sessione attuale/);

  const asciiOut = renderCliUsageReport(report, { language: 'en-US', color: false, ascii: true });
  assert.doesNotMatch(asciiOut, /[█░▁-▇·─↻≈↑↓→…]/);
});

test(
  'SQLite ledger + headless CLI transcript fallback + subprocess E2E for cli-usage.mjs and cli-usage-hook.mjs',
  { skip: !hasBuiltinNodeSqlite() },
  () => {
    const root = mkdtempSync(join(tmpdir(), 'ag-um-cli-e2e-'));
    try {
      const geminiBase = join(root, '.gemini');
      const dataDir = join(root, 'data');
      const cliDir = join(geminiBase, 'antigravity-cli');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(cliDir, 'conversations'), { recursive: true });

      const ledgerCid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const liveCid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const nowMs = Date.now();

      // 1. Seed real SQLite permanent ledger
      const sqlitePath = join(dataDir, 'trajectory_store.sqlite');
      const ledger = createTrajectorySqliteLedger({ sqliteFilePath: sqlitePath });
      ledger.openAndHydrateInitial();
      ledger.flushDeltaBatch({
        upserts: [
          {
            cascadeId: ledgerCid,
            entry: {
              title: 'Ledger Historical Session',
              appSource: 'standalone',
              workspaceUri: 'file:///F:/demo/workspace-alpha',
              lastModifiedMs: nowMs - 3600_000,
              steps: [
                makeStep({
                  stepIndex: 1,
                  createdAtMs: nowMs - 3600_000,
                  inputTokens: 2000,
                  cacheReadTokens: 8000,
                  outputTokens: 1000,
                  reportedContextLimitTokens: 256_000,
                }),
              ],
            },
          },
        ],
      });

      // 2. Seed headless CLI session via .pb + transcript.jsonl (no desktop daemon ever ran)
      writeFileSync(join(cliDir, 'conversations', `${liveCid}.pb`), Buffer.from('stub'));
      const logsDir = join(cliDir, 'brain', liveCid, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, 'transcript.jsonl'),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 8000).toISOString(),
          finished_generating_at: new Date(nowMs - 5000).toISOString(),
          model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
          response_model: 'gemini-2.5-pro',
          input_tokens: 1500,
          cache_read_tokens: 4500,
          output_tokens: 600,
        }) + '\n',
        'utf8'
      );
      mkdirSync(join(cliDir, 'annotations'), { recursive: true });
      writeFileSync(
        join(cliDir, 'annotations', `${liveCid}.pbtxt`),
        'title: "Live CLI Bugfix"\n',
        'utf8'
      );

      writeFileSync(
        join(dataDir, 'settings.json'),
        JSON.stringify({ language: 'zh-CN', displayCurrency: 'CNY' }),
        'utf8'
      );

      const env = {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: geminiBase,
        USAGE_MONITOR_DATA_DIR: dataDir,
        USAGE_MONITOR_ALLOW_TEST_CLI_SETTINGS: '1',
        NO_COLOR: '1',
      };

      // 3. Verify direct generateCliUsageReport merges both SQLite ledger and live CLI transcript
      const directReport = generateCliUsageReport({
        env,
        geminiBase,
        dataDir,
        conversationId: liveCid,
        view: 'steps',
      });
      assert.equal(directReport.session.cascadeId, liveCid);
      assert.equal(directReport.session.title, 'Live CLI Bugfix');
      assert.equal(directReport.windows.all.sessions, 2);
      assert.equal(directReport.windows.all.totalTokens, 11000 + 6600);
      // SQLite row.updated_at_ms (flush time) must NOT override older conversation lastModifiedMs
      const ledgerHistoryRow = directReport.history.find((h) => h.cascadeId === ledgerCid);
      assert.ok(ledgerHistoryRow);
      assert.equal(ledgerHistoryRow.lastModifiedMs, nowMs - 3600_000);

      // 4. Verify cli-usage.mjs subprocess (--json, history, steps by short prefix, install/uninstall hook)
      const jsonOut = JSON.parse(
        execFileSync(process.execPath, [CLI_USAGE_SCRIPT, 'overview', '--json'], {
          env,
          encoding: 'utf8',
        })
      );
      assert.equal(jsonOut.hasData, true);
      assert.equal(jsonOut.windows.all.sessions, 2);

      const historyText = execFileSync(
        process.execPath,
        [CLI_USAGE_SCRIPT, 'history', '--lang', 'en-US', '--no-color'],
        { env, encoding: 'utf8' }
      );
      assert.match(historyText, /Live CLI Bugfix/);
      assert.match(historyText, /Ledger Historical Session/);

      const prefixSteps = execFileSync(
        process.execPath,
        [CLI_USAGE_SCRIPT, '--session', 'aaaaaaaa', '--lang', 'en-US', '--no-color'],
        { env, encoding: 'utf8' }
      );
      assert.match(prefixSteps, /Ledger Historical Session/);
      assert.match(prefixSteps, /Recent Steps/);

      // Hook install / status / uninstall syncs hooks.json AND settings.json
      const installRes = JSON.parse(
        execFileSync(process.execPath, [CLI_USAGE_SCRIPT, '--install-hook'], {
          env,
          encoding: 'utf8',
        })
      );
      assert.equal(installRes.updated, true);
      const settingsAfterInstall = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
      assert.equal(settingsAfterInstall.enableCliUsageHook, true);

      const statusRes = JSON.parse(
        execFileSync(process.execPath, [CLI_USAGE_SCRIPT, '--hook-status'], {
          env,
          encoding: 'utf8',
        })
      );
      assert.equal(statusRes.configured, true);

      // 5. Verify cli-usage-hook.mjs subprocess fast-path & interception
      const runHook = (input) =>
        spawnSync(process.execPath, [CLI_HOOK_SCRIPT], {
          input: typeof input === 'string' ? input : JSON.stringify(input),
          encoding: 'utf8',
          env,
          timeout: 10_000,
        });

      const cliBase = {
        conversationId: liveCid,
        invocationNum: 0,
        transcriptPath: join(
          cliDir,
          'brain',
          liveCid,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        ),
      };

      // Trace history I/O from process startup, including built-in SQLite initialization.
      const tracePath = join(root, 'trace-history.mjs');
      writeFileSync(
        tracePath,
        String.raw`
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const historyPath = /[\\/](?:conversations|annotations)(?:[\\/]|$)|\.(?:sqlite|db)(?:-(?:wal|shm|journal))?$|[\\/](?:trajectory_usage_cache|\.deep_stats_cache|transcript|fx_rates_cache)\.jsonl?$/;
for (const name of ['existsSync', 'statSync', 'openSync', 'readFileSync', 'readdirSync']) {
  const original = fs[name];
  fs[name] = (path, ...args) => {
    if (typeof path === 'string' && historyPath.test(path)) {
      process.stderr.write(name + ' ' + path + '\n');
    }
    return original(path, ...args);
  };
}
syncBuiltinESMExports();

const getBuiltinModule = process.getBuiltinModule.bind(process);
process.getBuiltinModule = (name) => {
  if (name === 'node:sqlite' || name === 'sqlite') process.stderr.write('node:sqlite\n');
  return getBuiltinModule(name);
};
`
      );
      writeFileSync(join(cliDir, 'brain', '.deep_stats_cache.json'), '{}');
      writeFileSync(
        join(dataDir, 'fx_rates_cache.json'),
        JSON.stringify({ fetchedAtMs: nowMs, rates: { CNY: 7.2 } })
      );
      const ideDataDir = join(
        geminiBase,
        'antigravity-ide',
        'sidecar_data',
        'usage-monitor',
        'panel',
        'data'
      );
      mkdirSync(ideDataDir, { recursive: true });
      const snapshotPath = join(dataDir, 'cli-status-snapshot.json');
      const fetchedAtMs = nowMs - 9 * 3_600_000;
      writeFileSync(
        snapshotPath,
        JSON.stringify({
          updatedAtMs: nowMs,
          quotas: {
            meta: { fetchedAtMs, refreshFailed: true },
            pools: [{ poolKey: 'Gemini', remainingPct: 81.6, remainingWeeklyPct: 42 }],
          },
        })
      );
      utimesSync(snapshotPath, new Date(nowMs - 3600_000), new Date(nowMs - 3600_000));
      writeFileSync(
        join(ideDataDir, 'cli-status-snapshot.json'),
        JSON.stringify({
          updatedAtMs: nowMs - 60_000,
          quotas: { pools: [{ poolKey: 'Older Snapshot', remainingPct: 5 }] },
        })
      );
      const ideSettingsPath = join(ideDataDir, 'settings.json');
      writeFileSync(
        ideSettingsPath,
        JSON.stringify({ language: 'en-US', quotaDisplayMode: 'remaining' })
      );
      utimesSync(ideSettingsPath, new Date(nowMs + 60_000), new Date(nowMs + 60_000));

      const quotaEnv = {
        ...env,
        USAGE_MONITOR_DATA_DIR: '',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
      };
      const runWithHistoryTrace = (script, args, input) => {
        const res = spawnSync(
          process.execPath,
          ['--import', pathToFileURL(tracePath).href, script, ...args],
          { input, encoding: 'utf8', env: quotaEnv, timeout: 10_000 }
        );
        assert.equal(res.status, 0, res.stderr || res.error?.message);
        return res;
      };

      const quotaText = runWithHistoryTrace(
        CLI_USAGE_SCRIPT,
        ['quota', '--range', '30d', '--source', 'app', '--unicode', '--no-color']
      );
      assert.equal(quotaText.stderr, '');
      assert.match(quotaText.stdout, /30d · App/);
      assert.match(quotaText.stdout, /9h ago · stale/);
      assert.match(quotaText.stdout, /Gemini +5h left 82%.*wk left 42%/);

      const quotaHook = runWithHistoryTrace(
        CLI_HOOK_SCRIPT,
        [],
        JSON.stringify({ ...cliBase, lastUserInput: '#quota zh' })
      );
      assert.equal(quotaHook.stderr, '');
      const quotaResponse = JSON.parse(quotaHook.stdout);
      assert.equal(quotaResponse.terminationBehavior, 'terminate');
      const quotaMessage = quotaResponse.injectSteps[0].errorMessage.userMessage;
      assert.ok(quotaMessage.split('\n').every((line) => line.startsWith('\x1b[0m')));
      assert.match(quotaMessage, /实时配额池/);
      assert.match(quotaMessage, /9小时前 · 缓存较旧/);
      assert.match(quotaMessage, /余 82%/);

      const quotaJsonResult = runWithHistoryTrace(CLI_USAGE_SCRIPT, ['quota', '--json']);
      assert.match(quotaJsonResult.stderr, /^node:sqlite$/m);
      assert.match(quotaJsonResult.stderr, /^openSync .*trajectory_store\.sqlite$/m);
      assert.match(quotaJsonResult.stderr, /^readFileSync .*\.deep_stats_cache\.json$/m);
      assert.match(quotaJsonResult.stderr, /^readFileSync .*fx_rates_cache\.json$/m);
      const quotaJson = JSON.parse(quotaJsonResult.stdout);
      assert.deepEqual(Object.keys(quotaJson), Object.keys(jsonOut));
      assert.equal(quotaJson.view, 'quota');
      assert.deepEqual(quotaJson.windows.all, jsonOut.windows.all);
      assert.deepEqual(quotaJson.history, jsonOut.history);
      assert.equal(quotaJson.diagnostics.ledgerFilesRead, 1);
      assert.equal(quotaJson.quotas.updatedAtMs, fetchedAtMs);
      assert.equal(quotaJson.quotas.isStale, true);
      assert.equal(quotaJson.quotas.pools[0].poolKey, 'Gemini');
      assert.equal(quotaJson.quotas.pools[0].remaining5hPct, 82);

      const intercepted = runHook({ ...cliBase, lastUserInput: '＃用量' });
      assert.equal(intercepted.status, 0);
      const parsedIntercept = JSON.parse(intercepted.stdout);
      assert.equal(parsedIntercept.terminationBehavior, 'terminate');
      const msg = parsedIntercept.injectSteps[0].errorMessage.userMessage;
      assert.match(msg, /Live CLI Bugfix/);
      assert.ok(msg.startsWith('\x1b[0m'), 'Hook report should reset outer error SGR color per line');

      // Tool-loop invocationNum > 0, normal prompts, desktop paths, missing paths, malformed JSON -> {}
      for (const passthrough of [
        { ...cliBase, invocationNum: 1, lastUserInput: '#usage' },
        { ...cliBase, lastUserInput: '#usage of Promise.all' },
        { ...cliBase, lastUserInput: 'hello' },
        {
          conversationId: liveCid,
          invocationNum: 0,
          lastUserInput: '#usage',
          transcriptPath: join(geminiBase, 'antigravity', 'brain', liveCid, 'transcript.jsonl'),
        },
        { conversationId: liveCid, invocationNum: 0, lastUserInput: '#usage' },
        '{malformed',
      ]) {
        const res = runHook(passthrough);
        assert.equal(res.status, 0);
        assert.deepEqual(JSON.parse(res.stdout), {});
      }

      // Verify registered command actually executes via OS shell (cmd /c on Windows, sh -c on POSIX)
      const savedHooks = JSON.parse(readFileSync(join(geminiBase, 'config', 'hooks.json'), 'utf8'));
      const hookCmd = savedHooks[CLI_USAGE_HOOK_NAME].PreInvocation[0].command;
      const shellRes =
        process.platform === 'win32'
          ? spawnSync('cmd.exe', ['/d', '/s', '/c', hookCmd], {
              cwd: join(geminiBase, 'config'),
              input: JSON.stringify({ ...cliBase, lastUserInput: '#history' }),
              encoding: 'utf8',
              env,
              timeout: 15_000,
            })
          : spawnSync('sh', ['-c', hookCmd], {
              cwd: join(geminiBase, 'config'),
              input: JSON.stringify({ ...cliBase, lastUserInput: '#history' }),
              encoding: 'utf8',
              env,
              timeout: 15_000,
            });
      assert.equal(shellRes.status, 0, shellRes.stderr);
      const shellParsed = JSON.parse(shellRes.stdout);
      assert.equal(shellParsed.terminationBehavior, 'terminate');
      assert.match(shellParsed.injectSteps[0].errorMessage.userMessage, /Live CLI Bugfix/);

      // Uninstall hook cleans both hooks.json and settings.json
      const uninstallRes = JSON.parse(
        execFileSync(process.execPath, [CLI_USAGE_SCRIPT, '--uninstall-hook'], {
          env,
          encoding: 'utf8',
        })
      );
      assert.equal(uninstallRes.updated, true);
      const settingsAfterUninstall = JSON.parse(
        readFileSync(join(dataDir, 'settings.json'), 'utf8')
      );
      assert.equal(settingsAfterUninstall.enableCliUsageHook, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test('cli-usage CLI arg parser and enableCliUsageHook settings schema & backup round-trip', () => {
  assert.equal(parseCliUsageArgs([]).view, 'overview');
  assert.equal(parseCliUsageArgs(['history', '--limit', '20', '--source', 'cli']).limit, 20);
  assert.equal(parseCliUsageArgs(['--session', 'abcd1234']).view, 'steps');
  assert.equal(parseCliUsageArgs(['--search', 'refactor']).view, 'history');
  assert.equal(parseCliUsageArgs(['--search', '-fix']).search, '-fix');
  assert.ok(parseCliUsageArgs(['--search']).error);
  assert.ok(parseCliUsageArgs(['--lang']).error);
  assert.ok(parseCliUsageArgs(['--currency']).error);
  assert.ok(parseCliUsageArgs(['--range', 'invalid']).error);
  assert.ok(parseCliUsageArgs(['--limit', '999']).error);

  // Settings schema defaults to opt-in false and round-trips through portable backup
  const defaults = normalizeFullSettings({});
  assert.equal(defaults.enableCliUsageHook, false);
  const enabled = normalizeFullSettings({ enableCliUsageHook: true });
  assert.equal(enabled.enableCliUsageHook, true);

  const exportedJson = buildExportableSettingsJson(enabled);
  const imported = parseImportedSettingsJson(exportedJson);
  assert.equal(imported.ok, true);
  assert.equal(imported.patch.enableCliUsageHook, true);
});

test(
  'cli-usage regressions: deepStats perConvo, zero rescan storm, WAL mtime, cold hydration, unpriced --, quota used bar, locale widths, piped non-TTY, and hook anomaly isolation',
  { skip: !hasBuiltinNodeSqlite() },
  () => {
    const DatabaseSync = getNodeSqliteDatabaseSync();
    const root = mkdtempSync(join(tmpdir(), 'ag-um-cli-reg-'));
    try {
      const geminiBase = join(root, '.gemini');
      const dataDir = join(root, 'data');
      const cliRoot = join(geminiBase, 'antigravity-cli');
      const ideRoot = join(geminiBase, 'antigravity-ide');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(cliRoot, 'conversations'), { recursive: true });
      mkdirSync(join(ideRoot, 'brain'), { recursive: true });

      const nowMs = Date.now();
      const env = {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: geminiBase,
        USAGE_MONITOR_DATA_DIR: dataDir,
        USAGE_MONITOR_ALLOW_TEST_CLI_SETTINGS: '1',
      };

      // 1. Real `.deep_stats_cache.json` (`perConvo` + `titleMap`) is parsed via shared `loadExternalDeepStatsCache`
      const deepCid = '10000000-0000-4000-8000-000000000001';
      writeFileSync(
        join(ideRoot, 'brain', '.deep_stats_cache.json'),
        JSON.stringify({
          accountName: 'dev@example.com',
          titleMap: { [`ide:${deepCid}`]: 'DeepStats IDE Session' },
          perConvo: {
            [`ide:${deepCid}`]: {
              appSource: 'ide',
              entries: [
                {
                  ts: new Date(nowMs - 3600_000).toISOString(),
                  model: 'gemini-2.5-pro',
                  modelCanonicalId: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
                  inp: 1000,
                  cache: 3000,
                  out: 500,
                  reasoning: 100,
                },
              ],
            },
          },
        }),
        'utf8'
      );

      // 2. Permanent SQLite ledger with up-to-date conversation + stale conversation (summary newer than ledger)
      const upToDateCid = '20000000-0000-4000-8000-000000000001';
      const staleCid = '20000000-0000-4000-8000-000000000002';
      const coldCid = '20000000-0000-4000-8000-000000000003';
      const oldMs = nowMs - 120_000;
      const newerMs = nowMs - 5_000;

      const ledger = createTrajectorySqliteLedger({
        sqliteFilePath: join(dataDir, 'trajectory_store.sqlite'),
      });
      ledger.openAndHydrateInitial();
      ledger.flushDeltaBatch({
        upserts: [
          {
            cascadeId: upToDateCid,
            entry: {
              title: 'UpToDate Ledger Conv',
              appSource: 'cli',
              lastModifiedMs: oldMs,
              steps: [makeStep({ stepIndex: 1, createdAtMs: oldMs })],
            },
          },
          {
            cascadeId: staleCid,
            entry: {
              title: 'Stale Ledger Conv',
              appSource: 'cli',
              lastModifiedMs: oldMs,
              steps: [
                makeStep({ stepIndex: 1, createdAtMs: oldMs, outputTokens: 100 }),
                makeStep({ stepIndex: 2, createdAtMs: oldMs + 500, outputTokens: 100 }),
              ],
            },
          },
          {
            cascadeId: coldCid,
            entry: {
              title: 'Cold Latest Context Conv',
              appSource: 'standalone',
              lastModifiedMs: nowMs - 1_000,
              steps: [
                makeStep({
                  stepIndex: 1,
                  createdAtMs: nowMs - 1_000,
                  inputTokens: 50_000,
                  cacheReadTokens: 78_000,
                  outputTokens: 2_000,
                  reportedContextLimitTokens: 256_000,
                }),
              ],
            },
          },
        ],
      });

      // Summary DB: upToDateCid has step_count=80 (total Cortex steps) at SAME timestamp; staleCid has newer timestamp with step_count=2
      const sumDb = new DatabaseSync(join(cliRoot, 'conversation_summaries.db'));
      sumDb.exec('PRAGMA journal_mode = WAL;');
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, parent_conversation_id TEXT,
          agent_name TEXT, not_fully_idle INTEGER, killed INTEGER, step_count INTEGER,
          last_modified_time TEXT, app_data_dir TEXT
        );
      `);
      const insSum = sumDb.prepare(
        'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      insSum.run(
        upToDateCid,
        'UpToDate Ledger Conv',
        'CASCADE_RUN_STATUS_IDLE',
        '',
        '',
        0,
        0,
        80,
        new Date(oldMs).toISOString(),
        'antigravity-cli'
      );
      insSum.run(
        staleCid,
        'Stale Ledger Conv',
        'CASCADE_RUN_STATUS_IDLE',
        '',
        '',
        0,
        0,
        2,
        new Date(newerMs).toISOString(),
        'antigravity-cli'
      );
      sumDb.close();

      // Seed local transcripts for both; only staleCid should be re-scanned!
      for (const [cid, tsMs, rows] of [
        [
          upToDateCid,
          oldMs,
          [
            {
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: new Date(oldMs).toISOString(),
              finished_generating_at: new Date(oldMs + 4000).toISOString(),
              model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
              input_tokens: 1000,
              cache_read_tokens: 4000,
              output_tokens: 500,
            },
          ],
        ],
        [
          staleCid,
          newerMs,
          [
            {
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: new Date(oldMs).toISOString(),
              finished_generating_at: new Date(oldMs + 4000).toISOString(),
              model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
              input_tokens: 1000,
              cache_read_tokens: 4000,
              output_tokens: 100,
            },
            {
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: new Date(oldMs + 500).toISOString(),
              finished_generating_at: new Date(oldMs + 4500).toISOString(),
              model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
              input_tokens: 1000,
              cache_read_tokens: 4000,
              output_tokens: 100,
            },
            {
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: new Date(newerMs).toISOString(),
              finished_generating_at: new Date(newerMs + 4000).toISOString(),
              model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
              input_tokens: 1000,
              cache_read_tokens: 4000,
              output_tokens: 999,
            },
          ],
        ],
      ]) {
        const pbFile = join(cliRoot, 'conversations', `${cid}.pb`);
        writeFileSync(pbFile, Buffer.from('stub'));
        const logsDir = join(cliRoot, 'brain', cid, '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        const trFile = join(logsDir, 'transcript.jsonl');
        writeFileSync(trFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
        const d = new Date(tsMs);
        utimesSync(pbFile, d, d);
        utimesSync(trFile, d, d);
      }

      // 3. Old session with 0-byte empty .db-wal touched NOW must NOT poison lastModifiedMs
      const emptyWalCid = '30000000-0000-4000-8000-000000000001';
      const fiveDaysAgo = new Date(nowMs - 5 * 86_400_000);
      const oldDb = join(cliRoot, 'conversations', `${emptyWalCid}.db`);
      const oldPb = join(cliRoot, 'conversations', `${emptyWalCid}.pb`);
      writeFileSync(oldDb, Buffer.alloc(16));
      writeFileSync(oldPb, Buffer.from('stub'));
      writeFileSync(`${oldDb}-wal`, Buffer.alloc(0));
      utimesSync(oldDb, fiveDaysAgo, fiveDaysAgo);
      utimesSync(oldPb, fiveDaysAgo, fiveDaysAgo);
      const oldLogs = join(cliRoot, 'brain', emptyWalCid, '.system_generated', 'logs');
      mkdirSync(oldLogs, { recursive: true });
      const oldTr = join(oldLogs, 'transcript.jsonl');
      writeFileSync(
        oldTr,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: fiveDaysAgo.toISOString(),
          finished_generating_at: new Date(fiveDaysAgo.getTime() + 3000).toISOString(),
          model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
          input_tokens: 500,
          cache_read_tokens: 1500,
          output_tokens: 200,
        }) + '\n',
        'utf8'
      );
      utimesSync(oldTr, fiveDaysAgo, fiveDaysAgo);

      const ov = generateCliUsageReport({
        geminiBase,
        dataDir,
        env,
        view: 'overview',
        range: '7d',
        nowMs,
      });
      // DeepStats entry loaded + staleCid refreshed (3 steps) + emptyWalCid scanned once, upToDateCid NOT rescanned
      assert.equal(
        ov.diagnostics.liveScannedCount,
        2,
        'Only staleCid and uncached emptyWalCid should be scanned (never upToDateCid)'
      );
      assert.equal(ov.diagnostics.liveScanTruncated, false);
      assert.ok(ov.history.some((h) => h.cascadeId === deepCid && h.title === 'DeepStats IDE Session'));
      const staleRow = ov.history.find((h) => h.cascadeId === staleCid);
      assert.equal(staleRow?.stepCount, 3, 'Newer local steps detected even after summary metadata backfill');
      const emptyWalRow = ov.history.find((h) => h.cascadeId === emptyWalCid);
      assert.ok(
        emptyWalRow && nowMs - emptyWalRow.lastModifiedMs > 4 * 86_400_000,
        'Empty 0-byte WAL must not overwrite old timestamp'
      );
      // Cold latest session hydrated automatically for overview context bar
      assert.equal(ov.session?.cascadeId, coldCid);
      assert.equal(ov.session?.limitTokens, 256_000);
      assert.equal(ov.session?.usedPct, 50.8);

      // Nonexistent --session must NOT fall back to an unrelated session; empty --source must NOT leak standalone
      const missingSess = generateCliUsageReport({
        geminiBase,
        dataDir,
        env,
        view: 'steps',
        conversationId: 'deadbeef',
        nowMs,
      });
      assert.equal(missingSess.session, null);
      assert.equal(missingSess.requestedConversationId, 'deadbeef');

      const emptySrc = generateCliUsageReport({
        geminiBase,
        dataDir,
        env,
        view: 'overview',
        source: 'ssh',
        nowMs,
      });
      assert.equal(emptySrc.hasData, false);
      assert.equal(emptySrc.session, null);

      // Piped stdout (non-TTY, NO_COLOR unset) must emit ZERO raw ANSI escapes
      const pipedEnv = { ...env };
      delete pipedEnv.NO_COLOR;
      delete pipedEnv.TERM;
      const pipedOut = spawnSync(process.execPath, [CLI_USAGE_SCRIPT, 'overview'], {
        env: pipedEnv,
        encoding: 'utf8',
      });
      assert.equal(pipedOut.status, 0);
      assert.doesNotMatch(pipedOut.stdout, /\x1b\[/);

      // Rendering checks: unpriced model renders '--' (never '$0.00'), models respects limit, quota used mode bar matches used %, ja-JP widths align, ASCII maps '×'
      const unpricedRep = buildCliUsageReport({
        nowMs,
        view: 'models',
        range: '7d',
        limit: 2,
        settings: { language: 'zh-CN', quotaDisplayMode: 'used' },
        snapshot: {
          updatedAtMs: nowMs - 60_000,
          quotas: { pools: [{ poolKey: 'Gemini', remainingPct: 82 }] },
        },
        entries: [
          {
            cascadeId: '40000000-0000-4000-8000-000000000001',
            title: 'Unpriced Test',
            appSource: 'cli',
            lastModifiedMs: nowMs,
            steps: [
              makeStep({
                createdAtMs: nowMs - 3000,
                modelKey: 'MODEL_UNKNOWN_EXPERIMENTAL_99',
                responseModel: 'exp-99',
                modelDisplayName: 'Exp 99',
                anomaly: { count: 2, primaryKind: 'capacity', severity: 'warn' },
              }),
              makeStep({
                stepIndex: 2,
                createdAtMs: nowMs - 2000,
                modelKey: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
                responseModel: 'gemini-2.5-pro',
                modelDisplayName: '',
              }),
              makeStep({
                stepIndex: 3,
                createdAtMs: nowMs - 1000,
                modelKey: 'MODEL_GOOGLE_GEMINI_2_5_FLASH',
                responseModel: 'gemini-2.5-flash',
                modelDisplayName: '',
              }),
            ],
          },
        ],
      });
      const modelsText = renderCliUsageReport(unpricedRep, {
        language: 'en-US',
        color: false,
        ascii: false,
      });
      assert.match(modelsText, /\.\.\. \+1 more/, 'models view must respect --limit 2');
      const allModelsText = renderCliUsageReport(
        { ...unpricedRep, limit: 10 },
        { language: 'en-US', color: false, ascii: false }
      );
      assert.match(
        allModelsText,
        /Exp 99\s+1\s+5\.5k\s+80%\s+100\s+--\s+33%/,
        'Unpriced model must render -- rather than fake $0.00'
      );

      const jaLines = renderCliUsageReport(unpricedRep, {
        language: 'ja-JP',
        color: false,
        ascii: false,
      }).split('\n');
      const jaHeader = jaLines.find((l) => l.includes('キャッシュ'));
      const jaRow = jaLines.find((l) => l.includes('pro-2.5'));
      assert.ok(jaHeader && jaRow);
      assert.equal(
        cliDisplayWidth(jaHeader),
        cliDisplayWidth(jaRow),
        'ja-JP table header width matches row width'
      );

      const quotaUsedText = renderCliUsageReport(
        { ...unpricedRep, view: 'quota' },
        { language: 'zh-CN', color: false, ascii: false }
      );
      assert.match(
        quotaUsedText,
        /已用 18% ██░░░░░░░░/,
        'quotaDisplayMode=used bar fills proportionally to used %'
      );

      const ovAscii = renderCliUsageReport(
        { ...unpricedRep, view: 'overview' },
        { language: 'en-US', color: false, ascii: true }
      );
      assert.doesNotMatch(
        ovAscii,
        /[^\x20-\x7e\n]/,
        'ASCII mode strips all non-ASCII symbols including ×'
      );
      assert.match(
        ovAscii,
        /Perf\s+Cache/,
        'Performance row uses distinct Perf label instead of duplicating Speed'
      );

      // Hook errorMessage step must NEVER contaminate previous model step anomaly tracking OR emit a synthetic failed step
      const extracted = extractModelSteps(
        [
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Fix bug' } },
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_DONE',
            plannerResponse: { response: 'Done' },
            metadata: {
              createdAt: new Date(nowMs - 10_000).toISOString(),
              finishedGeneratingAt: new Date(nowMs - 8_000).toISOString(),
              modelUsage: {
                model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
                inputTokens: 1000,
                cacheReadTokens: 2000,
                outputTokens: 200,
              },
            },
          },
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: '#usage' } },
          {
            type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
            errorMessage: {
              shouldShowUser: true,
              error: {
                userErrorMessage: '\x1b[0m\x1b[1mUsage Monitor · 用量与历史报表\x1b[0m\n\x1b[0m当前会话 · Fix 503 timeout\x1b[0m',
              },
            },
          },
          { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Continue' } },
        ],
        []
      );
      assert.equal(extracted.length, 1);
      assert.equal(
        extracted[0].anomaly,
        undefined,
        'Hook report errorMessage must not pollute previous step anomaly'
      );

      // Majority shortName resolution (matches calculation.mjs) + 0-step current session rendering + path-based appSource
      assert.equal(normalizeCliUsageAppSourceKey('C:\\Users\\Dev\\.gemini\\antigravity-cli'), 'cli');
      assert.equal(normalizeCliUsageAppSourceKey('/home/dev/.gemini/antigravity-ide'), 'ide');
      const regNow = Date.now();
      const majorityReport = buildCliUsageReport({
        nowMs: regNow,
        targetConversationId: 'empty-cli-sess',
        entries: [
          {
            cascadeId: 'empty-cli-sess',
            title: 'Fresh CLI Chat',
            appSource: 'cli',
            archived: false,
            lastModifiedMs: regNow,
            steps: [],
          },
          {
            cascadeId: 'majority-model-sess',
            title: 'Majority Model Test',
            appSource: 'standalone',
            archived: false,
            lastModifiedMs: regNow - 1000,
            steps: [
              {
                stepIndex: 1,
                model: 'MODEL_GOOGLE_GEMINI_4_NEON',
                responseModel: 'gemini-4-neon',
                modelDisplayName: 'Gemini 4 Neon',
                inputTokens: 1000,
                cacheReadTokens: 0,
                outputTokens: 100,
                createdAtMs: regNow - 5000,
                isComplete: true,
              },
              ...[2, 3, 4].map((stepIndex) => ({
                stepIndex,
                model: 'MODEL_GOOGLE_GEMINI_4_NEON_XHIGH',
                responseModel: 'gemini-4-neon-xhigh',
                modelDisplayName: 'Gemini 4 Neon (XHigh)',
                inputTokens: 1000,
                cacheReadTokens: 0,
                outputTokens: 100,
                createdAtMs: regNow - 4000 + stepIndex * 100,
                isComplete: true,
              })),
            ],
          },
        ],
      });
      assert.equal(majorityReport.models[0].shortName, 'neon-4-xhigh');
      const renderedEmptyCurr = renderCliUsageReport(majorityReport, {
        language: 'zh-CN',
        color: false,
        forHook: false,
      });
      assert.match(renderedEmptyCurr, /当前会话 \[CLI\] · Fresh CLI Chat/);
      assert.match(renderedEmptyCurr, /当前会话暂未产生可统计的模型调用步骤/);
      assert.doesNotMatch(renderedEmptyCurr, /-- · 0 步/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test('SettingsOtherTab Runtime Settings reveals #usage CLI hook toggle only when CLI is detected and persists changes', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const savedPatches = [];

  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/settings') && init.method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      savedPatches.push(body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(normalizeFullSettings(body)),
        json: async () => normalizeFullSettings(body),
      };
    }
    return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
  };

  let tab = null;
  try {
    const [{ setI18nLanguage }, { SettingsOtherTab }] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/views/settings/SettingsOtherTab.js'),
    ]);

    setI18nLanguage('zh-CN');
    const def = normalizeFullSettings({});
    tab = SettingsOtherTab();

    // 1. Before CLI detection -> row remains hidden
    tab.refs.renderSettings(
      def,
      [],
      null,
      'win32',
      null,
      null,
      null,
      { installed: false, configured: false, preservedCustom: false },
      { cliInstalled: false, configured: false, preservedCustom: false }
    );
    assert.equal(tab.refs.cliUsageHookRow.hasAttribute('hidden'), true);

    // 2. Once CLI is detected -> row appears inside Runtime Settings with default Off
    tab.refs.renderSettings(
      def,
      [],
      null,
      'win32',
      null,
      null,
      null,
      { installed: true, configured: true, preservedCustom: false },
      { cliInstalled: true, configured: false, preservedCustom: false }
    );
    assert.equal(tab.refs.cliUsageHookRow.hasAttribute('hidden'), false);
    const btns = tab.refs.cliUsageHookToggle.el.querySelectorAll('.seg-btn');
    assert.equal(btns.length, 2);
    assert.equal(btns[0].classList.contains('is-active'), false);
    assert.equal(btns[1].classList.contains('is-active'), true);
    assert.equal(tab.refs.cliUsageHookDescEl.classList.contains('is-warn'), false);

    // 3. Toggling On saves enableCliUsageHook: true and Toggling Off saves false
    btns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[0], { enableCliUsageHook: true });

    // Custom hook preservation displays amber warning description
    tab.refs.renderSettings(
      normalizeFullSettings({ enableCliUsageHook: true }),
      [],
      null,
      'win32',
      null,
      null,
      null,
      { installed: true, configured: true, preservedCustom: false },
      { cliInstalled: true, configured: false, preservedCustom: true }
    );
    assert.equal(tab.refs.cliUsageHookDescEl.classList.contains('is-warn'), true);
    assert.match(tab.refs.cliUsageHookDescEl.textContent, /usage-monitor-cli-usage/);

    btns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches[1], { enableCliUsageHook: false });
  } finally {
    tab?.destroy?.();
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});
