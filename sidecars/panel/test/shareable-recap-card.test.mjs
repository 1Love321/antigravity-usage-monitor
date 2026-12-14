import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockDom } from './mock-dom.mjs';
import {
  buildPeriodRecapCardSvg,
  buildSessionReceiptCardSvg,
  escapeSvgXml,
  renderSvgToPngBytes,
  resolveShareCardPalette,
  sanitizeSvgColor,
} from '../src/features/export/shareRecapCard.js';
import { ConsumptionView } from '../src/views/ConsumptionView.js';
import { StepsDetailView } from '../src/views/StepsDetailView.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { dismissUiToast, uiStore } from '../src/store/uiStore.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import {
  ALLOWED_EXPORT_EXTENSIONS,
  revealLocalExportFile,
  sanitizeLocalExportFilename,
  writeLocalExportFile,
} from '../backend/api/local-files.mjs';
import { dispatchBridgeApiRequest } from '../backend/api/router.mjs';

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeSampleConsumption() {
  return {
    selectedRange: {
      key: '7d',
      label: '近 7 天',
      startMs: Date.UTC(2026, 3, 1, 0, 0, 0),
      endMs: Date.UTC(2026, 3, 7, 23, 59, 0),
    },
    account: {
      calls: 248,
      conversationsCount: 14,
      inputTokens: 1_800_000,
      cacheReadTokens: 9_600_000,
      outputTokens: 1_080_000,
      thinkingTokens: 420_000,
      responseTokens: 660_000,
      totalTokens: 12_480_000,
      costUsd: 18.42,
      savedCostUsd: 26.75,
      cacheHitPct: 84.2,
    },
    topWorkspaces: [
      {
        label: 'top-secret-payroll-core',
        workspacePath: 'C:\\Users\\alice\\corp\\top-secret-payroll-core',
        sessionCount: 9,
        calls: 160,
        totalTokens: 8_200_000,
        costUsd: 12.1,
        cacheHitPct: 86.0,
      },
      {
        label: 'internal-billing-api',
        workspacePath: '/srv/corp/internal-billing-api',
        sessionCount: 5,
        calls: 88,
        totalTokens: 4_280_000,
        costUsd: 6.32,
        cacheHitPct: 81.4,
      },
    ],
    topConversations: [
      {
        cascadeId: 'a1b2c3d4-9999-4444-8888-deadbeef0001',
        title: 'Confidential Q4 Merger Valuation Fix',
        calls: 62,
        totalTokens: 4_100_000,
        costUsd: 6.4,
        cacheHitPct: 88.5,
      },
    ],
    trendSeries: [
      { label: '04/01', tokens: 950_000, calls: 20, costUsd: 1.5 },
      { label: '04/02', tokens: 1_650_000, calls: 35, costUsd: 2.4 },
      { label: '04/03', tokens: 2_820_000, calls: 52, costUsd: 4.1 },
      { label: '04/04', tokens: 1_240_000, calls: 24, costUsd: 1.9 },
      { label: '04/05', tokens: 2_310_000, calls: 48, costUsd: 3.6 },
      { label: '04/06', tokens: 1_960_000, calls: 40, costUsd: 2.9 },
      { label: '04/07', tokens: 1_550_000, calls: 29, costUsd: 2.02 },
    ],
  };
}

function makeSampleModelBreakdown() {
  return [
    {
      label: 'Claude Opus 4.6',
      shortName: 'opus-4.6',
      calls: 112,
      inputTokens: 900_000,
      cacheReadTokens: 5_200_000,
      outputTokens: 520_000,
      totalTokens: 6_620_000,
      costUsd: 10.4,
      cacheHitPct: 85.2,
    },
    {
      label: 'Gemini 4 Carbon',
      shortName: '4-carbon',
      calls: 94,
      inputTokens: 600_000,
      cacheReadTokens: 3_400_000,
      outputTokens: 380_000,
      totalTokens: 4_380_000,
      costUsd: 5.8,
      cacheHitPct: 85.0,
    },
    {
      label: 'GPT-5.3 Codex',
      shortName: 'gpt-5.3',
      calls: 34,
      inputTokens: 240_000,
      cacheReadTokens: 860_000,
      outputTokens: 140_000,
      totalTokens: 1_240_000,
      costUsd: 1.92,
      cacheHitPct: 78.2,
    },
    {
      label: 'Gemini Flash',
      shortName: 'flash',
      calls: 8,
      inputTokens: 60_000,
      cacheReadTokens: 140_000,
      outputTokens: 40_000,
      totalTokens: 240_000,
      costUsd: 0.3,
      cacheHitPct: 70.0,
    },
  ];
}

