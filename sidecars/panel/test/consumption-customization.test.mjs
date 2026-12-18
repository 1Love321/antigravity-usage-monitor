/**
 * @fileoverview Comprehensive regression suite for Consumption View Customization:
 * 1. Schema normalization, defaults, sparse diffing, presets (`default_full` & `compact_focus`),
 *    and portable settings backup round-trip;
 * 2. Overview matrix adaptive grid (1..9 cells), extended metrics, and shared `metricStageRules`;
 * 3. Adaptive toolbar promotion (embedded when `overview` is first; standalone top bar when moved/hidden);
 * 4. Per-card sub-element customization across Trend (>90d force-line), Ranking (single tab, limits,
 *    row parts), Congestion (`is-hide-baseline`, limits), Sources, Monthly, and Safety;
 * 5. Hidden-module data-prep skip optimization in `consumptionViewModel`;
 * 6. 5-tab `SettingsStructureTab` integration with 1:1 `ConsumptionSettingsSection` preview and reset.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockDom } from './mock-dom.mjs';
import {
  BUILT_IN_STRUCTURE_PRESETS,
  CONSUMPTION_MODULE_KEYS,
  CONSUMPTION_OVERVIEW_METRIC_KEYS,
  CONSUMPTION_TIME_RANGE_KEYS,
  DEFAULT_CONSUMPTION_DEFAULT_RANGE,
  DEFAULT_CONSUMPTION_MODULES,
  DEFAULT_CONSUMPTION_OVERVIEW_METRICS,
  DEFAULT_CONSUMPTION_TIME_RANGES,
  normalizeConsumptionDefaultRange,
  normalizeConsumptionModuleConfigs,
  normalizeConsumptionModules,
  normalizeConsumptionOverviewMetrics,
  normalizeConsumptionTimeRanges,
  normalizeStructurePresetSnapshot,
  resolveConsumptionComputeFlags,
  resolveEffectiveConsumptionModuleConfigs,
  resolveMetricStageFamilyForKey,
} from '../shared/settings-normalization.mjs';
import { backendHarness } from './backend-harness.mjs';
import { normalizeFullSettings } from '../backend/settings/schema.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { setI18nLanguage } from '../src/i18n/index.js';
import { buildStructurePreviewTelemetry } from '../src/components/settings/structurePreviewMock.js';
import {
  computeConsumptionOverviewStats,
  patchStageToneClasses,
  resolveConsumptionMatrixCols,
  resolveConsumptionOverviewMetricCell,
} from '../src/registries/consumptionRegistry.js';
import { createConsumptionViewModel } from '../src/features/consumption/consumptionViewModel.js';
import { createConsumptionCanvasHost } from '../src/features/consumption/ConsumptionCanvasHost.js';
import { SettingsStructureTab } from '../src/views/settings/SettingsStructureTab.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import { getViewTabs, uiStore } from '../src/store/uiStore.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { App } from '../src/App.js';

function setupDomEnv(t) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const { document } = createMockDom();
  const winListeners = new Map();
  const win = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: 'http://localhost:3999/', pathname: '/' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    getComputedStyle() {
      return { getPropertyValue: () => '', paddingLeft: '0px', paddingRight: '0px' };
    },
  };
  globalThis.document = document;
  globalThis.window = win;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, settings: {} }),
  });
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });
  return { document, window: win };
}

function findAll(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const ch of root.children || []) findAll(ch, pred, out);
  return out;
}

test('consumption schema normalization, sparse module configs, presets, and backup round-trip', () => {
  assert.deepEqual(normalizeConsumptionModules(['invalid', '']), [...DEFAULT_CONSUMPTION_MODULES]);
  assert.deepEqual(normalizeConsumptionModules(['ranking', 'overview', 'ranking', 'bad']), [
    'ranking',
    'overview',
  ]);

  assert.deepEqual(normalizeConsumptionOverviewMetrics([]), [...DEFAULT_CONSUMPTION_OVERVIEW_METRICS]);
  const maxed = normalizeConsumptionOverviewMetrics([...CONSUMPTION_OVERVIEW_METRIC_KEYS]);
  assert.equal(maxed.length, 9);

  assert.deepEqual(normalizeConsumptionTimeRanges(['7d', 'cycle', '7d', 'bad']), ['7d', 'cycle']);
  assert.equal(normalizeConsumptionDefaultRange('invalid'), DEFAULT_CONSUMPTION_DEFAULT_RANGE);
  assert.equal(normalizeConsumptionDefaultRange('7d'), '7d');

  // Sparse diff removes defaults and clamps invalid values
  const sparse = normalizeConsumptionModuleConfigs({
    toolbar: { showDateSpan: true, showExport: false },
    overview: { showHeader: true, showSegBar: false },
    trend: { heatmapThresholdMode: 'line', defaultHeatmapMode: 'week', showHint: false },
    ranking: {
      visibleTabs: ['sessions'],
      defaultTab: 'models', // invalid since models hidden -> auto corrected to 'sessions'
      modelsLimit: 3,
      showTokenFoot: false,
      showSharePill: true,
    },
    congestion: { showBaselineCol: false, modelsLimit: 0 },
    sources: { showCalls: false },
    monthly: { showTopCost: false, showBottomTokens: true },
    safety: { showAlertBanner: false, showBottomRow: false },
  });
  assert.deepEqual(sparse.toolbar, { showExport: false });
  assert.deepEqual(sparse.overview, { showSegBar: false });
  assert.deepEqual(sparse.trend, {
    showHint: false,
    heatmapThresholdMode: 'line',
    defaultHeatmapMode: 'week',
  });
  assert.deepEqual(sparse.ranking, {
    showTokenFoot: false,
    visibleTabs: ['sessions'],
    defaultTab: 'sessions',
    modelsLimit: 3,
  });
  assert.deepEqual(sparse.congestion, { showBaselineCol: false, modelsLimit: 0 });
  assert.deepEqual(sparse.sources, { showCalls: false });
  assert.deepEqual(sparse.monthly, { showTopCost: false });
  assert.deepEqual(sparse.safety, { showAlertBanner: false, showBottomRow: false });

  const eff = resolveEffectiveConsumptionModuleConfigs({ consumptionModuleConfigs: sparse });
  assert.equal(eff.toolbar.showDateSpan, true);
  assert.equal(eff.toolbar.showExport, false);
  assert.equal(eff.ranking.defaultTab, 'sessions');
  assert.equal(eff.congestion.modelsLimit, 0);

  // Stage rule family mapping for shared speed/ttft/cache rules
  assert.equal(resolveMetricStageFamilyForKey('cache_hit_rate'), 'cache');
  assert.equal(resolveMetricStageFamilyForKey('avg_tps'), 'speed');
  assert.equal(resolveMetricStageFamilyForKey('avg_ttft'), 'ttft');

  // Built-in presets include compact_focus consumption layout
  assert.deepEqual(BUILT_IN_STRUCTURE_PRESETS.default_full.consumptionModules, [
    ...CONSUMPTION_MODULE_KEYS,
  ]);
  assert.deepEqual(BUILT_IN_STRUCTURE_PRESETS.compact_focus.consumptionModules, [
    'overview',
    'trend',
    'ranking',
  ]);
  assert.deepEqual(BUILT_IN_STRUCTURE_PRESETS.compact_focus.consumptionOverviewMetrics, [
    'total_tokens',
    'est_cost',
    'cache_hit_rate',
  ]);
  assert.deepEqual(BUILT_IN_STRUCTURE_PRESETS.compact_focus.consumptionTimeRanges, [
    'cycle',
    'today',
    '7d',
    '30d',
    'all',
  ]);

  // Full backend normalization + portable backup round-trip
  const full = normalizeFullSettings({
    consumptionModules: ['trend', 'overview'],
    consumptionOverviewMetrics: ['total_tokens', 'saved_cost', 'avg_tps', 'avg_ttft'],
    consumptionTimeRanges: ['cycle', 'today', '7d'],
    consumptionDefaultRange: 'cycle',
    consumptionModuleConfigs: sparse,
  });
  assert.deepEqual(full.consumptionModules, ['trend', 'overview']);
  assert.deepEqual(full.consumptionOverviewMetrics, [
    'total_tokens',
    'saved_cost',
    'avg_tps',
    'avg_ttft',
  ]);
  assert.equal(full.consumptionDefaultRange, 'cycle');

  const exported = buildExportableSettingsJson(full);
  const parsed = parseImportedSettingsJson(exported);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.patch.consumptionModules, ['trend', 'overview']);
  assert.deepEqual(parsed.patch.consumptionOverviewMetrics, [
    'total_tokens',
    'saved_cost',
    'avg_tps',
    'avg_ttft',
  ]);
  assert.deepEqual(parsed.patch.consumptionTimeRanges, ['cycle', 'today', '7d']);
  assert.equal(parsed.patch.consumptionDefaultRange, 'cycle');
  assert.deepEqual(parsed.patch.consumptionModuleConfigs, sparse);

  // Snapshot preserves consumption fields
  const snap = normalizeStructurePresetSnapshot(full);
  assert.deepEqual(snap.consumptionModules, ['trend', 'overview']);
});

test('overview matrix stats, adaptive column sizing, and shared metricStageRules coloring', () => {
  setI18nLanguage('zh-CN');
  assert.equal(resolveConsumptionMatrixCols(1), 1);
  assert.equal(resolveConsumptionMatrixCols(3), 3);
  assert.equal(resolveConsumptionMatrixCols(4), 2);
  assert.equal(resolveConsumptionMatrixCols(6), 3);
  assert.equal(resolveConsumptionMatrixCols(9), 3);

  const mock = buildStructurePreviewTelemetry({}, {});
  const stats = computeConsumptionOverviewStats(mock.consumption.account, mock.modelBreakdown);
  assert.ok(stats.avgTokPerSec > 50);
  assert.ok(stats.avgTtftSec > 2 && stats.avgTtftSec < 25);
  assert.ok(stats.avgTokensPerCall > 100_000);
  assert.ok(stats.avgCostPerCall > 0);

  const customStageSettings = {
    metricStageRules: {
      cache: {
        stagesCount: 3,
        thresholds: [70, 40],
        colors: ['#22c55e', '#f59e0b', '#ef4444'],
      },
      speed: {
        stagesCount: 3,
        thresholds: [50, 20],
        colors: ['#10b981', '#f59e0b', '#ef4444'],
      },
    },
  };
  const cacheCell = resolveConsumptionOverviewMetricCell('cache_hit_rate', {
    stats,
    settings: customStageSettings,
  });
  assert.equal(cacheCell.customColor, '#22c55e');

  const tpsCell = resolveConsumptionOverviewMetricCell('avg_tps', {
    stats,
    settings: customStageSettings,
  });
  assert.equal(tpsCell.customColor, '#10b981');

  const savedCell = resolveConsumptionOverviewMetricCell('saved_cost', {
    stats,
    settings: {},
  });
  assert.equal(savedCell.mainText, `$${mock.consumption.account.savedCostUsd.toFixed(2)}`);

  // Guard realistic calibrated mock completeness:
  // 10 real catalog models with Pareto head concentration, zero fabricated Gemini 3.5 Pro,
  // exact workspace/source/trend sum parity, real USAGE_SOURCE_LABELS, non-diagonal sparse congestion radar,
  // and range-invariant annual monthly totals.
  assert.ok(mock.modelBreakdown.length >= 10);
  assert.ok(!mock.modelBreakdown.some((m) => /gemini\s*3\.5\s*pro/i.test(`${m.label} ${m.rawModel}`)));
  assert.ok(
    mock.modelBreakdown[0].totalTokens / mock.consumption.account.totalTokens > 0.5,
    'Top primary model holds a realistic Pareto majority share'
  );
  assert.equal(
    mock.consumption.topWorkspaces.reduce((s, w) => s + w.totalTokens, 0),
    mock.consumption.account.totalTokens
  );
  assert.equal(
    mock.consumption.sourcesBreakdown.reduce((s, x) => s + x.totalTokens, 0),
    mock.consumption.account.totalTokens
  );
  assert.equal(
    mock.consumption.trendSeries.reduce((s, p) => s + p.tokens, 0),
    mock.consumption.account.totalTokens
  );
  assert.deepEqual(
    mock.consumption.sourcesBreakdown.map((s) => s.name),
    ['Antigravity App', 'Antigravity IDE', 'Antigravity CLI']
  );
  const scoredCells = mock.consumption.modelCongestion.flatMap((row) =>
    row.hourly.filter((h) => h.calls > 0).map((h) => h.congestionScore)
  );
  assert.ok(scoredCells.length >= 60 && scoredCells.every((s) => Number.isFinite(s)));
  assert.ok(scoredCells.some((s) => s < 25) && scoredCells.some((s) => s >= 75));
  const headActiveHrs = mock.consumption.modelCongestion[0].hourly.filter((h) => h.calls > 0).length;
  const tailActiveHrs = mock.consumption.modelCongestion[9].hourly.filter((h) => h.calls > 0).length;
  assert.ok(
    headActiveHrs > tailActiveHrs * 3,
    'Primary model radar row is substantially denser than sparse long-tail models'
  );
  const mockToday = buildStructurePreviewTelemetry({}, {}, { previewRange: 'today' });
  assert.equal(
    mockToday.consumption.monthlySeries[11].totalTokens,
    mock.consumption.monthlySeries[11].totalTokens,
    'Annual monthly bars do not artificially shrink when previewing Today'
  );
  assert.ok(
    mockToday.modelBreakdown.length < mock.modelBreakdown.length,
    'Shorter Today window naturally touches fewer distinct models than 14d'
  );
});

test('ConsumptionCanvasHost promotes toolbar when overview moves or hides and applies per-card configs', (t) => {
  setupDomEnv(t);
  setI18nLanguage('zh-CN');

  const mock = buildStructurePreviewTelemetry({}, {});
  const host = createConsumptionCanvasHost({
    preview: false,
    previewEditable: false,
    getRootEl: () => host.el,
  });

  const makeRenderPayload = (settingsPatch, extraCons = {}) => {
    const cons = { ...mock.consumption, ...extraCons };
    return {
      slice: {
        range: '14d',
        cyclePool: 'all',
        customStartMs: cons.selectedRange.startMs,
        customEndMs: cons.selectedRange.endMs,
        quotaPools: mock.quotas.pools,
        weeklyLimitMode: 'official',
        consumption: cons,
        modelBreakdown: mock.modelBreakdown,
        modelDisplayMode: 'label',
        displayCurrency: 'auto',
        fxStatus: null,
        isRemote: false,
        safetyMonitor: mock.safetyMonitor,
        settings: settingsPatch,
      },
      cons,
      acct: cons.account,
      rangeInfo: cons.selectedRange,
      activePoolFilter: 'all',
      dateSpan: '12/04 ~ 12/17',
      currentMonthIdx: 11,
      monthlyYear: 2026,
      settings: settingsPatch,
      exportVisible: true,
    };
  };

  // 1. Default layout: overview first -> toolbar embedded inside overview, standalone toolbar hidden
  host.render(makeRenderPayload({}));
  assert.equal(host.refs.standaloneToolbarPanel.hasAttribute('hidden'), true);
  assert.equal(host.modulesHostEl.children.length, 7);
  assert.equal(host.modulesHostEl.children[0], host.refs.overviewPanel);

  // 2. Move overview after trend -> standalone toolbar becomes visible at top, overview gets standalone header
  host.render(
    makeRenderPayload({
      consumptionModules: ['trend', 'overview', 'ranking'],
      consumptionOverviewMetrics: ['total_tokens', 'est_cost', 'saved_cost', 'avg_tps'],
      consumptionModuleConfigs: {
        toolbar: { showDateSpan: false },
        overview: { showSegBar: false },
        ranking: { visibleTabs: ['models'], modelsLimit: 3, showTokenFoot: false },
        congestion: { showBaselineCol: false },
      },
    })
  );
  assert.equal(host.refs.standaloneToolbarPanel.hasAttribute('hidden'), false);
  assert.equal(host.modulesHostEl.children.length, 3);
  assert.equal(host.modulesHostEl.children[0], host.refs.trendPanel);
  assert.equal(host.modulesHostEl.children[1], host.refs.overviewPanel);
  // 4 overview cells rendered in 2x2 grid
  const metricCells = findAll(host.refs.overviewPanel, (el) => el.hasAttribute?.('data-cons-metric'));
  assert.equal(metricCells.length, 4);
  // Single ranking tab switches to static title
  const singleTitle = findAll(host.refs.rankingPanel, (el) =>
    el.className?.split?.(' ').includes('panel-title')
  )[0];
  assert.equal(singleTitle.hasAttribute('hidden'), false);
  // Model list clamped to 3 + overflow button visible
  const modelRows = findAll(host.refs.rankingPanel, (el) =>
    el.className?.split?.(' ').includes('cons-item-row')
  );
  assert.equal(modelRows.length, 3);
  const moreBtn = findAll(host.refs.rankingPanel, (el) =>
    el.className?.split?.(' ').includes('cons-more-btn')
  )[0];
  assert.equal(moreBtn.hasAttribute('hidden'), false);

  // 3. Hide overview completely -> standalone toolbar stays visible, congestion hides baseline col, >90d trend force-line works
  const longDailyTrend = Array.from({ length: 100 }, (_, i) => ({
    label: `1/${(i % 28) + 1}`,
    startMs: Date.now() - (100 - i) * 86_400_000,
    endMs: Date.now() - (99 - i) * 86_400_000,
    granularity: 'day',
    tokens: 100000 + i * 5000,
    costUsd: 0.5,
    calls: 5,
    models: [],
  }));
  host.render(
    makeRenderPayload(
      {
        consumptionModules: ['trend', 'congestion', 'sources', 'monthly', 'safety'],
        consumptionModuleConfigs: {
          trend: { heatmapThresholdMode: 'line' },
          congestion: { showBaselineCol: false, modelsLimit: 0 },
          monthly: { showTopCost: false, showBottomTokens: false },
          safety: { showAlertBanner: false, showBottomRow: false, showSegBar: false },
        },
      },
      { trendSeries: longDailyTrend }
    )
  );
  assert.equal(host.refs.standaloneToolbarPanel.hasAttribute('hidden'), false);
  assert.equal(host.refs.trendChart.el.classList.contains('is-heatmap'), false);
  assert.equal(host.refs.modelCongestionCard.el.classList.contains('is-hide-baseline'), true);
  assert.equal(host.refs.safetyMonitorCard.refs.alertTagEl.hasAttribute('hidden'), true);
  assert.equal(host.refs.safetyMonitorCard.refs.shareBarEl.hasAttribute('hidden'), true);
  host.destroy();
});

test('consumptionViewModel skips hidden modules during prepare()', () => {
  const vm = createConsumptionViewModel();
  const mock = buildStructurePreviewTelemetry({}, {});
  const slice = {
    modelDisplayMode: 'label',
    displayCurrency: 'auto',
    modelBreakdown: mock.modelBreakdown,
  };
  const activeOnlyOverview = new Set(['overview']);
  const prepared = vm.prepare(slice, mock.consumption, 'tokens', 'zh-CN', activeOnlyOverview);
  assert.equal(prepared.topConvsWithModels.length, 0);
  assert.equal(prepared.topWorkspacesWithModels.length, 0);
  assert.equal(prepared.sourcesWithModels.length, 0);
  assert.equal(prepared.monthlySeries.length, 0);
  assert.equal(prepared.rawTrendSeries.length, 0);
});

test('SettingsStructureTab exposes 5th Consumption tab with 1:1 editable preview canvas', (t) => {
  setupDomEnv(t);
  setI18nLanguage('zh-CN');
  const prevUi = uiStore.getState();
  t.after(() => uiStore.setState(prevUi));

  uiStore.setState({
    activeView: 'settings',
    settingsSubTab: 'structure',
    settingsStructureTab: 'consumption',
  });

  const tab = SettingsStructureTab({});

  // 5 third-level navigation tabs
  const navBtns = findAll(tab.refs.thirdNavBar, (el) => el.hasAttribute?.('data-structure-tab'));
  assert.deepEqual(
    navBtns.map((b) => b.getAttribute('data-structure-tab')),
    ['mount', 'hover', 'overview', 'consumption', 'steps']
  );

  tab.refs.renderSettings(normalizeFullSettings({}));
  assert.equal(tab.refs.consumptionSection.el.hasAttribute('hidden'), false);
  assert.equal(tab.refs.overviewSection.el.hasAttribute('hidden'), true);

  // Preview canvas mounts all 7 draggable/menu-equipped cards and 8 draggable time chips
  const previewPanels = findAll(tab.refs.consumptionSection.el, (el) =>
    el.hasAttribute?.('data-module-key')
  );
  assert.equal(previewPanels.length, 7);
  const timeChips = findAll(tab.refs.consumptionSection.el, (el) =>
    el.hasAttribute?.('data-time-range')
  );
  assert.equal(timeChips.length, CONSUMPTION_TIME_RANGE_KEYS.length);
  const metricCells = findAll(tab.refs.consumptionSection.el, (el) =>
    el.hasAttribute?.('data-cons-metric')
  );
  assert.equal(metricCells.length, DEFAULT_CONSUMPTION_OVERVIEW_METRICS.length);

  // Clicking an INACTIVE time chip switches the live preview range instead of opening the slot menu
  const allChip = timeChips.find((el) => el.getAttribute('data-time-range') === 'all');
  const customChip = timeChips.find((el) => el.getAttribute('data-time-range') === 'custom');
  const active14dChip = timeChips.find((el) => el.getAttribute('data-time-range') === '14d');
  assert.ok(allChip && customChip && active14dChip);
  assert.equal(active14dChip.classList.contains('is-active'), true);

  allChip.dispatchEvent({
    type: 'click',
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(tab.refs.canvasMenu.el.hasAttribute('hidden'), true);
  assert.equal(allChip.classList.contains('is-active'), true);

  // Clicking 'custom' selects custom range and unhides the interactive custom date-time picker bar
  customChip.dispatchEvent({
    type: 'click',
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(tab.refs.canvasMenu.el.hasAttribute('hidden'), true);
  assert.equal(customChip.classList.contains('is-active'), true);
  const customBar = findAll(tab.refs.consumptionSection.el, (el) =>
    el.className?.split?.(' ').includes('cons-custom-range-bar')
  )[0];
  assert.ok(customBar);
  assert.equal(customBar.hasAttribute('hidden'), false);

  // Clicking the ALREADY-ACTIVE time chip (or right-clicking any chip) opens the compact inspect menu (no swap list)
  customChip.dispatchEvent({
    type: 'click',
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(tab.refs.canvasMenu.el.hasAttribute('hidden'), false);
  tab.refs.canvasMenu.close();

  allChip.dispatchEvent({
    type: 'contextmenu',
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(tab.refs.canvasMenu.el.hasAttribute('hidden'), false);
  tab.refs.canvasMenu.close();

  // Clicking an inactive Ranking tab switches preview live; clicking active tab opens sub-element config menu
  const rankingSegBtns = findAll(
    tab.refs.consumptionPreviewHost.refs.rankingPanel,
    (el) => el.className?.split?.(' ').includes('seg-btn')
  );
  const wsTabBtn = rankingSegBtns.find((el) => el.getAttribute('data-seg-value') === 'workspaces');
  assert.ok(wsTabBtn);
  wsTabBtn.dispatchEvent({
    type: 'click',
    target: wsTabBtn,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(tab.refs.canvasMenu.el.hasAttribute('hidden'), true);
  assert.equal(
    tab.refs.consumptionPreviewHost.getRankingSelection().activeRankingTab,
    'workspaces'
  );
  // Clicking the now-active workspaces tab opens the Ranking tabs inspect menu
  wsTabBtn.dispatchEvent({
    type: 'click',
    target: wsTabBtn,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(tab.refs.canvasMenu.el.hasAttribute('hidden'), false);
  tab.refs.canvasMenu.close();

  // Congestion radar cells in preview mode must NOT carry role="button" (would block card drag)
  const mcrCells = findAll(tab.refs.consumptionSection.el, (el) =>
    el.className?.split?.(' ').includes('mcr-cell')
  );
  assert.ok(mcrCells.length > 0);
  assert.equal(mcrCells[0].getAttribute('role'), null);

  // Overview `⋮` menu hides dead `showHeader` toggle when overview is embedded first, shows it when moved
  const overviewMenuBtn = findAll(
    tab.refs.consumptionSection.el,
    (el) => el.getAttribute?.('data-module-menu-btn') === 'overview'
  )[0];
  assert.ok(overviewMenuBtn);
  overviewMenuBtn.dispatchEvent({
    type: 'click',
    preventDefault() {},
    stopPropagation() {},
  });
  const embeddedToggleLabels = findAll(tab.refs.canvasMenu.el, (el) =>
    el.className?.split?.(' ').includes('canvas-menu-section-label')
  ).map((el) => el.textContent);
  assert.equal(embeddedToggleLabels.includes('标题栏'), false);
  tab.refs.canvasMenu.close();

  tab.refs.renderSettings(
    normalizeFullSettings({ consumptionModules: ['trend', 'overview', 'ranking'] })
  );
  overviewMenuBtn.dispatchEvent({
    type: 'click',
    preventDefault() {},
    stopPropagation() {},
  });
  const standaloneToggleLabels = findAll(tab.refs.canvasMenu.el, (el) =>
    el.className?.split?.(' ').includes('canvas-menu-section-label')
  ).map((el) => el.textContent);
  assert.equal(standaloneToggleLabels.includes('标题栏'), true);
  tab.destroy();
});

test('preview drag animations, sibling slide, drop-settle, Escape cancel, stage tones, and telemetryReconcile parity', (t) => {
  const { document } = setupDomEnv(t);
  setI18nLanguage('zh-CN');

  // 1. patchStageToneClasses maps ok->tone-good and supports accent/violet/rose
  const toneEl = document.createElement('strong');
  for (const cls of ['tone-good', 'tone-info', 'tone-warn', 'tone-danger', 'tone-accent', 'tone-violet', 'tone-rose', 'tone-muted']) {
    patchStageToneClasses(toneEl, cls);
    assert.equal(toneEl.classList.contains(cls), true, `expected ${cls} to be set`);
  }

  // 2. isEquivalentTelemetry detects changes across all 5 consumption customization settings
  const baseTel = {
    settings: normalizeFullSettings({}),
    activeConversation: {},
    quotas: {},
    consumption: {},
    modelBreakdown: [],
    conversations: [],
  };
  assert.equal(isEquivalentTelemetry(baseTel, { ...baseTel, settings: { ...baseTel.settings } }), true);
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      ...baseTel,
      settings: { ...baseTel.settings, consumptionModules: ['ranking', 'overview'] },
    }),
    false
  );
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      ...baseTel,
      settings: { ...baseTel.settings, consumptionOverviewMetrics: ['total_tokens', 'saved_cost'] },
    }),
    false
  );
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      ...baseTel,
      settings: { ...baseTel.settings, consumptionTimeRanges: ['today', '7d'] },
    }),
    false
  );
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      ...baseTel,
      settings: { ...baseTel.settings, consumptionDefaultRange: '7d' },
    }),
    false
  );
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      ...baseTel,
      settings: { ...baseTel.settings, consumptionModuleConfigs: { overview: { showSegBar: false } } },
    }),
    false
  );

  // 3. Real pointer drag on modules, time chips, and overview matrix cells applies drag/sibling classes & Escape cancel
  const mock = buildStructurePreviewTelemetry({}, {});
  let reorderedModules = null;
  let reorderedRanges = null;
  let reorderedMetrics = null;
  const subClicks = [];
  const host = createConsumptionCanvasHost({
    preview: true,
    previewEditable: true,
    getRootEl: () => host.el,
    onReorderModules: (next) => {
      reorderedModules = next;
    },
    onReorderTimeRanges: (next) => {
      reorderedRanges = next;
    },
    onReorderOverviewMetrics: (next) => {
      reorderedMetrics = next;
    },
    onClickSubElement: (modKey, partKey) => {
      subClicks.push(`${modKey}:${partKey}`);
    },
  });

  const renderPayload = {
    slice: {
      range: '14d',
      cyclePool: 'all',
      customStartMs: mock.consumption.selectedRange.startMs,
      customEndMs: mock.consumption.selectedRange.endMs,
      quotaPools: mock.quotas.pools,
      weeklyLimitMode: 'official',
      consumption: mock.consumption,
      modelBreakdown: mock.modelBreakdown,
      modelDisplayMode: 'label',
      displayCurrency: 'auto',
      fxStatus: null,
      isRemote: false,
      safetyMonitor: mock.safetyMonitor,
      settings: {},
    },
    cons: mock.consumption,
    acct: mock.consumption.account,
    rangeInfo: mock.consumption.selectedRange,
    activePoolFilter: 'all',
    dateSpan: '12/04 ~ 12/17',
    currentMonthIdx: 11,
    monthlyYear: 2026,
    settings: {},
    exportVisible: true,
  };
  host.render(renderPayload);

  // Assign deterministic bounding rects for vertical module drag
  host.modulesHostEl.setRect({ left: 0, top: 0, width: 400, height: 840, right: 400, bottom: 840 });
  const mountedPanels = Array.from(host.modulesHostEl.children);
  mountedPanels.forEach((p, idx) => {
    const top = idx * 120;
    p.setRect({ left: 0, top, width: 400, height: 110, right: 400, bottom: top + 110 });
  });

  // Start dragging first card (`overview`) downward past `trend`
  mountedPanels[0].dispatchEvent({
    type: 'pointerdown',
    button: 0,
    clientX: 100,
    clientY: 50,
    target: mountedPanels[0],
    preventDefault() {},
    stopPropagation() {},
  });
  document.dispatchEvent({
    type: 'pointermove',
    clientX: 100,
    clientY: 190,
    preventDefault() {},
  });
  assert.equal(host.modulesHostEl.classList.contains('is-dragging-modules'), true);
  assert.equal(mountedPanels[0].classList.contains('is-module-dragging'), true);
  assert.equal(mountedPanels[1].classList.contains('is-module-drag-sibling'), true);
  assert.ok(mountedPanels[1].style.transform.includes('translate3d'));

  // Release -> commits reorder & cleans classes
  document.dispatchEvent({ type: 'pointerup', clientX: 100, clientY: 190 });
  assert.equal(host.modulesHostEl.classList.contains('is-dragging-modules'), false);
  assert.equal(reorderedModules?.[0], 'trend');
  assert.equal(reorderedModules?.[1], 'overview');

  // Escape cancel during module drag must clear activeModuleDrag cleanly (never freeze)
  mountedPanels[1].dispatchEvent({
    type: 'pointerdown',
    button: 0,
    clientX: 100,
    clientY: 170,
    target: mountedPanels[1],
    preventDefault() {},
    stopPropagation() {},
  });
  document.dispatchEvent({ type: 'pointermove', clientX: 100, clientY: 40, preventDefault() {} });
  assert.equal(host.modulesHostEl.classList.contains('is-dragging-modules'), true);
  document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(host.modulesHostEl.classList.contains('is-dragging-modules'), false);

  // Overview matrix 2D drag: sibling slide + drop preview + no mid-drag DOM jump + reorder commit
  const gridEl = findAll(host.refs.overviewPanel, (el) =>
    el.className?.split?.(' ').includes('cons-overview-grid')
  )[0];
  gridEl.setRect({ left: 0, top: 0, width: 360, height: 120, right: 360, bottom: 120 });
  const cells = findAll(gridEl, (el) => el.hasAttribute?.('data-cons-metric'));
  cells.forEach((c, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    c.setRect({
      left: col * 120,
      top: row * 60,
      width: 110,
      height: 50,
      right: col * 120 + 110,
      bottom: row * 60 + 50,
    });
  });
  cells[0].dispatchEvent({
    type: 'pointerdown',
    button: 0,
    clientX: 55,
    clientY: 25,
    target: cells[0],
    preventDefault() {},
    stopPropagation() {},
  });
  document.dispatchEvent({ type: 'pointermove', clientX: 175, clientY: 25, preventDefault() {} });
  assert.equal(gridEl.classList.contains('is-dragging-cells'), true);
  assert.equal(cells[0].classList.contains('is-cell-dragging'), true);
  assert.equal(cells[1].classList.contains('is-cell-drag-sibling'), true);
  assert.ok(cells[1].style.transform.includes('translate3d'));
  const dropPreview = findAll(gridEl, (el) =>
    el.className?.split?.(' ').includes('matrix-drop-preview')
  )[0];
  assert.ok(dropPreview && !dropPreview.hasAttribute('hidden'));
  document.dispatchEvent({ type: 'pointerup', clientX: 175, clientY: 25 });
  assert.equal(gridEl.classList.contains('is-dragging-cells'), false);
  assert.equal(reorderedMetrics?.[0], DEFAULT_CONSUMPTION_OVERVIEW_METRICS[1]);
  assert.equal(reorderedMetrics?.[1], DEFAULT_CONSUMPTION_OVERVIEW_METRICS[0]);

  // Time chip glider + drag: glider stays at child 0, glides on range switch, and snaps cleanly after drag reorder
  const timeStrip = findAll(host.el, (el) =>
    el.className?.split?.(' ').includes('cons-preview-time-strip')
  )[0];
  timeStrip.setRect({ left: 0, top: 0, width: 360, height: 26, right: 360, bottom: 26 });
  const timeGlider = timeStrip.children[0];
  assert.ok(
    timeGlider?.classList?.contains?.('seg-glider'),
    'preview time strip must mount .seg-glider at child index 0'
  );
  const chips = findAll(timeStrip, (el) => el.hasAttribute?.('data-time-range'));
  assert.equal(chips.length, CONSUMPTION_TIME_RANGE_KEYS.length);
  chips.forEach((ch, idx) => {
    ch.setRect({ left: idx * 44, top: 0, width: 40, height: 22, right: idx * 44 + 40, bottom: 22 });
    Object.assign(ch, { offsetLeft: idx * 44 + 2, offsetTop: 2, offsetWidth: 40, offsetHeight: 22 });
  });
  // First visible measure activates has-glider + is-ready (mock env has no rAF -> ready immediately)
  host.render(renderPayload);
  const idx14d = CONSUMPTION_TIME_RANGE_KEYS.indexOf('14d');
  assert.equal(timeStrip.classList.contains('has-glider'), true);
  assert.equal(timeGlider.classList.contains('is-ready'), true);
  assert.equal(timeGlider.style.getPropertyValue('--glider-x'), `${idx14d * 44 + 2}px`);
  assert.equal(timeGlider.style.getPropertyValue('--glider-w'), '40px');

  // Switching date range via click glides smoothly (keeps is-ready=true even with real rAF queue)
  const rafQueue = [];
  const prevWin = globalThis.window;
  globalThis.window = {
    ...(prevWin || {}),
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
  };
  try {
    const idx7d = CONSUMPTION_TIME_RANGE_KEYS.indexOf('7d');
    host.render({
      ...renderPayload,
      slice: { ...renderPayload.slice, range: '7d' },
    });
    assert.equal(timeStrip.classList.contains('has-glider'), true);
    assert.equal(timeGlider.classList.contains('is-ready'), true);
    assert.equal(rafQueue.length, 0, 'date click transition must NOT reset is-ready via snap rAF');
    assert.equal(timeGlider.style.getPropertyValue('--glider-x'), `${idx7d * 44 + 2}px`);

    // Restore 14d then verify chip drag reorder snaps cleanly (suppresses is-ready for drop frame, restores on rAF)
    host.render(renderPayload);
    chips[0].dispatchEvent({
      type: 'pointerdown',
      button: 0,
      clientX: 20,
      clientY: 11,
      target: chips[0],
      preventDefault() {},
      stopPropagation() {},
    });
    document.dispatchEvent({ type: 'pointermove', clientX: 110, clientY: 11, preventDefault() {} });
    assert.equal(timeStrip.classList.contains('is-dragging-slots'), true);
    assert.equal(chips[0].classList.contains('is-slot-dragging'), true);
    assert.equal(chips[1].classList.contains('is-slot-drag-sibling'), true);
    document.dispatchEvent({ type: 'pointerup', clientX: 110, clientY: 11 });
    assert.equal(timeStrip.classList.contains('is-dragging-slots'), false);
    assert.equal(timeStrip.children[0], timeGlider, '.seg-glider stays at child index 0 after drag reorder');
    assert.equal(timeGlider.classList.contains('is-ready'), false, 'drop snaps glider before next frame');
    assert.ok(rafQueue.length > 0);
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(timeGlider.classList.contains('is-ready'), true, 'glider re-arms smooth sliding on next frame');
    assert.equal(reorderedRanges?.[0], CONSUMPTION_TIME_RANGE_KEYS[1]);
  } finally {
    globalThis.window = prevWin;
  }

  // Ranking tabs & sort bar: clicking active tab button or right-clicking opens sub-element inspect menu
  const rankingSeg = findAll(host.refs.rankingPanel, (el) =>
    el.getAttribute?.('data-sub-part') === 'tabs'
  )[0];
  const activeRankBtn = findAll(rankingSeg, (el) => el.classList?.contains?.('is-active'))[0];
  assert.ok(activeRankBtn);
  activeRankBtn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  assert.equal(subClicks.includes('ranking:tabs'), true);
  rankingSeg.dispatchEvent({ type: 'contextmenu', preventDefault() {}, stopPropagation() {} });
  assert.equal(subClicks.filter((k) => k === 'ranking:tabs').length, 2);

  host.destroy();
});

test('Zero-module consumption deletion hides Usage tab, allows restoring in Settings, and skips backend aggregation cleanly', async (t) => {
  // 1. Normalization & compute flag derivation
  assert.deepEqual(normalizeConsumptionModules([]), []);
  assert.deepEqual(normalizeConsumptionModules(undefined), [...DEFAULT_CONSUMPTION_MODULES]);
  assert.deepEqual(normalizeConsumptionModules(['invalid']), [...DEFAULT_CONSUMPTION_MODULES]);

  const emptyFlags = resolveConsumptionComputeFlags({ consumptionModules: [] });
  assert.equal(emptyFlags.any, false);
  assert.equal(emptyFlags.trend, false);
  assert.equal(emptyFlags.monthly, false);
  assert.equal(emptyFlags.sources, false);
  assert.equal(emptyFlags.congestion, false);
  assert.equal(emptyFlags.modelBreakdown, false);
  assert.equal(emptyFlags.topConversations, false);
  assert.equal(emptyFlags.topWorkspaces, false);
  assert.equal(emptyFlags.safety, false);
  assert.deepEqual(emptyFlags.presetRanges, []);

  const ovOnlyNoExport = resolveConsumptionComputeFlags({
    consumptionModules: ['overview'],
    consumptionOverviewMetrics: ['total_tokens', 'est_cost'],
    consumptionModuleConfigs: { toolbar: { showExport: false } },
  });
  assert.equal(ovOnlyNoExport.any, true);
  assert.equal(ovOnlyNoExport.overview, true);
  assert.equal(ovOnlyNoExport.modelBreakdown, false);
  assert.equal(ovOnlyNoExport.trend, false);
  assert.equal(ovOnlyNoExport.monthly, false);

  const ovWithAvgTps = resolveConsumptionComputeFlags({
    consumptionModules: ['overview'],
    consumptionOverviewMetrics: ['total_tokens', 'avg_tps'],
    consumptionModuleConfigs: { toolbar: { showExport: false } },
  });
  assert.equal(ovWithAvgTps.modelBreakdown, true);

  const modelsOnlyRanking = resolveConsumptionComputeFlags({
    consumptionModules: ['ranking'],
    consumptionModuleConfigs: { ranking: { visibleTabs: ['models'] } },
    consumptionTimeRanges: ['today', '7d'],
  });
  assert.equal(modelsOnlyRanking.modelBreakdown, true);
  assert.equal(modelsOnlyRanking.topConversations, false);
  assert.equal(modelsOnlyRanking.topWorkspaces, false);
  assert.deepEqual(modelsOnlyRanking.presetRanges, ['today', '7d']);

  // 2. Real backend end-to-end telemetry skips disabled cards and recomputes cleanly when re-enabled
  const nowMs = Date.UTC(2026, 11, 17, 10, 0, 0);
  const h = backendHarness({
    clock: () => nowMs,
    settings: {
      consumptionModules: [],
      consumptionTimeRanges: ['today', '7d'],
    },
    summaries: {
      'conv-skip-1': {
        summary: 'Perf Skip Check',
        stepCount: 1,
        lastModifiedTime: new Date(nowMs - 5000).toISOString(),
        status: 'CASCADE_RUN_STATUS_IDLE',
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///f:/workspace/demo' }],
      },
    },
    trajectories: {
      'conv-skip-1': new Error('offline'),
    },
    cache: {
      'conv-skip-1': {
        title: 'Perf Skip Check',
        appSource: 'app',
        workspaceUri: 'file:///f:/workspace/demo',
        stepCount: 1,
        rawStepCount: 1,
        measurementVersion: 4,
        modelIdentityVersion: 1,
        anomalyTelemetry: 2,
        turnRailTelemetry: true,
        contextGroupsTelemetry: 2,
        contextDetailsTelemetry: 1,
        lastModifiedTime: new Date(nowMs - 5000).toISOString(),
        steps: [
          {
            stepIndex: 1,
            createdAtMs: nowMs - 10_000,
            modelKey: 'MODEL_PLACEHOLDER_M429',
            modelLabel: 'Gemini 4 Carbon (High)',
            modelShort: 'carbon-4-high',
            inputTokens: 1200,
            cacheReadTokens: 8000,
            outputTokens: 400,
            responseTokens: 300,
            thinkingTokens: 100,
            totalDurationSec: 4,
            ttftSec: 0.9,
            tokPerSec: 100,
          },
        ],
      },
    },
  });

  const skippedTel = await h.buildTelemetryPayloadInternal('', false, { range: 'today' });
  assert.equal(skippedTel.consumption.presets.today.account.calls, 1);
  assert.equal(skippedTel.consumption.trendSeries.length, 0);
  assert.equal(skippedTel.consumption.monthlySeries.length, 0);
  assert.equal(skippedTel.consumption.sourcesBreakdown.length, 0);
  assert.equal(skippedTel.modelBreakdown.length, 0);
  assert.equal(skippedTel.consumption.topConversations.length, 0);
  assert.equal(skippedTel.consumption.topWorkspaces.length, 0);
  assert.equal(skippedTel.consumption.modelCongestion.length, 0);

  const skippedPresetsRes = await h.executeTelemetryAction({ scope: 'consumption-presets' });
  assert.deepEqual(JSON.parse(skippedPresetsRes.body).ranges, {});

  // Re-enable trend + monthly + ranking via real settings action -> invalidates & recomputes cleanly
  await h.executeSettingsAction({
    consumptionModules: ['trend', 'monthly', 'ranking'],
    consumptionTimeRanges: ['today', '7d'],
  });
  const restoredTel = await h.buildTelemetryPayloadInternal('', false, { range: 'today' });
  assert.ok(restoredTel.consumption.trendSeries.length > 0);
  assert.equal(restoredTel.consumption.monthlySeries.length, 12);
  assert.ok(restoredTel.modelBreakdown.length > 0);
  assert.ok(restoredTel.consumption.topConversations.length > 0);
  assert.ok(restoredTel.consumption.topWorkspaces.length > 0);
  assert.equal(restoredTel.consumption.sourcesBreakdown.length, 0);
  assert.equal(restoredTel.consumption.modelCongestion.length, 0);

  const partialPresetsRes = await h.executeTelemetryAction({ scope: 'consumption-presets' });
  assert.deepEqual(Object.keys(JSON.parse(partialPresetsRes.body).ranges).sort(), ['7d', 'today']);

  // 3. Frontend: App hides Usage tab when consumptionModules === [] and redirects activeView
  setupDomEnv(t);
  setI18nLanguage('zh-CN');
  assert.equal(getViewTabs({ includeConsumption: false }).length, 3);
  assert.equal(
    getViewTabs({ includeConsumption: false }).some((it) => it.value === 'consumption'),
    false
  );

  const prevTel = telemetryStore.getState().telemetry;
  const prevActiveView = uiStore.getState().activeView;
  t.after(() => {
    telemetryStore.setState({ telemetry: prevTel }, { sync: true });
    uiStore.setState({ activeView: prevActiveView }, { sync: true });
  });

  const baseTel = buildStructurePreviewTelemetry(null, { consumptionModules: [] });
  telemetryStore.setState({ telemetry: baseTel }, { sync: true });
  uiStore.setState({ activeView: 'consumption' }, { sync: true });

  const app = App();
  assert.equal(uiStore.getState().activeView, 'overview');
  assert.equal(app.refs.topPillNav.refs.tabButtons.has('consumption'), false);
  assert.equal(app.refs.topPillNav.refs.tabButtons.size, 3);

  // Restoring a module brings the Usage tab back to 4 items
  telemetryStore.setState(
    {
      telemetry: {
        ...baseTel,
        settings: { ...baseTel.settings, consumptionModules: ['overview'] },
      },
    },
    { sync: true }
  );
  assert.equal(app.refs.topPillNav.refs.tabButtons.has('consumption'), true);
  assert.equal(app.refs.topPillNav.refs.tabButtons.size, 4);
  app.destroy();

  // 4. ConsumptionCanvasHost hides standalone toolbar & all cards when 0 modules
  const host = createConsumptionCanvasHost({ preview: false, previewEditable: false });
  host.render({
    slice: { range: 'today', settings: { consumptionModules: [] }, modelBreakdown: [] },
    cons: {},
    settings: { consumptionModules: [] },
  });
  assert.equal(host.refs.standaloneToolbarPanel.hasAttribute('hidden'), true);
  assert.equal(host.modulesHostEl.children.length, 0);
  host.destroy();
});
