/**
 * @fileoverview View 2: ConsumptionView (全景消耗统计视图).
 * 采用 5 段式分析布局展示指定时间窗口内的全量 Token 与费用消耗：
 * 1. 用量概览：支持预设时间段与自定义区间筛选，通过 3+3 组合矩阵展示总 Token/调用次数、
 *    USD/CNY 预估费用、缓存命中率与命中量、新输入/缓存读取（含节省费用）/输出细分占比，以及底部 4 段比例条 (`FourSegmentBar`)。
 * 2. 历史趋势：基于 `TrendAreaChart` 渲染纯 SVG 三次贝塞尔平滑曲线面积图、峰值气泡、对齐多刻度时间轴与悬停详情浮层。
 * 3. 热门模型：按 Token 总量降序展示各模型的消耗占比徽章、4 段构成条及输入/缓存/输出/思考/调用明细。
 * 4. 数据来源：按调用来源聚合展示 Token 构成、占比与费用明细。
 * 5. 按月细分：12 个月垂直 4 段堆叠柱状图，直观对比全年各月费用、Token 总量与缓存/思考结构。
 */

import { createConsumptionViewModel, floorToStartOfMinuteMs, ceilToEndOfMinuteMs, buildCyclePoolSelectOptions, formatCycleMinuteSpanTip } from '../features/consumption/consumptionViewModel.js';
import { createConsumptionRankingPanel } from '../features/consumption/ConsumptionRankingPanel.js';
import { createConsumptionBreakdownPanel } from '../features/consumption/ConsumptionBreakdownPanel.js';
import { defineComponent } from '../core/component.js';
import { h, patchAttr, patchText } from '../core/domPatch.js';

import { formatDateSpanBadge, formatFxRateCaption, formatPctNumber, formatQuotaPoolLabel, formatSecondaryCostApprox, formatTokensPrecise, formatUsd, getEffectiveTokenUnitSig } from '../core/formatters.js';
import {
  buildModelDisplaySettingsSig,
  normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix,
  normalizeModelHideVendorPrefix,
  normalizeModelPlaceholderCodeMode,
  normalizeTokenUnitMode,
} from '../../shared/settings-normalization.mjs';
import { normalizeDisplayCurrency } from '../../shared/currency-catalog.mjs';
import { scaleBucketsExact } from '../../shared/telemetry-display-rules.mjs';
import { buildConsumptionExportBaseName, buildConsumptionMarkdownReport, buildConsumptionXlsx } from '../reports/consumptionReport.js';
import { sanitizeExportFilename } from '../reports/exportCommon.js';
import {
  copyTextWithFeedback,
  exportBinaryFileWithFeedback,
} from '../core/fileExportClient.js';
import { getEffectiveLocale, i18nStore, t } from '../i18n/index.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { ActionMenu } from '../components/ui/ActionMenu.js';
import { ShareRecapModal } from '../components/modals/ShareRecapModal.js';
import { getDefaultCtxInspectorAgentId } from '../domain/telemetrySelectors.js';
import {
  prefetchConsumptionPresets,
  selectConsumptionCyclePool,
  selectConsumptionTimeRange,
  selectConversation,
} from '../store/telemetryActions.js';
import { telemetryStore } from '../store/telemetryState.js';
import { getVisibleMonitorView, uiStore } from '../store/uiStore.js';
import {
  createTrendAreaChart,
  HEATMAP_DAYS_THRESHOLD,
} from '../components/charts/TrendAreaChart.js';
import { CustomDateTimePicker } from '../components/ui/CustomDateTimePicker.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { CustomSelect } from '../components/ui/CustomSelect.js';
import { createFourSegmentBar } from '../components/ui/FourSegmentBar.js';

import { SegmentedControl } from '../components/ui/SegmentedControl.js';
import { partitionModelSegments } from '../components/widgets/ConsumptionBreakdownRows.js';
import { ModelCongestionCard } from '../components/widgets/ModelCongestionCard.js';
import { SafetyMonitorCard } from '../components/widgets/SafetyMonitorCard.js';

