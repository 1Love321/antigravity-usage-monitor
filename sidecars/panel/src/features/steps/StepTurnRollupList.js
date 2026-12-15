/**
 * @fileoverview Virtualized single-line collapsible turn-rollup data table (`StepTurnRollupList.js`).
 * Aligns directly with the native `StepTableWidget` table language while keeping 60fps
 * scrolling across 200+ turns / 3,000+ steps in both collapsed and expanded-all states:
 * - Pixel-budget virtual window (`OVERSCAN_PX` / `REFILL_MARGIN_PX`) so expanded turns mount
 *   only 3–5 visible slices instead of 30+ nested tables;
 * - Release-before-acquire `<tbody>` pooling + pooled `StepTableWidget` recycling to eliminate
 *   DOM / ResizeObserver construction churn during scrolling;
 * - High-velocity scroll deferred child-table hydration with exact reserved height so rapid
 *   scrollbar drags & wheel flings stay locked at 60fps, hydrating immediately on settle;
 * - WeakMap-cached formatted text & tooltips per turn object (zero repeated `t()` / `Date` / FX
 *   work on scroll re-entry) and one-shot height calibration with zero `scrollTop` fightback;
 * - Caps very large individual expanded turns (>80 steps) so nested `StepTableWidget` virtualizes too.
 */

import { StepTableWidget } from '../../components/widgets/StepTableWidget.js';
import { normalizeClientFontScale } from '../../core/appearance.js';
import { findWidthMorphingPopover } from '../../core/geometry.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchText,
} from '../../core/domPatch.js';
import {
  formatCachePct,
  formatCompactDateTime,
  formatMetric,
  formatSecondaryCostApprox,
  formatTokens,
  formatUsd,
  getEffectiveTokenUnitSig,
} from '../../core/formatters.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { findRowIndexAtOffset } from './stepVirtualWindow.js';

const TURN_TABLE_COLUMNS = Object.freeze([
  { id: 'turn', i18nKey: 'steps.turnColTurn', align: 'left', sortKey: 'step' },
  { id: 'prompt', i18nKey: 'steps.turnColPrompt', align: 'left', sortKey: '' },
  { id: 'steps', i18nKey: 'steps.turnColSteps', align: 'right', sortKey: '' },
  { id: 'duration', i18nKey: 'stepCol.duration.th', align: 'right', sortKey: 'duration' },
  { id: 'ctx', i18nKey: 'steps.metricContext', align: 'right', sortKey: 'tokens_combo' },
  { id: 'cache', i18nKey: 'stepCol.cache.th', align: 'right', sortKey: 'cache' },
  { id: 'cost', i18nKey: 'stepCol.cost.th', align: 'right', sortKey: 'cost' },
]);

const LOW_CACHE_MIN_PROMPT_TOKENS = 2048;
const TURN_VIRTUAL_THRESHOLD = 40;
const EXPANDED_STEPS_VIRTUAL_THRESHOLD = 80;
const CHILD_VIRTUAL_CAP_STEPS = 80;
const CHILD_CAPPED_DETAIL_H = 428;
const FALLBACK_VIEWPORT_H = 560;
const BASE_TURN_ROW_H = 31;
const BASE_CHILD_HEADER_H = 26;
const BASE_CHILD_STEP_H = 24;

// Pixel-budget virtual window constants (keeps expanded mounts at ~3-5 turns instead of 35)
const VIRTUAL_OVERSCAN_PX = 280;
const VIRTUAL_REFILL_MARGIN_PX = 96;
const MAX_OVERSCAN_ROWS = 10;

// High-velocity scroll threshold for deferring nested StepTableWidget hydration during flings
const FAST_SCROLL_HYDRATE_DELAY_MS = 70;
const MAX_GROUP_POOL = 48;
const MAX_UNCAPPED_CHILD_POOL = 6;
const MAX_CAPPED_CHILD_POOL = 4;

const FONT_SCALE_MULT = Object.freeze({
  sm: 0.92,
  md: 1,
  lg: 1.14,
  xl: 1.28,
});

function formatTurnDuration(wallClockSec) {
  if (wallClockSec == null || !Number.isFinite(Number(wallClockSec))) return '—';
  const sec = Math.max(0, Number(wallClockSec));
  if (sec < 60) return formatMetric(sec, 's');
  const totalSec = Math.round(sec);
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60);
    const remSec = totalSec % 60;
    return remSec > 0 ? `${mins}m${String(remSec).padStart(2, '0')}s` : `${mins}m`;
  }
  const hrs = Math.floor(totalSec / 3600);
  const remMins = Math.floor((totalSec % 3600) / 60);
  return remMins > 0 ? `${hrs}h${String(remMins).padStart(2, '0')}m` : `${hrs}h`;
}

function formatSignedTokenDelta(delta) {
  const num = Number(delta || 0);
  if (num > 0) return `+${formatTokens(num)}`;
  if (num < 0) return `-${formatTokens(Math.abs(num))}`;
  return '—';
}

function resolveTurnCacheTone(avgCacheHitPct, totalPromptTokens) {
  if (avgCacheHitPct == null || !Number.isFinite(Number(avgCacheHitPct))) return 'tone-muted';
  if (Number(totalPromptTokens || 0) < LOW_CACHE_MIN_PROMPT_TOKENS) return '';
  const pct = Number(avgCacheHitPct);
  if (pct < 50) return 'tone-danger';
  if (pct < 70) return 'tone-warn';
  return '';
}

function getFontScaleMult(fontScale) {
  const key = fontScale ? normalizeClientFontScale(fontScale) : 'md';
  return FONT_SCALE_MULT[key] || 1;
}

function estimateDetailHeight(stepCount, scaleMult) {
  const cnt = Math.max(1, Number(stepCount) || 1);
  if (cnt > CHILD_VIRTUAL_CAP_STEPS) {
    return CHILD_CAPPED_DETAIL_H;
  }
  return Math.round((BASE_CHILD_HEADER_H + cnt * BASE_CHILD_STEP_H + 10) * scaleMult);
}

/**
 * Pixel-budget virtual window calculation for variable-height turn rows.
 * Uses O(log N) binary search over `rowTops` so collapsed rows (~31px) get ~9 rows of overscan
 * while expanded turns (~350-430px) mount at most 1 turn above + 1 turn below the viewport.
 */
