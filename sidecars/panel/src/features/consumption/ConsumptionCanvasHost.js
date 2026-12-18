/**
 * @fileoverview Shared Consumption Layout Host (`ConsumptionCanvasHost.js`).
 * Drives both the live `ConsumptionView` and the 1:1 editable canvas inside
 * `ConsumptionSettingsSection`:
 * - Dynamically mounts and reorders the 7 consumption cards (`overview`, `trend`,
 *   `ranking`, `congestion`, `sources`, `monthly`, `safety`);
 * - Keeps the time-range & export toolbar embedded inside `overview` when `overview`
 *   is first (zero extra height), and automatically promotes it to a compact top bar
 *   whenever `overview` is hidden or moved below another card;
 * - Skips data transformation and DOM updates for hidden modules in live mode;
 * - Provides 1:1 vertical card drag-reorder, `⋮` module menus, horizontal time-preset
 *   drag-reorder, overview metric cell drag/click editing, and sub-element inspection.
 */

import {
  CONSUMPTION_TIME_RANGE_KEYS,
  DEFAULT_CONSUMPTION_MODULES,
  DEFAULT_CONSUMPTION_OVERVIEW_METRICS,
  DEFAULT_CONSUMPTION_TIME_RANGES,
  normalizeConsumptionModules,
  normalizeConsumptionOverviewMetrics,
  normalizeConsumptionTimeRanges,
  resolveEffectiveConsumptionModuleConfigs,
} from '../../../shared/settings-normalization.mjs';
import {
  h,
  patchAttr,
  patchClasses,
  patchText,
} from '../../core/domPatch.js';
import {
  applyRubberBand,
  areSlotListsEqual,
  buildReorderedItems,
  computeLinearPermutationLayout,
  createClickSuppressor,
  createDropSettleAnimator,
  hitTestLinearCenter,
  isInteractiveDragTarget,
  setTranslate3d,
  startLinearDragReorder,
  startPointerDragSession,
} from '../../core/drag.js';
import {
  formatDateSpanBadge,
  formatQuotaPoolLabel,
} from '../../core/formatters.js';
import { getEffectiveLocale, i18nStore, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  CONSUMPTION_TIME_RANGE_LABEL_KEYS,
  bindCanvasSubEditable,
  computeConsumptionOverviewStats,
  getConsumptionTimeRangeOptions,
  syncCanvasSubRestoreBar,
} from '../../registries/consumptionRegistry.js';
import {
  createTrendAreaChart,
  HEATMAP_DAYS_THRESHOLD,
} from '../../components/charts/TrendAreaChart.js';
import { CustomDateTimePicker } from '../../components/ui/CustomDateTimePicker.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { createFourSegmentBar } from '../../components/ui/FourSegmentBar.js';
import { SegmentedControl, createSegmentGlider } from '../../components/ui/SegmentedControl.js';
import { partitionModelSegments } from '../../components/widgets/ConsumptionBreakdownRows.js';
import { ModelCongestionCard } from '../../components/widgets/ModelCongestionCard.js';
import { SafetyMonitorCard } from '../../components/widgets/SafetyMonitorCard.js';
import {
  buildCyclePoolSelectOptions,
  ceilToEndOfMinuteMs,
  createConsumptionViewModel,
  floorToStartOfMinuteMs,
  formatCycleMinuteSpanTip,
} from './consumptionViewModel.js';
import { createConsumptionBreakdownPanel } from './ConsumptionBreakdownPanel.js';
import { createConsumptionOverviewMatrix } from './ConsumptionOverviewMatrix.js';
import { createConsumptionRankingPanel } from './ConsumptionRankingPanel.js';

function getHeatmapModeOptions() {
  return [
    { value: 'day', label: t('cons.hmModeDay') },
    { value: 'week', label: t('cons.hmModeWeek') },
    { value: 'month', label: t('cons.hmModeMonth') },
    { value: 'all', label: t('cons.hmModeAll') },
  ];
}

function isConsSubEditableTarget(target, boundaryEl) {
  let cur = target;
  while (cur && cur !== boundaryEl) {
    if (
      cur.classList?.contains?.('is-canvas-sub-editable') ||
      cur.classList?.contains?.('canvas-sub-restore-bar') ||
      cur.classList?.contains?.('preview-module-menu-btn') ||
      cur.classList?.contains?.('cons-overview-add-cell') ||
      cur.classList?.contains?.('cons-time-add-chip') ||
      cur.classList?.contains?.('cons-custom-range-bar') ||
      cur.classList?.contains?.('cons-cycle-pool-select') ||
      cur.classList?.contains?.('dt-picker-wrap') ||
      cur.classList?.contains?.('dt-popover') ||
      cur.hasAttribute?.('data-sub-part')
    ) {
      return true;
    }
    cur = cur.parentElement || cur.parentNode || null;
  }
  return false;
}