function makeSampleSessionSteps() {
  const baseMs = Date.UTC(2026, 3, 7, 14, 30, 0);
  return [
    {
      stepIndex: 1,
      createdAtMs: baseMs,
      modelLabel: 'Claude Opus 4.6',
      modelShort: 'opus-4.6',
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      outputTokens: 1_200,
      tokPerSec: 64.5,
      totalDurationSec: 18.6,
      ttftSec: 1.2,
      inCostUsd: 0.3,
      cacheCostUsd: 0.12,
      costUsd: 0.51,
    },
    {
      stepIndex: 2,
      createdAtMs: baseMs + 60_000,
      modelLabel: 'Claude Opus 4.6',
      modelShort: 'opus-4.6',
      inputTokens: 0,
      cacheReadTokens: 120_000,
      outputTokens: 1_500,
      tokPerSec: 118.4,
      totalDurationSec: 12.67,
      ttftSec: 0.6,
      inCostUsd: 0,
      cacheCostUsd: 0.18,
      costUsd: 0.29,
    },
    {
      stepIndex: 3,
      createdAtMs: baseMs + 120_000,
      modelLabel: 'Gemini 4 Carbon [自动压缩]',
      modelShort: '4-carbon·压缩',
      isCompactionStep: true,
      inputTokens: 10_000,
      cacheReadTokens: 50_000,
      outputTokens: 400,
      tokPerSec: 999.9, // Compaction step must NEVER pollute peak or avg tok/s
      ttftSec: 25.0, // Compaction step must NEVER pollute avg TTFT
      inCostUsd: 0.05,
      cacheCostUsd: 0.025,
      costUsd: 0.08,
    },
    {
      stepIndex: 4,
      createdAtMs: baseMs + 180_000,
      modelLabel: 'Gemini 4 Carbon',
      modelShort: '4-carbon',
      isSubagent: true,
      agentId: 'sub-worker-1',
      agentCascadeId: 'sub-worker-1',
      inputTokens: 15_000,
      cacheReadTokens: 60_000,
      outputTokens: 900,
      tokPerSec: 92.0,
      totalDurationSec: 9.78,
      ttftSec: 0.9,
      inCostUsd: 0.075,
      cacheCostUsd: 0.03,
      costUsd: 0.14,
    },
  ];
}

