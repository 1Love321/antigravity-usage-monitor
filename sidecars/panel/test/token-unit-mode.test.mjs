import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import {
  DEFAULT_SETTINGS_SCHEMA,
  DEFAULT_TOKEN_UNIT_MODE,
  TOKEN_UNIT_MODES,
  normalizeFullSettings,
  normalizeTokenUnitMode,
} from '../backend/settings/schema.mjs';
import {
  formatCompactTokens,
  formatTokensWithUnit,
  resolveTokenUnitProfile,
} from '../shared/telemetry-display-rules.mjs';
import {
  formatTokens,
  formatTokensPrecise,
  getEffectiveTokenUnitSig,
  getTokenUnitMode,
  setTokenUnitMode,
} from '../src/core/formatters.js';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import { setI18nLanguage } from '../src/i18n/index.js';
import { SettingsGeneralTab } from '../src/views/settings/SettingsGeneralTab.js';
import { ConsumptionView } from '../src/views/ConsumptionView.js';
import { createTrendAreaChart } from '../src/components/charts/TrendAreaChart.js';
import { createSessionLineChart } from '../src/components/charts/SessionLineChart.js';
import { createModelFitChart } from '../src/components/charts/ModelFitChart.js';
import { SafetyMonitorCard } from '../src/components/widgets/SafetyMonitorCard.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { renderCliUsageReport } from '../backend/cli/usage-render.mjs';

test('tokenUnitMode schema defaults to compact (k/M/B) and normalizes aliases safely', () => {
  assert.deepEqual([...TOKEN_UNIT_MODES], ['compact', 'cjk', 'auto']);
  assert.equal(DEFAULT_TOKEN_UNIT_MODE, 'compact');
  assert.equal(DEFAULT_SETTINGS_SCHEMA.tokenUnitMode, 'compact');

  assert.equal(normalizeTokenUnitMode(undefined), 'compact');
  assert.equal(normalizeTokenUnitMode(''), 'compact');
  assert.equal(normalizeTokenUnitMode('unknown'), 'compact');
  assert.equal(normalizeTokenUnitMode('kmb'), 'compact');
  assert.equal(normalizeTokenUnitMode('cjk'), 'cjk');
  assert.equal(normalizeTokenUnitMode('zh'), 'cjk');
  assert.equal(normalizeTokenUnitMode('wan_yi'), 'cjk');
  assert.equal(normalizeTokenUnitMode('auto'), 'auto');
  assert.equal(normalizeTokenUnitMode('locale'), 'auto');

  const fullDefault = normalizeFullSettings({});
  assert.equal(fullDefault.tokenUnitMode, 'compact');
  const fullCjk = normalizeFullSettings({ tokenUnitMode: 'cjk' });
  assert.equal(fullCjk.tokenUnitMode, 'cjk');
});

