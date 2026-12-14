import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockDom } from './mock-dom.mjs';
import {
  ContextWindowWidget,
  formatContextLegendPct,
} from '../src/components/widgets/ContextWindowWidget.js';
import {
  DEFAULT_MODULE_CONFIGS,
  normalizeHoverModuleConfigs,
  normalizeModuleConfigs,
  resolveEffectiveModuleConfigs,
} from '../shared/settings-normalization.mjs';
import { createModuleSubEditor } from '../src/features/settings/moduleSubEditor.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';

function makeContextPayload(contextOverrides = {}, settingsOverrides = {}) {
  return {
    settings: {
      language: 'zh-CN',
      ...settingsOverrides,
    },
    activeConversation: {
      cascadeId: 'conv-legend-pct',
      hasSubagents: false,
      context: {
        totalTokens: 0,
        limitTokens: 256000,
        compactionLimitTokens: 256000,
        ...contextOverrides,
      },
    },
  };
}

test('formatContextLegendPct formats normal percentages, <0.1% boundary, zero values, and zero total safely', () => {
  assert.equal(formatContextLegendPct(12400, 68132), '18.2%');
  assert.equal(formatContextLegendPct(76000, 256000), '29.7%');
  assert.equal(formatContextLegendPct(256, 256000), '0.1%');
  assert.equal(formatContextLegendPct(256000, 256000), '100%');
  assert.equal(formatContextLegendPct(300000, 256000), '100%');

  assert.equal(formatContextLegendPct(255, 256000), '<0.1%');
  assert.equal(formatContextLegendPct(100, 256000), '<0.1%');
  assert.equal(formatContextLegendPct(1, 1_000_000), '<0.1%');

  assert.equal(formatContextLegendPct(0, 256000), '');
  assert.equal(formatContextLegendPct(-10, 256000), '');
  assert.equal(formatContextLegendPct(Number.NaN, 256000), '');

  assert.equal(formatContextLegendPct(1000, 0), '');
  assert.equal(formatContextLegendPct(0, 0), '');
  assert.equal(formatContextLegendPct(1000, -256000), '');
  assert.equal(formatContextLegendPct(1000, Number.NaN), '');
});

test('showLegendPct defaults to false and normalizes across overview and hover module configs', () => {
  assert.equal(DEFAULT_MODULE_CONFIGS.context.showLegendPct, false);
  assert.deepEqual(normalizeModuleConfigs({ context: { showLegendPct: false } }), {});
  assert.deepEqual(normalizeModuleConfigs({ context: { showLegendPct: true } }), {
    context: { showLegendPct: true },
  });
  assert.deepEqual(normalizeHoverModuleConfigs({ context: { showLegendPct: true } }), {
    context: { showLegendPct: true },
  });

  const defaultOverview = resolveEffectiveModuleConfigs('overview', {});
  assert.equal(defaultOverview.context.showLegendPct, false);
  const defaultHover = resolveEffectiveModuleConfigs('hover', {
    hoverSyncOverviewMetrics: false,
  });
  assert.equal(defaultHover.context.showLegendPct, false);

  const enabledHover = resolveEffectiveModuleConfigs('hover', {
    hoverSyncOverviewMetrics: false,
    hoverModuleConfigs: { context: { showLegendPct: true } },
  });
  assert.equal(enabledHover.context.showLegendPct, true);
});

