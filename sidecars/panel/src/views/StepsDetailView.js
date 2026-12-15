/**
 * @fileoverview View 3: StepsDetailView (步骤明细和总汇总分析视图).
 * 提供“按轮”、“按步查看”、“总汇总”三段子视图切换：
 * - 按轮视图按用户提问轮次折叠聚合上下文净增量、加权缓存命中率和轮次耗时费用，点击单轮就地展开单步表；
 * - 按步查看通过 `stepColumnRegistry.js` 动态渲染用户自选的 2..12 个字段列，支持行级增量对账；
 * - 总汇总视图提供会话线性走势图、多模型同图趋势拟合曲线和极简高密度模型总览卡片。
 */

import { normalizeClientFontScale } from '../core/appearance.js';
import { normalizeDisplayCurrency } from '../../shared/currency-catalog.mjs';
import { mergeSelectedAgentUnits, normalizeMultiModelSelection } from '../features/steps/stepsViewModel.js';
import {
  filterAndGroupStepsByTurn,
  sortTurnGroups,
} from '../features/steps/stepTurnRollup.js';
import { createStepTurnRollupList } from '../features/steps/StepTurnRollupList.js';
import { createStepsSummaryPanel } from '../features/steps/StepsSummaryPanel.js';
import { defineComponent } from '../core/component.js';
import { h, patchAttr, patchText } from '../core/domPatch.js';
import { findWidthMorphingPopover } from '../core/geometry.js';
import { formatAnomalyKindLabel } from '../domain/stepDiagnostics.js';

import { resolveModelDisplayInfo } from '../domain/modelPresentation.js';
import {
  buildModelDisplaySettingsSig,
  normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix,
  normalizeModelHideVendorPrefix,
  normalizeModelPlaceholderCodeMode,
  normalizeStepTableColumns as normalizeClientStepColumns,
  normalizeStepTokenComboFormat as normalizeClientStepTokenComboFormat,
  normalizeTokenUnitMode,
} from '../../shared/settings-normalization.mjs';
import {
  computeStepQuickChipCounts,
  filterStepsBySearchAndChip,
} from '../core/stepInspector.js';
import { buildStepsExportBaseName, buildStepsMarkdownReport, buildStepsXlsx } from '../reports/stepsReport.js';
import { sanitizeExportFilename } from '../reports/exportCommon.js';
import {
  copyTextWithFeedback,
  exportBinaryFileWithFeedback,
} from '../core/fileExportClient.js';

import { ActionMenu } from '../components/ui/ActionMenu.js';
import { ShareRecapModal } from '../components/modals/ShareRecapModal.js';
import { getEffectiveLocale, i18nStore, t } from '../i18n/index.js';
import { formatAgentLabel } from '../domain/agentPresentation.js';
import { getDefaultCtxInspectorAgentId, resolveScopedConversation } from '../domain/telemetrySelectors.js';
import { telemetryStore } from '../store/telemetryState.js';
import { getVisibleMonitorView, uiStore } from '../store/uiStore.js';
import { MODEL_COLOR_VARS, getStepModelGroupKey } from '../components/charts/stepChartMath.js';


import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { CustomSelect } from '../components/ui/CustomSelect.js';

import { createSearchInput } from '../components/ui/SearchInput.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';
import { StepTableWidget } from '../components/widgets/StepTableWidget.js';
import { sortStepsByColumn } from '../registries/stepColumnRegistry.js';

