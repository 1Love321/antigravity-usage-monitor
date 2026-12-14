import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockDom } from './mock-dom.mjs';
import {
  countStepTurns,
  filterAndGroupStepsByTurn,
  groupStepsByTurn,
  sortTurnGroups,
} from '../src/features/steps/stepTurnRollup.js';
import { StepsDetailView } from '../src/views/StepsDetailView.js';
import { sortStepsByColumn } from '../src/registries/stepColumnRegistry.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';

function createBaseStep(overrides = {}) {
  return {
    stepIndex: 1,
    agentId: 'main',
    isSubagent: false,
    createdAtMs: 1795600000000,
    totalDurationSec: 2.0,
    modelShort: '4-carbon',
    modelLabel: 'Gemini 4 Carbon',
    tokPerSec: 65,
    ttftSec: 1.2,
    inputTokens: 2000,
    cacheReadTokens: 8000,
    outputTokens: 500,
    thinkingTokens: 100,
    responseTokens: 400,
    totalTokens: 10500,
    contextTokens: 10500,
    cacheHitPct: 80,
    costUsd: 0.01,
    isTurnStart: false,
    ...overrides,
  };
}

test('groupStepsByTurn partitions chronological & reverse-chronological steps with orphan preamble, context delta, weighted cache, cost, and anomalies', (t) => {
  const prevLocale = i18nStore.getState().locale;
  setI18nLanguage('zh-CN');
  t.after(() => setI18nLanguage(prevLocale));

  // Chronological sequence: 2 leading orphan steps + Turn 1 (2 steps) + Turn 2 (3 steps with compaction + anomaly + unpriced + media)
  const chronoSteps = [
    createBaseStep({
      stepIndex: 1,
      createdAtMs: 1795600000000,
      totalDurationSec: 1.5,
      inputTokens: 1000,
      cacheReadTokens: 0,
      outputTokens: 200,
      totalTokens: 1200,
      contextTokens: 1200,
      costUsd: 0.002,
      isTurnStart: false,
    }),
    createBaseStep({
      stepIndex: 2,
      createdAtMs: 1795600003000,
      totalDurationSec: 2.0,
      inputTokens: 1000,
      cacheReadTokens: 2000,
      outputTokens: 300,
      totalTokens: 3300,
      contextTokens: 3300,
      costUsd: 0.003,
      isTurnStart: false,
    }),
    createBaseStep({
      stepIndex: 3,
      createdAtMs: 1795600010000,
      totalDurationSec: 3.0,
      responseModel: 'gemini-4-carbon-high',
      inputTokens: 1000,
      cacheReadTokens: 0,
      outputTokens: 500,
      totalTokens: 1500,
      contextTokens: 10000,
      costUsd: 0.01,
      isTurnStart: true,
      turnIndex: 1,
      turnPrompt: '排查 SQLite WAL 锁竞争',
      turnPromptClean: '排查 SQLite WAL 锁竞争',
    }),
    createBaseStep({
      stepIndex: 4,
      modelShort: '4-helix',
      modelLabel: 'Gemini 4 Helix',
      createdAtMs: 1795600018000,
      totalDurationSec: 4.5,
      modelShort: '4-helix',
      modelLabel: 'Gemini 4 Helix',
      responseModel: 'gemini-4-helix',
      inputTokens: 1000,
      cacheReadTokens: 8000,
      outputTokens: 1000,
      totalTokens: 10000,
      contextTokens: 52500,
      costUsd: 0.025,
      isTurnStart: false,
      turnIndex: 1,
      turnPrompt: '排查 SQLite WAL 锁竞争',
      turnPromptClean: '排查 SQLite WAL 锁竞争',
    }),
    createBaseStep({
      stepIndex: 5,
      createdAtMs: 1795600030000,
      totalDurationSec: 2.0,
      inputTokens: 4000,
      cacheReadTokens: 46000,
      outputTokens: 1200,
      totalTokens: 51200,
      contextTokens: 51200,
      costUsd: 0.04,
      isTurnStart: true,
      isLatestTurn: true,
      turnIndex: 2,
      turnPromptClean: '结合截图修复样式布局',
      turnHasMedia: true,
      isCompactionStep: true,
      anomaly: { count: 1, severity: 'warn', primaryKind: 'timeout', kinds: { timeout: 1 } },
    }),
    createBaseStep({
      stepIndex: 6,
      createdAtMs: 1795600040000,
      totalDurationSec: 5.0,
      inputTokens: 2000,
      cacheReadTokens: 18000,
      outputTokens: 800,
      totalTokens: 20800,
      contextTokens: 20800,
      costUsd: null,
      isTurnStart: false,
      isLatestTurn: true,
      turnIndex: 2,
      turnPromptClean: '结合截图修复样式布局',
      turnHasMedia: true,
      anomaly: { count: 2, severity: 'danger', primaryKind: 'rate_limit', kinds: { rate_limit: 2 } },
    }),
  ];

  // 1) Chronological order (reverseOrder: false)
  const turnsAsc = groupStepsByTurn(chronoSteps, { reverseOrder: false });
  assert.equal(turnsAsc.length, 3);

  const [orphan, t1, t2] = turnsAsc;
  assert.equal(orphan.isOrphan, true);
  assert.equal(orphan.turnNumber, 0);
  assert.equal(orphan.stepCount, 2);
  assert.deepEqual(
    orphan.steps.map((s) => s.stepIndex),
    [1, 2]
  );
  assert.equal(orphan.startContextTokens, 1200);
  assert.equal(orphan.endContextTokens, 3300);
  assert.equal(orphan.contextDeltaTokens, 2100);

  // Turn 1: weighted cache = (0 + 8000) / (1000 + 0 + 1000 + 8000) = 80.0% (NOT unweighted 44.4%!)
  assert.equal(t1.isOrphan, false);
  assert.equal(t1.turnNumber, 1);
  assert.equal(t1.turnId, 'main:3');
  assert.equal(t1.promptText, '排查 SQLite WAL 锁竞争');
  assert.equal(t1.stepCount, 2);
  assert.equal(t1.startTimeMs, 1795600010000);
  assert.equal(t1.endTimeMs, 1795600022500);
  assert.equal(t1.wallClockSec, 12.5);
  assert.equal(t1.totalCostUsd, 0.035);
  assert.equal(t1.hasUnpricedSteps, false);
  assert.equal(t1.totalTokens, 11500);
  assert.equal(t1.avgCacheHitPct, 80);
  // Contiguous from orphan (endContextTokens = 3300) -> 52500 => delta = +49200
  assert.equal(t1.startContextTokens, 3300);
  assert.equal(t1.endContextTokens, 52500);
  assert.equal(t1.contextDeltaTokens, 49200);
  assert.deepEqual(t1.modelsUsed, ['Gemini 4 Carbon', 'Gemini 4 Helix']);
  const upstreamModeTurns = groupStepsByTurn(chronoSteps, {
    reverseOrder: false,
    displaySettings: { modelDisplayMode: 'upstream' },
  });
  assert.deepEqual(upstreamModeTurns[1].modelsUsed, ['gemini-4-carbon-high', 'gemini-4-helix']);
  assert.equal(t1.compactionCount, 0);
  assert.equal(t1.anomalyCount, 0);
  assert.equal(t1.maxAnomalySeverity, '');

  // Turn 2: compaction drops context from Turn 1 end (52500) -> 20800 (-31700), media suffix attached, unpriced + danger anomaly
  assert.equal(t2.turnNumber, 2);
  assert.equal(t2.isLatest, true);
  assert.equal(t2.promptText, '结合截图修复样式布局 [附图]');
  assert.equal(t2.hasMedia, true);
  assert.equal(t2.compactionCount, 1);
  assert.equal(t2.anomalyCount, 3);
  assert.equal(t2.anomalyStepCount, 2);
  assert.equal(t2.maxAnomalySeverity, 'danger');
  assert.equal(t2.totalCostUsd, 0.04);
  assert.equal(t2.hasUnpricedSteps, true);
  assert.equal(t2.unpricedStepCount, 1);
  assert.equal(t2.allStepsUnpriced, false);
  assert.equal(t2.startContextTokens, 52500);
  assert.equal(t2.endContextTokens, 20800);
  assert.equal(t2.contextDeltaTokens, -31700);
  // Weighted cache: (46000 + 18000) / (4000 + 46000 + 2000 + 18000) = 64000 / 70000 = 91.4%
  assert.equal(t2.avgCacheHitPct, 91.4);

  // 2) Reverse-chronological input + default reverseOrder: true matches exact same rolled-up metrics in newest-first order
  const reverseInput = [...chronoSteps].reverse();
  const turnsDesc = groupStepsByTurn(reverseInput, { reverseOrder: true });
  assert.deepEqual(
    turnsDesc.map((g) => g.turnNumber),
    [2, 1, 0]
  );
  assert.deepEqual(
    turnsDesc[0].steps.map((s) => s.stepIndex),
    [6, 5]
  );
  assert.equal(turnsDesc[0].turnId, t2.turnId);
  assert.equal(turnsDesc[0].contextDeltaTokens, t2.contextDeltaTokens);
  assert.equal(turnsDesc[1].avgCacheHitPct, t1.avgCacheHitPct);
});