test('Period recap card SVG generates accurate metrics, currency conversion, Top 3 models, sparkline modes, and strict default privacy redaction', () => {
  const consumption = makeSampleConsumption();
  const modelBreakdown = makeSampleModelBreakdown();

  // Default call (redactPrivate defaults to true)
  const redacted = buildPeriodRecapCardSvg(
    {
      consumption,
      modelBreakdown,
      displayCurrency: 'CNY',
      fxStatus: { source: 'frankfurter', date: '2026-04-07', rates: { CNY: 7.25 } },
    },
    { locale: 'zh-CN', theme: 'dark', accentKey: 'emerald', nowMs: Date.UTC(2026, 3, 7, 18, 0) }
  );

  assert.equal(redacted.width, 720);
  assert.equal(redacted.height, 464);
  assert.match(redacted.svg, /^<svg\b[\s\S]*<\/svg>$/);
  assert.equal(redacted.summary.redactPrivate, true);
  assert.equal(redacted.summary.theme, 'dark');
  assert.equal(redacted.summary.topModelsCount, 3);

  // Key metrics & localized currency conversion appear (without gimmicky cache-saved dollar inflation)
  assert.ok(redacted.svg.includes('12.48M'), 'Includes total tokens');
  assert.ok(redacted.svg.includes('$18.42'), 'Includes USD equivalent API cost');
  assert.ok(redacted.svg.includes('≈ ¥134'), 'Includes CNY converted currency respecting fxStatus');
  assert.ok(redacted.svg.includes('缓存命中率'), 'Shows factual cache hit rate metric');
  assert.ok(redacted.svg.includes('84.2%'), 'Includes cache hit percentage');
  assert.ok(redacted.svg.includes('命中 9.60M'), 'Includes cache hit tokens sublabel');
  assert.equal(redacted.svg.includes('缓存节省'), false, 'Omits unnecessary cache-saved dollar card');
  assert.ok(redacted.svg.includes('248'), 'Includes total calls');
  assert.ok(redacted.svg.includes('Claude Opus 4.6'), 'Includes Top 1 model');
  assert.ok(redacted.svg.includes('Gemini 4 Carbon'), 'Includes Top 2 model');
  assert.ok(redacted.svg.includes('GPT-5.3 Codex'), 'Includes Top 3 model');
  assert.equal(redacted.svg.includes('Gemini Flash'), false, 'Limits recap bar list to Top 3 models');
  assert.ok(redacted.svg.includes('14 个会话'), 'Includes aggregate session count');
  assert.ok(redacted.svg.includes('2 个项目'), 'Includes aggregate workspace count');
  assert.equal(redacted.svg.includes('已脱敏'), false, 'Silently redacts without stamping a redacted badge on the card');
  assert.equal(redacted.svg.includes('项目名称已隐藏'), false, 'Silently hides project names without printing a hidden notice');
  assert.ok(redacted.svg.includes('Antigravity Usage Monitor'), 'Includes subtle brand footer');

  // Strict privacy redaction: private workspace names, paths, and conversation titles are 100% ABSENT
  assert.equal(redacted.svg.includes('top-secret-payroll-core'), false);
  assert.equal(redacted.svg.includes('internal-billing-api'), false);
  assert.equal(redacted.svg.includes('C:\\Users\\alice'), false);
  assert.equal(redacted.svg.includes('Confidential Q4 Merger'), false);
  assert.equal(redacted.fileBaseName.includes('top-secret-payroll-core'), false);

  // Privacy OFF reveals top workspace name while removing redacted badge
  const unredacted = buildPeriodRecapCardSvg(
    {
      consumption,
      modelBreakdown,
      displayCurrency: 'USD',
    },
    { redactPrivate: false, locale: 'en-US', theme: 'light', accentKey: 'blue', nowMs: Date.UTC(2026, 3, 7, 18, 0) }
  );
  assert.equal(unredacted.summary.redactPrivate, false);
  assert.equal(unredacted.summary.theme, 'light');
  assert.ok(unredacted.svg.includes('top-secret-payroll-core'), 'Unredacted mode shows top project label');
  assert.equal(unredacted.svg.includes('Redacted'), false, 'Unredacted mode omits Redacted badge');
  assert.ok(unredacted.svg.includes('#f1f3f6'), 'Light theme uses native panel canvas background');
  assert.ok(unredacted.svg.includes('#ffffff'), 'Light theme uses native white elevated card background');
  assert.equal(redacted.svg.includes('radialGradient'), false, 'Usage summary card omits noisy AI-style radial glow');
  assert.equal(redacted.svg.includes('战报'), false, 'Usage summary card omits gimmicky hype wording');
  assert.equal(unredacted.svg.includes('≈'), false, 'USD display currency suppresses duplicate secondary approx');

  // Dense trendSeries (>16 buckets) renders smooth Bézier area curve + peak circle
  const denseTrend = Array.from({ length: 48 }, (_, i) => ({
    label: `D${i + 1}`,
    tokens: (i + 1) * 100_000,
    calls: 5,
    costUsd: 0.2,
  }));
  const denseCard = buildPeriodRecapCardSvg(
    {
      consumption: { ...consumption, trendSeries: denseTrend },
      modelBreakdown,
    },
    { locale: 'en-US' }
  );
  assert.ok(denseCard.svg.includes('url(#recapSparkGrad)'), 'Dense trend renders area gradient path');
  assert.match(denseCard.svg, / C /, 'Dense trend renders smooth cubic spline path');
});