test('ContextWindowWidget hides legend percentages by default and renders boundary-accurate shares when showLegendPct is enabled', (t) => {
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  const widget = ContextWindowWidget({ mode: 'overview' });
  t.after(() => {
    widget.destroy();
    setI18nLanguage(origLocale);
    globalThis.document = origDoc;
    globalThis.window = origWin;
  });

  const findLegend = (key) =>
    widget.el.querySelectorAll('.legend-item').find((el) => el.getAttribute('data-ch-key') === key);

  const sampleContext = {
    totalTokens: 130856,
    limitTokens: 256000,
    compactionLimitTokens: 256000,
    toolResultsTokens: 76000, // 29.6875% -> 29.7%
    assistantTokens: 42000, // 16.40625% -> 16.4%
    systemPromptTokens: 12400, // 4.84375% -> 4.8%
    userInputTokens: 256, // exact 0.1%
    subagentTokens: 200, // 0.078125% -> <0.1%
    mcpToolsTokens: 0,
    skillsTokens: 0,
    userRulesTokens: 0,
    checkpointTokens: 0,
    systemToolsTokens: 0,
  };

  // 1. Default (showLegendPct = false): percentages stay hidden and empty
  widget.refs.update({
    data: makeContextPayload(sampleContext),
  });
  assert.equal(findLegend('toolResults').querySelector('.legend-val')?.textContent, '76.0k');
  assert.equal(findLegend('toolResults').querySelector('.legend-pct')?.textContent, '');
  assert.equal(findLegend('toolResults').querySelector('.legend-pct')?.hasAttribute('hidden'), true);
  assert.equal(findLegend('toolResults').children[1].textContent, '76.0k');

  // 2. Enabled (showLegendPct = true): normal, 0.1%, <0.1%, and zero channels
  widget.refs.update({
    data: makeContextPayload(sampleContext, {
      overviewModuleConfigs: { context: { showLegendPct: true } },
    }),
  });

  const toolRes = findLegend('toolResults');
  assert.equal(toolRes.querySelector('.legend-val')?.textContent, '76.0k');
  assert.equal(toolRes.querySelector('.legend-pct')?.textContent, '29.7%');
  assert.equal(toolRes.querySelector('.legend-pct')?.hasAttribute('hidden'), false);

  const assistant = findLegend('assistant');
  assert.equal(assistant.querySelector('.legend-val')?.textContent, '42.0k');
  assert.equal(assistant.querySelector('.legend-pct')?.textContent, '16.4%');
  assert.equal(assistant.querySelector('.legend-pct')?.hasAttribute('hidden'), false);

  const sysPrompt = findLegend('systemPrompt');
  assert.equal(sysPrompt.querySelector('.legend-val')?.textContent, '12.4k');
  assert.equal(sysPrompt.querySelector('.legend-pct')?.textContent, '4.8%');

  const userInput = findLegend('userInput');
  assert.equal(userInput.querySelector('.legend-val')?.textContent, '256');
  assert.equal(userInput.querySelector('.legend-pct')?.textContent, '0.1%');
  assert.equal(userInput.querySelector('.legend-pct')?.hasAttribute('hidden'), false);

  const subagent = findLegend('subagent');
  assert.equal(subagent.querySelector('.legend-val')?.textContent, '200');
  assert.equal(subagent.querySelector('.legend-pct')?.textContent, '<0.1%');
  assert.equal(subagent.querySelector('.legend-pct')?.hasAttribute('hidden'), false);

  const mcpTools = findLegend('mcpTools');
  assert.equal(mcpTools.querySelector('.legend-val')?.textContent, '0');
  assert.equal(mcpTools.querySelector('.legend-pct')?.textContent, '');
  assert.equal(mcpTools.querySelector('.legend-pct')?.hasAttribute('hidden'), true);

  // 3. Toggling showLegendPct back to false immediately clears and hides percentages
  widget.refs.update({
    data: makeContextPayload(sampleContext, {
      overviewModuleConfigs: { context: { showLegendPct: false } },
    }),
  });
  assert.equal(toolRes.querySelector('.legend-pct')?.textContent, '');
  assert.equal(toolRes.querySelector('.legend-pct')?.hasAttribute('hidden'), true);

  // 4. Empty context (totalTokens = 0) with showLegendPct = true hides all .legend-pct
  widget.refs.update({
    data: makeContextPayload(
      { totalTokens: 0 },
      { overviewModuleConfigs: { context: { showLegendPct: true } } }
    ),
  });
  for (const item of widget.el.querySelectorAll('.legend-item')) {
    if (item.getAttribute('data-ch-key') === 'free') continue;
    assert.equal(item.querySelector('.legend-val')?.textContent, '0');
    assert.equal(item.querySelector('.legend-pct')?.textContent, '');
    assert.equal(item.querySelector('.legend-pct')?.hasAttribute('hidden'), true);
  }

  // 5. detailed_list free row respects showLegendPct (on & off) and hides at 0
  widget.refs.update({
    data: makeContextPayload(
      {
        totalTokens: 128000,
        limitTokens: 256000,
        compactionLimitTokens: 256000,
        toolResultsTokens: 128000,
      },
      {
        overviewModuleConfigs: {
          context: { legendMode: 'detailed_list', showFreeChannel: true, showLegendPct: true },
        },
      }
    ),
  });
  const freeRow = findLegend('free');
  assert.ok(freeRow);
  assert.equal(freeRow.querySelector('.legend-val')?.textContent, '128.0k');
  assert.equal(freeRow.querySelector('.legend-pct')?.textContent, '50.0%');
  assert.equal(freeRow.querySelector('.legend-pct')?.hasAttribute('hidden'), false);

  widget.refs.update({
    data: makeContextPayload(
      {
        totalTokens: 256000,
        limitTokens: 256000,
        compactionLimitTokens: 256000,
        toolResultsTokens: 256000,
      },
      {
        overviewModuleConfigs: {
          context: { legendMode: 'detailed_list', showFreeChannel: true, showLegendPct: true },
        },
      }
    ),
  });
  assert.equal(findLegend('toolResults').querySelector('.legend-pct')?.textContent, '100%');
  assert.equal(freeRow.querySelector('.legend-val')?.textContent, '0');
  assert.equal(freeRow.querySelector('.legend-pct')?.textContent, '');
  assert.equal(freeRow.querySelector('.legend-pct')?.hasAttribute('hidden'), true);

  // 6. Independent hover mode reads hoverModuleConfigs.context.showLegendPct
  const hoverWidget = ContextWindowWidget({ mode: 'hover' });
  t.after(() => hoverWidget.destroy());
  hoverWidget.refs.update({
    data: makeContextPayload(sampleContext, {
      hoverSyncOverviewMetrics: false,
      overviewModuleConfigs: { context: { showLegendPct: false } },
      hoverModuleConfigs: { context: { showLegendPct: true } },
    }),
  });
  const hoverToolRes = hoverWidget.el
    .querySelectorAll('.legend-item')
    .find((el) => el.getAttribute('data-ch-key') === 'toolResults');
  assert.equal(hoverToolRes.querySelector('.legend-pct')?.textContent, '29.7%');
  assert.equal(hoverToolRes.querySelector('.legend-pct')?.hasAttribute('hidden'), false);
});