test('formatTokensWithUnit and formatCompactTokens format compact, cjk, and auto modes across rounding boundaries', () => {
  // 1. Default compact mode (k/M/B) remains identical to upstream
  assert.equal(formatCompactTokens(4_400), '4.4k');
  assert.equal(formatCompactTokens(80_000), '80.0k');
  assert.equal(formatCompactTokens(999_950), '1.0M');
  assert.equal(formatCompactTokens(999_950_000), '1.00B');

  // 2. CJK mode: zh-CN 万/亿 with rounding boundaries & trailing zero trimming
  const cnCompact = (n) => formatTokensWithUnit(n, { tokenUnitMode: 'cjk', locale: 'zh-CN', precise: false });
  const cnPrecise = (n) => formatTokensWithUnit(n, { tokenUnitMode: 'cjk', locale: 'zh-CN', precise: true });

  assert.equal(cnCompact(0), '0');
  assert.equal(cnCompact(4_400), '4400');
  assert.equal(cnCompact(9_994), '9994');
  assert.equal(cnCompact(9_995), '1万');
  assert.equal(cnPrecise(9_995), '1万');
  assert.equal(cnCompact(79_100), '7.9万');
  assert.equal(cnPrecise(79_100), '7.91万');
  assert.equal(cnCompact(80_000), '8万');
  assert.equal(cnPrecise(140_000), '14万');
  assert.equal(cnCompact(520_000), '52万');
  assert.equal(cnCompact(99_994_999), '9999.5万');
  assert.equal(cnCompact(99_995_000), '1亿');
  assert.equal(cnPrecise(99_995_000), '1亿');
  assert.equal(cnPrecise(150_000_000), '1.5亿');
  assert.equal(cnPrecise(1_250_000_000), '12.5亿');

  // 3. Locale-specific CJK characters: zh-TW 萬/億, ja-JP 万/億, non-CJK fallback in cjk mode
  assert.equal(
    formatTokensWithUnit(125_000_000, { tokenUnitMode: 'cjk', locale: 'zh-TW', precise: true }),
    '1.25億'
  );
  assert.equal(
    formatTokensWithUnit(79_100, { tokenUnitMode: 'cjk', locale: 'zh-TW', precise: true }),
    '7.91萬'
  );
  assert.equal(
    formatTokensWithUnit(125_000_000, { tokenUnitMode: 'cjk', locale: 'ja-JP', precise: true }),
    '1.25億'
  );
  assert.equal(
    formatTokensWithUnit(79_100, { tokenUnitMode: 'cjk', locale: 'ja-JP', precise: true }),
    '7.91万'
  );
  assert.equal(
    formatTokensWithUnit(125_000_000, { tokenUnitMode: 'cjk', locale: 'en-US', precise: true }),
    '1.25亿'
  );

  // 4. Auto mode follows UI language
  assert.deepEqual(resolveTokenUnitProfile('auto', 'zh-CN'), { tenThousand: '万', hundredMillion: '亿' });
  assert.deepEqual(resolveTokenUnitProfile('auto', 'zh-TW'), { tenThousand: '萬', hundredMillion: '億' });
  assert.equal(resolveTokenUnitProfile('auto', 'en-US'), null);
  assert.equal(
    formatTokensWithUnit(125_000_000, { tokenUnitMode: 'auto', locale: 'en-US', precise: true }),
    '125.00M'
  );
  assert.equal(
    formatTokensWithUnit(125_000_000, { tokenUnitMode: 'auto', locale: 'zh-CN', precise: true }),
    '1.25亿'
  );
});

test('frontend formatters, settings backup, and telemetry reconciliation respond to tokenUnitMode', (t) => {
  const prevMode = getTokenUnitMode();
  t.after(() => {
    setTokenUnitMode(prevMode);
    setI18nLanguage('auto');
  });

  setI18nLanguage('zh-CN');
  setTokenUnitMode('compact');
  assert.equal(getEffectiveTokenUnitSig('zh-CN'), 'kmb');
  assert.equal(formatTokens(80_000), '80.0k');
  assert.equal(formatTokensPrecise(1_250_000_000), '1.25B');

  setTokenUnitMode('cjk');
  assert.equal(getEffectiveTokenUnitSig('zh-CN'), '万/亿');
  assert.equal(formatTokens(80_000), '8万');
  assert.equal(formatTokensPrecise(79_100), '7.91万');
  assert.equal(formatTokensPrecise(1_250_000_000), '12.5亿');

  // Backup export & import roundtrip
  const exported = buildExportableSettingsJson({
    ...DEFAULT_SETTINGS_SCHEMA,
    tokenUnitMode: 'cjk',
  });
  const parsed = parseImportedSettingsJson(exported);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.patch.tokenUnitMode, 'cjk');

  // Telemetry equivalence must detect tokenUnitMode changes
  const baseTel = {
    settings: { ...DEFAULT_SETTINGS_SCHEMA, tokenUnitMode: 'compact' },
    activeConversation: null,
  };
  const nextTel = {
    settings: { ...DEFAULT_SETTINGS_SCHEMA, tokenUnitMode: 'cjk' },
    activeConversation: null,
  };
  assert.equal(isEquivalentTelemetry(baseTel, nextTel), false);
});

