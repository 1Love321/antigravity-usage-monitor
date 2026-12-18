/**
 * @fileoverview Hover, multi-session and lazy App panels with owned open state.
 */

import { createDisposableScope } from '../../../core/disposableScope.js';
import { App } from '../../../App.js';
import { h, patchAttr, patchClasses, patchText } from '../../../core/domPatch.js';
import { POPOVER_WIDTH_SETTLED_EVENT } from '../../../core/geometry.js';
import { t } from '../../../i18n/index.js';
import { createSvgIcon } from '../../../icons/SvgIcon.js';
import { CustomScrollbar } from '../../ui/CustomScrollbar.js';
import { ContextWindowWidget } from '../../widgets/ContextWindowWidget.js';
import { LiveActivityWidget } from '../../widgets/LiveActivityWidget.js';
import { MetricMatrixWidget } from '../../widgets/MetricMatrixWidget.js';
import { QuotaPoolsWidget } from '../../widgets/QuotaPoolsWidget.js';
import { createDynamicWidgetHost } from '../../../registries/widgetRegistry.js';
import {
  DEFAULT_HOVER_MODULES as DEFAULT_CLIENT_HOVER_MODULES,
  normalizeCapsuleHoverMode,
  normalizeHoverInteractive,
  normalizeHoverModules as normalizeClientHoverModules,
  normalizePluginUpdateMode as normalizeClientUpdateMode,
} from '../../../../shared/settings-normalization.mjs';
import { resolveOverlayCtxInspectorAgentId } from '../../../domain/telemetrySelectors.js';
import { fetchTelemetry, setOverlayStepsDemand } from '../../../store/telemetryActions.js';
import { telemetryStore } from '../../../store/telemetryState.js';
import { lockDeepDeveloperMode, uiStore } from '../../../store/uiStore.js';
import {
  createHoverMotionCoordinator,
  createHoverSurfaceMotion,
  getElementCenterX,
  resolveHorizontalDirection,
} from './overlayHoverMotion.js';