test('groupStepsByTurn handles multi-agent root turns cleanly without subagent context skew, and handles media-only & all-unpriced turns', (t) => {
  const prevLocale = i18nStore.getState().locale;
  setI18nLanguage('zh-CN');
  t.after(() => setI18nLanguage(prevLocale));

  const multiAgentSteps = [
    createBaseStep({
      stepIndex: 1,
      agentId: 'main',
      isSubagent: false,
      createdAtMs: 1795600100000,
      contextTokens: 80000,
      costUsd: null,
      rootTurnIndex: 1,
      isRootTurnStart: true,
      rootTurnPromptClean: '',
      rootTurnHasMedia: true,
      rootTurnMediaOnly: true,
    }),
    createBaseStep({
      stepIndex: 1,
      agentId: 'sub-1',
      agentCascadeId: 'sub-1',
      isSubagent: true,
      createdAtMs: 1795600105000,
      contextTokens: 12000, // Small subagent window must NOT skew main turn endContextTokens!
      costUsd: null,
      rootTurnIndex: 1,
      isRootTurnStart: false,
      rootTurnPromptClean: '',
      rootTurnHasMedia: true,
      rootTurnMediaOnly: true,
    }),
    createBaseStep({
      stepIndex: 2,
      agentId: 'main',
      isSubagent: false,
      createdAtMs: 1795600112000,
      contextTokens: 122500,
      costUsd: null,
      rootTurnIndex: 1,
      isRootTurnStart: false,
      rootTurnPromptClean: '',
      rootTurnHasMedia: true,
      rootTurnMediaOnly: true,
    }),
  ];

  const turns = groupStepsByTurn(multiAgentSteps, { reverseOrder: true, useRootTurn: true });
  assert.equal(turns.length, 1);
  const onlyTurn = turns[0];
  assert.equal(onlyTurn.turnNumber, 1);
  assert.equal(onlyTurn.stepCount, 3);
  assert.equal(onlyTurn.promptText, '[图片/附件提问]');
  assert.equal(onlyTurn.startContextTokens, 80000);
  assert.equal(onlyTurn.endContextTokens, 122500);
  assert.equal(onlyTurn.contextDeltaTokens, 42500);
  assert.equal(onlyTurn.totalCostUsd, null);
  assert.equal(onlyTurn.allStepsUnpriced, true);
  assert.deepEqual(onlyTurn.agentIds, ['main', 'sub-1']);
});