export function createConsumptionCanvasHost({
  preview = false,
  previewEditable = false,
  getRootEl = () => null,
  exportMenuEl = null,
  initialRange = 'today',
  initialCyclePool = 'all',
  initialCustomStartMs = Date.now() - 24 * 3600 * 1000,
  initialCustomEndMs = Date.now(),
  onSelectTimeRange = null,
  onSelectCyclePool = null,
  onSelectConversation = null,
  onRankingChange = null,
  onInitialDraw = null,
  onLayoutChange = null,
  onDragStart = null,
  onPreviewModules = null,
  onReorderModules = null,
  onClickModule = null,
  onClickSubElement = null,
  onRestoreSubElement = null,
  onPreviewOverviewMetrics = null,
  onReorderOverviewMetrics = null,
  onClickOverviewMetric = null,
  onClickAddOverviewMetric = null,
  onPreviewTimeRanges = null,
  onReorderTimeRanges = null,
  onClickTimeRange = null,
  onClickAddTimeRange = null,
  onClickToolbarMenu = null,
} = {}) {
  const isEditable = Boolean(preview && previewEditable);
  let currentModules = [...DEFAULT_CONSUMPTION_MODULES];
  let currentTimeRanges = [...DEFAULT_CONSUMPTION_TIME_RANGES];
  let draftStartMs = initialCustomStartMs;
  let draftEndMs = initialCustomEndMs;
  let hasUncommittedCustomDraft = false;
  let hasCommittedCustomRange = false;
  let heatmapViewMode = 'day';
  let lastAppliedDefaultHeatmapMode = 'day';
  let activeModuleDrag = null;
  let activeTimeDrag = null;
  let pendingRenderArgs = null;
  const moduleSettle = createDropSettleAnimator('is-module-settling', ' scale(1.012)');
  const timeSettle = createDropSettleAnimator('is-slot-settling', ' scale(1.03)');
  const moduleClickSuppressor = createClickSuppressor();
  const timeClickSuppressor = createClickSuppressor();

  const hasModuleReorder =
    isEditable && (typeof onReorderModules === 'function' || typeof onPreviewModules === 'function');
  const hasModuleMenu = isEditable && typeof onClickModule === 'function';

  // --- Shared Top Toolbar Elements (dynamically mounted in overview header OR standalone top bar) ---
  const timeFilterSwitch = isEditable
    ? null
    : SegmentedControl({
        ariaLabel: t('cons.rangeAria'),
        modelValue: initialRange,
        options: getConsumptionTimeRangeOptions(currentTimeRanges),
        onUpdateModelValue: (nextRange) => {
          if (preview) return;
          if (nextRange === 'custom') {
            if (!hasCommittedCustomRange && latestRangeKey !== 'custom') {
              const nowMs = Date.now();
              draftStartMs = floorToStartOfMinuteMs(nowMs - 24 * 3600 * 1000);
              draftEndMs = ceilToEndOfMinuteMs(nowMs);
              hasUncommittedCustomDraft = false;
              syncRangePickers();
              onSelectTimeRange?.('custom', {
                customStartMs: draftStartMs,
                customEndMs: draftEndMs,
              });
              return;
            }
            hasUncommittedCustomDraft = false;
            syncRangePickers();
          } else {
            hasUncommittedCustomDraft = false;
          }
          onSelectTimeRange?.(nextRange);
        },
      });

  // Preview-editable horizontal draggable time preset bar with shared GPU glider
  const previewTimeGliderEl = isEditable
    ? h('div', { className: 'seg-glider', 'aria-hidden': 'true' })
    : null;
  const previewTimeListEl = isEditable
    ? h(
        'div',
        {
          className: 'segmented cons-preview-time-strip',
          role: 'group',
          'aria-label': t('cons.rangeAria'),
        },
        [previewTimeGliderEl]
      )
    : null;
  const previewTimeGlider = isEditable
    ? createSegmentGlider(previewTimeListEl, { gliderEl: previewTimeGliderEl })
    : null;
  const previewTimeChipMap = new Map();
  let previewTimeChipEls = [];
  const previewTimeAddBtn = isEditable
    ? h(
        'button',
        {
          type: 'button',
          className: 'cons-time-add-chip',
          'data-canvas-add': 'cons-time-range',
          hidden: true,
          onPointerdown: (e) => e?.stopPropagation?.(),
          onClick: (e) => {
            e?.preventDefault?.();
            e?.stopPropagation?.();
            onClickAddTimeRange?.(previewTimeAddBtn);
          },
        },
        [createSvgIcon('plus', { size: 11 })]
      )
    : null;
  const previewTimeWrapEl = isEditable
    ? h('div', { className: 'cons-preview-time-wrap' }, [previewTimeListEl, previewTimeAddBtn])
    : null;

  const startPicker = CustomDateTimePicker({
    modelValue: draftStartMs,
    rangeStartMs: draftStartMs,
    rangeEndMs: draftEndMs,
    rangeRole: 'start',
    onUpdateModelValue: (ms) => {
      draftStartMs = ms;
      hasUncommittedCustomDraft = true;
      syncRangePickers();
    },
  });
  const endPicker = CustomDateTimePicker({
    modelValue: draftEndMs,
    rangeStartMs: draftStartMs,
    rangeEndMs: draftEndMs,
    rangeRole: 'end',
    onUpdateModelValue: (ms) => {
      draftEndMs = ms;
      hasUncommittedCustomDraft = true;
      syncRangePickers();
    },
  });

  function syncRangePickers() {
    startPicker.setProps({
      modelValue: draftStartMs,
      rangeStartMs: draftStartMs,
      rangeEndMs: draftEndMs,
    });
    endPicker.setProps({
      modelValue: draftEndMs,
      rangeStartMs: draftStartMs,
      rangeEndMs: draftEndMs,
    });
  }

  const applyCustomBtnLabel = h('span', { text: t('cons.applyFilter') });
  const applyCustomBtn = h(
    'button',
    {
      type: 'button',
      className: 'btn-primary cons-apply-range',
      onClick: () => {
        const sMs = Number(draftStartMs || 0);
        const eMs = Number(draftEndMs || 0);
        const rawMinMs = sMs > 0 && eMs > 0 ? Math.min(sMs, eMs) : sMs;
        const rawMaxMs = sMs > 0 && eMs > 0 ? Math.max(sMs, eMs) : eMs;
        const minMs = floorToStartOfMinuteMs(rawMinMs);
        const maxMs = ceilToEndOfMinuteMs(rawMaxMs);
        draftStartMs = minMs;
        draftEndMs = maxMs;
        hasUncommittedCustomDraft = false;
        hasCommittedCustomRange = true;
        syncRangePickers();
        onSelectTimeRange?.('custom', {
          customStartMs: minMs,
          customEndMs: maxMs,
        });
      },
    },
    [createSvgIcon('check', { size: 12 }), applyCustomBtnLabel]
  );

  const rangeToSpan = h('span', { className: 'text-muted', text: t('cons.rangeTo') });
  const customRangeBar = h('div', { className: 'cons-custom-range-bar', hidden: true }, [
    startPicker.el,
    rangeToSpan,
    endPicker.el,
    applyCustomBtn,
  ]);

  const dateSpanBadge = h('span', { className: 'cons-badge text-mono', text: '-- ~ --' });
  const cyclePoolSelect = CustomSelect({
    className: 'cons-cycle-pool-select',
    modelValue: initialCyclePool,
    options: buildCyclePoolSelectOptions([]),
    onUpdateModelValue: (nextPool) => {
      onSelectCyclePool?.(nextPool || 'all');
    },
  });
  patchAttr(cyclePoolSelect.el, 'hidden', true);
  cyclePoolSelect.setProps({ ariaLabel: t('cons.cyclePoolAria') });

  const previewExportBtn = isEditable
    ? h(
        'button',
        {
          type: 'button',
          className: 'action-menu-trigger cons-preview-export-btn',
          'aria-label': t('cons.exportMenuAria'),
        },
        [createSvgIcon('more-vertical', { size: 14 })]
      )
    : null;

  const toolbarRestoreBarEl = isEditable
    ? h('div', { className: 'canvas-sub-restore-bar cons-toolbar-restore-bar', hidden: true })
    : null;

  if (isEditable && typeof onClickSubElement === 'function') {
    bindCanvasSubEditable(dateSpanBadge, 'dateSpan', {
      previewEditable: true,
      onClickSubElement: (partKey, el, extra) => onClickSubElement('toolbar', partKey, el, extra),
    });
    if (previewExportBtn) {
      bindCanvasSubEditable(previewExportBtn, 'export', {
        previewEditable: true,
        onClickSubElement: (partKey, el, extra) => onClickSubElement('toolbar', partKey, el, extra),
      });
    }
  }

  const toolbarTitleGroup = h('span', { className: 'panel-title cons-overview-title' }, [
    dateSpanBadge,
    cyclePoolSelect.el,
  ]);
  const toolbarControlsGroup = h('div', { className: 'cons-overview-controls' }, [
    isEditable ? previewTimeWrapEl : timeFilterSwitch.el,
    ...(isEditable ? [previewExportBtn] : exportMenuEl ? [exportMenuEl] : []),
  ]);
  const toolbarHeadEl = h('div', { className: 'panel-header cons-overview-head' }, [
    toolbarTitleGroup,
    toolbarControlsGroup,
  ]);
  const toolbarGroupEl = h('div', { className: 'cons-toolbar-group' }, [
    toolbarHeadEl,
    customRangeBar,
    ...(toolbarRestoreBarEl ? [toolbarRestoreBarEl] : []),
  ]);

  const standaloneToolbarMenuBtn =
    isEditable && typeof onClickToolbarMenu === 'function'
      ? h(
          'button',
          {
            type: 'button',
            className: 'preview-module-menu-btn',
            'data-toolbar-menu-btn': 'true',
            'aria-label': t('settings.str.canvasModuleMenuAria'),
            title: t('settings.str.canvasModuleMenuAria'),
            onPointerdown: (e) => e?.stopPropagation?.(),
            onClick: (e) => {
              e?.preventDefault?.();
              e?.stopPropagation?.();
              onClickToolbarMenu(standaloneToolbarMenuBtn);
            },
          },
          [createSvgIcon('more-vertical', { size: 12 })]
        )
      : null;

  const standaloneToolbarPanel = h(
    'section',
    {
      className: standaloneToolbarMenuBtn
        ? 'panel cons-standalone-toolbar has-preview-module-menu'
        : 'panel cons-standalone-toolbar',
      hidden: true,
    },
    standaloneToolbarMenuBtn ? [standaloneToolbarMenuBtn] : []
  );

  // --- Module 1: Overview Panel ---
  const overviewStandaloneTitleText = h('span', { text: t('cons.overviewTitle') });
  const overviewStandaloneHeaderEl = h(
    'div',
    { className: 'panel-header cons-overview-standalone-head', hidden: true },
    [h('span', { className: 'panel-title' }, [overviewStandaloneTitleText])]
  );
  const overviewToolbarSlotEl = h('div', { className: 'cons-overview-toolbar-slot' });
  let overviewPanel = null;
  const overviewMatrix = createConsumptionOverviewMatrix({
    previewEditable: isEditable,
    onClickMetric: onClickOverviewMetric,
    onClickAddMetric: onClickAddOverviewMetric,
    onPreviewMetrics: onPreviewOverviewMetrics,
    onReorderMetrics: onReorderOverviewMetrics,
    onDragStart,
    onDragStateChange: (active) => {
      if (modulesHostEl) patchClasses(modulesHostEl, { 'is-dragging-modules': active });
    },
    canDragParentModule: () => hasModuleReorder && currentModules.length > 1,
    onRequestVerticalDrag: hasModuleReorder
      ? (downEv, cx, cy) =>
          startModuleDrag(downEv, 'overview', {
            immediate: true,
            clientX: cx,
            clientY: cy,
          })
      : undefined,
  });
  const overviewSegBar = createFourSegmentBar();
  const overviewRestoreBarEl = isEditable
    ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
    : null;
  if (isEditable && typeof onClickSubElement === 'function') {
    bindCanvasSubEditable(overviewStandaloneTitleText, 'header', {
      previewEditable: true,
      onClickSubElement: (partKey, el, extra) => onClickSubElement('overview', partKey, el, extra),
    });
    bindCanvasSubEditable(overviewSegBar.el, 'segBar', {
      previewEditable: true,
      onClickSubElement: (partKey, el, extra) => onClickSubElement('overview', partKey, el, extra),
    });
  }
  overviewPanel = h('section', { className: 'panel cons-overview-panel' }, [
    overviewToolbarSlotEl,
    overviewStandaloneHeaderEl,
    overviewMatrix.el,
    overviewSegBar.el,
    ...(overviewRestoreBarEl ? [overviewRestoreBarEl] : []),
  ]);

  // --- Drilldown helper ---
  function drillDownToTimeRange(startMs, endMs) {
    if (preview) return;
    const minMs = floorToStartOfMinuteMs(startMs);
    const maxMs = ceilToEndOfMinuteMs(endMs);
    if (!(minMs > 0) || !(maxMs > minMs)) return;
    breakdown.hideBreakdownPopover();
    draftStartMs = minMs;
    draftEndMs = maxMs;
    hasUncommittedCustomDraft = false;
    hasCommittedCustomRange = true;
    syncRangePickers();
    onSelectTimeRange?.('custom', {
      customStartMs: minMs,
      customEndMs: maxMs,
    });
  }

  // --- Module 2: Trend Panel ---
  const trendTitleSpan = h('span', { text: t('cons.trendTitle') });
  const trendRangeBadge = h('span', { className: 'cons-badge', text: t('cons.allTime') });
  const trendGranularityHint = h('span', {
    className: 'cons-trend-hint text-muted text-mono cons-hover-hint',
    text: t('cons.trendPointsHintHourly', { points: 0 }),
  });
  const heatmapModeSwitch = SegmentedControl({
    ariaLabel: t('cons.hmModeAria'),
    modelValue: heatmapViewMode,
    options: getHeatmapModeOptions(),
    onUpdateModelValue: (nextMode) => {
      if (!['day', 'week', 'month', 'all'].includes(nextMode)) return;
      heatmapViewMode = nextMode;
      heatmapModeSwitch.setValue(nextMode);
      trendChart.setHeatmapMode(nextMode);
    },
  });
  heatmapModeSwitch.el.classList.add('cons-hm-mode-switch');
  patchAttr(heatmapModeSwitch.el, 'hidden', true);

  const trendChart = createTrendAreaChart({
    previewEditable: isEditable,
    onSelectSlot: (slot) => {
      if (preview) return;
      if (slot && Number(slot.startMs) > 0 && Number(slot.endMs) > Number(slot.startMs)) {
        drillDownToTimeRange(slot.startMs, slot.endMs);
      }
    },
  });

  const trendHeaderEl = h('div', { className: 'panel-header cons-trend-head' }, [
    h('span', { className: 'panel-title' }, [trendTitleSpan, trendRangeBadge]),
    h('div', { className: 'cons-trend-head-right' }, [
      trendGranularityHint,
      heatmapModeSwitch.el,
    ]),
  ]);
  const trendRestoreBarEl = isEditable
    ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
    : null;
  if (isEditable && typeof onClickSubElement === 'function') {
    const bindTrend = (el, key) =>
      bindCanvasSubEditable(el, key, {
        previewEditable: true,
        onClickSubElement: (partKey, targetEl, extra) =>
          onClickSubElement('trend', partKey, targetEl, extra),
      });
    bindTrend(trendTitleSpan, 'title');
    bindTrend(trendRangeBadge, 'rangeBadge');
    bindTrend(trendGranularityHint, 'hint');
  }
  const trendPanel = h('section', { className: 'panel' }, [
    trendHeaderEl,
    trendChart.el,
    ...(trendRestoreBarEl ? [trendRestoreBarEl] : []),
  ]);

  // --- Modules 3, 5, 6: Ranking, Sources, Monthly ---
  const breakdown = createConsumptionBreakdownPanel({
    getRootEl,
    onDrillDown: drillDownToTimeRange,
    onSelectConversation,
    previewEditable: isEditable,
    onClickSourceSubElement:
      isEditable && typeof onClickSubElement === 'function'
        ? (partKey, el, extra) => onClickSubElement('sources', partKey, el, extra)
        : null,
    onRestoreSourceSubElement:
      isEditable && typeof onRestoreSubElement === 'function'
        ? (restoreKey, extra) => onRestoreSubElement('sources', restoreKey, extra)
        : null,
    onClickMonthlySubElement:
      isEditable && typeof onClickSubElement === 'function'
        ? (partKey, el, extra) => onClickSubElement('monthly', partKey, el, extra)
        : null,
    onRestoreMonthlySubElement:
      isEditable && typeof onRestoreSubElement === 'function'
        ? (restoreKey, extra) => onRestoreSubElement('monthly', restoreKey, extra)
        : null,
    onClickRankingSubElement:
      isEditable && typeof onClickSubElement === 'function'
        ? (partKey, el, extra) => onClickSubElement('ranking', partKey, el, extra)
        : null,
  });
  const { sourcesPanel, monthlyPanel, breakdownPopoverEl, hideBreakdownPopover } = breakdown;

  const ranking = createConsumptionRankingPanel({
    onChange: () => {
      onRankingChange?.();
    },
    onInitialDraw: () => {
      onInitialDraw?.();
    },
    conversationRows: breakdown.conversationRows,
    previewEditable: isEditable,
    onClickSubElement:
      isEditable && typeof onClickSubElement === 'function'
        ? (partKey, el, extra) => onClickSubElement('ranking', partKey, el, extra)
        : null,
    onRestoreSubElement:
      isEditable && typeof onRestoreSubElement === 'function'
        ? (restoreKey, extra) => onRestoreSubElement('ranking', restoreKey, extra)
        : null,
  });
  const rankingPanel = ranking.el;

  // --- Module 4: Congestion Radar ---
  const modelCongestionCard = ModelCongestionCard({
    previewEditable: isEditable,
    onLayoutChange,
    onClickSubElement:
      isEditable && typeof onClickSubElement === 'function'
        ? (partKey, el, extra) => onClickSubElement('congestion', partKey, el, extra)
        : null,
    onRestoreSubElement:
      isEditable && typeof onRestoreSubElement === 'function'
        ? (restoreKey, extra) => onRestoreSubElement('congestion', restoreKey, extra)
        : null,
  });

  // --- Module 7: Safety Monitor ---
  const safetyMonitorCard = SafetyMonitorCard({
    previewEditable: isEditable,
    onClickSubElement:
      isEditable && typeof onClickSubElement === 'function'
        ? (partKey, el, extra) => onClickSubElement('safety', partKey, el, extra)
        : null,
    onRestoreSubElement:
      isEditable && typeof onRestoreSubElement === 'function'
        ? (restoreKey, extra) => onRestoreSubElement('safety', restoreKey, extra)
        : null,
  });

  const panelByKey = Object.freeze({
    overview: overviewPanel,
    trend: trendPanel,
    ranking: rankingPanel,
    congestion: modelCongestionCard.el,
    sources: sourcesPanel,
    monthly: monthlyPanel,
    safety: safetyMonitorCard.el,
  });

  const modulesHostEl = h('div', {
    className: isEditable
      ? 'cons-modules-host overview-modules-host is-preview'
      : 'cons-modules-host',
  });
  const stackEl = h('div', { className: 'cons-content-stack' }, [
    standaloneToolbarPanel,
    modulesHostEl,
  ]);

  // --- Preview module `⋮` menu buttons & vertical drag bindings ---
  const moduleMenuBtns = new Map();
  const modulePointerCleanups = new Map();

  function resetModuleDragVisuals() {
    patchClasses(modulesHostEl, { 'is-dragging-modules': false });
    for (const el of Object.values(panelByKey)) {
      patchClasses(el, { 'is-module-dragging': false, 'is-module-drag-sibling': false });
      if (el.style) {
        el.style.transition = '';
        el.style.transform = '';
      }
    }
  }

  function teardownActiveModuleDrag({ revert = false, flushPending = true } = {}) {
    if (!activeModuleDrag) return;
    const { startKeys, getWorkingKeys, session } = activeModuleDrag;
    const moved = session.isMoved();
    activeModuleDrag = null;
    session.cancel(true);
    resetModuleDragVisuals();
    if (revert && moved && !areSlotListsEqual(startKeys, getWorkingKeys())) {
      onPreviewModules?.([...startKeys]);
    }
    if (flushPending && pendingRenderArgs) {
      const queued = pendingRenderArgs;
      pendingRenderArgs = null;
      render(queued);
    }
  }

  function startModuleDrag(
    e,
    startKey,
    { immediate = false, clientX = null, clientY = null } = {}
  ) {
    if (!hasModuleReorder || (e && e.button != null && e.button !== 0)) return false;
    const startIdx = currentModules.indexOf(startKey);
    if (startIdx < 0 || currentModules.length <= 1) return false;
    if (activeModuleDrag) teardownActiveModuleDrag({ revert: false, flushPending: true });
    moduleSettle.clear();

    const startKeys = [...currentModules];
    const count = startKeys.length;
    const moduleEls = startKeys.map((k) => panelByKey[k]);
    if (moduleEls.some((el) => !el)) return false;

    const session = startLinearDragReorder(e, {
      axis: 'y',
      items: startKeys,
      startIdx,
      itemEls: moduleEls,
      containerEl: modulesHostEl,
      fallbackSize: 120,
      fallbackGap: 8,
      threshold: 4,
      immediate,
      initialClientX: clientX,
      initialClientY: clientY,
      autoScroll: true,
      edgeZone: 38,
      rubberBandMax: 24,
      crossMax: 12,
      crossRatio: 0.16,
      dragScale: ' scale(1.012)',
      onStart: () => {
        onDragStart?.();
        patchClasses(modulesHostEl, { 'is-dragging-modules': true });
        for (let k = 0; k < count; k += 1) {
          patchClasses(moduleEls[k], {
            'is-module-dragging': k === startIdx,
            'is-module-drag-sibling': k !== startIdx,
          });
        }
      },
      onPreview: (workingKeys) => {
        onPreviewModules?.(workingKeys);
      },
      onCancel: () => teardownActiveModuleDrag({ revert: true, flushPending: true }),
      onFinish: ({ moved, changed, finalItems, residualX, residualY }) => {
        const shouldEmitClick = !moved && hasModuleMenu;
        if (moved || shouldEmitClick) {
          moduleClickSuppressor.arm();
        }
        teardownActiveModuleDrag({ revert: false, flushPending: !changed });
        if (changed) {
          pendingRenderArgs = null;
          mountModulesInOrder(finalItems);
          onReorderModules?.([...finalItems]);
        } else if (shouldEmitClick) {
          const curIdx = currentModules.indexOf(startKey);
          const targetEl = panelByKey[startKey];
          if (curIdx >= 0 && targetEl) {
            onClickModule(curIdx, startKey, targetEl);
          }
        }
        const landedEl = panelByKey[startKey];
        if (moved && landedEl) {
          moduleSettle.trigger(landedEl, residualX, residualY);
        }
      },
    });
    activeModuleDrag = {
      startKeys,
      getWorkingKeys: session.getWorkingItems,
      session,
    };
    return true;
  }

  if (isEditable) {
    for (const [key, panelEl] of Object.entries(panelByKey)) {
      patchAttr(panelEl, 'data-module-key', key);
      if (hasModuleMenu) {
        const menuBtn = h(
          'button',
          {
            type: 'button',
            className: 'preview-module-menu-btn',
            'data-module-menu-btn': key,
            'aria-label': t('settings.str.canvasModuleMenuAria'),
            title: t('settings.str.canvasModuleMenuAria'),
            onPointerdown: (e) => e?.stopPropagation?.(),
            onClick: (e) => {
              e?.preventDefault?.();
              e?.stopPropagation?.();
              const idx = currentModules.indexOf(key);
              if (idx >= 0) onClickModule(idx, key, menuBtn);
            },
          },
          [createSvgIcon('more-vertical', { size: 12 })]
        );
        panelEl.appendChild(menuBtn);
        moduleMenuBtns.set(key, menuBtn);
      }
      const onPointerDown = (e) => {
        if (!hasModuleReorder || currentModules.length <= 1 || (e && e.button != null && e.button !== 0)) {
          return;
        }
        if (isInteractiveDragTarget(e.target, panelEl)) return;
        if (isConsSubEditableTarget(e.target, panelEl)) return;
        e?.preventDefault?.();
        startModuleDrag(e, key);
      };
      const onClick = (e) => {
        if (!hasModuleMenu) return;
        if (moduleClickSuppressor.consume()) return;
        if (isInteractiveDragTarget(e.target, panelEl)) return;
        if (isConsSubEditableTarget(e.target, panelEl)) return;
        e?.stopPropagation?.();
        const idx = currentModules.indexOf(key);
        if (idx >= 0) onClickModule(idx, key, panelEl);
      };
      panelEl.addEventListener?.('pointerdown', onPointerDown);
      panelEl.addEventListener?.('click', onClick);
      modulePointerCleanups.set(key, () => {
        panelEl.removeEventListener?.('pointerdown', onPointerDown);
        panelEl.removeEventListener?.('click', onClick);
      });
    }
  }

  // --- Preview time-range drag (supports single-row variable-width & wrapped multi-row strips) ---
  function computeWrappedChipPositions(origRects, perm, stripRect, gapX, gapY) {
    const padX = Math.max(0, origRects[0].left - stripRect.left);
    const maxRight = stripRect.left + Math.max(120, stripRect.width) - padX + 0.5;
    let curX = origRects[0].left;
    let curY = origRects[0].top;
    let rowH = origRects[0].height || 22;
    const posByOrig = new Array(origRects.length);
    for (let i = 0; i < perm.length; i += 1) {
      const orig = perm[i];
      const r = origRects[orig];
      if (i > 0 && curX + r.width > maxRight && curX > origRects[0].left + 1) {
        curX = origRects[0].left;
        curY += rowH + gapY;
        rowH = r.height || rowH;
      }
      posByOrig[orig] = {
        left: curX,
        top: curY,
        width: r.width,
        height: r.height,
        centerX: curX + r.width * 0.5,
        centerY: curY + r.height * 0.5,
      };
      curX += r.width + gapX;
      if (r.height > rowH) rowH = r.height;
    }
    return posByOrig;
  }

  function resetTimeDragVisuals() {
    if (!previewTimeListEl) return;
    patchClasses(previewTimeListEl, { 'is-dragging-slots': false });
    patchClasses(standaloneToolbarPanel, { 'is-dragging-modules': false });
    if (!activeModuleDrag) {
      patchClasses(modulesHostEl, { 'is-dragging-modules': false });
    }
    for (const child of previewTimeChipEls) {
      patchClasses(child, { 'is-slot-dragging': false, 'is-slot-drag-sibling': false });
      if (child.style) {
        child.style.transition = '';
        child.style.transform = '';
      }
    }
  }

  function teardownTimeDrag({ revert = false, flushPending = true } = {}) {
    if (!activeTimeDrag) return;
    const { startKeys, getWorkingKeys, session } = activeTimeDrag;
    const moved = session.isMoved();
    activeTimeDrag = null;
    session.cancel(true);
    resetTimeDragVisuals();
    if (moved) {
      previewTimeGlider?.sync({ snap: true });
    }
    if (revert && moved && !areSlotListsEqual(startKeys, getWorkingKeys())) {
      onPreviewTimeRanges?.([...startKeys]);
    }
    if (flushPending && pendingRenderArgs) {
      const queued = pendingRenderArgs;
      pendingRenderArgs = null;
      render(queued);
    }
  }

  function handlePreviewTimeChipClick(rangeKey, targetBtn) {
    if (!rangeKey) return;
    if (rangeKey !== latestRangeKey && typeof onSelectTimeRange === 'function') {
      if (rangeKey === 'custom') {
        if (!hasCommittedCustomRange && latestRangeKey !== 'custom') {
          const nowMs = Date.now();
          draftStartMs = floorToStartOfMinuteMs(nowMs - 6 * 24 * 3600 * 1000);
          draftEndMs = ceilToEndOfMinuteMs(nowMs);
        }
        hasUncommittedCustomDraft = false;
        syncRangePickers();
        onSelectTimeRange('custom', {
          customStartMs: draftStartMs,
          customEndMs: draftEndMs,
        });
        return;
      }
      hasUncommittedCustomDraft = false;
      onSelectTimeRange(rangeKey);
      return;
    }
    const curIdx = currentTimeRanges.indexOf(rangeKey);
    if (curIdx >= 0 && targetBtn) {
      onClickTimeRange?.(curIdx, rangeKey, targetBtn);
    }
  }

  function startTimeChipDrag(e, rangeKey) {
    if (!isEditable || !previewTimeListEl || (e && e.button != null && e.button !== 0)) return;
    e?.stopPropagation?.();
    const startIdx = currentTimeRanges.indexOf(rangeKey);
    if (startIdx < 0 || currentTimeRanges.length <= 1) return;
    e?.preventDefault?.();
    if (activeTimeDrag) teardownTimeDrag({ revert: false, flushPending: true });
    timeSettle.clear();

    const startKeys = [...currentTimeRanges];
    const count = startKeys.length;
    const chipEls = previewTimeChipEls.slice(0, count);
    if (chipEls.length !== count) return;
    const draggedEl = chipEls[startIdx];

    let workingKeys = [...startKeys];
    let targetIdx = startIdx;
    let origRects = [];
    let stripRect = { left: 0, top: 0, width: 260, height: 26, right: 260, bottom: 26 };
    let hasStripRect = false;
    let isWrapped = false;
    let gapX = 2;
    let gapY = 2;
    let linearMetrics = [];
    let wrappedCandidates = [];
    let lastMainX = 0;
    let lastMainY = 0;

    function applyChipLayout(nextTargetIdx) {
      if (!isWrapped) {
        const layout = computeLinearPermutationLayout(linearMetrics, gapX, startIdx, nextTargetIdx);
        for (let orig = 0; orig < count; orig += 1) {
          if (orig === startIdx) continue;
          setTranslate3d(chipEls[orig], layout.targetStartByOrig[orig] - linearMetrics[orig].start, 0);
        }
        return;
      }
      const posByOrig = wrappedCandidates[nextTargetIdx];
      if (!posByOrig) return;
      for (let orig = 0; orig < count; orig += 1) {
        if (orig === startIdx) continue;
        setTranslate3d(
          chipEls[orig],
          posByOrig[orig].left - origRects[orig].left,
          posByOrig[orig].top - origRects[orig].top
        );
      }
    }

    const session = startPointerDragSession(e, {
      threshold: 4,
      onStart: () => {
        origRects = [];
        for (let i = 0; i < count; i += 1) {
          const r = chipEls[i]?.getBoundingClientRect?.();
          const ok = Boolean(
            r && Number.isFinite(r.width) && r.width > 0 && Number.isFinite(r.height) && r.height > 0
          );
          const width = ok ? r.width : 42;
          const height = ok ? r.height : 22;
          const left = ok ? r.left : i * 44;
          const top = ok ? r.top : 0;
          origRects.push({
            left,
            top,
            width,
            height,
            right: left + width,
            bottom: top + height,
            centerX: left + width * 0.5,
            centerY: top + height * 0.5,
          });
        }
        isWrapped = origRects.some((r) => Math.abs(r.top - origRects[0].top) > 10);

        let gxSum = 0;
        let gxN = 0;
        let gyMin = Infinity;
        for (let i = 0; i < count - 1; i += 1) {
          const a = origRects[i];
          const b = origRects[i + 1];
          if (Math.abs(a.top - b.top) <= 6) {
            const g = b.left - a.right;
            if (Number.isFinite(g) && g >= 0) {
              gxSum += g;
              gxN += 1;
            }
          } else if (b.top >= a.bottom - 1) {
            const gy = b.top - a.bottom;
            if (gy >= 0 && gy < gyMin) gyMin = gy;
          }
        }
        gapX = gxN > 0 ? gxSum / gxN : 2;
        gapY = Number.isFinite(gyMin) && gyMin < 24 ? gyMin : 2;

        linearMetrics = origRects.map((r) => ({
          start: r.left,
          size: r.width,
          end: r.right,
          center: r.centerX,
        }));

        const sr = previewTimeListEl?.getBoundingClientRect?.();
        hasStripRect = Boolean(
          sr && Number.isFinite(sr.width) && sr.width > 0 && Number.isFinite(sr.height) && sr.height > 0
        );
        if (hasStripRect) {
          stripRect = {
            left: sr.left,
            top: sr.top,
            width: sr.width,
            height: sr.height,
            right: sr.left + sr.width,
            bottom: sr.top + sr.height,
          };
        } else {
          const minL = Math.min(...origRects.map((r) => r.left));
          const minT = Math.min(...origRects.map((r) => r.top));
          const maxR = Math.max(...origRects.map((r) => r.right));
          const maxB = Math.max(...origRects.map((r) => r.bottom));
          stripRect = {
            left: minL,
            top: minT,
            width: Math.max(80, maxR - minL),
            height: Math.max(22, maxB - minT),
            right: maxR,
            bottom: maxB,
          };
        }

        if (isWrapped) {
          const origIndices = Array.from({ length: count }, (_, idx) => idx);
          wrappedCandidates = [];
          for (let cand = 0; cand < count; cand += 1) {
            const perm = buildReorderedItems(origIndices, startIdx, cand);
            wrappedCandidates.push(
              computeWrappedChipPositions(origRects, perm, stripRect, gapX, gapY)
            );
          }
        }

        onDragStart?.();
        patchClasses(previewTimeListEl, { 'is-dragging-slots': true });
        patchClasses(standaloneToolbarPanel, { 'is-dragging-modules': true });
        patchClasses(modulesHostEl, { 'is-dragging-modules': true });
        for (let k = 0; k < count; k += 1) {
          patchClasses(chipEls[k], {
            'is-slot-dragging': k === startIdx,
            'is-slot-drag-sibling': k !== startIdx,
          });
        }
        applyChipLayout(targetIdx);
      },
      onMove: ({ clientX, clientY, startX, startY }) => {
        const sr = hasStripRect ? previewTimeListEl?.getBoundingClientRect?.() : null;
        const rawX = clientX - startX - (sr && sr.width > 0 ? sr.left - stripRect.left : 0);
        const rawY = clientY - startY - (sr && sr.height > 0 ? sr.top - stripRect.top : 0);
        const origR = origRects[startIdx];

        const clampedX = applyRubberBand(
          rawX,
          stripRect.left - origR.left,
          stripRect.right - origR.right,
          14,
          0.25
        );
        const clampedY = isWrapped
          ? applyRubberBand(
              rawY,
              stripRect.top - origR.top,
              stripRect.bottom - origR.bottom,
              12,
              0.25
            )
          : rawY === 0
            ? 0
            : Math.sign(rawY) * Math.min(4, Math.abs(rawY) * 0.14);

        lastMainX = clampedX;
        lastMainY = clampedY;
        setTranslate3d(draggedEl, clampedX, clampedY, ' scale(1.03)');

        let nextTarget = targetIdx;
        if (!isWrapped) {
          nextTarget = hitTestLinearCenter(linearMetrics, startIdx, rawX);
        } else {
          const cx = origR.centerX + rawX;
          const cy = origR.centerY + rawY;
          let bestScore = Infinity;
          for (let cand = 0; cand < wrappedCandidates.length; cand += 1) {
            const p = wrappedCandidates[cand][startIdx];
            const dist = Math.hypot(cx - p.centerX, cy - p.centerY);
            const score = cand === targetIdx ? dist - 5 : dist;
            if (score < bestScore) {
              bestScore = score;
              nextTarget = cand;
            }
          }
        }

        if (nextTarget !== targetIdx) {
          targetIdx = nextTarget;
          workingKeys = buildReorderedItems(startKeys, startIdx, targetIdx);
          applyChipLayout(targetIdx);
          onPreviewTimeRanges?.([...workingKeys]);
        }
      },
      onEnd: ({ moved, cancelled }) => {
        if (cancelled) {
          teardownTimeDrag({ revert: true, flushPending: true });
          return;
        }
        const shouldEmitClick =
          !moved &&
          (typeof onSelectTimeRange === 'function' || typeof onClickTimeRange === 'function');
        if (moved || shouldEmitClick) {
          timeClickSuppressor.arm();
        }
        const finalItems = [...workingKeys];
        const changed = moved && !areSlotListsEqual(startKeys, finalItems);
        let targetOffsetX = 0;
        let targetOffsetY = 0;
        if (moved) {
          if (!isWrapped && linearMetrics.length === count) {
            targetOffsetX =
              computeLinearPermutationLayout(linearMetrics, gapX, startIdx, targetIdx)
                .targetStartByOrig[startIdx] - linearMetrics[startIdx].start;
          } else if (isWrapped && wrappedCandidates[targetIdx]?.[startIdx]) {
            targetOffsetX = wrappedCandidates[targetIdx][startIdx].left - origRects[startIdx].left;
            targetOffsetY = wrappedCandidates[targetIdx][startIdx].top - origRects[startIdx].top;
          }
        }
        const residualX = moved ? lastMainX - targetOffsetX : 0;
        const residualY = moved ? lastMainY - targetOffsetY : 0;

        teardownTimeDrag({ revert: false, flushPending: !changed });
        if (changed) {
          pendingRenderArgs = null;
          currentTimeRanges = [...finalItems];
          renderPreviewTimeStrip(latestRangeKey, latestEffectiveCfgs, { snapGlider: true });
          onReorderTimeRanges?.(finalItems);
        } else if (shouldEmitClick) {
          const targetBtn = previewTimeChipEls.find(
            (el) => el.getAttribute?.('data-time-range') === rangeKey
          );
          handlePreviewTimeChipClick(rangeKey, targetBtn);
        }
        if (moved) {
          const settledEl = previewTimeChipEls.find(
            (el) => el.getAttribute?.('data-time-range') === rangeKey
          );
          if (settledEl) {
            timeSettle.trigger(settledEl, residualX, residualY);
          }
        }
      },
    });
    activeTimeDrag = {
      startKeys,
      getWorkingKeys: () => workingKeys,
      session,
    };
  }

  function createPreviewTimeChip() {
    const state = { key: '' };
    const btn = h('button', {
      type: 'button',
      className: 'seg-btn is-canvas-sub-editable cons-preview-time-chip',
      'data-sub-part': 'timeRange',
      onPointerdown: (e) => startTimeChipDrag(e, state.key),
      onClick: (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        if (timeClickSuppressor.consume()) return;
        handlePreviewTimeChipClick(state.key, btn);
      },
      onContextmenu: (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        const idx = currentTimeRanges.indexOf(state.key);
        if (idx >= 0) onClickTimeRange?.(idx, state.key, btn);
      },
    });
    return { el: btn, refs: { btn, state } };
  }

  function renderPreviewTimeStrip(activeRangeKey, effectiveCfgs, { snapGlider = false } = {}) {
    if (!isEditable || !previewTimeListEl) return;
    const opts = getConsumptionTimeRangeOptions(currentTimeRanges);
    const activeVal = currentTimeRanges.includes(activeRangeKey)
      ? activeRangeKey
      : currentTimeRanges[0] || 'today';
    patchAttr(previewTimeListEl, 'aria-label', t('cons.rangeAria'));
    patchClasses(previewTimeListEl, {
      'is-slots-reorderable': currentTimeRanges.length > 1,
      'is-slots-clickable': true,
    });

    const validKeys = new Set(opts.map((o) => String(o.value)));
    for (const [key, entry] of previewTimeChipMap.entries()) {
      if (!validKeys.has(key)) {
        if (entry.el.parentNode === previewTimeListEl) {
          previewTimeListEl.removeChild(entry.el);
        }
        previewTimeChipMap.delete(key);
      }
    }

    previewTimeChipEls = [];
    let nextActiveBtn = null;
    for (let i = 0; i < opts.length; i += 1) {
      const o = opts[i];
      const key = String(o.value);
      let entry = previewTimeChipMap.get(key);
      if (!entry) {
        entry = createPreviewTimeChip();
        previewTimeChipMap.set(key, entry);
      }
      const isActive = o.value === activeVal;
      entry.refs.state.key = o.value;
      patchAttr(entry.refs.btn, 'data-time-range', o.value);
      patchAttr(entry.refs.btn, 'data-seg-value', o.value);
      patchText(entry.refs.btn, o.label);
      patchClasses(entry.refs.btn, { 'is-active': isActive });
      patchAttr(entry.refs.btn, 'aria-pressed', isActive ? 'true' : 'false');
      patchAttr(entry.refs.btn, 'title', t('settings.str.consTimeRangeChipHint'));
      previewTimeChipEls.push(entry.el);
      if (isActive) {
        nextActiveBtn = entry.el;
      }
    }

    if (previewTimeGliderEl && previewTimeListEl.firstChild !== previewTimeGliderEl) {
      previewTimeListEl.insertBefore(previewTimeGliderEl, previewTimeListEl.firstChild);
    }
    for (let i = 0; i < previewTimeChipEls.length; i += 1) {
      const targetNode = previewTimeChipEls[i];
      const currentAtSlot = previewTimeListEl.children[i + 1] || null;
      if (currentAtSlot !== targetNode) {
        previewTimeListEl.insertBefore(targetNode, currentAtSlot);
      }
    }
    previewTimeGlider?.setActiveButton(nextActiveBtn || previewTimeChipEls[0] || null, {
      snap: snapGlider,
    });
    if (previewTimeAddBtn) {
      const canAdd = currentTimeRanges.length < CONSUMPTION_TIME_RANGE_KEYS.length;
      patchAttr(previewTimeAddBtn, 'hidden', !canAdd);
      patchAttr(previewTimeAddBtn, 'title', t('settings.str.consAddTimeRangeTitle'));
      patchAttr(previewTimeAddBtn, 'aria-label', t('settings.str.consAddTimeRangeTitle'));
    }
    if (toolbarRestoreBarEl) {
      const tbCfg = effectiveCfgs?.toolbar || {};
      const hiddenItems = [];
      if (tbCfg.showDateSpan === false) {
        hiddenItems.push({ key: 'showDateSpan', label: t('settings.str.consToolbarDateSpan') });
      }
      if (tbCfg.showExport === false) {
        hiddenItems.push({ key: 'showExport', label: t('settings.str.consToolbarExport') });
      }
      for (const rk of CONSUMPTION_TIME_RANGE_KEYS) {
        if (!currentTimeRanges.includes(rk)) {
          hiddenItems.push({
            key: `timeRange:${rk}`,
            label: t(CONSUMPTION_TIME_RANGE_LABEL_KEYS[rk] || 'cons.rangeAll'),
            extra: { rangeKey: rk },
          });
        }
      }
      syncCanvasSubRestoreBar(toolbarRestoreBarEl, hiddenItems, (restoreKey, extra) => {
        onRestoreSubElement?.('toolbar', restoreKey, extra);
      });
    }
  }

  function mountModulesInOrder(moduleKeys) {
    const normalized = normalizeConsumptionModules(moduleKeys);
    currentModules = normalized;

    // 1. Place toolbar: hidden when 0 modules; embedded in overview when overview is first; otherwise standalone top bar.
    let toolbarReparented = false;
    if (normalized.length === 0) {
      patchAttr(standaloneToolbarPanel, 'hidden', true);
      patchAttr(overviewToolbarSlotEl, 'hidden', true);
    } else if (normalized[0] === 'overview') {
      if (toolbarGroupEl.parentNode !== overviewToolbarSlotEl) {
        overviewToolbarSlotEl.appendChild(toolbarGroupEl);
        toolbarReparented = true;
      }
      patchAttr(standaloneToolbarPanel, 'hidden', true);
      patchAttr(overviewToolbarSlotEl, 'hidden', false);
    } else {
      if (toolbarGroupEl.parentNode !== standaloneToolbarPanel) {
        standaloneToolbarPanel.insertBefore(toolbarGroupEl, standaloneToolbarMenuBtn || null);
        toolbarReparented = true;
      }
      patchAttr(standaloneToolbarPanel, 'hidden', false);
      patchAttr(overviewToolbarSlotEl, 'hidden', true);
    }
    if (toolbarReparented) {
      previewTimeGlider?.sync({ snap: true });
      timeFilterSwitch?.refs?.refreshGlider?.();
    }

    // 2. Reconcile mounted panels in exact configured order; detach hidden ones so CSS spacing stays exact.
    const desiredSet = new Set(normalized);
    for (const [key, panelEl] of Object.entries(panelByKey)) {
      if (!desiredSet.has(key) && panelEl.parentNode === modulesHostEl) {
        modulesHostEl.removeChild(panelEl);
      }
    }
    for (let i = 0; i < normalized.length; i += 1) {
      const panelEl = panelByKey[normalized[i]];
      if (!panelEl) continue;
      if (modulesHostEl.children[i] !== panelEl) {
        modulesHostEl.insertBefore(panelEl, modulesHostEl.children[i] || null);
      }
    }

    // 3. Sync preview edit affordances
    if (isEditable) {
      const canDrag = hasModuleReorder && normalized.length > 1;
      patchClasses(modulesHostEl, {
        'is-modules-reorderable': canDrag,
        'is-modules-clickable': hasModuleMenu,
      });
      const hint = canDrag
        ? t('settings.str.moduleEditHint')
        : hasModuleMenu
          ? t('settings.str.canvasClickSwitchHint')
          : null;
      for (const key of normalized) {
        const panelEl = panelByKey[key];
        if (!panelEl) continue;
        patchClasses(panelEl, {
          'is-reorderable-module': canDrag,
          'is-clickable-module': hasModuleMenu,
          'has-preview-module-menu': hasModuleMenu,
        });
        patchAttr(panelEl, 'title', hint);
      }
    }
  }

  const consumptionViewModel = createConsumptionViewModel();
  let latestRangeKey = initialRange;
  let latestEffectiveCfgs = resolveEffectiveConsumptionModuleConfigs({});
  mountModulesInOrder(currentModules);

  function render({
    slice,
    cons,
    preset = null,
    acct = {},
    rangeInfo = {},
    activePoolFilter = 'all',
    dateSpan = '-- ~ --',
    currentMonthIdx = new Date().getMonth(),
    monthlyYear = new Date().getFullYear(),
    settings = null,
    exportVisible = true,
  }) {
    if (activeModuleDrag || activeTimeDrag) {
      pendingRenderArgs = arguments[0];
      return;
    }
    const safeSettings = settings || slice?.settings || {};
    const moduleKeys = normalizeConsumptionModules(safeSettings.consumptionModules);
    const overviewMetricKeys = normalizeConsumptionOverviewMetrics(
      safeSettings.consumptionOverviewMetrics
    );
    const timeRanges = normalizeConsumptionTimeRanges(safeSettings.consumptionTimeRanges);
    const effectiveCfgs = resolveEffectiveConsumptionModuleConfigs(safeSettings);
    latestEffectiveCfgs = effectiveCfgs;
    currentTimeRanges = timeRanges;
    latestRangeKey = slice?.range || initialRange;

    mountModulesInOrder(moduleKeys);
    if (moduleKeys.length === 0) {
      hideBreakdownPopover();
      modelCongestionCard.refs.hideTooltip();
      return;
    }
    const activeModuleSet = new Set(moduleKeys);
    const isOverviewEmbedded = moduleKeys[0] === 'overview';

    // --- 0. Toolbar sync ---
    const tbCfg = effectiveCfgs.toolbar;
    patchAttr(dateSpanBadge, 'hidden', tbCfg.showDateSpan === false);
    patchText(dateSpanBadge, dateSpan);
    patchAttr(
      dateSpanBadge,
      'title',
      slice.range === 'cycle'
        ? formatCycleMinuteSpanTip(
            rangeInfo.startMs,
            rangeInfo.endMs,
            Boolean(rangeInfo.isFallbackWeek)
          )
        : null
    );
    if (isEditable) {
      if (previewExportBtn) {
        patchAttr(previewExportBtn, 'hidden', tbCfg.showExport === false);
      }
      patchAttr(customRangeBar, 'hidden', slice.range !== 'custom');
      if (!hasUncommittedCustomDraft && slice.customStartMs > 0 && slice.customEndMs > 0) {
        draftStartMs = slice.customStartMs;
        draftEndMs = slice.customEndMs;
        syncRangePickers();
      }
      const isCustomWeeklyMode =
        slice.weeklyLimitMode === 'custom_tokens' || slice.weeklyLimitMode === 'custom_cost';
      const cyclePoolOptions =
        slice.range === 'cycle'
          ? buildCyclePoolSelectOptions(slice.quotaPools, isCustomWeeklyMode)
          : [];
      const showCyclePoolSelect = slice.range === 'cycle' && cyclePoolOptions.length > 2;
      if (!showCyclePoolSelect) {
        cyclePoolSelect.close?.();
        patchAttr(cyclePoolSelect.el, 'hidden', true);
      } else {
        cyclePoolSelect.setProps({
          modelValue: activePoolFilter,
          options: cyclePoolOptions,
        });
        patchAttr(cyclePoolSelect.el, 'hidden', false);
      }
      renderPreviewTimeStrip(slice.range, effectiveCfgs);
    } else {
      const rangeOpts = getConsumptionTimeRangeOptions(timeRanges);
      const safeRangeVal = timeRanges.includes(slice.range)
        ? slice.range
        : timeRanges[0] || 'today';
      timeFilterSwitch?.setProps({
        ariaLabel: t('cons.rangeAria'),
        modelValue: safeRangeVal,
        options: rangeOpts,
      });
      patchAttr(customRangeBar, 'hidden', slice.range !== 'custom');
      if (!hasUncommittedCustomDraft) {
        draftStartMs = slice.customStartMs;
        draftEndMs = slice.customEndMs;
        syncRangePickers();
      }
      const isCustomWeeklyMode =
        slice.weeklyLimitMode === 'custom_tokens' || slice.weeklyLimitMode === 'custom_cost';
      const cyclePoolOptions =
        slice.range === 'cycle'
          ? buildCyclePoolSelectOptions(slice.quotaPools, isCustomWeeklyMode)
          : [];
      const showCyclePoolSelect = slice.range === 'cycle' && cyclePoolOptions.length > 2;
      if (!showCyclePoolSelect) {
        cyclePoolSelect.close?.();
        patchAttr(cyclePoolSelect.el, 'hidden', true);
      } else {
        cyclePoolSelect.setProps({
          modelValue: activePoolFilter,
          options: cyclePoolOptions,
        });
        patchAttr(cyclePoolSelect.el, 'hidden', false);
      }
      if (exportMenuEl) {
        patchAttr(exportMenuEl, 'hidden', tbCfg.showExport === false || !exportVisible);
      }
    }

    const locale = i18nStore.getState().locale;
    const overviewStats =
      activeModuleSet.has('overview') || activeModuleSet.has('ranking')
        ? computeConsumptionOverviewStats(acct, slice.modelBreakdown)
        : null;

    // --- 1. Overview Module ---
    if (activeModuleSet.has('overview')) {
      const ovCfg = effectiveCfgs.overview;
      const showStandaloneHead = !isOverviewEmbedded && ovCfg.showHeader !== false;
      patchAttr(overviewStandaloneHeaderEl, 'hidden', !showStandaloneHead);
      patchText(overviewStandaloneTitleText, t('cons.overviewTitle'));
      patchClasses(overviewPanel, {
        'is-headerless': !isOverviewEmbedded && !showStandaloneHead,
      });
      overviewMatrix.update({
        metricKeys: overviewMetricKeys,
        stats: overviewStats,
        settings: safeSettings,
        displayCurrency: slice.displayCurrency || 'auto',
        fxStatus: slice.fxStatus || null,
        locale,
      });
      patchAttr(overviewSegBar.el, 'hidden', ovCfg.showSegBar === false);
      if (ovCfg.showSegBar !== false) {
        overviewSegBar.update({
          inputTokens: overviewStats.inputTokens,
          cacheReadTokens: overviewStats.cacheTokens,
          responseTokens: overviewStats.responseTokens,
          thinkingTokens: overviewStats.thinkingTokens,
        });
      }
      if (overviewRestoreBarEl) {
        const hiddenItems = [];
        if (!isOverviewEmbedded && ovCfg.showHeader === false) {
          hiddenItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
        }
        if (ovCfg.showSegBar === false) {
          hiddenItems.push({ key: 'showSegBar', label: t('settings.str.consSegBar') });
        }
        syncCanvasSubRestoreBar(overviewRestoreBarEl, hiddenItems, (restoreKey, extra) => {
          onRestoreSubElement?.('overview', restoreKey, extra);
        });
      }
    }

    const needViewModel =
      activeModuleSet.has('trend') ||
      activeModuleSet.has('ranking') ||
      activeModuleSet.has('congestion') ||
      activeModuleSet.has('sources') ||
      activeModuleSet.has('monthly');

    const model = needViewModel
      ? consumptionViewModel.prepare(
          slice,
          cons,
          ranking.getSelection().modelsSortBy,
          locale,
          activeModuleSet
        )
      : null;

    const rangeBadgeText =
      slice.range === 'cycle'
        ? `${rangeInfo.isFallbackWeek || slice.weeklyLimitMode === 'custom_tokens' || slice.weeklyLimitMode === 'custom_cost' ? t('cons.cycleFallbackWeek') : t('cons.currentCycle')}${
            activePoolFilter && activePoolFilter !== 'all'
              ? ` · ${formatQuotaPoolLabel(rangeInfo.poolLabel || activePoolFilter)}`
              : ''
          }`
        : preview || getEffectiveLocale() !== 'zh-CN'
          ? getConsumptionTimeRangeOptions().find((o) => o.value === slice.range)?.label ||
            t('cons.allTime')
          : preset?.label || rangeInfo.label || t('cons.allTime');

    // --- 2. Trend Module ---
    if (activeModuleSet.has('trend') && model) {
      const trCfg = effectiveCfgs.trend;
      const cfgDefaultHm = trCfg.defaultHeatmapMode || 'day';
      if (cfgDefaultHm !== lastAppliedDefaultHeatmapMode) {
        lastAppliedDefaultHeatmapMode = cfgDefaultHm;
        heatmapViewMode = cfgDefaultHm;
        heatmapModeSwitch.setValue(heatmapViewMode);
      }
      const forceLine = trCfg.heatmapThresholdMode === 'line';
      const showHeader = trCfg.showHeader !== false;
      const showTitle = trCfg.showTitle !== false;
      const showRangeBadge = trCfg.showRangeBadge !== false;
      const showHint = trCfg.showHint !== false;
      patchAttr(trendHeaderEl, 'hidden', !showHeader);
      patchClasses(trendPanel, { 'is-headerless': !showHeader });
      patchAttr(trendTitleSpan, 'hidden', !showTitle);
      patchText(trendTitleSpan, t('cons.trendTitle'));
      patchAttr(trendRangeBadge, 'hidden', !showRangeBadge);
      patchText(trendRangeBadge, rangeBadgeText);

      const { rawTrendSeries, trendMergedByIdx, modelColorMap } = model;
      const firstTrendSlot = rawTrendSeries[0] || null;
      const isMinuteTrend = firstTrendSlot?.granularity === 'minute';
      const isHourlyTrend =
        !isMinuteTrend &&
        (firstTrendSlot?.granularity === 'hour' || (firstTrendSlot?.label || '').includes(':'));
      const isHeatmapTrend =
        !forceLine &&
        !isMinuteTrend &&
        !isHourlyTrend &&
        rawTrendSeries.length > HEATMAP_DAYS_THRESHOLD;
      patchAttr(trendGranularityHint, 'hidden', !showHint || isHeatmapTrend);
      patchAttr(heatmapModeSwitch.el, 'hidden', !isHeatmapTrend);
      if (!isHeatmapTrend) {
        patchText(
          trendGranularityHint,
          isMinuteTrend
            ? t('cons.trendPointsHintMinute', {
                minutes: Math.max(1, Number(firstTrendSlot?.stepMinutes) || 5),
                points: rawTrendSeries.length || 0,
              })
            : isHourlyTrend
              ? t('cons.trendPointsHintHourly', { points: rawTrendSeries.length || 0 })
              : t('cons.trendPointsHintDaily', { points: rawTrendSeries.length || 0 })
        );
      } else {
        heatmapModeSwitch.setValue(heatmapViewMode);
      }
      const buildTrendModelSegments = (mergedSlotModels) =>
        partitionModelSegments(mergedSlotModels, modelColorMap, {
          maxMain: 5,
          minSharePct: 1.5,
        });
      const enrichedTrendSeries = rawTrendSeries.map((slot, idx) => {
        const mergedSlotModels = trendMergedByIdx[idx];
        if (!mergedSlotModels || mergedSlotModels.length === 0) return slot;
        return {
          ...slot,
          mergedModels: mergedSlotModels,
          modelSegments: buildTrendModelSegments(mergedSlotModels),
        };
      });
      trendChart.update(enrichedTrendSeries, {
        heatmapMode: heatmapViewMode,
        buildModelSegments: buildTrendModelSegments,
        forceLine,
      });

      if (trendRestoreBarEl) {
        const hiddenItems = [];
        if (!showHeader) hiddenItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
        if (showHeader && !showTitle) hiddenItems.push({ key: 'showTitle', label: t('settings.str.subTitle') });
        if (showHeader && !showRangeBadge) hiddenItems.push({ key: 'showRangeBadge', label: t('settings.str.consRangeBadge') });
        if (showHeader && !showHint) hiddenItems.push({ key: 'showHint', label: t('settings.str.consTrendHint') });
        syncCanvasSubRestoreBar(trendRestoreBarEl, hiddenItems, (restoreKey, extra) => {
          onRestoreSubElement?.('trend', restoreKey, extra);
        });
      }
    }

    // --- 3. Ranking Module ---
    if (activeModuleSet.has('ranking') && model) {
      ranking.render(model, {
        slice,
        activePoolFilter,
        totalTokens: overviewStats.totalTokens,
        costUsd: overviewStats.costUsd,
        config: effectiveCfgs.ranking,
      });
    } else {
      onInitialDraw?.();
    }

    // --- 4. Congestion Radar Module ---
    if (activeModuleSet.has('congestion') && model) {
      modelCongestionCard.refs.update({
        modelCongestion: cons.modelCongestion || [],
        displaySettings: model.displaySettings,
        rangeLabel: rangeBadgeText,
        dateSpan,
        config: effectiveCfgs.congestion,
      });
    } else {
      modelCongestionCard.refs.hideTooltip();
    }

    // --- 5 & 6. Sources & Monthly Modules ---
    if ((activeModuleSet.has('sources') || activeModuleSet.has('monthly')) && model) {
      breakdown.render(model, {
        monthlyYear,
        currentMonthIdx,
        sourcesConfig: effectiveCfgs.sources,
        monthlyConfig: effectiveCfgs.monthly,
        skipSources: !activeModuleSet.has('sources'),
        skipMonthly: !activeModuleSet.has('monthly'),
      });
    }

    // --- 7. Safety Monitor Module ---
    if (activeModuleSet.has('safety') && (preview || slice.isRemote !== true)) {
      safetyMonitorCard.refs.update({
        enabled: true,
        safetyMonitor: slice.safetyMonitor || null,
        safetyRange: cons.safetyRange || null,
        rangeKey: rangeInfo.key || slice.range || '',
        rangeLabel: rangeInfo.label || '',
        dateSpan,
        config: effectiveCfgs.safety,
      });
    } else {
      safetyMonitorCard.refs.update({
        enabled: false,
        safetyMonitor: null,
        safetyRange: null,
        config: effectiveCfgs.safety,
      });
    }
  }

  function syncToolbarImmediate(slice) {
    if (!slice || isEditable) return;
    const safeSettings = slice.settings || {};
    const timeRanges = normalizeConsumptionTimeRanges(safeSettings.consumptionTimeRanges);
    currentTimeRanges = timeRanges;
    latestRangeKey = slice.range || initialRange;
    const safeRangeVal = timeRanges.includes(slice.range) ? slice.range : timeRanges[0] || 'today';
    timeFilterSwitch?.setProps({
      ariaLabel: t('cons.rangeAria'),
      modelValue: safeRangeVal,
      options: getConsumptionTimeRangeOptions(timeRanges),
    });
    patchAttr(customRangeBar, 'hidden', slice.range !== 'custom');
    if (!hasUncommittedCustomDraft) {
      draftStartMs = slice.customStartMs;
      draftEndMs = slice.customEndMs;
      syncRangePickers();
    }
    const isCustomWeeklyMode =
      slice.weeklyLimitMode === 'custom_tokens' || slice.weeklyLimitMode === 'custom_cost';
    const cyclePoolOptions =
      slice.range === 'cycle'
        ? buildCyclePoolSelectOptions(slice.quotaPools, isCustomWeeklyMode)
        : [];
    const activePoolFilter = slice.range === 'cycle' ? slice.cyclePool || 'all' : 'all';
    const showCyclePoolSelect = slice.range === 'cycle' && cyclePoolOptions.length > 2;
    if (!showCyclePoolSelect) {
      cyclePoolSelect.close?.();
      patchAttr(cyclePoolSelect.el, 'hidden', true);
    } else {
      cyclePoolSelect.setProps({
        modelValue: activePoolFilter,
        options: cyclePoolOptions,
      });
      patchAttr(cyclePoolSelect.el, 'hidden', false);
    }
    return { cyclePoolOptions, activePoolFilter, showCyclePoolSelect };
  }

  function refreshLocale() {
    if (!isEditable) {
      timeFilterSwitch?.setProps({
        ariaLabel: t('cons.rangeAria'),
        options: getConsumptionTimeRangeOptions(currentTimeRanges),
      });
    } else {
      renderPreviewTimeStrip(latestRangeKey, latestEffectiveCfgs);
      const menuAria = t('settings.str.canvasModuleMenuAria');
      for (const btn of moduleMenuBtns.values()) {
        patchAttr(btn, 'aria-label', menuAria);
        patchAttr(btn, 'title', menuAria);
      }
      if (previewExportBtn) {
        patchAttr(previewExportBtn, 'aria-label', t('cons.exportMenuAria'));
      }
      if (standaloneToolbarMenuBtn) {
        patchAttr(standaloneToolbarMenuBtn, 'aria-label', menuAria);
        patchAttr(standaloneToolbarMenuBtn, 'title', menuAria);
      }
    }
    cyclePoolSelect.setProps({ ariaLabel: t('cons.cyclePoolAria') });
    patchText(applyCustomBtnLabel, t('cons.applyFilter'));
    patchText(rangeToSpan, t('cons.rangeTo'));
    patchText(overviewStandaloneTitleText, t('cons.overviewTitle'));
    patchText(trendTitleSpan, t('cons.trendTitle'));
    heatmapModeSwitch.setProps({
      ariaLabel: t('cons.hmModeAria'),
      modelValue: heatmapViewMode,
      options: getHeatmapModeOptions(),
    });
    ranking.refreshLocale();
    modelCongestionCard.refs.refreshLabels();
    breakdown.refreshLocale();
    safetyMonitorCard.refs.refreshLabels();
  }

  function hideOverlays() {
    hideBreakdownPopover();
    modelCongestionCard.refs.hideTooltip();
  }

  function destroy() {
    teardownActiveModuleDrag({ revert: false, flushPending: false });
    teardownTimeDrag({ revert: false, flushPending: false });
    moduleSettle.clear();
    timeSettle.clear();
    moduleClickSuppressor.clear();
    timeClickSuppressor.clear();
    for (const fn of modulePointerCleanups.values()) fn();
    modulePointerCleanups.clear();
    moduleMenuBtns.clear();
    overviewMatrix.destroy();
    breakdown.destroy();
    ranking.destroy();
    cyclePoolSelect.destroy();
    heatmapModeSwitch.destroy();
    trendChart.destroy?.();
    timeFilterSwitch?.destroy?.();
    previewTimeGlider?.destroy?.();
    previewTimeChipMap.clear();
    previewTimeChipEls = [];
    startPicker.destroy();
    endPicker.destroy();
    modelCongestionCard.destroy();
    safetyMonitorCard.destroy();
  }

  return {
    el: stackEl,
    modulesHostEl,
    breakdownPopoverEl,
    render,
    syncToolbarImmediate,
    refreshLocale,
    hideOverlays,
    getRankingSelection: () => ranking.getSelection(),
    destroy,
    refs: {
      timeFilterSwitch,
      cyclePoolSelect,
      heatmapModeSwitch,
      trendChart,
      startPicker,
      endPicker,
      breakdownPopoverEl,
      modelCongestionCard,
      safetyMonitorCard,
      overviewPanel,
      trendPanel,
      rankingPanel,
      sourcesPanel,
      monthlyPanel,
      standaloneToolbarPanel,
    },
  };
}