test('SettingsGeneralTab renders Token Usage Unit selector, updates formatter immediately, and persists patch', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevMode = getTokenUnitMode();
  const { document, window } = createMockDom();
  globalThis.document = document;
  globalThis.window = window;

  const savedPatches = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/settings') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      savedPatches.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          settings: normalizeFullSettings(body),
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  let tab = null;
  t.after(() => {
    tab?.destroy?.();
    setTokenUnitMode(prevMode);
    setI18nLanguage('auto');
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  setI18nLanguage('zh-CN');
  setTokenUnitMode('compact');
  tab = SettingsGeneralTab({});
  tab.refs.renderSettings({
    ...DEFAULT_SETTINGS_SCHEMA,
    language: 'zh-CN',
    tokenUnitMode: 'compact',
  });

  assert.ok(tab.refs.tokenUnitSelect, 'SettingsGeneralTab must expose tokenUnitSelect ref');
  assert.match(tab.el.textContent, /Token 用量单位/);
  const triggerBtn = tab.refs.tokenUnitSelect.el.querySelector('.select-trigger');
  assert.ok(triggerBtn);
  assert.match(triggerBtn.querySelector('.select-label')?.textContent || '', /国际简写/);

  // Switch to cjk mode via CustomSelect option button
  triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  const options = Array.from(tab.refs.tokenUnitSelect.el.querySelectorAll('.select-option'));
  assert.equal(options.length, 3, 'Token Usage Unit dropdown must render 3 unit modes');
  const cjkOpt = options.find((btn) => /中文单位/.test(btn.textContent || ''));
  assert.ok(cjkOpt, 'cjk option must be rendered in Token Usage Unit dropdown');
  cjkOpt.dispatchEvent({ type: 'click', stopPropagation() {} });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getTokenUnitMode(), 'cjk');
  assert.equal(formatTokensPrecise(150_000_000), '1.5亿');
  assert.match(triggerBtn.querySelector('.select-label')?.textContent || '', /中文单位/);
  assert.ok(
    savedPatches.some((p) => p.tokenUnitMode === 'cjk'),
    'changing token unit must persist { tokenUnitMode: "cjk" }'
  );
});

test('CLI usage report respects settings.tokenUnitMode for zh-CN cjk formatting', () => {
  const baseReport = {
    view: 'overview',
    range: '7d',
    source: 'all',
    hasData: true,
    nowMs: Date.now(),
    settings: {
      language: 'zh-CN',
      displayCurrency: 'USD',
      tokenUnitMode: 'cjk',
    },
    windows: {
      today: { totalTokens: 80_000, cacheHitPct: 50, costUsd: 0.5, calls: 2, sessions: 1, unpricedCalls: 0 },
      '7d': { totalTokens: 150_000_000, cacheHitPct: 60, costUsd: 12, calls: 20, sessions: 5, unpricedCalls: 0 },
    },
    models: [],
    sources: [],
    workspaces: [],
  };

  const cjkOut = renderCliUsageReport(baseReport, { language: 'zh-CN', color: false });
  assert.match(cjkOut, /8万/);
  assert.match(cjkOut, /1\.5亿/);

  const compactOut = renderCliUsageReport(
    { ...baseReport, settings: { ...baseReport.settings, tokenUnitMode: 'compact' } },
    { language: 'zh-CN', color: false }
  );
  assert.match(compactOut, /80\.0k/);
  assert.match(compactOut, /150\.0M/);
});