test('filterAndGroupStepsByTurn matches turn prompt or inner step and combines with diagnostic chips & sorting', (t) => {
  const prevLocale = i18nStore.getState().locale;
  setI18nLanguage('zh-CN');
  t.after(() => setI18nLanguage(prevLocale));

  // Note: step #2 intentionally omits turnPrompt to verify prompt inheritance in search!
  const steps = [
    createBaseStep({
      stepIndex: 4,
      createdAtMs: 1795600040000,
      modelShort: 'claude-4',
      modelLabel: 'Claude 4 Sonnet',
      inputTokens: 5000,
      cacheReadTokens: 1000,
      cacheHitPct: 16.7,
      costUsd: 0.09,
      isTurnStart: false,
      turnIndex: 2,
      turnPromptClean: '优化导出报表性能',
    }),
    createBaseStep({
      stepIndex: 3,
      createdAtMs: 1795600030000,
      modelShort: '4-carbon',
      modelLabel: 'Gemini 4 Carbon',
      inputTokens: 1000,
      cacheReadTokens: 9000,
      cacheHitPct: 90,
      costUsd: 0.02,
      isTurnStart: true,
      turnIndex: 2,
      turnPromptClean: '优化导出报表性能',
    }),
    createBaseStep({
      stepIndex: 2,
      createdAtMs: 1795600020000,
      modelShort: '4-carbon',
      modelLabel: 'Gemini 4 Carbon',
      ttftSec: 35,
      costUsd: 0.015,
      isTurnStart: false,
      turnIndex: 1,
      anomaly: { count: 1, severity: 'warn', primaryKind: 'timeout', kinds: { timeout: 1 } },
    }),
    createBaseStep({
      stepIndex: 1,
      createdAtMs: 1795600010000,
      modelShort: '4-carbon',
      modelLabel: 'Gemini 4 Carbon',
      costUsd: 0.01,
      isTurnStart: true,
      turnIndex: 1,
      turnPromptClean: '修复 OAuth 代理超时',
    }),
  ];

  // Search matches Turn 1 prompt -> keeps BOTH step #1 and step #2 even though step #2 had no prompt field
  const byPrompt = filterAndGroupStepsByTurn(steps, { query: 'oauth' });
  assert.equal(byPrompt.turns.length, 1);
  assert.equal(byPrompt.turns[0].turnNumber, 1);
  assert.equal(byPrompt.turns[0].stepCount, 2);
  assert.equal(byPrompt.matchedSteps.length, 2);

  // Search matches step-level model inside Turn 2 -> narrows to step #4 while preserving Turn 2 prompt & turnId
  const byModel = filterAndGroupStepsByTurn(steps, { query: 'claude' });
  assert.equal(byModel.turns.length, 1);
  assert.equal(byModel.turns[0].turnNumber, 2);
  assert.equal(byModel.turns[0].turnId, 'main:3');
  assert.equal(byModel.turns[0].promptText, '优化导出报表性能');
  assert.deepEqual(
    byModel.turns[0].steps.map((s) => s.stepIndex),
    [4]
  );

  // Quick chip low_cache narrows to step #4
  const byLowCache = filterAndGroupStepsByTurn(steps, { quickChip: 'low_cache' });
  assert.equal(byLowCache.turns.length, 1);
  assert.equal(byLowCache.turns[0].turnNumber, 2);
  assert.deepEqual(
    byLowCache.turns[0].steps.map((s) => s.stepIndex),
    [4]
  );

  // Sort turns by cost asc -> Turn 1 ($0.025) before Turn 2 ($0.11)
  const allGrouped = filterAndGroupStepsByTurn(steps);
  const sortedAsc = sortTurnGroups(allGrouped.turns, 'cost', 'asc', {
    sortChildSteps: (child) => sortStepsByColumn(child, 'cost', 'asc'),
  });
  assert.deepEqual(
    sortedAsc.map((g) => g.turnNumber),
    [1, 2]
  );
  assert.deepEqual(
    sortedAsc[1].steps.map((s) => s.stepIndex),
    [3, 4]
  );
});