test('moduleSubEditor renders showLegendPct switch below hideZeroChannels in context & legendItem editors', (t) => {
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');
  t.after(() => {
    setI18nLanguage(origLocale);
    globalThis.document = origDoc;
    globalThis.window = origWin;
  });

  const draft = {
    overviewModuleConfigs: {},
    hoverModuleConfigs: {},
    hoverSyncOverviewMetrics: false,
    contextChannelColors: {},
    metricStageRules: {},
  };
  const openedMenus = [];
  const editor = createModuleSubEditor({
    mode: 'overview',
    getDraft: () => draft,
    slotMenu: {
      open(opts) {
        openedMenus.push(opts);
      },
      refreshLayout() {},
    },
    commitModuleConfigs(nextAll) {
      draft.overviewModuleConfigs = nextAll;
    },
    commitChannelColor() {},
    previewChannelColor() {},
    commitStageRule() {},
    previewStageRule() {},
  });

  const anchorEl = document.createElement('div');
  const findToggleBtn = (row, val) =>
    row.querySelectorAll('.seg-btn').find((btn) => btn.getAttribute('data-seg-value') === val);

  // Context module menu: showLegendPct sits directly under hideZeroChannels
  editor.openModuleMenu({
    moduleKey: 'context',
    anchorEl,
    modules: ['context'],
    allModuleOptions: [{ value: 'context', label: '上下文窗口' }],
    onSelectModule() {},
    onRemoveModule() {},
  });
  const modMenu = openedMenus.at(-1);
  assert.ok(modMenu && Array.isArray(modMenu.afterContent));
  const firstSectionRows = modMenu.afterContent[0].querySelectorAll('.canvas-menu-section-row');
  const labels = firstSectionRows.map(
    (row) => row.querySelector('.canvas-menu-section-label')?.textContent
  );
  const hideZeroIdx = labels.indexOf('隐藏 0 Token 通道');
  const showLegendPctIdx = labels.indexOf('显示图例占比');
  assert.ok(hideZeroIdx >= 0, 'hideZeroChannels toggle exists');
  assert.equal(showLegendPctIdx, hideZeroIdx + 1, 'showLegendPct sits directly below hideZeroChannels');

  const showLegendPctRow = firstSectionRows[showLegendPctIdx];
  assert.equal(findToggleBtn(showLegendPctRow, 'off').classList.contains('is-active'), true, 'default off');
  findToggleBtn(showLegendPctRow, 'on').dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(draft.overviewModuleConfigs.context?.showLegendPct, true);
  modMenu.onCloseCleanup?.();

  // Legend item sub-element menu also places showLegendPct right below hideZeroChannels
  editor.openSubElementMenu('context', 'legendItem', anchorEl, {
    channelKey: 'systemPrompt',
    label: '系统提示词',
  });
  const subMenu = openedMenus.at(-1);
  assert.ok(subMenu && Array.isArray(subMenu.beforeContent));
  const subSectionRows = subMenu.beforeContent[0].querySelectorAll('.canvas-menu-section-row');
  const subLabels = subSectionRows.map(
    (row) => row.querySelector('.canvas-menu-section-label')?.textContent
  );
  const subPctIdx = subLabels.indexOf('显示图例占比');
  assert.equal(subPctIdx, subLabels.indexOf('隐藏 0 Token 通道') + 1);
  const subRow = subSectionRows[subPctIdx];
  assert.equal(findToggleBtn(subRow, 'on').classList.contains('is-active'), true, 'reflects updated config');
  findToggleBtn(subRow, 'off').dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(Boolean(draft.overviewModuleConfigs.context?.showLegendPct), false);
  subMenu.onCloseCleanup?.();
});

test('Context legend percentage styles stay compact and aligned in views-overview.css', () => {
  const css = readFileSync(
    new URL('../src/styles/views-overview.css', import.meta.url),
    'utf8'
  );
  assert.match(css, /\.legend-right\s*\{[^}]*display:\s*inline-flex;/);
  assert.match(css, /\.legend-pct\s*\{[^}]*color:\s*var\(--text-muted\);/);
  assert.match(css, /\.legend-pct\[hidden\][\s\S]*?display:\s*none\s*!important;/);
});