test('ConsumptionView, SafetyMonitorCard, and charts re-render when tokenUnitMode changes on unchanged data', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevMode = getTokenUnitMode();
  const prevTelState = telemetryStore.getState();
  const prevUiState = uiStore.getState();
  const { document, window } = createMockDom();
  globalThis.document = document;
  globalThis.window = window;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, presets: {} }) });

  let view = null;
  let trendChart = null;
  let lineChart = null;
  let fitChart = null;
  let safetyCard = null;
  let koTab = null;

  t.after(() => {
    view?.destroy?.();
    trendChart?.destroy?.();
    lineChart?.destroy?.();
    fitChart?.destroy?.();
    safetyCard?.destroy?.();
    koTab?.destroy?.();
    telemetryStore.setState(prevTelState);
    uiStore.setState(prevUiState);
    setTokenUnitMode(prevMode);
    setI18nLanguage('auto');
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  setI18nLanguage('zh-CN');
  setTokenUnitMode('compact');

  // 1. TrendAreaChart peak badge updates on tokenUnitMode change with identical series
  trendChart = createTrendAreaChart();
  const trendSlots = [
    { startMs: Date.parse('2026-12-01T00:00:00Z'), label: '12/01', tokens: 80_000, inputTokens: 60_000, outputTokens: 20_000, costUsd: 0.4, calls: 2 },
    { startMs: Date.parse('2026-12-02T00:00:00Z'), label: '12/02', tokens: 150_000_000, inputTokens: 100_000_000, outputTokens: 50_000_000, costUsd: 12, calls: 8 },
  ];
  trendChart.update(trendSlots);
  assert.match(trendChart.el.textContent, /150\.00M/);
  setTokenUnitMode('cjk');
  trendChart.update(trendSlots);
  assert.match(trendChart.el.textContent, /1\.5亿/);
  assert.doesNotMatch(trendChart.el.textContent, /150\.00M/);

  // 2. SessionLineChart summaryBadge and multi-series legend update on tokenUnitMode change
  setTokenUnitMode('compact');
  lineChart = createSessionLineChart();
  const sampleSteps = [
    { stepIndex: 1, modelKey: 'm-a', modelShort: 'Model A', inputTokens: 40_000, cacheReadTokens: 10_000, outputTokens: 30_000, contextTokens: 80_000, tokPerSec: 50, ttftSec: 1.2 },
    { stepIndex: 2, modelKey: 'm-b', modelShort: 'Model B', inputTokens: 60_000, cacheReadTokens: 20_000, outputTokens: 40_000, contextTokens: 120_000, tokPerSec: 60, ttftSec: 1.0 },
  ];
  const resCompact = lineChart.update({ steps: sampleSteps, metric: 'totalTokens', modelGroupKeys: ['Model A', 'Model B'] });
  assert.match(resCompact.summaryBadge, /200\.0k/);
  assert.match(lineChart.el.textContent, /80\.0k/);
  setTokenUnitMode('cjk');
  const resCjk = lineChart.update({ steps: sampleSteps, metric: 'totalTokens', modelGroupKeys: ['Model A', 'Model B'] });
  assert.match(resCjk.summaryBadge, /20万/);
  assert.match(lineChart.el.textContent, /8万/);

  // 3. ModelFitChart does not stay pinned on stale dataPreSig when tokenUnitMode changes
  setTokenUnitMode('compact');
  fitChart = createModelFitChart();
  const fitCompact = fitChart.update({ steps: sampleSteps, metric: 'tps', modelGroupKeys: ['Model A'] });
  assert.equal(fitCompact.sampleCount, 1);
  setTokenUnitMode('cjk');
  const fitCjk = fitChart.update({ steps: sampleSteps, metric: 'tps', modelGroupKeys: ['Model A'] });
  assert.equal(fitCjk.sampleCount, 1);

  // 4. SafetyMonitorCard token range updates on tokenUnitMode change
  setTokenUnitMode('compact');
  safetyCard = SafetyMonitorCard({});
  const safetyArgs = {
    enabled: true,
    safetyMonitor: {
      enabled: true,
      window5h: { flashLiteCalls: 3, heavyCalls: 1, totalStreamGen: 4, hiddenStreamGen: 1, estInputTokensLower: 20_000, estInputTokensUpper: 80_000 },
      alerts: {},
    },
    safetyRange: { flashLiteCalls: 3, heavyCalls: 1, totalStreamGen: 4, hiddenStreamGen: 1, estInputTokensLower: 20_000, estInputTokensUpper: 80_000 },
    rangeKey: 'today',
    rangeLabel: '今日',
    dateSpan: '12/02',
  };
  safetyCard.refs.update(safetyArgs);
  assert.match(safetyCard.el.textContent, /20\.0k/);
  assert.match(safetyCard.el.textContent, /80\.0k/);
  setTokenUnitMode('cjk');
  safetyCard.refs.update(safetyArgs);
  assert.match(safetyCard.el.textContent, /2万/);
  assert.match(safetyCard.el.textContent, /8万/);

  // 5. ConsumptionView renderTuple invalidates when settings.tokenUnitMode changes on identical consumption object
  setTokenUnitMode('compact');
  uiStore.setState({ activeTab: 'consumption', activeView: 'consumption', settingsOpen: false });
  const sharedCons = {
    revision: 1,
    range: '7d',
    account: {
      totalTokens: 150_000_000,
      inputTokens: 80_000_000,
      cacheReadTokens: 50_000_000,
      outputTokens: 20_000_000,
      thinkingTokens: 5_000_000,
      responseTokens: 15_000_000,
      cacheHitPct: 38.5,
      costUsd: 12.5,
      calls: 10,
      sessions: 2,
    },
    trendSeries: trendSlots,
    topConversations: [],
    topWorkspaces: [],
    sourcesBreakdown: [],
    monthlyYear: 2026,
    monthlySeries: [],
  };
  const sharedModels = [];
  telemetryStore.setState({
    range: '7d',
    telemetry: {
      settings: { ...DEFAULT_SETTINGS_SCHEMA, language: 'zh-CN', tokenUnitMode: 'compact' },
      consumption: sharedCons,
      modelBreakdown: sharedModels,
      quotas: { pools: [] },
      endpoint: { isRemote: false },
    },
  });
  view = ConsumptionView({});
  assert.match(view.el.textContent, /150\.00M/);

  setTokenUnitMode('cjk');
  telemetryStore.setState(
    {
      telemetry: {
        ...telemetryStore.getState().telemetry,
        settings: { ...DEFAULT_SETTINGS_SCHEMA, language: 'zh-CN', tokenUnitMode: 'cjk' },
      },
    },
    { sync: true }
  );
  await Promise.resolve();
  assert.match(view.el.textContent, /1\.5亿/);
  assert.doesNotMatch(view.el.textContent, /150\.00M/);

  // 6. ko-KR selector label matches actual 万 / 亿 output instead of mixing Hangul 만 / 억
  setI18nLanguage('ko-KR');
  setTokenUnitMode('compact');
  koTab = SettingsGeneralTab({});
  koTab.refs.renderSettings({
    ...DEFAULT_SETTINGS_SCHEMA,
    language: 'ko-KR',
    tokenUnitMode: 'compact',
  });
  const koTrigger = koTab.refs.tokenUnitSelect.el.querySelector('.select-trigger');
  koTrigger.dispatchEvent({ type: 'click', stopPropagation() {} });
  const koOpts = Array.from(koTab.refs.tokenUnitSelect.el.querySelectorAll('.select-option')).map(
    (el) => el.textContent || ''
  );
  const koCjkText = koOpts.find((txt) => txt.includes('万 / 亿'));
  assert.ok(koCjkText, 'ko-KR cjk option must display 万 / 亿 units');
  assert.doesNotMatch(koCjkText, /만 \/ 억/, 'ko-KR cjk option must not claim Hangul 만 / 억 when outputting 万 / 亿');
});
