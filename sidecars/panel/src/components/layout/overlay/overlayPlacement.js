/**
 * @fileoverview Capsule docking, responsive width and floating-panel placement.
 */

import { createDisposableScope } from '../../../core/disposableScope.js';
import { PANEL_SCALE_FACTORS, normalizeClientFontScale } from '../../../core/appearance.js';
import {
  POPOVER_WIDTH_SETTLED_EVENT,
  getElementContentWidth,
  getVisualTransformScale,
} from '../../../core/geometry.js';
import { patchAttr, patchClasses } from '../../../core/domPatch.js';
import { isComposerMountZone, normalizePopoverWidth as normalizeClientPopoverWidth, normalizePopoverWidthMode as normalizeClientPopoverWidthMode, normalizeTopbarCapsuleSlots as normalizeClientTopbarSlots, normalizePluginUpdateMode as normalizeClientUpdateMode } from '../../../../shared/settings-normalization.mjs';
import { isForceTopbarOverlay, resolveClientEffectiveOverlayMountMode } from '../../../../shared/window-bridge-protocol.mjs';
import { isMacHostPlatform } from '../../../core/hostRoute.js';
import { computeCapsuleLayoutState, findNativeTopRightAnchor, getLeftSidebarRightEdge, getRightSidebarLeftEdge, getRightSidebarLayoutElements, isIdeExtensionChatFrame, isImmediatelyBeforeNode, isOverlayHostNode, resolveActiveDockTarget, resolveComposerZoneTargets, resolveTopbarDockTarget } from '../overlayHostAnchors.js';

const FLOATING_CARD_WIDTH = 522;
const POPOVER_BASE_WIDTH = 540;
const POPOVER_MAX_AUTO_WIDTH = 960;
const MULTI_PANEL_WIDTH = 522;
const MULTI_PANEL_EMPTY_WIDTH = 256;


