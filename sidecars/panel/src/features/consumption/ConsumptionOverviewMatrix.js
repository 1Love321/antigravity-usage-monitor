/**
 * @fileoverview Adaptive Unified Metric Matrix (`ConsumptionOverviewMatrix.js`).
 * Renders 1..9 consumption overview KPIs in the native `.cons-unified-matrix` grid
 * (`1..3` cols -> single row, `4` -> 2×2, `5..9` -> 3-col grid) with zero nested card boxes.
 * In `previewEditable` mode, reuses shared pointer-drag, sibling slide, dashed drop preview,
 * drop-settle, and FLIP layout animations matching `metricGridEditor.js`.
 */

import {
  DEFAULT_CONSUMPTION_OVERVIEW_METRICS,
  MAX_CONSUMPTION_OVERVIEW_METRICS,
  normalizeConsumptionOverviewMetrics,
} from '../../../shared/settings-normalization.mjs';
import {
  applyStageColorVars,
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import {
  applyRubberBand,
  areSlotListsEqual,
  buildReorderedItems,
  createClickSuppressor,
  createDropSettleAnimator,
  setTranslate3d,
  startPointerDragSession,
} from '../../core/drag.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';
import { prefersReducedMotion } from '../metrics/metricGridLayout.js';
import {
  patchStageToneClasses,
  resolveConsumptionMatrixCols,
  resolveConsumptionOverviewMetricCell,
} from '../../registries/consumptionRegistry.js';

export function createConsumptionOverviewMatrix({
  previewEditable = false,
  onClickMetric = null,
  onClickAddMetric = null,
  onPreviewMetrics = null,
  onReorderMetrics = null,
  onDragStart = null,
  onDragStateChange = null,
  onRequestVerticalDrag = null,
  canDragParentModule = null,
} = {}) {
  let currentMetrics = [...DEFAULT_CONSUMPTION_OVERVIEW_METRICS];
  let lastUpdatePayload = null;
  let pendingUpdatePayload = null;
  let activeDrag = null;
  let lastGeomSig = '';
  let skipNextFlip = false;
  let flipRafId = 0;
  let flipCleanupTimer = null;
  let activeFlipEls = [];
  const clickSuppressor = createClickSuppressor();
  const settleAnimator = createDropSettleAnimator('is-settling', ' scale(1.02)');

  const gridEl = h('div', { className: 'cons-box cons-unified-matrix cons-overview-grid' });
  const dropPreviewEl = previewEditable
    ? h('div', {
        className: 'matrix-drop-preview cons-matrix-drop-preview',
        'aria-hidden': 'true',
        hidden: true,
      })
    : null;

  const addCellBtn = previewEditable
    ? h(
        'button',
        {
          type: 'button',
          className: 'canvas-add-slot cons-overview-add-cell',
          'data-canvas-add': 'cons-metric',
          hidden: true,
          onPointerdown: (e) => e?.stopPropagation?.(),
          onClick: (e) => {
            e?.preventDefault?.();
            e?.stopPropagation?.();
            onClickAddMetric?.(addCellBtn);
          },
        },
        [createSvgIcon('plus', { size: 12, className: 'canvas-add-plus' }), h('span', { text: t('settings.str.consAddMetricBtn') })]
      )
    : null;

  const wrapEl = h('div', { className: 'cons-overview-matrix-wrap' }, [
    gridEl,
    ...(addCellBtn ? [addCellBtn] : []),
  ]);

  function getCellEls() {
    return Array.from(gridEl.children || []).filter((el) => el?.hasAttribute?.('data-cons-metric'));
  }

  function getCellByKey(key) {
    if (!key) return null;
    return getCellEls().find((el) => el?.getAttribute?.('data-cons-metric') === key) || null;
  }

  function clearFlipAnimation() {
    if (flipRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(flipRafId);
      flipRafId = 0;
    }
    if (flipCleanupTimer) {
      clearTimeout(flipCleanupTimer);
      flipCleanupTimer = null;
    }
    patchClasses(gridEl, { 'is-flip-animating': false });
    if (activeFlipEls.length > 0) {
      for (const el of activeFlipEls) {
        patchClasses(el, { 'is-flip-moving': false });
        if (el?.style && !el.classList?.contains?.('is-cell-dragging')) {
          el.style.transition = '';
          el.style.transformOrigin = '';
          el.style.transform = '';
        }
      }
      activeFlipEls = [];
    }
  }

  function captureFlipRects() {
    const map = new Map();
    for (const el of getCellEls()) {
      const key = el?.getAttribute?.('data-cons-metric');
      const r = el?.getBoundingClientRect?.();
      if (key && r && Number.isFinite(r.width) && r.width > 0 && Number.isFinite(r.height) && r.height > 0) {
        map.set(key, { left: r.left, top: r.top, width: r.width, height: r.height });
      }
    }
    clearFlipAnimation();
    return map;
  }

  function playFlipFrom(beforeRects) {
    if (!beforeRects || beforeRects.size === 0) return;
    if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') return;
    const animated = [];
    for (const el of getCellEls()) {
      const key = el?.getAttribute?.('data-cons-metric');
      if (!key || !beforeRects.has(key)) continue;
      const prev = beforeRects.get(key);
      const next = el?.getBoundingClientRect?.();
      if (!next || !Number.isFinite(next.width) || next.width <= 0 || !Number.isFinite(next.height) || next.height <= 0) {
        continue;
      }
      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      const sx = prev.width / next.width;
      const sy = prev.height / next.height;
      if (
        Math.abs(dx) > 0.5 ||
        Math.abs(dy) > 0.5 ||
        Math.abs(sx - 1) > 0.015 ||
        Math.abs(sy - 1) > 0.015
      ) {
        animated.push({ el, dx, dy, sx, sy });
      }
    }
    if (animated.length === 0) return;
    clearFlipAnimation();
    activeFlipEls = animated.map((item) => item.el);
    patchClasses(gridEl, { 'is-flip-animating': true });
    for (const item of animated) {
      if (!item.el?.style) continue;
      item.el.style.transition = 'none';
      item.el.style.transformOrigin = '0 0';
      item.el.style.transform = `translate3d(${item.dx.toFixed(2)}px, ${item.dy.toFixed(2)}px, 0) scale(${item.sx.toFixed(4)}, ${item.sy.toFixed(4)})`;
      patchClasses(item.el, { 'is-flip-moving': true });
    }
    void gridEl.offsetWidth;
    const batchEls = activeFlipEls;
    flipRafId = requestAnimationFrame(() => {
      flipRafId = 0;
      if (activeFlipEls !== batchEls) return;
      for (const item of animated) {
        if (!item.el?.style) continue;
        item.el.style.transition = '';
        item.el.style.transform = 'translate3d(0px, 0px, 0) scale(1, 1)';
      }
    });
    flipCleanupTimer = setTimeout(() => {
      if (activeFlipEls === batchEls) clearFlipAnimation();
    }, 250);
  }

  function hideDropPreview() {
    if (!dropPreviewEl) return;
    patchAttr(dropPreviewEl, 'hidden', true);
    if (dropPreviewEl.style) {
      dropPreviewEl.style.transform = '';
      dropPreviewEl.style.width = '';
      dropPreviewEl.style.height = '';
    }
    if (dropPreviewEl.parentNode === gridEl) {
      gridEl.removeChild(dropPreviewEl);
    }
  }

  function updateDropPreview(rect, gridLeft, gridTop, { instant = false } = {}) {
    if (!dropPreviewEl || !rect) return;
    const wasHidden = dropPreviewEl.hasAttribute?.('hidden') || dropPreviewEl.parentNode !== gridEl;
    if (dropPreviewEl.parentNode !== gridEl) {
      gridEl.appendChild(dropPreviewEl);
    }
    if ((instant || wasHidden) && dropPreviewEl.style) {
      dropPreviewEl.style.transition = 'none';
    }
    patchAttr(dropPreviewEl, 'hidden', false);
    if (dropPreviewEl.style) {
      dropPreviewEl.style.width = `${Math.max(12, rect.width).toFixed(2)}px`;
      dropPreviewEl.style.height = `${Math.max(12, rect.height).toFixed(2)}px`;
      setTranslate3d(dropPreviewEl, rect.left - gridLeft, rect.top - gridTop);
      if (instant || wasHidden) {
        void dropPreviewEl.offsetWidth;
        dropPreviewEl.style.transition = '';
      }
    }
  }

  function resetDragVisuals() {
    hideDropPreview();
    patchClasses(gridEl, { 'is-dragging-cells': false });
    onDragStateChange?.(false);
    for (const el of getCellEls()) {
      patchClasses(el, { 'is-cell-dragging': false, 'is-cell-drag-sibling': false });
      if (el?.style) {
        el.style.transition = '';
        el.style.transformOrigin = '';
        el.style.transform = '';
      }
    }
  }

  function teardownDrag({ revert = false, flushPending = true } = {}) {
    if (!activeDrag) return;
    const { startKeys, getWorkingKeys, session } = activeDrag;
    const moved = session.isMoved();
    activeDrag = null;
    session.cancel(true);
    resetDragVisuals();
    if (revert && moved && !areSlotListsEqual(startKeys, getWorkingKeys())) {
      onPreviewMetrics?.([...startKeys]);
    }
    if (flushPending && pendingUpdatePayload) {
      const queued = pendingUpdatePayload;
      pendingUpdatePayload = null;
      applyUpdate(queued);
    }
  }

  function startCellDrag(e, metricKey) {
    if (!previewEditable || (e && e.button != null && e.button !== 0)) return;
    const startIdx = currentMetrics.indexOf(metricKey);
    if (startIdx < 0 || currentMetrics.length <= 1) return;
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (activeDrag) teardownDrag({ revert: false, flushPending: true });
    clearFlipAnimation();
    settleAnimator.clear();

    const startKeys = [...currentMetrics];
    const count = startKeys.length;
    const cellEls = getCellEls().slice(0, count);
    if (cellEls.length !== count) return;
    const dragKey = startKeys[startIdx];
    const draggedEl = cellEls[startIdx];
    const cellElByKey = new Map();
    for (let i = 0; i < count; i += 1) {
      cellElByKey.set(startKeys[i], cellEls[i]);
    }

    let workingKeys = [...startKeys];
    let targetIdx = startIdx;
    let origRects = [];
    let origRectsByKey = new Map();
    let origDraggedRect = null;
    let baseGridRect = { left: 0, top: 0, width: 360, height: 56, right: 360, bottom: 56 };
    let hasGridRect = false;
    let isMultiRow = false;
    let lastDragOffsetX = 0;
    let lastDragOffsetY = 0;

    function applyOrderTransforms(nextTargetIdx, instantPreview = false) {
      const order = buildReorderedItems(startKeys, startIdx, nextTargetIdx);
      const draggedTargetRect = origRects[nextTargetIdx] || origDraggedRect;
      updateDropPreview(draggedTargetRect, baseGridRect.left, baseGridRect.top, {
        instant: instantPreview,
      });
      for (let pos = 0; pos < order.length; pos += 1) {
        const key = order[pos];
        if (key === dragKey) continue;
        const el = cellElByKey.get(key);
        const fromRect = origRectsByKey.get(key);
        const toRect = origRects[pos];
        if (!el || !fromRect || !toRect) continue;
        setTranslate3d(el, toRect.left - fromRect.left, toRect.top - fromRect.top);
      }
    }

    const session = startPointerDragSession(e, {
      threshold: 4,
      onStart: ({ startX, startY, clientX, clientY }) => {
        const cols = resolveConsumptionMatrixCols(count);
        origRects = [];
        origRectsByKey = new Map();
        for (let i = 0; i < count; i += 1) {
          const r = cellEls[i]?.getBoundingClientRect?.();
          const ok = Boolean(
            r && Number.isFinite(r.width) && r.width > 0 && Number.isFinite(r.height) && r.height > 0
          );
          const width = ok ? r.width : 108;
          const height = ok ? r.height : 48;
          const left = ok ? r.left : (i % cols) * (width + 12);
          const top = ok ? r.top : Math.floor(i / cols) * (height + 10);
          const rectObj = {
            left,
            top,
            width,
            height,
            right: left + width,
            bottom: top + height,
            centerX: left + width * 0.5,
            centerY: top + height * 0.5,
          };
          origRects.push(rectObj);
          origRectsByKey.set(startKeys[i], rectObj);
        }
        origDraggedRect = origRects[startIdx];
        isMultiRow =
          count > 3 || origRects.some((r) => Math.abs(r.top - origRects[0].top) > 10);

        if (
          !isMultiRow &&
          typeof onRequestVerticalDrag === 'function' &&
          typeof canDragParentModule === 'function' &&
          canDragParentModule() &&
          Math.abs(clientY - startY) > Math.abs(clientX - startX) * 1.15
        ) {
          activeDrag = null;
          onRequestVerticalDrag(e, clientX, clientY);
          return false;
        }

        const gr = gridEl?.getBoundingClientRect?.();
        hasGridRect = Boolean(
          gr && Number.isFinite(gr.width) && gr.width > 0 && Number.isFinite(gr.height) && gr.height > 0
        );
        if (hasGridRect) {
          baseGridRect = {
            left: gr.left,
            top: gr.top,
            width: gr.width,
            height: gr.height,
            right: gr.left + gr.width,
            bottom: gr.top + gr.height,
          };
        } else {
          const minLeft = Math.min(...origRects.map((r) => r.left));
          const minTop = Math.min(...origRects.map((r) => r.top));
          const maxRight = Math.max(...origRects.map((r) => r.right));
          const maxBottom = Math.max(...origRects.map((r) => r.bottom));
          baseGridRect = {
            left: minLeft,
            top: minTop,
            width: Math.max(100, maxRight - minLeft),
            height: Math.max(48, maxBottom - minTop),
            right: maxRight,
            bottom: maxBottom,
          };
        }

        onDragStart?.();
        onDragStateChange?.(true);
        patchClasses(gridEl, { 'is-dragging-cells': true });
        for (let k = 0; k < count; k += 1) {
          patchClasses(cellEls[k], {
            'is-cell-dragging': k === startIdx,
            'is-cell-drag-sibling': k !== startIdx,
          });
        }
        applyOrderTransforms(targetIdx, true);
      },
      onMove: ({ clientX, clientY, startX, startY }) => {
        const gr = hasGridRect ? gridEl?.getBoundingClientRect?.() : null;
        const rawDeltaX =
          clientX - startX - (gr && gr.width > 0 ? gr.left - baseGridRect.left : 0);
        const rawDeltaY =
          clientY - startY - (gr && gr.height > 0 ? gr.top - baseGridRect.top : 0);

        const clampedX = applyRubberBand(
          rawDeltaX,
          baseGridRect.left - origDraggedRect.left,
          baseGridRect.right - origDraggedRect.right,
          14,
          0.25
        );
        const clampedY = isMultiRow
          ? applyRubberBand(
              rawDeltaY,
              baseGridRect.top - origDraggedRect.top,
              baseGridRect.bottom - origDraggedRect.bottom,
              14,
              0.25
            )
          : rawDeltaY === 0
            ? 0
            : Math.sign(rawDeltaY) * Math.min(8, Math.abs(rawDeltaY) * 0.18);

        lastDragOffsetX = clampedX;
        lastDragOffsetY = clampedY;
        setTranslate3d(draggedEl, clampedX, clampedY, ' scale(1.02)');

        const cx = origDraggedRect.centerX + rawDeltaX;
        const cy = origDraggedRect.centerY + rawDeltaY;
        let bestIdx = targetIdx;
        let bestScore = Infinity;
        for (let i = 0; i < origRects.length; i += 1) {
          const r = origRects[i];
          const dist = isMultiRow
            ? Math.hypot(cx - r.centerX, cy - r.centerY)
            : Math.abs(cx - r.centerX);
          const score = i === targetIdx ? dist - 6 : dist;
          if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
        if (bestIdx !== targetIdx) {
          targetIdx = bestIdx;
          workingKeys = buildReorderedItems(startKeys, startIdx, targetIdx);
          applyOrderTransforms(targetIdx, false);
          onPreviewMetrics?.([...workingKeys]);
        }
      },
      onEnd: ({ moved, cancelled }) => {
        if (cancelled) {
          teardownDrag({ revert: true, flushPending: true });
          return;
        }
        const shouldEmitClick = !moved && typeof onClickMetric === 'function';
        if (moved || shouldEmitClick) {
          clickSuppressor.arm();
        }
        const finalKeys = [...workingKeys];
        const targetRect = origRects[targetIdx] || origDraggedRect;
        const targetOffsetX =
          moved && targetRect && origDraggedRect ? targetRect.left - origDraggedRect.left : 0;
        const targetOffsetY =
          moved && targetRect && origDraggedRect ? targetRect.top - origDraggedRect.top : 0;
        const residualX = moved ? lastDragOffsetX - targetOffsetX : 0;
        const residualY = moved ? lastDragOffsetY - targetOffsetY : 0;
        const changed = moved && !areSlotListsEqual(startKeys, finalKeys);

        teardownDrag({ revert: false, flushPending: !changed });
        if (changed) {
          pendingUpdatePayload = null;
          currentMetrics = [...finalKeys];
          if (lastUpdatePayload) {
            skipNextFlip = true;
            applyUpdate({ ...lastUpdatePayload, metricKeys: finalKeys });
          }
          onReorderMetrics?.(finalKeys);
        } else if (shouldEmitClick) {
          const targetCell = getCellByKey(dragKey) || draggedEl;
          if (targetCell) {
            onClickMetric(startIdx, dragKey, targetCell);
          }
        }
        const landedCell = getCellByKey(dragKey);
        if (moved && landedCell) {
          settleAnimator.trigger(landedCell, residualX, residualY);
        }
      },
    });

    activeDrag = {
      startKeys,
      getWorkingKeys: () => workingKeys,
      session,
    };
  }

  function createMetricCell() {
    const dotEl = h('span', { className: 'dot-swatch', hidden: true });
    const labelTextEl = h('span');
    const labelWrapEl = h('span', { className: 'legend-left cons-matrix-text' }, [
      dotEl,
      labelTextEl,
    ]);
    const mainValEl = h('strong', { className: 'cons-hero-num text-mono', text: '0' });
    const subValEl = h('span', { className: 'text-muted text-mono cons-matrix-text', text: '' });
    const cellState = { metricKey: '' };
    const cellEl = h(
      'div',
      {
        className: 'cons-col',
        onPointerdown: previewEditable
          ? (e) => startCellDrag(e, cellState.metricKey)
          : undefined,
        onClick: previewEditable
          ? (e) => {
              e?.preventDefault?.();
              e?.stopPropagation?.();
              if (clickSuppressor.consume()) return;
              const idx = currentMetrics.indexOf(cellState.metricKey);
              if (idx >= 0) {
                onClickMetric?.(idx, cellState.metricKey, cellEl);
              }
            }
          : undefined,
      },
      [labelWrapEl, h('div', { className: 'cons-baseline' }, [mainValEl, subValEl])]
    );
    if (previewEditable) {
      patchClasses(cellEl, { 'is-canvas-sub-editable': true, 'is-cons-metric-editable': true });
      patchAttr(cellEl, 'data-sub-part', 'overviewMetric');
    }
    return {
      el: cellEl,
      refs: {
        cellEl,
        dotEl,
        labelTextEl,
        labelWrapEl,
        mainValEl,
        subValEl,
        cellState,
      },
    };
  }

  function updateMetricCell(refs, item) {
    refs.cellState.metricKey = item.key;
    patchAttr(refs.cellEl, 'data-cons-metric', item.key);
    patchAttr(refs.cellEl, 'title', previewEditable ? t('settings.str.consMetricCellHint') : null);
    patchText(refs.labelTextEl, item.label);
    patchClasses(refs.labelWrapEl, { 'text-muted': Boolean(item.labelMuted) });
    const hasDot = Boolean(item.dotClass);
    patchAttr(refs.dotEl, 'hidden', !hasDot);
    patchClasses(refs.dotEl, {
      'seg-input': item.dotClass === 'seg-input',
      'seg-cached': item.dotClass === 'seg-cached',
      'seg-output': item.dotClass === 'seg-output',
      'seg-thinking': item.dotClass === 'seg-thinking',
    });
    patchText(refs.mainValEl, item.mainText);
    patchClasses(refs.mainValEl, {
      'cons-hero-num': item.valueClass === 'cons-hero-num',
      'cons-hero-cost': item.valueClass === 'cons-hero-cost',
      'cons-hero-cache': item.valueClass === 'cons-hero-cache',
    });
    patchStageToneClasses(refs.mainValEl, item.toneClass || '');
    applyStageColorVars(refs.mainValEl, item.customColor || '');
    patchText(refs.subValEl, item.subText || '');
    patchAttr(refs.subValEl, 'hidden', Boolean(item.subHidden));
    patchAttr(refs.subValEl, 'title', item.subTitle || null);
  }

  function applyUpdate(payload) {
    const {
      metricKeys = DEFAULT_CONSUMPTION_OVERVIEW_METRICS,
      stats,
      settings = null,
      displayCurrency = 'auto',
      fxStatus = null,
      locale = 'zh-CN',
    } = payload || {};
    lastUpdatePayload = payload;
    const normalizedKeys = normalizeConsumptionOverviewMetrics(metricKeys);
    currentMetrics = normalizedKeys;
    const cols = resolveConsumptionMatrixCols(normalizedKeys.length);
    const geomSig = `${cols}:${normalizedKeys.join(',')}`;
    const shouldFlip =
      previewEditable && !activeDrag && !skipNextFlip && lastGeomSig !== '' && lastGeomSig !== geomSig;
    skipNextFlip = false;
    const beforeFlipRects = shouldFlip ? captureFlipRects() : null;
    lastGeomSig = geomSig;

    patchStyleVar(gridEl, '--cons-matrix-cols', String(cols));
    patchClasses(gridEl, {
      'is-single-row': normalizedKeys.length <= 3,
      'is-two-col': cols === 2,
      'is-cells-reorderable': previewEditable && normalizedKeys.length > 1,
      'is-cells-clickable': previewEditable,
    });

    const items = normalizedKeys.map((key) => ({
      key,
      ...resolveConsumptionOverviewMetricCell(key, {
        stats,
        settings,
        displayCurrency,
        fxStatus,
        locale,
      }),
    }));

    patchKeyedList(gridEl, items, {
      keyFn: (it) => it.key,
      sigFn: (it) =>
        `${locale}:${it.key}:${it.label}:${it.labelMuted ? 1 : 0}:${it.dotClass}:${it.mainText}:${it.subText}:${it.subHidden ? 1 : 0}:${it.subTitle || ''}:${it.valueClass}:${it.toneClass}:${it.customColor}`,
      createRow: createMetricCell,
      updateRow: updateMetricCell,
    });

    if (beforeFlipRects) {
      playFlipFrom(beforeFlipRects);
    }

    if (addCellBtn) {
      const canAdd = normalizedKeys.length < MAX_CONSUMPTION_OVERVIEW_METRICS;
      patchAttr(addCellBtn, 'hidden', !canAdd);
      patchText(addCellBtn.lastChild, t('settings.str.consAddMetricBtn'));
      patchAttr(
        addCellBtn,
        'aria-label',
        t('settings.str.consAddMetricAria', {
          count: normalizedKeys.length,
          max: MAX_CONSUMPTION_OVERVIEW_METRICS,
        })
      );
    }
  }

  function update(payload) {
    if (activeDrag) {
      pendingUpdatePayload = payload;
      return;
    }
    applyUpdate(payload);
  }

  function destroy() {
    teardownDrag({ revert: false, flushPending: false });
    clearFlipAnimation();
    settleAnimator.clear();
    clickSuppressor.clear();
  }

  return {
    el: wrapEl,
    gridEl,
    update,
    destroy,
  };
}
