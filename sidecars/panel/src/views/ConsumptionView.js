/**
 * @fileoverview View 2: ConsumptionView (全景消耗统计视图).
 * Delegates the 7 customizable cards and adaptive top toolbar to `createConsumptionCanvasHost`
 * (shared 1:1 with `ConsumptionSettingsSection`) while owning store subscriptions,
 * default time-range reconciliation, export / share recap actions, and scroll viewport lifecycle.
 */

import { defineComponent } from '../core/component.js';
import { h } from '../core/domPatch.js';
import { formatDateSpanBadge, getEffectiveTokenUnitSig } from '../core/formatters.js';
import {
  buildModelDisplaySettingsSig,
  normalizeConsumptionDefaultRange,
  normalizeConsumptionModuleConfigs,
  normalizeConsumptionModules,
  normalizeConsumptionOverviewMetrics,
  normalizeConsumptionTimeRanges,
  normalizeMetricStageRules,
  normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix,
  normalizeModelHideVendorPrefix,
  normalizeModelPlaceholderCodeMode,
  normalizeTokenUnitMode,
} from '../../shared/settings-normalization.mjs';
import { normalizeDisplayCurrency } from '../../shared/currency-catalog.mjs';
import {
  buildConsumptionExportBaseName,
  buildConsumptionMarkdownReport,
  buildConsumptionXlsx,
} from '../reports/consumptionReport.js';
import { sanitizeExportFilename } from '../reports/exportCommon.js';
import {
  copyTextWithFeedback,
  exportBinaryFileWithFeedback,
} from '../core/fileExportClient.js';
import { i18nStore, t } from '../i18n/index.js';
import { ActionMenu } from '../components/ui/ActionMenu.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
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
import { createConsumptionCanvasHost } from '../features/consumption/ConsumptionCanvasHost.js';

function readStoredLastConsumptionRange() {
  try {
    const raw = String(globalThis.localStorage?.getItem('ag.consumption.lastRange') || '').trim();
    return raw && raw !== 'custom' ? raw : '';
  } catch {
    return '';
  }
}