export function createOverlayPlacement({ capsuleHost, portalHost, capsuleBtn, multiBtn, topbarUpdateBtn, zoneManager = null, panels, theme, isDisposed, getTelemetry, resolveEffectiveShowMulti, onComposerAvailabilityChanged = null }) {
  const { popoverEl, hoverTipEl, multiPanelEl } = panels.elements;
  const { refreshActiveViewScrollbars, setPopoverOpen, setTooltipOpen, setMultiOpen } = panels;
  const { ensureWorkbenchThemeObserved } = theme;
  let layoutMode = 'wide';
  let observedTitlebar = null;
  const measuredWidthCache = new WeakMap();
  let dockRafId = 0;
  let layoutRafId = 0;
  let lastHostBoundsSig = '';
  let lastComposerAvailable = true;
  let lastZoneTargetsById = new Map();
  let lastResolvedZonePlan = null;
  let lastStepsAutoWidth = 0;
  let lastStepsAutoWidthSig = '';
  let popoverWidthMorphTimer = 0;
  let popoverWidthMorphCleanup = null;

  function clearPopoverWidthMorph({ notifySettled = false } = {}) {
    if (popoverWidthMorphTimer) {
      clearTimeout(popoverWidthMorphTimer);
      popoverWidthMorphTimer = 0;
    }
    if (popoverWidthMorphCleanup) {
      popoverWidthMorphCleanup();
      popoverWidthMorphCleanup = null;
    }
    const wasMorphing = Boolean(popoverEl.classList?.contains?.('is-width-morphing'));
    patchClasses(popoverEl, { 'is-width-morphing': false });
    patchAttr(popoverEl, 'data-target-popover-w', null);
    if (notifySettled && wasMorphing && typeof popoverEl.dispatchEvent === 'function') {
      const evt =
        typeof CustomEvent === 'function'
          ? new CustomEvent(POPOVER_WIDTH_SETTLED_EVENT)
          : { type: POPOVER_WIDTH_SETTLED_EVENT };
      popoverEl.dispatchEvent(evt);
    }
  }

  function startPopoverWidthMorph(targetWidth = 0) {
    if (popoverWidthMorphTimer) {
      clearTimeout(popoverWidthMorphTimer);
      popoverWidthMorphTimer = 0;
    }
    if (popoverWidthMorphCleanup) {
      popoverWidthMorphCleanup();
      popoverWidthMorphCleanup = null;
    }
    patchAttr(
      popoverEl,
      'data-target-popover-w',
      targetWidth > 0 ? String(Math.round(targetWidth)) : null
    );
    patchClasses(popoverEl, { 'is-width-morphing': true });
    const finishMorph = () => {
      clearPopoverWidthMorph({ notifySettled: true });
      if (!isDisposed() && panels.popoverOpen) {
        refreshActiveViewScrollbars();
      }
    };
    if (typeof popoverEl.addEventListener === 'function') {
      const onTransitionEnd = (e) => {
        if (e && e.target && e.target !== popoverEl) return;
        if (e && e.propertyName && e.propertyName !== 'width') return;
        finishMorph();
      };
      popoverEl.addEventListener('transitionend', onTransitionEnd);
      popoverWidthMorphCleanup = () => {
        popoverEl.removeEventListener?.('transitionend', onTransitionEnd);
      };
    }
    popoverWidthMorphTimer = setTimeout(finishMorph, 180);
  }

  let patchedActionToolbar = null;
  let patchedActionToolbarPrevMargin = '';
  function restorePatchedActionToolbar() {
    if (!patchedActionToolbar) return;
    if (patchedActionToolbar.style) {
      patchedActionToolbar.style.marginLeft = patchedActionToolbarPrevMargin;
    }
    patchedActionToolbar = null;
    patchedActionToolbarPrevMargin = '';
  }

  function isHostBeforeAnchorSkippingOverlayHosts(hostEl, anchorNode) {
    if (!hostEl || !anchorNode) return false;
    if (isImmediatelyBeforeNode(hostEl, anchorNode)) return true;
    let cur = hostEl.nextElementSibling !== undefined ? hostEl.nextElementSibling : hostEl.nextSibling;
    while (cur && isOverlayHostNode(cur)) {
      if (cur === anchorNode) return true;
      cur = cur.nextElementSibling !== undefined ? cur.nextElementSibling : cur.nextSibling;
    }
    return cur === anchorNode;
  }

  function isHostAtEndSkippingOverlayHosts(hostEl, container) {
    if (!hostEl || !container) return false;
    if ((hostEl.parentElement || hostEl.parentNode) !== container) return false;
    let cur = hostEl.nextElementSibling !== undefined ? hostEl.nextElementSibling : hostEl.nextSibling;
    while (cur && isOverlayHostNode(cur)) {
      cur = cur.nextElementSibling !== undefined ? cur.nextElementSibling : cur.nextSibling;
    }
    return !cur;
  }

  function resolveZoneSyncPlan() {
    const curTel = getTelemetry();
    const curSettings = curTel?.settings || null;
    const mountMode = resolveClientEffectiveOverlayMountMode(curSettings);
    const forceZone = isForceTopbarOverlay() ? 'topbar' : null;
    const showMulti = resolveEffectiveShowMulti(curTel);
    const slotKeys = normalizeClientTopbarSlots(curSettings?.topbarCapsuleSlots);

    if (!zoneManager) {
      const singleDock = resolveActiveDockTarget({
        capsuleNode: capsuleHost,
        portalNode: portalHost,
        patchedNode: patchedActionToolbar,
      });
      return {
        isMultiZone: false,
        composerAvailable: singleDock?.kind === 'composer',
        primaryDock: singleDock,
        entries: [{ zoneId: singleDock?.zoneId || 'topbar', host: capsuleHost, capsuleBtn, isPrimary: true, hasMulti: showMulti, slotIndices: slotKeys.map((_, i) => i) }],
        targetsByZone: new Map([[singleDock?.zoneId || 'topbar', singleDock]]),
      };
    }

    const previewPlan = zoneManager.resolveEffectiveZones(curSettings, {
      mountMode,
      forceZone,
      showMulti,
      slotKeys,
      composerAvailable: true,
    });
    const needsComposer = previewPlan.orderedZones.some((z) => isComposerMountZone(z.zoneId));
    const needsTopbar = previewPlan.orderedZones.some((z) => !isComposerMountZone(z.zoneId));

    const composerCtx = needsComposer
      ? resolveComposerZoneTargets({
          capsuleNode: capsuleHost,
          portalNode: portalHost,
          patchedNode: patchedActionToolbar,
        })
      : null;
    const composerAvailable = needsComposer ? Boolean(composerCtx) : true;
    const topbarDock =
      needsTopbar || (!composerAvailable && !isIdeExtensionChatFrame())
        ? resolveTopbarDockTarget()
        : null;

    if (composerAvailable !== lastComposerAvailable) {
      lastComposerAvailable = composerAvailable;
      onComposerAvailabilityChanged?.(composerAvailable);
    }

    const activeEntries = zoneManager.getAllEntries();
    const targetsByZone = new Map();
    for (const entry of activeEntries) {
      if (isComposerMountZone(entry.zoneId)) {
        const zTarget = composerCtx?.zones?.[entry.zoneId] || null;
        if (zTarget) {
          targetsByZone.set(entry.zoneId, zTarget);
        } else if (!isIdeExtensionChatFrame() && !needsTopbar && entry.isPrimary) {
          targetsByZone.set(entry.zoneId, topbarDock);
        } else {
          targetsByZone.set(entry.zoneId, null);
        }
      } else {
        targetsByZone.set(entry.zoneId, topbarDock);
      }
    }
    const primaryEntry = activeEntries.find((e) => e.isPrimary) || activeEntries[0];
    const primaryDock = primaryEntry ? targetsByZone.get(primaryEntry.zoneId) || null : null;
    const plan = {
      isMultiZone: activeEntries.length > 1,
      composerAvailable,
      primaryDock,
      entries: activeEntries,
      targetsByZone,
    };
    lastResolvedZonePlan = plan;
    return plan;
  }

  function resolveRuntimeDockTarget() {
    if (!zoneManager) {
      return resolveActiveDockTarget({
        capsuleNode: capsuleHost,
        portalNode: portalHost,
        patchedNode: patchedActionToolbar,
      });
    }
    return resolveZoneSyncPlan().primaryDock;
  }

  function isSingleHostPlacementSynced(hostEl, dock, { isPrimary = true, zoneId = 'topbar' } = {}) {
    const curDockAttr = hostEl.getAttribute('data-dock');
    if (!hostEl.isConnected) return false;
    if (!dock) {
      if (isIdeExtensionChatFrame() || (!isPrimary && isComposerMountZone(zoneId))) {
        return curDockAttr === 'pending-composer' && hostEl.style.display === 'none';
      }
      return isPrimary ? curDockAttr === 'fixed' : hostEl.style.display === 'none';
    }
    if (hostEl.style.display === 'none') return false;
    if (!dock.targetContainer?.contains?.(hostEl) || curDockAttr !== dock.kind) return false;
    if (dock.kind === 'composer') {
      if (dock.anchorNode) {
        if (!isHostBeforeAnchorSkippingOverlayHosts(hostEl, dock.anchorNode)) return false;
      } else if (!isHostAtEndSkippingOverlayHosts(hostEl, dock.targetContainer)) {
        return false;
      }
    }
    return true;
  }

  function isDockPlacementSynced(dockOverride = undefined) {
    if (!portalHost.isConnected) return false;
    if (!zoneManager) {
      return isSingleHostPlacementSynced(capsuleHost, dockOverride, { isPrimary: true });
    }
    const plan =
      dockOverride !== undefined &&
      lastResolvedZonePlan &&
      dockOverride === lastResolvedZonePlan.primaryDock
        ? lastResolvedZonePlan
        : resolveZoneSyncPlan();
    for (const entry of plan.entries) {
      const zDock = plan.targetsByZone.get(entry.zoneId) || null;
      if (
        !isSingleHostPlacementSynced(entry.host, zDock, {
          isPrimary: entry.isPrimary,
          zoneId: entry.zoneId,
        })
      ) {
        return false;
      }
    }
    return true;
  }

  const isMac = () => isMacHostPlatform(getTelemetry());

  function updateFixedFallbackPosition() {
    const dockMode = capsuleHost.getAttribute('data-dock');
    if (dockMode === 'flow' || dockMode === 'ide-titlebar' || dockMode === 'composer') {
      capsuleHost.style.top = '';
      capsuleHost.style.right = '';
      return;
    }
    const vw = Number(window.innerWidth || 1280);
    const minRight = isMac() ? 12 : 144;
    let rightOffset = minRight;
    const anchor = findNativeTopRightAnchor();
    if (anchor?.getBoundingClientRect) {
      const r = anchor.getBoundingClientRect();
      if (r.width > 0 && r.left > 0 && r.left < vw) {
        rightOffset = Math.max(minRight, Math.ceil(vw - r.left + 6));
      }
    }
    capsuleHost.style.top = '7px';
    capsuleHost.style.right = `${rightOffset}px`;
  }

  function syncCapsuleOsAttr() {
    const nextOs = isMac() ? 'mac' : 'default';
    const hosts = zoneManager?.getAllHosts?.() || [capsuleHost];
    for (const host of hosts) {
      if (host.getAttribute('data-os') !== nextOs) {
        patchAttr(host, 'data-os', nextOs);
        if (host === capsuleHost && host.getAttribute('data-dock') === 'fixed') {
          updateFixedFallbackPosition();
        }
      }
    }
  }

  function isInteractiveHostElement(el) {
    const tag = String(el?.tagName || '').toLowerCase();
    if (
      tag === 'button' ||
      tag === 'input' ||
      tag === 'select' ||
      tag === 'textarea' ||
      tag === 'svg' ||
      tag === 'img' ||
      tag === 'canvas'
    ) {
      return true;
    }
    const role = String(el?.getAttribute?.('role') || '').toLowerCase();
    return (
      role === 'button' ||
      role === 'combobox' ||
      role === 'textbox' ||
      Boolean(el?.hasAttribute?.('aria-haspopup'))
    );
  }

  function hasDirectNonWhitespaceText(el) {
    const nodes = el?.childNodes;
    if (!nodes || !nodes.length) return false;
    for (const node of nodes) {
      if (node && node.nodeType === 3 && String(node.nodeValue || '').trim()) {
        return true;
      }
    }
    return false;
  }

  function isEmptyHostSpacer(el) {
    if (!el || isInteractiveHostElement(el)) return false;
    if (el.children && el.children.length > 0) return false;
    return !String(el.textContent || '').trim();
  }

  function isFlexGrowHostWrapper(el, cs) {
    if (!el || isInteractiveHostElement(el)) return false;
    if (!el.children || el.children.length === 0) return false;
    if (hasDirectNonWhitespaceText(el)) return false;
    const grow = parseFloat(cs?.flexGrow);
    if (Number.isFinite(grow) && grow > 0) return true;
    return /\b(?:flex-1|flex-auto|grow|flex-grow)\b/.test(String(el.className || ''));
  }

  function sumInFlowHostChildrenWidth(container) {
    if (!container?.children) return 0;
    let total = 0;
    let counted = 0;
    for (const child of container.children) {
      if (!child || isOverlayHostNode(child)) continue;
      if (child.hasAttribute?.('hidden')) continue;
      let cs = null;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        cs = window.getComputedStyle(child);
        if (cs?.display === 'none' || cs?.position === 'absolute' || cs?.position === 'fixed') {
          continue;
        }
      }
      if (isEmptyHostSpacer(child)) continue;
      const hasNestedOverlay =
        typeof child.querySelector === 'function' &&
        Boolean(child.querySelector('[data-ag-overlay-host="1"]'));
      if (hasNestedOverlay || isFlexGrowHostWrapper(child, cs)) {
        const subW = sumInFlowHostChildrenWidth(child);
        if (subW > 0) {
          total += subW;
          counted += 1;
        }
        continue;
      }
      const r = child.getBoundingClientRect?.();
      if (r && Number.isFinite(r.width) && r.width > 0) {
        total += r.width;
        counted += 1;
      }
    }
    if (counted > 1 && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const pcs = window.getComputedStyle(container);
      const rawGap = parseFloat(pcs?.columnGap) || parseFloat(pcs?.gap) || 0;
      if (Number.isFinite(rawGap) && rawGap > 0) {
        total += (counted - 1) * Math.min(16, rawGap);
      }
    }
    return total;
  }

  function measureComposerHostOccupiedWidth(dockTarget) {
    const footerRow = dockTarget?.footerRow || null;
    if (!footerRow?.children) return 0;
    const leftGroup = dockTarget.leftGroup || null;
    const rightGroup = dockTarget.rightGroup || null;
    let occupied = 0;
    for (const child of footerRow.children) {
      if (!child || isOverlayHostNode(child)) continue;
      if (child.hasAttribute?.('hidden')) continue;
      let cs = null;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        cs = window.getComputedStyle(child);
        if (cs?.display === 'none' || cs?.position === 'absolute' || cs?.position === 'fixed') {
          continue;
        }
      }
      if (isEmptyHostSpacer(child)) continue;
      if (child === leftGroup || child === rightGroup) {
        occupied += sumInFlowHostChildrenWidth(child);
      } else {
        const hasNestedOverlay =
          typeof child.querySelector === 'function' &&
          Boolean(child.querySelector('[data-ag-overlay-host="1"]'));
        if (hasNestedOverlay || isFlexGrowHostWrapper(child, cs)) {
          occupied += sumInFlowHostChildrenWidth(child);
        } else {
          const r = child.getBoundingClientRect?.();
          if (r && Number.isFinite(r.width) && r.width > 0) {
            occupied += r.width;
          }
        }
      }
    }
    return occupied;
  }

  function measureAvailableTitlebarWidth(dockTarget) {
    const titlebar = dockTarget?.titlebar || null;
    if (dockTarget?.kind === 'composer' && titlebar?.getBoundingClientRect) {
      const cRect = titlebar.getBoundingClientRect();
      const fRect = dockTarget.footerRow?.getBoundingClientRect?.();
      const rowWidth = fRect && fRect.width > 0 ? fRect.width : cRect.width;
      if (rowWidth > 0) {
        const hostOccupied = measureComposerHostOccupiedWidth(dockTarget);
        if (hostOccupied > 0) {
          let footerPadH = 0;
          if (
            dockTarget.footerRow &&
            typeof window !== 'undefined' &&
            typeof window.getComputedStyle === 'function'
          ) {
            const fcs = window.getComputedStyle(dockTarget.footerRow);
            footerPadH = (parseFloat(fcs?.paddingLeft) || 0) + (parseFloat(fcs?.paddingRight) || 0);
          }
          return rowWidth - hostOccupied - Math.max(12, Math.ceil(footerPadH) + 8);
        }
        const leftEdge =
          Number.isFinite(dockTarget.leftClusterRightEdge) &&
          dockTarget.leftClusterRightEdge > cRect.left + 12
            ? dockTarget.leftClusterRightEdge
            : cRect.left + 12;
        const leftOccupied = Math.max(12, leftEdge - cRect.left);
        if (dockTarget.composerGroup === 'left') {
          return rowWidth - leftOccupied - 160;
        }
        const aRect = dockTarget.anchorNode?.getBoundingClientRect?.();
        if (aRect && aRect.width > 0) {
          const rightOccupied = Math.max(aRect.width + 8, cRect.right - aRect.left);
          return cRect.width - leftOccupied - rightOccupied - 16;
        }
        if (!dockTarget.anchorNode) {
          return cRect.width - leftOccupied - 28;
        }
      }
    }

    if (dockTarget?.kind === 'ide-titlebar' && titlebar?.getBoundingClientRect) {
      const tbRect = titlebar.getBoundingClientRect();
      if (tbRect.width > 0) {
        let leftContentWidth = 12;
        const leftGroup =
          titlebar.querySelector?.(':scope > .titlebar-left') ||
          titlebar.querySelector?.('.titlebar-left');
        if (leftGroup) {
          let leftSum = 0;
          if (typeof window.getComputedStyle === 'function') {
            leftSum += parseFloat(window.getComputedStyle(leftGroup).paddingLeft) || 0;
          }
          if (leftGroup.children) {
            for (const child of leftGroup.children) {
              if (child?.getBoundingClientRect) {
                leftSum += Math.max(0, child.getBoundingClientRect().width);
              }
            }
          }
          leftContentWidth = Math.min(Math.round(tbRect.width * 0.45), Math.max(12, leftSum));
        }

        let minCenterWidth = 0;
        const centerGroup =
          titlebar.querySelector?.(':scope > .titlebar-center') ||
          titlebar.querySelector?.('.titlebar-center');
        if (centerGroup?.getBoundingClientRect) {
          const cr = centerGroup.getBoundingClientRect();
          if (cr.width > 0 && cr.height > 0) {
            minCenterWidth = Math.min(220, Math.ceil(cr.width));
          }
        }

        let rightSiblingsWidth = 0;
        let hasVisibleWindowControls = false;
        const rightGroup = dockTarget.targetContainer;
        if (rightGroup?.children) {
          for (const child of rightGroup.children) {
            if (child === capsuleHost || !child?.getBoundingClientRect) continue;
            const cw = Math.max(0, child.getBoundingClientRect().width);
            rightSiblingsWidth += cw;
            if (cw > 0 && child.classList?.contains?.('window-controls-container')) {
              hasVisibleWindowControls = true;
            }
          }
        }
        if (navigator?.windowControlsOverlay?.visible) {
          const wcoRect = navigator.windowControlsOverlay.getTitlebarAreaRect?.();
          if (wcoRect && wcoRect.width > 0) {
            if (!hasVisibleWindowControls && tbRect.right > wcoRect.right + 4) {
              rightSiblingsWidth += tbRect.right - wcoRect.right;
            }
            const leftOverlayInset = wcoRect.left - tbRect.left;
            if (leftOverlayInset > leftContentWidth) {
              leftContentWidth = Math.min(
                Math.round(tbRect.width * 0.45),
                Math.ceil(leftOverlayInset)
              );
            }
          }
        }

        return tbRect.width - leftContentWidth - minCenterWidth - rightSiblingsWidth - 28;
      }
    }

    if (titlebar?.getBoundingClientRect) {
      const tbRect = titlebar.getBoundingClientRect();
      if (tbRect.width > 0) {
        const titleEl = titlebar.firstElementChild;
        const titleInner = titleEl?.firstElementChild;
        const macTrafficReserve = isMac() ? 80 : 168;
        const contentStart = titleInner?.getBoundingClientRect
          ? Math.max(8, titleInner.getBoundingClientRect().left - tbRect.left)
          : tbRect.left < macTrafficReserve
            ? macTrafficReserve - tbRect.left
            : 12;
        const minTitleWidth = 180;
        let siblingButtonsWidth = 64;
        let rightPad = 8;
        const rightGroup = capsuleHost.parentElement;
        if (rightGroup && rightGroup !== titlebar) {
          const auxOpen =
            typeof document.querySelector === 'function' &&
            Boolean(document.querySelector('[data-testid="aux-pane-sash"]'));
          const root =
            typeof document.querySelector === 'function'
              ? document.querySelector('div.h-screen.w-screen')
              : null;
          const rightClusterVar =
            root?.style?.getPropertyValue?.('--right-cluster-width')?.trim() || '';
          if (auxOpen) {
            rightPad = 8;
          } else if (rightClusterVar) {
            rightPad = Math.max(8, (parseFloat(rightClusterVar) || 44) - 4);
          } else if (typeof window.getComputedStyle === 'function') {
            rightPad = parseFloat(window.getComputedStyle(rightGroup).paddingRight) || 0;
          }
          if (rightGroup.children) {
            let sum = 0;
            for (const child of rightGroup.children) {
              if (child !== capsuleHost && child.getBoundingClientRect) {
                sum += child.getBoundingClientRect().width;
              }
            }
            if (sum > 0) siblingButtonsWidth = sum + 8;
          }
        }
        return tbRect.width - contentStart - minTitleWidth - rightPad - siblingButtonsWidth;
      }
    }
    if (window.innerWidth) {
      return window.innerWidth - 360;
    }
    return 320;
  }

  function resolveHorizontalBounds(vw, navRight, rightEdge) {
    const maxRight = rightEdge > 0 ? Math.min(vw - 12, rightEdge - 10) : vw - 12;
    // Preserve readable width by shifting over the navigation when the central pane is narrow.
    const preferredMinLeft = navRight > 0 ? Math.max(12, navRight + 12) : 12;
    const minLeft = Math.min(preferredMinLeft, Math.max(12, maxRight - 280));
    const availableWidth = Math.max(1, maxRight - minLeft);
    return { minLeft, maxRight, availableWidth };
  }

  function readHostBoundsSnapshot() {
    const vw = Number(window.innerWidth || 1280);
    const vh = Number(window.innerHeight || 800);
    const navRight = getLeftSidebarRightEdge(vw);
    const isIdeTitlebarDock = capsuleHost.getAttribute('data-dock') === 'ide-titlebar';
    const multiRightEdge = getRightSidebarLeftEdge(vw);
    const panelRightEdge = isIdeTitlebarDock
      ? getRightSidebarLeftEdge(vw, { nativeBrowserOnly: true })
      : multiRightEdge;
    return {
      vw,
      vh,
      navRight,
      multiRightEdge,
      panelRightEdge,
      sig: `${vw}|${vh}|${navRight}|${multiRightEdge}|${panelRightEdge}`,
    };
  }

  function positionFloatingElements(opts = {}) {
    if (isDisposed()) return;
    const isInitialPopoverOpen = Boolean(opts?.isInitialPopoverOpen);
    const triggerBtn = zoneManager?.getActiveTriggerButton?.() || capsuleBtn;
    const triggerHost = zoneManager?.getActiveTriggerHost?.() || capsuleHost;
    const multiHost = zoneManager?.getMultiHost?.() || capsuleHost;
    const rawTriggerRect = triggerBtn?.getBoundingClientRect?.() || null;
    const fallbackRect = capsuleBtn?.getBoundingClientRect?.() || null;
    const multiRectFallback = multiBtn?.getBoundingClientRect?.() || null;
    const bRect =
      rawTriggerRect && (rawTriggerRect.width > 0 || rawTriggerRect.height > 0)
        ? rawTriggerRect
        : fallbackRect && (fallbackRect.width > 0 || fallbackRect.height > 0)
          ? fallbackRect
          : multiRectFallback;
    if (!bRect || (bRect.width === 0 && bRect.height === 0)) return;
    const bounds = readHostBoundsSnapshot();
    const { vw, vh, navRight, multiRightEdge, panelRightEdge } = bounds;
    lastHostBoundsSig = bounds.sig;
    const multiBounds = resolveHorizontalBounds(vw, navRight, multiRightEdge);
    const panelBounds =
      panelRightEdge === multiRightEdge
        ? multiBounds
        : resolveHorizontalBounds(vw, navRight, panelRightEdge);
    const curSettings = getTelemetry()?.settings;
    const panelScale =
      PANEL_SCALE_FACTORS[normalizeClientFontScale(curSettings?.fontScale)] ?? 1;
    const defaultCardW = Math.min(
      Math.round(FLOATING_CARD_WIDTH * panelScale),
      Math.max(280, vw - 24)
    );
    const isDockComposer = triggerHost.getAttribute('data-dock') === 'composer';
    const isTriggerComposerLeft =
      isDockComposer && triggerHost.getAttribute('data-composer-group') === 'left';
    const isMultiDockComposer = multiHost.getAttribute('data-dock') === 'composer';

    if (panels.multiOpen) {
      if (panels.isMultiMorphing?.()) {
        panels.markMultiRelayout?.();
      } else {
        const mRect = multiBtn.getBoundingClientRect?.() || bRect;
        const anchorRect = mRect.width > 0 || mRect.height > 0 ? mRect : bRect;
        const availMultiW = multiBounds.availableWidth;
        const isEmptyMulti = Boolean(multiPanelEl.classList?.contains?.('is-empty'));
        const targetMultiW = Math.min(
          Math.round((isEmptyMulti ? MULTI_PANEL_EMPTY_WIDTH : MULTI_PANEL_WIDTH) * panelScale),
          availMultiW
        );
        multiPanelEl.style.maxWidth = `${availMultiW}px`;
        const measuredW =
          Number(multiPanelEl.offsetWidth) ||
          Number(multiPanelEl.getBoundingClientRect?.().width) ||
          0;
        const panelW = measuredW > 0 ? Math.min(measuredW, availMultiW) : targetMultiW;
        const panelH =
          Number(multiPanelEl.offsetHeight) ||
          Number(multiPanelEl.getBoundingClientRect?.().height) ||
          (isEmptyMulti ? 92 : 320);
        const spaceBelowMulti = vh - anchorRect.bottom - 12;
        const spaceAboveMulti = anchorRect.top - 16;
        const openMultiAbove =
          (isMultiDockComposer && spaceAboveMulti > spaceBelowMulti) ||
          (anchorRect.bottom + 6 + panelH > vh - 8 && spaceAboveMulti > spaceBelowMulti);

        let top;
        let maxMultiH;
        if (openMultiAbove) {
          maxMultiH = Math.max(180, Math.floor(anchorRect.top - 20));
          multiPanelEl.style.maxHeight = `${maxMultiH}px`;
          const effMultiH = Math.min(Number(multiPanelEl.offsetHeight) || panelH, maxMultiH);
          top = Math.max(12, Math.round(anchorRect.top - effMultiH - 8));
        } else {
          top = Math.max(38, Math.round(anchorRect.bottom + 6));
          maxMultiH = Math.max(240, vh - top - 12);
          multiPanelEl.style.maxHeight = `${maxMultiH}px`;
        }
        patchClasses(multiPanelEl, { 'is-above': openMultiAbove });
        let left = Math.round(anchorRect.left);
        left = Math.min(left, multiBounds.maxRight - panelW);
        left = Math.max(multiBounds.minLeft, left);
        multiPanelEl.style.top = `${top}px`;
        multiPanelEl.style.left = `${left}px`;
        panels.syncMultiStableRect?.();
      }
    }

    const rightAnchorEdge =
      triggerBtn === capsuleBtn &&
      !topbarUpdateBtn.hasAttribute('hidden') &&
      topbarUpdateBtn.getBoundingClientRect
        ? Math.max(bRect.right, topbarUpdateBtn.getBoundingClientRect().right || 0)
        : bRect.right;

    if (panels.popoverOpen) {
      const maxPopCardW = panelBounds.availableWidth;
      const popWidthMode = normalizeClientPopoverWidthMode(curSettings?.popoverWidthMode);
      const baseAutoPopW = Math.min(Math.round(POPOVER_BASE_WIDTH * panelScale), maxPopCardW);
      let desiredPopW = baseAutoPopW;
      if (popWidthMode === 'custom') {
        desiredPopW = Math.min(
          normalizeClientPopoverWidth(curSettings?.popoverWidth),
          maxPopCardW
        );
      } else if (typeof popoverEl.querySelectorAll === 'function') {
        const stepsWidthSig = [
          normalizeClientFontScale(curSettings?.fontScale),
          Array.isArray(curSettings?.stepTableColumns) ? curSettings.stepTableColumns.join(',') : '',
          curSettings?.modelDisplayMode || '',
          curSettings?.showUpstreamModel ? 1 : 0,
          curSettings?.stepTokenComboFormat || '',
          curSettings?.showStepAgentBadge !== false ? 1 : 0,
        ].join('|');
        const isInHiddenTree = (node) => {
          let anc = node;
          while (anc && anc !== popoverEl) {
            if (anc.hasAttribute?.('hidden')) return true;
            anc = anc.parentElement || anc.parentNode;
          }
          return false;
        };
        const isInTurnRollupTree = (node) => {
          let anc = node;
          while (anc && anc !== popoverEl) {
            if (anc.classList?.contains?.('step-turns-viewport')) return true;
            anc = anc.parentElement || anc.parentNode;
          }
          return false;
        };
        const measureStepTablePopoverWidth = (pane, curPopW) => {
          const tableEl = pane.querySelector?.('.steps-data-table') || pane.firstElementChild;
          if (!tableEl) return 0;
          const paneContentW = getElementContentWidth(pane);
          let naturalTableW = 0;
          if (tableEl.style) {
            const wasLocked = Boolean(tableEl.classList?.contains?.('is-cols-locked'));
            const prevW = tableEl.style.width || '';
            const prevMinW = tableEl.style.minWidth || '';
            const theadEl = wasLocked ? tableEl.querySelector?.('thead') : null;
            const lockedThs = theadEl?.querySelectorAll
              ? Array.from(theadEl.querySelectorAll('th'))
              : [];
            const prevThWidths = lockedThs.map((th) => th?.style?.width || '');
            try {
              if (wasLocked) {
                tableEl.classList.remove('is-cols-locked');
                for (let i = 0; i < lockedThs.length; i++) {
                  if (lockedThs[i]?.style) lockedThs[i].style.width = '';
                }
              }
              tableEl.style.minWidth = '';
              tableEl.style.width = 'max-content';
              const { scaleX: tableScaleX } = getVisualTransformScale(tableEl, popoverEl);
              const rawTableRectW = Number(tableEl.getBoundingClientRect?.()?.width || 0);
              const unscaledRectW = rawTableRectW > 0 ? rawTableRectW / tableScaleX : 0;
              const layoutTableW = Math.max(
                Number(tableEl.scrollWidth || 0),
                Number(tableEl.offsetWidth || 0)
              );
              naturalTableW = Math.ceil(Math.max(unscaledRectW, layoutTableW));
            } finally {
              tableEl.style.width = prevW;
              tableEl.style.minWidth = prevMinW;
              if (wasLocked) {
                for (let i = 0; i < lockedThs.length; i++) {
                  if (lockedThs[i]?.style) lockedThs[i].style.width = prevThWidths[i];
                }
                tableEl.classList.add('is-cols-locked');
              }
            }
          } else {
            naturalTableW = Math.ceil(Number(tableEl.scrollWidth || tableEl.offsetWidth || 0));
          }
          if (naturalTableW <= 0) return 0;
          const chromeW =
            paneContentW > 0 && curPopW >= paneContentW
              ? Math.max(24, curPopW - paneContentW)
              : 52;
          return Math.min(POPOVER_MAX_AUTO_WIDTH, maxPopCardW, naturalTableW + chromeW + 4);
        };

        const panes = popoverEl.querySelectorAll('.table-viewport.is-step-table');
        const { scaleX: popScaleX } = getVisualTransformScale(popoverEl);
        const rawPopRectW = Number(popoverEl.getBoundingClientRect?.()?.width || 0);
        const curPopW = Number(
          popoverEl.offsetWidth ||
            (rawPopRectW > 0 ? rawPopRectW / popScaleX : 0) ||
            POPOVER_BASE_WIDTH
        );
        let sawPrimaryStepPane = false;
        let measuredStepAutoW = baseAutoPopW;
        for (const pane of panes) {
          if (isInHiddenTree(pane) || isInTurnRollupTree(pane)) continue;
          sawPrimaryStepPane = true;
          const candidateW = measureStepTablePopoverWidth(pane, curPopW);
          if (candidateW > 0) {
            measuredStepAutoW = Math.max(measuredStepAutoW, candidateW);
          }
        }
        if (sawPrimaryStepPane) {
          desiredPopW = Math.max(desiredPopW, measuredStepAutoW);
          lastStepsAutoWidth = desiredPopW;
          lastStepsAutoWidthSig = stepsWidthSig;
        } else {
          // On '按轮' (Turns) sub-tab, follow '按步查看' (Steps) measured width so switching
          // between Turns and Steps causes zero horizontal jump while never letting long prompts blow up width.
          const turnsPane = popoverEl.querySelector?.('.step-turns-viewport') || null;
          if (turnsPane && !isInHiddenTree(turnsPane)) {
            if (lastStepsAutoWidth > 0 && lastStepsAutoWidthSig === stepsWidthSig) {
              desiredPopW = Math.max(
                desiredPopW,
                Math.min(POPOVER_MAX_AUTO_WIDTH, maxPopCardW, lastStepsAutoWidth)
              );
            } else {
              let fallbackW = 0;
              for (const pane of panes) {
                if (!isInTurnRollupTree(pane) || isInHiddenTree(pane)) continue;
                const candidateW = measureStepTablePopoverWidth(pane, curPopW);
                if (candidateW > fallbackW) fallbackW = candidateW;
              }
              if (fallbackW > 0) {
                desiredPopW = Math.max(desiredPopW, fallbackW);
                lastStepsAutoWidth = desiredPopW;
                lastStepsAutoWidthSig = stepsWidthSig;
              } else if (lastStepsAutoWidth > 0) {
                desiredPopW = Math.max(
                  desiredPopW,
                  Math.min(POPOVER_MAX_AUTO_WIDTH, maxPopCardW, lastStepsAutoWidth)
                );
              }
            }
          }
        }
      }
      const prevPopWidthStyle = popoverEl.style.width || '';
      const prevPopLeftStyle = popoverEl.style.left || '';
      const nextPopWidthStyle = `${desiredPopW}px`;
      const panelW = Math.min(desiredPopW, maxPopCardW);
      const shouldAnimateWidth = Boolean(
        !isInitialPopoverOpen &&
          prevPopWidthStyle &&
          prevPopLeftStyle &&
          prevPopWidthStyle !== nextPopWidthStyle &&
          !popoverEl.classList?.contains?.('is-instant')
      );
      if (isInitialPopoverOpen) {
        clearPopoverWidthMorph({ notifySettled: true });
      } else if (shouldAnimateWidth) {
        startPopoverWidthMorph(panelW);
      }
      popoverEl.style.setProperty?.('--wm-popover-w', nextPopWidthStyle);
      popoverEl.style.width = nextPopWidthStyle;

      const spaceBelowPop = vh - bRect.bottom - 12;
      const spaceAbovePop = bRect.top - 16;
      const openPopAbove =
        (isDockComposer && spaceAbovePop > spaceBelowPop) ||
        (spaceBelowPop < 360 && spaceAbovePop > spaceBelowPop);

      let top;
      if (openPopAbove) {
        const maxPopH = Math.max(240, Math.floor(bRect.top - 20));
        const targetPopH = Math.min(608, maxPopH);
        popoverEl.style.height = `${targetPopH}px`;
        popoverEl.style.maxHeight = `${maxPopH}px`;
        const actualPopH = Math.min(Number(popoverEl.offsetHeight) || targetPopH, maxPopH);
        top = Math.max(12, Math.round(bRect.top - actualPopH - 8));
      } else {
        popoverEl.style.height = '';
        top = Math.max(38, Math.min(vh - 140, Math.round(bRect.bottom + 6)));
        popoverEl.style.maxHeight = `${Math.max(240, vh - top - 12)}px`;
      }
      patchClasses(popoverEl, { 'is-above': openPopAbove });
      let left = isTriggerComposerLeft
        ? Math.round(bRect.left)
        : Math.round(rightAnchorEdge - panelW);
      left = Math.min(left, panelBounds.maxRight - panelW);
      left = Math.max(panelBounds.minLeft, left);
      popoverEl.style.top = `${top}px`;
      popoverEl.style.left = `${left}px`;
      if (prevPopWidthStyle && prevPopWidthStyle !== nextPopWidthStyle) {
        refreshActiveViewScrollbars();
      }
    } else {
      clearPopoverWidthMorph({ notifySettled: true });
    }

    if (panels.tooltipOpen && !panels.popoverOpen && !panels.multiOpen) {
      if (panels.isHoverMorphing?.()) {
        panels.markHoverRelayout?.();
      } else {
        hoverTipEl.style.maxWidth = `${panelBounds.availableWidth}px`;
        const rawW =
          Number(hoverTipEl.offsetWidth) ||
          Number(hoverTipEl.getBoundingClientRect?.().width) ||
          defaultCardW;
        const tipW = Math.min(rawW, panelBounds.availableWidth);
        const tipH =
          Number(hoverTipEl.offsetHeight) ||
          Number(hoverTipEl.getBoundingClientRect?.().height) ||
          480;
        const spaceBelowTip = vh - bRect.bottom - 12;
        const spaceAboveTip = bRect.top - 16;
        const openTipAbove =
          (isDockComposer && spaceAboveTip > spaceBelowTip) ||
          (bRect.bottom + 6 + tipH > vh - 8 && spaceAboveTip > spaceBelowTip);

        let top;
        if (openTipAbove) {
          const maxTipH = Math.max(220, Math.floor(bRect.top - 20));
          hoverTipEl.style.maxHeight = `${maxTipH}px`;
          const effTipH = Math.min(Number(hoverTipEl.offsetHeight) || tipH, maxTipH);
          top = Math.max(12, Math.round(bRect.top - effTipH - 8));
        } else {
          top = Math.max(38, Math.round(bRect.bottom + 6));
          hoverTipEl.style.maxHeight = `${Math.max(240, vh - top - 12)}px`;
        }
        patchClasses(hoverTipEl, { 'is-above': openTipAbove });
        let left = isTriggerComposerLeft
          ? Math.round(bRect.left)
          : Math.round(rightAnchorEdge - tipW);
        if (panels.isSingleSlotHover?.()) {
          const slotEl = panels.getHoverAnchorEl?.();
          const sRect = slotEl?.getBoundingClientRect?.();
          if (sRect && sRect.width > 0) {
            left = Math.round(sRect.left + sRect.width / 2 - tipW / 2);
          }
        }
        left = Math.min(left, panelBounds.maxRight - tipW);
        left = Math.max(panelBounds.minLeft, left);
        hoverTipEl.style.top = `${top}px`;
        hoverTipEl.style.left = `${left}px`;
        panels.syncHoverStableRect?.();
      }
    }
  }

  function parseMaxSlotsAttr(raw) {
    const num = Number(raw);
    return Number.isFinite(num) && num >= 1 ? Math.floor(num) : null;
  }

  function readHostLayoutState(hostEl, fallbackMode = 'wide') {
    const mode = hostEl?.getAttribute?.('data-layout') || fallbackMode || 'wide';
    const maxSlots = parseMaxSlotsAttr(hostEl?.getAttribute?.('data-max-slots'));
    return { mode, maxSlots: mode === 'compact' ? maxSlots || 2 : maxSlots };
  }

  function applyHostLayoutState(hostEl, nextState) {
    if (!hostEl || !nextState) return;
    patchAttr(hostEl, 'data-layout', nextState.mode);
    patchAttr(
      hostEl,
      'data-max-slots',
      nextState.mode === 'compact' && Number.isFinite(nextState.maxSlots) && nextState.maxSlots >= 2
        ? String(nextState.maxSlots)
        : null
    );
  }

  function getOrderedActiveSlots(btnEl) {
    const children = btnEl?.children || btnEl?.childNodes || [];
    const ranked = [];
    for (const child of children) {
      if (!child || child.hasAttribute?.('hidden')) continue;
      if (!child.classList?.contains?.('wm-cap-slot')) continue;
      const rank = Number(child.getAttribute?.('data-vis-rank'));
      if (!Number.isFinite(rank) || rank < 1) continue;
      ranked.push({ rank, el: child });
    }
    ranked.sort((a, b) => a.rank - b.rank);
    return ranked.map((item) => item.el);
  }

  function buildSlotStyleSig(slotEl, dock, isSlotHover) {
    const cl = slotEl?.classList;
    const metric = String(slotEl?.getAttribute?.('data-metric') || '');
    const flags =
      (cl?.contains?.('is-graphic-only') ? 1 : 0) |
      (cl?.contains?.('is-slot-compact') ? 2 : 0) |
      (cl?.contains?.('is-ring-slot') ? 4 : 0) |
      (cl?.contains?.('is-bar-slot') ? 8 : 0) |
      (cl?.contains?.('is-text-only-slot') ? 16 : 0);
    return `${dock}|${isSlotHover ? 1 : 0}|${metric}|${flags}`;
  }

  function estimateCapsuleSlotWidth(slotEl, { isComposer = false, isSlotHover = false } = {}) {
    const cl = slotEl?.classList;
    const isGraphicOnly = Boolean(cl?.contains?.('is-graphic-only'));
    const isBar = Boolean(cl?.contains?.('is-bar-slot'));
    const isRing = Boolean(cl?.contains?.('is-ring-slot'));
    const isCompact = Boolean(cl?.contains?.('is-slot-compact'));
    const isTextOnly = Boolean(cl?.contains?.('is-text-only-slot'));
    const hoverPad = isSlotHover ? (isComposer ? 12 : 10) : 0;

    if (isGraphicOnly) {
      if (isComposer && isSlotHover) return 28;
      return (isBar ? 26 : 16) + (isSlotHover ? 8 : 0);
    }
    if (isCompact) {
      return (isComposer ? 32 : 34) + hoverPad;
    }
    if (isTextOnly) {
      return (isComposer ? 36 : 38) + hoverPad;
    }
    const metric = String(slotEl?.getAttribute?.('data-metric') || '');
    if (cl?.contains?.('wm-seg-ttft') || metric === 'ttft') {
      return (isComposer ? 36 : 38) + hoverPad;
    }
    if (cl?.contains?.('wm-seg-cache') || metric === 'cache_hit') {
      return (isRing || isBar ? 54 : isComposer ? 40 : 44) + hoverPad;
    }
    if (
      cl?.contains?.('wm-seg-cost') ||
      cl?.contains?.('wm-seg-tokens') ||
      cl?.contains?.('wm-seg-cache-ttl')
    ) {
      return (isComposer ? 44 : 48) + hoverPad;
    }
    if (cl?.contains?.('wm-ctx-seg') || metric === 'context') {
      return (isComposer ? 48 : 50) + hoverPad;
    }
    if (cl?.contains?.('wm-seg-speed') || metric === 'tps' || metric === 'stream_tps') {
      return (metric === 'stream_tps' ? 62 : 52) + hoverPad;
    }
    if (cl?.contains?.('wm-seg-quota')) {
      return (isComposer ? 58 : 64) + hoverPad;
    }
    return 46 + hoverPad;
  }

  function measureCapsuleEntryMetrics(
    entry,
    dockTarget,
    { showMulti = false, hasUpdate = false, fallbackSlotCount = 1, currentState = { mode: 'wide', maxSlots: null } } = {}
  ) {
    const dock = dockTarget?.kind || entry?.host?.getAttribute?.('data-dock') || 'flow';
    const isComposer = dock === 'composer';
    const btnEl = entry?.capsuleBtn || capsuleBtn;
    const isSlotHover = Boolean(btnEl?.classList?.contains?.('is-slot-hover-mode'));
    const orderedSlots = getOrderedActiveSlots(btnEl);

    if (orderedSlots.length === 0) {
      return {
        showMulti,
        hasUpdate,
        slotCount: Math.max(1, fallbackSlotCount),
      };
    }

    const currentlyVisibleLimit =
      currentState.mode === 'wide'
        ? orderedSlots.length
        : currentState.mode === 'compact'
          ? Math.max(1, Math.min(orderedSlots.length, currentState.maxSlots || 2))
          : currentState.mode === 'minimal'
            ? 1
            : 0;

    const btnW = Number(btnEl?.getBoundingClientRect?.()?.width || 0);
    const hasRealOffsetWidth = typeof btnEl?.offsetWidth === 'number' && btnEl.offsetWidth > 0;
    const liveVisibleWidths = [];
    let allVisiblePositive = currentlyVisibleLimit > 0;
    let sumVisible = 0;
    for (let i = 0; i < currentlyVisibleLimit; i += 1) {
      const w = Number(orderedSlots[i]?.getBoundingClientRect?.()?.width || 0);
      if (!Number.isFinite(w) || w <= 0) {
        allVisiblePositive = false;
        break;
      }
      liveVisibleWidths.push(w);
      sumVisible += w;
    }

    const hasTrustedDomLayout =
      allVisiblePositive &&
      btnW > 0 &&
      (currentlyVisibleLimit >= 2
        ? btnW >= sumVisible + (currentlyVisibleLimit - 1) * 2
        : hasRealOffsetWidth
          ? btnW >= sumVisible - 1
          : btnW > sumVisible);

    const slotWidths = [];
    for (let i = 0; i < orderedSlots.length; i += 1) {
      const slotEl = orderedSlots[i];
      const sig = buildSlotStyleSig(slotEl, dock, isSlotHover);
      const estimated = estimateCapsuleSlotWidth(slotEl, { isComposer, isSlotHover });
      if (hasTrustedDomLayout && i < currentlyVisibleLimit) {
        const measured = Math.ceil(liveVisibleWidths[i]);
        const isGraphicOnly = Boolean(slotEl?.classList?.contains?.('is-graphic-only'));
        const rawText = !isGraphicOnly ? String(slotEl?.textContent || '').trim() : '';
        const isPlaceholder = !isGraphicOnly && (!rawText || rawText === '--' || rawText === '—');
        const effectiveMeasured = isPlaceholder ? Math.max(measured, estimated) : measured;
        if (!isPlaceholder) {
          measuredWidthCache.set(slotEl, { sig, width: effectiveMeasured });
        }
        slotWidths.push(effectiveMeasured);
      } else {
        const cached = measuredWidthCache.get(slotEl);
        if (cached && cached.sig === sig && cached.width > 0) {
          slotWidths.push(cached.width);
        } else {
          slotWidths.push(estimated);
        }
      }
    }

    const multiMinimalWidth = isComposer ? 28 : 22;
    let multiWidth = 0;
    if (showMulti) {
      const isDotOnly = Boolean(multiBtn?.classList?.contains?.('is-dot-only'));
      const isCompactCount = Boolean(multiBtn?.classList?.contains?.('is-compact-count'));
      const multiSig = `${dock}|${isDotOnly ? 2 : isCompactCount ? 1 : 0}`;
      const estMulti = isDotOnly ? multiMinimalWidth : isCompactCount ? (isComposer ? 34 : 36) : 68;
      if (
        hasTrustedDomLayout &&
        currentState.mode !== 'minimal' &&
        currentState.mode !== 'ring-only'
      ) {
        const mw = Math.ceil(Number(multiBtn?.getBoundingClientRect?.()?.width || 0));
        if (mw > 0) {
          measuredWidthCache.set(multiBtn, { sig: multiSig, width: mw });
          multiWidth = mw;
        }
      }
      if (!multiWidth) {
        const cachedMulti = measuredWidthCache.get(multiBtn);
        multiWidth =
          cachedMulti && cachedMulti.sig === multiSig && cachedMulti.width > 0
            ? cachedMulti.width
            : estMulti;
      }
    }

    const updateMinimalWidth = 20;
    let updateWidth = 0;
    if (hasUpdate) {
      const updateSig = `${dock}|upd`;
      if (
        hasTrustedDomLayout &&
        currentState.mode !== 'minimal' &&
        currentState.mode !== 'ring-only'
      ) {
        const uw = Math.ceil(Number(topbarUpdateBtn?.getBoundingClientRect?.()?.width || 0));
        if (uw > 0) {
          measuredWidthCache.set(topbarUpdateBtn, { sig: updateSig, width: uw });
          updateWidth = uw;
        }
      }
      if (!updateWidth) {
        const cachedUpd = measuredWidthCache.get(topbarUpdateBtn);
        updateWidth =
          cachedUpd && cachedUpd.sig === updateSig && cachedUpd.width > 0 ? cachedUpd.width : 52;
      }
    }

    return {
      showMulti,
      hasUpdate,
      slotCount: slotWidths.length,
      slotWidths,
      multiWidth,
      multiMinimalWidth,
      updateWidth,
      updateMinimalWidth,
      capsulePadWidth: isComposer ? (isSlotHover ? 0 : 16) : isSlotHover ? 6 : 16,
      sepStride: isComposer ? (isSlotHover ? 5 : 13) : isSlotHover ? 9 : 15,
      hostGap: isComposer ? 2 : 6,
    };
  }

  function applyResponsiveLayoutToEntry(
    entry,
    dockTarget,
    { showMulti = false, hasUpdate = false, fallbackSlotCount = 1, syncPrimaryMode = false } = {}
  ) {
    const hostEl = entry?.host || capsuleHost;
    const avail = measureAvailableTitlebarWidth(dockTarget);
    const currentState = readHostLayoutState(hostEl, syncPrimaryMode ? layoutMode : 'wide');
    const metrics = measureCapsuleEntryMetrics(entry, dockTarget, {
      showMulti,
      hasUpdate,
      fallbackSlotCount,
      currentState,
    });
    const nextState = computeCapsuleLayoutState(avail, currentState, metrics);
    if (syncPrimaryMode && nextState.mode !== layoutMode) {
      layoutMode = nextState.mode;
    }
    applyHostLayoutState(hostEl, nextState);
    return nextState;
  }

  function updateResponsiveLayout(dockOverride = undefined) {
    if (isDisposed()) return;
    syncHostLayoutObservers();
    const curTel = getTelemetry();
    const showMulti = resolveEffectiveShowMulti(curTel);
    const curUpdateMode = normalizeClientUpdateMode(
      curTel?.settings?.pluginUpdateMode,
      curTel?.settings?.autoUpdatePlugin
    );
    const hasUpdate = Boolean(curTel?.cloudStatus?.updateAvailable) && curUpdateMode !== 'off';
    const entries = zoneManager?.getAllEntries?.() || null;

    if (!entries || entries.length <= 1) {
      const dockTarget = dockOverride === undefined ? resolveRuntimeDockTarget() : dockOverride;
      const singleEntry = entries?.[0] || {
        host: capsuleHost,
        capsuleBtn,
        hasMulti: true,
        isUpdateOwner: true,
        slotIndices: [],
      };
      const slotCount = normalizeClientTopbarSlots(curTel?.settings?.topbarCapsuleSlots).length;
      applyResponsiveLayoutToEntry(singleEntry, dockTarget, {
        showMulti,
        hasUpdate,
        fallbackSlotCount: slotCount,
        syncPrimaryMode: true,
      });
    } else {
      for (const entry of entries) {
        const entryDock =
          (entry.isPrimary && dockOverride !== undefined
            ? dockOverride
            : lastZoneTargetsById.get(entry.zoneId)) || null;
        if (entry.zoneId === 'topbar') {
          applyResponsiveLayoutToEntry(entry, entryDock, {
            showMulti: entry.hasMulti && showMulti,
            hasUpdate: entry.isUpdateOwner && hasUpdate,
            fallbackSlotCount: Math.max(1, entry.slotIndices.length),
            syncPrimaryMode: true,
          });
        } else {
          // Split composer pills hold compact targeted slots; keep them full fidelity unless crowded
          const entrySlotCount = entry.slotIndices.length;
          if (entrySlotCount >= 3 || (entry.hasMulti && showMulti && entrySlotCount >= 2)) {
            applyResponsiveLayoutToEntry(entry, entryDock, {
              showMulti: entry.hasMulti && showMulti,
              hasUpdate: entry.isUpdateOwner && hasUpdate,
              fallbackSlotCount: Math.max(1, entrySlotCount),
              syncPrimaryMode: false,
            });
          } else {
            applyHostLayoutState(entry.host, { mode: 'wide', maxSlots: null });
          }
        }
      }
    }
    if (capsuleHost.getAttribute('data-dock') === 'fixed') {
      updateFixedFallbackPosition();
    }
    if (panels.popoverOpen || panels.tooltipOpen || panels.multiOpen) {
      positionFloatingElements();
    }
  }

  let resizeObserver = null;
  let layoutAttributeObserver = null;
  let observedResizeElements = new Set();
  let observedAttrElements = new Set();

  function setsEqual(nextSet, prevSet) {
    if (nextSet.size !== prevSet.size) return false;
    for (const item of nextSet) {
      if (!prevSet.has(item)) return false;
    }
    return true;
  }

  function collectPaneAncestorWrappers(seedElements, targetSet) {
    const bodyEl = document.body;
    const rootEl = document.documentElement;
    for (const seed of seedElements) {
      if (!seed) continue;
      targetSet.add(seed);
      let parent = seed.parentElement;
      let depth = 0;
      while (parent && parent !== bodyEl && parent !== rootEl && depth < 8) {
        targetSet.add(parent);
        parent = parent.parentElement;
        depth += 1;
      }
    }
  }

  function syncHostLayoutObservers() {
    if (!resizeObserver && !layoutAttributeObserver) return false;
    const navEl = document.querySelector?.('div[role="navigation"]') || null;
    const rightSidebarEls = getRightSidebarLayoutElements();

    const nextResize = new Set();
    if (document.body) nextResize.add(document.body);
    if (observedTitlebar) nextResize.add(observedTitlebar);
    for (const target of lastZoneTargetsById.values()) {
      if (target?.footerRow) nextResize.add(target.footerRow);
    }
    collectPaneAncestorWrappers([navEl, ...rightSidebarEls], nextResize);

    const nextAttr = new Set();
    collectPaneAncestorWrappers([navEl, ...rightSidebarEls], nextAttr);

    let changed = false;
    if (resizeObserver && !setsEqual(nextResize, observedResizeElements)) {
      resizeObserver.disconnect();
      observedResizeElements = nextResize;
      for (const el of nextResize) {
        resizeObserver.observe(el);
      }
      changed = true;
    }
    if (layoutAttributeObserver && !setsEqual(nextAttr, observedAttrElements)) {
      layoutAttributeObserver.disconnect();
      observedAttrElements = nextAttr;
      for (const el of nextAttr) {
        layoutAttributeObserver.observe(el, {
          attributes: true,
          attributeFilter: ['style', 'class', 'hidden', 'aria-hidden'],
        });
      }
      changed = true;
    }
    return changed;
  }

  function scheduleLayoutSync() {
    if (isDisposed()) return;
    if (typeof requestAnimationFrame === 'function') {
      if (layoutRafId) return;
      layoutRafId = requestAnimationFrame(() => {
        layoutRafId = 0;
        updateResponsiveLayout();
      });
    } else {
      updateResponsiveLayout();
    }
  }

  let closedObserverSyncTimer = null;
  let lastObserverSyncMs = 0;

  function syncHostLayout() {
    if (isDisposed()) return;
    const anyOverlayOpen = Boolean(panels.popoverOpen || panels.tooltipOpen || panels.multiOpen);
    if (!anyOverlayOpen) {
      lastHostBoundsSig = '';
      const nowMs = Date.now();
      if (nowMs - lastObserverSyncMs < 250) {
        if (!closedObserverSyncTimer) {
          closedObserverSyncTimer = setTimeout(() => {
            closedObserverSyncTimer = null;
            if (isDisposed()) return;
            lastObserverSyncMs = Date.now();
            syncHostLayoutObservers();
          }, 250);
        }
        return;
      }
      if (closedObserverSyncTimer) {
        clearTimeout(closedObserverSyncTimer);
        closedObserverSyncTimer = null;
      }
      lastObserverSyncMs = nowMs;
      syncHostLayoutObservers();
      return;
    }
    if (closedObserverSyncTimer) {
      clearTimeout(closedObserverSyncTimer);
      closedObserverSyncTimer = null;
    }
    lastObserverSyncMs = Date.now();
    const observersChanged = syncHostLayoutObservers();
    const nextSig = readHostBoundsSnapshot().sig;
    if (!observersChanged && nextSig === lastHostBoundsSig) {
      return;
    }
    lastHostBoundsSig = nextSig;
    positionFloatingElements();
  }

  function dockHostToTarget(hostEl, dockTarget, { isPrimary = true, zoneId = 'topbar', bodyOrDoc } = {}) {
    if (dockTarget) {
      const { kind, titlebar, targetContainer, actionToolbar } = dockTarget;
      if (!targetContainer || targetContainer === hostEl || hostEl.contains?.(targetContainer)) {
        return;
      }
      if (hostEl.style.display === 'none') {
        hostEl.style.display = '';
      }
      if (kind === 'composer') {
        if (actionToolbar && patchedActionToolbar !== actionToolbar) {
          restorePatchedActionToolbar();
          if (actionToolbar?.style) {
            patchedActionToolbar = actionToolbar;
            patchedActionToolbarPrevMargin = actionToolbar.style.marginLeft || '';
            actionToolbar.style.marginLeft = '0px';
          }
        }
        if (dockTarget.anchorNode) {
          if (
            (hostEl.parentElement || hostEl.parentNode) !== targetContainer ||
            !isHostBeforeAnchorSkippingOverlayHosts(hostEl, dockTarget.anchorNode)
          ) {
            targetContainer.insertBefore(hostEl, dockTarget.anchorNode);
          }
        } else if (
          (hostEl.parentElement || hostEl.parentNode) !== targetContainer ||
          !isHostAtEndSkippingOverlayHosts(hostEl, targetContainer)
        ) {
          targetContainer.appendChild(hostEl);
        }
        patchAttr(hostEl, 'data-dock', 'composer');
        patchAttr(hostEl, 'data-composer-zone', dockTarget.zoneId || zoneId);
        patchAttr(hostEl, 'data-composer-group', dockTarget.composerGroup || 'right');
        patchAttr(
          hostEl,
          'data-composer-push',
          dockTarget.needsAutoMarginTransfer ? '1' : null
        );
      } else if (kind === 'ide-titlebar') {
        if (patchedActionToolbar !== actionToolbar) {
          restorePatchedActionToolbar();
          if (actionToolbar?.style) {
            patchedActionToolbar = actionToolbar;
            patchedActionToolbarPrevMargin = actionToolbar.style.marginLeft || '';
            actionToolbar.style.marginLeft = '0px';
          }
        }
        if (hostEl.parentElement !== targetContainer || targetContainer.firstChild !== hostEl) {
          if (targetContainer.firstChild) {
            targetContainer.insertBefore(hostEl, targetContainer.firstChild);
          } else {
            targetContainer.appendChild(hostEl);
          }
        }
        patchAttr(hostEl, 'data-dock', 'ide-titlebar');
        patchAttr(hostEl, 'data-composer-zone', null);
        patchAttr(hostEl, 'data-composer-group', null);
        patchAttr(hostEl, 'data-composer-push', null);
      } else {
        if (hostEl.parentElement !== targetContainer) {
          if (targetContainer.firstChild && targetContainer !== titlebar) {
            targetContainer.insertBefore(hostEl, targetContainer.firstChild);
          } else {
            targetContainer.appendChild(hostEl);
          }
        }
        patchAttr(hostEl, 'data-dock', 'flow');
        patchAttr(hostEl, 'data-composer-zone', null);
        patchAttr(hostEl, 'data-composer-group', null);
        patchAttr(hostEl, 'data-composer-push', null);
      }
      if (hostEl.style.top) hostEl.style.top = '';
      if (hostEl.style.right) hostEl.style.right = '';
      if (isPrimary && observedTitlebar !== titlebar) {
        observedTitlebar = titlebar;
      }
      return;
    }

    if (isIdeExtensionChatFrame() || (!isPrimary && isComposerMountZone(zoneId))) {
      if (isPrimary) {
        if (panels.popoverOpen) setPopoverOpen(false);
        if (panels.multiOpen) setMultiOpen(false, { immediate: true, skipRecordClosed: true });
        if (panels.tooltipOpen) setTooltipOpen(false, { immediate: true, skipRecordClosed: true });
      }
      if (bodyOrDoc && (hostEl.parentElement || hostEl.parentNode) !== bodyOrDoc) {
        bodyOrDoc.appendChild(hostEl);
      }
      hostEl.style.display = 'none';
      patchAttr(hostEl, 'data-dock', 'pending-composer');
      patchAttr(hostEl, 'data-composer-zone', null);
      patchAttr(hostEl, 'data-composer-group', null);
      patchAttr(hostEl, 'data-composer-push', null);
      return;
    }

    if (isPrimary && bodyOrDoc) {
      if (hostEl.style.display === 'none') {
        hostEl.style.display = '';
      }
      if (hostEl.parentElement !== bodyOrDoc) {
        bodyOrDoc.appendChild(hostEl);
      }
      patchAttr(hostEl, 'data-dock', 'fixed');
      patchAttr(hostEl, 'data-composer-zone', null);
      patchAttr(hostEl, 'data-composer-group', null);
      patchAttr(hostEl, 'data-composer-push', null);
      updateFixedFallbackPosition();
    }
  }

  function ensureCapsuleDocked() {
    if (isDisposed()) return false;
    const bodyOrDoc = document.body || document.documentElement;
    if (bodyOrDoc && !portalHost.isConnected) {
      bodyOrDoc.appendChild(portalHost);
    }
    syncCapsuleOsAttr();
    ensureWorkbenchThemeObserved();

    const plan = resolveZoneSyncPlan();
    lastZoneTargetsById = plan.targetsByZone;

    let anyActionToolbar = null;
    for (const entry of plan.entries) {
      const zDock = plan.targetsByZone.get(entry.zoneId) || null;
      if (zDock?.actionToolbar) {
        anyActionToolbar = zDock.actionToolbar;
      }
    }
    if (!anyActionToolbar) {
      restorePatchedActionToolbar();
    }

    for (const entry of plan.entries) {
      const zDock = plan.targetsByZone.get(entry.zoneId) || null;
      dockHostToTarget(entry.host, zDock, {
        isPrimary: entry.isPrimary,
        zoneId: entry.zoneId,
        bodyOrDoc,
      });
    }

    updateResponsiveLayout(plan.primaryDock);
    return Boolean(capsuleHost.isConnected && portalHost.isConnected);
  }

  function scheduleDockSync() {
    if (isDisposed()) return;
    if (typeof requestAnimationFrame === 'function') {
      if (dockRafId) return;
      dockRafId = requestAnimationFrame(() => {
        dockRafId = 0;
        ensureCapsuleDocked();
      });
    } else {
      ensureCapsuleDocked();
    }
  }


  function start() {
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => scheduleLayoutSync());
    }
    if (typeof MutationObserver !== 'undefined') {
      layoutAttributeObserver = new MutationObserver(() => scheduleLayoutSync());
    }
    syncHostLayoutObservers();
  }
  function stopScheduling() {
    if (dockRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(dockRafId);
    dockRafId = 0;
    if (layoutRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(layoutRafId);
    layoutRafId = 0;
    if (closedObserverSyncTimer) {
      clearTimeout(closedObserverSyncTimer);
      closedObserverSyncTimer = null;
    }
  }
  const scope = createDisposableScope('OverlayPlacement');
  scope.add(stopScheduling);
  scope.add(clearPopoverWidthMorph);
  scope.add(() => {
    resizeObserver?.disconnect();
    observedResizeElements.clear();
  });
  scope.add(() => {
    layoutAttributeObserver?.disconnect();
    observedAttrElements.clear();
    lastHostBoundsSig = '';
  });
  scope.add(restorePatchedActionToolbar);
  return { positionFloatingElements, updateResponsiveLayout, syncHostLayout, ensureCapsuleDocked, scheduleDockSync, resolveRuntimeDockTarget, isDockPlacementSynced, syncCapsuleOsAttr, start, stopScheduling, dispose: scope.dispose, getLayoutMode: () => layoutMode, isComposerAvailable: () => lastComposerAvailable };
}