export function createOverlayPanels({ capsuleBtn, multiBtn, topbarUpdateBtn, zoneManager = null, carryOverPointer, isDisposed, positionFloatingElements, renderCapsuleTelemetry, inspectSessionInMonitor }) {
  const scope = createDisposableScope('OverlayPanels');
  const layoutFrames = new Set();
  let popoverOpen = false;
  let tooltipOpen = false;
  let multiOpen = false;
  let multiPinned = false;
  let hoverLeaveTimer = null;
  let multiLeaveTimer = null;
  let activeHoverSlotKey = '';
  let activeHoverSlotEl = null;
  let highlightedSlotEl = null;
  let highlightedBtnEl = null;
  let singleSlotKind = '';
  let singleSlotWidget = null;
  let hoverCtxAgentOverride = null;
  let lastHoverCascadeId = '';

  function clearHighlightedSlot() {
    if (highlightedSlotEl) {
      patchAttr(highlightedSlotEl, 'data-slot-active', null);
      highlightedSlotEl = null;
    }
    if (highlightedBtnEl) {
      patchAttr(highlightedBtnEl, 'data-hover-active', null);
      highlightedBtnEl = null;
    }
  }

  function syncActiveSlotHighlight() {
    const nextEl =
      tooltipOpen && getEffectiveCapsuleHoverMode() === 'slot' ? activeHoverSlotEl : null;
    const ownerEntry = nextEl ? zoneManager?.getEntryForSlotEl?.(nextEl) : null;
    const nextBtn =
      nextEl && ownerEntry?.slotIndices?.length === 1 ? ownerEntry.capsuleBtn : null;
    if (highlightedSlotEl === nextEl && highlightedBtnEl === nextBtn) return;
    if (highlightedSlotEl !== nextEl) {
      if (highlightedSlotEl) {
        patchAttr(highlightedSlotEl, 'data-slot-active', null);
      }
      highlightedSlotEl = nextEl;
      if (highlightedSlotEl) {
        patchAttr(highlightedSlotEl, 'data-slot-active', '1');
      }
    }
    if (highlightedBtnEl !== nextBtn) {
      if (highlightedBtnEl) {
        patchAttr(highlightedBtnEl, 'data-hover-active', null);
      }
      highlightedBtnEl = nextBtn;
      if (highlightedBtnEl) {
        patchAttr(highlightedBtnEl, 'data-hover-active', '1');
      }
    }
  }

  function resolveHoverCtxAgentId() {
    const telemetry = telemetryStore.getState().telemetry;
    const curCascadeId = telemetry?.activeConversation?.cascadeId || '';
    if (curCascadeId !== lastHoverCascadeId) {
      lastHoverCascadeId = curCascadeId;
      hoverCtxAgentOverride = null;
    }
    if (hoverCtxAgentOverride) {
      return hoverCtxAgentOverride;
    }
    return resolveOverlayCtxInspectorAgentId(telemetry, uiStore.getState().ctxInspectorAgentId);
  }

  function handleHoverCtxAgentSelect(nextId) {
    hoverCtxAgentOverride = String(nextId || 'auto');
    if (tooltipOpen && !isDisposed()) {
      const fromRect = hoverMotion.captureRect();
      hoverMotion.morphFrom(fromRect, {
        contentEls: getHoverContentEls(),
        direction: 0,
        animateContent: false,
        onMeasureAndPosition: () => {
          renderHoverWidgets();
          positionFloatingElements();
        },
      });
    }
  }
  let hasPointerCoords = Boolean(
    carryOverPointer &&
      Number.isFinite(carryOverPointer.x) &&
      Number.isFinite(carryOverPointer.y)
  );
  let lastPointerX = hasPointerCoords ? carryOverPointer.x : -1;
  let lastPointerY = hasPointerCoords ? carryOverPointer.y : -1;
  function recordPointerCoords(e) {
    if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      hasPointerCoords = true;
    }
  }

  function getEffectiveCapsuleHoverMode() {
    return normalizeCapsuleHoverMode(telemetryStore.getState().telemetry?.settings?.capsuleHoverMode);
  }

  function isHoverInteractiveEnabled() {
    return normalizeHoverInteractive(telemetryStore.getState().telemetry?.settings?.hoverInteractive);
  }

  function resolveSlotHoverKind(slotKey) {
    if (!slotKey) return '';
    if (slotKey === 'context' || slotKey === 'cache_ttl') return 'ctx';
    if (
      slotKey === 'quota_auto' ||
      slotKey === 'quota_current' ||
      slotKey === 'gemini_quota' ||
      slotKey === 'claude_quota' ||
      slotKey === 'gemini_5h' ||
      slotKey === 'gemini_weekly' ||
      slotKey === 'argon_weekly' ||
      slotKey === 'claude_5h' ||
      slotKey === 'claude_weekly'
    ) {
      return 'quota';
    }
    return 'metric';
  }

  function mapSlotToQuotaFamily(slotKey) {
    if (slotKey === 'gemini_quota' || slotKey === 'gemini_5h' || slotKey === 'gemini_weekly') {
      return 'gemini';
    }
    if (slotKey === 'claude_quota' || slotKey === 'claude_5h' || slotKey === 'claude_weekly') {
      return 'claude';
    }
    if (slotKey === 'argon_weekly') return 'argon';
    return '';
  }

  function mapSlotToMetricKey(slotKey) {
    return slotKey === 'cost' ? 'step_cost' : slotKey;
  }

  function getManagedCapsuleButtons() {
    const btns = zoneManager?.getAllCapsuleButtons?.();
    return Array.isArray(btns) && btns.length > 0 ? btns : [capsuleBtn];
  }

  function isPointerStillInCapsule(bridgePad = 1) {
    if (!hasPointerCoords || document.hidden) {
      return false;
    }
    const btns = getManagedCapsuleButtons();
    for (const btn of btns) {
      if (!btn || btn.hasAttribute?.('hidden') || !btn.getBoundingClientRect) continue;
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      let rightBound = r.right;
      if (
        btn === capsuleBtn &&
        !topbarUpdateBtn.hasAttribute('hidden') &&
        topbarUpdateBtn.getBoundingClientRect
      ) {
        const ur = topbarUpdateBtn.getBoundingClientRect();
        if (ur.width > 0 && ur.height > 0) {
          rightBound = Math.max(rightBound, ur.right);
        }
      }
      if (
        lastPointerX >= r.left - 1 &&
        lastPointerX <= rightBound + 1 &&
        lastPointerY >= r.top - bridgePad &&
        lastPointerY <= r.bottom + bridgePad
      ) {
        return true;
      }
    }
    if (!topbarUpdateBtn.hasAttribute('hidden') && topbarUpdateBtn.getBoundingClientRect) {
      const ur = topbarUpdateBtn.getBoundingClientRect();
      if (
        ur.width > 0 &&
        ur.height > 0 &&
        lastPointerX >= ur.left - 1 &&
        lastPointerX <= ur.right + 1 &&
        lastPointerY >= ur.top - bridgePad &&
        lastPointerY <= ur.bottom + bridgePad
      ) {
        return true;
      }
    }
    return false;
  }

  function isPointerInHoverZone() {
    const interactive = isHoverInteractiveEnabled();
    if (isPointerStillInCapsule(tooltipOpen && interactive ? 12 : 1)) {
      return true;
    }
    if (tooltipOpen && interactive && hasPointerCoords && !document.hidden && hoverTipEl.getBoundingClientRect) {
      const hr = hoverTipEl.getBoundingClientRect();
      if (
        hr.width > 0 &&
        hr.height > 0 &&
        lastPointerX >= hr.left - 4 &&
        lastPointerX <= hr.right + 4 &&
        lastPointerY >= hr.top - 12 &&
        lastPointerY <= hr.bottom + 12
      ) {
        return true;
      }
    }
    return false;
  }

  function isPointerInMultiZone() {
    if (!hasPointerCoords || document.hidden || multiBtn.hasAttribute('hidden')) {
      return false;
    }
    const bridgePad = multiOpen ? 12 : 1;
    if (multiBtn.getBoundingClientRect) {
      const mr = multiBtn.getBoundingClientRect();
      if (
        mr.width > 0 &&
        mr.height > 0 &&
        lastPointerX >= mr.left - 1 &&
        lastPointerX <= mr.right + 1 &&
        lastPointerY >= mr.top - bridgePad &&
        lastPointerY <= mr.bottom + bridgePad
      ) {
        return true;
      }
    }
    if (multiOpen && multiPanelEl.getBoundingClientRect) {
      const pr = multiPanelEl.getBoundingClientRect();
      if (
        pr.width > 0 &&
        pr.height > 0 &&
        lastPointerX >= pr.left - 1 &&
        lastPointerX <= pr.right + 1 &&
        lastPointerY >= pr.top - 8 &&
        lastPointerY <= pr.bottom + 12
      ) {
        return true;
      }
    }
    return false;
  }

  function scheduleMultiHoverClose() {
    if (multiLeaveTimer) {
      clearTimeout(multiLeaveTimer);
    }
    multiLeaveTimer = setTimeout(() => {
      multiLeaveTimer = null;
      if (isDisposed() || multiPinned || !multiOpen) return;
      const nativeHover = Boolean(
        multiBtn.matches?.(':hover') || multiPanelEl.matches?.(':hover')
      );
      if (nativeHover || isPointerInMultiZone()) {
        return;
      }
      setMultiOpen(false);
    }, 90);
  }

  // 悬停全景概览浮层（完全解耦至 widgetRegistry，由 hoverModules 动态驱动 0..4 个独立组件，零硬编码）
  const hoverUpdateVerText = h('span', { text: t('capsule.hoverNewVerGeneric') });
  const hoverUpdateHintText = h('span', {
    className: 'wm-hover-update-hint',
    text: t('capsule.hoverUpdateHintTopbarGeneric'),
  });
  const hoverUpdateBar = h(
    'div',
    {
      className: 'wm-hover-update-bar',
      hidden: true,
    },
    [
      h('span', { className: 'wm-hover-update-left' }, [
        createSvgIcon('arrow-down', { size: 11 }),
        hoverUpdateVerText,
      ]),
      hoverUpdateHintText,
    ]
  );

  const hoverWidgetsContainer = h('div', { className: 'wm-hover-widgets' });
  const singleSlotContainer = h('div', { className: 'wm-hover-widgets wm-hover-single-slot', hidden: true });
  const hoverWidgetHost = createDynamicWidgetHost({
    containerEl: hoverWidgetsContainer,
    mode: 'hover',
    hoverInteractive: true,
    isVisibleFn: () => Boolean(tooltipOpen && !isDisposed()),
    initialModuleKeys: DEFAULT_CLIENT_HOVER_MODULES,
    getCtxAgentId: resolveHoverCtxAgentId,
    setCtxAgentId: handleHoverCtxAgentSelect,
    onLayoutChange: (meta) => {
      if (tooltipOpen && !isDisposed()) {
        morphHoverLayoutChange(meta);
      }
    },
  });

  const hoverTipEl = h(
    'div',
    {
      className: 'wm-hover-tip',
      hidden: true,
      onMouseenter: (e) => {
        recordPointerCoords(e);
        if (isHoverInteractiveEnabled()) {
          cancelHoverClose();
        }
      },
      onMouseleave: (e) => {
        recordPointerCoords(e);
        if (isHoverInteractiveEnabled()) {
          scheduleHoverClose();
        }
      },
    },
    [hoverUpdateBar, hoverWidgetsContainer]
  );

  function ensureSingleSlotContainerAttached(attached) {
    if (attached) {
      if (singleSlotContainer.parentNode !== hoverTipEl) {
        hoverTipEl.appendChild(singleSlotContainer);
      }
      patchAttr(singleSlotContainer, 'hidden', false);
    } else {
      patchAttr(singleSlotContainer, 'hidden', true);
      if (singleSlotContainer.parentNode === hoverTipEl) {
        hoverTipEl.removeChild(singleSlotContainer);
      }
    }
  }

  function destroySingleSlotWidget() {
    if (singleSlotWidget) {
      singleSlotWidget.destroy?.();
      singleSlotWidget = null;
    }
    singleSlotKind = '';
    singleSlotContainer.textContent = '';
  }

  function setHoveredSlot(slotKey, slotEl = null) {
    const nextKey = String(slotKey || '').trim();
    const prevSlotEl = activeHoverSlotEl;
    const changed = activeHoverSlotKey !== nextKey || prevSlotEl !== (slotEl || null);
    const shouldMorph = changed && tooltipOpen && getEffectiveCapsuleHoverMode() === 'slot';
    const fromRect = shouldMorph ? hoverMotion.captureRect() : null;
    const direction = shouldMorph
      ? resolveHorizontalDirection(getElementCenterX(prevSlotEl), getElementCenterX(slotEl))
      : 0;
    activeHoverSlotKey = nextKey;
    activeHoverSlotEl = slotEl || null;
    if (activeHoverSlotEl && zoneManager?.getEntryForSlotEl) {
      const owner = zoneManager.getEntryForSlotEl(activeHoverSlotEl);
      if (owner?.capsuleBtn) {
        zoneManager.setActiveTriggerButton(owner.capsuleBtn);
      }
    }
    syncActiveSlotHighlight();
    if (shouldMorph) {
      hoverMotion.morphFrom(fromRect, {
        contentEls: getHoverContentEls(),
        direction,
        animateContent: true,
        onMeasureAndPosition: () => {
          renderHoverWidgets();
          positionFloatingElements();
        },
      });
    }
  }

  // 左侧多会话实时看板浮层（受控复用 LiveActivityWidget，保持零硬编码与同一套计时器状态机）
  const multiPinBadge = h('button', {
    type: 'button',
    className: 'wm-pin-badge',
    hidden: true,
    text: t('multi.pinned'),
    onClick: (e) => {
      e.stopPropagation();
      setMultiOpen(false);
    },
  });
  const multiRunningMetaEl = h('span', {
    className: 'panel-meta text-mono',
    text: t('multi.loading'),
  });
  const multiEmptyTextEl = h('span', { text: t('multi.empty') });
  const multiEmptyEl = h('div', { className: 'wm-multi-empty' }, [
    h('span', { className: 'wm-multi-empty-left' }, [
      h('span', { className: 'wm-idle-dot' }),
      multiEmptyTextEl,
    ]),
  ]);
  const multiRunningWidget = LiveActivityWidget({
    defaultExpandRunningSubs: true,
    showSessionExtras: true,
    isVisibleFn: () => Boolean(multiOpen && !document.hidden && !isDisposed()),
    onSelectSession: inspectSessionInMonitor,
    onLayoutChange: (meta) => {
      if (multiOpen && !isDisposed()) {
        morphMultiLayoutChange(meta);
      }
    },
  });

  const multiTitleTextEl = h('span', { text: t('multi.title') });
  const multiHeaderEl = h('div', { className: 'panel-header wm-multi-header' }, [
    h('span', { className: 'panel-title' }, [
      createSvgIcon('pulse', { size: 13 }),
      multiTitleTextEl,
      multiPinBadge,
    ]),
    multiRunningMetaEl,
  ]);

  const multiBodyEl = h('div', { className: 'wm-multi-body' }, [
    multiEmptyEl,
    multiRunningWidget.el,
  ]);
  const multiScrollbar = CustomScrollbar({
    contentEl: multiBodyEl,
    className: 'wm-multi-scroll-host is-compact-scroll',
  });

  const multiPanelEl = h(
    'div',
    {
      className: 'wm-multi-panel',
      role: 'dialog',
      'aria-label': t('multi.ariaDialog'),
      hidden: true,
      onMouseenter: (e) => {
        recordPointerCoords(e);
        if (multiLeaveTimer) {
          clearTimeout(multiLeaveTimer);
          multiLeaveTimer = null;
        }
      },
      onMouseleave: (e) => {
        recordPointerCoords(e);
        if (!multiPinned) {
          scheduleMultiHoverClose();
        }
      },
    },
    [multiHeaderEl, multiScrollbar.el]
  );

  const hoverMotionCoordinator = createHoverMotionCoordinator();
  const hoverMotion = createHoverSurfaceMotion({
    el: hoverTipEl,
    isDisposed,
    onMorphSettled: () => {
      if (tooltipOpen && !isDisposed()) {
        positionFloatingElements();
      }
    },
  });
  const multiMotion = createHoverSurfaceMotion({
    el: multiPanelEl,
    isDisposed,
    onMorphSettled: () => {
      if (multiOpen && !isDisposed()) {
        positionFloatingElements();
      }
    },
  });

  function getHoverContentEls() {
    return getEffectiveCapsuleHoverMode() === 'slot' && activeHoverSlotKey
      ? [singleSlotContainer]
      : [hoverWidgetsContainer];
  }

  function getMultiContentEls() {
    return [multiHeaderEl, multiScrollbar.el];
  }

  function getCurrentHoverAnchorX() {
    if (getEffectiveCapsuleHoverMode() === 'slot' && activeHoverSlotEl) {
      const slotCenter = getElementCenterX(activeHoverSlotEl);
      if (Number.isFinite(slotCenter)) return slotCenter;
    }
    const anchorBtn = zoneManager?.getActiveTriggerButton?.() || capsuleBtn;
    return getElementCenterX(anchorBtn);
  }

  function morphHoverLayoutChange(meta = null) {
    if (meta?.innerAnimStart) {
      if (hoverMotion.isMorphing()) {
        hoverMotion.cancelMorph();
      }
      return;
    }
    if (meta?.alreadyAnimated) {
      if (hoverMotion.isMorphing()) {
        hoverMotion.cancelMorph();
      }
      positionFloatingElements();
      return;
    }
    const fromRect = hoverMotion.isMorphing()
      ? hoverMotion.captureRect()
      : hoverMotion.getLastStableRect();
    hoverMotion.morphFrom(fromRect, {
      contentEls: getHoverContentEls(),
      direction: 0,
      animateContent: false,
      onMeasureAndPosition: () => {
        positionFloatingElements();
      },
    });
  }

  function morphMultiLayoutChange(meta = null) {
    if (meta?.innerAnimStart) {
      if (multiMotion.isMorphing()) {
        multiMotion.cancelMorph();
      }
      return;
    }
    if (meta?.alreadyAnimated) {
      if (multiMotion.isMorphing()) {
        multiMotion.cancelMorph();
      }
      positionFloatingElements();
      return;
    }
    const fromRect = multiMotion.isMorphing()
      ? multiMotion.captureRect()
      : multiMotion.getLastStableRect();
    multiMotion.morphFrom(fromRect, {
      contentEls: getMultiContentEls(),
      direction: 0,
      animateContent: false,
      onMeasureAndPosition: () => {
        positionFloatingElements();
      },
    });
  }

  // 完整四标签悬浮容器（首次打开主弹窗时按需懒挂载 App，彻底消除宿主窗口冷启动开销）
  uiStore.setState({ monitorVisible: false });
  let appInstance = null;
  const popoverEl = h(
    'div',
    {
      className: 'wm-popover-panel',
      role: 'dialog',
      'aria-label': t('capsule.ariaMonitor'),
      hidden: true,
    },
    []
  );

  let popoverLayoutMicrotaskPending = false;
  function schedulePopoverLayoutSync() {
    if (isDisposed() || !popoverOpen || popoverLayoutMicrotaskPending) return;
    popoverLayoutMicrotaskPending = true;
    const run = () => {
      popoverLayoutMicrotaskPending = false;
      if (isDisposed() || !popoverOpen) return;
      positionFloatingElements();
    };
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(run);
    } else {
      Promise.resolve().then(run);
    }
  }

  function ensureAppMounted() {
    if (!appInstance) {
      appInstance = App({
        onLayoutChange: (meta) => {
          if (!isDisposed() && popoverOpen) {
            if (meta?.sync) {
              positionFloatingElements();
            } else {
              schedulePopoverLayoutSync();
            }
          }
        },
      });
      popoverEl.appendChild(appInstance.el);
    }
    return appInstance;
  }

  const onPopoverAnimationEnd = (e) => {
    if (isDisposed() || !popoverOpen) return;
    if (e?.target && e.target !== popoverEl) return;
    positionFloatingElements();
    refreshActiveViewScrollbars();
  };
  popoverEl.addEventListener?.('animationend', onPopoverAnimationEnd);

  function refreshActiveViewScrollbars() {
    if (!appInstance) return;
    const activeView = uiStore.getState().activeView;
    const refs = appInstance.refs;
    if (activeView === 'overview') {
      refs?.overviewView?.refs?.viewScrollbar?.refresh();
    } else if (activeView === 'consumption') {
      refs?.consumptionView?.refs?.viewScrollbar?.refresh();
    } else if (activeView === 'steps') {
      const subTab = uiStore.getState().stepsSubTab;
      if (subTab === 'models') {
        refs?.stepsView?.refs?.modelsScroll?.refresh();
      } else if (subTab === 'turns') {
        refs?.stepsView?.refs?.turnsList?.refreshViewport?.();
        refs?.stepsView?.refs?.turnsScroll?.refresh?.();
      } else {
        refs?.stepsView?.refs?.refreshStepTableViewport?.();
        refs?.stepsView?.refs?.stepsScroll?.refresh();
      }
    } else if (activeView === 'settings') {
      refs?.settingsView?.refs?.viewScrollbar?.refresh();
    }
  }

  function queueLayoutSync(refreshScrollbars = false) {
    if (isDisposed()) return;
    if (typeof requestAnimationFrame !== 'function') {
      if (refreshScrollbars) refreshActiveViewScrollbars();
      return;
    }
    let frameId = 0;
    frameId = requestAnimationFrame(() => {
      layoutFrames.delete(frameId);
      if (isDisposed() || (refreshScrollbars && !popoverOpen)) return;
      if (refreshScrollbars && popoverEl.classList?.contains?.('is-width-morphing')) return;
      positionFloatingElements();
      if (multiOpen) multiScrollbar.refresh();
      if (refreshScrollbars) refreshActiveViewScrollbars();
    });
    layoutFrames.add(frameId);
  }

  function setMultiOpen(
    nextOpen,
    { pinned = false, instant = false, immediate = false, skipRecordClosed = false } = {}
  ) {
    if (isDisposed()) return;
    const targetOpen = Boolean(nextOpen);
    if (targetOpen && multiBtn.hasAttribute('hidden')) {
      return;
    }
    if (targetOpen && multiLeaveTimer) {
      clearTimeout(multiLeaveTimer);
      multiLeaveTimer = null;
    }
    const wasMultiOpen = multiOpen;
    let handoff = null;
    if (targetOpen) {
      if (tooltipOpen) {
        const liveHoverRect = hoverMotion.captureRect();
        const liveHoverAnchorX = getCurrentHoverAnchorX();
        setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
        if (!pinned && liveHoverRect) {
          handoff = { rect: liveHoverRect, anchorX: liveHoverAnchorX };
        }
      }
      if (pinned && popoverOpen) {
        setPopoverOpen(false);
      }
    }
    const nextPinned = targetOpen ? Boolean(pinned) : false;
    const stateChanged = wasMultiOpen !== targetOpen || multiPinned !== nextPinned;
    const closingRect = !targetOpen && wasMultiOpen ? multiMotion.captureRect() : null;
    const closingAnchorX = !targetOpen && wasMultiOpen ? getElementCenterX(multiBtn) : NaN;
    multiOpen = targetOpen;
    multiPinned = nextPinned;
    patchClasses(multiBtn, { 'is-open': multiOpen && multiPinned });
    patchAttr(multiBtn, 'aria-expanded', multiOpen ? 'true' : 'false');
    patchAttr(multiPinBadge, 'hidden', !multiPinned);
    if (!stateChanged) return;
    if (multiOpen) {
      if (wasMultiOpen) {
        renderCapsuleTelemetry();
        multiRunningWidget.refs.resumeTicker();
        positionFloatingElements();
        multiScrollbar.refresh({ sync: true });
        return;
      }
      if (!handoff && !pinned) {
        handoff = hoverMotionCoordinator.consumeHandoff('multi');
      }
      const reenterRect = !handoff && !pinned && multiMotion.isClosing() ? multiMotion.captureRect() : null;
      const fromRect = handoff?.rect || reenterRect;
      if (fromRect && !instant) {
        const direction = handoff
          ? resolveHorizontalDirection(handoff.anchorX, getElementCenterX(multiBtn))
          : 0;
        multiMotion.morphFrom(fromRect, {
          contentEls: getMultiContentEls(),
          direction,
          animateContent: true,
          onMeasureAndPosition: () => {
            renderCapsuleTelemetry();
            multiRunningWidget.refs.resumeTicker();
            positionFloatingElements();
            multiScrollbar.refresh({ sync: true });
          },
        });
        if (!multiMotion.isMorphing()) {
          queueLayoutSync();
        }
      } else {
        multiMotion.prepareFreshOpen({ instant });
        renderCapsuleTelemetry();
        multiRunningWidget.refs.resumeTicker();
        positionFloatingElements();
        multiScrollbar.refresh({ sync: true });
        queueLayoutSync();
      }
    } else {
      multiRunningWidget.refs.pauseTicker();
      if (!skipRecordClosed && closingRect) {
        hoverMotionCoordinator.recordClosed({
          source: 'multi',
          rect: closingRect,
          anchorX: closingAnchorX,
          finishImmediate: () => multiMotion.hideImmediate(),
        });
      }
      multiMotion.close({ immediate });
    }
  }

  function canOpenHoverTooltip() {
    const curTel = telemetryStore.getState().telemetry;
    const hoverMode = normalizeCapsuleHoverMode(curTel?.settings?.capsuleHoverMode);
    const hoverMods = normalizeClientHoverModules(curTel?.settings?.hoverModules);
    const curUpdateMode = normalizeClientUpdateMode(
      curTel?.settings?.pluginUpdateMode,
      curTel?.settings?.autoUpdatePlugin
    );
    const hasUpd = Boolean(curTel?.cloudStatus?.updateAvailable) && curUpdateMode !== 'off';
    if (hoverMode === 'off') return hasUpd;
    if (hoverMode === 'slot') return Boolean(activeHoverSlotKey) || hasUpd;
    return hoverMods.length > 0 || hasUpd;
  }

  function setTooltipOpen(
    nextOpen,
    { instant = false, immediate = false, skipRecordClosed = false } = {}
  ) {
    if (isDisposed()) return;
    const targetOpen = Boolean(
      nextOpen && !popoverOpen && !(multiOpen && multiPinned) && canOpenHoverTooltip()
    );
    if (targetOpen && hoverLeaveTimer) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    let handoff = null;
    if (targetOpen && multiOpen && !multiPinned) {
      const liveMultiRect = multiMotion.captureRect();
      const liveMultiAnchorX = getElementCenterX(multiBtn);
      setMultiOpen(false, { immediate: true, skipRecordClosed: true });
      if (liveMultiRect) {
        handoff = { rect: liveMultiRect, anchorX: liveMultiAnchorX };
      }
    }
    if (tooltipOpen === targetOpen) return;
    const closingRect = !targetOpen ? hoverMotion.captureRect() : null;
    const closingAnchorX = !targetOpen ? getCurrentHoverAnchorX() : NaN;
    tooltipOpen = targetOpen;
    if (!tooltipOpen && hoverLeaveTimer) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    if (tooltipOpen) {
      syncActiveSlotHighlight();
      if (!handoff) {
        handoff = hoverMotionCoordinator.consumeHandoff('hover');
      }
      const reenterRect = !handoff && hoverMotion.isClosing() ? hoverMotion.captureRect() : null;
      const fromRect = handoff?.rect || reenterRect;
      if (fromRect && !instant) {
        const direction = handoff
          ? resolveHorizontalDirection(handoff.anchorX, getCurrentHoverAnchorX())
          : 0;
        hoverMotion.morphFrom(fromRect, {
          contentEls: getHoverContentEls(),
          direction,
          animateContent: true,
          onMeasureAndPosition: () => {
            renderHoverWidgets();
            hoverWidgetHost.resumeTickers();
            positionFloatingElements();
          },
        });
        if (!hoverMotion.isMorphing()) {
          queueLayoutSync();
        }
      } else {
        hoverMotion.prepareFreshOpen({ instant });
        renderHoverWidgets();
        hoverWidgetHost.resumeTickers();
        positionFloatingElements();
        queueLayoutSync();
      }
    } else {
      hoverCtxAgentOverride = null;
      syncActiveSlotHighlight();
      hoverWidgetHost.pauseTickers();
      if (!skipRecordClosed && closingRect) {
        hoverMotionCoordinator.recordClosed({
          source: 'hover',
          rect: closingRect,
          anchorX: closingAnchorX,
          finishImmediate: () => hoverMotion.hideImmediate(),
        });
      }
      hoverMotion.close({ immediate });
    }
  }

  function setPopoverOpen(nextOpen, { instant = false } = {}) {
    if (isDisposed()) return;
    const targetOpen = Boolean(nextOpen);
    if (targetOpen) {
      hoverMotionCoordinator.clear();
      setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
      if (multiOpen) {
        setMultiOpen(false, { immediate: true, skipRecordClosed: true });
      }
    }
    if (popoverOpen === targetOpen) return;
    popoverOpen = targetOpen;
    setOverlayStepsDemand(popoverOpen);
    if (popoverOpen) {
      ensureAppMounted();
      const curTel = telemetryStore.getState().telemetry;
      if (
        curTel?.stepsOmitted ||
        (curTel?.activeConversation && !Array.isArray(curTel.activeConversation.recentSteps))
      ) {
        void fetchTelemetry({ force: false });
      }
    }
    if (zoneManager?.syncPopoverOpenState) {
      zoneManager.syncPopoverOpenState(popoverOpen);
    } else {
      patchClasses(capsuleBtn, { 'is-open': popoverOpen });
      patchAttr(capsuleBtn, 'aria-expanded', popoverOpen ? 'true' : 'false');
    }
    patchClasses(popoverEl, { 'is-instant': Boolean(instant && popoverOpen) });
    patchAttr(popoverEl, 'hidden', !popoverOpen);
    if (!popoverOpen && uiStore.getState().deepDeveloperUnlocked) {
      lockDeepDeveloperMode({ fallbackSubTab: 'general' });
    }
    uiStore.setState({ monitorVisible: popoverOpen && !document.hidden }, { sync: true });
    if (popoverOpen) {
      positionFloatingElements({ isInitialPopoverOpen: true });
      queueLayoutSync(true);
    } else {
      const wasMorphing = Boolean(popoverEl.classList?.contains?.('is-width-morphing'));
      patchClasses(popoverEl, { 'is-width-morphing': false });
      patchAttr(popoverEl, 'data-target-popover-w', null);
      if (wasMorphing && typeof popoverEl.dispatchEvent === 'function') {
        const evt =
          typeof CustomEvent === 'function'
            ? new CustomEvent(POPOVER_WIDTH_SETTLED_EVENT)
            : { type: POPOVER_WIDTH_SETTLED_EVENT };
        popoverEl.dispatchEvent(evt);
      }
    }
  }

  function renderMultiRunningPanel(
    rawRunningList,
    runningCount,
    runningSubCount,
    hostRouteConversationId,
    runningSwarmCount = 0
  ) {
    const isEmpty = runningCount === 0;
    const wasEmpty = Boolean(multiPanelEl.classList?.contains?.('is-empty'));
    patchClasses(multiPanelEl, { 'is-empty': isEmpty });
    patchAttr(multiRunningMetaEl, 'hidden', isEmpty);
    if (!isEmpty) {
      const isPureSwarm = runningSubCount > 0 && runningSwarmCount === runningSubCount;
      patchText(
        multiRunningMetaEl,
        runningSubCount > 0
          ? t(isPureSwarm ? 'multi.metaWithSwarm' : 'multi.metaWithSubs', {
              main: runningCount,
              subs: runningSubCount,
            })
          : t('multi.metaMainOnly', { main: runningCount })
      );
    }
    patchAttr(multiEmptyEl, 'hidden', !isEmpty);
    if (!multiOpen || document.hidden) {
      multiRunningWidget.refs.pauseTicker();
      return;
    }
    multiRunningWidget.refs.update({
      items: rawRunningList,
      hostRouteConversationId,
      settings: telemetryStore.getState().telemetry?.settings || null,
    });
    multiScrollbar.refresh();
    if (wasEmpty !== isEmpty) {
      morphMultiLayoutChange();
    }
  }

  function renderHoverWidgets() {
    const { telemetry, minuteTick } = telemetryStore.getState();
    const tick = Number(minuteTick || Math.floor(Date.now() / 30000));
    const hoverMode = getEffectiveCapsuleHoverMode();
    const interactive = isHoverInteractiveEnabled();
    patchClasses(hoverTipEl, {
      'is-interactive': interactive,
      'is-single-slot': hoverMode === 'slot' && Boolean(activeHoverSlotKey),
    });

    if (hoverMode === 'slot' && activeHoverSlotKey) {
      const targetKind = resolveSlotHoverKind(activeHoverSlotKey);
      patchAttr(hoverWidgetsContainer, 'hidden', true);
      ensureSingleSlotContainerAttached(true);
      hoverWidgetHost.pauseTickers();

      if (singleSlotKind !== targetKind) {
        destroySingleSlotWidget();
        singleSlotKind = targetKind;
        if (targetKind === 'ctx') {
          singleSlotWidget = ContextWindowWidget({
            mode: 'hover',
            singleSlot: true,
            interactiveInspector: false,
            hoverInteractive: true,
            isVisibleFn: () => Boolean(tooltipOpen && !isDisposed()),
            getCtxAgentId: resolveHoverCtxAgentId,
            setCtxAgentId: handleHoverCtxAgentSelect,
            onLayoutChange: (meta) => {
              if (tooltipOpen && !isDisposed()) {
                morphHoverLayoutChange(meta);
              }
            },
          });
          singleSlotContainer.appendChild(singleSlotWidget.el);
        } else if (targetKind === 'quota') {
          singleSlotWidget = QuotaPoolsWidget({
            mode: 'hover',
            compactHover: true,
            hoverInteractive: true,
            filterPoolFamily: mapSlotToQuotaFamily(activeHoverSlotKey),
          });
          singleSlotContainer.appendChild(singleSlotWidget.el);
        } else {
          singleSlotWidget = MetricMatrixWidget({
            mode: 'hover',
            singleMetricKey: mapSlotToMetricKey(activeHoverSlotKey),
          });
          singleSlotContainer.appendChild(singleSlotWidget.el);
        }
      }

      if (targetKind === 'quota') {
        singleSlotWidget?.refs?.setFilterPoolFamily?.(mapSlotToQuotaFamily(activeHoverSlotKey));
      } else if (targetKind === 'metric') {
        singleSlotWidget?.refs?.setSingleMetricKey?.(mapSlotToMetricKey(activeHoverSlotKey));
      }
      patchClasses(hoverTipEl, { 'is-single-metric': targetKind === 'metric' });
      singleSlotWidget?.refs?.update?.({ data: telemetry, minuteTick: tick });
      return;
    }

    patchClasses(hoverTipEl, { 'is-single-metric': false });
    ensureSingleSlotContainerAttached(false);
    if (hoverMode === 'off') {
      patchAttr(hoverWidgetsContainer, 'hidden', true);
      hoverWidgetHost.pauseTickers();
      return;
    }

    const keys = normalizeClientHoverModules(telemetry?.settings?.hoverModules);
    patchAttr(hoverWidgetsContainer, 'hidden', keys.length === 0);
    hoverWidgetHost.update({
      moduleKeys: keys,
      data: telemetry,
      minuteTick: tick,
    });
  }

  function cancelHoverClose() { if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer); hoverLeaveTimer = null; }
  function cancelMultiClose() { if (multiLeaveTimer) clearTimeout(multiLeaveTimer); multiLeaveTimer = null; }
  function scheduleHoverClose() {
    cancelHoverClose();
    const interactive = isHoverInteractiveEnabled();
    hoverLeaveTimer = setTimeout(() => {
      hoverLeaveTimer = null;
      if (isDisposed() || popoverOpen) return;
      const anyBtnHovered = getManagedCapsuleButtons().some((btn) =>
        Boolean(btn && !btn.hasAttribute?.('hidden') && btn.matches?.(':hover'))
      );
      const nativeHover = Boolean(
        anyBtnHovered ||
          topbarUpdateBtn.matches?.(':hover') ||
          (interactive && hoverTipEl.matches?.(':hover'))
      );
      if (nativeHover || isPointerInHoverZone()) return;
      setTooltipOpen(false);
    }, interactive ? 90 : 40);
  }
  function renderLoadingMulti() {
    patchClasses(multiPanelEl, { 'is-empty': true });
    patchAttr(multiRunningMetaEl, 'hidden', false);
    patchText(multiRunningMetaEl, t('multi.loading'));
    patchAttr(multiEmptyEl, 'hidden', false);
    hoverCtxAgentOverride = null;
    clearHighlightedSlot();
    multiRunningWidget.refs.stopLiveTicker();


  }
  function updateNotice(showUpdatePrompt, latestVer, isComposerDock) {
    patchAttr(hoverUpdateBar, 'hidden', !showUpdatePrompt);
    if (!showUpdatePrompt) return;
    patchText(
      hoverUpdateVerText,
      latestVer
        ? t('capsule.hoverNewVer', { ver: latestVer })
        : t('capsule.hoverNewVerGeneric')
    );
    patchText(
      hoverUpdateHintText,
      latestVer
        ? isComposerDock
          ? t('capsule.hoverUpdateHintComposer', { ver: latestVer })
          : t('capsule.hoverUpdateHintTopbar', { ver: latestVer })
        : isComposerDock
          ? t('capsule.hoverUpdateHintComposerGeneric')
          : t('capsule.hoverUpdateHintTopbarGeneric')
    );

  }
  function syncHoverAvailability(keys, showUpdatePrompt) {
    const hoverMode = getEffectiveCapsuleHoverMode();
    if (hoverMode === 'off') {
      patchAttr(hoverWidgetsContainer, 'hidden', true);
      ensureSingleSlotContainerAttached(false);
      if (!showUpdatePrompt && tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
      return;
    }
    if (hoverMode === 'slot') {
      patchAttr(hoverWidgetsContainer, 'hidden', true);
      ensureSingleSlotContainerAttached(Boolean(activeHoverSlotKey));
      if (!activeHoverSlotKey && !showUpdatePrompt && tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
      return;
    }
    ensureSingleSlotContainerAttached(false);
    patchAttr(hoverWidgetsContainer, 'hidden', keys.length === 0);
    if (keys.length === 0 && !showUpdatePrompt && tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
  }
  function refreshLocale() {
    patchAttr(multiPanelEl, 'aria-label', t('multi.ariaDialog'));
    patchAttr(popoverEl, 'aria-label', t('capsule.ariaMonitor'));
    patchText(multiPinBadge, t('multi.pinned'));
    patchText(multiEmptyTextEl, t('multi.empty'));
    patchText(multiTitleTextEl, t('multi.title'));

  }
  function stopInteraction() {
    if (typeof cancelAnimationFrame === 'function') {
      for (const frameId of layoutFrames) cancelAnimationFrame(frameId);
    }
    layoutFrames.clear();
    cancelHoverClose();
    cancelMultiClose();
    hoverMotionCoordinator.clear();
    hoverMotion.cancelMorph();
    multiMotion.cancelMorph();
    hoverCtxAgentOverride = null;
    clearHighlightedSlot();
    multiRunningWidget.refs.stopLiveTicker();
  }

  scope.add(stopInteraction);
  scope.add(() => popoverEl.removeEventListener('animationend', onPopoverAnimationEnd));
  scope.add(() => hoverMotion.destroy());
  scope.add(() => multiMotion.destroy());
  scope.add(() => hoverMotionCoordinator.clear());
  scope.add(() => multiRunningWidget.destroy());
  scope.add(() => multiScrollbar.destroy());
  scope.add(() => hoverWidgetHost.destroy());
  scope.add(() => destroySingleSlotWidget());
  scope.add(() => appInstance?.destroy());
  return {
    elements: { popoverEl, hoverTipEl, multiPanelEl },
    get popoverOpen() { return popoverOpen; }, get tooltipOpen() { return tooltipOpen; },
    get multiOpen() { return multiOpen; }, get multiPinned() { return multiPinned; },
    setPopoverOpen, setTooltipOpen, setMultiOpen, setHoveredSlot, recordPointerCoords, scheduleMultiHoverClose,
    isPointerInMultiZone, isPointerStillInCapsule, isPointerInHoverZone,
    isHoverInteractive: isHoverInteractiveEnabled,
    isSingleSlotHover: () => getEffectiveCapsuleHoverMode() === 'slot' && Boolean(activeHoverSlotKey),
    getHoverAnchorEl: () => activeHoverSlotEl,
    isHoverMorphing: () => hoverMotion.isMorphing(),
    markHoverRelayout: () => hoverMotion.markPendingRelayout(),
    syncHoverStableRect: () => hoverMotion.syncStableRect(),
    isMultiMorphing: () => multiMotion.isMorphing(),
    markMultiRelayout: () => multiMotion.markPendingRelayout(),
    syncMultiStableRect: () => multiMotion.syncStableRect(),
    refreshActiveViewScrollbars, schedulePopoverLayoutSync,
    renderMultiRunningPanel, renderHoverWidgets, renderLoadingMulti, updateNotice, syncHoverAvailability, refreshLocale,
    scheduleHoverClose, cancelHoverClose, cancelMultiClose, stopInteraction, queueLayoutSync,
    clearPointer: () => { hasPointerCoords = false; },
    getLastPointer: () => hasPointerCoords ? { x: lastPointerX, y: lastPointerY } : null,
    hasPendingMultiClose: () => Boolean(multiLeaveTimer), pauseMultiTicker: () => multiRunningWidget.refs.pauseTicker(),
    destroy: scope.dispose,
  };
}