/** 消耗统计顶栏支持的时间范围预设项 */
function getConsumptionTimeRangeOptions() {
  return [
    { value: 'cycle', label: t('cons.rangeCycle') },
    { value: 'today', label: t('cons.rangeToday') },
    { value: '24h', label: t('cons.range24h') },
    { value: '7d', label: t('cons.range7d') },
    { value: '14d', label: t('cons.range14d') },
    { value: '30d', label: t('cons.range30d') },
    { value: 'all', label: t('cons.rangeAll') },
    { value: 'custom', label: t('cons.rangeCustom') },
  ];
}

/** 热力图顶栏支持的四档聚合视图选项 */
function getHeatmapModeOptions() {
  return [
    { value: 'day', label: t('cons.hmModeDay') },
    { value: 'week', label: t('cons.hmModeWeek') },
    { value: 'month', label: t('cons.hmModeMonth') },
    { value: 'all', label: t('cons.hmModeAll') },
  ];
}

export const ConsumptionView = defineComponent({
  name: 'ConsumptionView',
  setup({ onCleanup }) {
    // --- 时间筛选栏：快速时间段分段控制器与自定义起止时间选择条 ---
    let draftStartMs = telemetryStore.getState().customStartMs;
    let draftEndMs = telemetryStore.getState().customEndMs;
    let hasUncommittedCustomDraft = false;
    let hasCommittedCustomRange = false;

    const timeFilterSwitch = SegmentedControl({
      ariaLabel: t('cons.rangeAria'),
      modelValue: telemetryStore.getState().selectedTimeRange,
      options: getConsumptionTimeRangeOptions(),
      onUpdateModelValue: (nextRange) => {
        if (nextRange === 'custom') {
          const st = telemetryStore.getState();
          if (!hasCommittedCustomRange && st.selectedTimeRange !== 'custom') {
            const nowMs = Date.now();
            draftStartMs = floorToStartOfMinuteMs(nowMs - 24 * 3600 * 1000);
            draftEndMs = ceilToEndOfMinuteMs(nowMs);
            hasUncommittedCustomDraft = false;
            syncRangePickers();
            selectConsumptionTimeRange('custom', {
              customStartMs: draftStartMs,
              customEndMs: draftEndMs,
            });
            return;
          }
          draftStartMs = st.customStartMs;
          draftEndMs = st.customEndMs;
          hasUncommittedCustomDraft = false;
          syncRangePickers();
        } else {
          hasUncommittedCustomDraft = false;
        }
        selectConsumptionTimeRange(nextRange);
      },
    });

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
          selectConsumptionTimeRange('custom', {
            customStartMs: minMs,
            customEndMs: maxMs,
          });
        },
      },
      [createSvgIcon('check', { size: 12 }), applyCustomBtnLabel]
    );

    const rangeToSpan = h('span', { className: 'text-muted', text: t('cons.rangeTo') });
    const customRangeBar = h(
      'div',
      {
        className: 'cons-custom-range-bar',
        hidden: true,
      },
      [
        startPicker.el,
        rangeToSpan,
        endPicker.el,
        applyCustomBtn,
      ]
    );

    // --- Section 1: 用量概览矩阵 (上层 3 列核心总量 + 下层 3 列新输入/缓存读取/输出拆分 + 底部 4 段比例条) ---
    const dateSpanBadge = h('span', { className: 'cons-badge text-mono', text: '-- ~ --' });
    const cyclePoolSelect = CustomSelect({
      className: 'cons-cycle-pool-select',
      modelValue: telemetryStore.getState().selectedCyclePool || 'all',
      options: buildCyclePoolSelectOptions([]),
      onUpdateModelValue: (nextPool) => {
        selectConsumptionCyclePool(nextPool || 'all');
      },
    });
    patchAttr(cyclePoolSelect.el, 'hidden', true);
    cyclePoolSelect.setProps({ ariaLabel: t('cons.cyclePoolAria') });
    const heroTotalTokens = h('strong', { className: 'cons-hero-num text-mono', text: '0' });
    const heroTotalCalls = h('span', { className: 'text-muted text-mono cons-matrix-text', text: t('cons.callsCount', { calls: 0 }) });
    const initialSecondaryCost = formatSecondaryCostApprox(0);
    const heroCostUsd = h('strong', { className: 'cons-hero-cost text-mono', text: '$0.00' });
    const heroCostCny = h('span', {
      className: 'text-muted text-mono cons-matrix-text',
      text: initialSecondaryCost,
      hidden: !initialSecondaryCost,
    });

    const cacheHitPctEl = h('strong', { className: 'cons-hero-cache text-mono', text: '0%' });
    const cacheTokensEl = h('span', { className: 'text-muted text-mono cons-matrix-text', text: t('cons.cacheHitTokens', { tokens: 0 }) });

    const inputSharePct = h('span', { className: 'text-muted text-mono cons-matrix-text', text: '0%' });
    const inputMainTokens = h('strong', { className: 'cons-hero-num text-mono', text: '0' });

    const cacheSharePct = h('span', { className: 'text-muted text-mono cons-matrix-text', text: '0%' });
    const cacheMainTokens = h('strong', { className: 'cons-hero-num text-mono', text: '0' });

    const outputSharePct = h('span', { className: 'text-muted text-mono cons-matrix-text', text: '0%' });
    const outputMainTokens = h('strong', { className: 'cons-hero-num text-mono', text: '0' });

    const overviewSegBar = createFourSegmentBar();
    const shareRecapModal = ShareRecapModal({
      getHomeContainer: () => rootEl,
    });
    const consExportMenu = ActionMenu({
      ariaLabel: t('cons.exportMenuAria'),
      className: 'cons-export-menu',
      items: [
        {
          key: 'share_card',
          icon: 'share-card',
          label: t('cons.exportShareCard'),
          title: t('cons.exportShareCardTip'),
          onSelect: () => {
            const cons = latestSlice?.consumption;
            if (!cons) return;
            const telSettings = telemetryStore.getState().telemetry?.settings;
            shareRecapModal.refs.open({
              mode: 'period_recap',
              accentKey: telSettings?.themeAccent || 'host',
              input: {
                consumption: cons,
                modelBreakdown: latestSlice?.modelBreakdown || [],
                rangeKey: latestSlice?.range || 'all',
                displaySettings: {
                  modelDisplayMode: latestSlice?.modelDisplayMode,
                  showUpstreamModel: latestSlice?.showUpstreamModel,
                },
                displayCurrency: latestSlice?.displayCurrency || 'auto',
                fxStatus: latestSlice?.fxStatus || null,
              },
            });
          },
        },
        {
          key: 'xlsx',
          icon: 'download',
          label: t('cons.exportXlsx'),
          title: t('cons.exportXlsxTip'),
          onSelect: () => {
            const cons = latestSlice?.consumption;
            if (!cons) return;
            const displaySettings = {
              modelDisplayMode: latestSlice?.modelDisplayMode,
              showUpstreamModel: latestSlice?.showUpstreamModel,
              modelHideVendorPrefix: latestSlice?.modelHideVendorPrefix,
              modelPlaceholderCodeMode: latestSlice?.modelPlaceholderCodeMode,
              modelHideEffortSuffix: latestSlice?.modelHideEffortSuffix,
            };
            const bytes = buildConsumptionXlsx(cons, latestSlice?.modelBreakdown || [], {
              displaySettings,
            });
            const baseName = buildConsumptionExportBaseName(
              cons,
              latestSlice?.range || 'all'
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
          label: t('cons.exportMd'),
          title: t('cons.exportMdTip'),
          onSelect: () => {
            const cons = latestSlice?.consumption;
            if (!cons) return;
            const displaySettings = {
              modelDisplayMode: latestSlice?.modelDisplayMode,
              showUpstreamModel: latestSlice?.showUpstreamModel,
              modelHideVendorPrefix: latestSlice?.modelHideVendorPrefix,
              modelPlaceholderCodeMode: latestSlice?.modelPlaceholderCodeMode,
              modelHideEffortSuffix: latestSlice?.modelHideEffortSuffix,
            };
            const md = buildConsumptionMarkdownReport(cons, latestSlice?.modelBreakdown || [], {
              displaySettings,
            });
            void copyTextWithFeedback(md, t('cons.exportMdDone'));
          },
        },
      ],
    });
    consExportMenu.refs.setHidden(true);
    const totalTokensLabel = h('span', { className: 'text-muted cons-matrix-text', text: t('cons.totalTokens') });
    const estCostLabel = h('span', { className: 'text-muted cons-matrix-text', text: t('cons.estCost') });
    const cacheHitRateLabel = h('span', { text: t('cons.cacheHitRate') });
    const newInputLabel = h('span', { text: t('cons.newInput') });
    const cacheReadLabel = h('span', { text: t('cons.cacheRead') });
    const outputUsageLabel = h('span', { text: t('cons.outputUsage') });

    const unifiedMatrixEl = h('div', { className: 'cons-box cons-unified-matrix' }, [
      h('div', { className: 'cons-split-3' }, [
        h('div', { className: 'cons-col' }, [
          totalTokensLabel,
          h('div', { className: 'cons-baseline' }, [heroTotalTokens, heroTotalCalls]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          estCostLabel,
          h('div', { className: 'cons-baseline' }, [heroCostUsd, heroCostCny]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          h('span', { className: 'legend-left cons-matrix-text' }, [
            h('span', { className: 'dot-swatch seg-cached' }),
            cacheHitRateLabel,
          ]),
          h('div', { className: 'cons-baseline' }, [cacheHitPctEl, cacheTokensEl]),
        ]),
      ]),
      h('div', { className: 'cons-split-3 cons-matrix-bottom' }, [
        h('div', { className: 'cons-col' }, [
          h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
            h('span', { className: 'dot-swatch seg-input' }),
            newInputLabel,
          ]),
          h('div', { className: 'cons-baseline' }, [inputMainTokens, inputSharePct]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
            h('span', { className: 'dot-swatch seg-cached' }),
            cacheReadLabel,
          ]),
          h('div', { className: 'cons-baseline' }, [cacheMainTokens, cacheSharePct]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
            h('span', { className: 'dot-swatch seg-output' }),
            outputUsageLabel,
          ]),
          h('div', { className: 'cons-baseline' }, [outputMainTokens, outputSharePct]),
        ]),
      ]),
    ]);

    const overviewPanel = h('section', { className: 'panel' }, [
      h('div', { className: 'panel-header cons-overview-head' }, [
        h('span', { className: 'panel-title cons-overview-title' }, [
          dateSpanBadge,
          cyclePoolSelect.el,
        ]),
        h('div', { className: 'cons-overview-controls' }, [
          timeFilterSwitch.el,
          consExportMenu.el,
        ]),
      ]),
      customRangeBar,
      unifiedMatrixEl,
      overviewSegBar.el,
    ]);

    function drillDownToTimeRange(startMs, endMs) {
      const minMs = floorToStartOfMinuteMs(startMs);
      const maxMs = ceilToEndOfMinuteMs(endMs);
      if (!(minMs > 0) || !(maxMs > minMs)) return;
      hideBreakdownPopover();
      draftStartMs = minMs;
      draftEndMs = maxMs;
      hasUncommittedCustomDraft = false;
      hasCommittedCustomRange = true;
      syncRangePickers();
      selectConsumptionTimeRange('custom', {
        customStartMs: minMs,
        customEndMs: maxMs,
      });
    }

    // --- Section 2: 历史趋势 (交互式 SVG 平滑曲线图 / 7×W 四态热力格子图 + 悬停明细浮层 + 点击时段下钻) ---
    let heatmapViewMode = 'day';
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
      onSelectSlot: (slot) => {
        if (slot && Number(slot.startMs) > 0 && Number(slot.endMs) > Number(slot.startMs)) {
          drillDownToTimeRange(slot.startMs, slot.endMs);
        }
      },
    });

    const trendPanel = h('section', { className: 'panel' }, [
      h('div', { className: 'panel-header cons-trend-head' }, [
        h('span', { className: 'panel-title' }, [
          trendTitleSpan,
          trendRangeBadge,
        ]),
        h('div', { className: 'cons-trend-head-right' }, [
          trendGranularityHint,
          heatmapModeSwitch.el,
        ]),
      ]),
      trendChart.el,
    ]);

    // --- Section 3: 统一排行卡片（分段切换「模型排行 | 项目排行 | 会话排行」，右侧联动对应排序切换） ---
    let readyRafId = 0;
    const breakdown = createConsumptionBreakdownPanel({
      getRootEl: () => rootEl, onDrillDown: drillDownToTimeRange,
      onSelectConversation: (cascadeId) => {
        selectConversation(cascadeId);
        uiStore.setState({ activeView: 'steps', stepsSubTab: 'steps', selectedAgentScope: 'all', ctxInspectorAgentId: getDefaultCtxInspectorAgentId(telemetryStore.getState().telemetry?.settings) });
      },
    });
    const { sourcesPanel, monthlyPanel, breakdownPopoverEl, hideBreakdownPopover } = breakdown;
    const ranking = createConsumptionRankingPanel({
      onChange: () => { if (latestSlice) renderConsumptionData(latestSlice); },
      onInitialDraw: () => {
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          readyRafId = window.requestAnimationFrame(() => {
            readyRafId = 0;
            rootEl.classList?.add('is-ready');
          });
        }
        else rootEl.classList?.add('is-ready');
      },
      conversationRows: breakdown.conversationRows,
    });
    const rankingPanel = ranking.el;
    const consumptionViewModel = createConsumptionViewModel();

    const safetyMonitorCard = SafetyMonitorCard();
    const modelCongestionCard = ModelCongestionCard({
      onLayoutChange: () => {
        viewScrollbar.refresh();
      },
    });

    const scrollInner = h(
      'div',
      {
        className: 'cons-content-stack',
      },
      [
        overviewPanel,
        trendPanel,
        rankingPanel,
        modelCongestionCard.el,
        sourcesPanel,
        monthlyPanel,
        safetyMonitorCard.el,
      ]
    );

    const viewScrollbar = CustomScrollbar({
      contentEl: scrollInner,
      className: 'view-pane',
    });
    const onViewScroll = () => {
      hideBreakdownPopover();
      modelCongestionCard.refs.hideTooltip();
    };
    scrollInner.addEventListener?.('scroll', onViewScroll, { passive: true });
    viewScrollbar.el.addEventListener?.('scroll', onViewScroll, { passive: true });

    const rootEl = h('div', { className: 'cons-view-stage' }, [
      viewScrollbar.el,
      breakdownPopoverEl,
      shareRecapModal.el,
    ]);

    let latestSlice = null;
    let isDirty = false;
    let prefetchedOnCurrentVisit = false;

    let lastRenderedTuple = null;
    function isSameRenderTuple(prev, next) {
      if (!prev || prev.length !== next.length) return false;
      for (let i = 0; i < prev.length; i++) {
        if (!Object.is(prev[i], next[i])) return false;
      }
      return true;
    }

    /**
     * 将遥测状态切片同步渲染至消费统计视图的 5 个子面板。
     */
    function renderConsumptionData(slice) {
      if (!slice) return;
      const cons = slice.consumption || {};
      const rangeInfo = cons.selectedRange || {};
      if (slice.isRemote === true) {
        safetyMonitorCard.refs.update({
          enabled: false,
          safetyMonitor: null,
          safetyRange: null,
        });
      }

      // 始终在 0ms 同步顶部时间段滑块、周期池选择器及自定义日期条显隐，给予即刻交互反馈
      timeFilterSwitch.setValue(slice.range);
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

      // 极少数缓存未命中时（如自定义新区间或进页瞬间抢点），跳过用旧趋势/模型跑无效半更新重绘，待几毫秒后单帧原子绘制
      const payloadPool = rangeInfo.key === 'cycle' ? rangeInfo.pool || 'all' : 'all';
      if (
        (rangeInfo.key && slice.range && rangeInfo.key !== slice.range) ||
        (slice.range === 'cycle' && rangeInfo.pool && payloadPool !== activePoolFilter)
      ) {
        return;
      }

      const dateSpan = formatDateSpanBadge(rangeInfo.startMs, rangeInfo.endMs);
      if (slice.isRemote !== true) {
        safetyMonitorCard.refs.update({
          enabled: true,
          safetyMonitor: slice.safetyMonitor || null,
          safetyRange: cons.safetyRange || null,
          rangeKey: rangeInfo.key || slice.range || '',
          rangeLabel: rangeInfo.label || '',
          dateSpan,
        });
      }

      const preset =
        slice.range !== 'custom' &&
        !(slice.range === 'cycle' && activePoolFilter !== 'all') &&
        cons.presets?.[slice.range]
          ? cons.presets[slice.range]
          : null;
      const acct = cons.account || preset?.account || {};
      const cycleOptionsSig = showCyclePoolSelect
        ? cyclePoolOptions.map((o) => `${o.value}:${o.label}:${o.meta || ''}`).join('|')
        : '';
      const now = new Date();
      const currentMonthIdx = now.getMonth();
      const monthlyYear = cons.monthlyYear || now.getFullYear();
      const locale = i18nStore.getState().locale;
      const displayCurrency = normalizeDisplayCurrency(slice.displayCurrency);
      const tokenUnitMode = normalizeTokenUnitMode(slice.tokenUnitMode);
      const tokenUnitSig = getEffectiveTokenUnitSig(locale);
      const fxStatus = slice.fxStatus || null;
      const fxStatusSig = fxStatus
        ? `${fxStatus.source || 'builtin'}|${fxStatus.date || ''}|${Number(fxStatus.fetchedAtMs || 0)}`
        : 'builtin||0';
      const selection = ranking.getSelection();
      const renderTuple = [
        locale,
        displayCurrency,
        tokenUnitMode,
        tokenUnitSig,
        fxStatusSig,
        slice.range,
        activePoolFilter,
        cycleOptionsSig,
        Boolean(rangeInfo.isFallbackWeek),
        slice.customStartMs,
        slice.customEndMs,
        buildModelDisplaySettingsSig(slice),
        dateSpan,
        preset?.label || rangeInfo.label,
        acct,
        cons.trendSeries,
        slice.modelBreakdown,
        selection.activeRankingTab,
        selection.modelsSortBy,
        selection.modelsShowAll,
        cons.topConversations,
        cons.topWorkspaces,
        selection.topConvsSortBy,
        cons.sourcesBreakdown,
        cons.modelCongestion,
        monthlyYear,
        currentMonthIdx,
        cons.monthlySeries,
      ];
      if (isSameRenderTuple(lastRenderedTuple, renderTuple)) return;
      drawConsumptionData(slice, {
        cons,
        preset,
        acct,
        rangeInfo,
        activePoolFilter,
        dateSpan,
        currentMonthIdx,
        monthlyYear,
      });
      lastRenderedTuple = renderTuple;
    }

    function drawConsumptionData(
      slice,
      { cons, preset, acct, rangeInfo, activePoolFilter, dateSpan, currentMonthIdx, monthlyYear }
    ) {
      // 1. 同步用量概览矩阵及顶部 4 段比例条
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
      const totalTokens = Number(acct.totalTokens || 0);
      const inputTokens = Number(acct.inputTokens || 0);
      const cacheTokens = Number(acct.cacheReadTokens || 0);
      const outputTokens = Number(acct.outputTokens || 0);
      const responseTokens = Number(acct.responseTokens || 0);
      const thinkingTokens = Number(acct.thinkingTokens || 0);
      const costUsd = Number(acct.costUsd || 0);

      patchText(heroTotalTokens, formatTokensPrecise(totalTokens));
      patchText(heroTotalCalls, t('cons.callsCount', { calls: acct.calls || 0 }));
      patchText(heroCostUsd, formatUsd(costUsd));
      const heroSecondaryCost = formatSecondaryCostApprox(costUsd, {
        displayCurrency: slice.displayCurrency,
        locale: i18nStore.getState().locale,
        fxStatus: slice.fxStatus,
      });
      patchText(heroCostCny, heroSecondaryCost);
      patchAttr(heroCostCny, 'hidden', !heroSecondaryCost);
      patchAttr(
        heroCostCny,
        'title',
        heroSecondaryCost
          ? formatFxRateCaption({
              displayCurrency: slice.displayCurrency,
              locale: i18nStore.getState().locale,
              fxStatus: slice.fxStatus,
            })
          : null
      );

      patchText(cacheHitPctEl, formatPctNumber(acct.cacheHitPct ?? 0, { withSymbol: true }));
      patchText(cacheTokensEl, t('cons.cacheHitTokens', { tokens: formatTokensPrecise(cacheTokens) }));

      let inPct = 0;
      let cachePct = 0;
      let outPct = 0;
      if (totalTokens > 0) {
        const scaled = scaleBucketsExact(
          { in: inputTokens, cache: cacheTokens, out: outputTokens },
          ['in', 'cache', 'out'],
          1000
        );
        inPct = +(scaled.in / 10).toFixed(1);
        cachePct = +(scaled.cache / 10).toFixed(1);
        outPct = +(scaled.out / 10).toFixed(1);
      }

      patchText(inputSharePct, `${inPct}%`);
      patchText(inputMainTokens, formatTokensPrecise(inputTokens));

      patchText(cacheSharePct, `${cachePct}%`);
      patchText(cacheMainTokens, formatTokensPrecise(cacheTokens));

      patchText(outputSharePct, `${outPct}%`);
      patchText(outputMainTokens, formatTokensPrecise(outputTokens));
      consExportMenu.refs.setHidden(!(totalTokens > 0 || Number(acct.calls || 0) > 0));

      overviewSegBar.update({
        inputTokens,
        cacheReadTokens: cacheTokens,
        responseTokens,
        thinkingTokens,
      });

      // 2-5. 统一解析展示模式与全局确定性模型配色映射（确保趋势浮层、模型排行圆点、客户端来源条、月度堆叠柱四处完全同色）
      const model = consumptionViewModel.prepare(slice, cons, ranking.getSelection().modelsSortBy, i18nStore.getState().locale);
      const { rawTrendSeries, trendMergedByIdx, modelColorMap } = model;

      // 2. 同步历史趋势交互式 SVG 面积图 / 类 GitHub 每日热力图（>90天）及悬停分模型浮层
      const rangeBadgeText =
        slice.range === 'cycle'
          ? `${rangeInfo.isFallbackWeek || slice.weeklyLimitMode === 'custom_tokens' || slice.weeklyLimitMode === 'custom_cost' ? t('cons.cycleFallbackWeek') : t('cons.currentCycle')}${
              activePoolFilter && activePoolFilter !== 'all'
                ? ` · ${formatQuotaPoolLabel(rangeInfo.poolLabel || activePoolFilter)}`
                : ''
            }`
          : getEffectiveLocale() !== 'zh-CN'
            ? getConsumptionTimeRangeOptions().find((o) => o.value === slice.range)?.label ||
              t('cons.allTime')
            : preset?.label || rangeInfo.label || t('cons.allTime');
      patchText(trendRangeBadge, rangeBadgeText);
      const firstTrendSlot = rawTrendSeries[0] || null;
      const isMinuteTrend = firstTrendSlot?.granularity === 'minute';
      const isHourlyTrend =
        !isMinuteTrend &&
        (firstTrendSlot?.granularity === 'hour' ||
          (firstTrendSlot?.label || '').includes(':'));
      const isHeatmapTrend =
        !isMinuteTrend && !isHourlyTrend && rawTrendSeries.length > HEATMAP_DAYS_THRESHOLD;
      patchAttr(trendGranularityHint, 'hidden', isHeatmapTrend);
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
      });

      ranking.render(model, { slice, activePoolFilter, totalTokens, costUsd });

      modelCongestionCard.refs.update({
        modelCongestion: cons.modelCongestion || [],
        displaySettings: model.displaySettings,
        rangeLabel: rangeBadgeText,
        dateSpan,
      });

      breakdown.render(model, { monthlyYear, currentMonthIdx });

      viewScrollbar.refresh();
    }

    const unsub = telemetryStore.subscribe(
      (st) => ({
        range: st.selectedTimeRange,
        cyclePool: st.selectedCyclePool || 'all',
        customStartMs: st.customStartMs,
        customEndMs: st.customEndMs,
        quotaPools: st.telemetry?.quotas?.pools,
        weeklyLimitMode: st.telemetry?.settings?.weeklyLimitMode,
        consumption: st.telemetry?.consumption,
        modelBreakdown: st.telemetry?.modelBreakdown,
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
        displayCurrency: normalizeDisplayCurrency(st.telemetry?.settings?.displayCurrency),
        tokenUnitMode: normalizeTokenUnitMode(st.telemetry?.settings?.tokenUnitMode),
        fxStatus: st.telemetry?.fxStatus || null,
        isRemote: Boolean(st.telemetry?.endpoint?.isRemote),
        safetyMonitor: st.telemetry?.safetyMonitor || null,
        settings: st.telemetry?.settings || null,
      }),
      (slice) => {
        latestSlice = slice;
        if (getVisibleMonitorView() !== 'consumption') {
          hideBreakdownPopover();
          modelCongestionCard.refs.hideTooltip();
          isDirty = true;
          return;
        }
        isDirty = false;
        renderConsumptionData(slice);
        if (!prefetchedOnCurrentVisit && Number(slice?.consumption?.revision || 0) > 0) {
          prefetchedOnCurrentVisit = true;
          void prefetchConsumptionPresets();
        }
      }
    );

    const unsubView = uiStore.subscribe(
      getVisibleMonitorView,
      (activeView) => {
        if (activeView !== 'consumption') {
          prefetchedOnCurrentVisit = false;
          hideBreakdownPopover();
          shareRecapModal.refs.close();
          modelCongestionCard.refs.hideTooltip();
          return;
        }
        if (isDirty) {
          isDirty = false;
          if (latestSlice) {
            renderConsumptionData(latestSlice);
          }
        }
        if (!prefetchedOnCurrentVisit && Number(latestSlice?.consumption?.revision || 0) > 0) {
          prefetchedOnCurrentVisit = true;
          void prefetchConsumptionPresets();
        }
      }
    );

    function syncStaticLocaleLabels() {
      timeFilterSwitch.setProps({
        ariaLabel: t('cons.rangeAria'),
        options: getConsumptionTimeRangeOptions(),
      });
      cyclePoolSelect.setProps({ ariaLabel: t('cons.cyclePoolAria') });
      patchText(applyCustomBtnLabel, t('cons.applyFilter'));
      patchText(rangeToSpan, t('cons.rangeTo'));
      patchText(totalTokensLabel, t('cons.totalTokens'));
      patchText(estCostLabel, t('cons.estCost'));
      patchText(cacheHitRateLabel, t('cons.cacheHitRate'));
      patchText(newInputLabel, t('cons.newInput'));
      patchText(cacheReadLabel, t('cons.cacheRead'));
      patchText(outputUsageLabel, t('cons.outputUsage'));
      consExportMenu.refs.setAriaLabel(t('cons.exportMenuAria'));
      consExportMenu.refs.updateItemLabels({
        share_card: { label: t('cons.exportShareCard'), title: t('cons.exportShareCardTip') },
        xlsx: { label: t('cons.exportXlsx'), title: t('cons.exportXlsxTip') },
        md: { label: t('cons.exportMd'), title: t('cons.exportMdTip') },
      });
      shareRecapModal.refs.refreshLocale();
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

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        syncStaticLocaleLabels();
        if (getVisibleMonitorView() === 'consumption' && latestSlice) {
          isDirty = false;
          renderConsumptionData(latestSlice);
        } else {
          isDirty = true;
        }
      }
    );

    onCleanup(() => {
      if (readyRafId) {
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(readyRafId);
        }
        readyRafId = 0;
      }
      breakdown.destroy();
      ranking.destroy();
      unsub();
      unsubView();
      unsubI18n();
      shareRecapModal.destroy();
      consExportMenu.destroy();
      cyclePoolSelect.destroy();
      heatmapModeSwitch.destroy();
      trendChart.destroy?.();
      timeFilterSwitch.destroy();
      startPicker.destroy();
      endPicker.destroy();
      scrollInner.removeEventListener?.('scroll', onViewScroll);
      viewScrollbar.el.removeEventListener?.('scroll', onViewScroll);
      modelCongestionCard.destroy();
      safetyMonitorCard.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: rootEl,
      refs: {
        timeFilterSwitch,
        cyclePoolSelect,
        heatmapModeSwitch,
        trendChart,
        startPicker,
        endPicker,
        viewScrollbar,
        breakdownPopoverEl,
        consExportMenu,
        shareRecapModal,
        modelCongestionCard,
        safetyMonitorCard,
      },
    };
  },
});
