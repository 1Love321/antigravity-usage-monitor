/**
 * @fileoverview Floating chart tooltip positioning, tracking and lifecycle.
 */

import { patchAttr, patchClasses, patchStyleVar } from '../../core/domPatch.js';

/**
 * Shared 2D pointer-following floating tooltip & focus-dot tracking controller.
 * Positions `.trend-tooltip` smoothly around the pointer (`above -> right -> left -> below`),
 * clamps inside the nearest scrollable viewport container, and arms `.is-tracking` (`150ms`)
 * on both the tooltip and active SVG focus dots after the initial reveal frame.
 */
export function createFloatingChartTooltipController({
  containerEl,
  tooltipEl,
  defaultTipWidth = 216,
  defaultTipHeight = 96,
  defaultViewWidth = 460,
  defaultViewHeight = 184,
  clipSelector = '.view-pane, .cons-view-stage, .models-analytics-pane, .table-viewport',
  useFloatingClass = true,
}) {
  if (useFloatingClass) {
    tooltipEl.classList.add('is-floating-tip');
  }

  let cachedWrapRect = null;
  let cachedClipRect = undefined;
  let boundScrollEl = null;
  let cachedTipW = 0;
  let cachedTipH = 0;
  let lastSizeKey = null;
  let tipTrackRaf = 0;
  let activeTrackedDots = [];

  function cancelTrackRaf() {
    if (
      tipTrackRaf &&
      typeof window !== 'undefined' &&
      typeof window.cancelAnimationFrame === 'function'
    ) {
      window.cancelAnimationFrame(tipTrackRaf);
    }
    tipTrackRaf = 0;
  }

  function invalidateRects() {
    cachedWrapRect = null;
    cachedClipRect = undefined;
    cachedTipW = 0;
    cachedTipH = 0;
    lastSizeKey = null;
  }

  function ensureScrollBinding() {
    if (boundScrollEl) return;
    const scrollEl = containerEl.closest?.('.custom-scroll-content') || null;
    if (!scrollEl || typeof scrollEl.addEventListener !== 'function') return;
    boundScrollEl = scrollEl;
    boundScrollEl.addEventListener('scroll', invalidateRects, { passive: true });
  }

  function getWrapRect() {
    if (!cachedWrapRect) {
      cachedWrapRect = containerEl.getBoundingClientRect?.() || null;
    }
    return cachedWrapRect;
  }

  function syncTrackedDots(nextDots, isTrackingActive) {
    const nextList = Array.isArray(nextDots) ? nextDots.filter(Boolean) : [];
    for (let i = 0; i < activeTrackedDots.length; i++) {
      const prevDot = activeTrackedDots[i];
      if (!nextList.includes(prevDot)) {
        patchClasses(prevDot, { 'is-tracking': false });
      }
    }
    if (isTrackingActive) {
      for (let i = 0; i < nextList.length; i++) {
        patchClasses(nextList[i], { 'is-tracking': true });
      }
    }
    activeTrackedDots = nextList;
  }

  function armTracking(wasHidden, nextDots) {
    if (!wasHidden) {
      syncTrackedDots(nextDots, tooltipEl.classList.contains('is-tracking'));
      return;
    }
    patchClasses(tooltipEl, { 'is-tracking': false });
    const dotList = Array.isArray(nextDots) ? nextDots.filter(Boolean) : [];
    for (let i = 0; i < dotList.length; i++) {
      patchClasses(dotList[i], { 'is-tracking': false });
    }
    activeTrackedDots = dotList;
    void tooltipEl.offsetWidth;
    cancelTrackRaf();
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      tipTrackRaf = window.requestAnimationFrame(() => {
        tipTrackRaf = 0;
        if (!tooltipEl.hasAttribute('hidden')) {
          patchClasses(tooltipEl, { 'is-tracking': true });
          for (let i = 0; i < activeTrackedDots.length; i++) {
            patchClasses(activeTrackedDots[i], { 'is-tracking': true });
          }
        }
      });
    } else {
      patchClasses(tooltipEl, { 'is-tracking': true });
      for (let i = 0; i < activeTrackedDots.length; i++) {
        patchClasses(activeTrackedDots[i], { 'is-tracking': true });
      }
    }
  }

  function positionNearAnchor({
    fallbackX,
    fallbackY,
    pointer = null,
    viewWidth = defaultViewWidth,
    viewHeight = defaultViewHeight,
    remeasureTip = false,
  }) {
    const wrapRect = getWrapRect();
    const wrapW =
      wrapRect && wrapRect.width > 0
        ? wrapRect.width
        : Number(containerEl.clientWidth || viewWidth || defaultViewWidth);
    const wrapH =
      wrapRect && wrapRect.height > 0
        ? wrapRect.height
        : Number(containerEl.offsetHeight || viewHeight || defaultViewHeight);

    if (remeasureTip || !(cachedTipW > 0) || !(cachedTipH > 0)) {
      cachedTipW = Number(tooltipEl.offsetWidth || 0) || defaultTipWidth;
      cachedTipH = Number(tooltipEl.offsetHeight || 0) || defaultTipHeight;
    }
    const tipW = cachedTipW;
    const tipH = cachedTipH;

    const hasPointer =
      pointer &&
      Number.isFinite(Number(pointer.clientX)) &&
      Number.isFinite(Number(pointer.clientY)) &&
      wrapRect &&
      wrapRect.width > 0 &&
      wrapRect.height > 0;

    const anchorX = hasPointer ? Number(pointer.clientX) - wrapRect.left : fallbackX;
    const anchorY = hasPointer ? Number(pointer.clientY) - wrapRect.top : fallbackY;

    if (cachedClipRect === undefined) {
      const clipEl = containerEl.closest?.(clipSelector) || null;
      cachedClipRect = clipEl?.getBoundingClientRect?.() || null;
    }
    const clipRect = cachedClipRect;
    const hasClip = Boolean(
      clipRect && clipRect.height > 0 && wrapRect && wrapRect.height > 0
    );
    const minY = hasClip ? clipRect.top - wrapRect.top + 6 : -tipH - 16;
    const maxY = hasClip ? clipRect.bottom - wrapRect.top - tipH - 6 : wrapH + 16;

    const maxLeft = Math.max(4, wrapW - tipW - 4);
    let leftPx = Math.max(4, Math.min(maxLeft, anchorX - tipW / 2));
    const aboveY = anchorY - tipH - 14;
    let topPx;

    if (aboveY >= minY) {
      topPx = Math.min(maxY, aboveY);
    } else if (anchorX + 16 + tipW <= wrapW - 4) {
      leftPx = anchorX + 16;
      topPx = Math.max(minY, Math.min(maxY, anchorY - tipH / 2));
    } else if (anchorX - 16 - tipW >= 4) {
      leftPx = anchorX - 16 - tipW;
      topPx = Math.max(minY, Math.min(maxY, anchorY - tipH / 2));
    } else {
      topPx = Math.max(minY, Math.min(maxY, anchorY + 18));
    }

    patchStyleVar(tooltipEl, '--tip-x', `${Math.round(leftPx)}px`);
    patchStyleVar(tooltipEl, '--tip-shift', '0px');
    patchStyleVar(tooltipEl, '--tip-y', `${Math.round(topPx)}px`);
  }

  function show({
    fallbackX,
    fallbackY,
    pointer = null,
    trackedDots = [],
    viewWidth = defaultViewWidth,
    viewHeight = defaultViewHeight,
    sizeKey = '',
  }) {
    ensureScrollBinding();
    const wasHidden = tooltipEl.hasAttribute('hidden');
    if (wasHidden) {
      patchAttr(tooltipEl, 'hidden', false);
    }
    const normalizedKey = String(sizeKey || '');
    const shouldRemeasure = wasHidden || normalizedKey !== lastSizeKey;
    lastSizeKey = normalizedKey;
    positionNearAnchor({
      fallbackX,
      fallbackY,
      pointer,
      viewWidth,
      viewHeight,
      remeasureTip: shouldRemeasure,
    });
    armTracking(wasHidden, trackedDots);
  }

  function hide() {
    invalidateRects();
    cancelTrackRaf();
    patchAttr(tooltipEl, 'hidden', true);
    patchClasses(tooltipEl, {
      'is-hm-bottom': false,
      'is-hm-top': false,
      'is-line-low': false,
      'is-tracking': false,
    });
    for (let i = 0; i < activeTrackedDots.length; i++) {
      patchClasses(activeTrackedDots[i], { 'is-tracking': false });
    }
    activeTrackedDots = [];
  }

  function destroy() {
    if (boundScrollEl && typeof boundScrollEl.removeEventListener === 'function') {
      boundScrollEl.removeEventListener('scroll', invalidateRects);
    }
    boundScrollEl = null;
    cancelTrackRaf();
    invalidateRects();
    activeTrackedDots = [];
  }

  return {
    show,
    hide,
    getWrapRect,
    invalidateRects,
    destroy,
  };
}
