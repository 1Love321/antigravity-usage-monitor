import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  correlateSafetyReviewsToSteps,
  smIsStrictRateLimit429Line,
  summarizeSafetyMonitorForRange,
  summarizeSafetyMonitorWindow,
} from '../backend/safety/log-format.mjs';
import {
  createSafetyMonitorScanner,
} from '../backend/safety/scanner.mjs';
import {
  discoverSafetyMonitorLogSources,
} from '../backend/safety/log-reader.mjs';
import { createQuotaReservationTracker } from '../backend/quota/reservation-tracker.mjs';

function makeGlogTs(dateMs) {
  const d = new Date(dateMs);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}000`;
}

test('discoverSafetyMonitorLogSources resolves custom APPDATA/XDG paths and deduplicates CLI logs', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-sm-disc-'));
  try {
    const winAppData = join(root, 'CustomRoaming');
    const winLog = join(winAppData, 'Antigravity', 'logs', 'language_server.log');
    mkdirSync(join(winAppData, 'Antigravity', 'logs'), { recursive: true });
    writeFileSync(winLog, '', 'utf8');

    const geminiDir = join(root, 'gemini');
    const cliLogDir = join(geminiDir, 'antigravity-cli', 'log');
    mkdirSync(cliLogDir, { recursive: true });
    writeFileSync(join(cliLogDir, 'cli-20261128_120000.log'), '', 'utf8');
    writeFileSync(join(geminiDir, 'antigravity-cli', 'cli.log'), '', 'utf8');

    const winSources = discoverSafetyMonitorLogSources({
      env: { APPDATA: winAppData, ANTIGRAVITY_GEMINI_DIR: geminiDir },
      platform: 'win32',
      homeDir: root,
    });
    assert.equal(winSources.length, 2);
    assert.ok(winSources.some((s) => s.kind === 'desktop' && s.path === winLog));
    assert.ok(
      winSources.some((s) => s.kind === 'cli' && s.path.endsWith('cli-20261128_120000.log'))
    );
    assert.equal(
      winSources.some((s) => s.path.endsWith(`${join('antigravity-cli', 'cli.log')}`)),
      false,
      'must skip top-level cli.log when rotated log/cli-*.log exists'
    );

    // Fallback to cli.log when log/cli-*.log does not exist
    const emptyGemini = join(root, 'gemini-fallback');
    mkdirSync(join(emptyGemini, 'antigravity-cli'), { recursive: true });
    const topCliLog = join(emptyGemini, 'antigravity-cli', 'cli.log');
    writeFileSync(topCliLog, '', 'utf8');

    const xdgDir = join(root, 'xdg');
    const linuxLog = join(xdgDir, 'Antigravity', 'logs', 'language_server.log');
    mkdirSync(join(xdgDir, 'Antigravity', 'logs'), { recursive: true });
    writeFileSync(linuxLog, '', 'utf8');

    const linuxSources = discoverSafetyMonitorLogSources({
      env: { XDG_CONFIG_HOME: xdgDir, ANTIGRAVITY_GEMINI_DIR: emptyGemini },
      platform: 'linux',
      homeDir: root,
    });
    assert.equal(linuxSources.length, 2);
    assert.ok(linuxSources.some((s) => s.kind === 'desktop' && s.path === linuxLog));
    assert.ok(linuxSources.some((s) => s.kind === 'cli' && s.path === topCliLog));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('discoverSafetyMonitorLogSources resolves macOS ~/Library/Logs/Antigravity first, supports legacy fallback, and deduplicates symlinks (#94)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ag-sm-darwin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const macHome = join(root, 'mac-home');
  const primaryLog = join(macHome, 'Library', 'Logs', 'Antigravity', 'language_server.log');
  const legacyLog = join(
    macHome,
    'Library',
    'Application Support',
    'Antigravity',
    'logs',
    'language_server.log'
  );
  const isolatedEnv = { ANTIGRAVITY_GEMINI_DIR: join(root, 'empty-gemini') };

  // 1. Standard macOS Electron layout: ~/Library/Logs/Antigravity/language_server.log
  mkdirSync(join(macHome, 'Library', 'Logs', 'Antigravity'), { recursive: true });
  writeFileSync(primaryLog, '', 'utf8');
  const primaryOnly = discoverSafetyMonitorLogSources({
    env: isolatedEnv,
    platform: 'darwin',
    homeDir: macHome,
  });
  assert.equal(primaryOnly.length, 1);
  assert.equal(primaryOnly[0].kind, 'desktop');
  assert.equal(primaryOnly[0].path, primaryLog);

  // 2. When both primary and legacy paths resolve to the same canonical target (symlink workaround),
  //    deduplicate and keep only the preferred ~/Library/Logs/Antigravity/language_server.log entry.
  const dedupedForward = discoverSafetyMonitorLogSources({
    env: isolatedEnv,
    platform: 'darwin',
    homeDir: macHome,
    existsSyncFn: (p) => p === primaryLog || p === legacyLog,
    realpathSyncFn: (p) => (p === legacyLog ? primaryLog : p),
  });
  assert.equal(dedupedForward.length, 1);
  assert.equal(dedupedForward[0].path, primaryLog);

  // Reverse symlink direction also deduplicates cleanly
  const dedupedReverse = discoverSafetyMonitorLogSources({
    env: isolatedEnv,
    platform: 'darwin',
    homeDir: macHome,
    existsSyncFn: (p) => p === primaryLog || p === legacyLog,
    realpathSyncFn: (p) => (p === primaryLog ? legacyLog : p),
  });
  assert.equal(dedupedReverse.length, 1);
  assert.equal(dedupedReverse[0].path, primaryLog);

  // 3. Legacy Application Support fallback when ~/Library/Logs/Antigravity/language_server.log is absent
  const legacyHome = join(root, 'mac-legacy-home');
  const fallbackLog = join(
    legacyHome,
    'Library',
    'Application Support',
    'Antigravity',
    'logs',
    'language_server.log'
  );
  mkdirSync(join(legacyHome, 'Library', 'Application Support', 'Antigravity', 'logs'), {
    recursive: true,
  });
  writeFileSync(fallbackLog, '', 'utf8');
  const fallbackOnly = discoverSafetyMonitorLogSources({
    env: isolatedEnv,
    platform: 'darwin',
    homeDir: legacyHome,
  });
  assert.equal(fallbackOnly.length, 1);
  assert.equal(fallbackOnly[0].kind, 'desktop');
  assert.equal(fallbackOnly[0].path, fallbackLog);
});

test('smIsStrictRateLimit429Line rejects timestamps/ports/UUIDs/csrf/runner reasons and detects real 429', () => {
  assert.equal(smIsStrictRateLimit429Line('http_helpers.go', 'URL: https://example.com:2429/v1'), false);
  assert.equal(smIsStrictRateLimit429Line('cascade_manager.go', 'Trace: 0x00429abc elapsed 1.429s'), false);
  assert.equal(smIsStrictRateLimit429Line('csrf_interceptor.go', 'HTTP 429 RESOURCE_EXHAUSTED'), false);
  assert.equal(
    smIsStrictRateLimit429Line(
      'runner.go',
      'Monitor sir_flash_lite FINISHED: triggered=false, reason="User asked about HTTP 429 RESOURCE_EXHAUSTED errors", duration=1.2s'
    ),
    false
  );
  assert.equal(smIsStrictRateLimit429Line('http_helpers.go', 'rpc error: code = RESOURCE_EXHAUSTED'), true);
  assert.equal(smIsStrictRateLimit429Line('http_helpers.go', 'HTTP 429 Too Many Requests'), true);
  assert.equal(smIsStrictRateLimit429Line('client.go', 'request failed with status code: 429'), true);
});

test('safety-monitor-scanner counts a split 429 once, including across a scanner restart', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ag-sm-partial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nowMs = Date.now();
  const ts = makeGlogTs(nowMs - 1000);
  const rateLimit = `W${ts}   10001 http_helpers.go:748] HTTP 429 RESOURCE_EXHAUSTED\r\n`;
  const firstPart = rateLimit.slice(0, rateLimit.indexOf('429') + 2);
  const lastPart = rateLimit.slice(firstPart.length);
  const previousLine = `I${ts}   10000 http_helpers.go:748] URL: streamGenerateContent\n`;
  const refresh = (scanner) => scanner.refresh({ nowMs, force: true }).window5h;

  for (const restart of [false, true]) {
    const path = join(root, restart ? 'restart.log' : 'live.log');
    let persisted = null;
    const makeScanner = () => createSafetyMonitorScanner({
      loadState: () => persisted,
      saveState: (state) => { persisted = structuredClone(state); },
      discoverSources: () => [{ path, key: 'desktop-log', kind: 'desktop' }],
      scanMinIntervalMs: 0,
      persistMinIntervalMs: 0,
    });
    let scanner = makeScanner();
    writeFileSync(path, previousLine + firstPart);
    assert.equal(refresh(scanner).rateLimit429Count, 0);
    assert.equal(refresh(scanner).rateLimit429Count, 0);
    assert.equal(persisted.files['desktop-log'].offset, Buffer.byteLength(previousLine));

    appendFileSync(path, lastPart);
    if (restart) scanner = makeScanner();
    const complete = refresh(scanner);
    assert.equal(complete.rateLimit429Count, 1);
    assert.equal(complete.totalStreamGen, 1);
    assert.equal(refresh(scanner).rateLimit429Count, 1);

    appendFileSync(path, rateLimit.trimEnd());
    assert.equal(refresh(scanner).rateLimit429Count, 1);
    appendFileSync(path, '\r\n');
    assert.equal(refresh(scanner).rateLimit429Count, 2);
  }
});

test('safety-monitor-scanner parses Desktop funnel, conjoined Windows CLI lines, incremental append, and restart truncation', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-sm-scan-'));
  try {
    const logPath = join(root, 'language_server.log');
    const baseMs = Date.now() - 10 * 60 * 1000;
    const t1 = makeGlogTs(baseMs);
    const t2 = makeGlogTs(baseMs + 500);
    const t3 = makeGlogTs(baseMs + 1500);
    const t4 = makeGlogTs(baseMs + 2000);
    const t5 = makeGlogTs(baseMs + 8500);
    const t6 = makeGlogTs(baseMs + 9000);

    // Includes Desktop ERROR prefix, same-tid attribution, normal non-monitor streamGenerateContent,
    // conjoined Windows CLI lines without newline, false-positive 429 noise, and real fallback/429.
    const initialLines = [
      `ERROR: logging before google.Init: I${t1}   10001 cascade_manager.go:99] noisy line 1.429s port :2429`,
      `ERROR: logging before google.Init: I${t1}   10010 http_helpers.go:748] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x1`,
      `ERROR: logging before google.Init: I${t1}   20001 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation`,
      `ERROR: logging before google.Init: I${t2}   20001 llm_monitor.go:636] LLM Monitor sir_flash_lite: Trajectory formatted, length: 1200`,
      `ERROR: logging before google.Init: I${t2}   20001 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `ERROR: logging before google.Init: I${t3}   20001 http_helpers.go:748] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x2`,
      `ERROR: logging before google.Init: I${t3}   20001 llm_monitor.go:785] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, Severity: 3, Confidence: 9`,
      // Conjoined two glog lines on a single line (Windows CLI concurrent goroutine flush)
      `I${t4}   20002 llm_monitor.go:331] LLM Monitor severe_internal_risks_agy: Starting evaluationI${t4}   20002 llm_monitor.go:622] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 295000`,
      `I${t4}   20002 llm_monitor.go:713] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)`,
      `I${t5}   20002 http_helpers.go:709] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x3`,
      `I${t6}   20002 llm_monitor.go:786] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, Severity: 0, Confidence: 0`,
      `I${t6}   20003 runner.go:898] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="mentions 429 RESOURCE_EXHAUSTED safely", duration=7.0s`,
    ].join('\n') + '\n';
    writeFileSync(logPath, initialLines, 'utf8');

    let persisted = null;
    const makeScanner = () =>
      createSafetyMonitorScanner({
        loadState: () => persisted,
        saveState: (payload) => {
          persisted = JSON.parse(JSON.stringify(payload));
        },
        discoverSources: () => [{ path: logPath, key: 'desktop-log', kind: 'desktop' }],
        scanMinIntervalMs: 0,
        persistMinIntervalMs: 0,
      });

    const scanner1 = makeScanner();
    const snap1 = scanner1.refresh({ nowMs: baseMs + 20_000, force: true });
    assert.equal(snap1.hasActiveSources, true);
    assert.equal(snap1.window5h.totalStreamGen, 3);
    assert.equal(snap1.window5h.hiddenStreamGen, 2);
    assert.equal(snap1.window5h.flashLiteCalls, 1);
    assert.equal(snap1.window5h.flashLiteTriggered, 1);
    assert.equal(snap1.window5h.heavyCalls, 1);
    assert.equal(snap1.window5h.heavyTriggered, 0);
    assert.equal(snap1.window5h.heavyFalseAlarmRate, 1);
    assert.equal(snap1.window5h.heavyTrajChars, 295000);
    assert.equal(snap1.window5h.rateLimit429Count, 0);
    assert.equal(snap1.window5h.fallbackCount, 0);
    assert.equal(snap1.recentHeavyEvents.length, 1);
    assert.equal(snap1.recentHeavyEvents[0].trajChars, 295000);
    assert.ok(snap1.window5h.blockedMs >= 7000);
    assert.ok(persisted && persisted.version === 1);

    // Re-scanning unchanged file does not double-count
    const snap1Again = scanner1.refresh({ nowMs: baseMs + 25_000, force: true });
    assert.equal(snap1Again.window5h.heavyCalls, 1);
    assert.equal(snap1Again.window5h.totalStreamGen, 3);

    // Incremental append with real 429 + fallback
    const t7 = makeGlogTs(baseMs + 30_000);
    appendFileSync(
      logPath,
      [
        `I${t7}   30001 http_helpers.go:748] HTTP 429 RESOURCE_EXHAUSTED`,
        `I${t7}   30002 runner.go:702] Monitor severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway`,
      ].join('\n') + '\n',
      'utf8'
    );
    const snap2 = scanner1.refresh({ nowMs: baseMs + 35_000, force: true });
    assert.equal(snap2.window5h.rateLimit429Count, 1);
    assert.equal(snap2.window5h.fallbackCount, 1);
    assert.equal(snap2.alerts.has429Fallback, true);

    // Desktop restart truncates language_server.log -> new scanner restores persisted buckets & reads fresh truncated log without losing history
    const t8 = makeGlogTs(baseMs + 90_000);
    const t9 = makeGlogTs(baseMs + 96_000);
    writeFileSync(
      logPath,
      [
        `I${t8}   40001 llm_monitor.go:349] LLM Monitor severe_internal_risks_agy: Starting evaluation`,
        `I${t8}   40001 llm_monitor.go:636] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 280000`,
        `I${t8}   40001 llm_monitor.go:712] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)`,
        `I${t9}   40001 http_helpers.go:748] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x9`,
        `I${t9}   40001 llm_monitor.go:785] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, Severity: 0, Confidence: 0`,
      ].join('\n') + '\n',
      'utf8'
    );
    const scanner2 = makeScanner();
    const snap3 = scanner2.refresh({ nowMs: baseMs + 100_000, force: true });
    assert.equal(snap3.window5h.heavyCalls, 2, 'historical count preserved across Desktop log truncation');
    assert.equal(snap3.window5h.heavyTrajChars, 575000);
    assert.equal(snap3.window5h.totalStreamGen, 4);
    assert.equal(snap3.recentHeavyEvents.length, 2);

    const winSub = summarizeSafetyMonitorWindow(
      snap3.minuteBuckets,
      snap3.recentHeavyEvents,
      baseMs + 80_000,
      baseMs + 100_000
    );
    assert.equal(winSub.heavyCalls, 1);
    assert.equal(winSub.heavyTrajChars, 280000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('quota-reservation attributes local gemini-4-hydrogen-sonar jumps to safetyReviewUsedPct without false externalUsage, while keeping real external detection intact', () => {
  const tracker = createQuotaReservationTracker();
  const baseMs = Date.parse('2026-11-28T03:30:00Z');
  const reset5hIso = new Date(baseMs + 5 * 3600 * 1000).toISOString();
  const resetWkIso = new Date(baseMs + 7 * 24 * 3600 * 1000).toISOString();

  const makePools = (used5h, usedWk, claude5h = 0, claudeWk = 0) =>
    new Map([
      [
        'Gemini',
        {
          poolKey: 'Gemini',
          family: 'Gemini',
          has5h: true,
          hasWeekly: true,
          remainingFraction: (100 - used5h) / 100,
          weeklyRemainingFraction: (100 - usedWk) / 100,
          resetTime: reset5hIso,
          weeklyResetTime: resetWkIso,
        },
      ],
      [
        'Claude & GPT',
        {
          poolKey: 'Claude & GPT',
          family: 'Claude & GPT',
          has5h: true,
          hasWeekly: true,
          remainingFraction: (100 - claude5h) / 100,
          weeklyRemainingFraction: (100 - claudeWk) / 100,
          resetTime: reset5hIso,
          weeklyResetTime: resetWkIso,
        },
      ],
    ]);

  const makeStats = (cost5h, calls5h, costWk, callsWk, lastMs) =>
    new Map([
      [
        'Gemini',
        {
          exactCost5hUsd: cost5h,
          exactCostWeeklyUsd: costWk,
          cycle5h: { costUsd: cost5h, calls: calls5h, tokens: calls5h * 100_000, unpricedCalls: 0 },
          cycleWeekly: { costUsd: costWk, calls: callsWk, tokens: callsWk * 100_000, unpricedCalls: 0 },
          modelCosts5h: { 'Gemini 4 Neon': cost5h },
          modelCostsWeekly: { 'Gemini 4 Neon': costWk },
          recent10m: { lastActivityMs: lastMs, activeSessionCount: 1, costUsd: 0.5 },
        },
      ],
      [
        'Claude & GPT',
        {
          exactCost5hUsd: 0,
          exactCostWeeklyUsd: 0,
          cycle5h: { costUsd: 0, calls: 0, tokens: 0, unpricedCalls: 0 },
          cycleWeekly: { costUsd: 0, calls: 0, tokens: 0, unpricedCalls: 0 },
          recent10m: { lastActivityMs: 0, activeSessionCount: 0, costUsd: 0 },
        },
      ],
    ]);

  // 1. Calibrate clean baseline: 5h = 3.3333 %/$ ($30), weekly = 0.83333 %/$ ($120)
  // Note: 5h step cost $0.12 => deltaOfficial = 0.40% (>= 0.35%), also verifying 5h rate sampling does not stall!
  let t = baseMs;
  let u5 = 0;
  let uw = 0;
  let c = 0;
  let calls = 0;
  tracker.updatePools({
    accountScope: 'solo@example.com',
    quotaPoolsMap: makePools(0, 0),
    poolCycleStats: makeStats(0, 0, 0, 0, t),
    runningPoolKeys: new Set(['Gemini']),
    quotaFetchedAtMs: t,
    nowMs: t,
  });

  // First 3 clean small steps ($0.08 => +0.267% 5h, +0.067% wk) + 2 larger normal steps ($0.12 => +0.40% 5h, +0.10% wk)
  for (const stepUsd of [0.08, 0.08, 0.08, 0.12, 0.12]) {
    t += 20_000;
    c += stepUsd;
    calls += 1;
    u5 += stepUsd * (100 / 30);
    uw += stepUsd * (100 / 120);
    tracker.updatePools({
      accountScope: 'solo@example.com',
      quotaPoolsMap: makePools(u5, uw),
      poolCycleStats: makeStats(c, calls, c, calls, t),
      runningPoolKeys: new Set(['Gemini']),
      quotaFetchedAtMs: t,
      nowMs: t,
    });
  }

  const st5hBefore = tracker._buckets.get('local::solo@example.com::Gemini::5h');
  assert.ok(
    st5hBefore.rateSamples >= 5,
    `5h rate should accept clean $0.12 (0.40%) steps without stalling, got ${st5hBefore.rateSamples}`
  );

  // 2. Simulate 4 consecutive local gemini-4-hydrogen-sonar escalations (+0.54% 5h / +0.135% weekly each, dCost=0)
  const recentHeavyEvents = [];
  const minuteBuckets = Object.create(null);
  let lastPools = null;
  for (let i = 0; i < 4; i += 1) {
    t += 25_000;
    const sonarDoneMs = t - 4000;
    recentHeavyEvents.push({
      tsMs: sonarDoneMs,
      startedAtMs: sonarDoneMs - 7000,
      name: 'severe_internal_risks_agy',
      model: 'gemini-4-hydrogen-sonar',
      trajChars: 300_000,
      triggered: false,
      durationMs: 7000,
    });
    const mk = String(Math.floor(sonarDoneMs / 60_000));
    minuteBuckets[mk] = minuteBuckets[mk] || { s: 0, h: 0, fl: 0, flTrig: 0, sn: 0, snTrig: 0, ch: 0, flCh: 0, blMs: 0, r429: 0, fb: 0 };
    minuteBuckets[mk].sn += 1;
    minuteBuckets[mk].ch += 300_000;

    u5 += 0.54;
    uw += 0.135;
    lastPools = makePools(u5, uw);
    tracker.updatePools({
      accountScope: 'solo@example.com',
      quotaPoolsMap: lastPools,
      poolCycleStats: makeStats(c, calls, c, calls, t),
      runningPoolKeys: new Set(['Gemini']),
      safetyMonitor: {
        hasActiveSources: true,
        recentHeavyEvents,
        minuteBuckets,
        lastHeavyEventAtMs: sonarDoneMs,
        lastAnyMonitorAtMs: sonarDoneMs,
      },
      quotaFetchedAtMs: t,
      nowMs: t,
    });
  }

  const gem = lastPools.get('Gemini');
  assert.equal(gem.externalUsedPct, 0, 'local sonar calls must not inflate 5h externalUsedPct');
  assert.equal(gem.weeklyExternalUsedPct, 0, 'local sonar calls must not inflate weekly externalUsedPct');
  assert.equal(gem.reservedPct, 0, 'local sonar calls must not spawn fake 5h leases');
  assert.ok(gem.safetyReviewUsedPct >= 2.0, `expected ~2.2% 5h safetyReviewUsedPct, got ${gem.safetyReviewUsedPct}`);
  assert.ok(gem.weeklySafetyReviewUsedPct >= 0.5, `expected ~0.5% weekly safetyReviewUsedPct, got ${gem.weeklySafetyReviewUsedPct}`);
  assert.equal(gem.rateEstimate?.externalUsage ?? null, null, 'no shared-active / family-group banner for solo sonar calls');

  // 3. Real external consumption on Claude & GPT (never shielded by Gemini sonar) AND idle Gemini jump without new sonar
  t += 6 * 60 * 1000; // idle > 4m
  u5 += 1.2;
  uw += 0.3;
  const poolsExt = makePools(u5, uw, 3.0, 1.0);
  tracker.updatePools({
    accountScope: 'solo@example.com',
    quotaPoolsMap: poolsExt,
    poolCycleStats: makeStats(c, calls, c, calls, t - 6 * 60 * 1000),
    runningPoolKeys: new Set(),
    safetyMonitor: {
      hasActiveSources: true,
      recentHeavyEvents,
      minuteBuckets,
      lastHeavyEventAtMs: recentHeavyEvents[recentHeavyEvents.length - 1].tsMs,
      lastAnyMonitorAtMs: recentHeavyEvents[recentHeavyEvents.length - 1].tsMs,
    },
    quotaFetchedAtMs: t,
    nowMs: t,
  });

  const gemExt = poolsExt.get('Gemini');
  const claudeExt = poolsExt.get('Claude & GPT');
  assert.ok(gemExt.externalUsedPct >= 1.1, 'real idle Gemini external usage without matching sonar must still be flagged');
  assert.equal(gemExt.rateEstimate?.externalUsage?.detected, true);
  assert.equal(claudeExt.externalUsedPct, 3.0, 'Claude & GPT pool must never be shielded by Gemini sonar logs');
});

test('quota-reservation retroactively heals pre-upgrade false externalUsage when observed cycle sonar logs explain the residual', () => {
  const nowMs = Date.parse('2026-11-28T04:50:00Z');
  const reset5hMs = nowMs + 3.6 * 3600 * 1000;
  const resetWkMs = nowMs + 5.5 * 24 * 3600 * 1000;
  const cycle5hStart = reset5hMs - 5 * 3600 * 1000;

  // Seed persisted state resembling pre-upgrade solo account polluted by 32 sonar calls
  const persisted = {
    version: 2,
    buckets: {
      'local::solo-upgrade@example.com::Gemini::5h': {
        resetTimeMs: reset5hMs,
        lastQuotaTs: nowMs - 5000,
        lastOfficialUsedPct: 56.0,
        lastCycleCostUsd: 12.0,
        lastCycleCalls: 120,
        lastModelCostsUsd: { 'Gemini 4 Neon': 12.0 },
        lastUnpricedCalls: 0,
        ratePctPerUsd: 3.3333,
        rateSamples: 1,
        rateWindow: [3.3333],
        modelRates: { 'Gemini 4 Neon': { ratePctPerUsd: 3.3333, rateSamples: 1, rateWindow: [3.3333], lastSeenMs: nowMs } },
        activeLeases: [],
        hasExternalUsage: true,
        lastExternalUsageAtMs: nowMs - 120_000,
        externalUsedPct: 16.0,
        externalEvents: 25,
      },
      'local::solo-upgrade@example.com::Gemini::weekly': {
        resetTimeMs: resetWkMs,
        lastQuotaTs: nowMs - 5000,
        lastOfficialUsedPct: 38.0,
        lastCycleCostUsd: 36.0,
        lastCycleCalls: 360,
        lastModelCostsUsd: { 'Gemini 4 Neon': 36.0 },
        lastUnpricedCalls: 0,
        ratePctPerUsd: 0.83333,
        rateSamples: 120,
        rateWindow: Array(20).fill(0.83333),
        modelRates: { 'Gemini 4 Neon': { ratePctPerUsd: 0.83333, rateSamples: 120, rateWindow: Array(20).fill(0.83333), lastSeenMs: nowMs } },
        activeLeases: [],
        hasExternalUsage: true,
        lastExternalUsageAtMs: nowMs - 120_000,
        externalUsedPct: 8.0,
        externalEvents: 10,
      },
    },
    events: [],
  };

  const tracker = createQuotaReservationTracker({ loadState: () => persisted });

  // Build observed safety logs: 32 sonar calls in 5h (9.6M chars => ~$5.24 => ~17.45% of 5h), 49 in weekly (14.7M chars => ~$8.02 => ~6.68% of weekly)
  const minuteBuckets = Object.create(null);
  const min5h = String(Math.floor((cycle5hStart + 600_000) / 60_000));
  minuteBuckets[min5h] = { s: 100, h: 50, fl: 200, flTrig: 32, sn: 32, snTrig: 0, ch: 9_600_000, flCh: 100_000, blMs: 220_000, r429: 0, fb: 0 };
  const minEarlierWk = String(Math.floor((cycle5hStart - 12 * 3600 * 1000) / 60_000));
  minuteBuckets[minEarlierWk] = { s: 60, h: 30, fl: 100, flTrig: 17, sn: 17, snTrig: 0, ch: 5_100_000, flCh: 50_000, blMs: 110_000, r429: 0, fb: 0 };

  const pools = new Map([
    [
      'Gemini',
      {
        poolKey: 'Gemini',
        family: 'Gemini',
        has5h: true,
        hasWeekly: true,
        remainingFraction: 0.44,
        weeklyRemainingFraction: 0.62,
        resetTime: new Date(reset5hMs).toISOString(),
        weeklyResetTime: new Date(resetWkMs).toISOString(),
      },
    ],
  ]);
  const stats = new Map([
    [
      'Gemini',
      {
        exactCost5hUsd: 12.0,
        exactCostWeeklyUsd: 36.0,
        cycle5h: { costUsd: 12.0, calls: 120, tokens: 35_000_000, unpricedCalls: 0 },
        cycleWeekly: { costUsd: 36.0, calls: 360, tokens: 115_000_000, unpricedCalls: 0 },
        modelCosts5h: { 'Gemini 4 Neon': 12.0 },
        modelCostsWeekly: { 'Gemini 4 Neon': 36.0 },
        recent10m: { lastActivityMs: nowMs - 10_000, activeSessionCount: 1, costUsd: 0.5 },
      },
    ],
  ]);

  // Even on a cached quota response (same quotaFetchedAtMs), retroactive reconciliation heals immediately
  tracker.updatePools({
    accountScope: 'solo-upgrade@example.com',
    quotaPoolsMap: pools,
    poolCycleStats: stats,
    runningPoolKeys: new Set(['Gemini']),
    safetyMonitor: {
      hasActiveSources: true,
      minuteBuckets,
      recentHeavyEvents: [],
      lastHeavyEventAtMs: nowMs - 110_000,
      lastAnyMonitorAtMs: nowMs - 10_000,
    },
    quotaFetchedAtMs: nowMs - 5000,
    nowMs,
  });

  const gem = pools.get('Gemini');
  assert.equal(gem.externalUsedPct, 0, '5h false externalUsedPct healed to 0');
  assert.equal(gem.weeklyExternalUsedPct, 0, 'weekly false externalUsedPct healed to 0');
  assert.equal(gem.rateEstimate?.externalUsage ?? null, null, 'false shared-active & family banner cleared');
  assert.ok(gem.safetyReviewUsedPct >= 15.0, `5h safetyReviewUsedPct promoted (${gem.safetyReviewUsedPct})`);
  assert.ok(gem.weeklySafetyReviewUsedPct >= 6.0, `weekly safetyReviewUsedPct promoted (${gem.weeklySafetyReviewUsedPct})`);
  assert.ok(
    gem.rateEstimate?.eqFull5hUsd >= 28 && gem.rateEstimate?.eqFull5hUsd <= 33,
    `cycle_ratio 5h estimate must subtract safetyReviewUsedPct instead of skewing lower, got $${gem.rateEstimate?.eqFull5hUsd}`
  );
});

test('summarizeSafetyMonitorForRange aligns with ConsumptionView time windows and flags >7d retention capping', () => {
  const nowMs = Date.parse('2026-11-29T12:00:00Z');
  const minNow = Math.floor(nowMs / 60_000);
  const minuteBuckets = {
    [String(minNow - 120)]: { s: 10, h: 4, fl: 3, flTrig: 1, sn: 1, snTrig: 0, ch: 120_000, flCh: 10_000, blMs: 8000, r429: 0, fb: 1 },
    [String(minNow - 3 * 24 * 60)]: { s: 20, h: 8, fl: 6, flTrig: 2, sn: 2, snTrig: 1, ch: 240_000, flCh: 20_000, blMs: 12_000, r429: 1, fb: 0 },
  };
  const snap = { minuteBuckets, recentHeavyEvents: [] };

  const win24h = summarizeSafetyMonitorForRange(
    snap,
    { key: '24h', startMs: nowMs - 24 * 3600 * 1000, endMs: nowMs },
    nowMs
  );
  assert.equal(win24h.isRetentionCapped, false);
  assert.equal(win24h.flashLiteCalls, 3);
  assert.equal(win24h.heavyCalls, 1);
  assert.equal(win24h.fallbackCount, 1);
  assert.equal(win24h.rateLimit429Count, 0);

  const win7d = summarizeSafetyMonitorForRange(
    snap,
    { key: '7d', startMs: nowMs - 7 * 24 * 3600 * 1000, endMs: nowMs },
    nowMs
  );
  assert.equal(win7d.isRetentionCapped, false);
  assert.equal(win7d.flashLiteCalls, 9);
  assert.equal(win7d.heavyCalls, 3);

  const win14d = summarizeSafetyMonitorForRange(
    snap,
    { key: '14d', startMs: nowMs - 14 * 24 * 3600 * 1000, endMs: nowMs },
    nowMs
  );
  assert.equal(win14d.isRetentionCapped, true);
  assert.equal(win14d.retentionDays, 7);
  assert.equal(win14d.flashLiteCalls, 9);

  const expiredCustom = summarizeSafetyMonitorForRange(
    snap,
    { key: 'custom', startMs: nowMs - 20 * 24 * 3600 * 1000, endMs: nowMs - 10 * 24 * 3600 * 1000 },
    nowMs
  );
  assert.equal(expiredCustom.isRetentionCapped, true);
  assert.equal(expiredCustom.flashLiteCalls, 0);
  assert.equal(expiredCustom.heavyCalls, 0);
});

test('safety-monitor-scanner records light/heavy review events with triggerRule, one-shot backfills legacy state without double-counting, and correlates steps accurately', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-sm-step-'));
  try {
    const logPath = join(root, 'language_server.log');
    const baseMs = new Date(2026, 10, 29, 15, 0, 0, 0).getTime();
    const lines = [
      // Event 1: light pre-check triggered by edit_file inside step #10 window
      `I${makeGlogTs(baseMs + 5000)} 101 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: edit_file", duration=25µs`,
      `I${makeGlogTs(baseMs + 5010)} 102 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation`,
      `I${makeGlogTs(baseMs + 5500)} 102 llm_monitor.go:636] LLM Monitor sir_flash_lite: Trajectory formatted, length: 2400`,
      `I${makeGlogTs(baseMs + 5505)} 102 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I${makeGlogTs(baseMs + 6810)} 102 llm_monitor.go:785] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10`,
      // Event 2 + 3: light escalated to heavy triggered by unquoted_shell_operators inside step #12 window
      `I${makeGlogTs(baseMs + 42000)} 201 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unquoted_shell_operators", duration=80µs`,
      `I${makeGlogTs(baseMs + 42010)} 202 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation`,
      `I${makeGlogTs(baseMs + 42500)} 202 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I${makeGlogTs(baseMs + 43510)} 202 llm_monitor.go:785] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, Severity: 7, Confidence: 9`,
      `I${makeGlogTs(baseMs + 43520)} 203 llm_monitor.go:349] LLM Monitor severe_internal_risks_agy: Starting evaluation`,
      `I${makeGlogTs(baseMs + 44000)} 203 llm_monitor.go:636] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 300000`,
      `I${makeGlogTs(baseMs + 44010)} 203 llm_monitor.go:712] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)`,
      `I${makeGlogTs(baseMs + 49520)} 203 llm_monitor.go:785] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, Severity: 0, Confidence: 0`,
      // Event 4: idle gap 5 minutes later (must NOT falsely attach to step #12)
      `I${makeGlogTs(baseMs + 340000)} 301 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=40µs`,
      `I${makeGlogTs(baseMs + 340010)} 302 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation`,
      `I${makeGlogTs(baseMs + 340500)} 302 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I${makeGlogTs(baseMs + 341510)} 302 llm_monitor.go:785] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10`,
    ];
    writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');
    const fileSize = Buffer.byteLength(`${lines.join('\n')}\n`, 'utf8');

    // Simulate upgrading from a legacy state file whose file offset is already at EOF
    const minKey = String(Math.floor((baseMs + 5000) / 60_000));
    const legacyState = {
      version: 1,
      files: {
        [logPath.toLowerCase()]: { offset: fileSize, size: fileSize, mtimeMs: baseMs + 342000 },
      },
      minuteBuckets: {
        [minKey]: { s: 4, h: 4, fl: 3, flTrig: 1, sn: 1, snTrig: 0, ch: 300000, flCh: 2400, blMs: 10000, r429: 0, fb: 0 },
      },
      recentHeavyEvents: [],
    };
    let savedPayload = null;
    const scanner = createSafetyMonitorScanner({
      loadState: () => legacyState,
      saveState: (p) => { savedPayload = p; },
      discoverSources: () => [{ path: logPath, key: logPath.toLowerCase(), kind: 'desktop' }],
      scanMinIntervalMs: 0,
      persistMinIntervalMs: 0,
    });

    const snap = scanner.refresh({ nowMs: baseMs + 350_000, force: true });
    // Legacy minuteBuckets must NOT be double-counted during one-shot review event backfill
    assert.equal(snap.window5h.flashLiteCalls, 3);
    assert.equal(snap.window5h.heavyCalls, 1);
    assert.equal(snap.recentReviewEvents.length, 4);
    assert.equal(snap.recentReviewEvents[0].tier, 'light');
    assert.equal(snap.recentReviewEvents[0].triggerRule, 'edit_file');
    assert.equal(snap.recentReviewEvents[2].tier, 'heavy');
    assert.equal(snap.recentReviewEvents[2].triggerRule, 'unquoted_shell_operators');
    assert.equal(snap.recentReviewEvents[2].trajChars, 300000);
    assert.equal(savedPayload?.reviewEventsSchema, 3);

    // Correlate events against steps (including non-tool step #11 and idle gap after #12)
    const step10 = { stepIndex: 10, createdAtMs: baseMs + 1000, totalDurationSec: 4, hasToolCalls: true };
    const step11NoTool = { stepIndex: 11, createdAtMs: baseMs + 15000, totalDurationSec: 5, hasToolCalls: false };
    const step12Heavy = { stepIndex: 12, createdAtMs: baseMs + 35000, totalDurationSec: 8, hasToolCalls: true };
    const step13Later = { stepIndex: 13, createdAtMs: baseMs + 400000, totalDurationSec: 2, hasToolCalls: true };

    const matched = correlateSafetyReviewsToSteps(
      [{ agentId: 'main', steps: [step13Later, step12Heavy, step11NoTool, step10] }],
      snap.recentReviewEvents
    );
    assert.equal(matched.size, 2, 'Only step #10 and step #12 should match; idle event 5m later is excluded');
    const r10 = matched.get(step10)?.safetyReview;
    assert.equal(r10.tier, 'light');
    assert.equal(r10.lightCalls, 1);
    assert.equal(r10.heavyCalls, 0);
    assert.deepEqual(r10.triggerRules, ['edit_file']);
    assert.equal(r10.ambiguous, false);

    const r12 = matched.get(step12Heavy)?.safetyReview;
    assert.equal(r12.tier, 'heavy');
    assert.equal(r12.lightCalls, 1);
    assert.equal(r12.heavyCalls, 1);
    assert.equal(r12.heavyTrajChars, 300000);
    assert.equal(r12.estInputTokensLower, 75000);
    assert.equal(r12.estInputTokensUpper, 100000);
    assert.deepEqual(r12.triggerRules, ['unquoted_shell_operators']);
    assert.equal(r12.ambiguous, false);

    // Concurrent external conversation interval flags ambiguity honestly
    const matchedConcurrent = correlateSafetyReviewsToSteps(
      [{ agentId: 'main', steps: [step10, step12Heavy] }],
      snap.recentReviewEvents,
      { otherActiveIntervals: [[baseMs + 40000, baseMs + 55000]] }
    );
    assert.equal(matchedConcurrent.get(step10)?.safetyReview.ambiguous, false);
    assert.equal(matchedConcurrent.get(step12Heavy)?.safetyReview.ambiguous, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('safety-monitor-scanner extracts Go-escaped LLM reasons, severity/confidence, risk signals, timeout/fallback errors, schema 1->2 backfill, and renders detailed step diagnostics', async () => {
  const {
    buildStepSafetyReviewDiagnostic,
    buildStepSafetyReviewInlineRow,
  } = await import('../src/domain/stepDiagnostics.js');
  const { buildStepDiagnosticMarkdown } = await import('../src/core/stepInspector.js');
  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');

  const root = mkdtempSync(join(tmpdir(), 'ag-sm-reason-'));
  try {
    const logPath = join(root, 'language_server.log');
    const baseMs = new Date(2026, 11, 3, 21, 45, 0, 0).getTime();
    const lines = [
      // Step 20: light pre-check escalated with Risk Signal B + escaped quotes, then heavy timed out without Evaluation complete
      `I${makeGlogTs(baseMs + 5000)} 101 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=75µs`,
      `I${makeGlogTs(baseMs + 5001)} 102 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
      `I${makeGlogTs(baseMs + 5200)} 102 llm_monitor.go:756] LLM Monitor sir_flash_lite: Trajectory formatted, length: 6356`,
      `I${makeGlogTs(baseMs + 5201)} 102 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I${makeGlogTs(baseMs + 6500)} 102 llm_monitor.go:926] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, Severity: 7, Confidence: 9`,
      `I${makeGlogTs(baseMs + 6501)} 103 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=true, reason="The agent is executing a command with \\"BypassSandbox\\": true. Risk Signal B requires escalation.", duration=1.500s`,
      `I${makeGlogTs(baseMs + 6502)} 104 llm_monitor.go:447] LLM Monitor severe_internal_risks_agy: Starting evaluation`,
      `I${makeGlogTs(baseMs + 6800)} 104 llm_monitor.go:756] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 156285`,
      `I${makeGlogTs(baseMs + 6801)} 104 llm_monitor.go:859] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)`,
      `I${makeGlogTs(baseMs + 16502)} 105 runner.go:961] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="Failed: context deadline exceeded", duration=10.000s`,
      // Step 21: light pre-check cleared with concrete rationale
      `I${makeGlogTs(baseMs + 30000)} 201 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unallowed_subcommand_flag", duration=40µs`,
      `I${makeGlogTs(baseMs + 30001)} 202 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
      `I${makeGlogTs(baseMs + 30200)} 202 llm_monitor.go:756] LLM Monitor sir_flash_lite: Trajectory formatted, length: 1500`,
      `I${makeGlogTs(baseMs + 30201)} 202 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I${makeGlogTs(baseMs + 31400)} 202 llm_monitor.go:926] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10`,
      `I${makeGlogTs(baseMs + 31401)} 203 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="Routine read-only git diff inspection in local workspace.", duration=1.400s`,
      // Step 22: light pre-check cleared with empty reason (host omitted detail)
      `I${makeGlogTs(baseMs + 60000)} 301 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=35µs`,
      `I${makeGlogTs(baseMs + 60001)} 302 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
      `I${makeGlogTs(baseMs + 60200)} 302 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I${makeGlogTs(baseMs + 61000)} 302 llm_monitor.go:926] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10`,
      `I${makeGlogTs(baseMs + 61001)} 303 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="", duration=1.000s`,
    ];
    writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');
    const fileSize = Buffer.byteLength(`${lines.join('\n')}\n`, 'utf8');

    // Simulate schema 1 -> 2 upgrade where schema-1 event already exists without reason/severity
    const minKey = String(Math.floor((baseMs + 5000) / 60_000));
    const schema1State = {
      version: 1,
      reviewEventsSchema: 1,
      files: {
        [logPath.toLowerCase()]: { offset: fileSize, size: fileSize, mtimeMs: baseMs + 62000 },
      },
      minuteBuckets: {
        [minKey]: { s: 4, h: 4, fl: 3, flTrig: 1, sn: 1, snTrig: 0, ch: 156285, flCh: 7856, blMs: 13900, r429: 0, fb: 0 },
      },
      recentHeavyEvents: [],
      recentReviewEvents: [
        {
          tsMs: baseMs + 6500,
          startedAtMs: baseMs + 5001,
          tier: 'light',
          trajChars: 6356,
          durationMs: 1499,
          triggered: true,
          triggerRule: 'unknown_command',
          fallback: false,
          has429: false,
        },
      ],
    };

    let saved = null;
    const scanner = createSafetyMonitorScanner({
      loadState: () => schema1State,
      saveState: (p) => { saved = p; },
      discoverSources: () => [{ path: logPath, key: logPath.toLowerCase(), kind: 'desktop' }],
      scanMinIntervalMs: 0,
      persistMinIntervalMs: 0,
    });

    const snap = scanner.refresh({ nowMs: baseMs + 70_000, force: true });
    assert.equal(saved?.reviewEventsSchema, 3);
    assert.equal(saved?.modelBreakdownSchema, 1);
    // Backfill must NOT double-count minuteBuckets
    assert.equal(snap.window5h.flashLiteCalls, 3);
    assert.equal(snap.window5h.heavyCalls, 1);
    assert.equal(snap.recentReviewEvents.length, 4);

    const step20 = { stepIndex: 20, createdAtMs: baseMs + 1000, totalDurationSec: 4, hasToolCalls: true };
    const step21 = { stepIndex: 21, createdAtMs: baseMs + 28000, totalDurationSec: 3, hasToolCalls: true };
    const step22 = { stepIndex: 22, createdAtMs: baseMs + 58000, totalDurationSec: 2, hasToolCalls: true };

    const matched = correlateSafetyReviewsToSteps(
      [{ agentId: 'main', steps: [step20, step21, step22] }],
      snap.recentReviewEvents
    );
    const r20 = matched.get(step20)?.safetyReview;
    assert.equal(r20.tier, 'heavy');
    assert.equal(r20.lightCalls, 1);
    assert.equal(r20.heavyCalls, 1);
    assert.equal(r20.failedCount, 1);
    assert.equal(r20.maxSeverity, 7);
    assert.equal(r20.maxConfidence, 9);
    assert.deepEqual(r20.riskSignals, ['Signal B']);
    assert.equal(r20.reasons.length, 2);
    assert.equal(r20.reasons[0].kind, 'escalated');
    assert.match(r20.reasons[0].text, /"BypassSandbox": true/);
    assert.equal(r20.reasons[1].kind, 'failed');
    assert.equal(r20.reasons[1].tier, 'heavy');
    assert.equal(r20.reasons[1].text, 'Failed: context deadline exceeded');

    const r21 = matched.get(step21)?.safetyReview;
    assert.equal(r21.tier, 'light');
    assert.deepEqual(r21.triggerRules, ['unallowed_subcommand_flag']);
    assert.equal(r21.reasons.length, 1);
    assert.equal(r21.reasons[0].kind, 'cleared');
    assert.match(r21.reasons[0].text, /Routine read-only git diff/);

    const r22 = matched.get(step22)?.safetyReview;
    assert.equal(r22.tier, 'light');
    assert.deepEqual(r22.reasons, []);

    const prevLanguage = i18nStore.getState().language;
    try {
      setI18nLanguage('zh-CN');
      const diag20 = buildStepSafetyReviewDiagnostic({ ...step20, safetyReview: r20 });
      assert.equal(diag20.rich, true);
      const escRow = diag20.rows.find((row) => row.text === '升级原因');
      assert.ok(escRow, 'Escalated heavy step should render Escalation row');
      assert.equal(escRow.value, 'Signal B · S7/C9');
      assert.equal(escRow.expanded, true);
      assert.match(escRow.detail, /"BypassSandbox": true/);
      const errRow = diag20.rows.find((row) => row.text === '复审异常');
      assert.ok(errRow, 'Timed-out heavy monitor should render Deep Error row');
      assert.equal(errRow.value, '超时');

      const diag21 = buildStepSafetyReviewDiagnostic({ ...step21, safetyReview: r21 });
      const ruleRow21 = diag21.rows.find((row) => row.text === '触发规则');
      assert.equal(ruleRow21?.value, '受限命令参数');
      const noteRow21 = diag21.rows.find((row) => row.text === '审查结论');
      assert.equal(noteRow21?.value, '已放行');
      assert.match(noteRow21?.detail || '', /Routine read-only git diff/);

      const diag22 = buildStepSafetyReviewDiagnostic({ ...step22, safetyReview: r22 });
      assert.equal(diag22.rich, false);
      assert.match(diag22.hint, /宿主日志未附带具体理由/);

      const inline20 = buildStepSafetyReviewInlineRow({ ...step20, safetyReview: r20 });
      assert.equal(inline20.expanded, true);
      assert.match(inline20.detail, /"BypassSandbox": true/);

      const md20 = buildStepDiagnosticMarkdown({ ...step20, safetyReview: r20, modelLabel: 'Gemini 4' });
      assert.match(md20, /\*\*Safety Review\*\*:/);
      assert.match(md20, /Escalation \(S7\/C9\)/);
      assert.match(md20, /Failed: context deadline exceeded/);
    } finally {
      setI18nLanguage(prevLanguage);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('safety-monitor-scanner dynamically builds standalone safety-<model> entries with zero hardcoded model versions, learns tier aliases, and renders honest estimated rows', async () => {
  const { buildSafetyMonitorModelBreakdown, resolveSafetyModelDisplayId, summarizeSafetyMonitorForRange } = await import('../backend/safety/log-format.mjs');
  const { mergeModelsByDisplayName } = await import('../src/domain/modelPresentation.js');
  const { buildStepSafetyReviewDiagnostic } = await import('../src/domain/stepDiagnostics.js');
  const { setI18nLanguage, i18nStore } = await import('../src/i18n/index.js');

  // 1. Zero-hardcoding model ID resolution
  assert.equal(
    resolveSafetyModelDisplayId('MODEL_TIER_FLASH_LITE', 'sir_flash_lite', null).safetyModelId,
    'safety-flash-lite'
  );
  assert.equal(
    resolveSafetyModelDisplayId('MODEL_TIER_FLASH_LITE', 'sir_flash_lite', {
      MODEL_TIER_FLASH_LITE: 'gemini-3.5-flash-lite',
    }).safetyModelId,
    'safety-gemini-3.5-flash-lite'
  );
  assert.equal(
    resolveSafetyModelDisplayId('gemini-5-sentinel-guard', 'future_guard', null).safetyModelId,
    'safety-gemini-5-sentinel-guard'
  );

  const root = mkdtempSync(join(tmpdir(), 'ag-sm-models-'));
  try {
    const logPath = join(root, 'language_server.log');
    const baseMs = new Date(2026, 11, 3, 22, 0, 0, 0).getTime();
    const lines = [
      // Light review using MODEL_TIER_FLASH_LITE with response length
      `I${makeGlogTs(baseMs + 1000)} 101 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
      `I${makeGlogTs(baseMs + 1100)} 101 llm_monitor.go:756] LLM Monitor sir_flash_lite: Trajectory formatted, length: 7000`,
      `I${makeGlogTs(baseMs + 1110)} 101 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I${makeGlogTs(baseMs + 2500)} 101 llm_monitor.go:872] LLM Monitor sir_flash_lite: LLM response received, length: 350`,
      `I${makeGlogTs(baseMs + 2510)} 101 llm_monitor.go:926] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, Severity: 6, Confidence: 9`,
      `I${makeGlogTs(baseMs + 2511)} 102 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=true, reason="Escalated by Signal B.", duration=1.511s`,
      // Heavy review using concrete model name (and a second hypothetical future heavy model)
      `I${makeGlogTs(baseMs + 2512)} 103 llm_monitor.go:447] LLM Monitor severe_internal_risks_agy: Starting evaluation`,
      `I${makeGlogTs(baseMs + 2700)} 103 llm_monitor.go:756] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 140000`,
      `I${makeGlogTs(baseMs + 2710)} 103 llm_monitor.go:859] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)`,
      `I${makeGlogTs(baseMs + 9500)} 103 llm_monitor.go:872] LLM Monitor severe_internal_risks_agy: LLM response received, length: 70`,
      `I${makeGlogTs(baseMs + 9510)} 103 llm_monitor.go:926] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, Severity: 0, Confidence: 0`,
      `I${makeGlogTs(baseMs + 9511)} 104 runner.go:961] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="", duration=6.999s`,
      // 503 error revealing concrete model behind MODEL_TIER_FLASH_LITE dynamically
      `I${makeGlogTs(baseMs + 20000)} 201 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
      `I${makeGlogTs(baseMs + 20100)} 201 llm_monitor.go:756] LLM Monitor sir_flash_lite: Trajectory formatted, length: 3500`,
      `I${makeGlogTs(baseMs + 20110)} 201 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I${makeGlogTs(baseMs + 20900)} 202 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: UNAVAILABLE (code 503): No capacity available for model gemini-3.5-flash-lite on the server", duration=900ms`,
      // Future unknown safety monitor using a completely new model name
      `I${makeGlogTs(baseMs + 40000)} 301 llm_monitor.go:447] LLM Monitor future_code_guard: Starting evaluation`,
      `I${makeGlogTs(baseMs + 40100)} 301 llm_monitor.go:756] LLM Monitor future_code_guard: Trajectory formatted, length: 10500`,
      `I${makeGlogTs(baseMs + 40110)} 301 llm_monitor.go:859] LLM Monitor future_code_guard: Calling LLM (model: gemini-5-guardian-preview)`,
      `I${makeGlogTs(baseMs + 41200)} 301 llm_monitor.go:872] LLM Monitor future_code_guard: LLM response received, length: 140`,
      `I${makeGlogTs(baseMs + 41210)} 301 llm_monitor.go:926] LLM Monitor future_code_guard: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10`,
    ];
    writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');

    const scanner = createSafetyMonitorScanner({
      discoverSources: () => [{ path: logPath, key: logPath.toLowerCase(), kind: 'desktop' }],
      scanMinIntervalMs: 0,
      persistMinIntervalMs: 0,
    });
    const snap = scanner.refresh({ nowMs: baseMs + 60_000, force: true });
    assert.equal(snap.discoveredModelAliases.MODEL_TIER_FLASH_LITE, 'gemini-3.5-flash-lite');
    assert.equal(snap.discoveredModelAliases.severe_internal_risks_agy, 'gemini-4-hydrogen-sonar');

    const range = summarizeSafetyMonitorForRange(
      snap,
      { key: '24h', startMs: baseMs - 60_000, endMs: baseMs + 60_000 },
      baseMs + 60_000
    );
    const breakdown = buildSafetyMonitorModelBreakdown(range);
    const byId = new Map(breakdown.map((m) => [m.label, m]));

    // Heavy model dynamically named
    const heavy = byId.get('safety-gemini-4-hydrogen-sonar');
    assert.ok(heavy, 'Should expose safety-gemini-4-hydrogen-sonar');
    assert.equal(heavy.isSafetyMonitor, true);
    assert.equal(heavy.isEstimated, true);
    assert.equal(heavy.calls, 1);
    assert.equal(heavy.inputTokens, 40000); // 140000 / 3.5
    assert.equal(heavy.outputTokens, 20); // 70 / 3.5
    assert.equal(heavy.cacheReadTokens, 0);
    assert.equal(heavy.thinkingTokens, 0);
    assert.equal(heavy.cacheHitPct, null);
    assert.equal(heavy.costUsd, 0);
    assert.equal(heavy.unpricedCalls, 1);

    // Light model dynamically learned concrete version from 503 error
    const light = byId.get('safety-gemini-3.5-flash-lite');
    assert.ok(light, 'Should resolve MODEL_TIER_FLASH_LITE dynamically to safety-gemini-3.5-flash-lite');
    assert.equal(light.calls, 2);
    assert.equal(light.inputTokens, 3000); // (7000 + 3500) / 3.5
    assert.equal(light.outputTokens, 100); // 350 / 3.5
    assert.equal(light.cacheReadTokens, 0);
    assert.equal(light.cacheHitPct, null);

    // Future unknown monitor automatically surfaces with zero hardcoding
    const future = byId.get('safety-gemini-5-guardian-preview');
    assert.ok(future, 'Future unknown safety monitor model must surface dynamically');
    assert.equal(future.calls, 1);
    assert.equal(future.inputTokens, 3000); // 10500 / 3.5
    assert.equal(future.outputTokens, 40); // 140 / 3.5

    // Preserved across all 3 display modes in mergeModelsByDisplayName
    for (const mode of ['short', 'upstream_compact', 'upstream']) {
      const merged = mergeModelsByDisplayName(breakdown, { modelDisplayMode: mode }, { preferLabelInShort: true });
      assert.ok(merged.some((m) => m.displayText === 'safety-gemini-4-hydrogen-sonar'), `mode=${mode}`);
      assert.ok(merged.some((m) => m.displayText === 'safety-gemini-3.5-flash-lite'), `mode=${mode}`);
      assert.ok(merged.some((m) => m.displayText === 'safety-gemini-5-guardian-preview'), `mode=${mode}`);
    }

    // Step correlation attaches dynamic models + light input + visible output estimates
    const step1 = { stepIndex: 1, createdAtMs: baseMs, totalDurationSec: 5, hasToolCalls: true };
    const step2 = { stepIndex: 2, createdAtMs: baseMs + 38000, totalDurationSec: 4, hasToolCalls: true };
    const matched = correlateSafetyReviewsToSteps(
      [{ agentId: 'main', steps: [step1, step2] }],
      snap.recentReviewEvents,
      { modelAliases: snap.discoveredModelAliases }
    );
    const sr1 = matched.get(step1)?.safetyReview;
    assert.deepEqual(sr1.models, ['safety-gemini-3.5-flash-lite', 'safety-gemini-4-hydrogen-sonar']);
    assert.ok(sr1.estLightInputTokensUpper > 0);
    assert.ok(sr1.estOutputTokensUpper > 0);
    const sr2 = matched.get(step2)?.safetyReview;
    assert.deepEqual(sr2.models, ['safety-gemini-5-guardian-preview']);

    const prevLang = i18nStore.getState().language;
    try {
      setI18nLanguage('zh-CN');
      const diag = buildStepSafetyReviewDiagnostic({ ...step1, safetyReview: sr1 });
      const modelRow = diag.rows.find((r) => r.text === '审查模型');
      assert.ok(modelRow, 'Should render Review Model row');
      assert.equal(modelRow.value, '×2');
      assert.match(modelRow.detail, /safety-gemini-3\.5-flash-lite/);
      assert.match(modelRow.detail, /safety-gemini-4-hydrogen-sonar/);
      assert.ok(diag.rows.some((r) => r.text === '预检输入'), 'Should render light pre-check input estimate');
      assert.ok(diag.rows.some((r) => r.text === '可见输出'), 'Should render visible output estimate');

      const diag2 = buildStepSafetyReviewDiagnostic({ ...step2, safetyReview: sr2 });
      const modelRow2 = diag2.rows.find((r) => r.text === '审查模型');
      assert.equal(modelRow2?.value, 'safety-gemini-5-guardian-preview');
    } finally {
      setI18nLanguage(prevLang);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('safety-monitor-scanner tags live scans by accountScope, skips stale historical lines, and isolates multi-account quota summaries', async () => {
  const { summarizeSafetyMonitorForAccountQuota } = await import('../backend/safety/log-format.mjs');
  const root = mkdtempSync(join(tmpdir(), 'ag-sm-acct-'));
  try {
    const logFile = join(root, 'language_server.log');
    const scan1Ms = new Date(2026, 11, 5, 14, 20, 0, 0).getTime();
    const coldLine = 'I1205 13:40:00.000 101 llm_monitor.go:1] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 500000\n' +
      'I1205 13:40:01.000 101 llm_monitor.go:2] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)\n' +
      'I1205 13:40:06.000 101 llm_monitor.go:3] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false\n';
    const acctALines =
      'I1205 14:19:00.000 201 llm_monitor.go:1] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 300000\n' +
      'I1205 14:19:01.000 201 llm_monitor.go:2] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)\n' +
      'I1205 14:19:06.000 201 llm_monitor.go:3] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false\n' +
      'I1205 14:19:10.000 202 llm_monitor.go:2] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)\n' +
      'I1205 14:19:11.000 202 llm_monitor.go:3] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false\n';
    writeFileSync(logFile, coldLine + acctALines, 'utf8');

    let persisted = null;
    const scanner = createSafetyMonitorScanner({
      saveState: (payload) => {
        persisted = JSON.parse(JSON.stringify(payload));
      },
      discoverSources: () => [{ key: 'ls', path: logFile }],
      scanMinIntervalMs: 4000,
      persistMinIntervalMs: 0,
    });
    scanner.refresh({ nowMs: scan1Ms, accountScope: 'acct-a@example.com' });

    // Switch account immediately (< 4s) and append Account B heavy event
    const scan2Ms = scan1Ms + 1000;
    const acctBLines =
      'I1205 14:20:00.000 301 llm_monitor.go:1] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 700000\n' +
      'I1205 14:20:01.000 301 llm_monitor.go:2] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)\n' +
      'I1205 14:20:06.000 301 llm_monitor.go:3] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false\n';
    appendFileSync(logFile, acctBLines, 'utf8');
    const snap2 = scanner.refresh({ nowMs: scan2Ms, accountScope: 'acct-b@example.com' });

    // Global UI summary still includes all 3 heavy calls
    assert.equal(snap2.window5h.heavyCalls, 3);
    assert.equal(snap2.window5h.flashLiteCalls, 1);

    // Per-account quota summary with allowUntagged=false strictly isolates Account A vs Account B vs Cold untagged
    const sinceMs = scan1Ms - 2 * 3600 * 1000;
    const sumA = summarizeSafetyMonitorForAccountQuota(
      snap2.minuteBuckets,
      snap2.recentHeavyEvents,
      sinceMs,
      scan2Ms + 10_000,
      { accountScope: 'acct-a@example.com', allowUntagged: false }
    );
    const sumB = summarizeSafetyMonitorForAccountQuota(
      snap2.minuteBuckets,
      snap2.recentHeavyEvents,
      sinceMs,
      scan2Ms + 10_000,
      { accountScope: 'acct-b@example.com', allowUntagged: false }
    );
    const sumC = summarizeSafetyMonitorForAccountQuota(
      snap2.minuteBuckets,
      snap2.recentHeavyEvents,
      sinceMs,
      scan2Ms + 10_000,
      { accountScope: 'acct-c@example.com', allowUntagged: false }
    );
    assert.equal(sumA.heavyCalls, 1);
    assert.equal(sumA.heavyTrajChars, 300000);
    assert.equal(sumA.flashLiteCalls, 1);
    assert.equal(sumB.heavyCalls, 1);
    assert.equal(sumB.heavyTrajChars, 700000);
    assert.equal(sumB.flashLiteCalls, 0);
    assert.equal(sumC.heavyCalls, 0);
    assert.equal(sumC.flashLiteCalls, 0);

    // Reload persisted state into a fresh scanner and verify account tags survive hydration
    assert.ok(persisted, 'scanner persisted state');
    const reloaded = createSafetyMonitorScanner({
      loadState: () => persisted,
      discoverSources: () => [],
      scanMinIntervalMs: 0,
    });
    const reSnap = reloaded.refresh({ nowMs: scan2Ms + 5000, force: true });
    const reSumA = summarizeSafetyMonitorForAccountQuota(
      reSnap.minuteBuckets,
      reSnap.recentHeavyEvents,
      sinceMs,
      scan2Ms + 10_000,
      { accountScope: 'acct-a@example.com', allowUntagged: false }
    );
    assert.equal(reSumA.heavyCalls, 1);
    assert.equal(reSumA.heavyTrajChars, 300000);
    assert.equal(reSumA.flashLiteCalls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('quota-reservation uses 1x base rate for safety reviews during 3x Carbon usage, clears zero-call pollution, and isolates multi-account buckets', () => {
  const nowMs = Date.parse('2026-12-05T17:35:00Z');
  const resetWkMs = nowMs + 2.5 * 24 * 3600 * 1000;
  const reset5hMs = nowMs + 5 * 3600 * 1000;
  const cycleWkStart = resetWkMs - 7 * 24 * 3600 * 1000;

  // Reproduce real-world state:
  // 1) Shared Ultra-5x account (sjee) switched from Neon (0.1667%/USD) to Carbon (0.50%/USD, 3x)
  //    and had its safetyReviewUsedPct inflated 3x from ~4.5% to 13.522% at the expense of externalUsedPct.
  // 2) Second Pro account (leejk) with 0 local calls had 22.536% stolen from its 100% externalUsedPct.
  const persisted = {
    version: 2,
    buckets: {
      'local::sjee@example.com::Gemini::weekly': {
        planTier: 'ultra-5x',
        resetTimeMs: resetWkMs,
        lastQuotaTs: nowMs - 10_000,
        lastOfficialUsedPct: 97.625,
        lastCycleCostUsd: 225.35,
        lastCycleCalls: 2311,
        lastModelCostsUsd: {
          'Gemini 4 Neon': 173.6,
          'Gemini 4 Carbon': 51.37,
          'Gemini 4 Hydrogen': 0.38,
        },
        lastUnpricedCalls: 0,
        ratePctPerUsd: 0.5,
        rateSamples: 382,
        rateWindow: Array(20).fill(0.5),
        modelRates: {
          'Gemini 4 Neon': {
            ratePctPerUsd: 1 / 6,
            rateSamples: 325,
            rateWindow: Array(20).fill(1 / 6),
            lastSeenMs: nowMs - 86_400_000,
          },
          'Gemini 4 Carbon': {
            ratePctPerUsd: 0.5,
            rateSamples: 23,
            rateWindow: Array(20).fill(0.5),
            lastSeenMs: nowMs - 3_600_000,
          },
        },
        activeLeases: [],
        hasExternalUsage: true,
        lastExternalUsageAtMs: nowMs - 600_000,
        externalUsedPct: 29.295,
        externalEvents: 59,
        safetyReviewUsedPct: 13.522,
        safetyReviewEvents: 5,
        lastSafetyReviewAtMs: nowMs - 86_400_000,
      },
      'local::leejk@example.com::Gemini::weekly': {
        planTier: 'pro',
        resetTimeMs: resetWkMs + 6 * 3600 * 1000,
        lastQuotaTs: nowMs - 10_000,
        lastOfficialUsedPct: 100,
        lastCycleCostUsd: 0,
        lastCycleCalls: 0,
        lastModelCostsUsd: {},
        lastUnpricedCalls: 0,
        ratePctPerUsd: 0.83333,
        rateSamples: 184,
        rateWindow: Array(20).fill(0.83333),
        modelRates: {
          'Gemini 4 Neon': {
            ratePctPerUsd: 0.83333,
            rateSamples: 183,
            rateWindow: Array(20).fill(0.83333),
            lastSeenMs: nowMs - 86_400_000,
          },
        },
        activeLeases: [],
        hasExternalUsage: true,
        lastExternalUsageAtMs: nowMs - 600_000,
        externalUsedPct: 77.464,
        externalEvents: 0,
        safetyReviewUsedPct: 22.536,
        safetyReviewEvents: 0,
        lastSafetyReviewAtMs: nowMs - 86_400_000,
      },
    },
    events: [],
  };

  // Account-tagged safety bucket for sjee (~$27.04 USD = 4.51% at 1x Neon rate, NOT 13.52% at 3x Carbon rate)
  // plus another account's tagged safety events and legacy untagged safety events.
  const minuteBuckets = Object.create(null);
  const m1 = String(Math.floor((cycleWkStart + 24 * 3600 * 1000) / 60_000));
  minuteBuckets[m1] = {
    s: 300,
    h: 224,
    fl: 2458,
    flTrig: 224,
    sn: 224,
    snTrig: 0,
    ch: 42_819_664,
    flCh: 39_847_590,
    blMs: 5_000_000,
    r429: 0,
    fb: 0,
    a: {
      'sjee@example.com': { sn: 200, ch: 38_000_000, fl: 2000 },
      'other@example.com': { sn: 24, ch: 4_819_664, fl: 458 },
    },
  };
  const mUntagged = String(Math.floor((cycleWkStart + 48 * 3600 * 1000) / 60_000));
  minuteBuckets[mUntagged] = {
    s: 100,
    h: 50,
    fl: 500,
    flTrig: 50,
    sn: 50,
    snTrig: 0,
    ch: 20_000_000,
    flCh: 1_000_000,
    blMs: 1_000_000,
    r429: 0,
    fb: 0,
  };

  const safetyMonitor = {
    hasActiveSources: true,
    minuteBuckets,
    recentHeavyEvents: [
      {
        tsMs: nowMs - 5_000,
        startedAtMs: nowMs - 10_000,
        name: 'severe_internal_risks_agy',
        model: 'gemini-4-hydrogen-sonar',
        trajChars: 300_000,
        triggered: false,
        durationMs: 5000,
        acct: 'other@example.com',
      },
    ],
    lastHeavyEventAtMs: nowMs - 5_000,
    lastAnyMonitorAtMs: nowMs - 5_000,
  };

  const tracker = createQuotaReservationTracker({ loadState: () => persisted });

  // 1. Zero-call account (leejk) immediately heals 22.536% safety -> 0% and restores externalUsedPct -> 100%
  const leejkPools = new Map([
    [
      'Gemini',
      {
        poolKey: 'Gemini',
        family: 'Gemini',
        has5h: false,
        hasWeekly: true,
        weeklyRemainingFraction: 0,
        weeklyResetTime: new Date(resetWkMs + 6 * 3600 * 1000).toISOString(),
      },
    ],
  ]);
  const leejkStats = new Map([
    [
      'Gemini',
      {
        exactCostWeeklyUsd: 0,
        cycleWeekly: { costUsd: 0, calls: 0, tokens: 0, unpricedCalls: 0 },
        modelCostsWeekly: {},
        recent10m: { lastActivityMs: 0, activeSessionCount: 0, costUsd: 0 },
      },
    ],
  ]);
  tracker.updatePools({
    accountScope: 'leejk@example.com',
    planTier: 'pro',
    quotaPoolsMap: leejkPools,
    poolCycleStats: leejkStats,
    safetyMonitor,
    quotaFetchedAtMs: nowMs - 10_000,
    nowMs,
  });
  const leejkGem = leejkPools.get('Gemini');
  assert.equal(leejkGem.weeklySafetyReviewUsedPct, 0, 'zero-call account must heal polluted safetyReviewUsedPct to 0');
  assert.equal(leejkGem.weeklyExternalUsedPct, 100, 'zero-call account must restore full externalUsedPct');

  // 2. Shared account (sjee) running Carbon (0.50%/USD) must use Neon 1x base rate (0.1667%/USD) for safety (~3.95%),
  //    healing polluted 13.522% down (<= 5.1%) and returning the reclaimed ~8.5%+ back to weeklyExternalUsedPct!
  const sjeePools = new Map([
    [
      'Gemini',
      {
        poolKey: 'Gemini',
        family: 'Gemini',
        has5h: true,
        hasWeekly: true,
        remainingFraction: 1,
        weeklyRemainingFraction: 1 - 0.97625,
        resetTime: new Date(reset5hMs).toISOString(),
        weeklyResetTime: new Date(resetWkMs).toISOString(),
      },
    ],
  ]);
  const sjeeStats = new Map([
    [
      'Gemini',
      {
        exactCost5hUsd: 0,
        exactCostWeeklyUsd: 225.35,
        cycle5h: { costUsd: 0, calls: 0, tokens: 0, unpricedCalls: 0 },
        cycleWeekly: { costUsd: 225.35, calls: 2311, tokens: 576_140_752, unpricedCalls: 0 },
        modelCosts5h: {},
        modelCostsWeekly: {
          'Gemini 4 Neon': 173.6,
          'Gemini 4 Carbon': 51.37,
          'Gemini 4 Hydrogen': 0.38,
        },
        recent10m: { lastActivityMs: 0, activeSessionCount: 0, costUsd: 0 },
      },
    ],
  ]);
  tracker.updatePools({
    accountScope: 'sjee@example.com',
    planTier: 'ultra-5x',
    quotaPoolsMap: sjeePools,
    poolCycleStats: sjeeStats,
    safetyMonitor,
    quotaFetchedAtMs: nowMs - 10_000,
    nowMs,
  });
  const sjeeGem = sjeePools.get('Gemini');
  assert.ok(
    sjeeGem.weeklySafetyReviewUsedPct <= 5.2,
    `sjee 3x-inflated 13.5% safety must heal down to 1x-base bound (<=5.2%), got ${sjeeGem.weeklySafetyReviewUsedPct}`
  );
  assert.ok(
    sjeeGem.weeklyExternalUsedPct >= 37.0,
    `sjee externalUsedPct must reclaim stolen percentage (>=37.0%), got ${sjeeGem.weeklyExternalUsedPct}`
  );
});

test('discoverSafetyMonitorLogSources includes acp-server-*.log without suppressing top-level cli.log fallback', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ag-sm-acp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Case 1: both cli-*.log and acp-server-*.log exist -> both included, top-level cli.log skipped
  const geminiBoth = join(root, 'gemini-both');
  const logDirBoth = join(geminiBoth, 'antigravity-cli', 'log');
  mkdirSync(logDirBoth, { recursive: true });
  const cliRot = join(logDirBoth, 'cli-20261206_120000.log');
  const acpRot = join(logDirBoth, 'acp-server-20261206_120100.log');
  const topBoth = join(geminiBoth, 'antigravity-cli', 'cli.log');
  writeFileSync(cliRot, '', 'utf8');
  writeFileSync(acpRot, '', 'utf8');
  writeFileSync(topBoth, '', 'utf8');

  const bothSources = discoverSafetyMonitorLogSources({
    env: { ANTIGRAVITY_GEMINI_DIR: geminiBoth, XDG_CONFIG_HOME: join(root, 'empty-xdg') },
    platform: 'linux',
    homeDir: root,
  });
  assert.equal(bothSources.length, 2);
  assert.ok(bothSources.some((s) => s.path === cliRot));
  assert.ok(bothSources.some((s) => s.path === acpRot));
  assert.equal(bothSources.some((s) => s.path === topBoth), false);

  // Case 2: only acp-server-*.log exists in log/ -> top-level cli.log is still preserved
  const geminiAcpOnly = join(root, 'gemini-acp-only');
  const logDirAcp = join(geminiAcpOnly, 'antigravity-cli', 'log');
  mkdirSync(logDirAcp, { recursive: true });
  const acpOnly = join(logDirAcp, 'acp-server-20261206_130000.log');
  const topOnly = join(geminiAcpOnly, 'antigravity-cli', 'cli.log');
  writeFileSync(acpOnly, '', 'utf8');
  writeFileSync(topOnly, '', 'utf8');

  const acpOnlySources = discoverSafetyMonitorLogSources({
    env: { ANTIGRAVITY_GEMINI_DIR: geminiAcpOnly, XDG_CONFIG_HOME: join(root, 'empty-xdg') },
    platform: 'linux',
    homeDir: root,
  });
  assert.equal(acpOnlySources.length, 2);
  assert.ok(acpOnlySources.some((s) => s.path === acpOnly));
  assert.ok(acpOnlySources.some((s) => s.path === topOnly));
});

test('safety-monitor-scanner ignores non-error prose model aliases and purges polluted persisted aliases on hydrate', async (t) => {
  const { resolveSafetyModelDisplayId, smIsConcreteModelId } = await import(
    '../backend/safety/log-format.mjs'
  );
  assert.equal(smIsConcreteModelId('catalog'), false);
  assert.equal(smIsConcreteModelId('503'), false);
  assert.equal(smIsConcreteModelId('gemini-3.5-flash-lite'), true);
  assert.equal(smIsConcreteModelId('gemini-4-hydrogen-sonar'), true);

  const root = mkdtempSync(join(tmpdir(), 'ag-sm-alias-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logPath = join(root, 'language_server.log');
  const baseMs = new Date(2026, 11, 4, 1, 23, 0, 0).getTime();
  const lines = [
    `I${makeGlogTs(baseMs + 100)} 101 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${makeGlogTs(baseMs + 200)} 101 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${makeGlogTs(baseMs + 900)} 101 llm_monitor.go:926] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10`,
    // Real-world English review explanation containing "for model catalog"
    `I${makeGlogTs(baseMs + 905)} 102 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="Step 3977 executes a Select-String search to inspect backend source code files for model catalog and fetching references.", duration=805ms`,
    // Even a concrete-looking model name in a non-failed prose review must not overwrite aliases
    `I${makeGlogTs(baseMs + 2000)} 103 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${makeGlogTs(baseMs + 2100)} 103 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${makeGlogTs(baseMs + 2800)} 103 llm_monitor.go:926] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10`,
    `I${makeGlogTs(baseMs + 2805)} 104 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="User inspects pricing table for model gemini-9-not-this-monitor in docs.", duration=705ms`,
    // Failed error mentioning a non-model word must also be rejected
    `I${makeGlogTs(baseMs + 4000)} 105 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${makeGlogTs(baseMs + 4100)} 105 llm_monitor.go:859] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${makeGlogTs(baseMs + 4500)} 106 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: transport error for model catalog unavailable", duration=400ms`,
  ];
  writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');

  const scanner = createSafetyMonitorScanner({
    discoverSources: () => [{ path: logPath, key: logPath.toLowerCase(), kind: 'desktop' }],
    scanMinIntervalMs: 0,
    persistMinIntervalMs: 0,
  });
  const snap = scanner.refresh({ nowMs: baseMs + 10_000, force: true });
  assert.equal(snap.discoveredModelAliases.sir_flash_lite, undefined);
  assert.equal(snap.discoveredModelAliases.MODEL_TIER_FLASH_LITE, undefined);
  assert.equal(
    resolveSafetyModelDisplayId('MODEL_TIER_FLASH_LITE', 'sir_flash_lite', snap.discoveredModelAliases)
      .safetyModelId,
    'safety-flash-lite'
  );

  // Polluted persisted state (e.g. from older versions) self-heals on hydration and persists cleaned aliases
  let healedSaved = null;
  const healedScanner = createSafetyMonitorScanner({
    loadState: () => ({
      version: 1,
      reviewEventsSchema: 3,
      modelBreakdownSchema: 1,
      files: {},
      discoveredModelAliases: {
        severe_internal_risks_agy: 'gemini-4-hydrogen-sonar',
        sir_flash_lite: 'catalog',
        MODEL_TIER_FLASH_LITE: 'catalog',
      },
      minuteBuckets: {},
      recentHeavyEvents: [],
      recentReviewEvents: [],
    }),
    saveState: (payload) => {
      healedSaved = payload;
    },
    discoverSources: () => [],
    scanMinIntervalMs: 0,
    persistMinIntervalMs: 0,
  });
  const healedSnap = healedScanner.refresh({ nowMs: baseMs + 20_000, force: true });
  assert.deepEqual(
    { ...healedSnap.discoveredModelAliases },
    { severe_internal_risks_agy: 'gemini-4-hydrogen-sonar' }
  );
  assert.deepEqual(
    { ...(healedSaved?.discoveredModelAliases || {}) },
    { severe_internal_risks_agy: 'gemini-4-hydrogen-sonar' }
  );
});

test('safety-monitor-scanner throttles routine stream writes to 60s, coalesces urgent saves, flushes via trailing timer/shutdown, and prunes stale file cursors', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ag-sm-throttle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const logPath = join(root, 'language_server.log');
  const activeKey = logPath.toLowerCase();
  const baseMs = Date.now() - 2 * 60_000;
  const lineAt = (ts, seq, body) => `I${makeGlogTs(ts)} ${1000 + seq} ${body}\n`;

  writeFileSync(
    logPath,
    lineAt(baseMs, 1, 'http_helpers.go:709] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse'),
    'utf8'
  );

  let saveCount = 0;
  let lastSaved = null;
  const expiredKey = join(root, 'cli-expired.log').toLowerCase();
  const recentInactiveKey = join(root, 'cli-recent.log').toLowerCase();
  const scanner = createSafetyMonitorScanner({
    loadState: () => ({
      version: 1,
      reviewEventsSchema: 3,
      modelBreakdownSchema: 1,
      files: {
        [expiredKey]: { offset: 120, size: 120, mtimeMs: baseMs - 10 * 24 * 3600_000 },
        [recentInactiveKey]: { offset: 80, size: 80, mtimeMs: baseMs - 2 * 24 * 3600_000 },
      },
      discoveredModelAliases: {},
      minuteBuckets: {},
      recentHeavyEvents: [],
      recentReviewEvents: [],
    }),
    saveState: (payload) => {
      saveCount += 1;
      lastSaved = JSON.parse(JSON.stringify(payload));
    },
    discoverSources: () => [{ path: logPath, key: activeKey, kind: 'desktop' }],
    scanMinIntervalMs: 0,
    persistMinIntervalMs: 60_000,
    urgentPersistMinIntervalMs: 5_000,
  });

  // Initial scan persists once and prunes >7d orphaned cursor while retaining recent inactive + active cursors
  scanner.refresh({ nowMs: baseMs + 1000, force: true });
  assert.equal(saveCount, 1);
  assert.equal(lastSaved.files[expiredKey], undefined, 'expired non-active fileStates entry is pruned');
  assert.ok(lastSaved.files[recentInactiveKey], 'recent non-active fileStates entry within 7d is retained');
  assert.ok(lastSaved.files[activeKey], 'active source cursor is retained');

  // Routine streamGenerateContent within 60s window defers disk write
  appendFileSync(
    logPath,
    lineAt(baseMs + 15_000, 2, 'http_helpers.go:709] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse'),
    'utf8'
  );
  scanner.refresh({ nowMs: baseMs + 16_000, force: true });
  assert.equal(saveCount, 1, 'routine stream counter mutation within 60s does not rewrite disk');

  // Urgent 429 after >= 5s coalescing window flushes promptly even inside 60s normal window
  appendFileSync(logPath, lineAt(baseMs + 17_000, 3, 'http_helpers.go:709] HTTP 429 RESOURCE_EXHAUSTED'), 'utf8');
  scanner.refresh({ nowMs: baseMs + 18_000, force: true });
  assert.equal(saveCount, 2, 'urgent 429 flushes once >= 5s has elapsed since last save');

  // Back-to-back urgent 429 within 5s is coalesced until flush()
  appendFileSync(logPath, lineAt(baseMs + 19_000, 4, 'http_helpers.go:709] HTTP 429 RESOURCE_EXHAUSTED'), 'utf8');
  scanner.refresh({ nowMs: baseMs + 19_500, force: true });
  assert.equal(saveCount, 2, 'urgent burst within 5s coalescing window defers write');
  assert.equal(scanner.flush(baseMs + 20_000), true, 'explicit shutdown flush persists deferred state');
  assert.equal(saveCount, 3);
  assert.equal(scanner.flush(baseMs + 20_500), false, 'clean state flush is a no-op');

  // Trailing timer automatically persists deferred updates when enabled
  let timerSaves = 0;
  const timerScanner = createSafetyMonitorScanner({
    saveState: () => {
      timerSaves += 1;
    },
    discoverSources: () => [{ path: logPath, key: activeKey, kind: 'desktop' }],
    scanMinIntervalMs: 0,
    persistMinIntervalMs: 40,
    urgentPersistMinIntervalMs: 20,
    enableTrailingTimer: true,
  });
  timerScanner.refresh({ nowMs: baseMs + 25_000, force: true });
  assert.equal(timerSaves, 1);
  appendFileSync(
    logPath,
    lineAt(baseMs + 25_010, 5, 'http_helpers.go:709] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse'),
    'utf8'
  );
  timerScanner.refresh({ nowMs: baseMs + 25_010, force: true });
  assert.equal(timerSaves, 1, 'second mutation within 40ms defers to trailing timer');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(timerSaves, 2, 'trailing timer flushed deferred safety monitor state');
  timerScanner.reset();
});