test('Session receipt card SVG computes peak/avg tok/s without compaction pollution, calculates cache savings, folds >5 models, and enforces privacy ON vs OFF', () => {
  const steps = makeSampleSessionSteps();
  const baseInput = {
    cascadeId: 'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
    title: 'Refactor Secret Trading Engine Auth',
    workspaceName: 'quantum-hedge-fund-private',
    workspacePath: 'D:\\repos\\quantum-hedge-fund-private',
    steps,
    activeConversation: {
      cascadeId: 'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
      title: 'Refactor Secret Trading Engine Auth',
      subagentCount: 2,
    },
    displayCurrency: 'CNY',
    fxStatus: { source: 'builtin', rates: { CNY: 7.2 } },
  };

  // Default redactPrivate = true
  const redacted = buildSessionReceiptCardSvg(baseInput, {
    locale: 'zh-CN',
    theme: 'dark',
    nowMs: Date.UTC(2026, 3, 7, 15, 0),
  });

  assert.equal(redacted.width, 500);
  assert.ok(redacted.height >= 400);
  assert.match(redacted.svg, /^<svg\b[\s\S]*<\/svg>$/);
  assert.equal(redacted.svg.includes('radialGradient'), false, 'Session summary card omits noisy AI-style radial glow');
  assert.equal(redacted.svg.includes('linearGradient'), false, 'Session summary card uses flat native panel surfaces');
  assert.equal(redacted.svg.includes('小票'), false, 'Session summary card omits gimmicky receipt wording');
  assert.equal(redacted.svg.includes('已脱敏'), false, 'Session summary card omits redacted badge');
  assert.equal(redacted.svg.includes('缓存节省'), false, 'Session summary card omits unnecessary cache-saved dollar metric');
  assert.ok(redacted.svg.includes('缓存命中率'), 'Session summary card displays factual cache hit rate');
  assert.equal(redacted.svg.includes('stroke-dasharray'), false, 'Session summary card omits dashed thermal paper lines');
  const sessionLines = redacted.svg.match(/<line\b/g) || [];
  assert.ok(sessionLines.length <= 2, `Session summary card stays minimal with <=2 divider lines (got ${sessionLines.length})`);
  assert.equal(redacted.summary.redactPrivate, true);
  assert.equal(redacted.summary.stepsCount, 4);
  assert.equal(redacted.summary.compactionCount, 1);
  assert.equal(redacted.summary.subagentCount, 2);

  // Compaction step's 999.9 tok/s and 25.0s TTFT MUST be excluded!
  assert.equal(redacted.summary.peakTokPerSec, 118.4);
  assert.ok(redacted.summary.avgTokPerSec > 80 && redacted.summary.avgTokPerSec < 95);
  assert.ok(Math.abs(redacted.summary.avgTtftSec - 0.9) < 0.01);

  // Cache savings includes step 1 ($1.08), step 2 via pooled opus rate ($1.62), and step 4 ($0.27) + compaction step 3 via pooled carbon rate ($0.225)
  assert.ok(redacted.summary.savedCostUsd > 2.5, `Expected accurate cache savings > $2.5, got ${redacted.summary.savedCostUsd}`);

  // Masked title & ZERO leakage of raw title or workspace
  assert.ok(redacted.svg.includes('会话 #a1b2c3d4'), 'Shows calm masked session title');
  assert.ok(redacted.svg.includes('118 tok/s'), 'Shows peak speed');
  assert.ok(redacted.svg.includes('0.9s'), 'Shows avg TTFT');
  assert.ok(redacted.svg.includes('1 次压缩'), 'Shows compaction badge');
  assert.ok(redacted.svg.includes('2 个子代理'), 'Shows subagent badge');
  assert.ok(redacted.svg.includes('Antigravity Usage Monitor'), 'Shows brand footer');
  assert.equal(redacted.svg.includes('Refactor Secret Trading Engine Auth'), false, 'Raw title absent when redacted');
  assert.equal(redacted.svg.includes('quantum-hedge-fund-private'), false, 'Workspace name absent when redacted');
  assert.equal(redacted.svg.includes('D:\\repos'), false, 'Workspace path absent when redacted');
  assert.equal(redacted.fileBaseName.includes('Refactor'), false, 'Filename also redacted');

  // Privacy OFF shows real title & workspace name cleanly
  const unredacted = buildSessionReceiptCardSvg(baseInput, {
    redactPrivate: false,
    locale: 'en-US',
    theme: 'light',
    nowMs: Date.UTC(2026, 3, 7, 15, 0),
  });
  assert.equal(unredacted.summary.redactPrivate, false);
  assert.ok(unredacted.svg.includes('Refactor Secret Trading Engine Auth'), 'Shows real title when privacy OFF');
  assert.ok(unredacted.svg.includes('Project: quantum-hedge-fund-private'), 'Shows workspace when privacy OFF');
  assert.equal(unredacted.svg.includes('D:\\repos'), false, 'Still avoids exposing full raw filesystem path when clean name exists');

  // >5 distinct models fold tail into "Other models (+N)"
  const manyModelSteps = Array.from({ length: 7 }, (_, i) => ({
    stepIndex: i + 1,
    modelLabel: `Model-${i + 1}`,
    modelShort: `m${i + 1}`,
    inputTokens: 1000 * (7 - i),
    cacheReadTokens: 0,
    outputTokens: 200,
    costUsd: 0.1 * (7 - i),
  }));
  const folded = buildSessionReceiptCardSvg(
    { cascadeId: 'fold-1', steps: manyModelSteps },
    { locale: 'en-US' }
  );
  assert.equal(folded.summary.modelsCount, 5);
  assert.ok(folded.svg.includes('Other models (+3)'), 'Folds models beyond top 4 into summary row');
});