test('StepsDetailView integrates single 3-option sub-tab (按轮 / 按步查看 / 总汇总), expandable turn rows, expand-all, filtering, and zero regression in default steps mode', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevLocale = i18nStore.getState().locale;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 420,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame() {},
  };
  setI18nLanguage('zh-CN');

  let view = null;
  t.after(() => {
    view?.destroy?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const sampleSteps = [
    createBaseStep({
      stepIndex: 4,
      createdAtMs: 1795600040000,
      totalDurationSec: 4.0,
      inputTokens: 2000,
      cacheReadTokens: 18000,
      outputTokens: 600,
      totalTokens: 20600,
      contextTokens: 72500,
      cacheHitPct: 90,
      costUsd: 0.04,
      isTurnStart: false,
      isLatestTurn: true,
      turnIndex: 2,
      turnPrompt: '实现按提问轮次折叠复盘',
      turnPromptClean: '实现按提问轮次折叠复盘',
      anomaly: { count: 1, severity: 'danger', primaryKind: 'rate_limit', kinds: { rate_limit: 1 } },
    }),
    createBaseStep({
      stepIndex: 3,
      createdAtMs: 1795600030000,
      totalDurationSec: 3.0,
      inputTokens: 4000,
      cacheReadTokens: 16000,
      outputTokens: 500,
      totalTokens: 20500,
      contextTokens: 50000,
      cacheHitPct: 80,
      costUsd: 0.02,
      isTurnStart: true,
      isLatestTurn: true,
      turnIndex: 2,
      turnPrompt: '实现按提问轮次折叠复盘',
      turnPromptClean: '实现按提问轮次折叠复盘',
    }),
    createBaseStep({
      stepIndex: 2,
      modelShort: '4-helix',
      modelLabel: 'Gemini 4 Helix',
      createdAtMs: 1795600018000,
      totalDurationSec: 2.0,
      inputTokens: 5000,
      cacheReadTokens: 1000,
      outputTokens: 400,
      totalTokens: 6400,
      contextTokens: 30000,
      cacheHitPct: 16.7,
      cacheDiagnosis: {
        kind: 'ttl_expired',
        severity: 'warn',
        cacheHitPct: 16.7,
        baselineHitPct: 90,
        uncachedInputTokens: 5000,
        extraCostUsd: 0.01,
      },
      costUsd: 0.015,
      isTurnStart: false,
      turnIndex: 1,
      turnPrompt: '初始化基础组件',
      turnPromptClean: '初始化基础组件',
    }),
    createBaseStep({
      stepIndex: 1,
      createdAtMs: 1795600010000,
      totalDurationSec: 2.0,
      inputTokens: 1000,
      cacheReadTokens: 9000,
      outputTokens: 400,
      totalTokens: 10400,
      contextTokens: 15000,
      cacheHitPct: 90,
      costUsd: 0.01,
      isTurnStart: true,
      turnIndex: 1,
      turnPrompt: '初始化基础组件',
      turnPromptClean: '初始化基础组件',
      isCompactionStep: true,
    }),
  ];

  assert.equal('stepsViewMode' in uiStore.getState(), false);
  assert.equal(countStepTurns(sampleSteps), 2);

  uiStore.setState(
    {
      activeView: 'steps',
      stepsSubTab: 'steps',
      monitorVisible: true,
    },
    { sync: true }
  );
  telemetryStore.setState(
    {
      telemetry: {
        settings: {
          showStepFilterToolbar: true,
          showStepTurnRail: true,
          displayCurrency: 'CNY',
          stepTableColumns: ['step', 'model', 'tps', 'cache', 'cost'],
        },
        activeConversation: {
          cascadeId: 'cid-turn-rollup-1',
          stepCount: 4,
          recentSteps: sampleSteps,
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );

  view = StepsDetailView();
  document.body.appendChild(view.el);

  // 1) Only ONE SegmentedControl in top header with ['turns', 'steps', 'models'], defaulting to 'steps'
  assert.equal('viewModeSwitch' in view.refs, false);
  const headerSegmenteds = view.el.querySelectorAll('.steps-panel-header .segmented');
  assert.equal(headerSegmenteds.length, 1);
  const subTabBtns = view.refs.subTabSwitch.el.querySelectorAll('.seg-btn');
  assert.deepEqual(
    subTabBtns.map((b) => b.getAttribute('data-seg-value')),
    ['turns', 'steps', 'models']
  );
  assert.deepEqual(
    subTabBtns.map((b) => b.textContent),
    ['按轮', '按步查看 (4)', '总汇总']
  );
  assert.equal(uiStore.getState().stepsSubTab, 'steps');
  assert.equal(subTabBtns[1].classList.contains('is-active'), true);
  assert.equal(view.refs.stepsScroll.el.hasAttribute('hidden'), false);
  assert.equal(view.refs.turnsScroll.el.hasAttribute('hidden'), true);
  assert.equal(view.refs.modelsScroll.el.hasAttribute('hidden'), true);
  assert.equal(view.refs.stepsTbody.children.length, 4);

  // 2) Click 'models' ('总汇总') -> renders StepsSummaryPanel & hides step/turn toolbars and viewports
  subTabBtns[2].dispatchEvent({ type: 'click', stopPropagation() {} });
  await Promise.resolve();
  assert.equal(uiStore.getState().stepsSubTab, 'models');
  assert.equal(view.refs.stepsScroll.el.hasAttribute('hidden'), true);
  assert.equal(view.refs.turnsScroll.el.hasAttribute('hidden'), true);
  assert.equal(view.refs.modelsScroll.el.hasAttribute('hidden'), false);
  assert.equal(view.refs.stepsFilterToolbarEl.hasAttribute('hidden'), true);
  assert.equal(view.refs.stepsModelSelect.el.hasAttribute('hidden'), true);
  assert.equal(view.refs.stepsExportMenu.el.hasAttribute('hidden'), true);
  assert.ok(view.refs.modelsScroll.el.querySelector('.models-analytics-pane'));

  // Click 'turns' ('按轮') on the far left -> activates collapsible turn rollup & restores step toolbars
  subTabBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
  await Promise.resolve();

  assert.equal(uiStore.getState().stepsSubTab, 'turns');
  assert.equal(subTabBtns[0].classList.contains('is-active'), true);
  assert.equal(view.refs.stepsScroll.el.hasAttribute('hidden'), true);
  assert.equal(view.refs.turnsScroll.el.hasAttribute('hidden'), false);
  assert.equal(view.refs.modelsScroll.el.hasAttribute('hidden'), true);
  assert.equal(view.refs.stepsFilterToolbarEl.hasAttribute('hidden'), false);
  assert.equal(view.refs.stepsModelSelect.el.hasAttribute('hidden'), false);
  assert.equal(view.refs.stepsExportMenu.el.hasAttribute('hidden'), false);

  // 3) Verify rendered turn table rows (newest-first: #2 then #1)
  const turnHeaders = view.refs.turnsList.refs.tableEl.querySelectorAll('thead th');
  assert.deepEqual(
    turnHeaders.map((th) => th.textContent),
    ['轮次', '提问', '步数', '耗时', '上下文', '缓存', '费用']
  );
  const turnItems = view.refs.turnsList.refs.listEl.querySelectorAll('.step-turn-item');
  assert.equal(turnItems.length, 2);
  assert.equal(turnItems[0].querySelector('.step-turn-badge').textContent, '#2');
  assert.equal(turnItems[0].querySelector('.step-turn-prompt').textContent, '实现按提问轮次折叠复盘');
  assert.match(turnItems[0].querySelector('.step-turn-prompt').getAttribute('title') || '', /实现按提问轮次折叠复盘/);
  assert.equal(turnItems[0].querySelector('.step-turn-metric.is-steps').textContent, '2');
  assert.equal(turnItems[0].querySelector('.step-turn-metric.is-ctx').textContent, '+42.5k');
  assert.equal(turnItems[0].querySelector('.step-turn-metric.is-cache').textContent, '85%');
  assert.equal(turnItems[0].querySelector('.step-turn-cost').textContent, '$0.060');
  assert.match(turnItems[0].querySelector('.step-turn-cost').getAttribute('title') || '', /¥/);
  assert.equal(turnItems[0].getAttribute('data-has-anomaly'), 'danger');

  assert.equal(turnItems[1].querySelector('.step-turn-badge').textContent, '#1');
  assert.equal(turnItems[1].getAttribute('data-has-compaction'), 'true');
  assert.equal(turnItems[1].querySelector('.step-turn-detail-row').hasAttribute('hidden'), true);

  // 4) Click #2 row -> expands its 2 raw steps in place via StepTableWidget
  const t2Header = turnItems[0].querySelector('.step-turn-header');
  t2Header.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(turnItems[0].classList.contains('is-expanded'), true);
  assert.equal(t2Header.getAttribute('aria-expanded'), 'true');
  const t2DetailRow = turnItems[0].querySelector('.step-turn-detail-row');
  const t2Body = turnItems[0].querySelector('.step-turn-body');
  assert.equal(t2DetailRow.hasAttribute('hidden'), false);
  const t2Rows = t2Body.querySelectorAll('tbody tr');
  assert.equal(t2Rows.length, 2);
  assert.equal(t2Rows[0].children[0].textContent, '#4');
  assert.equal(t2Rows[1].children[0].textContent, '#3');
  assert.equal(t2Rows[0].classList.contains('is-anomaly-danger'), true);

  // Click #2 again -> collapses and unmounts child table cleanly
  t2Header.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(turnItems[0].classList.contains('is-expanded'), false);
  assert.equal(t2DetailRow.hasAttribute('hidden'), true);
  assert.equal(t2Body.children.length, 0);

  // 5) Expand all / Collapse all toggle inside '轮次' table header (zero extra top bar)
  const toggleAllBtn = view.refs.turnsList.refs.toggleAllBtn;
  assert.equal(toggleAllBtn.getAttribute('aria-label'), '全部展开');
  assert.equal(toggleAllBtn.getAttribute('data-expanded-all'), 'false');
  toggleAllBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(toggleAllBtn.getAttribute('aria-label'), '全部折叠');
  assert.equal(toggleAllBtn.getAttribute('data-expanded-all'), 'true');
  assert.equal(turnItems.every((el) => el.classList.contains('is-expanded')), true);
  assert.equal(turnItems[1].querySelectorAll('.step-turn-body tbody tr').length, 2);

  toggleAllBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(toggleAllBtn.getAttribute('aria-label'), '全部展开');
  assert.equal(toggleAllBtn.getAttribute('data-expanded-all'), 'false');
  assert.equal(turnItems.every((el) => !el.classList.contains('is-expanded')), true);

  // 6) Live search filters turns by prompt text & updates 按步查看 counts while keeping 按轮 compact
  view.refs.stepSearchInput.value = '初始化';
  view.refs.stepSearchInput.dispatchEvent({ type: 'input', target: view.refs.stepSearchInput });
  let filteredItems = view.refs.turnsList.refs.listEl.querySelectorAll('.step-turn-item');
  assert.equal(filteredItems.length, 1);
  assert.equal(filteredItems[0].querySelector('.step-turn-badge').textContent, '#1');
  assert.deepEqual(
    subTabBtns.map((b) => b.textContent),
    ['按轮', '按步查看 (2/4)', '总汇总']
  );

  // Clear search -> restores both turns; click cache_miss chip -> narrows to T#1 (step #2)
  view.refs.stepSearchInput.value = '';
  view.refs.stepSearchInput.dispatchEvent({ type: 'input', target: view.refs.stepSearchInput });
  const cacheMissChip = view.refs.stepQuickChipsEl
    .querySelectorAll('.seg-btn')
    .find((b) => b.getAttribute('data-seg-value') === 'cache_miss');
  assert.ok(cacheMissChip);
  cacheMissChip.dispatchEvent({ type: 'click', stopPropagation() {} });
  filteredItems = view.refs.turnsList.refs.listEl.querySelectorAll('.step-turn-item');
  assert.equal(filteredItems.length, 1);
  assert.equal(filteredItems[0].querySelector('.step-turn-badge').textContent, '#1');
  assert.equal(filteredItems[0].querySelector('.step-turn-metric.is-steps').textContent, '1');
  assert.deepEqual(
    subTabBtns.map((b) => b.textContent),
    ['按轮', '按步查看 (1/4)', '总汇总']
  );

  // 7) Conversation switch resets expanded state while keeping UI-session turns sub-tab
  cacheMissChip.dispatchEvent({ type: 'click', stopPropagation() {} });
  view.refs.turnsList.refs.toggleAllBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(view.refs.turnsList.refs.expandedTurnIds.size, 2);

  telemetryStore.setState(
    {
      telemetry: {
        ...telemetryStore.getState().telemetry,
        activeConversation: {
          cascadeId: 'cid-turn-rollup-2',
          stepCount: 1,
          recentSteps: [
            createBaseStep({
              stepIndex: 1,
              isTurnStart: true,
              turnIndex: 1,
              turnPromptClean: '新会话第一轮',
            }),
          ],
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );
  assert.equal(uiStore.getState().stepsSubTab, 'turns');
  assert.equal(view.refs.turnsList.refs.expandedTurnIds.size, 0);
  const conv2Items = view.refs.turnsList.refs.listEl.querySelectorAll('.step-turn-item');
  assert.equal(conv2Items.length, 1);
  assert.equal(conv2Items[0].querySelector('.step-turn-prompt').textContent, '新会话第一轮');
  assert.deepEqual(
    subTabBtns.map((b) => b.textContent),
    ['按轮', '按步查看 (1)', '总汇总']
  );

  // 8) Switching locale refreshes 3-option subTabSwitch and turnsList labels dynamically
  setI18nLanguage('en-US');
  await Promise.resolve();
  const enSubTabBtns = view.refs.subTabSwitch.el.querySelectorAll('.seg-btn');
  assert.deepEqual(
    enSubTabBtns.map((b) => b.textContent),
    ['Turns', 'Steps (1)', 'Analytics']
  );
  assert.equal(view.refs.turnsList.refs.toggleAllBtn.getAttribute('aria-label'), 'Expand all');
  assert.deepEqual(
    view.refs.turnsList.refs.tableEl.querySelectorAll('thead th').map((th) => th.textContent),
    ['Turn', 'Prompt', 'Steps', 'Time(s)', 'Context', 'Cache', 'Cost']
  );
});

test('StepsDetailView turns mode supports single-agent filtering in multi-agent sessions and preserves safety/column settings inside expanded rows', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevLocale = i18nStore.getState().locale;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 500,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  let view = null;
  t.after(() => {
    view?.destroy?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const mainStep = createBaseStep({
    stepIndex: 1,
    agentId: 'main',
    agentIndex: 0,
    isSubagent: false,
    createdAtMs: 1795600200000,
    contextTokens: 40000,
    costUsd: 0.02,
    turnIndex: 1,
    isTurnStart: true,
    turnPromptClean: '主会话派发任务',
    rootTurnIndex: 1,
    isRootTurnStart: true,
    rootTurnPromptClean: '主会话派发任务',
  });
  const subStep = createBaseStep({
    stepIndex: 1,
    agentId: 'sub-worker-1',
    agentCascadeId: 'sub-worker-1',
    agentIndex: 1,
    agentBadge: 'S1',
    agentLabel: 'Worker 1',
    isSubagent: true,
    createdAtMs: 1795600205000,
    contextTokens: 12000,
    costUsd: 0.005,
    turnIndex: 1,
    isTurnStart: true,
    turnPromptClean: '子代理执行细节',
    rootTurnIndex: 1,
    isRootTurnStart: false,
    rootTurnPromptClean: '主会话派发任务',
    safetyReview: { tier: 'heavy', heavyCalls: 1, lightCalls: 0, blockedMs: 320 },
  });

  uiStore.setState(
    {
      activeView: 'steps',
      stepsSubTab: 'turns',
      selectedAgentScope: 'all',
      monitorVisible: true,
    },
    { sync: true }
  );
  telemetryStore.setState(
    {
      telemetry: {
        settings: {
          showStepSafetyReview: true,
          showStepAgentBadge: true,
          stepTableColumns: ['step', 'model', 'cost'],
        },
        activeConversation: {
          cascadeId: 'cid-multi-turn-1',
          stepCount: 2,
          hasSubagents: true,
          recentSteps: [subStep, mainStep],
          agents: [
            {
              agentId: 'main',
              isMain: true,
              stepCount: 1,
              recentSteps: [mainStep],
              modelBreakdown: [],
            },
            {
              agentId: 'sub-worker-1',
              isMain: false,
              agentIndex: 1,
              shortLabel: 'Worker 1',
              stepCount: 1,
              recentSteps: [subStep],
              modelBreakdown: [],
            },
          ],
          aggregated: {
            stepCount: 2,
            recentSteps: [subStep, mainStep],
            modelBreakdown: [],
          },
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );

  view = StepsDetailView();
  document.body.appendChild(view.el);

  // Merged 'all' view rolls both steps into 1 root turn with main prompt
  let items = view.refs.turnsList.refs.listEl.querySelectorAll('.step-turn-item');
  assert.equal(items.length, 1);
  assert.equal(items[0].querySelector('.step-turn-prompt').textContent, '主会话派发任务');
  assert.equal(items[0].querySelector('.step-turn-metric.is-steps').textContent, '2');

  // Expand turn -> verify child table respects 3 columns and safety review heavy class
  items[0].querySelector('.step-turn-header').dispatchEvent({ type: 'click', stopPropagation() {} });
  const childRows = items[0].querySelectorAll('.step-turn-body tbody tr');
  assert.equal(childRows.length, 2);
  assert.equal(items[0].querySelectorAll('.step-turn-body thead th').length, 3);
  assert.equal(childRows[0].classList.contains('is-safety-heavy'), true);

  // Filter down to single subagent -> groups that subagent's own turn prompt
  uiStore.setState({ selectedAgentScope: 'sub-worker-1' }, { sync: true });
  items = view.refs.turnsList.refs.listEl.querySelectorAll('.step-turn-item');
  assert.equal(items.length, 1);
  assert.equal(items[0].querySelector('.step-turn-prompt').textContent, '子代理执行细节');
  assert.equal(items[0].querySelector('.step-turn-metric.is-steps').textContent, '1');
});

test('StepTurnRollupList virtualizes large 200-turn sessions, shifts visible window on scroll, and bounds mounted child tables on expand-all', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevLocale = i18nStore.getState().locale;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 520,
    innerHeight: 600,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  let view = null;
  t.after(() => {
    view?.destroy?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  // Build 200 turns x 10 steps = 2,000 steps (matching heavy real-world sessions)
  const manySteps = [];
  let stepSeq = 1;
  for (let turn = 1; turn <= 200; turn += 1) {
    for (let s = 0; s < 10; s += 1) {
      manySteps.push(
        createBaseStep({
          stepIndex: stepSeq,
          createdAtMs: 1795600000000 + stepSeq * 1000,
          contextTokens: 20000 + turn * 200 + s * 50,
          inputTokens: 1000,
          cacheReadTokens: 18000,
          costUsd: 0.01,
          turnIndex: turn,
          isTurnStart: s === 0,
          isLatestTurn: turn === 200,
          turnPromptClean: `第 ${turn} 轮测试提问内容`,
        })
      );
      stepSeq += 1;
    }
  }
  const reverseSteps = [...manySteps].reverse();

  uiStore.setState({ activeView: 'steps', stepsSubTab: 'turns', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      telemetry: {
        settings: { stepTableColumns: ['step', 'model', 'cost'] },
        activeConversation: {
          cascadeId: 'cid-virtual-200',
          stepCount: reverseSteps.length,
          recentSteps: reverseSteps,
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );

  view = StepsDetailView();
  document.body.appendChild(view.el);
  const turnsEl = view.refs.turnsList.el;
  const tableEl = view.refs.turnsList.refs.tableEl;
  turnsEl.clientHeight = 520;
  turnsEl.scrollTop = 0;

  // 1) Virtualized: mounts only viewport + overscan slice, NEVER all 200 turns
  assert.equal(tableEl.classList.contains('is-virtualized'), true);
  const initialGroups = tableEl.querySelectorAll('.step-turn-item');
  assert.ok(initialGroups.length > 0 && initialGroups.length <= 50, `Expected <=50 mounted turn groups, got ${initialGroups.length}`);
  assert.equal(initialGroups[0].querySelector('.step-turn-badge').textContent, '#200');
  assert.ok(tableEl.querySelector('.step-turn-vspacer[data-spacer="bottom"]'));

  // 2) Scrolling to the middle shifts mounted slice cleanly without accumulating DOM nodes
  turnsEl.scrollTop = 3100;
  turnsEl.dispatchEvent({ type: 'scroll' });
  const midGroups = tableEl.querySelectorAll('.step-turn-item');
  assert.ok(midGroups.length > 0 && midGroups.length <= 60, `Expected <=60 mounted turn groups after scroll, got ${midGroups.length}`);
  assert.ok(tableEl.querySelector('.step-turn-vspacer[data-spacer="top"]'));
  assert.ok(tableEl.querySelector('.step-turn-vspacer[data-spacer="bottom"]'));
  const midBadges = midGroups.map((el) => el.querySelector('.step-turn-badge').textContent);
  assert.equal(midBadges.includes('#200'), false, 'Top turns unmounted after scrolling to middle');

  // 3) Expand all on 200 turns uses pixel-budget virtual window (only ~3-6 child tables, NEVER 200 or 35!)
  turnsEl.scrollTop = 0;
  turnsEl.dispatchEvent({ type: 'scroll' });
  view.refs.turnsList.refs.toggleAllBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(view.refs.turnsList.refs.expandedTurnIds.size, 200);
  const mountedChildTables = tableEl.querySelectorAll('.step-turn-body .steps-data-table');
  assert.ok(
    mountedChildTables.length > 0 && mountedChildTables.length <= 10,
    `Expand-all must strictly bound mounted child tables by pixel budget (got ${mountedChildTables.length})`
  );

  // Scrolling far down while expanded shifts visible child tables and keeps count strictly bounded
  turnsEl.scrollTop = 18000;
  turnsEl.dispatchEvent({ type: 'scroll' });
  const scrolledChildTables = tableEl.querySelectorAll('.step-turn-body .steps-data-table');
  assert.ok(
    scrolledChildTables.length > 0 && scrolledChildTables.length <= 10,
    `Scrolled expanded view must stay tightly bounded (got ${scrolledChildTables.length})`
  );

  // Collapse all cleans up every mounted child table
  view.refs.turnsList.refs.toggleAllBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(tableEl.querySelectorAll('.step-turn-body .steps-data-table').length, 0);
});
