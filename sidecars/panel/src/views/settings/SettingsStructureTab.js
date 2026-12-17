/**
 * @fileoverview Preferences Tab 2: `SettingsStructureTab.js` ("结构").
 * Organizes the 4 structure settings panes under a dedicated 3rd-level menu bar,
 * renders live 1:1 previews powered by the decoupled real UI components
 * (`CapsuleBarWidget`, `createDynamicWidgetHost` in `hover` / `overview` modes,
 * `StepTableWidget`, and CLI statusline preview) with pure-canvas direct editing:
 * drag to reorder, corner-drag to resize Bento cards, light-click any item to
 * open the shared `CanvasSlotMenu` (replace, swap, or remove), and dashed `+`
 * add slots whenever more items can be added.
 */

import { MountSettingsSection } from '../../features/settings/MountSettingsSection.js';
import { CliStatuslineSection } from '../../features/settings/CliStatuslineSection.js';
import { HoverSettingsSection } from '../../features/settings/HoverSettingsSection.js';
import { OverviewSettingsSection } from '../../features/settings/OverviewSettingsSection.js';
import { ConsumptionSettingsSection } from '../../features/settings/ConsumptionSettingsSection.js';
import { StepColumnsSection } from '../../features/settings/StepColumnsSection.js';
import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { hasArgonWeeklyQuotaPool } from '../../registries/metricRegistry.js';
import { saveSettingsPatch } from '../../store/settingsActions.js';
import { getVisibleMonitorView, uiStore } from '../../store/uiStore.js';
import { CanvasSlotMenu } from '../../components/settings/CanvasSlotMenu.js';
import { buildStructurePreviewTelemetry } from '../../components/settings/structurePreviewMock.js';
import {
  normalizeContextChannelColors,
  normalizeMetricStageRules,
} from '../../../shared/settings-normalization.mjs';

const STRUCTURE_THIRD_TABS = Object.freeze([
  { key: 'mount', icon: 'dock', labelKey: 'settings.str.tabMount' },
  { key: 'hover', icon: 'layers', labelKey: 'settings.str.tabHover' },
  { key: 'overview', icon: 'pulse', labelKey: 'settings.str.tabOverview' },
  { key: 'consumption', icon: 'chart-bar', labelKey: 'settings.str.tabConsumption' },
  { key: 'steps', icon: 'table', labelKey: 'settings.str.tabSteps' },
]);

function normalizeStructureTabKey(raw) {
  const k = String(raw || '').trim();
  return k === 'hover' || k === 'overview' || k === 'consumption' || k === 'steps' ? k : 'mount';
}

