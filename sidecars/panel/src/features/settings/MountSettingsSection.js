/**
 * @fileoverview Host mount, capsule slots and popover-width settings with the real capsule preview.
 */
import { isSameList, hasUnusedOption, createCanvasAddSlot } from './structurePreviewControls.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { resolvePopupBoundaryRect } from '../../core/geometry.js';
import { t } from '../../i18n/index.js';
import {
  getCapsuleMetricOptions,
  resolveQuotaSlotWindowCapabilities,
} from '../../registries/metricRegistry.js';
import { createDynamicWidgetHost } from '../../registries/widgetRegistry.js';
import {
  CAPSULE_PCT_SLOT_KEYS,
  CAPSULE_QUOTA_WINDOW_SLOT_KEYS,
  DEFAULT_CAPSULE_CLICK_ACTION,
  DEFAULT_CAPSULE_HOVER_MODE,
  DEFAULT_CONTEXT_AGENT_MODE as DEFAULT_CLIENT_CONTEXT_AGENT_MODE,
  DEFAULT_HOVER_INTERACTIVE,
  DEFAULT_MULTI_SESSION_CAPSULE_STYLE,
  DEFAULT_POPOVER_WIDTH as DEFAULT_CLIENT_POPOVER_WIDTH,
  DEFAULT_TOPBAR_MULTI_SESSION_MODE as DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE,
  DEFAULT_TOPBAR_SLOTS as DEFAULT_CLIENT_TOPBAR_SLOTS,
  MAX_POPOVER_WIDTH as MAX_CLIENT_POPOVER_WIDTH,
  MIN_POPOVER_WIDTH as MIN_CLIENT_POPOVER_WIDTH,
  deriveMountSettingsFromItemZones,
  isComposerMountZone,
  normalizeCapsuleClickAction,
  normalizeCapsuleHoverMode,
  normalizeCapsuleItemZones,
  normalizeCapsuleSlotConfigs,
  normalizeContextAgentMode as normalizeClientContextAgentMode,
  normalizeHoverInteractive,
  normalizeHoverModules,
  normalizeMultiSessionCapsuleStyle,
  normalizePopoverWidth as normalizeClientPopoverWidth,
  normalizePopoverWidthMode as normalizeClientPopoverWidthMode,
  normalizeTopbarMultiSessionMode as normalizeClientTopbarMultiSessionMode,
  normalizeTopbarCapsuleSlots as normalizeClientTopbarSlots,
  normalizeVsCodeMountMode as normalizeClientVsCodeMountMode,
  normalizeWindowMountMode as normalizeClientWindowMountMode,
  resolveCapsuleSlotConfig,
  resolveMetricStageFamilyForKey,
} from '../../../shared/settings-normalization.mjs';
import { uiStore } from '../../store/uiStore.js';
import { isForceTopbarOverlay, isVsCodeExtensionHost } from '../../../shared/window-bridge-protocol.mjs';
import { BridgeStatusNotice } from '../../components/settings/BridgeStatusNotice.js';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { CustomNumberInput } from '../../components/ui/CustomNumberInput.js';
import { CustomScrollbar } from '../../components/ui/CustomScrollbar.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import { CapsuleBarWidget } from '../../components/widgets/CapsuleBarWidget.js';
import { ContextWindowWidget } from '../../components/widgets/ContextWindowWidget.js';
import { MetricMatrixWidget } from '../../components/widgets/MetricMatrixWidget.js';
import { QuotaPoolsWidget } from '../../components/widgets/QuotaPoolsWidget.js';

function getMountModeOptions() {
  if (isVsCodeExtensionHost()) {
    const lockedTopbar = isForceTopbarOverlay();
    return [
      {
        value: 'composer',
        label: t('settings.str.mountVsCodeComposer'),
        disabled: lockedTopbar,
      },
      { value: 'dual', label: t('settings.str.mountVsCodeTopbar') },
    ];
  }
  return [
    { value: 'dual', label: t('settings.str.mountDual') },
    { value: 'composer', label: t('settings.str.mountComposer') },
    { value: 'sidebar', label: t('settings.str.mountSidebar') },
  ];
}

function getPopoverWidthModeOptions() {
  return [
    { value: 'auto', label: t('settings.str.popoverWidthAuto') },
    { value: 'custom', label: t('settings.str.popoverWidthCustom') },
  ];
}

function getContextAgentModeOptions() {
  return [
    { value: 'main', label: t('settings.str.contextAgentMain') },
    { value: 'auto', label: t('settings.str.contextAgentAuto') },
  ];
}

function getMultiSessionModeOptions() {
  return [
    { value: 'show', label: t('settings.str.show') },
    { value: 'running_only', label: t('settings.str.runningOnly') },
    { value: 'hide', label: t('settings.str.hide') },
  ];
}

function getMultiSessionStyleOptions() {
  return [
    { value: 'full', label: t('settings.str.multiStyleFull') },
    { value: 'compact_count', label: t('settings.str.multiStyleCount') },
    { value: 'dot_only', label: t('settings.str.multiStyleDot') },
  ];
}

function getCapsuleHoverModeOptions() {
  return [
    { value: 'overview', label: t('settings.str.hoverModeOverview') },
    { value: 'slot', label: t('settings.str.hoverModeSlot') },
    { value: 'off', label: t('settings.str.off') },
  ];
}

function getCapsuleClickActionOptions() {
  return [
    { value: 'toggle_panel', label: t('settings.str.clickActionToggle') },
    { value: 'slot_target', label: t('settings.str.clickActionSlot') },
    { value: 'none', label: t('settings.str.clickActionNone') },
  ];
}

function bindSegmentHoverPreview(segEl, onHoverVal) {
  if (!segEl?.addEventListener) return () => {};
  const onOver = (e) => {
    const btn = e?.target?.closest?.('.seg-btn');
    if (btn && segEl.contains(btn)) {
      const val = btn.getAttribute('data-seg-value');
      if (val) onHoverVal(val);
    }
  };
  const onLeave = () => onHoverVal(null);
  segEl.addEventListener('mouseover', onOver);
  segEl.addEventListener('mouseleave', onLeave);
  return () => {
    segEl.removeEventListener('mouseover', onOver);
    segEl.removeEventListener('mouseleave', onLeave);
  };
}

function mapCapsuleSlotToMetricKey(slotKey) {
  if (slotKey === 'cost') return 'step_cost';
  return slotKey;
}

function mapCapsuleSlotToQuotaFamily(slotKey) {
  if (slotKey === 'gemini_quota' || slotKey === 'gemini_5h' || slotKey === 'gemini_weekly') {
    return 'gemini';
  }
  if (slotKey === 'claude_quota' || slotKey === 'claude_5h' || slotKey === 'claude_weekly') {
    return 'claude';
  }
  if (slotKey === 'argon_weekly') return 'argon';
  return '';
}