export const ConsumptionView = defineComponent({
  name: 'ConsumptionView',
  setup({ onCleanup }) {
    let latestSlice = null;
    let isDirty = false;
    let prefetchedOnCurrentVisit = false;
    let appliedInitialRangePref = false;
    let lastConfiguredDefaultRange = '';
    let readyRafId = 0;

    let rootEl = null;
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
            const baseName = buildConsumptionExportBaseName(cons, latestSlice?.range || 'all');
            void exportBinaryFileWithFeedback(sanitizeExportFilename(baseName, 'xlsx'), bytes);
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

    const initSt = telemetryStore.getState();
    let viewScrollbar = null;

    const host = createConsumptionCanvasHost({
      preview: false,
      previewEditable: false,
      getRootEl: () => rootEl,
      exportMenuEl: consExportMenu.el,
      initialRange: initSt.selectedTimeRange,
      initialCyclePool: initSt.selectedCyclePool || 'all',
      initialCustomStartMs: initSt.customStartMs,
      initialCustomEndMs: initSt.customEndMs,
      onSelectTimeRange: (nextRange, opts) => {
        selectConsumptionTimeRange(nextRange, opts);
      },
      onSelectCyclePool: (nextPool) => {
        selectConsumptionCyclePool(nextPool || 'all');
      },
      onSelectConversation: (cascadeId) => {
        selectConversation(cascadeId);
        uiStore.setState({
          activeView: 'steps',
          stepsSubTab: 'steps',
          selectedAgentScope: 'all',
          ctxInspectorAgentId: getDefaultCtxInspectorAgentId(
            telemetryStore.getState().telemetry?.settings
          ),
        });
      },
      onRankingChange: () => {
        if (latestSlice) renderConsumptionData(latestSlice);
      },
      onInitialDraw: () => {
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          if (readyRafId) return;
          readyRafId = window.requestAnimationFrame(() => {
            readyRafId = 0;
            rootEl?.classList?.add('is-ready');
          });
        } else {
          rootEl?.classList?.add('is-ready');
        }
      },
      onLayoutChange: () => {
        viewScrollbar?.refresh?.();
      },
    });

    viewScrollbar = CustomScrollbar({
      contentEl: host.el,
      className: 'view-pane',
    });
    const onViewScroll = () => {
      host.hideOverlays();
    };
    host.el.addEventListener?.('scroll', onViewScroll, { passive: true });
    viewScrollbar.el.addEventListener?.('scroll', onViewScroll, { passive: true });

    rootEl = h('div', { className: 'cons-view-stage' }, [
      viewScrollbar.el,
      host.breakdownPopoverEl,
      shareRecapModal.el,
    ]);

    let lastRenderedTuple = null;
    function isSameRenderTuple(prev, next) {
      if (!prev || prev.length !== next.length) return false;
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return false;
      }
      return true;
    }

    function reconcileConfiguredTimeRange(slice) {
      const settings = slice?.settings;
      if (!settings) return false;
      const allowedRanges = normalizeConsumptionTimeRanges(settings.consumptionTimeRanges);
      const defaultPref = normalizeConsumptionDefaultRange(settings.consumptionDefaultRange);

      // 1. Apply initial preferred range once when settings first arrive (or when fixed default changes).
      if (!appliedInitialRangePref) {
        appliedInitialRangePref = true;
        lastConfiguredDefaultRange = defaultPref;
        const desired =
          defaultPref === 'last' ? readStoredLastConsumptionRange() : defaultPref;
        if (desired && allowedRanges.includes(desired) && desired !== slice.range) {
          selectConsumptionTimeRange(desired);
          return true;
        }
      } else if (defaultPref !== lastConfiguredDefaultRange) {
        lastConfiguredDefaultRange = defaultPref;
        if (defaultPref !== 'last' && allowedRanges.includes(defaultPref) && defaultPref !== slice.range) {
          selectConsumptionTimeRange(defaultPref);
          return true;
        }
      }

      // 2. If user hid the currently active range preset, switch to the first visible non-custom preset.
      if (slice.range && !allowedRanges.includes(slice.range)) {
        const fallback = allowedRanges.find((r) => r !== 'custom') || allowedRanges[0] || 'today';
        if (fallback && fallback !== slice.range) {
          selectConsumptionTimeRange(fallback);
          return true;
        }
      }
      return false;
    }

    function isConsumptionHidden(slice = latestSlice) {
      return normalizeConsumptionModules(slice?.settings?.consumptionModules).length === 0;
    }

    function renderConsumptionData(slice) {
      if (!slice) return;
      if (isConsumptionHidden(slice)) {
        consExportMenu.refs.setHidden(true);
        host.hideOverlays();
        host.render({
          slice,
          cons: {},
          settings: slice.settings,
          exportVisible: false,
        });
        lastRenderedTuple = null;
        return;
      }
      if (reconcileConfiguredTimeRange(slice)) return;

      const cons = slice.consumption || {};
      const rangeInfo = cons.selectedRange || {};
      const toolbarInfo = host.syncToolbarImmediate(slice) || {
        cyclePoolOptions: [],
        activePoolFilter: 'all',
        showCyclePoolSelect: false,
      };
      const { cyclePoolOptions, activePoolFilter, showCyclePoolSelect } = toolbarInfo;

      const payloadPool = rangeInfo.key === 'cycle' ? rangeInfo.pool || 'all' : 'all';
      if (
        (rangeInfo.key && slice.range && rangeInfo.key !== slice.range) ||
        (slice.range === 'cycle' && rangeInfo.pool && payloadPool !== activePoolFilter)
      ) {
        return;
      }

      const dateSpan = formatDateSpanBadge(rangeInfo.startMs, rangeInfo.endMs);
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
      const selection = host.getRankingSelection();
      const customLayoutSig = slice.consumptionCustomSig || '';

      const renderTuple = [
        locale,
        displayCurrency,
        tokenUnitMode,
        tokenUnitSig,
        fxStatusSig,
        customLayoutSig,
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
        slice.isRemote,
        slice.safetyMonitor,
        cons.safetyRange,
      ];
      if (isSameRenderTuple(lastRenderedTuple, renderTuple)) return;

      const totalTokens = Number(acct.totalTokens || 0);
      const callsCount = Number(acct.calls || 0);
      const hasExportData = totalTokens > 0 || callsCount > 0;
      consExportMenu.refs.setHidden(!hasExportData);

      host.render({
        slice,
        cons,
        preset,
        acct,
        rangeInfo,
        activePoolFilter,
        dateSpan,
        currentMonthIdx,
        monthlyYear,
        settings: slice.settings,
        exportVisible: hasExportData,
      });
      viewScrollbar.refresh();
      lastRenderedTuple = renderTuple;
    }

    const unsub = telemetryStore.subscribe(
      (st) => {
        const s = st.telemetry?.settings || null;
        const consumptionCustomSig = s
          ? JSON.stringify({
              m: normalizeConsumptionModules(s.consumptionModules),
              o: normalizeConsumptionOverviewMetrics(s.consumptionOverviewMetrics),
              t: normalizeConsumptionTimeRanges(s.consumptionTimeRanges),
              d: normalizeConsumptionDefaultRange(s.consumptionDefaultRange),
              c: normalizeConsumptionModuleConfigs(s.consumptionModuleConfigs),
              r: normalizeMetricStageRules(s.metricStageRules),
            })
          : '';
        return {
          range: st.selectedTimeRange,
          cyclePool: st.selectedCyclePool || 'all',
          customStartMs: st.customStartMs,
          customEndMs: st.customEndMs,
          quotaPools: st.telemetry?.quotas?.pools,
          weeklyLimitMode: s?.weeklyLimitMode,
          consumption: st.telemetry?.consumption,
          modelBreakdown: st.telemetry?.modelBreakdown,
          modelDisplayMode: normalizeModelDisplayMode(s?.modelDisplayMode, s?.showUpstreamModel),
          showUpstreamModel: Boolean(s?.showUpstreamModel),
          modelHideVendorPrefix: normalizeModelHideVendorPrefix(
            s?.modelHideVendorPrefix,
            s?.modelDisplayMode
          ),
          modelPlaceholderCodeMode: normalizeModelPlaceholderCodeMode(s?.modelPlaceholderCodeMode),
          modelHideEffortSuffix: normalizeModelHideEffortSuffix(s?.modelHideEffortSuffix),
          displayCurrency: normalizeDisplayCurrency(s?.displayCurrency),
          tokenUnitMode: normalizeTokenUnitMode(s?.tokenUnitMode),
          fxStatus: st.telemetry?.fxStatus || null,
          isRemote: Boolean(st.telemetry?.endpoint?.isRemote),
          safetyMonitor: st.telemetry?.safetyMonitor || null,
          settings: s,
          consumptionCustomSig,
        };
      },
      (slice) => {
        latestSlice = slice;
        if (getVisibleMonitorView() !== 'consumption') {
          host.hideOverlays();
          isDirty = true;
          return;
        }
        isDirty = false;
        renderConsumptionData(slice);
        if (
          !isConsumptionHidden(slice) &&
          !prefetchedOnCurrentVisit &&
          Number(slice?.consumption?.revision || 0) > 0
        ) {
          prefetchedOnCurrentVisit = true;
          void prefetchConsumptionPresets();
        }
      }
    );

    const unsubView = uiStore.subscribe(getVisibleMonitorView, (activeView) => {
      if (activeView !== 'consumption') {
        prefetchedOnCurrentVisit = false;
        host.hideOverlays();
        shareRecapModal.refs.close();
        return;
      }
      if (isDirty) {
        isDirty = false;
        if (latestSlice) {
          renderConsumptionData(latestSlice);
        }
      }
      if (
        !isConsumptionHidden(latestSlice) &&
        !prefetchedOnCurrentVisit &&
        Number(latestSlice?.consumption?.revision || 0) > 0
      ) {
        prefetchedOnCurrentVisit = true;
        void prefetchConsumptionPresets();
      }
    });

    function syncStaticLocaleLabels() {
      consExportMenu.refs.setAriaLabel(t('cons.exportMenuAria'));
      consExportMenu.refs.updateItemLabels({
        share_card: { label: t('cons.exportShareCard'), title: t('cons.exportShareCardTip') },
        xlsx: { label: t('cons.exportXlsx'), title: t('cons.exportXlsxTip') },
        md: { label: t('cons.exportMd'), title: t('cons.exportMdTip') },
      });
      shareRecapModal.refs.refreshLocale();
      host.refreshLocale();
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
      unsub();
      unsubView();
      unsubI18n();
      shareRecapModal.destroy();
      consExportMenu.destroy();
      host.el.removeEventListener?.('scroll', onViewScroll);
      viewScrollbar.el.removeEventListener?.('scroll', onViewScroll);
      host.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: rootEl,
      refs: {
        timeFilterSwitch: host.refs.timeFilterSwitch,
        cyclePoolSelect: host.refs.cyclePoolSelect,
        heatmapModeSwitch: host.refs.heatmapModeSwitch,
        trendChart: host.refs.trendChart,
        startPicker: host.refs.startPicker,
        endPicker: host.refs.endPicker,
        viewScrollbar,
        breakdownPopoverEl: host.refs.breakdownPopoverEl,
        consExportMenu,
        shareRecapModal,
        modelCongestionCard: host.refs.modelCongestionCard,
        safetyMonitorCard: host.refs.safetyMonitorCard,
      },
    };
  },
});