test('XML/XSS escaping and SVG color sanitization neutralize malicious inputs across both cards', () => {
  const xssPayload = `<script>alert("xss")</script> & 'evil' \x00\x07`;
  assert.equal(
    escapeSvgXml(xssPayload),
    '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;evil&#39; '
  );
  assert.equal(sanitizeSvgColor('" onload="alert(1)', '#2563eb'), '#2563eb');
  assert.equal(sanitizeSvgColor('hsl(217 84% 53%)', '#2563eb'), 'hsl(217 84% 53%)');
  assert.equal(sanitizeSvgColor('#34d399', '#2563eb'), '#34d399');

  const darkPalette = resolveShareCardPalette({ theme: 'dark', accentKey: 'violet' });
  const lightPalette = resolveShareCardPalette({ theme: 'light', accentKey: 'violet' });
  assert.equal(darkPalette.theme, 'dark');
  assert.equal(lightPalette.theme, 'light');
  assert.notEqual(darkPalette.cardBg, lightPalette.cardBg);
  assert.equal(darkPalette.accent, '#a78bfa');
  assert.equal(lightPalette.accent, '#7c3aed');

  const receipt = buildSessionReceiptCardSvg(
    {
      cascadeId: 'xss-001',
      title: xssPayload,
      workspaceName: `<img src=x onerror="alert(2)"> & "repo"`,
      steps: [
        {
          stepIndex: 1,
          modelLabel: `Model <svg onload="evil()"> & "quote"`,
          modelShort: `Model <svg onload="evil()"> & "quote"`,
          inputTokens: 1000,
          cacheReadTokens: 500,
          outputTokens: 200,
          costUsd: 0.05,
        },
      ],
    },
    { redactPrivate: false, accentColor: `" onload="alert(3)`, locale: 'en-US' }
  );

  assert.equal(receipt.svg.includes('<script'), false, 'No raw <script> tag in SVG');
  assert.equal(receipt.svg.includes('<img'), false, 'No raw <img> tag in SVG');
  assert.doesNotMatch(receipt.svg, /<[^>]*\bonload\s*=/i, 'No injected onload attribute on any SVG tag');
  assert.doesNotMatch(receipt.svg, /<[^>]*\bonerror\s*=/i, 'No injected onerror attribute on any SVG tag');
  assert.ok(receipt.svg.includes('&lt;script&gt;'), 'Escapes angle brackets in title');
  assert.ok(receipt.svg.includes('&amp;'), 'Escapes ampersands cleanly');
  assert.ok(receipt.svg.includes('&quot;'), 'Escapes double quotes cleanly');

  const recap = buildPeriodRecapCardSvg(
    {
      consumption: {
        selectedRange: { key: 'custom', label: `<script>bad()</script> & "span"` },
        account: { totalTokens: 1000, calls: 1, costUsd: 0.01, savedCostUsd: 0, cacheHitPct: 0 },
        topWorkspaces: [{ label: `<b>secret</b> & "ws"` }],
        trendSeries: [],
      },
      modelBreakdown: [{ label: `<script>m</script> & "x"`, calls: 1, totalTokens: 1000, costUsd: 0.01 }],
    },
    { redactPrivate: false, accentColor: `javascript:alert(1)`, locale: 'zh-CN' }
  );
  assert.equal(recap.svg.includes('<script'), false);
  assert.equal(recap.svg.includes('<b>'), false);
  assert.equal(recap.svg.includes('javascript:'), false);
});