export function MountSettingsSection({
  canvasMenu,
  closeCanvasMenu,
  buildDraftTelemetry,
  isStructureVisible,
  persistStructurePatch,
  onLayoutChange,
  refreshCliPreview,
  sharedStyleBus = null,
}) {
  let visible = false;
  let latestSettings = null;
  let latestWindowBridge = null;
  let latestHostPlatform = 'win32';
  let latestQuotas = null;
  let draftWindowMountMode = isVsCodeExtensionHost()
    ? isForceTopbarOverlay()
      ? 'dual'
      : 'composer'
    : 'dual';
  let lastActiveWindowMountMode = draftWindowMountMode === 'composer' ? 'composer' : 'dual';
  let draftPopoverWidthMode = 'auto';
  let draftPopoverWidth = DEFAULT_CLIENT_POPOVER_WIDTH;
  let draftTopbarMultiSessionMode = DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE;
  let draftMultiSessionCapsuleStyle = DEFAULT_MULTI_SESSION_CAPSULE_STYLE;
  let draftContextAgentMode = DEFAULT_CLIENT_CONTEXT_AGENT_MODE;
  let draftTopbarSlots = [...DEFAULT_CLIENT_TOPBAR_SLOTS];
  let draftCapsuleHoverMode = DEFAULT_CAPSULE_HOVER_MODE;
  let draftHoverInteractive = DEFAULT_HOVER_INTERACTIVE;
  let draftCapsuleClickAction = DEFAULT_CAPSULE_CLICK_ACTION;
  let draftCapsuleSlotConfigs = {};
  let draftCapsuleItemZones = {};
  let hoveredSlotKey = '';
  let editingSlotIdx = -1;
  let editingSlotKey = '';
  let hoverOptionPreview = null;
  let previewHoverLeaveTimer = null;
  // --- Pane 1: 挂载与胶囊栏 (`mount`) ---
  function commitTopbarSlots(nextSlots, nextItemZones = null) {
    draftTopbarSlots = normalizeClientTopbarSlots(nextSlots);
    const patch = { topbarCapsuleSlots: draftTopbarSlots };
    if (nextItemZones !== null) {
      draftCapsuleItemZones = normalizeCapsuleItemZones(nextItemZones);
      patch.capsuleItemZones = draftCapsuleItemZones;
    }
    sharedStyleBus?.markCustomMutated?.();
    syncMountSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(mountSection, patch);
  }

  function commitMountLayout({
    topbarCapsuleSlots,
    capsuleItemZones,
    windowMountMode,
    enableWindowOverlay,
  }) {
    const nextSlots = normalizeClientTopbarSlots(topbarCapsuleSlots);
    const nextZones = normalizeCapsuleItemZones(capsuleItemZones);
    draftTopbarSlots = nextSlots;
    draftCapsuleItemZones = nextZones;

    const vsCodeHost = isVsCodeExtensionHost();
    const forceTopbar = vsCodeHost && isForceTopbarOverlay();
    const patch = {
      topbarCapsuleSlots: nextSlots,
      capsuleItemZones: nextZones,
    };
    if (vsCodeHost) {
      if (!forceTopbar) {
        const nextVsMode = normalizeClientVsCodeMountMode(windowMountMode);
        draftWindowMountMode = nextVsMode;
        patch.vsCodeMountMode = nextVsMode;
      }
    } else {
      const nextMode = normalizeClientWindowMountMode(windowMountMode, enableWindowOverlay);
      draftWindowMountMode = nextMode;
      if (nextMode !== 'sidebar') {
        lastActiveWindowMountMode = nextMode;
      }
      patch.windowMountMode = nextMode;
      patch.enableWindowOverlay = nextMode !== 'sidebar';
    }
    sharedStyleBus?.markCustomMutated?.();
    syncMountSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(mountSection, patch);
  }

  function commitCapsuleSlotConfig(slotKey, partial) {
    const cur = resolveCapsuleSlotConfig(slotKey, { capsuleSlotConfigs: draftCapsuleSlotConfigs });
    draftCapsuleSlotConfigs = normalizeCapsuleSlotConfigs({
      ...draftCapsuleSlotConfigs,
      [slotKey]: { ...cur, ...partial },
    });
    sharedStyleBus?.markCustomMutated?.();
    syncMountSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(mountSection, { capsuleSlotConfigs: draftCapsuleSlotConfigs });
  }

  function buildPreviewDraftTelemetry() {
    const base = buildDraftTelemetry();
    if (!hoverOptionPreview || !base?.settings) return base;
    const nextSettings = { ...base.settings };
    if (hoverOptionPreview.overrideSlotKey && editingSlotIdx >= 0) {
      const swapped = applyCanvasSlotSelection(
        draftTopbarSlots,
        editingSlotIdx,
        hoverOptionPreview.overrideSlotKey
      );
      if (swapped) {
        nextSettings.topbarCapsuleSlots = swapped;
      }
    }
    if (hoverOptionPreview.configPartial && editingSlotKey) {
      const cur = resolveCapsuleSlotConfig(editingSlotKey, {
        capsuleSlotConfigs: draftCapsuleSlotConfigs,
      });
      nextSettings.capsuleSlotConfigs = normalizeCapsuleSlotConfigs({
        ...draftCapsuleSlotConfigs,
        [editingSlotKey]: { ...cur, ...hoverOptionPreview.configPartial },
      });
    }
    return { ...base, settings: nextSettings };
  }

  function applyHoverOptionPreview(nextPreview) {
    hoverOptionPreview = nextPreview || null;
    refreshMountPreview();
  }

  function openTopbarSlotMenu(slotIdx, slotKey, anchorEl) {
    const options = getCapsuleMetricOptions({
      quotas: latestQuotas,
      selectedSlots: draftTopbarSlots,
      settings: latestSettings,
      includeCacheTtl: true,
    });
    const disposers = [];
    const afterContent = [];
    const slotCfg = resolveCapsuleSlotConfig(slotKey, {
      capsuleSlotConfigs: draftCapsuleSlotConfigs,
    });
    const densitySeg = SegmentedControl({
      ariaLabel: t('settings.str.slotDensityLabel'),
      modelValue: slotCfg.density,
      options: [
        { value: 'full', label: t('settings.str.densityFull') },
        { value: 'compact', label: t('settings.str.densityCompact') },
      ],
      onUpdateModelValue: (val) => {
        hoverOptionPreview = null;
        commitCapsuleSlotConfig(slotKey, { density: val });
      },
    });
    disposers.push(
      bindSegmentHoverPreview(densitySeg.el, (val) =>
        applyHoverOptionPreview(val ? { configPartial: { density: val } } : null)
      ),
      () => densitySeg.destroy()
    );

    const styleRows = [
      h('div', { className: 'canvas-menu-section-row' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.slotDensityLabel') }),
        densitySeg.el,
      ]),
    ];

    if (CAPSULE_PCT_SLOT_KEYS.includes(slotKey)) {
      const graphicSeg = SegmentedControl({
        ariaLabel: t('settings.str.slotGraphicLabel'),
        modelValue: slotCfg.graphic,
        options: [
          { value: 'ring', label: t('settings.str.graphicRing') },
          { value: 'bar', label: t('settings.str.graphicBar') },
          { value: 'text', label: t('settings.str.graphicText') },
        ],
        onUpdateModelValue: (val) => {
          hoverOptionPreview = null;
          commitCapsuleSlotConfig(slotKey, { graphic: val });
        },
      });
      disposers.push(
        bindSegmentHoverPreview(graphicSeg.el, (val) =>
          applyHoverOptionPreview(val ? { configPartial: { graphic: val } } : null)
        ),
        () => graphicSeg.destroy()
      );
      styleRows.push(
        h('div', { className: 'canvas-menu-section-row' }, [
          h('span', { className: 'canvas-menu-section-label', text: t('settings.str.slotGraphicLabel') }),
          graphicSeg.el,
        ])
      );
    }

    if (CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(slotKey)) {
      const windowCaps = resolveQuotaSlotWindowCapabilities(slotKey, latestQuotas);
      if (windowCaps.hasMultipleWindows) {
        const quotaWindowSeg = SegmentedControl({
          ariaLabel: t('settings.str.slotQuotaWindowLabel'),
          modelValue: slotCfg.quotaWindow || 'both',
          options: [
            { value: 'both', label: t('settings.str.quotaWindowBoth') },
            { value: '5h', label: t('settings.str.quotaWindow5h') },
            { value: 'weekly', label: t('settings.str.quotaWindowWeekly') },
          ],
          onUpdateModelValue: (val) => {
            hoverOptionPreview = null;
            commitCapsuleSlotConfig(slotKey, { quotaWindow: val });
          },
        });
        disposers.push(
          bindSegmentHoverPreview(quotaWindowSeg.el, (val) =>
            applyHoverOptionPreview(val ? { configPartial: { quotaWindow: val } } : null)
          ),
          () => quotaWindowSeg.destroy()
        );
        styleRows.push(
          h('div', { className: 'canvas-menu-section-row' }, [
            h('span', {
              className: 'canvas-menu-section-label',
              text: t('settings.str.slotQuotaWindowLabel'),
            }),
            quotaWindowSeg.el,
          ])
        );
      }
    }

    if (slotKey === 'context') {
      const hoverLegendSeg = SegmentedControl({
        ariaLabel: t('settings.str.slotContextLegendLabel'),
        modelValue: slotCfg.hoverLegendMode,
        options: [
          { value: 'detailed_list', label: t('settings.str.ctxLegendDetailedList') },
          { value: 'detailed', label: t('settings.str.ctxLegendDetailed') },
          { value: 'hidden', label: t('settings.str.hide') },
        ],
        onUpdateModelValue: (val) => {
          hoverOptionPreview = null;
          commitCapsuleSlotConfig(slotKey, { hoverLegendMode: val });
        },
      });
      disposers.push(
        bindSegmentHoverPreview(hoverLegendSeg.el, (val) =>
          applyHoverOptionPreview(val ? { configPartial: { hoverLegendMode: val } } : null)
        ),
        () => hoverLegendSeg.destroy()
      );
      styleRows.push(
        h('div', { className: 'canvas-menu-section-row' }, [
          h('span', {
            className: 'canvas-menu-section-label',
            text: t('settings.str.slotContextLegendLabel'),
          }),
          hoverLegendSeg.el,
        ])
      );
    }

    afterContent.push(h('div', { className: 'canvas-menu-section' }, styleRows));

    const stageFamily = resolveMetricStageFamilyForKey(slotKey);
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
          sharedStyleBus.commitMetricStageRules(mountSection, nextMap);
        },
        onResize: () => canvasMenu.refreshLayout?.(),
      });
      disposers.push(() => stageEd.destroy());
      afterContent.push(stageEd.el);
    }

    const hasSidePreview = draftCapsuleHoverMode !== 'off';
    const opened = canvasMenu.open({
      anchorEl,
      mode: 'replace',
      wide: true,
      besidePreview: hasSidePreview,
      align: hasSidePreview ? 'host-left' : 'left',
      ignoreOutsideEls: [liveHoverHostEl],
      title: t('settings.str.canvasSwitchMetricTitle'),
      currentValue: slotKey,
      items: draftTopbarSlots,
      options,
      afterContent,
      canRemove: draftTopbarSlots.length > 1,
      minRemoveHint: t('settings.slot.minReached', { min: 1 }),
      onHoverOption: (val) =>
        applyHoverOptionPreview(val ? { overrideSlotKey: val } : null),
      onLayout: () => positionMountLiveHover(),
      onSelect: (nextVal) => {
        hoverOptionPreview = null;
        const prevKey = draftTopbarSlots[slotIdx];
        const next = applyCanvasSlotSelection(draftTopbarSlots, slotIdx, nextVal);
        if (next) {
          let nextZones = null;
          if (prevKey && nextVal && prevKey !== nextVal && draftCapsuleItemZones[prevKey]) {
            nextZones = { ...draftCapsuleItemZones };
            nextZones[nextVal] = nextZones[prevKey];
            delete nextZones[prevKey];
          }
          commitTopbarSlots(next, nextZones);
        }
      },
      onRemove: () => {
        hoverOptionPreview = null;
        if (draftTopbarSlots.length <= 1) return;
        const removedKey = draftTopbarSlots[slotIdx];
        const nextSlots = draftTopbarSlots.filter((_, idx) => idx !== slotIdx);
        if (Object.keys(draftCapsuleItemZones).length > 0 || removedKey) {
          const fallbackZone = draftWindowMountMode === 'composer' ? 'composer_right_start' : 'topbar';
          const effectiveMap = {};
          if (draftTopbarMultiSessionMode !== 'hide') {
            effectiveMap.multi = draftCapsuleItemZones.multi || fallbackZone;
          }
          for (const key of nextSlots) {
            effectiveMap[key] = draftCapsuleItemZones[key] || fallbackZone;
          }
          const derived = deriveMountSettingsFromItemZones(effectiveMap, nextSlots, {
            includeMulti: draftTopbarMultiSessionMode !== 'hide',
            fallbackZone,
          });
          commitMountLayout({
            topbarCapsuleSlots: nextSlots,
            capsuleItemZones: derived.capsuleItemZones,
            windowMountMode: derived.windowMountMode,
            enableWindowOverlay: derived.enableWindowOverlay,
          });
          return;
        }
        commitTopbarSlots(nextSlots);
      },
      onCloseCleanup: () => {
        editingSlotIdx = -1;
        editingSlotKey = '';
        const hadPreview = Boolean(hoverOptionPreview);
        hoverOptionPreview = null;
        for (const fn of disposers) fn();
        hideMountLiveHover();
        if (hadPreview) refreshMountPreview();
      },
    });
    if (!opened) {
      for (const fn of disposers) fn();
      return;
    }
    cancelMountHoverHide();
    editingSlotIdx = slotIdx;
    editingSlotKey = slotKey;
    hoveredSlotKey = '';
    hoverOptionPreview = null;
    renderMountLiveHover(slotKey);
  }

  function openMultiSessionMenu(anchorEl) {
    hideMountLiveHover();
    const disposers = [];
    const condSeg = SegmentedControl({
      ariaLabel: t('settings.str.multiToggle'),
      modelValue: draftTopbarMultiSessionMode,
      options: getMultiSessionModeOptions(),
      onUpdateModelValue: (val) => {
        draftTopbarMultiSessionMode = normalizeClientTopbarMultiSessionMode(val);
        sharedStyleBus?.markCustomMutated?.();
        syncMountSectionMeta();
        void persistStructurePatch(mountSection, {
          topbarMultiSessionMode: draftTopbarMultiSessionMode,
          showTopbarMultiSession: draftTopbarMultiSessionMode !== 'hide',
        });
      },
    });
    const styleSeg = SegmentedControl({
      ariaLabel: t('settings.str.multiStyleLabel'),
      modelValue: draftMultiSessionCapsuleStyle,
      options: getMultiSessionStyleOptions(),
      onUpdateModelValue: (val) => {
        draftMultiSessionCapsuleStyle = normalizeMultiSessionCapsuleStyle(val);
        sharedStyleBus?.markCustomMutated?.();
        syncMountSectionMeta();
        void persistStructurePatch(mountSection, {
          multiSessionCapsuleStyle: draftMultiSessionCapsuleStyle,
        });
      },
    });
    disposers.push(() => condSeg.destroy(), () => styleSeg.destroy());

    const content = h('div', { className: 'canvas-menu-section is-last' }, [
      h('div', { className: 'canvas-menu-section-row' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.multiToggle') }),
        condSeg.el,
      ]),
      h('div', { className: 'canvas-menu-section-row' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.multiStyleLabel') }),
        styleSeg.el,
      ]),
    ]);

    canvasMenu.open({
      anchorEl,
      mode: 'inspect',
      wide: true,
      title: t('settings.str.multiToggle'),
      beforeContent: content,
      canRemove: true,
      onRemove: () => {
        draftTopbarMultiSessionMode = 'hide';
        sharedStyleBus?.markCustomMutated?.();
        syncMountSectionMeta();
        void persistStructurePatch(mountSection, {
          topbarMultiSessionMode: 'hide',
          showTopbarMultiSession: false,
        });
      },
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  // Live hover preview panel mounted right beneath the capsule preview
  const liveHoverTitleEl = h('span', { text: '' });
  const liveHoverBodyEl = h('div', { className: 'wm-hover-widgets' });
  const liveHoverScrollbar = CustomScrollbar({
    contentEl: liveHoverBodyEl,
    className: 'mount-live-hover-scroll-host is-compact-scroll',
  });
  const liveHoverCardEl = h(
    'div',
    {
      className: 'mount-live-hover-card',
      onMouseenter: () => cancelMountHoverHide(),
      onMouseleave: () => scheduleMountHoverHide(),
    },
    [h('div', { className: 'mount-live-hover-head' }, [liveHoverTitleEl]), liveHoverScrollbar.el]
  );
  const liveHoverHostEl = h('div', { className: 'mount-live-hover-host', hidden: true }, [
    liveHoverCardEl,
  ]);
  let liveHoverWidgetKind = '';
  let liveHoverWidgetInst = null;

  function destroyLiveHoverWidget() {
    if (liveHoverWidgetInst) {
      liveHoverWidgetInst.destroy?.();
      liveHoverWidgetInst = null;
    }
    liveHoverWidgetKind = '';
    liveHoverBodyEl.textContent = '';
  }

  function cancelMountHoverHide() {
    if (previewHoverLeaveTimer) {
      clearTimeout(previewHoverLeaveTimer);
      previewHoverLeaveTimer = null;
    }
  }

  function resetMountLiveHoverPosition() {
    if (!liveHoverHostEl?.style) return;
    liveHoverHostEl.style.left = '';
    liveHoverHostEl.style.right = '';
    liveHoverHostEl.style.top = '';
    liveHoverHostEl.style.width = '';
    liveHoverHostEl.style.maxWidth = '';
    if (liveHoverCardEl?.style) {
      liveHoverCardEl.style.maxHeight = '';
    }
    patchClasses(liveHoverHostEl, { 'is-beside-menu': false });
  }

  function positionMountLiveHover() {
    if (!liveHoverHostEl || liveHoverHostEl.hasAttribute('hidden')) return;
    const isMenuOpen = Boolean(editingSlotKey && canvasMenu.isOpen?.());
    if (!isMenuOpen) {
      resetMountLiveHoverPosition();
      liveHoverScrollbar.refresh({ sync: true });
      liveHoverScrollbar.refresh();
      return;
    }
    const stageRect = mountPreviewStageEl?.getBoundingClientRect?.();
    const menuRect = canvasMenu.el?.getBoundingClientRect?.();
    if (
      !stageRect ||
      !menuRect ||
      !(stageRect.width > 0) ||
      !(menuRect.width > 0 && menuRect.height > 0)
    ) {
      patchClasses(liveHoverHostEl, { 'is-beside-menu': true });
      liveHoverScrollbar.refresh({ sync: true });
      liveHoverScrollbar.refresh();
      return;
    }
    const bound = resolvePopupBoundaryRect(mountPreviewStageEl) || stageRect;
    const margin = bound === stageRect ? 0 : 6;
    const gap = 6;
    const safeLeft = bound.left + margin;
    const safeRight = bound.right - margin;
    const safeTop = bound.top + margin;
    const safeBottom = bound.bottom - margin;
    const availRight = Math.floor(safeRight - menuRect.right - gap);
    const availLeft = Math.floor(menuRect.left - safeLeft - gap);
    const clampedTop = Math.max(safeTop, menuRect.top);
    const topOffset = Math.round(clampedTop - stageRect.top);
    const sideMaxH = Math.max(140, Math.min(440, Math.floor(safeBottom - clampedTop)));
    const minSideW = 196;
    patchClasses(liveHoverHostEl, { 'is-beside-menu': true });
    if (availRight >= minSideW) {
      const leftOffset = Math.round(menuRect.right - stageRect.left + gap);
      liveHoverHostEl.style.top = `${topOffset}px`;
      liveHoverHostEl.style.left = `${leftOffset}px`;
      liveHoverHostEl.style.right = 'auto';
      liveHoverHostEl.style.width = `${availRight}px`;
      liveHoverHostEl.style.maxWidth = `${availRight}px`;
      if (liveHoverCardEl?.style) {
        liveHoverCardEl.style.maxHeight = `${sideMaxH}px`;
      }
    } else if (availLeft >= minSideW) {
      const leftOffset = Math.round(safeLeft - stageRect.left);
      liveHoverHostEl.style.top = `${topOffset}px`;
      liveHoverHostEl.style.left = `${leftOffset}px`;
      liveHoverHostEl.style.right = 'auto';
      liveHoverHostEl.style.width = `${availLeft}px`;
      liveHoverHostEl.style.maxWidth = `${availLeft}px`;
      if (liveHoverCardEl?.style) {
        liveHoverCardEl.style.maxHeight = `${sideMaxH}px`;
      }
    } else {
      const fullW = Math.max(160, Math.floor(safeRight - safeLeft));
      const spaceBelowMenu = Math.max(0, Math.floor(safeBottom - menuRect.bottom - gap));
      const spaceAboveMenu = Math.max(0, Math.floor(menuRect.top - safeTop - gap));
      const placeAbove = spaceBelowMenu < 160 && spaceAboveMenu > spaceBelowMenu;
      const fallbackTop = placeAbove
        ? Math.round(safeTop - stageRect.top)
        : Math.round(menuRect.bottom - stageRect.top + gap);
      const fallbackMaxH = Math.max(
        120,
        Math.min(440, placeAbove ? spaceAboveMenu : spaceBelowMenu)
      );
      liveHoverHostEl.style.top = `${fallbackTop}px`;
      liveHoverHostEl.style.left = `${Math.round(safeLeft - stageRect.left)}px`;
      liveHoverHostEl.style.right = 'auto';
      liveHoverHostEl.style.width = `${fullW}px`;
      liveHoverHostEl.style.maxWidth = `${fullW}px`;
      if (liveHoverCardEl?.style) {
        liveHoverCardEl.style.maxHeight = `${fallbackMaxH}px`;
      }
    }
    liveHoverScrollbar.refresh({ sync: true });
    liveHoverScrollbar.refresh();
  }

  function hideMountLiveHover() {
    cancelMountHoverHide();
    hoveredSlotKey = '';
    resetMountLiveHoverPosition();
    patchAttr(liveHoverHostEl, 'hidden', true);
    liveHoverWidgetInst?.pauseTickers?.();
  }

  function scheduleMountHoverHide() {
    cancelMountHoverHide();
    if (editingSlotKey && canvasMenu.isOpen?.()) {
      hoveredSlotKey = '';
      renderMountLiveHover(hoverOptionPreview?.overrideSlotKey || editingSlotKey);
      return;
    }
    previewHoverLeaveTimer = setTimeout(() => {
      previewHoverLeaveTimer = null;
      if (editingSlotKey && canvasMenu.isOpen?.()) {
        hoveredSlotKey = '';
        renderMountLiveHover(hoverOptionPreview?.overrideSlotKey || editingSlotKey);
        return;
      }
      hideMountLiveHover();
    }, 140);
  }

  function renderMountLiveHover(slotKey, prebuiltMockData = null) {
    if (!slotKey || draftCapsuleHoverMode === 'off' || !isStructureVisible() || !visible) {
      hideMountLiveHover();
      return;
    }
    const mockData = prebuiltMockData || buildPreviewDraftTelemetry();
    if (draftCapsuleHoverMode === 'overview') {
      const hoverMods = normalizeHoverModules(mockData?.settings?.hoverModules);
      if (hoverMods.length === 0) {
        hideMountLiveHover();
        return;
      }
      if (liveHoverWidgetKind !== 'overview') {
        destroyLiveHoverWidget();
        liveHoverWidgetKind = 'overview';
        liveHoverWidgetInst = createDynamicWidgetHost({
          containerEl: liveHoverBodyEl,
          mode: 'hover',
          preview: true,
          hoverInteractive: draftHoverInteractive,
          isVisibleFn: () => !liveHoverHostEl.hasAttribute('hidden'),
          initialModuleKeys: hoverMods,
        });
      }
      patchClasses(liveHoverCardEl, { 'is-single-metric': false });
      patchText(liveHoverTitleEl, t('settings.str.liveHoverOverviewCaption'));
      liveHoverWidgetInst.update({ moduleKeys: hoverMods, data: mockData });
      patchAttr(liveHoverHostEl, 'hidden', false);
      positionMountLiveHover();
      return;
    }

    // Single-slot hover mode ('slot')
    const isCtx = slotKey === 'context' || slotKey === 'cache_ttl';
    const isQuota =
      slotKey === 'quota_auto' ||
      slotKey === 'quota_current' ||
      slotKey === 'gemini_quota' ||
      slotKey === 'claude_quota' ||
      slotKey === 'gemini_5h' ||
      slotKey === 'gemini_weekly' ||
      slotKey === 'argon_weekly' ||
      slotKey === 'claude_5h' ||
      slotKey === 'claude_weekly';
    const targetKind = isCtx ? 'slot_ctx' : isQuota ? 'slot_quota' : 'slot_metric';
    if (liveHoverWidgetKind !== targetKind) {
      destroyLiveHoverWidget();
      liveHoverWidgetKind = targetKind;
      if (targetKind === 'slot_ctx') {
        liveHoverWidgetInst = ContextWindowWidget({
          mode: 'hover',
          singleSlot: true,
          interactiveInspector: false,
          hoverInteractive: true,
          preview: true,
        });
        liveHoverBodyEl.appendChild(liveHoverWidgetInst.el);
      } else if (targetKind === 'slot_quota') {
        liveHoverWidgetInst = QuotaPoolsWidget({
          mode: 'hover',
          compactHover: true,
          hoverInteractive: true,
          preview: true,
        });
        liveHoverBodyEl.appendChild(liveHoverWidgetInst.el);
      } else {
        liveHoverWidgetInst = MetricMatrixWidget({
          mode: 'hover',
          preview: true,
          singleMetricKey: mapCapsuleSlotToMetricKey(slotKey),
        });
        liveHoverBodyEl.appendChild(liveHoverWidgetInst.el);
      }
    }
    if (targetKind === 'slot_quota') {
      liveHoverWidgetInst.refs?.setFilterPoolFamily?.(mapCapsuleSlotToQuotaFamily(slotKey));
    } else if (targetKind === 'slot_metric') {
      liveHoverWidgetInst.refs?.setSingleMetricKey?.(mapCapsuleSlotToMetricKey(slotKey));
    }
    patchClasses(liveHoverCardEl, { 'is-single-metric': targetKind === 'slot_metric' });
    patchText(
      liveHoverTitleEl,
      t('settings.str.liveHoverSlotCaption', { slot: t(`capMetric.${slotKey}`) })
    );
    liveHoverWidgetInst.refs?.update?.({ data: mockData });
    patchAttr(liveHoverHostEl, 'hidden', false);
    positionMountLiveHover();
  }

  const capsulePreviewWidget = CapsuleBarWidget({
    onDragStart: () => {
      hideMountLiveHover();
      closeCanvasMenu();
    },
    onClickSlot: (slotIdx, slotKey, slotEl) => openTopbarSlotMenu(slotIdx, slotKey, slotEl),
    onClickMulti: (btnEl) => openMultiSessionMenu(btnEl),
    onRestoreMulti: () => {
      draftTopbarMultiSessionMode = 'show';
      sharedStyleBus?.markCustomMutated?.();
      syncMountSectionMeta();
      void persistStructurePatch(mountSection, {
        topbarMultiSessionMode: 'show',
        showTopbarMultiSession: true,
      });
    },
    onHoverSlot: (_slotIdx, slotKey) => {
      cancelMountHoverHide();
      hoveredSlotKey = slotKey;
      renderMountLiveHover(slotKey);
    },
    onLeaveCapsule: () => scheduleMountHoverHide(),
    onPreviewSlots: (previewKeys) => {
      draftTopbarSlots = normalizeClientTopbarSlots(previewKeys);
      refreshCliPreview();
    },
    onReorderSlots: commitTopbarSlots,
    onChangeMountLayout: commitMountLayout,
  });

  const mountAddSlot = createCanvasAddSlot({
    dataTarget: 'topbar-slot',
    onClick: (btnEl) => {
      if (draftTopbarSlots.length >= 5) return;
      const options = getCapsuleMetricOptions({
        quotas: latestQuotas,
        selectedSlots: draftTopbarSlots,
        settings: latestSettings,
        includeCacheTtl: true,
      });
      canvasMenu.open({
        anchorEl: btnEl,
        mode: 'add',
        align: 'center',
        title: t('settings.str.canvasAddCapsuleTitle'),
        items: draftTopbarSlots,
        options,
        onSelect: (nextVal) => {
          if (draftTopbarSlots.length >= 5 || draftTopbarSlots.includes(nextVal)) return;
          commitTopbarSlots([...draftTopbarSlots, nextVal]);
        },
      });
    },
  });

  const mountPreviewStageEl = h('div', { className: 'mount-preview-stage' }, [
    capsulePreviewWidget.el,
    liveHoverHostEl,
  ]);
  const mountPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
    mountPreviewStageEl,
    mountAddSlot.el,
  ]);

  const vsCodeHostInitial = isVsCodeExtensionHost();
  const mountModeLabelEl = h('span', {
    className: 'form-label',
    text: vsCodeHostInitial ? t('settings.str.mountMode') : t('settings.str.mountEnabledLabel'),
  });
  const capsuleHoverModeLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.capsuleHoverModeLabel'),
  });
  const hoverInteractiveLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.hoverInteractiveLabel'),
  });
  const capsuleClickActionLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.capsuleClickActionLabel'),
  });
  const popoverWidthLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.popoverWidthLabel'),
  });
  const contextAgentModeLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.contextAgentModeLabel'),
  });
  const windowMountToggle = ToggleSwitch({
    ariaLabelKey: 'settings.str.mountEnabledLabel',
    preset: 'enable',
    modelValue: draftWindowMountMode !== 'sidebar' ? 'on' : 'off',
    onUpdateModelValue: (val) => {
      if (val === 'off') {
        if (draftWindowMountMode !== 'sidebar') {
          lastActiveWindowMountMode = draftWindowMountMode;
        }
        draftWindowMountMode = 'sidebar';
        syncMountSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          windowMountMode: 'sidebar',
          enableWindowOverlay: false,
        });
        return;
      }
      const hasExplicitComposerOnly =
        Object.keys(draftCapsuleItemZones).length > 0 &&
        draftTopbarSlots.every((k) => isComposerMountZone(draftCapsuleItemZones[k])) &&
        (draftTopbarMultiSessionMode === 'hide' ||
          isComposerMountZone(draftCapsuleItemZones.multi));
      const restoredMode =
        lastActiveWindowMountMode === 'composer' || hasExplicitComposerOnly ? 'composer' : 'dual';
      draftWindowMountMode = restoredMode;
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        windowMountMode: restoredMode,
        enableWindowOverlay: true,
      });
    },
  });
  patchAttr(windowMountToggle.el, 'data-mount-toggle', 'window-overlay');

  const windowMountSelect = CustomSelect({
    modelValue: draftWindowMountMode,
    icon: 'dock',
    options: getMountModeOptions(),
    onUpdateModelValue: (val) => {
      if (isVsCodeExtensionHost()) {
        if (isForceTopbarOverlay()) {
          draftWindowMountMode = 'dual';
          syncMountSectionMeta();
          return;
        }
        const nextVsMode = normalizeClientVsCodeMountMode(val);
        draftWindowMountMode = nextVsMode;
        draftCapsuleItemZones = {};
        syncMountSectionMeta();
        onLayoutChange?.();
        void persistStructurePatch(mountSection, {
          vsCodeMountMode: nextVsMode,
          capsuleItemZones: {},
        });
        return;
      }
      const nextMode = normalizeClientWindowMountMode(val);
      draftWindowMountMode = nextMode;
      if (nextMode !== 'sidebar') {
        lastActiveWindowMountMode = nextMode;
      }
      draftCapsuleItemZones = {};
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        windowMountMode: nextMode,
        enableWindowOverlay: nextMode !== 'sidebar',
        capsuleItemZones: {},
      });
    },
  });
  patchAttr(windowMountToggle.el, 'hidden', vsCodeHostInitial);
  patchAttr(windowMountSelect.el, 'hidden', !vsCodeHostInitial);

  const popoverWidthStepper = CustomNumberInput({
    modelValue: draftPopoverWidth,
    min: MIN_CLIENT_POPOVER_WIDTH,
    max: MAX_CLIENT_POPOVER_WIDTH,
    step: 10,
    ariaLabel: t('settings.str.popoverWidthLabel'),
    onUpdateModelValue: (val) => {
      const nextWidth = normalizeClientPopoverWidth(val);
      draftPopoverWidth = nextWidth;
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        popoverWidthMode: draftPopoverWidthMode,
        popoverWidth: draftPopoverWidth,
      });
    },
  });

  const popoverWidthNumWrap = h(
    'span',
    { className: 'settings-number-wrap', hidden: draftPopoverWidthMode !== 'custom' },
    [popoverWidthStepper.el, h('span', { className: 'settings-number-unit', text: 'px' })]
  );

  const popoverWidthModeToggle = SegmentedControl({
    ariaLabel: t('settings.str.popoverWidthLabel'),
    modelValue: draftPopoverWidthMode,
    options: getPopoverWidthModeOptions(),
    onUpdateModelValue: (val) => {
      draftPopoverWidthMode = normalizeClientPopoverWidthMode(val);
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        popoverWidthMode: draftPopoverWidthMode,
        popoverWidth: draftPopoverWidth,
      });
    },
  });

  const contextAgentModeToggle = SegmentedControl({
    ariaLabel: t('settings.str.contextAgentModeLabel'),
    modelValue: draftContextAgentMode,
    options: getContextAgentModeOptions(),
    onUpdateModelValue: (val) => {
      const nextMode = normalizeClientContextAgentMode(val);
      draftContextAgentMode = nextMode;
      uiStore.setState({ ctxInspectorAgentId: nextMode });
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, {
        contextAgentMode: nextMode,
      });
    },
  });

  const capsuleHoverModeToggle = SegmentedControl({
    ariaLabel: t('settings.str.capsuleHoverModeLabel'),
    modelValue: draftCapsuleHoverMode,
    options: getCapsuleHoverModeOptions(),
    onUpdateModelValue: (val) => {
      draftCapsuleHoverMode = normalizeCapsuleHoverMode(val);
      sharedStyleBus?.markCustomMutated?.();
      if (draftCapsuleHoverMode === 'off') hideMountLiveHover();
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(mountSection, { capsuleHoverMode: draftCapsuleHoverMode });
    },
  });

  const hoverInteractiveToggle = ToggleSwitch({
    ariaLabelKey: 'settings.str.hoverInteractiveLabel',
    preset: 'enable',
    modelValue: draftHoverInteractive ? 'on' : 'off',
    onUpdateModelValue: (val) => {
      draftHoverInteractive = val !== 'off';
      sharedStyleBus?.markCustomMutated?.();
      syncMountSectionMeta();
      void persistStructurePatch(mountSection, { hoverInteractive: draftHoverInteractive });
    },
  });

  const capsuleClickActionToggle = SegmentedControl({
    ariaLabel: t('settings.str.capsuleClickActionLabel'),
    modelValue: draftCapsuleClickAction,
    options: getCapsuleClickActionOptions(),
    onUpdateModelValue: (val) => {
      draftCapsuleClickAction = normalizeCapsuleClickAction(val);
      sharedStyleBus?.markCustomMutated?.();
      syncMountSectionMeta();
      void persistStructurePatch(mountSection, { capsuleClickAction: draftCapsuleClickAction });
    },
  });

  const mountBridgeNotice = BridgeStatusNotice({});

  const mountSection = CollapsibleSection({
    collapsible: false,
    icon: 'dock',
    title: t('settings.str.mountSection'),
    badgeText: t('settings.str.mountBadge', { count: draftTopbarSlots.length }),
    onReset: () => {
      closeCanvasMenu();
      hideMountLiveHover();
      const vsCodeHost = isVsCodeExtensionHost();
      const forceTopbar = vsCodeHost && isForceTopbarOverlay();
      draftWindowMountMode = vsCodeHost ? (forceTopbar ? 'dual' : 'composer') : 'dual';
      lastActiveWindowMountMode = draftWindowMountMode === 'composer' ? 'composer' : 'dual';
      draftPopoverWidthMode = 'auto';
      draftPopoverWidth = DEFAULT_CLIENT_POPOVER_WIDTH;
      popoverWidthStepper.setProps({ modelValue: DEFAULT_CLIENT_POPOVER_WIDTH });
      draftTopbarMultiSessionMode = DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE;
      draftMultiSessionCapsuleStyle = DEFAULT_MULTI_SESSION_CAPSULE_STYLE;
      draftContextAgentMode = DEFAULT_CLIENT_CONTEXT_AGENT_MODE;
      draftTopbarSlots = [...DEFAULT_CLIENT_TOPBAR_SLOTS];
      draftCapsuleHoverMode = DEFAULT_CAPSULE_HOVER_MODE;
      draftHoverInteractive = DEFAULT_HOVER_INTERACTIVE;
      draftCapsuleClickAction = DEFAULT_CAPSULE_CLICK_ACTION;
      draftCapsuleSlotConfigs = {};
      draftCapsuleItemZones = {};
      uiStore.setState({ ctxInspectorAgentId: DEFAULT_CLIENT_CONTEXT_AGENT_MODE });
      syncMountSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(
        mountSection,
        {
          ...(vsCodeHost
            ? forceTopbar
              ? {}
              : { vsCodeMountMode: 'composer' }
            : { windowMountMode: 'dual', enableWindowOverlay: true }),
          popoverWidthMode: 'auto',
          popoverWidth: DEFAULT_CLIENT_POPOVER_WIDTH,
          topbarMultiSessionMode: DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE,
          showTopbarMultiSession: true,
          multiSessionCapsuleStyle: DEFAULT_MULTI_SESSION_CAPSULE_STYLE,
          contextAgentMode: DEFAULT_CLIENT_CONTEXT_AGENT_MODE,
          topbarCapsuleSlots: [...DEFAULT_CLIENT_TOPBAR_SLOTS],
          capsuleHoverMode: DEFAULT_CAPSULE_HOVER_MODE,
          hoverInteractive: DEFAULT_HOVER_INTERACTIVE,
          capsuleClickAction: DEFAULT_CAPSULE_CLICK_ACTION,
          capsuleSlotConfigs: {},
          capsuleItemZones: {},
        },
        'settings.resetDone'
      );
    },
    children: [
      mountPreviewCanvas,
      h('div', { className: 'settings-divider' }),
      h('div', { className: 'settings-inline-row' }, [
        mountModeLabelEl,
        windowMountToggle.el,
        windowMountSelect.el,
      ]),
      mountBridgeNotice.el,
      h('div', { className: 'settings-inline-row' }, [
        hoverInteractiveLabelEl,
        hoverInteractiveToggle.el,
      ]),
      h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
        capsuleHoverModeLabelEl,
        capsuleHoverModeToggle.el,
      ]),
      h('div', { className: 'settings-inline-row is-wrap-narrow' }, [
        capsuleClickActionLabelEl,
        capsuleClickActionToggle.el,
      ]),
      h('div', { className: 'settings-inline-row' }, [
        popoverWidthLabelEl,
        h('div', { className: 'settings-inline-controls' }, [
          popoverWidthModeToggle.el,
          popoverWidthNumWrap,
        ]),
      ]),
      h('div', { className: 'settings-inline-row' }, [
        contextAgentModeLabelEl,
        contextAgentModeToggle.el,
      ]),
    ],
  });

  function refreshMountPreview() {
    if (!isStructureVisible() || !visible) return;
    const mockData = buildPreviewDraftTelemetry();
    capsulePreviewWidget.refs.update({ data: mockData });
    refreshCliPreview(mockData);
    const activePreviewSlot =
      hoverOptionPreview?.overrideSlotKey ||
      hoveredSlotKey ||
      (editingSlotKey && canvasMenu.isOpen?.() ? editingSlotKey : '');
    if (activePreviewSlot && (!liveHoverHostEl.hasAttribute('hidden') || editingSlotKey)) {
      renderMountLiveHover(activePreviewSlot, mockData);
    }
  }

  function syncMountSectionMeta() {
    const vsCodeHost = isVsCodeExtensionHost();
    const forceTopbar = vsCodeHost && isForceTopbarOverlay();
    const effectiveDraftMountMode = forceTopbar ? 'dual' : draftWindowMountMode;
    patchText(
      mountModeLabelEl,
      vsCodeHost ? t('settings.str.mountMode') : t('settings.str.mountEnabledLabel')
    );
    patchAttr(windowMountToggle.el, 'hidden', vsCodeHost);
    patchAttr(windowMountSelect.el, 'hidden', !vsCodeHost);
    windowMountToggle.setProps({
      modelValue: effectiveDraftMountMode !== 'sidebar' ? 'on' : 'off',
    });
    windowMountSelect.setProps({
      modelValue: effectiveDraftMountMode,
      options: getMountModeOptions(),
    });
    mountBridgeNotice.refs.update({
      visible: !vsCodeHost && draftWindowMountMode !== 'sidebar',
      windowBridge: latestWindowBridge,
      hostPlatform: latestHostPlatform,
    });
    popoverWidthModeToggle.setProps({
      modelValue: draftPopoverWidthMode,
      options: getPopoverWidthModeOptions(),
    });
    patchAttr(popoverWidthNumWrap, 'hidden', draftPopoverWidthMode !== 'custom');
    if (document?.activeElement !== popoverWidthStepper.refs.textField) {
      popoverWidthStepper.setProps({
        modelValue: draftPopoverWidth,
        ariaLabel: t('settings.str.popoverWidthLabel'),
      });
    }
    contextAgentModeToggle.setProps({
      modelValue: draftContextAgentMode,
      options: getContextAgentModeOptions(),
      ariaLabel: t('settings.str.contextAgentModeLabel'),
    });
    capsuleHoverModeToggle.setProps({
      modelValue: draftCapsuleHoverMode,
      options: getCapsuleHoverModeOptions(),
      ariaLabel: t('settings.str.capsuleHoverModeLabel'),
    });
    hoverInteractiveToggle.setProps({
      modelValue: draftHoverInteractive ? 'on' : 'off',
    });
    capsuleClickActionToggle.setProps({
      modelValue: draftCapsuleClickAction,
      options: getCapsuleClickActionOptions(),
      ariaLabel: t('settings.str.capsuleClickActionLabel'),
    });
    const capsuleOptions = getCapsuleMetricOptions({
      quotas: latestQuotas,
      selectedSlots: draftTopbarSlots,
      settings: latestSettings,
      includeCacheTtl: true,
    });
    mountAddSlot.setState({
      visible:
        draftTopbarSlots.length < 5 && hasUnusedOption(draftTopbarSlots, capsuleOptions),
      ariaLabel: t('settings.str.addCapsuleSlot', { count: draftTopbarSlots.length, max: 5 }),
    });
    mountSection.refs.setBadge(
      t('settings.str.mountBadge', { count: draftTopbarSlots.length })
    );
    const expectedDefaultMount = vsCodeHost ? (forceTopbar ? 'dual' : 'composer') : 'dual';
    const isDefault =
      effectiveDraftMountMode === expectedDefaultMount &&
      draftPopoverWidthMode === 'auto' &&
      draftPopoverWidth === DEFAULT_CLIENT_POPOVER_WIDTH &&
      draftTopbarMultiSessionMode === DEFAULT_CLIENT_TOPBAR_MULTI_SESSION_MODE &&
      draftMultiSessionCapsuleStyle === DEFAULT_MULTI_SESSION_CAPSULE_STYLE &&
      draftContextAgentMode === DEFAULT_CLIENT_CONTEXT_AGENT_MODE &&
      draftCapsuleHoverMode === DEFAULT_CAPSULE_HOVER_MODE &&
      draftHoverInteractive === DEFAULT_HOVER_INTERACTIVE &&
      draftCapsuleClickAction === DEFAULT_CAPSULE_CLICK_ACTION &&
      Object.keys(draftCapsuleSlotConfigs).length === 0 &&
      Object.keys(draftCapsuleItemZones).length === 0 &&
      isSameList(draftTopbarSlots, DEFAULT_CLIENT_TOPBAR_SLOTS);
    mountSection.refs.setResetDisabled(isDefault);
    refreshMountPreview();
  }

  function getDraftSettings() {
    const vsCodeHost = isVsCodeExtensionHost();
    return {
      ...(vsCodeHost ? { vsCodeMountMode: normalizeClientVsCodeMountMode(draftWindowMountMode) }
        : { windowMountMode: draftWindowMountMode, enableWindowOverlay: draftWindowMountMode !== 'sidebar' }),
      popoverWidthMode: draftPopoverWidthMode,
      popoverWidth: draftPopoverWidth,
      topbarMultiSessionMode: draftTopbarMultiSessionMode,
      showTopbarMultiSession: draftTopbarMultiSessionMode !== 'hide',
      multiSessionCapsuleStyle: draftMultiSessionCapsuleStyle,
      contextAgentMode: draftContextAgentMode,
      topbarCapsuleSlots: draftTopbarSlots,
      capsuleHoverMode: draftCapsuleHoverMode,
      hoverInteractive: draftHoverInteractive,
      capsuleClickAction: draftCapsuleClickAction,
      capsuleSlotConfigs: draftCapsuleSlotConfigs,
      capsuleItemZones: draftCapsuleItemZones,
    };
  }

  function renderSettings(settings, { windowBridge, hostPlatform, quotas }) {
    latestSettings = settings;
    latestWindowBridge = windowBridge;
    latestHostPlatform = hostPlatform;
    latestQuotas = quotas;
    draftWindowMountMode = isVsCodeExtensionHost()
      ? isForceTopbarOverlay()
        ? 'dual'
        : normalizeClientVsCodeMountMode(settings.vsCodeMountMode)
      : normalizeClientWindowMountMode(
          settings.windowMountMode,
          settings.enableWindowOverlay
        );
    if (draftWindowMountMode !== 'sidebar') {
      lastActiveWindowMountMode = draftWindowMountMode;
    }
    draftPopoverWidthMode = normalizeClientPopoverWidthMode(settings.popoverWidthMode);
    draftPopoverWidth = normalizeClientPopoverWidth(settings.popoverWidth);
    draftTopbarMultiSessionMode = normalizeClientTopbarMultiSessionMode(
      settings.topbarMultiSessionMode,
      settings.showTopbarMultiSession
    );
    draftMultiSessionCapsuleStyle = normalizeMultiSessionCapsuleStyle(
      settings.multiSessionCapsuleStyle
    );
    draftContextAgentMode = normalizeClientContextAgentMode(settings.contextAgentMode);
    draftTopbarSlots = normalizeClientTopbarSlots(settings.topbarCapsuleSlots);
    draftCapsuleHoverMode = normalizeCapsuleHoverMode(settings.capsuleHoverMode);
    draftHoverInteractive = normalizeHoverInteractive(settings.hoverInteractive);
    draftCapsuleClickAction = normalizeCapsuleClickAction(settings.capsuleClickAction);
    draftCapsuleSlotConfigs = normalizeCapsuleSlotConfigs(settings.capsuleSlotConfigs);
    draftCapsuleItemZones = normalizeCapsuleItemZones(settings.capsuleItemZones);
  }

  function refreshLabels() {
    mountSection.refs.setTitle(t('settings.str.mountSection'));
    mountSection.refs.setResetLabel(t('settings.resetBtn'));
    patchText(
      mountModeLabelEl,
      isVsCodeExtensionHost() ? t('settings.str.mountMode') : t('settings.str.mountEnabledLabel')
    );
    patchText(capsuleHoverModeLabelEl, t('settings.str.capsuleHoverModeLabel'));
    patchText(hoverInteractiveLabelEl, t('settings.str.hoverInteractiveLabel'));
    patchText(capsuleClickActionLabelEl, t('settings.str.capsuleClickActionLabel'));
    patchText(popoverWidthLabelEl, t('settings.str.popoverWidthLabel'));
    popoverWidthStepper.setProps({ ariaLabel: t('settings.str.popoverWidthLabel') });
    patchText(contextAgentModeLabelEl, t('settings.str.contextAgentModeLabel'));
  }

  function setVisible(next) {
    visible = next;
    if (!next) hideMountLiveHover();
    patchAttr(mountSection.el, 'hidden', !next);
  }

  function destroy() {
    cancelMountHoverHide();
    destroyLiveHoverWidget();
    liveHoverScrollbar.destroy();
    mountBridgeNotice.destroy();
    capsulePreviewWidget.destroy();
    capsuleHoverModeToggle.destroy();
    hoverInteractiveToggle.destroy();
    capsuleClickActionToggle.destroy();
    windowMountToggle.destroy();
    windowMountSelect.destroy();
    popoverWidthStepper.destroy();
    popoverWidthModeToggle.destroy();
    contextAgentModeToggle.destroy();
    mountSection.destroy();
  }

  return {
    el: mountSection.el,
    section: mountSection,
    getDraftSettings,
    renderSettings,
    refreshLabels,
    setVisible,
    destroy,
    sync: syncMountSectionMeta,
    refreshPreview: refreshMountPreview,
    refs: {
      capsulePreviewWidget,
      mountAddSlot,
      mountBridgeNotice,
      windowMountToggle,
      windowMountSelect,
      contextAgentModeToggle,
      capsuleHoverModeToggle,
      hoverInteractiveToggle,
      capsuleClickActionToggle,
      liveHoverHostEl,
    },
  };
}