function calculateTurnVirtualWindow({
  rowTops,
  totalBodyH,
  scrollTop,
  viewportH,
  theadH,
  previous,
  force = false,
}) {
  const n = rowTops.length - 1;
  if (n <= 0) {
    return { startIdx: 0, endIdx: 0, topSpacerH: 0, bottomSpacerH: 0 };
  }
  const viewTop = Math.max(0, scrollTop - theadH);
  const viewBottom = viewTop + viewportH;

  if (
    !force &&
    previous.sliceStart >= 0 &&
    previous.sliceEnd > previous.sliceStart &&
    previous.sliceEnd <= n
  ) {
    const topSafe =
      previous.sliceStart === 0 || viewTop - rowTops[previous.sliceStart] >= VIRTUAL_REFILL_MARGIN_PX;
    const bottomSafe =
      previous.sliceEnd === n || rowTops[previous.sliceEnd] - viewBottom >= VIRTUAL_REFILL_MARGIN_PX;
    if (topSafe && bottomSafe) {
      return null;
    }
  }

  const firstVis = findRowIndexAtOffset(rowTops, n, viewTop);
  const lastVis = findRowIndexAtOffset(rowTops, n, viewBottom);

  const pxStart = findRowIndexAtOffset(rowTops, n, Math.max(0, viewTop - VIRTUAL_OVERSCAN_PX));
  const pxEnd = Math.min(n, findRowIndexAtOffset(rowTops, n, viewBottom + VIRTUAL_OVERSCAN_PX) + 1);

  // Guarantee at least 1 row buffer on each edge (capped at MAX_OVERSCAN_ROWS)
  const startIdx = Math.max(
    0,
    Math.min(firstVis > 0 ? firstVis - 1 : 0, Math.max(firstVis - MAX_OVERSCAN_ROWS, pxStart))
  );
  const endIdx = Math.min(
    n,
    Math.max(lastVis + 2, Math.min(lastVis + 1 + MAX_OVERSCAN_ROWS, pxEnd))
  );

  const topSpacerH = +rowTops[startIdx].toFixed(2);
  const bottomSpacerH = +Math.max(0, totalBodyH - rowTops[endIdx]).toFixed(2);

  if (
    !force &&
    startIdx === previous.sliceStart &&
    endIdx === previous.sliceEnd &&
    topSpacerH === previous.topSpacerH &&
    bottomSpacerH === previous.bottomSpacerH
  ) {
    return null;
  }
  return { startIdx, endIdx, topSpacerH, bottomSpacerH };
}

function createSpacerGroup(kind) {
  const td = h('td', {
    className: 'step-vspacer-cell',
    colspan: String(TURN_TABLE_COLUMNS.length),
  });
  const tr = h('tr', { className: 'step-vspacer', 'aria-hidden': 'true' }, [td]);
  const tbody = h(
    'tbody',
    { className: 'step-turn-vspacer', 'data-spacer': kind, 'aria-hidden': 'true' },
    [tr]
  );
  return { tbody, td };
}

function buildTurnDisplayData(turn, { locale, displayCurrency, fxStatus }) {
  const badgeText = turn.isOrphan ? t('steps.turnOrphanBadge') : `#${turn.turnNumber}`;
  const displayPrompt = turn.promptText
    ? turn.promptText
    : turn.isOrphan
      ? t('steps.turnOrphanPrompt')
      : t('steps.turnPromptEmpty');
  const isFallbackPrompt = !turn.promptText;

  const promptTipParts = [turn.promptRaw || turn.promptText || displayPrompt];
  if (turn.isReverted) promptTipParts.push(t('steps.turnRevertedChip'));
  if (turn.anomalyCount > 0) {
    promptTipParts.push(t('steps.turnAnomalyChip', { count: turn.anomalyCount }));
  }
  const promptTitle = promptTipParts.filter(Boolean).join(' · ') || null;

  const stepsText = String(turn.stepCount);
  const stepsTipParts = [t('steps.turnStepCount', { count: turn.stepCount })];
  if (turn.modelsUsed.length > 0) {
    stepsTipParts.push(t('steps.turnModelsTip', { models: turn.modelsUsed.join(', ') }));
  }
  const stepsTitle = stepsTipParts.join(' · ');

  const durationText = formatTurnDuration(turn.wallClockSec);
  const durationTitle =
    Number(turn.startTimeMs) > 0 ? formatCompactDateTime(turn.startTimeMs) : null;

  let ctxText = '—';
  const ctxTitleParts = [];
  let ctxCompactTone = false;
  if (turn.contextDeltaTokens !== null) {
    const signedDelta = formatSignedTokenDelta(turn.contextDeltaTokens);
    ctxText = signedDelta;
    if (turn.compactionCount > 0 && turn.contextDeltaTokens < 0) {
      ctxCompactTone = true;
    }
    ctxTitleParts.push(
      t('steps.turnCtxDeltaTip', {
        start: formatTokens(turn.startContextTokens),
        end: formatTokens(turn.endContextTokens),
        delta: signedDelta,
      })
    );
  }
  if (turn.compactionCount > 0) {
    ctxTitleParts.push(
      turn.compactionCount > 1
        ? t('steps.turnCompactionCount', { count: turn.compactionCount })
        : t('steps.turnCompactionChip')
    );
    if (ctxText === '—') {
      ctxText = t('steps.turnCompactionChip');
      ctxCompactTone = true;
    }
  }
  const ctxTitle = ctxTitleParts.length > 0 ? ctxTitleParts.join(' · ') : null;

  const cacheTone = resolveTurnCacheTone(turn.avgCacheHitPct, turn.totalPromptTokens);
  const cacheText = turn.avgCacheHitPct != null ? formatCachePct(turn.avgCacheHitPct) : '—';
  const cacheClassName = cacheTone
    ? `step-turn-col-cache step-turn-metric is-cache is-right text-mono ${cacheTone}`
    : 'step-turn-col-cache step-turn-metric is-cache is-right text-mono';

  const usdStr = formatUsd(turn.totalCostUsd, { precise: true });
  const costText = turn.hasUnpricedSteps && !turn.allStepsUnpriced ? `${usdStr}+` : usdStr;
  const costMuted = turn.totalCostUsd == null;

  const costTipParts = [];
  if (turn.totalCostUsd != null) {
    const secondary = formatSecondaryCostApprox(turn.totalCostUsd, {
      displayCurrency,
      locale,
      fxStatus,
    });
    costTipParts.push(secondary ? `${usdStr} (${secondary})` : usdStr);
  }
  if (turn.hasUnpricedSteps) {
    costTipParts.push(t('steps.turnUnpricedTip', { count: turn.unpricedStepCount }));
  }
  if (turn.anomalyCount > 0) {
    costTipParts.push(t('steps.turnAnomalyChip', { count: turn.anomalyCount }));
  }
  const costTitle = costTipParts.length > 0 ? costTipParts.join(' · ') : null;

  return {
    badgeText,
    displayPrompt,
    isFallbackPrompt,
    promptTitle,
    stepsText,
    stepsTitle,
    durationText,
    durationTitle,
    ctxText,
    ctxTitle,
    ctxCompactTone,
    cacheText,
    cacheClassName,
    costText,
    costMuted,
    costTitle,
  };
}