test('Backend local-files export whitelist supports strict .png and .svg validation and reveal authorization', async (t) => {
  assert.ok(ALLOWED_EXPORT_EXTENSIONS.includes('.png'));
  assert.ok(ALLOWED_EXPORT_EXTENSIONS.includes('.svg'));

  const safePng = sanitizeLocalExportFilename('../../evil<script>.exe', 'image/png');
  assert.equal(safePng.ext, '.png');
  assert.equal(safePng.fileName.includes('..'), false);
  assert.equal(safePng.fileName.includes('/'), false);

  const safeSvg = sanitizeLocalExportFilename('card.svg', 'image/svg+xml');
  assert.equal(safeSvg.ext, '.svg');

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ag-recap-export-'));
  t.after(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  // Valid base64 PNG writes exact bytes and authorizes reveal
  const okPng = writeLocalExportFile(
    {
      filename: '用量概览-近7天.png',
      content: Buffer.from(VALID_PNG_BYTES).toString('base64'),
      encoding: 'base64',
      mimeType: 'image/png',
    },
    { overrideDir: tempDir }
  );
  assert.equal(okPng.ok, true);
  assert.equal(okPng.status, 200);
  assert.equal(okPng.fileName, '用量概览-近7天.png');
  const savedBytes = readFileSync(okPng.filePath);
  assert.equal(savedBytes.length, VALID_PNG_BYTES.length);
  assert.equal(savedBytes[0], 0x89);
  assert.equal(savedBytes[1], 0x50);

  const revealCalls = [];
  const rev = revealLocalExportFile(okPng.filePath, {
    platform: 'win32',
    spawnFn: (cmd, args) => {
      revealCalls.push({ cmd, args });
      return { on() {}, unref() {} };
    },
  });
  assert.equal(rev.ok, true);
  assert.equal(revealCalls.length, 1);

  // Corrupt non-PNG payload disguised as .png -> 400
  const badPng = writeLocalExportFile(
    {
      filename: 'fake.png',
      content: Buffer.from('not-a-real-png').toString('base64'),
      encoding: 'base64',
      mimeType: 'image/png',
    },
    { overrideDir: tempDir }
  );
  assert.equal(badPng.ok, false);
  assert.equal(badPng.status, 400);

  // Non-base64 .png rejected -> 400
  const plainPng = writeLocalExportFile(
    { filename: 'plain.png', content: 'raw text', mimeType: 'image/png' },
    { overrideDir: tempDir }
  );
  assert.equal(plainPng.ok, false);
  assert.equal(plainPng.status, 400);

  // Valid SVG via bridge route /api/export-file -> 200
  const apiSvgRes = await dispatchBridgeApiRequest(
    '/api/export-file',
    'POST',
    {
      filename: 'session-receipt-a1b2c3d4.svg',
      content: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
      mimeType: 'image/svg+xml;charset=utf-8',
    },
    { exportDir: tempDir }
  );
  assert.equal(apiSvgRes.status, 200);
  const parsedSvgRes = JSON.parse(apiSvgRes.body);
  assert.equal(parsedSvgRes.ok, true);
  assert.equal(parsedSvgRes.fileName, 'session-receipt-a1b2c3d4.svg');

  // Non-SVG text disguised as .svg -> 400
  const badSvg = writeLocalExportFile(
    { filename: 'evil.svg', content: '<html>not svg</html>', mimeType: 'image/svg+xml' },
    { overrideDir: tempDir }
  );
  assert.equal(badSvg.ok, false);
  assert.equal(badSvg.status, 400);
});

test('ConsumptionView and StepsDetailView wire ShareRecapModal with privacy ON by default, live theme/privacy toggles, PNG export, and graceful fallbacks', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevImage = globalThis.Image;
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevClipboardItem = globalThis.ClipboardItem;
  const prevLocale = i18nStore.getState().locale;
  const prevTel = { ...telemetryStore.getState() };
  const prevUi = { ...uiStore.getState() };

  let canvasMode = 'png'; // 'png' | 'unavailable'
  const { document } = createMockDom({
    onCreateElement: (node, tag) => {
      if (String(tag).toLowerCase() === 'canvas') {
        node.getContext = () =>
          canvasMode === 'png'
            ? {
                clearRect() {},
                scale() {},
                drawImage() {},
              }
            : null;
        node.toBlob = (cb) => {
          if (canvasMode !== 'png') return cb(null);
          cb({
            type: 'image/png',
            arrayBuffer: async () => VALID_PNG_BYTES.buffer.slice(0),
          });
        };
      }
    },
  });
  globalThis.document = document;

  const apiCalls = [];
  const clipboardImages = [];
  const clipboardTexts = [];
  let allowImageClipboard = true;

  globalThis.window = {
    location: { pathname: '/' },
    matchMedia: () => ({ matches: true }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    sidecar: {
      fetch: async (url, init) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        apiCalls.push({ url: String(url), body });
        if (String(url).includes('/api/export-file')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              filePath: `C:\\Users\\test\\Downloads\\${body.filename}`,
              fileName: body.filename,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };

  globalThis.Image = class MockImage {
    set src(val) {
      this._src = val;
      if (canvasMode === 'png') {
        queueMicrotask(() => this.onload?.());
      } else {
        queueMicrotask(() => this.onerror?.());
      }
    }
    get src() {
      return this._src;
    }
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        write: async (items) => {
          if (!allowImageClipboard) {
            const err = new Error('Denied');
            err.name = 'NotAllowedError';
            throw err;
          }
          clipboardImages.push(items);
        },
        writeText: async (text) => {
          clipboardTexts.push(text);
        },
      },
    },
  });
  globalThis.ClipboardItem = class MockClipboardItem {
    constructor(map) {
      this.map = map;
    }
  };

  let consView = null;
  let stepsView = null;
  t.after(() => {
    consView?.destroy();
    stepsView?.destroy();
    dismissUiToast();
    setI18nLanguage(prevLocale);
    telemetryStore.setState(prevTel, { sync: true });
    uiStore.setState(prevUi, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Image = prevImage;
    globalThis.ClipboardItem = prevClipboardItem;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  });

  setI18nLanguage('zh-CN');
  const sampleConsumption = makeSampleConsumption();
  const sampleModels = makeSampleModelBreakdown();
  const sampleSteps = makeSampleSessionSteps();

  telemetryStore.setState(
    {
      selectedTimeRange: '7d',
      telemetry: {
        settings: {
          displayCurrency: 'CNY',
          themeAccent: 'blue',
          stepTableColumns: ['step', 'model', 'tps', 'cost'],
        },
        fxStatus: { source: 'builtin', rates: { CNY: 7.2 } },
        consumption: {
          ...sampleConsumption,
          sourcesBreakdown: [],
          monthlyYear: 2026,
          monthlySeries: [],
        },
        modelBreakdown: sampleModels,
        conversations: [
          {
            cascadeId: 'a1b2c3d4-9999-4444-8888-deadbeef0001',
            title: 'Private Secret Session Title',
            workspaceName: 'private-monorepo',
            workspacePath: 'F:\\secret\\private-monorepo',
          },
        ],
        activeConversation: {
          cascadeId: 'a1b2c3d4-9999-4444-8888-deadbeef0001',
          title: 'Private Secret Session Title',
          stepCount: sampleSteps.length,
          subagentCount: 1,
          recentSteps: sampleSteps,
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );

  // 1. ConsumptionView -> ActionMenu -> Share Recap Card modal
  uiStore.setState({ activeView: 'consumption', monitorVisible: true }, { sync: true });
  consView = ConsumptionView();
  document.body.appendChild(consView.el);

  const consMenu = consView.refs.consExportMenu;
  const shareCardItem = consMenu.refs.getItemBtn('share_card');
  assert.ok(shareCardItem, 'ConsumptionView export menu exposes share_card item');
  assert.equal(consView.refs.shareRecapModal.refs.isOpen(), false);

  shareCardItem.dispatchEvent({ type: 'click', stopPropagation() {} });
  const consModal = consView.refs.shareRecapModal;
  assert.equal(consModal.refs.isOpen(), true);
  assert.equal(consModal.el.hasAttribute('hidden'), false);
  assert.equal(consModal.refs.getState().mode, 'period_recap');
  assert.equal(consModal.refs.getState().redactPrivate, true, 'Privacy redaction defaults to ON');
  assert.equal(
    consModal.refs.getCurrentCard().svg.includes('top-secret-payroll-core'),
    false,
    'Live preview SVG redacts workspace names by default'
  );

  // Toggle privacy OFF via ToggleSwitch button click
  const privBtns = consModal.refs.privacyToggle.el.querySelectorAll('.seg-btn');
  const privOffBtn = privBtns.find((b) => b.getAttribute('data-seg-value') === 'off');
  assert.ok(privOffBtn);
  privOffBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(consModal.refs.getState().redactPrivate, false);
  assert.equal(
    consModal.refs.getCurrentCard().svg.includes('top-secret-payroll-core'),
    true,
    'Turning privacy OFF reveals project label in preview SVG'
  );

  // Toggle theme to light via ToggleSwitch button click
  const themeBtns = consModal.refs.themeToggle.el.querySelectorAll('.seg-btn');
  const lightBtn = themeBtns.find((b) => b.getAttribute('data-seg-value') === 'light');
  assert.ok(lightBtn);
  lightBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(consModal.refs.getState().cardTheme, 'light');
  assert.ok(consModal.refs.getCurrentCard().svg.includes('#f1f3f6'));

  // Save PNG posts base64 PNG to /api/export-file
  consModal.refs.savePngBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 25));
  const pngExportCall = apiCalls.find((c) => String(c.body?.filename || '').endsWith('.png'));
  assert.ok(pngExportCall, 'Save PNG sends .png export to /api/export-file');
  assert.equal(pngExportCall.body.encoding, 'base64');
  assert.equal(pngExportCall.body.mimeType, 'image/png');
  assert.equal(uiStore.getState().toast?.actionLabel, '打开位置');

  // Copy Image writes PNG ClipboardItem
  consModal.refs.copyBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(clipboardImages.length, 1, 'Copy Image writes image/png ClipboardItem');
  assert.ok(clipboardImages[0][0].map['image/png']);
  assert.equal(uiStore.getState().toast?.message, '已复制图片到剪贴板');

  // Graceful fallback when Canvas/Image & Image Clipboard are unavailable
  canvasMode = 'unavailable';
  allowImageClipboard = false;
  const directFail = await renderSvgToPngBytes('<svg></svg>');
  assert.equal(directFail.ok, false);

  consModal.refs.savePngBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 25));
  const svgFallbackCall = apiCalls.find((c) => String(c.body?.filename || '').endsWith('.svg'));
  assert.ok(svgFallbackCall, 'Gracefully falls back to saving .svg when Canvas unavailable');
  assert.equal(uiStore.getState().toast?.message, '当前环境暂不支持 PNG 渲染，已自动保存为 SVG');

  consModal.refs.copyBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(clipboardTexts.length, 1, 'Falls back to copying SVG markup to text clipboard');
  assert.match(clipboardTexts[0], /^<svg\b/);
  assert.equal(uiStore.getState().toast?.message, '已复制 SVG 代码（当前环境暂不支持图片剪贴板）');

  // Escape closes modal cleanly
  document.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(consModal.refs.isOpen(), false);
  assert.equal(consModal.el.hasAttribute('hidden'), true);

  // 2. StepsDetailView -> ActionMenu -> Session Receipt modal
  uiStore.setState({ activeView: 'steps', stepsSubTab: 'steps', monitorVisible: true }, { sync: true });
  stepsView = StepsDetailView();
  document.body.appendChild(stepsView.el);

  const stepsMenu = stepsView.refs.stepsExportMenu;
  const receiptItem = stepsMenu.refs.getItemBtn('share_receipt');
  assert.ok(receiptItem, 'StepsDetailView export menu exposes share_receipt item');

  receiptItem.dispatchEvent({ type: 'click', stopPropagation() {} });
  const stepsModal = stepsView.refs.shareRecapModal;
  assert.equal(stepsModal.refs.isOpen(), true);
  assert.equal(stepsModal.refs.getState().mode, 'session_receipt');
  assert.equal(stepsModal.refs.getState().redactPrivate, true, 'Session receipt privacy defaults to ON');
  const receiptSvgRedacted = stepsModal.refs.getCurrentCard().svg;
  assert.ok(receiptSvgRedacted.includes('会话 #a1b2c3d4'));
  assert.equal(receiptSvgRedacted.includes('Private Secret Session Title'), false);
  assert.equal(receiptSvgRedacted.includes('private-monorepo'), false);

  // Turning privacy OFF reveals real session title & workspace from telemetry conversations lookup
  stepsModal.refs.setRedactPrivate(false);
  const receiptSvgOpen = stepsModal.refs.getCurrentCard().svg;
  assert.ok(receiptSvgOpen.includes('Private Secret Session Title'));
  assert.ok(receiptSvgOpen.includes('项目：private-monorepo'));

  // Switching away from steps view automatically closes modal
  uiStore.setState({ activeView: 'overview' }, { sync: true });
  assert.equal(stepsModal.refs.isOpen(), false);
});
