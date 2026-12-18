/**
 * @fileoverview Consumption view 1:1 live-canvas structure editor (`ConsumptionSettingsSection.js`).
 * Mirrors `OverviewSettingsSection.js`: vertical card drag-reorder, `⋮` module menus,
 * direct click editing of toolbar time presets / overview matrix cells / per-card sub-elements,
 * global `metricStageRules` integration for cache/speed/TTFT cells, and quick preference rows.
 */

import {
  CONSUMPTION_MODULE_KEYS,
  CONSUMPTION_TIME_RANGE_KEYS,
  DEFAULT_CONSUMPTION_DEFAULT_RANGE,
  DEFAULT_CONSUMPTION_MODULES,
  DEFAULT_CONSUMPTION_OVERVIEW_METRICS,
  DEFAULT_CONSUMPTION_TIME_RANGES,
  MAX_CONSUMPTION_OVERVIEW_METRICS,
  normalizeConsumptionDefaultRange,
  normalizeConsumptionModuleConfigs,
  normalizeConsumptionModules,
  normalizeConsumptionOverviewMetrics,
  normalizeConsumptionTimeRanges,
  resolveEffectiveConsumptionModuleConfigs,
  resolveMetricStageFamilyForKey,
} from '../../../shared/settings-normalization.mjs';
import { h, patchAttr, patchText } from '../../core/domPatch.js';
import { formatDateSpanBadge } from '../../core/formatters.js';
import { t } from '../../i18n/index.js';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import {
  getConsumptionDefaultRangeOptions,
  getConsumptionListLimitOptions,
  getConsumptionModuleOptions,
  getConsumptionOverviewMetricOptions,
  getConsumptionTimeRangeOptions,
} from '../../registries/consumptionRegistry.js';
import { createConsumptionCanvasHost } from '../consumption/ConsumptionCanvasHost.js';
import { createConsumptionSubEditor } from './consumptionSubEditor.js';
import {
  createCanvasAddSlot,
  hasUnusedOption,
  isSameList,
} from './structurePreviewControls.js';