export function createStepTurnRollupList({
  sharedInteractions,
  onSelectAgentScopes,
  onSortChange,
  onToggleChange,
  onVirtualHeightChange,
}) {
  const expandedTurnIds = new Set();
  const rowRecords = new Map();
  const groupPool = [];
  const uncappedChildPool = [];
  const cappedChildPool = [];
  const measuredDetailHeights = new Map(); // turnId -> { height, stepCount }

  let displayCacheKey = '';
  let displayCache = new WeakMap();

  let lastRenderCtx = null;
  let lastRenderCtxSig = '';
  let lastTurns = [];
  let lastFontScale = 'md';
  let measuredCollapsedH = 0;

  let activeVirtualState = null; // { isVirtualized, rowTops, totalBodyH }
  let renderedSliceStart = -1;
  let renderedSliceEnd = -1;
  let renderedTopSpacerH = -1;
  let renderedBottomSpacerH = -1;
  let lastReportedTotalH = -1;
  let lastWindowScrollTop = 0;
  let lastRefillTimeMs = 0;

  let scrollRafId = 0;
  let calibrateRafId = 0;
  let hydrateTimerId = 0;

  const topSpacer = createSpacerGroup('top');
  const bottomSpacer = createSpacerGroup('bottom');

  const toggleAllIconEl = createSvgIcon('chevron-right', {
    size: 11,
    className: 'step-turns-toggle-all-icon',
  });
  const toggleAllBtn = h(
    'button',
    {
      type: 'button',
      className: 'step-turns-toggle-all',
      'aria-label': t('steps.expandAllTurns'),
      title: t('steps.expandAllTurns'),
      'data-expanded-all': 'false',
      onClick: (e) => {
        e?.stopPropagation?.();
        if (lastTurns.length === 0) return;
        sharedInteractions?.hideTurnTip?.();
        sharedInteractions?.hideAnomalyTip?.();
        const allExpanded = lastTurns.every((turn) => expandedTurnIds.has(turn.turnId));
        if (allExpanded) {
          expandedTurnIds.clear();
        } else {
          for (const turn of lastTurns) {
            expandedTurnIds.add(turn.turnId);
          }
        }
        if (lastRenderCtx) {
          render(lastTurns, lastRenderCtx, { force: true });
        }
        onToggleChange?.();
      },
    },
    [toggleAllIconEl]
  );

  const headerCells = TURN_TABLE_COLUMNS.map((col) => {
    const labelEl = h('span', { className: 'step-th-label', text: t(col.i18nKey) });
    const sortIconEl = createSvgIcon('chevron-down', {
      size: 10,
      className: 'step-sort-icon',
    });
    patchAttr(sortIconEl, 'hidden', true);
    const innerChildren =
      col.id === 'turn' ? [toggleAllBtn, labelEl, sortIconEl] : [labelEl, sortIconEl];
    const innerEl = h('span', { className: 'step-th-inner' }, innerChildren);
    const thClass = [
      `step-turn-col-${col.id}`,
      col.align === 'right' ? 'is-right' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const thEl = h('th', { className: thClass, 'data-turn-col': col.id }, [innerEl]);
    return { col, thEl, labelEl, sortIconEl };
  });

  const theadRowEl = h('tr', {}, headerCells.map((c) => c.thEl));
  const theadEl = h('thead', {}, [theadRowEl]);
  const tableEl = h('table', { className: 'data-table step-turns-table', hidden: true }, [theadEl]);
  const emptyEl = h('div', {
    className: 'step-turns-empty text-muted',
    text: t('steps.turnsEmpty'),
    hidden: true,
  });

  const rootEl = h('div', { className: 'table-viewport step-turns-viewport' }, [
    emptyEl,
  ]);

  function getCachedTurnDisplay(turn, ctx) {
    const locale = ctx?.locale || 'zh-CN';
    const displayCurrency = ctx?.displayCurrency || 'auto';
    const fxStatusSig = ctx?.fxStatusSig || '';
    const tokenUnitSig = getEffectiveTokenUnitSig(locale);
    const key = `${locale}|${tokenUnitSig}|${displayCurrency}|${fxStatusSig}`;
    if (key !== displayCacheKey) {
      displayCacheKey = key;
      displayCache = new WeakMap();
    }
    let cached = displayCache.get(turn);
    if (!cached) {
      cached = buildTurnDisplayData(turn, {
        locale,
        displayCurrency,
        fxStatus: ctx?.fxStatus || null,
      });
      displayCache.set(turn, cached);
    }
    return cached;
  }

  function cancelPendingFrames() {
    if (scrollRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = 0;
    }
    if (calibrateRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(calibrateRafId);
      calibrateRafId = 0;
    }
    if (hydrateTimerId) {
      clearTimeout(hydrateTimerId);
      hydrateTimerId = 0;
    }
  }

  function acquireChildTable(shouldCapChild) {
    const pool = shouldCapChild ? cappedChildPool : uncappedChildPool;
    if (pool.length > 0) {
      const reused = pool.pop();
      if (reused?.el) reused.el.scrollTop = 0;
      return reused;
    }
    return StepTableWidget({
      sharedInteractions,
      disableVirtualization: !shouldCapChild,
      onSelectAgentScopes,
      onSortChange,
    });
  }

  function releaseChildTable(refs, { hardDestroy = false } = {}) {
    refs.childDeferred = false;
    if (refs.bodyEl?.style && refs.bodyEl.style.minHeight) {
      refs.bodyEl.style.minHeight = '';
    }
    if (!refs?.childTable) return;
    const tbl = refs.childTable;
    const wasCapped = Boolean(refs.childTableCapped);
    refs.childTable = null;
    refs.childTableCapped = false;
    if (tbl.el?.parentNode === refs.bodyEl) {
      refs.bodyEl.removeChild(tbl.el);
    }
    while (refs.bodyEl.firstChild) {
      refs.bodyEl.removeChild(refs.bodyEl.firstChild);
    }
    const pool = wasCapped ? cappedChildPool : uncappedChildPool;
    const maxSize = wasCapped ? MAX_CAPPED_CHILD_POOL : MAX_UNCAPPED_CHILD_POOL;
    if (!hardDestroy && pool.length < maxSize) {
      pool.push(tbl);
    } else {
      tbl.destroy();
    }
  }

  function drainChildPools() {
    while (uncappedChildPool.length > 0) {
      uncappedChildPool.pop().destroy();
    }
    while (cappedChildPool.length > 0) {
      cappedChildPool.pop().destroy();
    }
  }

  function releaseRecord(record, { hardDestroy = false } = {}) {
    releaseChildTable(record.refs, { hardDestroy });
    if (record.el.parentNode === tableEl) {
      tableEl.removeChild(record.el);
    }
    if (!hardDestroy && groupPool.length < MAX_GROUP_POOL) {
      patchAttr(record.refs.detailRowEl, 'hidden', true);
      record.sig = '';
      record.turn = null;
      groupPool.push(record);
    }
  }

  function clearMountedSpacers() {
    if (topSpacer.tbody.parentNode === tableEl) tableEl.removeChild(topSpacer.tbody);
    if (bottomSpacer.tbody.parentNode === tableEl) tableEl.removeChild(bottomSpacer.tbody);
  }

  function getDetailHeightForTurn(turn, scaleMult) {
    const measured = measuredDetailHeights.get(turn.turnId);
    if (measured && measured.stepCount === turn.steps.length && measured.height > 0) {
      return measured.height;
    }
    return estimateDetailHeight(turn.steps.length, scaleMult);
  }

  function computeVirtualLayout(turns, scaleMult) {
    const n = turns.length;
    let totalExpandedSteps = 0;
    if (expandedTurnIds.size > 0) {
      for (let i = 0; i < n; i += 1) {
        if (expandedTurnIds.has(turns[i].turnId)) {
          totalExpandedSteps += turns[i].stepCount;
        }
      }
    }
    const isVirtualized =
      n > TURN_VIRTUAL_THRESHOLD || totalExpandedSteps > EXPANDED_STEPS_VIRTUAL_THRESHOLD;
    if (!isVirtualized) {
      return { isVirtualized: false, rowTops: null, totalBodyH: 0 };
    }
    const baseRowH = measuredCollapsedH > 14 ? measuredCollapsedH : Math.round(BASE_TURN_ROW_H * scaleMult);
    const rowTops = new Float64Array(n + 1);
    let acc = 0;
    for (let i = 0; i < n; i += 1) {
      rowTops[i] = acc;
      const turn = turns[i];
      let hVal = baseRowH;
      if (expandedTurnIds.has(turn.turnId)) {
        hVal += getDetailHeightForTurn(turn, scaleMult);
      }
      acc += hVal;
    }
    rowTops[n] = acc;
    return { isVirtualized: true, rowTops, totalBodyH: acc };
  }

  function notifyHeightIfChanged(totalBodyH) {
    if (Math.abs(totalBodyH - lastReportedTotalH) >= 1) {
      lastReportedTotalH = totalBodyH;
      onVirtualHeightChange?.();
    }
  }

  function toggleTurn(turnId) {
    if (!turnId) return;
    sharedInteractions?.hideTurnTip?.();
    sharedInteractions?.hideAnomalyTip?.();
    if (expandedTurnIds.has(turnId)) {
      expandedTurnIds.delete(turnId);
    } else {
      expandedTurnIds.add(turnId);
    }
    if (lastRenderCtx) {
      render(lastTurns, lastRenderCtx, { force: true });
    }
    onToggleChange?.();
  }

  function syncHeaders(sortKey = '', sortDir = '') {
    const canSort = typeof onSortChange === 'function';
    for (let i = 0; i < headerCells.length; i += 1) {
      const { col, thEl, labelEl, sortIconEl } = headerCells[i];
      const labelText = t(col.i18nKey);
      patchText(labelEl, labelText);
      const sortable = Boolean(canSort && col.sortKey);
      const isSorted = sortable && sortKey === col.sortKey && (sortDir === 'asc' || sortDir === 'desc');
      patchClasses(thEl, {
        'is-sortable': sortable,
        'is-sorted': isSorted,
      });
      patchAttr(
        thEl,
        'aria-sort',
        isSorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : sortable ? 'none' : null
      );
      patchAttr(thEl, 'title', sortable ? t('steps.sortClickTip', { col: labelText }) : null);
      patchAttr(sortIconEl, 'hidden', !isSorted);
      if (isSorted) {
        patchSvgIcon(sortIconEl, sortDir === 'asc' ? 'chevron-up' : 'chevron-down');
      }
      if (sortable) {
        thEl.onclick = (e) => {
          e?.stopPropagation?.();
          let nextKey = col.sortKey;
          let nextDir = 'desc';
          if (sortKey === col.sortKey && sortDir === 'desc') {
            nextDir = 'asc';
          } else if (sortKey === col.sortKey && sortDir === 'asc') {
            nextKey = '';
            nextDir = '';
          }
          onSortChange(nextKey, nextDir);
        };
      } else {
        thEl.onclick = null;
      }
    }
  }

  function syncTableShell(turns) {
    const hasTurns = turns.length > 0;
    patchAttr(tableEl, 'hidden', !hasTurns);
    patchAttr(emptyEl, 'hidden', hasTurns);
    if (hasTurns) {
      if (tableEl.parentNode !== rootEl) {
        rootEl.insertBefore(tableEl, emptyEl);
      }
    } else if (tableEl.parentNode === rootEl) {
      rootEl.removeChild(tableEl);
    }
    if (!hasTurns) {
      patchText(emptyEl, t('steps.turnsEmpty'));
      return;
    }
    let totalSteps = 0;
    let expandedVisibleCount = 0;
    for (let i = 0; i < turns.length; i += 1) {
      totalSteps += turns[i].stepCount;
      if (expandedTurnIds.has(turns[i].turnId)) expandedVisibleCount += 1;
    }
    const allExpanded = expandedVisibleCount === turns.length;
    const actionLabel = allExpanded ? t('steps.collapseAllTurns') : t('steps.expandAllTurns');
    const summaryText = t('steps.turnsSummary', { turns: turns.length, steps: totalSteps });
    patchAttr(toggleAllBtn, 'aria-label', actionLabel);
    patchAttr(toggleAllBtn, 'title', `${actionLabel} · ${summaryText}`);
    patchAttr(toggleAllBtn, 'data-expanded-all', allExpanded ? 'true' : 'false');
    patchClasses(toggleAllBtn, { 'is-expanded-all': allExpanded });
  }

  function acquireTurnGroup(turn) {
    if (groupPool.length > 0) {
      const recycled = groupPool.pop();
      recycled.refs.turnId = turn.turnId;
      recycled.turn = turn;
      return recycled;
    }
    const chevronEl = createSvgIcon('chevron-right', {
      size: 11,
      className: 'step-turn-chevron',
    });
    const badgeEl = h('span', { className: 'step-turn-badge text-mono' });
    const turnCellEl = h('td', { className: 'step-turn-col-turn' }, [
      h('span', { className: 'step-turn-num-wrap' }, [chevronEl, badgeEl]),
    ]);

    const promptEl = h('span', { className: 'step-turn-prompt' });
    const promptCellEl = h('td', { className: 'step-turn-col-prompt' }, [promptEl]);

    const stepsCountEl = h('td', { className: 'step-turn-col-steps step-turn-metric is-steps is-right text-mono' });
    const durationEl = h('td', { className: 'step-turn-col-duration step-turn-metric is-duration is-right text-mono' });
    const ctxDeltaEl = h('td', { className: 'step-turn-col-ctx step-turn-metric is-ctx is-right text-mono' });
    const cacheEl = h('td', { className: 'step-turn-col-cache step-turn-metric is-cache is-right text-mono' });
    const costValueEl = h('span', { className: 'step-turn-cost text-mono' });
    const costCellEl = h('td', { className: 'step-turn-col-cost is-right' }, [costValueEl]);

    const refs = {
      turnId: turn.turnId,
      headerRowEl: null,
      detailRowEl: null,
      badgeEl,
      promptEl,
      promptCellEl,
      stepsCountEl,
      durationEl,
      ctxDeltaEl,
      cacheEl,
      costValueEl,
      bodyEl: null,
      childTable: null,
      childTableCapped: false,
      childDeferred: false,
    };

    const headerRowEl = h(
      'tr',
      {
        className: 'step-turn-header',
        role: 'button',
        tabindex: '0',
        'aria-expanded': 'false',
        onClick: (e) => {
          e?.stopPropagation?.();
          toggleTurn(refs.turnId);
        },
        onKeydown: (e) => {
          if (e?.key === 'Enter' || e?.key === ' ') {
            e.preventDefault?.();
            e.stopPropagation?.();
            toggleTurn(refs.turnId);
          }
        },
      },
      [turnCellEl, promptCellEl, stepsCountEl, durationEl, ctxDeltaEl, cacheEl, costCellEl]
    );

    const bodyEl = h('div', { className: 'step-turn-body' });
    const detailCellEl = h(
      'td',
      { colspan: String(TURN_TABLE_COLUMNS.length), className: 'step-turn-detail-cell' },
      [bodyEl]
    );
    const detailRowEl = h('tr', { className: 'step-turn-detail-row', hidden: true }, [detailCellEl]);

    refs.headerRowEl = headerRowEl;
    refs.detailRowEl = detailRowEl;
    refs.bodyEl = bodyEl;

    const groupEl = h('tbody', { className: 'step-turn-item' }, [headerRowEl, detailRowEl]);
    return { el: groupEl, refs, sig: '', turn };
  }

  function hydrateChildTable(refs, turn, ctx) {
    const {
      cascadeId = '',
      colKeys = [],
      locale = 'zh-CN',
      tableOpts = {},
    } = ctx || {};
    const shouldCapChild = turn.steps.length > CHILD_VIRTUAL_CAP_STEPS;
    patchClasses(refs.bodyEl, { 'is-capped': shouldCapChild });
    if (refs.bodyEl?.style && refs.bodyEl.style.minHeight) {
      refs.bodyEl.style.minHeight = '';
    }
    refs.childDeferred = false;
    if (refs.childTable && refs.childTableCapped !== shouldCapChild) {
      releaseChildTable(refs);
    }
    if (!refs.childTable) {
      const childTable = acquireChildTable(shouldCapChild);
      refs.childTable = childTable;
      refs.childTableCapped = shouldCapChild;
      refs.bodyEl.appendChild(childTable.el);
    }
    refs.childTable.refs.renderStepTable(turn.steps, cascadeId, colKeys, locale, {
      ...tableOpts,
      showStepTurnRail: false,
      allowNewRowFade: false,
    });
  }

  function updateTurnGroup(refs, turn, rowIdx, itemEl, ctx, { deferChild = false } = {}) {
    refs.turnId = turn.turnId;
    const isExpanded = expandedTurnIds.has(turn.turnId);
    const display = getCachedTurnDisplay(turn, ctx);

    patchAttr(itemEl, 'data-turn-id', turn.turnId);
    patchAttr(itemEl, 'data-has-compaction', turn.compactionCount > 0 ? 'true' : null);
    patchAttr(
      itemEl,
      'data-has-anomaly',
      turn.anomalyCount > 0 ? turn.maxAnomalySeverity || 'warn' : null
    );
    patchClasses(itemEl, {
      'is-expanded': isExpanded,
      'is-latest': Boolean(turn.isLatest && !turn.isReverted),
      'is-orphan': Boolean(turn.isOrphan),
      'is-reverted': Boolean(turn.isReverted),
      'is-stripe-even': (rowIdx & 1) === 1,
    });
    patchAttr(refs.headerRowEl, 'aria-expanded', isExpanded ? 'true' : 'false');

    patchText(refs.badgeEl, display.badgeText);
    patchText(refs.promptEl, display.displayPrompt);
    patchClasses(refs.promptEl, { 'is-placeholder': display.isFallbackPrompt });
    patchAttr(refs.promptEl, 'title', display.promptTitle);
    patchAttr(refs.promptCellEl, 'title', display.promptTitle);

    patchText(refs.stepsCountEl, display.stepsText);
    patchAttr(refs.stepsCountEl, 'title', display.stepsTitle);

    patchText(refs.durationEl, display.durationText);
    patchAttr(refs.durationEl, 'title', display.durationTitle);

    patchText(refs.ctxDeltaEl, display.ctxText);
    patchAttr(refs.ctxDeltaEl, 'title', display.ctxTitle);
    patchClasses(refs.ctxDeltaEl, { 'is-compacted': display.ctxCompactTone });

    patchText(refs.cacheEl, display.cacheText);
    patchAttr(refs.cacheEl, 'class', display.cacheClassName);

    patchText(refs.costValueEl, display.costText);
    patchClasses(refs.costValueEl, { 'tone-muted': display.costMuted });
    patchAttr(refs.costValueEl, 'title', display.costTitle);

    patchAttr(refs.detailRowEl, 'hidden', !isExpanded);
    if (isExpanded) {
      if (deferChild && !refs.childTable) {
        const scaleMult = getFontScaleMult(lastFontScale);
        const estH = Math.max(40, getDetailHeightForTurn(turn, scaleMult) - 8);
        patchClasses(refs.bodyEl, { 'is-capped': turn.steps.length > CHILD_VIRTUAL_CAP_STEPS });
        if (refs.bodyEl?.style) {
          refs.bodyEl.style.minHeight = `${estH}px`;
        }
        refs.childDeferred = true;
      } else {
        hydrateChildTable(refs, turn, ctx);
      }
    } else if (refs.childTable || refs.childDeferred) {
      patchClasses(refs.bodyEl, { 'is-capped': false });
      releaseChildTable(refs);
    }
  }

  function buildTurnRowSig(turn, rowIdx, isExpanded, ctx, deferChild) {
    const {
      cascadeId = '',
      locale = 'zh-CN',
      displayCurrency = 'auto',
      fxStatusSig = '',
      tableOptsSig = '',
    } = ctx || {};
    const firstStep = turn.steps[0];
    const lastStep = turn.steps[turn.steps.length - 1];
    const expandedSig = isExpanded
      ? `|E:${deferChild ? 'D' : 'H'}:${turn.steps.length}:${firstStep?.stepIndex ?? ''}:${lastStep?.stepIndex ?? ''}:${lastStep?.costUsd ?? ''}:${lastStep?.outputTokens ?? ''}:${lastStep?.durationSec ?? ''}`
      : '|C';
    return [
      cascadeId,
      rowIdx & 1,
      locale,
      displayCurrency,
      fxStatusSig,
      tableOptsSig,
      turn.turnNumber,
      turn.isOrphan ? 1 : 0,
      turn.isReverted ? 1 : 0,
      turn.isLatest ? 1 : 0,
      turn.promptText,
      turn.stepCount,
      turn.startTimeMs,
      turn.wallClockSec ?? '',
      turn.startContextTokens,
      turn.endContextTokens,
      turn.contextDeltaTokens ?? '',
      turn.avgCacheHitPct ?? '',
      turn.totalPromptTokens,
      turn.totalCostUsd ?? '',
      turn.unpricedStepCount,
      turn.compactionCount,
      turn.anomalyCount,
      turn.maxAnomalySeverity,
      turn.modelsUsed.join(','),
      expandedSig,
    ].join('|');
  }

  function needsCalibration() {
    if (!activeVirtualState?.isVirtualized) return false;
    if (measuredCollapsedH <= 0 && renderedSliceStart === 0) return true;
    if (expandedTurnIds.size === 0) return false;
    for (const [turnId, record] of rowRecords.entries()) {
      if (!expandedTurnIds.has(turnId) || record.refs.childDeferred) continue;
      const stepCount = record.turn?.steps?.length || 0;
      const cached = measuredDetailHeights.get(turnId);
      if (!cached || cached.stepCount !== stepCount) return true;
    }
    return false;
  }

  function scheduleCalibrateHeights() {
    if (typeof requestAnimationFrame !== 'function' || !needsCalibration()) return;
    if (calibrateRafId) return;
    calibrateRafId = requestAnimationFrame(() => {
      calibrateRafId = 0;
      if (!activeVirtualState?.isVirtualized || tableEl.parentNode !== rootEl) return;
      let changed = false;

      // Measure collapsed row stride ONCE on initial top paint (never mid-scroll)
      if (measuredCollapsedH <= 0 && renderedSliceStart === 0) {
        let sampleSum = 0;
        let sampleCnt = 0;
        for (const record of rowRecords.values()) {
          const hdrH = Number(record.refs.headerRowEl.offsetHeight || 0);
          if (hdrH >= 16 && hdrH <= 80) {
            sampleSum += hdrH;
            sampleCnt += 1;
            if (sampleCnt >= 6) break;
          }
        }
        if (sampleCnt > 0) {
          measuredCollapsedH = +(sampleSum / sampleCnt).toFixed(2);
          changed = true;
        }
      }

      // Measure only uncalibrated hydrated expanded turns currently mounted in the window
      if (expandedTurnIds.size > 0) {
        for (const [turnId, record] of rowRecords.entries()) {
          if (!expandedTurnIds.has(turnId) || record.refs.childDeferred) continue;
          const stepCount = record.turn?.steps?.length || 0;
          const prev = measuredDetailHeights.get(turnId);
          if (prev && prev.stepCount === stepCount) continue;
          const detH = Number(record.refs.detailRowEl.offsetHeight || 0);
          if (detH >= 20) {
            measuredDetailHeights.set(turnId, { height: detH, stepCount });
            if (!prev || Math.abs(detH - prev.height) > 2) {
              changed = true;
            }
          }
        }
      }

      // Measuring items inside [renderedSliceStart, renderedSliceEnd) never changes
      // rowTops[renderedSliceStart], so only bottomSpacer updates — zero scrollTop fightback!
      if (changed && lastTurns.length > 0) {
        const scaleMult = getFontScaleMult(lastFontScale);
        activeVirtualState = computeVirtualLayout(lastTurns, scaleMult);
        if (activeVirtualState.isVirtualized) {
          const { rowTops, totalBodyH } = activeVirtualState;
          if (renderedSliceStart >= 0 && renderedSliceEnd <= lastTurns.length) {
            const nextBottomH = +Math.max(0, totalBodyH - rowTops[renderedSliceEnd]).toFixed(2);
            if (nextBottomH > 0) {
              bottomSpacer.td.style.height = `${nextBottomH}px`;
            }
            renderedBottomSpacerH = nextBottomH;
          }
          notifyHeightIfChanged(totalBodyH);
        }
      }
    });
  }

  function scheduleHydrateDeferred() {
    if (hydrateTimerId) {
      clearTimeout(hydrateTimerId);
    }
    hydrateTimerId = setTimeout(() => {
      hydrateTimerId = 0;
      if (!lastRenderCtx || tableEl.parentNode !== rootEl) return;
      let hydratedAny = false;
      for (const [turnId, record] of rowRecords.entries()) {
        if (!record.refs.childDeferred || !expandedTurnIds.has(turnId) || !record.turn) continue;
        hydrateChildTable(record.refs, record.turn, lastRenderCtx);
        record.sig = buildTurnRowSig(record.turn, record.rowIdx ?? 0, true, lastRenderCtx, false);
        hydratedAny = true;
      }
      if (hydratedAny) {
        scheduleCalibrateHeights();
      }
    }, FAST_SCROLL_HYDRATE_DELAY_MS);
  }

  function renderCurrentWindow({ force = false, fromScroll = false } = {}) {
    const turns = lastTurns;
    const ctx = lastRenderCtx;
    const n = turns.length;
    if (!ctx || n === 0) {
      for (const record of rowRecords.values()) releaseRecord(record);
      rowRecords.clear();
      clearMountedSpacers();
      renderedSliceStart = -1;
      renderedSliceEnd = -1;
      renderedTopSpacerH = -1;
      renderedBottomSpacerH = -1;
      notifyHeightIfChanged(0);
      return;
    }

    const vState = activeVirtualState;
    const isVirtualized = Boolean(vState?.isVirtualized);
    let startIdx = 0;
    let endIdx = n;
    let topSpacerH = 0;
    let bottomSpacerH = 0;
    let isFastFling = false;

    if (isVirtualized) {
      const scrollTop = Math.max(0, Number(rootEl.scrollTop || 0));
      const rawClientH = Number(rootEl.clientHeight || 0);
      const viewportH = rawClientH > 0 ? rawClientH : FALLBACK_VIEWPORT_H;
      const rawTheadH = Number(theadEl.offsetHeight || 0);
      const theadH = rawTheadH > 0 ? rawTheadH : BASE_TURN_ROW_H;
      const scrollDelta = Math.abs(scrollTop - lastWindowScrollTop);

      const nextWindow = calculateTurnVirtualWindow({
        rowTops: vState.rowTops,
        totalBodyH: vState.totalBodyH,
        scrollTop,
        viewportH,
        theadH,
        force,
        previous: {
          sliceStart: renderedSliceStart,
          sliceEnd: renderedSliceEnd,
          topSpacerH: renderedTopSpacerH,
          bottomSpacerH: renderedBottomSpacerH,
        },
      });
      if (!nextWindow) {
        lastWindowScrollTop = scrollTop;
        return;
      }
      ({ startIdx, endIdx, topSpacerH, bottomSpacerH } = nextWindow);
      const nowMs = typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
      const fastSingleJump = scrollDelta > Math.max(viewportH * 0.75, 320);
      const fastSustainedScroll = scrollDelta > 220 && nowMs - lastRefillTimeMs < 40;
      isFastFling =
        fromScroll &&
        expandedTurnIds.size > 0 &&
        typeof requestAnimationFrame === 'function' &&
        (fastSingleJump || fastSustainedScroll);
      lastWindowScrollTop = scrollTop;
      lastRefillTimeMs = nowMs;
    }

    // Step 1: Collect next window keys and RELEASE exiting rows FIRST so groupPool & childPool
    // are immediately warm for Step 2 (zero fresh DOM/StepTableWidget allocations during scroll!)
    const nextKeys = new Set();
    for (let idx = startIdx; idx < endIdx; idx += 1) {
      nextKeys.add(String(turns[idx].turnId));
    }
    for (const [oldKey, record] of rowRecords.entries()) {
      if (!nextKeys.has(oldKey)) {
        releaseRecord(record);
        rowRecords.delete(oldKey);
      }
    }

    // Step 2: Build ordered visible node list, reusing pooled tbody & StepTableWidget instances
    const visibleNodes = [];
    if (isVirtualized && topSpacerH > 0) {
      topSpacer.td.style.height = `${topSpacerH}px`;
      visibleNodes.push(topSpacer.tbody);
    } else if (topSpacer.tbody.parentNode === tableEl) {
      tableEl.removeChild(topSpacer.tbody);
    }

    let hasDeferredChild = false;
    for (let idx = startIdx; idx < endIdx; idx += 1) {
      const turn = turns[idx];
      const key = String(turn.turnId);
      const isExpanded = expandedTurnIds.has(turn.turnId);
      let record = rowRecords.get(key);
      const deferChild = Boolean(isFastFling && isExpanded && !record?.refs?.childTable);
      const sig = buildTurnRowSig(turn, idx, isExpanded, ctx, deferChild);

      if (!record) {
        record = acquireTurnGroup(turn);
        record.rowIdx = idx;
        record.sig = sig;
        updateTurnGroup(record.refs, turn, idx, record.el, ctx, { deferChild });
        rowRecords.set(key, record);
      } else if (record.sig !== sig) {
        record.turn = turn;
        record.rowIdx = idx;
        record.sig = sig;
        updateTurnGroup(record.refs, turn, idx, record.el, ctx, { deferChild });
      } else {
        record.rowIdx = idx;
      }
      if (record.refs.childDeferred) {
        hasDeferredChild = true;
      }
      visibleNodes.push(record.el);
    }

    if (isVirtualized && bottomSpacerH > 0) {
      bottomSpacer.td.style.height = `${bottomSpacerH}px`;
      visibleNodes.push(bottomSpacer.tbody);
    } else if (bottomSpacer.tbody.parentNode === tableEl) {
      tableEl.removeChild(bottomSpacer.tbody);
    }

    // Step 3: Reorder visible tbody groups immediately after theadEl (index 0) with minimal DOM moves
    for (let i = 0; i < visibleNodes.length; i += 1) {
      const targetNode = visibleNodes[i];
      const currentNode = tableEl.children[i + 1] || null;
      if (currentNode !== targetNode) {
        tableEl.insertBefore(targetNode, currentNode);
      }
    }

    renderedSliceStart = startIdx;
    renderedSliceEnd = endIdx;
    renderedTopSpacerH = topSpacerH;
    renderedBottomSpacerH = bottomSpacerH;

    if (hasDeferredChild) {
      scheduleHydrateDeferred();
    } else if (hydrateTimerId) {
      clearTimeout(hydrateTimerId);
      hydrateTimerId = 0;
    }

    if (isVirtualized) {
      notifyHeightIfChanged(vState.totalBodyH);
      if (!hasDeferredChild) {
        scheduleCalibrateHeights();
      }
    } else {
      notifyHeightIfChanged(n * BASE_TURN_ROW_H + expandedTurnIds.size * 120);
    }
  }

  function scheduleScrollSync({ fromScroll = false } = {}) {
    if (!activeVirtualState?.isVirtualized) return;
    if (typeof requestAnimationFrame === 'function') {
      if (scrollRafId) return;
      scrollRafId = requestAnimationFrame(() => {
        scrollRafId = 0;
        renderCurrentWindow({ force: false, fromScroll });
      });
    } else {
      renderCurrentWindow({ force: false, fromScroll });
    }
  }

  function onViewportScroll() {
    sharedInteractions?.hideTurnTip?.();
    sharedInteractions?.hideAnomalyTip?.();
    if (hydrateTimerId) {
      scheduleHydrateDeferred();
    }
    scheduleScrollSync({ fromScroll: true });
  }
  rootEl.addEventListener('scroll', onViewportScroll, { passive: true });

  // Coalesce ResizeObserver via rAF so we never trigger Chromium ResizeObserver loop notifications
  let resizeObs = null;
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => {
      if (findWidthMorphingPopover(rootEl)) return;
      scheduleScrollSync({ fromScroll: false });
    });
    resizeObs.observe(rootEl);
  }

  function render(turns, ctx, { force = false } = {}) {
    const safeTurns = Array.isArray(turns) ? turns : [];
    const {
      cascadeId = '',
      locale = 'zh-CN',
      displayCurrency = 'auto',
      fxStatusSig = '',
      tableOpts = {},
      tableOptsSig = '',
    } = ctx || {};

    const normFontScale = tableOpts?.fontScale ? normalizeClientFontScale(tableOpts.fontScale) : 'md';
    if (normFontScale !== lastFontScale) {
      lastFontScale = normFontScale;
      measuredCollapsedH = 0;
      measuredDetailHeights.clear();
      force = true;
    }

    const tokenUnitSig = getEffectiveTokenUnitSig(locale);
    const nextCtxSig = `${cascadeId}|${locale}|${tokenUnitSig}|${displayCurrency}|${fxStatusSig}|${tableOptsSig}|${expandedTurnIds.size}`;
    if (
      !force &&
      safeTurns === lastTurns &&
      nextCtxSig === lastRenderCtxSig &&
      (safeTurns.length === 0 || tableEl.parentNode === rootEl)
    ) {
      if (activeVirtualState?.isVirtualized) {
        renderCurrentWindow({ force: false, fromScroll: false });
      }
      return false;
    }

    lastTurns = safeTurns;
    lastRenderCtx = ctx;
    lastRenderCtxSig = nextCtxSig;

    syncTableShell(safeTurns);
    syncHeaders(String(tableOpts?.sortKey || ''), String(tableOpts?.sortDir || ''));

    const scaleMult = getFontScaleMult(normFontScale);
    activeVirtualState = computeVirtualLayout(safeTurns, scaleMult);
    patchClasses(tableEl, { 'is-virtualized': Boolean(activeVirtualState?.isVirtualized) });

    renderedSliceStart = -1;
    renderedSliceEnd = -1;
    renderedTopSpacerH = -1;
    renderedBottomSpacerH = -1;
    lastWindowScrollTop = Math.max(0, Number(rootEl.scrollTop || 0));

    renderCurrentWindow({ force: true, fromScroll: false });
    return true;
  }

  function refreshViewport() {
    if (!activeVirtualState?.isVirtualized || tableEl.parentNode !== rootEl) return;
    renderCurrentWindow({ force: false, fromScroll: false });
  }

  function setActive(active) {
    if (!active) {
      cancelPendingFrames();
      if (tableEl.parentNode === rootEl) {
        rootEl.removeChild(tableEl);
      }
      lastRenderCtxSig = '';
    }
  }

  function refreshLocale() {
    displayCacheKey = '';
    displayCache = new WeakMap();
    lastRenderCtxSig = '';
    syncTableShell(lastTurns);
    syncHeaders(
      String(lastRenderCtx?.tableOpts?.sortKey || ''),
      String(lastRenderCtx?.tableOpts?.sortDir || '')
    );
    if (lastRenderCtx && lastTurns.length > 0 && tableEl.parentNode === rootEl) {
      render(lastTurns, lastRenderCtx, { force: true });
    }
  }

  function resetExpanded() {
    cancelPendingFrames();
    expandedTurnIds.clear();
    measuredDetailHeights.clear();
    for (const record of rowRecords.values()) {
      releaseChildTable(record.refs);
      patchAttr(record.refs.detailRowEl, 'hidden', true);
      record.sig = '';
    }
    drainChildPools();
    lastRenderCtxSig = '';
  }

  function destroy() {
    cancelPendingFrames();
    rootEl.removeEventListener('scroll', onViewportScroll);
    if (resizeObs) {
      resizeObs.disconnect();
      resizeObs = null;
    }
    for (const record of rowRecords.values()) {
      releaseRecord(record, { hardDestroy: true });
    }
    rowRecords.clear();
    groupPool.length = 0;
    drainChildPools();
    clearMountedSpacers();
    expandedTurnIds.clear();
    measuredDetailHeights.clear();
    lastTurns = [];
    lastRenderCtx = null;
    lastRenderCtxSig = '';
    activeVirtualState = null;
  }

  return {
    el: rootEl,
    refs: {
      tableEl,
      listEl: tableEl,
      emptyEl,
      toggleAllBtn,
      expandedTurnIds,
    },
    render,
    refreshViewport,
    refreshLocale,
    setActive,
    resetExpanded,
    destroy,
  };
}