export const StepsDetailView = defineComponent({
  name: 'StepsDetailView',
  setup({ getProps, onCleanup }) {
    const onLayoutChange =
      typeof getProps?.()?.onLayoutChange === 'function' ? getProps().onLayoutChange : null;
    let selectedAgentScopes = [uiStore.getState().selectedAgentScope || 'all'];
    let lastSyncedUiScope = uiStore.getState().selectedAgentScope || 'all';
    let selectedTableModels = ['__all__'];
    let onlyAnomalies = false;
    let anomalyKindFilter = '';
    let stepSearchQuery = '';
    let stepQuickChip = '';
    let currentTableSteps = [];
    let currentAllConvSteps = [];
    let currentDisplaySettings = {};
    let sortKey = '';
    let sortDir = '';
    let cachedSortSrc = null;
    let cachedSortSig = '';
    let cachedSortedOut = [];
    let cachedTurnsSrcSteps = null;
    let cachedTurnsSig = '';
    let cachedTurnsOut = null;

    function applyAgentScopesSelection(nextScopes) {
      selectedAgentScopes = nextScopes;
      const mappedSingle =
        nextScopes.length === 1 && nextScopes[0] !== 'all' ? nextScopes[0] : 'all';
      const prevUiScope = uiStore.getState().selectedAgentScope;
      lastSyncedUiScope = mappedSingle;
      if (prevUiScope !== mappedSingle) {
        const curCtxId = uiStore.getState().ctxInspectorAgentId;
        const shouldResetSubCtx =
          mappedSingle === 'all' && curCtxId && curCtxId !== 'main' && curCtxId !== 'auto';
        uiStore.setState({
          selectedAgentScope: mappedSingle,
          ...(shouldResetSubCtx
            ? {
                ctxInspectorAgentId: getDefaultCtxInspectorAgentId(
                  telemetryStore.getState().telemetry?.settings
                ),
              }
            : {}),
        });
      } else if (latestSlice) {
        renderStepsData(latestSlice);
      }
    }

    const inlineScopeSelect = CustomSelect({
      multiple: true,
      allValue: 'all',
      collapseAll: true,
      multiUnit: t('steps.unitAgent'),
      modelValue: selectedAgentScopes,
      placeholder: t('steps.allAgents'),
      className: 'steps-inline-scope-select',
      options: [{ value: 'all', label: t('steps.allAgents') }],
      onUpdateModelValue: (nextScopes) => {
        if (!Array.isArray(nextScopes) || nextScopes.length === 0) return;
        applyAgentScopesSelection(nextScopes);
      },
    });
    inlineScopeSelect.el.setAttribute('hidden', '');

    const stepsModelSelect = CustomSelect({
      multiple: true,
      allValue: '__all__',
      collapseAll: false,
      multiUnit: t('steps.unitModel'),
      modelValue: selectedTableModels,
      placeholder: t('steps.allModels'),
      className: 'steps-inline-model-select',
      options: [{ value: '__all__', label: t('steps.allModels') }],
      onUpdateModelValue: (nextModels) => {
        if (!Array.isArray(nextModels) || nextModels.length === 0) return;
        selectedTableModels = nextModels;
        if (latestSlice) renderStepsData(latestSlice);
      },
    });
    stepsModelSelect.el.setAttribute('hidden', '');

    function normalizeStepsSubTab(tab) {
      return tab === 'turns' || tab === 'models' ? tab : 'steps';
    }

    const initialSubTab = normalizeStepsSubTab(uiStore.getState().stepsSubTab);
    const subTabSwitch = SegmentedControl({
      ariaLabel: t('steps.title'),
      modelValue: initialSubTab,
      options: [
        { value: 'turns', label: t('steps.tabTurns') },
        { value: 'steps', label: t('steps.tabSteps', { count: 0 }) },
        { value: 'models', label: t('steps.tabModels') },
      ],
      onUpdateModelValue: (nextTab) => {
        uiStore.setState({ stepsSubTab: normalizeStepsSubTab(nextTab) });
      },
    });

    // --- 子视图 1：单步明细表（委托给可复用的 `StepTableWidget` 解耦组件） ---
    let stepsScroll = null;
    const stepTableWidget = StepTableWidget({
      onSelectAgentScopes: applyAgentScopesSelection,
      onVirtualHeightChange: () => stepsScroll?.refresh(),
      onSortChange: (nextKey, nextDir) => {
        sortKey = nextKey || '';
        sortDir = nextDir || '';
        if (latestSlice) renderStepsData(latestSlice);
      },
    });
    const {
      stepsTablePane,
      stepsTableEl,
      stepsTheadRow,
      stepsTbody,
      turnTipEl,
      anomalyTipEl,
      hideTurnTip,
      showAnomalyTip,
      hideAnomalyTip,
      syncTableHeaderColumns,
      renderStepTable,
      refreshViewport: refreshStepTableViewport,
    } = stepTableWidget.refs;
    stepsScroll = CustomScrollbar({
      contentEl: stepsTablePane,
      className: 'table-scroll-host',
    });
    patchAttr(stepsScroll.el, 'hidden', initialSubTab !== 'steps');

    let turnsScroll = null;
    const turnsList = createStepTurnRollupList({
      sharedInteractions: stepTableWidget.refs.interactions,
      onSelectAgentScopes: applyAgentScopesSelection,
      onSortChange: (nextKey, nextDir) => {
        sortKey = nextKey || '';
        sortDir = nextDir || '';
        if (latestSlice) renderStepsData(latestSlice);
      },
      onToggleChange: () => {
        turnsScroll?.refresh();
        onLayoutChange?.();
      },
      onVirtualHeightChange: () => {
        turnsScroll?.refresh();
      },
    });
    turnsScroll = CustomScrollbar({
      contentEl: turnsList.el,
      className: 'table-scroll-host',
    });
    patchAttr(turnsScroll.el, 'hidden', initialSubTab !== 'turns');

    const anomalyFilterLabelEl = h('span', { className: 'steps-anomaly-filter-label text-mono' });
    const anomalyFilterClearBtn = h('button', {
      type: 'button',
      className: 'btn-ghost-sm steps-anomaly-filter-clear',
      text: t('steps.anomalyFilterAll'),
      onclick: () => {
        onlyAnomalies = false;
        anomalyKindFilter = '';
        if (stepQuickChip === 'anomaly') stepQuickChip = '';
        if (latestSlice) renderStepsData(latestSlice);
      },
    });
    const anomalyFilterBarEl = h(
      'div',
      { className: 'steps-anomaly-filterbar', hidden: true },
      [anomalyFilterLabelEl, anomalyFilterClearBtn]
    );

    // --- 步骤搜索栏及快捷诊断芯片 ---
    const stepSearchBox = createSearchInput({
      wrapClassName: 'steps-search-wrap',
      iconClassName: 'steps-search-icon',
      inputClassName: 'steps-search-input',
      clearClassName: 'steps-search-clear',
      placeholder: t('steps.searchPlaceholder'),
      ariaLabel: t('steps.searchPlaceholder'),
      clearAriaLabel: t('steps.searchClearAria'),
      closeIconSize: 11,
      onInput: (val) => {
        stepSearchQuery = String(val ?? '');
        if (latestSlice) renderStepsData(latestSlice);
      },
      onClear: () => {
        stepSearchQuery = '';
        if (latestSlice) renderStepsData(latestSlice);
        stepSearchInput.focus?.();
      },
      onKeydown: (e) => {
        if (e?.key === 'Escape') {
          e.stopPropagation?.();
          if (stepSearchQuery) {
            stepSearchQuery = '';
            stepSearchBox.setValue('');
            if (latestSlice) renderStepsData(latestSlice);
          } else {
            stepSearchInput.blur?.();
          }
        }
      },
    });
    const stepSearchWrapEl = stepSearchBox.el;
    const stepSearchInput = stepSearchBox.inputEl;
    const stepSearchClearBtn = stepSearchBox.clearBtnEl;

    const QUICK_CHIP_DEFS = [
      { key: 'anomaly', i18nKey: 'steps.chipAnomaly' },
      { key: 'compaction', i18nKey: 'steps.chipCompaction' },
      { key: 'cache_miss', i18nKey: 'steps.chipCacheAnomaly', tipKey: 'steps.chipCacheAnomalyTip' },
      { key: 'slow_ttft', i18nKey: 'steps.chipSlowTtft', tipKey: 'steps.chipSlowTtftTip' },
    ];
    const stepQuickFilterSwitch = SegmentedControl({
      ariaLabel: t('steps.quickFilterAria'),
      modelValue: '',
      deselectToValue: '',
      options: [],
      onUpdateModelValue: (val) => {
        const nextKey = String(val || '');
        if (nextKey === 'anomaly') {
          onlyAnomalies = true;
          anomalyKindFilter = '';
          stepQuickChip = 'anomaly';
        } else {
          onlyAnomalies = false;
          anomalyKindFilter = '';
          stepQuickChip = nextKey;
        }
        if (latestSlice) renderStepsData(latestSlice);
      },
    });
    const stepQuickChipsEl = stepQuickFilterSwitch.el;
    stepQuickChipsEl.classList?.add('steps-quick-chips');
    patchAttr(stepQuickChipsEl, 'hidden', true);
    const shareRecapModal = ShareRecapModal({
      getHomeContainer: () => rootEl,
    });
    const stepsExportMenu = ActionMenu({
      ariaLabel: t('steps.exportMenuAria'),
      className: 'steps-export-menu',
      items: [
        {
          key: 'share_receipt',
          icon: 'share-card',
          label: t('steps.exportShareReceipt'),
          title: t('steps.exportShareReceiptTip'),
          onSelect: () => {
            const receiptSteps =
              currentTableSteps.length > 0 ? currentTableSteps : currentAllConvSteps;
            if (receiptSteps.length === 0) return;
            const telemetry = telemetryStore.getState().telemetry;
            const activeConv = latestSlice?.activeConversation || {};
            const cid = String(latestSlice?.cascadeId || activeConv.cascadeId || '');
            const convMeta = (telemetry?.conversations || []).find(
              (c) => String(c?.cascadeId || '').toLowerCase() === cid.toLowerCase()
            );
            shareRecapModal.refs.open({
              mode: 'session_receipt',
              accentKey: telemetry?.settings?.themeAccent || 'host',
              input: {
                activeConversation: activeConv,
                steps: receiptSteps,
                cascadeId: cid,
                title: activeConv.title || convMeta?.title || '',
                workspaceName: convMeta?.workspaceName || activeConv.workspaceName || '',
                workspacePath: convMeta?.workspacePath || activeConv.workspacePath || '',
                displaySettings: currentDisplaySettings,
                displayCurrency: telemetry?.settings?.displayCurrency || 'auto',
                fxStatus: telemetry?.fxStatus || null,
              },
            });
          },
        },
        {
          key: 'xlsx',
          icon: 'download',
          label: t('steps.exportXlsx'),
          title: t('steps.exportXlsxTip'),
          onSelect: () => {
            if (currentTableSteps.length === 0) return;
            const bytes = buildStepsXlsx(currentTableSteps, {
              title: latestSlice?.activeConversation?.title || '',
              cascadeId: latestSlice?.cascadeId || latestSlice?.activeConversation?.cascadeId || '',
              displaySettings: currentDisplaySettings,
            });
            const baseName = buildStepsExportBaseName(
              latestSlice?.activeConversation?.title || '',
              latestSlice?.cascadeId || latestSlice?.activeConversation?.cascadeId || ''
            );
            void exportBinaryFileWithFeedback(
              sanitizeExportFilename(baseName, 'xlsx'),
              bytes
            );
          },
        },
        {
          key: 'md',
          icon: 'copy',
          label: t('steps.exportMd'),
          title: t('steps.exportMdTip'),
          onSelect: () => {
            if (currentTableSteps.length === 0) return;
            const md = buildStepsMarkdownReport(currentTableSteps, {
              title: latestSlice?.activeConversation?.title || '',
              cascadeId: latestSlice?.cascadeId || latestSlice?.activeConversation?.cascadeId || '',
              displaySettings: currentDisplaySettings,
            });
            void copyTextWithFeedback(md, t('steps.exportMdDone'));
          },
        },
      ],
    });
    stepsExportMenu.refs.setHidden(true);
    const stepsFilterToolbarEl = h(
      'div',
      { className: 'steps-filter-toolbar', hidden: true },
      [stepSearchWrapEl, stepQuickChipsEl]
    );

    // --- 子视图 2：总汇总分析面板 ---
    const summaryPanel = createStepsSummaryPanel({
      onChange: () => { if (latestSlice) renderStepsData(latestSlice); },
      onFilterSteps: (models, kind) => {
        selectedTableModels = models;
        onlyAnomalies = true;
        anomalyKindFilter = kind;
        uiStore.setState({ stepsSubTab: 'steps' });
      },
      showAnomalyTip, hideAnomalyTip, onLayoutChange,
    });
    const { modelsScroll, modelsAnomalyStripEl, modelsListEl, lineModelSelect, lineMetricSwitch, fitModelSelect, fitMetricSwitch } = summaryPanel.refs;
    patchAttr(modelsScroll.el, 'hidden', initialSubTab !== 'models');

    const headerFiltersEl = h('div', { className: 'steps-header-filters', hidden: true }, [
      inlineScopeSelect.el,
      stepsModelSelect.el,
    ]);
    const headerRightEl = h('div', { className: 'steps-header-right', hidden: true }, [
      headerFiltersEl,
      stepsExportMenu.el,
    ]);
    function syncHeaderRightVisibility() {
      const hasVisibleRightControl =
        !headerFiltersEl.hasAttribute('hidden') || !stepsExportMenu.el.hasAttribute('hidden');
      patchAttr(headerRightEl, 'hidden', !hasVisibleRightControl);
    }

    const panelEl = h(
      'section',
      {
        className: 'panel steps-panel',
      },
      [
        h('div', { className: 'panel-header steps-panel-header' }, [
          h('div', { className: 'steps-header-controls' }, [
            subTabSwitch.el,
            headerRightEl,
          ]),
        ]),
        stepsFilterToolbarEl,
        anomalyFilterBarEl,
        stepsScroll.el,
        turnsScroll.el,
        modelsScroll.el,
        turnTipEl,
        anomalyTipEl,
      ]
    );
    stepTableWidget.refs.setBoundsElGetter(() => panelEl);

    const rootEl = h('div', { className: 'view-pane' }, [panelEl, shareRecapModal.el]);

    let latestSlice = null;
    let isDirty = false;
    function refreshStaticLocaleLabels() {
      summaryPanel.refreshLocale();
      turnsList.refreshLocale();
      patchText(anomalyFilterClearBtn, t('steps.anomalyFilterAll'));
      patchAttr(stepSearchInput, 'placeholder', t('steps.searchPlaceholder'));
      patchAttr(stepSearchInput, 'aria-label', t('steps.searchPlaceholder'));
      patchAttr(stepSearchClearBtn, 'aria-label', t('steps.searchClearAria'));
      stepsExportMenu.refs.setAriaLabel(t('steps.exportMenuAria'));
      stepsExportMenu.refs.updateItemLabels({
        share_receipt: { label: t('steps.exportShareReceipt'), title: t('steps.exportShareReceiptTip') },
        xlsx: { label: t('steps.exportXlsx'), title: t('steps.exportXlsxTip') },
        md: { label: t('steps.exportMd'), title: t('steps.exportMdTip') },
      });
      shareRecapModal.refs.refreshLocale();
      const colKeys = normalizeClientStepColumns(latestSlice?.stepTableColumns);
      syncTableHeaderColumns(colKeys);
      if (!latestSlice) {
        subTabSwitch.setProps({
          ariaLabel: t('steps.title'),
          modelValue: normalizeStepsSubTab(uiStore.getState().stepsSubTab),
          options: [
            { value: 'turns', label: t('steps.tabTurns') },
            { value: 'steps', label: t('steps.tabSteps', { count: 0 }) },
            { value: 'models', label: t('steps.tabModels') },
          ],
        });
      }
    }

    function renderStepsData(slice, { allowNewRowFade = false, skipChartMorph = false } = {}) {
      if (!slice) return;
      const uiSt = uiStore.getState();
      const locale = getEffectiveLocale();

      const currentCid = String(slice.cascadeId || slice.activeConversation?.cascadeId || '');
      if (summaryPanel.syncConversation(currentCid)) {
        selectedAgentScopes = [uiSt.selectedAgentScope || 'all'];
        lastSyncedUiScope = uiSt.selectedAgentScope || 'all';
        selectedTableModels = ['__all__'];
        onlyAnomalies = false;
        anomalyKindFilter = '';
        stepSearchQuery = '';
        stepSearchInput.value = '';
        patchAttr(stepSearchClearBtn, 'hidden', true);
        stepQuickChip = '';
        sortKey = '';
        sortDir = '';
        turnsList.resetExpanded();
      }

      const baseScope = resolveScopedConversation(
        { activeConversation: slice.activeConversation },
        'all',
        uiSt.ctxInspectorAgentId,
        true
      );
      const { hasSubagents, agents, subagents, mainAgent, aggregated } = baseScope;

      let effectiveScopes = ['main'];
      let isMergedMultiAgents = false;
      let steps = [];
      let models = [];
      let activeModelSource = baseScope.scopedConv;
      let scopeCacheMissSummary = activeModelSource?.cacheMissSummary ?? null;

      patchAttr(inlineScopeSelect.el, 'hidden', !hasSubagents);
      if (hasSubagents) {
        const validAgentIds = ['main', ...subagents.map((s) => s.agentId)];
        const validSet = new Set(validAgentIds);
        if (selectedAgentScopes.length === 0 || selectedAgentScopes.includes('all')) {
          effectiveScopes = ['all'];
        } else {
          const filtered = selectedAgentScopes.filter((id) => validSet.has(id));
          effectiveScopes =
            filtered.length === 0 || filtered.length >= validAgentIds.length
              ? ['all']
              : filtered;
        }
        selectedAgentScopes = effectiveScopes;

        const scopeOpts = [
          {
            value: 'all',
            label: t('steps.allAgents'),
            meta: t('header.convMetaSteps', { count: aggregated?.stepCount ?? 0 }),
          },
          {
            value: 'main',
            label: t('fmt.mainAgent'),
            meta: t('header.convMetaSteps', { count: mainAgent?.stepCount ?? 0 }),
          },
          ...subagents.map((s) => ({
            value: s.agentId,
            label: formatAgentLabel(s),
            meta: t('header.convMetaSteps', { count: s.stepCount || 0 }),
          })),
        ];
        inlineScopeSelect.setProps({
          modelValue: effectiveScopes,
          options: scopeOpts,
          placeholder: t('steps.allAgents'),
          multiUnit: t('steps.unitAgent'),
        });

        if (effectiveScopes[0] === 'all') {
          steps = aggregated?.recentSteps || [];
          models = aggregated?.modelBreakdown || [];
          isMergedMultiAgents = true;
          activeModelSource = aggregated;
          scopeCacheMissSummary = aggregated?.cacheMissSummary ?? null;
        } else if (effectiveScopes.length === 1) {
          const targetId = effectiveScopes[0];
          const unit =
            targetId === 'main'
              ? mainAgent
              : agents.find((a) => a.agentId === targetId) || mainAgent;
          steps = unit?.recentSteps || [];
          models = unit?.modelBreakdown || [];
          isMergedMultiAgents = false;
          activeModelSource = unit;
          scopeCacheMissSummary = unit?.cacheMissSummary ?? null;
        } else {
          const scopeSet = new Set(effectiveScopes);
          const selectedUnits = agents.filter((a) =>
            scopeSet.has(a.isMain ? 'main' : a.agentId)
          );
          const merged = mergeSelectedAgentUnits(selectedUnits);
          steps = merged.steps;
          models = merged.models;
          isMergedMultiAgents = true;
          activeModelSource =
            selectedUnits.find((a) => a.isRunning) || selectedUnits[0] || aggregated;
          scopeCacheMissSummary = merged.cacheMissSummary;
        }
      } else {
        inlineScopeSelect.close();
        steps = slice.recentSteps || [];
        models = slice.sessionModelBreakdown || [];
        scopeCacheMissSummary = slice.activeConversation?.cacheMissSummary ?? null;
      }

      const displaySettings = {
        modelDisplayMode: normalizeModelDisplayMode(
          slice.modelDisplayMode,
          slice.showUpstreamModel
        ),
        showUpstreamModel: Boolean(slice.showUpstreamModel),
        modelHideVendorPrefix: normalizeModelHideVendorPrefix(
          slice.modelHideVendorPrefix,
          slice.modelDisplayMode
        ),
        modelPlaceholderCodeMode: normalizeModelPlaceholderCodeMode(slice.modelPlaceholderCodeMode),
        modelHideEffortSuffix: normalizeModelHideEffortSuffix(slice.modelHideEffortSuffix),
        metricStageRules: slice.metricStageRules,
        stepColumnConfigs: slice.stepColumnConfigs,
      };

      const showAgentPrefix = isMergedMultiAgents;
      const activeSubTab = normalizeStepsSubTab(uiSt.stepsSubTab);
      const showModels = activeSubTab === 'models';
      const isTurnsMode = activeSubTab === 'turns';
      const isStepsMode = activeSubTab === 'steps';
      patchAttr(stepsScroll.el, 'hidden', !isStepsMode);
      patchAttr(turnsScroll.el, 'hidden', !isTurnsMode);
      patchAttr(modelsScroll.el, 'hidden', !showModels);

      const availableModelKeys = new Set();
      const modelColorByGroup = new Map();
      const perModelOptions = [];
      let breakdownCalls = 0;
      for (const m of models) {
        if (!m || typeof m !== 'object') continue;
        breakdownCalls += Math.max(0, Number(m.calls || 0));
        const gk = getStepModelGroupKey(m);
        if (availableModelKeys.has(gk)) continue;
        availableModelKeys.add(gk);
        modelColorByGroup.set(
          gk,
          MODEL_COLOR_VARS[(availableModelKeys.size - 1) % MODEL_COLOR_VARS.length]
        );
        const disp = resolveModelDisplayInfo(m, displaySettings, {
          preferLabelInShort: false,
          fallback: gk,
        });
        perModelOptions.push({
          value: gk,
          label: disp.baseText || disp.text || gk,
          meta: t('header.convMetaSteps', { count: Number(m.calls || 0) }),
        });
      }

      const needStepModelFallback =
        steps.length > 0 && (models.length === 0 || breakdownCalls < steps.length);
      if (needStepModelFallback) {
        const stepModelOptionMap = new Map();
        for (const st of steps) {
          const gk = getStepModelGroupKey(st);
          if (!stepModelOptionMap.has(gk)) {
            const disp = resolveModelDisplayInfo(st, displaySettings, { fallback: gk });
            stepModelOptionMap.set(gk, {
              label: disp.baseText || disp.text || gk,
              calls: 0,
            });
          }
          stepModelOptionMap.get(gk).calls += 1;
        }
        for (const [gk, info] of stepModelOptionMap.entries()) {
          if (!availableModelKeys.has(gk)) {
            availableModelKeys.add(gk);
            modelColorByGroup.set(
              gk,
              MODEL_COLOR_VARS[(availableModelKeys.size - 1) % MODEL_COLOR_VARS.length]
            );
            perModelOptions.push({
              value: gk,
              label: info.label,
              meta: t('header.convMetaSteps', { count: info.calls }),
            });
          }
        }
      }

      const hasMultipleModels = availableModelKeys.size > 1;
      const modelSelectOptions = [
        {
          value: '__all__',
          label: t('steps.allModels'),
          meta: t('header.convMetaSteps', { count: steps.length }),
        },
        ...perModelOptions,
      ];

      // 1. “按步查看”动态列头同步与表格行级增量对账
      selectedTableModels = normalizeMultiModelSelection(
        selectedTableModels,
        availableModelKeys
      );
      const showStepsModelFilter = !showModels && hasMultipleModels;
      patchAttr(stepsModelSelect.el, 'hidden', !showStepsModelFilter);
      patchAttr(headerFiltersEl, 'hidden', !hasSubagents && !showStepsModelFilter);
      if (hasMultipleModels) {
        stepsModelSelect.setProps({
          modelValue: selectedTableModels,
          options: modelSelectOptions,
          placeholder: t('steps.allModels'),
          multiUnit: t('steps.unitModel'),
        });
        if (!showStepsModelFilter) stepsModelSelect.close();
      } else {
        stepsModelSelect.close();
      }

      const tableModelFilterSet = selectedTableModels.includes('__all__')
        ? null
        : new Set(selectedTableModels);
      const modelFilteredSteps = tableModelFilterSet
        ? steps.filter((st) => tableModelFilterSet.has(getStepModelGroupKey(st)))
        : steps;

      const filterToolbarEnabled = slice.showStepFilterToolbar === true;
      if (!filterToolbarEnabled) {
        if (stepSearchQuery) {
          stepSearchQuery = '';
          stepSearchInput.value = '';
          patchAttr(stepSearchClearBtn, 'hidden', true);
        }
        if (stepQuickChip && stepQuickChip !== 'anomaly') {
          stepQuickChip = '';
        }
      }
      const effectiveQuickChip = onlyAnomalies
        ? anomalyKindFilter === 'cache_miss'
          ? 'cache_miss'
          : 'anomaly'
        : filterToolbarEnabled
          ? stepQuickChip
          : '';
      const showFilterToolbar = filterToolbarEnabled && !showModels && steps.length > 0;
      patchAttr(stepsFilterToolbarEl, 'hidden', !showFilterToolbar);
      stepsExportMenu.refs.setHidden(showModels || steps.length === 0);
      syncHeaderRightVisibility();
      if (showFilterToolbar) {
        const chipCounts = computeStepQuickChipCounts(modelFilteredSteps, displaySettings);
        const activeFilterOpts = [];
        for (const def of QUICK_CHIP_DEFS) {
          const cnt = chipCounts[def.key] || 0;
          const isActive = effectiveQuickChip === def.key;
          if (cnt > 0 || isActive) {
            activeFilterOpts.push({
              value: def.key,
              label: t(def.i18nKey, { count: cnt }),
              ...(def.tipKey ? { title: t(def.tipKey) } : {}),
            });
          }
        }
        const hasFilters = activeFilterOpts.length > 0;
        patchAttr(stepQuickChipsEl, 'hidden', !hasFilters);
        if (hasFilters) {
          stepQuickFilterSwitch.setProps({
            ariaLabel: t('steps.quickFilterAria'),
            modelValue: effectiveQuickChip,
            options: [{ value: '', label: t('steps.chipAll') }, ...activeFilterOpts],
          });
        }
      }

      const normTokenFmt = normalizeClientStepTokenComboFormat(slice.stepTokenComboFormat);
      const sortSig = `${sortKey}:${sortDir}:${normTokenFmt}:${buildModelDisplaySettingsSig(displaySettings)}`;
      const useRootTurn = Boolean(hasSubagents && isMergedMultiAgents);
      const activeQuery = filterToolbarEnabled ? stepSearchQuery : '';
      const activeAnomalyKind = onlyAnomalies ? anomalyKindFilter : '';
      let tableSteps = [];
      let turnGroups = null;

      if (showModels) {
        tableSteps =
          activeQuery || effectiveQuickChip || activeAnomalyKind
            ? filterStepsBySearchAndChip(modelFilteredSteps, {
                query: activeQuery,
                quickChip: effectiveQuickChip,
                anomalyKindFilter: activeAnomalyKind,
                displaySettings,
              })
            : modelFilteredSteps;
      } else if (isTurnsMode) {
        const turnReverseOrder = !((sortKey === 'step' || sortKey === 'time') && sortDir === 'asc');
        const turnsSig = `${sortSig}|${locale}|${activeQuery}|${effectiveQuickChip}|${activeAnomalyKind}|${useRootTurn ? 1 : 0}|${turnReverseOrder ? 1 : 0}`;
        const sameTurnsInput =
          cachedTurnsOut &&
          cachedTurnsSig === turnsSig &&
          cachedTurnsSrcSteps &&
          (cachedTurnsSrcSteps === modelFilteredSteps ||
            (cachedTurnsSrcSteps.length === modelFilteredSteps.length &&
              modelFilteredSteps.every((step, i) => step === cachedTurnsSrcSteps[i])));
        if (sameTurnsInput) {
          turnGroups = cachedTurnsOut.turns;
          tableSteps = cachedTurnsOut.matchedSteps;
        } else {
          const grouped = filterAndGroupStepsByTurn(modelFilteredSteps, {
            query: activeQuery,
            quickChip: effectiveQuickChip,
            anomalyKindFilter: activeAnomalyKind,
            displaySettings,
            reverseOrder: turnReverseOrder,
            useRootTurn,
          });
          turnGroups =
            sortKey && sortDir
              ? sortTurnGroups(grouped.turns, sortKey, sortDir, {
                  sortChildSteps: (childSteps) =>
                    sortStepsByColumn(childSteps, sortKey, sortDir, {
                      stepTokenComboFormat: normTokenFmt,
                      displaySettings,
                    }),
                })
              : grouped.turns;
          tableSteps = grouped.matchedSteps;
          cachedTurnsSrcSteps = modelFilteredSteps;
          cachedTurnsSig = turnsSig;
          cachedTurnsOut = { turns: turnGroups, matchedSteps: tableSteps };
        }
        cachedSortSrc = null;
        cachedSortSig = '';
        cachedSortedOut = [];
      } else {
        const filteredTableSteps = filterStepsBySearchAndChip(modelFilteredSteps, {
          query: activeQuery,
          quickChip: effectiveQuickChip,
          anomalyKindFilter: activeAnomalyKind,
          displaySettings,
        });
        tableSteps = filteredTableSteps;
        if (sortKey && sortDir) {
          if (cachedSortSrc === filteredTableSteps && cachedSortSig === sortSig) {
            tableSteps = cachedSortedOut;
          } else {
            tableSteps = sortStepsByColumn(filteredTableSteps, sortKey, sortDir, {
              stepTokenComboFormat: normTokenFmt,
              displaySettings,
            });
            cachedSortSrc = filteredTableSteps;
            cachedSortSig = sortSig;
            cachedSortedOut = tableSteps;
          }
        } else {
          cachedSortSrc = null;
          cachedSortSig = '';
          cachedSortedOut = [];
        }
      }

      const isToolbarCoveredAnomalyFilter =
        showFilterToolbar && (!anomalyKindFilter || anomalyKindFilter === 'cache_miss');
      const showAnomalyFilterBar = !showModels && onlyAnomalies && !isToolbarCoveredAnomalyFilter;
      patchAttr(anomalyFilterBarEl, 'hidden', !showAnomalyFilterBar);
      if (showAnomalyFilterBar) {
        const baseLabel = t('steps.anomalyFilterLabel', { count: tableSteps.length });
        const kindSuffix = anomalyKindFilter
          ? ` · ${formatAnomalyKindLabel(anomalyKindFilter)}`
          : '';
        patchText(anomalyFilterLabelEl, `${baseLabel}${kindSuffix}`);
      }

      const stepsTabLabel =
        tableSteps.length !== steps.length
          ? t('steps.tabStepsFiltered', {
              filtered: tableSteps.length,
              total: steps.length,
            })
          : t('steps.tabSteps', { count: steps.length });

      subTabSwitch.setProps({
        ariaLabel: t('steps.title'),
        modelValue: activeSubTab,
        options: [
          { value: 'turns', label: t('steps.tabTurns') },
          { value: 'steps', label: stepsTabLabel },
          { value: 'models', label: t('steps.tabModels') },
        ],
      });

      const allConversationSteps = hasSubagents
        ? aggregated?.recentSteps || []
        : slice.recentSteps || [];
      currentTableSteps = tableSteps;
      currentAllConvSteps = allConversationSteps;
      currentDisplaySettings = displaySettings;
      const currencyOpts = {
        displayCurrency: slice.displayCurrency,
        locale,
        fxStatus: slice.fxStatus,
      };
      const shouldAnimateNewRows = Boolean(allowNewRowFade && !showModels);
      if (!showModels) {
        const colKeys = normalizeClientStepColumns(slice.stepTableColumns);
        const commonTableOpts = {
          effectiveScopes,
          hasSubagents,
          isMergedMultiAgents,
          showStepTurnRail: slice.showStepTurnRail === true,
          showStepAgentBadge: slice.showStepAgentBadge !== false,
          showStepSpeedColor: slice.showStepSpeedColor === true,
          showStepSafetyReview: slice.showStepSafetyReview === true,
          stepTokenComboFormat: slice.stepTokenComboFormat,
          displaySettings,
          allConversationSteps,
          allowNewRowFade: shouldAnimateNewRows,
          fontScale: slice.fontScale,
          sortKey,
          sortDir,
          currencyOpts,
        };
        if (isTurnsMode) {
          const fxStatus = slice.fxStatus || null;
          const fxStatusSig = fxStatus
            ? `${fxStatus.source || 'builtin'}|${fxStatus.date || ''}|${Number(fxStatus.fetchedAtMs || 0)}`
            : '';
          const tableOptsSig = `${colKeys.join(',')}|${effectiveScopes.join(',')}|${hasSubagents ? 1 : 0}|${isMergedMultiAgents ? 1 : 0}|${slice.showStepAgentBadge !== false ? 1 : 0}|${slice.showStepSpeedColor === true ? 1 : 0}|${slice.showStepSafetyReview === true ? 1 : 0}|${normTokenFmt}|${buildModelDisplaySettingsSig(displaySettings)}|${slice.fontScale || ''}|${sortKey}|${sortDir}|${currencyOpts?.currency || ''}|${fxStatusSig}`;
          const didUpdateTurns = turnsList.render(turnGroups || [], {
            cascadeId: slice.cascadeId,
            colKeys,
            locale,
            displayCurrency: normalizeDisplayCurrency(slice.displayCurrency),
            fxStatus,
            fxStatusSig,
            displaySettings,
            tableOpts: commonTableOpts,
            tableOptsSig,
          });
          if (didUpdateTurns) {
            turnsScroll.refresh();
          }
        } else {
          renderStepTable(tableSteps, slice.cascadeId, colKeys, locale, commonTableOpts);
          stepsScroll.refresh();
        }
        summaryPanel.releasePin();
        onLayoutChange?.();
        return;
      }

      summaryPanel.render({ steps, isMergedMultiAgents, models, activeModelSource, availableModelKeys, hasMultipleModels, modelSelectOptions, modelColorByGroup, showAgentPrefix, displaySettings, locale, cacheMissSummary: scopeCacheMissSummary, currencyOpts, skipChartMorph });
    }

    const unsubUi = uiStore.subscribe(
      (st) => normalizeStepsSubTab(st.stepsSubTab),
      (tab) => {
        const isModelsTab = tab === 'models';
        hideTurnTip();
        hideAnomalyTip();
        subTabSwitch.setValue(tab);
        patchAttr(anomalyFilterBarEl, 'hidden', isModelsTab || !onlyAnomalies);
        const toolbarAllowed = latestSlice?.showStepFilterToolbar === true;
        patchAttr(
          stepsFilterToolbarEl,
          'hidden',
          isModelsTab ||
            !toolbarAllowed ||
            (currentAllConvSteps.length === 0 &&
              currentTableSteps.length === 0 &&
              !stepSearchQuery &&
              !stepQuickChip)
        );
        if (isModelsTab) {
          patchAttr(stepsModelSelect.el, 'hidden', true);
          patchAttr(headerFiltersEl, 'hidden', inlineScopeSelect.el.hasAttribute('hidden'));
        }
        stepsExportMenu.refs.setHidden(isModelsTab || currentAllConvSteps.length === 0);
        syncHeaderRightVisibility();
        patchAttr(stepsScroll.el, 'hidden', tab !== 'steps');
        patchAttr(turnsScroll.el, 'hidden', tab !== 'turns');
        patchAttr(modelsScroll.el, 'hidden', !isModelsTab);
        turnsList.setActive(tab === 'turns');
        if (getVisibleMonitorView() === 'steps' && latestSlice) {
          if (isModelsTab) {
            onLayoutChange?.({ sync: true });
          }
          renderStepsData(latestSlice, {
            skipChartMorph: Boolean(isModelsTab && findWidthMorphingPopover(modelsScroll.el)),
          });
        } else if (tab === 'turns') {
          turnsList.refreshViewport();
          turnsScroll.refresh();
        } else if (tab === 'steps') {
          refreshStepTableViewport();
          stepsScroll.refresh();
        } else {
          modelsScroll.refresh();
        }
      }
    );

    const unsubTelemetry = telemetryStore.subscribe(
      (st) => ({
        activeConversation: st.telemetry?.activeConversation,
        cascadeId: st.telemetry?.activeConversation?.cascadeId,
        recentSteps: st.telemetry?.activeConversation?.recentSteps,
        sessionModelBreakdown: st.telemetry?.activeConversation?.modelBreakdown,
        modelDisplayMode: normalizeModelDisplayMode(
          st.telemetry?.settings?.modelDisplayMode,
          st.telemetry?.settings?.showUpstreamModel
        ),
        showUpstreamModel: Boolean(st.telemetry?.settings?.showUpstreamModel),
        modelHideVendorPrefix: normalizeModelHideVendorPrefix(
          st.telemetry?.settings?.modelHideVendorPrefix,
          st.telemetry?.settings?.modelDisplayMode
        ),
        modelPlaceholderCodeMode: normalizeModelPlaceholderCodeMode(
          st.telemetry?.settings?.modelPlaceholderCodeMode
        ),
        modelHideEffortSuffix: normalizeModelHideEffortSuffix(
          st.telemetry?.settings?.modelHideEffortSuffix
        ),
        showStepTurnRail: st.telemetry?.settings?.showStepTurnRail === true,
        showStepAgentBadge: st.telemetry?.settings?.showStepAgentBadge !== false,
        showStepSpeedColor: st.telemetry?.settings?.showStepSpeedColor === true,
        showStepFilterToolbar: st.telemetry?.settings?.showStepFilterToolbar === true,
        showStepSafetyReview: st.telemetry?.settings?.showStepSafetyReview === true,
        stepTokenComboFormat: normalizeClientStepTokenComboFormat(
          st.telemetry?.settings?.stepTokenComboFormat
        ),
        stepTableColumns: st.telemetry?.settings?.stepTableColumns,
        stepColumnConfigs: st.telemetry?.settings?.stepColumnConfigs,
        metricStageRules: st.telemetry?.settings?.metricStageRules,
        fontScale: normalizeClientFontScale(st.telemetry?.settings?.fontScale),
        displayCurrency: normalizeDisplayCurrency(st.telemetry?.settings?.displayCurrency),
        tokenUnitMode: normalizeTokenUnitMode(st.telemetry?.settings?.tokenUnitMode),
        fxStatus: st.telemetry?.fxStatus || null,
      }),
      (slice) => {
        latestSlice = slice;
        if (getVisibleMonitorView() !== 'steps') {
          summaryPanel.suspendAutomaticPin();
          isDirty = true;
          return;
        }
        isDirty = false;
        renderStepsData(slice, {
          allowNewRowFade: normalizeStepsSubTab(uiStore.getState().stepsSubTab) === 'steps',
        });
      }
    );

    let prevScope = uiStore.getState().selectedAgentScope;
    let prevActiveView = getVisibleMonitorView();

    const unsubView = uiStore.subscribe(
      (st) => ({
        activeView: getVisibleMonitorView(st),
        selectedAgentScope: st.selectedAgentScope,
      }),
      (uiSlice) => {
        const scopeChanged = uiSlice.selectedAgentScope !== prevScope;
        if (uiSlice.selectedAgentScope !== lastSyncedUiScope) {
          lastSyncedUiScope = uiSlice.selectedAgentScope;
          selectedAgentScopes = [uiSlice.selectedAgentScope || 'all'];
        }
        const viewEntered = uiSlice.activeView === 'steps' && prevActiveView !== 'steps';
        prevScope = uiSlice.selectedAgentScope;
        prevActiveView = uiSlice.activeView;
        if (uiSlice.activeView !== 'steps') {
          hideTurnTip();
          hideAnomalyTip();
          shareRecapModal.refs.close();
          summaryPanel.releasePin();
          if (scopeChanged) isDirty = true;
          return;
        }
        if ((isDirty || scopeChanged || viewEntered) && latestSlice) {
          isDirty = false;
          renderStepsData(latestSlice);
        }
      }
    );

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        refreshStaticLocaleLabels();
        if (getVisibleMonitorView() === 'steps' && latestSlice) {
          renderStepsData(latestSlice);
        } else {
          isDirty = true;
        }
      }
    );

    onCleanup(() => {
      shareRecapModal.destroy();
      stepsExportMenu.destroy();
      summaryPanel.destroy();
      unsubUi();
      unsubTelemetry();
      unsubView();
      unsubI18n();
      stepTableWidget.destroy();
      turnsList.destroy();
      inlineScopeSelect.destroy();
      stepsModelSelect.destroy();
      stepQuickFilterSwitch.destroy();
      subTabSwitch.destroy();
      stepsScroll.destroy();
      turnsScroll.destroy();
    });

    return {
      el: rootEl,
      refs: {
        stepsTableEl,
        stepsTheadRow,
        stepsTbody,
        turnTipEl,
        anomalyTipEl,
        anomalyFilterBarEl,
        stepsFilterToolbarEl,
        stepSearchInput,
        stepQuickChipsEl,
        stepsExportMenu,
        shareRecapModal,
        modelsAnomalyStripEl,
        modelsListEl,
        inlineScopeSelect,
        stepsModelSelect,
        subTabSwitch,
        turnsList,
        turnsScroll,
        lineModelSelect,
        lineMetricSwitch,
        fitModelSelect,
        fitMetricSwitch,
        stepsScroll,
        modelsScroll,
        refreshStepTableViewport,
      },
    };
  },
});