export function ConsumptionSettingsSection({
  canvasMenu,
  closeCanvasMenu,
  buildDraftTelemetry,
  isStructureVisible,
  persistStructurePatch,
  onLayoutChange,
  sharedStyleBus = null,
}) {
  let visible = false;
  let draftModules = [...DEFAULT_CONSUMPTION_MODULES];
  let draftOverviewMetrics = [...DEFAULT_CONSUMPTION_OVERVIEW_METRICS];
  let draftTimeRanges = [...DEFAULT_CONSUMPTION_TIME_RANGES];
  let draftDefaultRange = DEFAULT_CONSUMPTION_DEFAULT_RANGE;
  let draftModuleConfigs = {};
  let previewRange = null;
  let previewCyclePool = 'all';
  let previewCustomStartMs = Date.now() - 6 * 24 * 3600 * 1000;
  let previewCustomEndMs = Date.now();

  function getDraftSettings() {
    return {
      consumptionModules: draftModules,
      consumptionOverviewMetrics: draftOverviewMetrics,
      consumptionTimeRanges: draftTimeRanges,
      consumptionDefaultRange: draftDefaultRange,
      consumptionModuleConfigs: draftModuleConfigs,
    };
  }

  function commitModules(nextModules) {
    draftModules = normalizeConsumptionModules(nextModules);
    sharedStyleBus?.markCustomMutated?.();
    syncSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(consumptionSection, {
      consumptionModules: draftModules,
    });
  }

  function commitOverviewMetrics(nextMetrics) {
    draftOverviewMetrics = normalizeConsumptionOverviewMetrics(nextMetrics);
    sharedStyleBus?.markCustomMutated?.();
    syncSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(consumptionSection, {
      consumptionOverviewMetrics: draftOverviewMetrics,
    });
  }

  function commitTimeRanges(nextRanges) {
    draftTimeRanges = normalizeConsumptionTimeRanges(nextRanges);
    if (previewRange && !draftTimeRanges.includes(previewRange)) {
      previewRange = null;
    }
    sharedStyleBus?.markCustomMutated?.();
    syncSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(consumptionSection, {
      consumptionTimeRanges: draftTimeRanges,
    });
  }

  function commitDefaultRange(nextDefault) {
    draftDefaultRange = normalizeConsumptionDefaultRange(nextDefault);
    previewRange = null;
    sharedStyleBus?.markCustomMutated?.();
    syncSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(consumptionSection, {
      consumptionDefaultRange: draftDefaultRange,
    });
  }

  function commitModuleConfigs(nextConfigs) {
    draftModuleConfigs = normalizeConsumptionModuleConfigs(nextConfigs);
    sharedStyleBus?.markCustomMutated?.();
    syncSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(consumptionSection, {
      consumptionModuleConfigs: draftModuleConfigs,
    });
  }

  function patchSingleModuleConfig(modKey, partial) {
    const eff = resolveEffectiveConsumptionModuleConfigs({
      consumptionModuleConfigs: draftModuleConfigs,
    });
    commitModuleConfigs({
      ...eff,
      [modKey]: { ...(eff[modKey] || {}), ...partial },
    });
  }

  const subEditor = createConsumptionSubEditor({
    getDraft: getDraftSettings,
    commitModuleConfigs,
    commitTimeRanges,
    commitDefaultRange,
    slotMenu: canvasMenu,
  });

  function openOverviewMetricMenu(idx, metricKey, anchorEl) {
    const disposers = [];
    const afterContent = [];
    const stageFamily = resolveMetricStageFamilyForKey(metricKey);
    if (stageFamily && sharedStyleBus) {
      const stageEd = StageRuleEditor({
        family: stageFamily,
        metricStageRules: sharedStyleBus.getMetricStageRules(),
        onPreview: (nextRule) => {
          const nextMap = { ...(sharedStyleBus.getMetricStageRules() || {}) };
          if (!nextRule) delete nextMap[stageFamily];
          else nextMap[stageFamily] = nextRule;
          sharedStyleBus.previewMetricStageRules?.(nextMap);
        },
        onChange: (nextRule) => {
          const nextMap = { ...(sharedStyleBus.getMetricStageRules() || {}) };
          if (!nextRule) delete nextMap[stageFamily];
          else nextMap[stageFamily] = nextRule;
          sharedStyleBus.commitMetricStageRules(consumptionSection, nextMap);
        },
        onResize: () => canvasMenu.refreshLayout?.(),
      });
      disposers.push(() => stageEd.destroy());
      afterContent.push(stageEd.el);
    }

    canvasMenu.open({
      anchorEl,
      mode: 'replace',
      wide: afterContent.length > 0,
      title: t('settings.str.canvasSwitchMetricTitle'),
      currentValue: metricKey,
      items: draftOverviewMetrics,
      options: getConsumptionOverviewMetricOptions(),
      afterContent: afterContent.length > 0 ? afterContent : null,
      canRemove: draftOverviewMetrics.length > 1,
      minRemoveHint: t('settings.slot.minReached', { min: 1 }),
      onSelect: (nextVal) => {
        const next = applyCanvasSlotSelection(draftOverviewMetrics, idx, nextVal);
        if (next) commitOverviewMetrics(next);
      },
      onRemove: () => {
        if (draftOverviewMetrics.length <= 1) return;
        commitOverviewMetrics(draftOverviewMetrics.filter((_, i) => i !== idx));
      },
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  function openAddOverviewMetricMenu(anchorEl) {
    if (draftOverviewMetrics.length >= MAX_CONSUMPTION_OVERVIEW_METRICS) return;
    canvasMenu.open({
      anchorEl,
      mode: 'add',
      align: 'center',
      title: t('settings.str.canvasAddMetricTitle'),
      items: draftOverviewMetrics,
      options: getConsumptionOverviewMetricOptions(),
      onSelect: (nextVal) => {
        if (
          draftOverviewMetrics.length >= MAX_CONSUMPTION_OVERVIEW_METRICS ||
          draftOverviewMetrics.includes(nextVal)
        ) {
          return;
        }
        commitOverviewMetrics([...draftOverviewMetrics, nextVal]);
      },
    });
  }

  function openAddTimeRangeMenu(anchorEl) {
    if (draftTimeRanges.length >= CONSUMPTION_TIME_RANGE_KEYS.length) return;
    canvasMenu.open({
      anchorEl,
      mode: 'add',
      align: 'right',
      title: t('settings.str.consAddTimeRangeTitle'),
      items: draftTimeRanges,
      options: getConsumptionTimeRangeOptions(),
      onSelect: (nextVal) => {
        if (draftTimeRanges.includes(nextVal)) return;
        commitTimeRanges([...draftTimeRanges, nextVal]);
      },
    });
  }

  function openModuleMenu(idx, moduleKey, anchorEl) {
    subEditor.openModuleMenu({
      moduleKey,
      anchorEl,
      modules: draftModules,
      minModules: 0,
      allModuleOptions: getConsumptionModuleOptions(),
      onSelectModule: (nextVal) => {
        const next = applyCanvasSlotSelection(draftModules, idx, nextVal);
        if (next) commitModules(next);
      },
      onRemoveModule: () => {
        if (draftModules.length <= 0) return;
        commitModules(draftModules.filter((_, i) => i !== idx));
      },
    });
  }

  const previewHost = createConsumptionCanvasHost({
    preview: true,
    previewEditable: true,
    getRootEl: () => consumptionSection.el,
    initialRange: '14d',
    onDragStart: closeCanvasMenu,
    onPreviewModules: (previewMods) => {
      draftModules = normalizeConsumptionModules(previewMods);
    },
    onReorderModules: commitModules,
    onClickModule: openModuleMenu,
    onClickSubElement: (modKey, partKey, el, extra) =>
      subEditor.openSubElementMenu(modKey, partKey, el, extra),
    onRestoreSubElement: (modKey, restoreKey, extra) =>
      subEditor.restoreSubElement(modKey, restoreKey, extra),
    onPreviewOverviewMetrics: (previewMetrics) => {
      draftOverviewMetrics = normalizeConsumptionOverviewMetrics(previewMetrics);
    },
    onReorderOverviewMetrics: commitOverviewMetrics,
    onClickOverviewMetric: openOverviewMetricMenu,
    onClickAddOverviewMetric: openAddOverviewMetricMenu,
    onPreviewTimeRanges: (previewRanges) => {
      draftTimeRanges = normalizeConsumptionTimeRanges(previewRanges);
    },
    onReorderTimeRanges: commitTimeRanges,
    onSelectTimeRange: (nextRange, opts = null) => {
      closeCanvasMenu();
      if (!nextRange || !draftTimeRanges.includes(nextRange)) return;
      previewRange = nextRange;
      if (nextRange === 'custom' && opts) {
        if (Number(opts.customStartMs) > 0) previewCustomStartMs = Number(opts.customStartMs);
        if (Number(opts.customEndMs) > 0) previewCustomEndMs = Number(opts.customEndMs);
      }
      refreshPreview();
      onLayoutChange?.();
    },
    onSelectCyclePool: (nextPool) => {
      closeCanvasMenu();
      previewCyclePool = nextPool || 'all';
      refreshPreview();
      onLayoutChange?.();
    },
    onClickTimeRange: (idx, rangeKey, anchorEl) =>
      subEditor.openTimeRangeMenu(idx, rangeKey, anchorEl),
    onClickAddTimeRange: openAddTimeRangeMenu,
    onClickToolbarMenu: (anchorEl) => subEditor.openToolbarMenu(anchorEl),
    onRankingChange: () => {
      closeCanvasMenu();
      refreshPreview();
      onLayoutChange?.();
    },
    onLayoutChange,
  });

  const moduleAddSlot = createCanvasAddSlot({
    dataTarget: 'consumption-module',
    onClick: (btnEl) => {
      if (draftModules.length >= CONSUMPTION_MODULE_KEYS.length) return;
      canvasMenu.open({
        anchorEl: btnEl,
        mode: 'add',
        align: 'center',
        title: t('settings.str.canvasAddModuleTitle'),
        items: draftModules,
        options: getConsumptionModuleOptions(),
        onSelect: (nextVal) => {
          if (draftModules.length >= CONSUMPTION_MODULE_KEYS.length || draftModules.includes(nextVal)) {
            return;
          }
          commitModules([...draftModules, nextVal]);
        },
      });
    },
  });

  const previewCanvas = h('div', { className: 'structure-preview-canvas cons-structure-canvas' }, [
    previewHost.el,
    moduleAddSlot.el,
  ]);

  // --- Bottom quick preference rows ---
  const defaultRangeLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.consDefaultRangeLabel'),
  });
  const defaultRangeSelect = CustomSelect({
    ariaLabel: t('settings.str.consDefaultRangeLabel'),
    modelValue: draftDefaultRange,
    options: getConsumptionDefaultRangeOptions(),
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      const norm = normalizeConsumptionDefaultRange(val);
      if (norm === draftDefaultRange) return;
      commitDefaultRange(norm);
    },
  });

  const rankLimitLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.consModelsLimitLabel'),
  });
  const rankLimitSwitch = SegmentedControl({
    ariaLabel: t('settings.str.consModelsLimitLabel'),
    modelValue: '5',
    options: getConsumptionListLimitOptions(),
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      patchSingleModuleConfig('ranking', { modelsLimit: Number(val) });
    },
  });

  const radarLimitLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.consRadarLimitLabel'),
  });
  const radarLimitSwitch = SegmentedControl({
    ariaLabel: t('settings.str.consRadarLimitLabel'),
    modelValue: '5',
    options: getConsumptionListLimitOptions(),
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      patchSingleModuleConfig('congestion', { modelsLimit: Number(val) });
    },
  });

  const trendModeLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.consTrendModeLabel'),
  });
  const trendModeSwitch = SegmentedControl({
    ariaLabel: t('settings.str.consTrendModeLabel'),
    modelValue: 'auto',
    options: [
      { value: 'auto', label: t('settings.str.consTrendModeAuto') },
      { value: 'line', label: t('settings.str.consTrendModeLine') },
    ],
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      patchSingleModuleConfig('trend', { heatmapThresholdMode: val });
    },
  });

  const consumptionSection = CollapsibleSection({
    collapsible: false,
    icon: 'chart-bar',
    title: t('settings.str.consumptionSection'),
    badgeText: t('settings.str.consumptionBadge', {
      modCount: draftModules.length,
      metCount: draftOverviewMetrics.length,
    }),
    onReset: () => {
      closeCanvasMenu();
      draftModules = [...DEFAULT_CONSUMPTION_MODULES];
      draftOverviewMetrics = [...DEFAULT_CONSUMPTION_OVERVIEW_METRICS];
      draftTimeRanges = [...DEFAULT_CONSUMPTION_TIME_RANGES];
      draftDefaultRange = DEFAULT_CONSUMPTION_DEFAULT_RANGE;
      draftModuleConfigs = {};
      previewRange = null;
      previewCyclePool = 'all';
      sharedStyleBus?.markCustomMutated?.();
      syncSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(
        consumptionSection,
        {
          consumptionModules: [...DEFAULT_CONSUMPTION_MODULES],
          consumptionOverviewMetrics: [...DEFAULT_CONSUMPTION_OVERVIEW_METRICS],
          consumptionTimeRanges: [...DEFAULT_CONSUMPTION_TIME_RANGES],
          consumptionDefaultRange: DEFAULT_CONSUMPTION_DEFAULT_RANGE,
          consumptionModuleConfigs: {},
        },
        'settings.resetDone'
      );
    },
    children: [
      previewCanvas,
      h('div', { className: 'settings-divider' }),
      h('div', { className: 'form-row' }, [
        h('div', { className: 'settings-inline-row' }, [
          defaultRangeLabelEl,
          defaultRangeSelect.el,
        ]),
        h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
          rankLimitLabelEl,
          rankLimitSwitch.el,
        ]),
        h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
          radarLimitLabelEl,
          radarLimitSwitch.el,
        ]),
        h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
          trendModeLabelEl,
          trendModeSwitch.el,
        ]),
      ]),
    ],
  });

  function refreshPreview() {
    if (!isStructureVisible() || !visible) return;
    const hasModules = draftModules.length > 0;
    patchAttr(previewHost.el, 'hidden', !hasModules);
    if (!hasModules) return;
    const activePreviewRange =
      previewRange && draftTimeRanges.includes(previewRange)
        ? previewRange
        : draftDefaultRange !== 'last' && draftTimeRanges.includes(draftDefaultRange)
          ? draftDefaultRange
          : draftTimeRanges.includes('14d')
            ? '14d'
            : draftTimeRanges[0] || 'today';
    const activePoolFilter = activePreviewRange === 'cycle' ? previewCyclePool || 'all' : 'all';
    const mockData = buildDraftTelemetry({
      previewRange: activePreviewRange,
      previewCyclePool: activePoolFilter,
      customStartMs: previewCustomStartMs,
      customEndMs: previewCustomEndMs,
    });
    const cons = mockData.consumption || {};
    const rangeInfo = cons.selectedRange || {};
    const slice = {
      range: activePreviewRange,
      cyclePool: activePoolFilter,
      customStartMs: rangeInfo.startMs || previewCustomStartMs || 0,
      customEndMs: rangeInfo.endMs || previewCustomEndMs || 0,
      quotaPools: mockData.quotas?.pools || [],
      weeklyLimitMode: mockData.settings?.weeklyLimitMode || 'official',
      consumption: cons,
      modelBreakdown: mockData.modelBreakdown || [],
      modelDisplayMode: mockData.settings?.modelDisplayMode || 'label',
      showUpstreamModel: Boolean(mockData.settings?.showUpstreamModel),
      modelHideVendorPrefix: Boolean(mockData.settings?.modelHideVendorPrefix),
      modelPlaceholderCodeMode: mockData.settings?.modelPlaceholderCodeMode || 'off',
      modelHideEffortSuffix: Boolean(mockData.settings?.modelHideEffortSuffix),
      displayCurrency: mockData.settings?.displayCurrency || 'auto',
      fxStatus: null,
      isRemote: false,
      safetyMonitor: mockData.safetyMonitor || null,
      settings: mockData.settings,
    };
    previewHost.render({
      slice,
      cons,
      acct: cons.account || {},
      rangeInfo,
      activePoolFilter,
      dateSpan: formatDateSpanBadge(rangeInfo.startMs, rangeInfo.endMs),
      currentMonthIdx: new Date().getMonth(),
      monthlyYear: cons.monthlyYear || new Date().getFullYear(),
      settings: mockData.settings,
      exportVisible: true,
    });
  }

  function syncSectionMeta() {
    const eff = resolveEffectiveConsumptionModuleConfigs({
      consumptionModuleConfigs: draftModuleConfigs,
    });
    defaultRangeSelect.setProps({
      ariaLabel: t('settings.str.consDefaultRangeLabel'),
      modelValue: draftDefaultRange,
      options: getConsumptionDefaultRangeOptions(),
    });
    rankLimitSwitch.setProps({
      ariaLabel: t('settings.str.consModelsLimitLabel'),
      modelValue: String(eff.ranking.modelsLimit ?? 5),
      options: getConsumptionListLimitOptions(),
    });
    radarLimitSwitch.setProps({
      ariaLabel: t('settings.str.consRadarLimitLabel'),
      modelValue: String(eff.congestion.modelsLimit ?? 5),
      options: getConsumptionListLimitOptions(),
    });
    trendModeSwitch.setProps({
      ariaLabel: t('settings.str.consTrendModeLabel'),
      modelValue: eff.trend.heatmapThresholdMode || 'auto',
      options: [
        { value: 'auto', label: t('settings.str.consTrendModeAuto') },
        { value: 'line', label: t('settings.str.consTrendModeLine') },
      ],
    });
    const modOpts = getConsumptionModuleOptions();
    const isEmpty = draftModules.length === 0;
    moduleAddSlot.setState({
      visible:
        draftModules.length < CONSUMPTION_MODULE_KEYS.length &&
        hasUnusedOption(draftModules, modOpts),
      ariaLabel: t('settings.str.addConsumptionModule', {
        count: draftModules.length,
        max: CONSUMPTION_MODULE_KEYS.length,
      }),
      label: isEmpty ? t('settings.str.consEmptyHint') : '',
      emptyState: isEmpty,
    });
    consumptionSection.refs.setBadge(
      isEmpty
        ? t('settings.str.consBadgeOff')
        : t('settings.str.consumptionBadge', {
            modCount: draftModules.length,
            metCount: draftOverviewMetrics.length,
          })
    );
    const isDefault =
      isSameList(draftModules, DEFAULT_CONSUMPTION_MODULES) &&
      isSameList(draftOverviewMetrics, DEFAULT_CONSUMPTION_OVERVIEW_METRICS) &&
      isSameList(draftTimeRanges, DEFAULT_CONSUMPTION_TIME_RANGES) &&
      draftDefaultRange === DEFAULT_CONSUMPTION_DEFAULT_RANGE &&
      Object.keys(draftModuleConfigs).length === 0;
    consumptionSection.refs.setResetDisabled(isDefault);
    refreshPreview();
  }

  function renderSettings(settings) {
    draftModules = normalizeConsumptionModules(settings.consumptionModules);
    draftOverviewMetrics = normalizeConsumptionOverviewMetrics(settings.consumptionOverviewMetrics);
    draftTimeRanges = normalizeConsumptionTimeRanges(settings.consumptionTimeRanges);
    draftDefaultRange = normalizeConsumptionDefaultRange(settings.consumptionDefaultRange);
    draftModuleConfigs = normalizeConsumptionModuleConfigs(settings.consumptionModuleConfigs);
  }

  function refreshLabels() {
    consumptionSection.refs.setTitle(t('settings.str.consumptionSection'));
    consumptionSection.refs.setResetLabel(t('settings.resetBtn'));
    patchText(defaultRangeLabelEl, t('settings.str.consDefaultRangeLabel'));
    patchText(rankLimitLabelEl, t('settings.str.consModelsLimitLabel'));
    patchText(radarLimitLabelEl, t('settings.str.consRadarLimitLabel'));
    patchText(trendModeLabelEl, t('settings.str.consTrendModeLabel'));
    previewHost.refreshLocale();
  }

  function setVisible(next) {
    visible = next;
    patchAttr(consumptionSection.el, 'hidden', !next);
  }

  function destroy() {
    previewHost.destroy();
    defaultRangeSelect.destroy();
    rankLimitSwitch.destroy();
    radarLimitSwitch.destroy();
    trendModeSwitch.destroy();
    consumptionSection.destroy();
  }

  return {
    el: consumptionSection.el,
    section: consumptionSection,
    getDraftSettings,
    renderSettings,
    refreshLabels,
    setVisible,
    refreshPreview,
    sync: syncSectionMeta,
    destroy,
    refs: {
      previewHost,
      moduleAddSlot,
      defaultRangeSelect,
      rankLimitSwitch,
      radarLimitSwitch,
      trendModeSwitch,
    },
  };
}