export const SettingsStructureTab = defineComponent({
  name: 'SettingsStructureTab',
  setup({ props, onCleanup }) {
    let disposed = false;
    let activeThirdTab = normalizeStructureTabKey(uiStore.getState().settingsStructureTab);
    let latestSettings = null;
    let latestWindowBridge = null;
    let latestCliStatusLine = null;
    let latestHostPlatform = 'win32';
    let latestQuotas = null;
    let draftMetricStageRules = {};
    let draftContextChannelColors = {};

    let rootEl = null;
    const canvasMenu = CanvasSlotMenu({
      getHostEl: () => rootEl,
    });
    const closeCanvasMenu = () => canvasMenu.close();

    function isStructureVisible() {
      const st = uiStore.getState();
      return getVisibleMonitorView(st) === 'settings' && st.settingsSubTab === 'structure';
    }

    function buildDraftTelemetry(extraOptions = null) {
      const mountDraft = mountSettings.getDraftSettings();
      const cliDraft = cliSettings.getDraftSettings();
      const effectiveCliSlots = cliSettings.getEffectiveSlots();
      const includeArgonPool = hasArgonWeeklyQuotaPool(latestQuotas) ||
        mountDraft.topbarCapsuleSlots.includes('argon_weekly') || effectiveCliSlots.includes('argon_weekly');
      return buildStructurePreviewTelemetry(latestSettings, {
        ...mountDraft,
        ...cliDraft,
        ...hoverSettings.getDraftSettings(),
        ...overviewSettings.getDraftSettings(),
        ...consumptionSettings.getDraftSettings(),
        ...stepColumns.getDraftSettings(),
        metricStageRules: draftMetricStageRules,
        contextChannelColors: draftContextChannelColors,
      }, {
        includeArgonPool,
        ...(extraOptions && typeof extraOptions === 'object' ? extraOptions : {}),
      });
    }

    const sectionSaveEpochs = new WeakMap();
    async function persistStructurePatch(sectionComp, patchObj, successKey = 'settings.saved') {
      const epoch = (sectionSaveEpochs.get(sectionComp) || 0) + 1;
      sectionSaveEpochs.set(sectionComp, epoch);
      sectionComp.refs.showStatus(t('settings.saving'), 0);
      try {
        await saveSettingsPatch(patchObj);
        if (disposed || sectionSaveEpochs.get(sectionComp) !== epoch) return;
        sectionComp.refs.showStatus(t(successKey), 1500);
      } catch (error) {
        console.error('Structure setting save failed', error);
        if (disposed || sectionSaveEpochs.get(sectionComp) !== epoch) return;
        if (latestSettings) {
          renderSettings(latestSettings);
        }
        sectionComp.refs.showStatus(t('settings.saveFailed'), 2500);
      }
    }

    // --- 3rd-Level Navigation Bar ---
    const thirdNavBtnMap = new Map();
    const thirdNavBtns = STRUCTURE_THIRD_TABS.map((item) => {
      const labelEl = h('span', {
        className: 'structure-thirdnav-label',
        text: t(item.labelKey),
      });
      const btn = h(
        'button',
        {
          type: 'button',
          className: `structure-thirdnav-btn${item.key === activeThirdTab ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': item.key === activeThirdTab ? 'true' : 'false',
          'data-structure-tab': item.key,
          onClick: () => {
            applyActiveThirdTab(item.key);
            if (uiStore.getState().settingsStructureTab !== item.key) {
              uiStore.setState({ settingsStructureTab: item.key });
            }
          },
          onKeydown: (e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const curIdx = Math.max(
                0,
                STRUCTURE_THIRD_TABS.findIndex((it) => it.key === item.key)
              );
              const delta = e.key === 'ArrowRight' ? 1 : -1;
              const nextIdx =
                (curIdx + delta + STRUCTURE_THIRD_TABS.length) % STRUCTURE_THIRD_TABS.length;
              const nextItem = STRUCTURE_THIRD_TABS[nextIdx];
              if (nextItem) {
                applyActiveThirdTab(nextItem.key);
                if (uiStore.getState().settingsStructureTab !== nextItem.key) {
                  uiStore.setState({ settingsStructureTab: nextItem.key });
                }
                thirdNavBtnMap.get(nextItem.key)?.btn?.focus?.();
              }
            }
          },
        },
        [createSvgIcon(item.icon, { size: 12 }), labelEl]
      );
      thirdNavBtnMap.set(item.key, { btn, labelEl, labelKey: item.labelKey });
      return btn;
    });

    const thirdNavGlider = h('div', { className: 'thirdnav-glider', 'aria-hidden': 'true' });
    const thirdNavBar = h(
      'div',
      {
        className: 'settings-thirdnav-bar',
        role: 'tablist',
        'aria-label': t('settings.str.thirdTabAria'),
      },
      [thirdNavGlider, ...thirdNavBtns]
    );
    patchStyleVar(thirdNavBar, '--thirdnav-count', STRUCTURE_THIRD_TABS.length);
    patchStyleVar(
      thirdNavBar,
      '--active-third-index',
      Math.max(
        0,
        STRUCTURE_THIRD_TABS.findIndex((it) => it.key === activeThirdTab)
      )
    );

    function syncAllStructureSections() {
      syncMountSectionMeta();
      syncCliSectionMeta();
      syncHoverSectionMeta();
      syncOverviewSectionMeta();
      syncConsumptionSectionMeta();
      syncStepsSectionMeta();
    }

    const sharedStyleBus = {
      getMetricStageRules: () => draftMetricStageRules,
      getContextChannelColors: () => draftContextChannelColors,
      markCustomMutated: () => {},
      previewMetricStageRules: (nextRules) => {
        draftMetricStageRules = normalizeMetricStageRules(nextRules);
        refreshActivePreview();
      },
      previewContextChannelColors: (nextColors) => {
        draftContextChannelColors = normalizeContextChannelColors(nextColors);
        refreshActivePreview();
      },
      commitMetricStageRules: (sectionComp, nextRules) => {
        draftMetricStageRules = normalizeMetricStageRules(nextRules);
        syncAllStructureSections();
        props.onLayoutChange?.();
        void persistStructurePatch(sectionComp, { metricStageRules: draftMetricStageRules });
      },
      commitContextChannelColors: (sectionComp, nextColors) => {
        draftContextChannelColors = normalizeContextChannelColors(nextColors);
        syncAllStructureSections();
        props.onLayoutChange?.();
        void persistStructurePatch(sectionComp, {
          contextChannelColors: draftContextChannelColors,
        });
      },
    };

    const mountSettings = MountSettingsSection({
      canvasMenu, closeCanvasMenu, buildDraftTelemetry, isStructureVisible, persistStructurePatch,
      onLayoutChange: props.onLayoutChange,
      refreshCliPreview: (data) => cliSettings.refreshPreview(data),
      sharedStyleBus,
    });
    const mountSection = mountSettings.section;
    const { capsulePreviewWidget, mountAddSlot, mountBridgeNotice, windowMountSelect, capsuleHoverModeToggle, contextAgentModeToggle } = mountSettings.refs;
    const refreshMountPreview = mountSettings.refreshPreview;
    const syncMountSectionMeta = mountSettings.sync;

    const cliSettings = CliStatuslineSection({
      canvasMenu, closeCanvasMenu, buildDraftTelemetry, persistStructurePatch,
      onLayoutChange: props.onLayoutChange,
      getTopbarDraft: () => mountSettings.getDraftSettings(),
      isMountSelected: () => activeThirdTab === 'mount',
      onStatusResult: (result) => {
        if (result?.cliStatusLine) latestCliStatusLine = result.cliStatusLine;
        if (result?.settings) latestSettings = { ...latestSettings, ...result.settings };
      },
      sharedStyleBus,
    });
    const cliSection = cliSettings.section;
    const { cliCapsuleToggle, cliStatusGroupEl, cliStatusDetailEl, cliPreviewEl, cliAddSlot, cliStatusFooterEl, cliStatusHintEl, cliStatusActionBtn } = cliSettings.refs;
    const refreshCliPreview = cliSettings.refreshPreview;
    const syncCliSectionMeta = cliSettings.sync;
    const syncCliSectionVisibility = cliSettings.syncVisibility;

    const overviewSettings = OverviewSettingsSection({
      canvasMenu, closeCanvasMenu, buildDraftTelemetry, isStructureVisible, persistStructurePatch,
      onLayoutChange: props.onLayoutChange,
      isHoverFollowing: () => hoverSettings.isFollowing(),
      syncHoverSectionMeta: () => hoverSettings.sync(),
      syncHoverOverflowStrip: () => hoverSettings.syncOverflow(),
      refreshHoverPreview: () => hoverSettings.refreshPreview(),
      sharedStyleBus,
    });
    const overviewSection = overviewSettings.section;
    const {
      overviewPreviewHost,
      overviewMetricOverflowStrip,
      overviewModuleAddSlot,
      overviewMetricRowsSwitch,
      overviewMetricTextModeSwitch,
      quotaDisplayModeToggle,
      quotaResetTimeFormatToggle,
      quotaPaceMarkerToggle,
    } = overviewSettings.refs;
    const syncOverviewSectionMeta = overviewSettings.sync;
    const refreshOverviewPreview = overviewSettings.refreshPreview;

    const hoverSettings = HoverSettingsSection({
      canvasMenu, closeCanvasMenu, buildDraftTelemetry, isStructureVisible, persistStructurePatch,
      onLayoutChange: props.onLayoutChange, overviewSettings,
      getContextAgentMode: () => mountSettings.getDraftSettings().contextAgentMode,
      sharedStyleBus,
    });
    const hoverSection = hoverSettings.section;
    const { hoverPreviewHost, hoverMetricOverflowStrip, hoverModuleAddSlot, hoverMetricRowsSwitch, hoverMetricTextModeSwitch, hoverSyncOverviewToggle } = hoverSettings.refs;
    const syncHoverSectionMeta = hoverSettings.sync;
    const refreshHoverPreview = hoverSettings.refreshPreview;

    const consumptionSettings = ConsumptionSettingsSection({
      canvasMenu, closeCanvasMenu, buildDraftTelemetry, isStructureVisible, persistStructurePatch,
      onLayoutChange: props.onLayoutChange,
      sharedStyleBus,
    });
    const consumptionSection = consumptionSettings.section;
    const {
      previewHost: consumptionPreviewHost,
      moduleAddSlot: consumptionModuleAddSlot,
      defaultRangeSelect: consumptionDefaultRangeSelect,
    } = consumptionSettings.refs;
    const refreshConsumptionPreview = consumptionSettings.refreshPreview;
    const syncConsumptionSectionMeta = consumptionSettings.sync;

    const stepColumns = StepColumnsSection({
      canvasMenu, closeCanvasMenu, buildDraftTelemetry, isStructureVisible, persistStructurePatch,
      onLayoutChange: props.onLayoutChange,
      sharedStyleBus,
    });
    const stepsSection = stepColumns.section;
    const { stepTablePreview, stepColAddSlot, stepTurnRailToggle, stepAgentBadgeToggle, stepFilterToolbarToggle, stepSafetyReviewToggle } = stepColumns.refs;
    const refreshStepsPreview = stepColumns.refreshPreview;
    const syncStepsSectionMeta = stepColumns.sync;

    function syncPreviewTickers() {
      const visible = isStructureVisible();
      hoverSettings.syncTickers(visible && activeThirdTab === 'hover');
      overviewSettings.syncTickers(visible && activeThirdTab === 'overview');
      if (!visible || activeThirdTab !== 'steps') {
        stepColumns.pause();
      }
    }

    function refreshActivePreview() {
      if (!isStructureVisible()) return;
      if (activeThirdTab === 'mount') refreshMountPreview();
      else if (activeThirdTab === 'hover') refreshHoverPreview();
      else if (activeThirdTab === 'overview') refreshOverviewPreview();
      else if (activeThirdTab === 'consumption') refreshConsumptionPreview();
      else if (activeThirdTab === 'steps') refreshStepsPreview();
    }

    function applyActiveThirdTab(nextRawTab) {
      closeCanvasMenu();
      const nextTab = normalizeStructureTabKey(nextRawTab);
      activeThirdTab = nextTab;
      const activeIdx = Math.max(
        0,
        STRUCTURE_THIRD_TABS.findIndex((it) => it.key === nextTab)
      );
      patchStyleVar(thirdNavBar, '--active-third-index', activeIdx);
      for (const [key, entry] of thirdNavBtnMap.entries()) {
        const isActive = key === nextTab;
        patchClasses(entry.btn, { 'is-active': isActive });
        patchAttr(entry.btn, 'aria-selected', isActive ? 'true' : 'false');
      }
      mountSettings.setVisible(nextTab === 'mount');
      syncCliSectionVisibility();
      hoverSettings.setVisible(nextTab === 'hover');
      overviewSettings.setVisible(nextTab === 'overview');
      consumptionSettings.setVisible(nextTab === 'consumption');
      stepColumns.setVisible(nextTab === 'steps');
      refreshActivePreview();
      syncPreviewTickers();
      props.onLayoutChange?.();
    }

    rootEl = h('div', { className: 'settings-tab-stack settings-structure-stack' }, [
      mountSection.el,
      cliSection.el,
      hoverSection.el,
      overviewSection.el,
      consumptionSection.el,
      stepsSection.el,
      canvasMenu.el,
    ]);

    function renderSettings(
      settings,
      windowBridge = latestWindowBridge,
      hostPlatform = latestHostPlatform,
      cliStatusLine = latestCliStatusLine,
      quotas = latestQuotas
    ) {
      if (!settings) return;
      latestSettings = settings;
      if (windowBridge !== undefined) latestWindowBridge = windowBridge;
      if (hostPlatform) latestHostPlatform = hostPlatform;
      if (cliStatusLine !== undefined) latestCliStatusLine = cliStatusLine;
      if (quotas !== undefined) latestQuotas = quotas;
      draftMetricStageRules = normalizeMetricStageRules(settings.metricStageRules);
      draftContextChannelColors = normalizeContextChannelColors(settings.contextChannelColors);
      // Apply every region draft before refreshing previews that read one another.
      mountSettings.renderSettings(settings, { windowBridge: latestWindowBridge, hostPlatform: latestHostPlatform, quotas: latestQuotas });
      cliSettings.renderSettings(settings, { cliStatusLine: latestCliStatusLine, quotas: latestQuotas });
      overviewSettings.renderSettings(settings);
      hoverSettings.renderSettings(settings);
      consumptionSettings.renderSettings(settings);
      stepColumns.renderSettings(settings);

      syncAllStructureSections();
    }

    function refreshLabels() {
      closeCanvasMenu();
      patchAttr(thirdNavBar, 'aria-label', t('settings.str.thirdTabAria'));
      for (const entry of thirdNavBtnMap.values()) {
        patchText(entry.labelEl, t(entry.labelKey));
      }

      mountSettings.refreshLabels();
      cliSettings.refreshLabels();

      hoverSettings.refreshLabels();
      overviewSettings.refreshLabels();
      consumptionSettings.refreshLabels();
      stepColumns.refreshLabels();

      syncMountSectionMeta();
      syncCliSectionMeta();
      syncHoverSectionMeta();
      syncOverviewSectionMeta();
      syncConsumptionSectionMeta();
      syncStepsSectionMeta();
    }

    let wasStructureVisible = isStructureVisible();
    const unsubUi = uiStore.subscribe(
      (st) => ({
        activeView: getVisibleMonitorView(st),
        settingsSubTab: st.settingsSubTab,
        settingsStructureTab: st.settingsStructureTab,
      }),
      (slice) => {
        const nowVisible =
          slice.activeView === 'settings' && slice.settingsSubTab === 'structure';
        const enteredStructure = nowVisible && !wasStructureVisible;
        if (!nowVisible) {
          closeCanvasMenu();
        }
        wasStructureVisible = nowVisible;
        if (normalizeStructureTabKey(slice.settingsStructureTab) !== activeThirdTab) {
          applyActiveThirdTab(slice.settingsStructureTab);
        } else {
          if (enteredStructure) {
            refreshActivePreview();
          }
          syncPreviewTickers();
        }
      }
    );

    syncMountSectionMeta();
    syncCliSectionMeta();
    syncHoverSectionMeta();
    syncOverviewSectionMeta();
    syncConsumptionSectionMeta();
    syncStepsSectionMeta();
    applyActiveThirdTab(activeThirdTab);

    onCleanup(() => {
      disposed = true;
      unsubUi();
      canvasMenu.destroy();
      stepColumns.destroy();
      consumptionSettings.destroy();
      overviewSettings.destroy();
      hoverSettings.destroy();
      cliSettings.destroy();
      mountSettings.destroy();
    });

    return {
      el: rootEl,
      refs: {
        thirdNavBar,
        canvasMenu,
        capsulePreviewWidget,
        mountAddSlot,
        mountBridgeNotice,
        hoverPreviewHost,
        hoverModuleAddSlot,
        hoverMetricOverflowStrip,
        overviewPreviewHost,
        overviewModuleAddSlot,
        overviewMetricOverflowStrip,
        stepTablePreview,
        stepColAddSlot,
        windowMountSelect,
        capsuleHoverModeToggle,
        contextAgentModeToggle,
        cliCapsuleToggle,
        cliSection,
        cliStatusGroupEl,
        cliStatusDetailEl,
        cliPreviewEl,
        cliAddSlot,
        cliStatusFooterEl,
        cliStatusHintEl,
        cliStatusActionBtn,
        hoverMetricRowsSwitch,
        hoverMetricTextModeSwitch,
        hoverSyncOverviewToggle,
        overviewMetricRowsSwitch,
        overviewMetricTextModeSwitch,
        quotaDisplayModeToggle,
        quotaResetTimeFormatToggle,
        quotaPaceMarkerToggle,
        stepTurnRailToggle,
        stepAgentBadgeToggle,
        stepFilterToolbarToggle,
        stepSafetyReviewToggle,
        mountSection,
        hoverSection,
        overviewSection,
        consumptionSection,
        consumptionPreviewHost,
        consumptionModuleAddSlot,
        consumptionDefaultRangeSelect,
        stepsSection,
        renderSettings,
        refreshLabels,
      },
    };
  },
});
