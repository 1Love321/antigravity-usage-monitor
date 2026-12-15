/**
 * @fileoverview Standalone decoupled Quota Pools Widget (`QuotaPoolsWidget.js`).
 * Renders dynamic multi-pool quota bars (Gemini, Argon/Carbon, Claude & GPT)
 * and weekly summary footer for both `LiveOverviewView` and `WindowOverlayShell`.
 */

import { defineComponent } from '../../core/component.js';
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
  formatAlternateResetTime,
  formatCompactDurationMs,
  formatCountdown,
  formatPctNumber,
  formatQuotaPoolLabel,
  formatSecondaryCostApprox,
  formatTokens,
  formatUsd,
  getEffectiveTokenUnitSig,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import { CustomScrollbar } from '../ui/CustomScrollbar.js';
import { createHoverPopover } from '../ui/HoverPopover.js';
import { createSvgIcon, SVG_NS } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { normalizeDisplayCurrency } from '../../../shared/currency-catalog.mjs';
import {
  normalizeQuotaPaceMarker,
  resolveEffectiveModuleConfigs,
} from '../../../shared/settings-normalization.mjs';

const QUOTA_RING_R = 6;
const QUOTA_RING_CIRC = +(2 * Math.PI * QUOTA_RING_R).toFixed(2);

export const QUOTA_5H_WINDOW_MS = 5 * 3600_000;
export const QUOTA_WEEKLY_WINDOW_MS = 7 * 86400_000;
export const QUOTA_PACE_WINDOW_TOLERANCE_MS = 5 * 60_000;
export const QUOTA_PACE_OVERPACE_THRESHOLD_PCT = 105;

/**
 * 计算单个配额窗口的客观时间进度刻线及基于本周期真实消耗速率的动态预测：
 * - 隐藏无效/已过期/超长窗口以及尚未触发消耗的闲置滑动池（0% 用量且已过时间 < 2%）；
 * - 越过防抖动冷启动门槛（周期已过 >= 5% 且已用 >= 1%，或已用 >= 15% 且 >= 1 分钟）后，
 *   按当前周期平均消耗速率推算周期末用量与是否早于重置耗尽（超速死区 > 105% 且早于重置 >= 1 分钟）。
 */
export function computeQuotaPaceInfo({
  hasData,
  resetTime,
  windowMs,
  isRemaining,
  remVal,
  usedVal,
  nowMs = Date.now(),
}) {
  if (!hasData || !resetTime || !(windowMs > 0)) return null;
  const resetMs = Date.parse(resetTime);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
  const rawRemainingMs = resetMs - nowMs;
  if (rawRemainingMs > windowMs + QUOTA_PACE_WINDOW_TOLERANCE_MS) return null;

  const remainingMs = Math.max(0, Math.min(windowMs, rawRemainingMs));
  const elapsedMs = windowMs - remainingMs;
  const elapsedRatio = elapsedMs / windowMs;
  const safeUsed = Number.isFinite(Number(usedVal)) ? Math.max(0, Math.min(100, Number(usedVal))) : 0;
  const safeRem = Number.isFinite(Number(remVal))
    ? Math.max(0, Math.min(100, Number(remVal)))
    : Math.max(0, 100 - safeUsed);

  // 未触发消耗的闲置滑动池（resetTime 持续顺延为 now + windowMs）不展示无意义的 0% 刻线
  if (safeUsed < 0.05 && elapsedRatio < 0.02) return null;

  const evenRemPct = (remainingMs / windowMs) * 100;
  const evenUsedPct = 100 - evenRemPct;
  const markerPct = +Math.max(0, Math.min(100, isRemaining ? evenRemPct : evenUsedPct)).toFixed(2);
  const actualAxisPct = isRemaining ? safeRem : safeUsed;

  const canForecast =
    safeUsed < 99.95 &&
    ((elapsedRatio >= 0.05 && safeUsed >= 1) || (elapsedMs >= 60_000 && safeUsed >= 15));

  let projectedEndUsedPct = null;
  let isOverPace = false;
  let msToDeplete = null;
  let earlyByMs = null;
  let tipText = '';

  const elapsedStr = formatPctNumber(evenUsedPct);
  const remTimeStr = formatPctNumber(evenRemPct);
  const actualStr = formatPctNumber(actualAxisPct);

  if (canForecast && elapsedMs > 0) {
    projectedEndUsedPct = safeUsed / elapsedRatio;
    const burnRatePerMs = safeUsed / elapsedMs;
    if (
      projectedEndUsedPct > QUOTA_PACE_OVERPACE_THRESHOLD_PCT &&
      safeRem > 0 &&
      burnRatePerMs > 0
    ) {
      const estDepleteMs = safeRem / burnRatePerMs;
      const estEarlyMs = remainingMs - estDepleteMs;
      if (estEarlyMs >= 60_000) {
        isOverPace = true;
        msToDeplete = estDepleteMs;
        earlyByMs = estEarlyMs;
        tipText = t(isRemaining ? 'quota.paceTipOverPaceRemaining' : 'quota.paceTipOverPaceUsed', {
          elapsed: elapsedStr,
          remTime: remTimeStr,
          actual: actualStr,
          depleteIn: formatCompactDurationMs(estDepleteMs),
          earlyBy: formatCompactDurationMs(estEarlyMs),
        });
      }
    }
    if (!tipText) {
      const projEndUsed = Math.min(100, projectedEndUsedPct);
      const projAxis = isRemaining ? Math.max(0, 100 - projEndUsed) : projEndUsed;
      tipText = t(isRemaining ? 'quota.paceTipSafeRemaining' : 'quota.paceTipSafeUsed', {
        elapsed: elapsedStr,
        remTime: remTimeStr,
        actual: actualStr,
        proj: formatPctNumber(projAxis),
      });
    }
  } else {
    tipText = t(isRemaining ? 'quota.paceTipEarlyRemaining' : 'quota.paceTipEarlyUsed', {
      elapsed: elapsedStr,
      remTime: remTimeStr,
      actual: actualStr,
    });
  }

  return {
    markerPct,
    evenUsedPct,
    evenRemPct,
    projectedEndUsedPct,
    isOverPace,
    msToDeplete,
    earlyByMs,
    showMarker: true,
    tipText,
  };
}

/**
 * 归一化动态配额池列表；在官方配额尚未返回时回退预占 Gemini 与 Claude & GPT 两个标准池槽位。
 *
 * @param {object|null|undefined} quotas
 * @param {number} minuteTick
 * @param {{ isPending?: boolean }} [options]
 * @returns {Array<object>}
 */
export function buildQuotaPoolItems(
  quotas,
  minuteTick = 0,
  {
    isPending = false,
    showReserved = false,
    showExternal = false,
    quotaDisplayMode = 'used',
    quotaResetTimeFormat = 'relative',
    quotaPaceMarker = 'off',
    displayCurrency = 'auto',
    fxStatus = null,
  } = {}
) {
  const safeQuotas = quotas || {};
  const activePool = safeQuotas.activePool || {};
  const incomingPools =
    Array.isArray(safeQuotas.pools) && safeQuotas.pools.length > 0
      ? safeQuotas.pools
      : [
          { poolKey: 'Gemini', poolLabel: 'Gemini', family: 'Gemini' },
          { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', family: 'Claude & GPT' },
        ];
  const hasUsablePool = (p) =>
    Boolean(
      p &&
        p.isAvailable !== false &&
        (p.usedPct != null ||
          p.remainingPct != null ||
          p.weeklyUsedPct != null ||
          p.weeklyRemainingPct != null)
    );
  const rawPools =
    !isPending && incomingPools.some(hasUsablePool)
      ? incomingPools.filter(hasUsablePool)
      : incomingPools;
  const weekly = safeQuotas.weekly || {};
  const effDisplayMode = quotaDisplayMode === 'remaining' ? 'remaining' : 'used';
  const effResetFormat = quotaResetTimeFormat === 'exact' ? 'exact' : 'relative';
  const effPaceMarker = normalizeQuotaPaceMarker(quotaPaceMarker);
  const effCurrency = normalizeDisplayCurrency(displayCurrency);
  const poolItems = rawPools.map((p) => {
    const key = p.poolKey || p.family || p.poolLabel || 'Other';
    const poolLabel = formatQuotaPoolLabel(p.poolLabel || p.family || key);
    const isActivePool =
      Boolean(activePool.family) &&
      (activePool.poolKey === key ||
        activePool.family === p.family ||
        (key === 'Claude & GPT' && ['Claude', 'GPT'].includes(activePool.family)));
    return {
      key,
      poolLabel,
      poolData: p,
      fallbackWeekly: weekly,
      isActivePool,
      minuteTick,
      isPending,
      showReserved: Boolean(showReserved),
      showExternal: Boolean(showExternal),
      quotaDisplayMode: effDisplayMode,
      quotaResetTimeFormat: effResetFormat,
      quotaPaceMarker: effPaceMarker,
      displayCurrency: effCurrency,
      fxStatus,
    };
  });
  if (
    weekly?.isOfficial === false &&
    poolItems.length > 0 &&
    !poolItems.some((item) => item.isActivePool)
  ) {
    poolItems[0].isActivePool = true;
  }
  return poolItems;
}

const quotaHoverMetaMap = new WeakMap();

function bindQuotaHoverTarget(el, hoverHandlers) {
  if (!el || !hoverHandlers) return;
  el.addEventListener?.('mouseenter', (ev) => {
    hoverHandlers.onEnter?.(el, ev);
  });
  el.addEventListener?.('mousemove', (ev) => {
    hoverHandlers.onMove?.(el, ev);
  });
  el.addEventListener?.('mouseleave', () => {
    hoverHandlers.onLeave?.(el);
  });
}

function buildQuotaSegmentCost(pct, { cycleCostUsd = null, eqFullUsd = null, isActualUsed = false } = {}) {
  const numPct = Number(pct);
  if (!Number.isFinite(numPct) || numPct <= 0) return null;
  if (isActualUsed && Number.isFinite(Number(cycleCostUsd)) && Number(cycleCostUsd) > 0) {
    return { usd: Number(cycleCostUsd), isApprox: false };
  }
  if (Number.isFinite(Number(eqFullUsd)) && Number(eqFullUsd) > 0) {
    return { usd: (numPct / 100) * Number(eqFullUsd), isApprox: true };
  }
  return null;
}

function buildQuotaHoverContent(meta) {
  if (!meta) return null;
  if (meta.kind === 'segment') {
    const pctStr = formatPctNumber(meta.pct, { withSymbol: true });
    const headRow = h('div', { className: 'quota-seg-tip-head' }, [
      h('span', { className: 'quota-seg-tip-left' }, [
        h('span', { className: `quota-legend-line ${meta.swatchCls}`, 'aria-hidden': 'true' }),
        h('span', { className: 'quota-seg-tip-label', text: meta.label }),
      ]),
      h('span', { className: 'quota-seg-tip-pct text-mono', text: pctStr }),
    ]);
    const nodes = [headRow];
    if (meta.cost && Number.isFinite(meta.cost.usd) && meta.cost.usd > 0) {
      const usdStr = `${meta.cost.isApprox ? '~' : ''}${formatUsd(meta.cost.usd)}`;
      const secStr = formatSecondaryCostApprox(meta.cost.usd, {
        displayCurrency: meta.displayCurrency,
        fxStatus: meta.fxStatus,
      });
      const costChildren = [h('span', { className: 'quota-seg-tip-usd text-mono', text: usdStr })];
      if (secStr) {
        costChildren.push(h('span', { className: 'quota-seg-tip-sep', text: '·' }));
        costChildren.push(h('span', { className: 'quota-seg-tip-fx text-mono', text: secStr }));
      }
      nodes.push(h('div', { className: 'quota-seg-tip-cost' }, costChildren));
    }
    if (Number(meta.leases) >= 2) {
      nodes.push(
        h('div', {
          className: 'quota-seg-tip-sub',
          text: t('quota.hoverLeases', { leases: Number(meta.leases) }),
        })
      );
    }
    return nodes;
  }
  if (meta.kind === 'meta') {
    const nodes = [];
    if (meta.altResetTip) {
      nodes.push(h('div', { className: 'quota-seg-tip-line text-mono', text: meta.altResetTip }));
    }
    if (meta.paceTip) {
      nodes.push(
        h('div', {
          className: `quota-seg-tip-line${meta.isOverPace ? ' is-warn' : ''}`,
          text: meta.paceTip,
        })
      );
    }
    return nodes.length > 0 ? nodes : null;
  }
  if (meta.kind === 'cycle') {
    const nodes = [h('div', { className: 'quota-seg-tip-line', text: meta.text })];
    if (meta.fullRef) {
      nodes.push(h('div', { className: 'quota-seg-tip-sub text-mono', text: meta.fullRef }));
    }
    return nodes;
  }
  if (meta.kind === 'extChannel') {
    const nodes = [h('div', { className: 'quota-seg-tip-line', text: meta.lineTotal })];
    if (meta.modelsLine) {
      nodes.push(h('div', { className: 'quota-seg-tip-sub text-mono', text: meta.modelsLine }));
    }
    nodes.push(h('div', { className: 'quota-seg-tip-sub', text: t('quota.extChannelTipNote') }));
    return nodes;
  }
  return null;
}

function createQuotaRingSvg() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'quota-ring-svg');
  svg.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS(SVG_NS, 'circle');
  track.setAttribute('cx', '8');
  track.setAttribute('cy', '8');
  track.setAttribute('r', String(QUOTA_RING_R));
  track.setAttribute('class', 'quota-ring-track');
  const fill = document.createElementNS(SVG_NS, 'circle');
  fill.setAttribute('cx', '8');
  fill.setAttribute('cy', '8');
  fill.setAttribute('r', String(QUOTA_RING_R));
  fill.setAttribute('class', 'quota-ring-fill');
  fill.setAttribute('stroke-dasharray', String(QUOTA_RING_CIRC));
  fill.setAttribute('stroke-dashoffset', String(QUOTA_RING_CIRC));
  svg.appendChild(track);
  svg.appendChild(fill);
  return { svg, fill };
}

function createQuotaWindowRow(titleText, hoverHandlers = null, editHandlers = null, winKind = '5h') {
  const titleEl = h('span', { className: 'quota-win-title', text: titleText });
  const usageEl = h('span', { className: 'quota-win-usage', hidden: true, text: '' });
  const leftEl = h('span', { className: 'quota-win-left' }, [titleEl, usageEl]);
  const resetEl = h('span', { className: 'quota-win-reset', text: '--' });
  const sepEl = h('span', { className: 'quota-win-sep', hidden: true, text: ' · ' });
  const pctEl = h('span', { className: 'quota-win-pct', hidden: true, text: '' });
  const metaEl = h('span', { className: 'panel-meta quota-win-meta text-mono' }, [
    resetEl,
    sepEl,
    pctEl,
  ]);
  const fillEl = h('div', { className: 'progress-fill' });
  const fillSafetyEl = h('div', { className: 'progress-fill-safety' });
  const fillExternalEl = h('div', { className: 'progress-fill-external' });
  const fillReservedEl = h('div', { className: 'progress-fill-reserved' });
  const paceEl = h('div', {
    className: 'progress-pace-marker',
    hidden: true,
    'aria-hidden': 'true',
  });
  const trackEl = h('div', { className: 'progress-track' }, [
    fillEl,
    fillSafetyEl,
    fillExternalEl,
    fillReservedEl,
    paceEl,
  ]);
  if (hoverHandlers) {
    bindQuotaHoverTarget(fillEl, hoverHandlers);
    bindQuotaHoverTarget(fillSafetyEl, hoverHandlers);
    bindQuotaHoverTarget(fillExternalEl, hoverHandlers);
    bindQuotaHoverTarget(fillReservedEl, hoverHandlers);
    bindQuotaHoverTarget(metaEl, hoverHandlers);
    bindQuotaHoverTarget(leftEl, hoverHandlers);
  }
  const headEl = h('div', { className: 'panel-header quota-win-head' }, [leftEl, metaEl]);

  // Image-2-style compact ring row layout
  const ringTitleEl = h('span', { className: 'quota-ring-title', text: titleText });
  const ringUsageEl = h('span', { className: 'quota-win-usage', hidden: true, text: '' });
  const ringTitleRow = h('div', { className: 'quota-ring-title-row' }, [ringTitleEl, ringUsageEl]);
  const ringResetEl = h('span', { className: 'quota-ring-sub', text: '--' });
  const ringLeftEl = h('div', { className: 'quota-ring-left' }, [ringTitleRow, ringResetEl]);
  const ringPctEl = h('span', { className: 'quota-ring-pct', text: '--' });
  const ringIcon = createQuotaRingSvg();
  const ringRightEl = h('div', { className: 'quota-ring-right' }, [ringPctEl, ringIcon.svg]);
  const ringRowEl = h('div', { className: 'quota-ring-row', hidden: true }, [
    ringLeftEl,
    ringRightEl,
  ]);

  let currentRowContext = { poolKey: '', poolLabel: '', windowId: '', title: titleText };
  if (editHandlers?.onClickSub) {
    const bindEdit = (targetEl, partKey, extraFn = null) => {
      patchClasses(targetEl, { 'is-canvas-sub-editable': true });
      patchAttr(targetEl, 'data-sub-part', partKey);
      targetEl.addEventListener?.('pointerdown', (e) => e?.stopPropagation?.());
      targetEl.addEventListener?.('click', (e) => {
        e?.stopPropagation?.();
        const extra = typeof extraFn === 'function' ? extraFn() : {};
        editHandlers.onClickSub(partKey, targetEl, extra);
      });
    };
    bindEdit(titleEl, 'windowRow', () => ({
      windowId: currentRowContext.windowId,
      poolKey: currentRowContext.poolKey,
      poolLabel: currentRowContext.poolLabel,
      label: currentRowContext.title,
    }));
    bindEdit(ringTitleEl, 'windowRow', () => ({
      windowId: currentRowContext.windowId,
      poolKey: currentRowContext.poolKey,
      poolLabel: currentRowContext.poolLabel,
      label: currentRowContext.title,
    }));
    bindEdit(usageEl, 'usage');
    bindEdit(ringUsageEl, 'usage');
    bindEdit(resetEl, 'resetTime');
    bindEdit(ringResetEl, 'resetTime');
    bindEdit(pctEl, 'pct');
    bindEdit(ringRightEl, 'pct');
  }

  const rowEl = h('div', { className: 'quota-window-row', 'data-win-kind': winKind }, [
    headEl,
    trackEl,
  ]);
  return {
    rowEl,
    headEl,
    leftEl,
    titleEl,
    usageEl,
    metaEl,
    resetEl,
    sepEl,
    pctEl,
    trackEl,
    fillEl,
    fillSafetyEl,
    fillExternalEl,
    fillReservedEl,
    paceEl,
    ringRowEl,
    ringTitleEl,
    ringUsageEl,
    ringResetEl,
    ringPctEl,
    ringRightEl,
    ringSvg: ringIcon.svg,
    ringFill: ringIcon.fill,
    setContext(ctx) {
      currentRowContext = ctx;
    },
  };
}

/**
 * 创建单个配额池的 DOM 行结构，内含 5h 限额及每周限额两个可独立显隐的子窗口进度条（同时预置紧凑圆环行）。
 */
export function createPoolQuotaRow(hoverHandlers = null, editHandlers = null) {
  let poolCtx = { poolKey: '', poolLabel: '' };
  const poolTitleEl = h('div', { className: 'quota-pool-group-title', hidden: true, text: '' });
  if (editHandlers?.onClickSub) {
    patchClasses(poolTitleEl, { 'is-canvas-sub-editable': true });
    patchAttr(poolTitleEl, 'data-sub-part', 'poolTitle');
    poolTitleEl.addEventListener?.('pointerdown', (e) => e?.stopPropagation?.());
    poolTitleEl.addEventListener?.('click', (e) => {
      e?.stopPropagation?.();
      editHandlers.onClickSub('poolTitle', poolTitleEl, {
        poolKey: poolCtx.poolKey,
        poolLabel: poolCtx.poolLabel,
        label: poolCtx.poolLabel,
      });
    });
  }
  const win5h = createQuotaWindowRow('5h', hoverHandlers, editHandlers, '5h');
  const winWk = createQuotaWindowRow(t('quota.weeklyShort'), hoverHandlers, editHandlers, 'weekly');

  const el = h('div', { className: 'quota-pool-row' }, [win5h.rowEl, winWk.rowEl]);

  return {
    el,
    refs: {
      poolTitleEl,
      setPoolContext(ctx) {
        poolCtx = ctx;
      },
      row5h: win5h.rowEl,
      head5h: win5h.headEl,
      left5h: win5h.leftEl,
      title5h: win5h.titleEl,
      usage5h: win5h.usageEl,
      meta5h: win5h.metaEl,
      reset5h: win5h.resetEl,
      sep5h: win5h.sepEl,
      pct5h: win5h.pctEl,
      track5h: win5h.trackEl,
      fill5h: win5h.fillEl,
      fillSafety5h: win5h.fillSafetyEl,
      fillExternal5h: win5h.fillExternalEl,
      fillReserved5h: win5h.fillReservedEl,
      pace5h: win5h.paceEl,
      ringRow5h: win5h.ringRowEl,
      ringTitle5h: win5h.ringTitleEl,
      ringUsage5h: win5h.ringUsageEl,
      ringReset5h: win5h.ringResetEl,
      ringPct5h: win5h.ringPctEl,
      ringRight5h: win5h.ringRightEl,
      ringFill5h: win5h.ringFill,
      setCtx5h: win5h.setContext,
      rowWk: winWk.rowEl,
      headWk: winWk.headEl,
      leftWk: winWk.leftEl,
      titleWk: winWk.titleEl,
      usageWk: winWk.usageEl,
      metaWk: winWk.metaEl,
      resetWk: winWk.resetEl,
      sepWk: winWk.sepEl,
      pctWk: winWk.pctEl,
      trackWk: winWk.trackEl,
      fillWk: winWk.fillEl,
      fillSafetyWk: winWk.fillSafetyEl,
      fillExternalWk: winWk.fillExternalEl,
      fillReservedWk: winWk.fillReservedEl,
      paceWk: winWk.paceEl,
      ringRowWk: winWk.ringRowEl,
      ringTitleWk: winWk.ringTitleEl,
      ringUsageWk: winWk.ringUsageEl,
      ringResetWk: winWk.ringResetEl,
      ringPctWk: winWk.ringPctEl,
      ringRightWk: winWk.ringRightEl,
      ringFillWk: winWk.ringFill,
      setCtxWk: winWk.setContext,
    },
  };
}

/**
 * 格式化可用额度面板底部的汇总行文案（官方配额模式下展示各池周期合计，自定义预算模式下展示自然周累计）。
 */
export function formatQuotaSummaryFooter(quotas, account) {
  const weekly = quotas?.weekly || {};
  const isCustomLocal = weekly.isOfficial === false;
  const tokStr = formatTokens(weekly.tokens || 0);
  const costStr = formatUsd(weekly.costUsd || 0);
  const leftText = isCustomLocal
    ? t('quota.footTokensCustom', { tok: tokStr, cost: costStr })
    : t('quota.footTokensCycle', { tok: tokStr, cost: costStr });
  const rightText =
    Number(account?.aiCredits) > 0
      ? t('quota.footCredits', { credits: account.aiCredits })
      : isCustomLocal
        ? t('quota.footCallsCustom', { calls: weekly.calls || 0 })
        : t('quota.footCallsCycle', { calls: weekly.calls || 0 });
  const tooltip = isCustomLocal ? t('quota.footTipCustom') : t('quota.footTipCycle');
  return { leftText, rightText, tooltip };
}

function syncQuotaWindowMeter({
  hasData,
  usedVal,
  remainingVal,
  quotaDisplayMode = 'used',
  quotaResetTimeFormat = 'relative',
  paceInfo = null,
  resetTime,
  fallbackMetaText,
  showReserved,
  rawReservedPct,
  leaseCount,
  showExternal = false,
  rawExternalPct = 0,
  showSafetyReview = false,
  rawSafetyReviewPct = 0,
  cycleCostUsd = null,
  eqFullUsd = null,
  displayCurrency = 'auto',
  fxStatus = null,
  metaEl,
  resetEl = null,
  sepEl = null,
  pctEl = null,
  ringResetEl = null,
  ringPctEl = null,
  ringRightEl = null,
  ringFillEl = null,
  showResetTime = true,
  showPct = true,
  settings = null,
  trackEl,
  fillEl,
  fillSafetyEl = null,
  fillExternalEl = null,
  fillReservedEl,
  paceEl = null,
}) {
  const isRemaining = quotaDisplayMode === 'remaining';
  const effResetFormat = quotaResetTimeFormat === 'exact' ? 'exact' : 'relative';
  const remVal = Number.isFinite(Number(remainingVal))
    ? Math.max(0, Math.min(100, Number(remainingVal)))
    : Math.max(0, Math.min(100, 100 - usedVal));
  const numReserved = showReserved && hasData ? Number(rawReservedPct || 0) : 0;
  const rsvVal =
    Number.isFinite(numReserved) && numReserved >= 0.05 ? Math.min(usedVal, numReserved) : 0;
  const numSafety = showSafetyReview && hasData ? Number(rawSafetyReviewPct || 0) : 0;
  const safetyVal =
    Number.isFinite(numSafety) && numSafety >= 0.05
      ? Math.min(Math.max(0, usedVal - rsvVal), numSafety)
      : 0;
  const numExternal = showExternal && hasData ? Number(rawExternalPct || 0) : 0;
  const extVal =
    Number.isFinite(numExternal) && numExternal >= 0.05
      ? Math.min(Math.max(0, usedVal - rsvVal - safetyVal), numExternal)
      : 0;
  const selfUsedVal = Math.max(0, usedVal - rsvVal - safetyVal - extVal);
  const nowMs = Date.now();
  const resetStr = hasData ? formatCountdown(resetTime, nowMs, { format: effResetFormat }) : '';
  const altResetTip = hasData ? formatAlternateResetTime(resetTime, effResetFormat, nowMs) : '';

  patchClasses(trackEl, { 'is-remaining-mode': isRemaining });
  patchAttr(trackEl, 'title', null);
  patchAttr(metaEl, 'title', null);

  const pctNumStr = formatPctNumber(isRemaining ? remVal : usedVal);
  const fullMetaText = hasData
    ? isRemaining
      ? t('quota.remainingAndReset', { reset: resetStr, remaining: pctNumStr })
      : t('quota.usedAndLeft', { reset: resetStr, used: pctNumStr })
    : fallbackMetaText;
  const pctPartText = hasData
    ? isRemaining
      ? t('quota.pctRemainingShort', { pct: pctNumStr })
      : t('quota.pctUsedShort', { pct: pctNumStr })
    : '';

  if (resetEl && sepEl && pctEl) {
    if (!hasData) {
      patchAttr(metaEl, 'hidden', false);
      patchAttr(resetEl, 'hidden', false);
      patchAttr(sepEl, 'hidden', true);
      patchAttr(pctEl, 'hidden', true);
      patchText(resetEl, fallbackMetaText);
    } else {
      const hasResetVis = showResetTime && Boolean(resetStr);
      const hasPctVis = showPct && Boolean(pctPartText);
      patchAttr(metaEl, 'hidden', !hasResetVis && !hasPctVis);
      patchAttr(resetEl, 'hidden', !hasResetVis);
      patchAttr(sepEl, 'hidden', !(hasResetVis && hasPctVis));
      patchAttr(pctEl, 'hidden', !hasPctVis);
      if (hasResetVis && hasPctVis) {
        const sepIdx = fullMetaText.indexOf(' · ');
        if (sepIdx >= 0) {
          patchText(resetEl, fullMetaText.slice(0, sepIdx));
          patchText(sepEl, ' · ');
          patchText(pctEl, fullMetaText.slice(sepIdx + 3));
        } else {
          patchText(resetEl, resetStr);
          patchText(sepEl, ' · ');
          patchText(pctEl, pctPartText);
        }
      } else {
        patchText(resetEl, resetStr);
        patchText(pctEl, pctPartText);
      }
    }
  } else {
    patchText(metaEl, fullMetaText);
  }

  if (hasData && (altResetTip || paceInfo?.tipText)) {
    quotaHoverMetaMap.set(metaEl, {
      kind: 'meta',
      altResetTip,
      paceTip: paceInfo?.tipText || '',
      isOverPace: Boolean(paceInfo?.isOverPace),
    });
  } else {
    quotaHoverMetaMap.delete(metaEl);
  }

  let primaryFillPct = 0;
  const leases = Math.max(1, Number(leaseCount) || 1);
  if (hasData && (rsvVal > 0 || extVal > 0 || safetyVal > 0)) {
    if (isRemaining) {
      const primaryWidth = +Math.min(100, remVal).toFixed(2);
      primaryFillPct = primaryWidth;
      const rsvWidth =
        rsvVal > 0 ? +Math.min(Math.max(0, 100 - primaryWidth), rsvVal).toFixed(2) : 0;
      const safetyWidth =
        safetyVal > 0
          ? +Math.min(Math.max(0, 100 - primaryWidth - rsvWidth), safetyVal).toFixed(2)
          : 0;
      const extWidth =
        extVal > 0
          ? +Math.min(Math.max(0, 100 - primaryWidth - rsvWidth - safetyWidth), extVal).toFixed(2)
          : 0;
      patchStyleVar(fillEl, '--fill-w', `${primaryWidth}%`);
      patchClasses(fillEl, { 'is-active': primaryWidth > 0 });
      patchStyleVar(fillReservedEl, '--reserved-w', `${rsvWidth}%`);
      patchClasses(fillReservedEl, {
        'is-active': rsvWidth > 0,
        'has-sep': rsvWidth > 0 && primaryWidth > 0,
      });
      if (fillSafetyEl) {
        patchStyleVar(fillSafetyEl, '--safety-w', `${safetyWidth}%`);
        patchClasses(fillSafetyEl, {
          'is-active': safetyWidth > 0,
          'has-sep':
            safetyWidth > 0 &&
            primaryWidth + rsvWidth > 0 &&
            primaryWidth + rsvWidth + safetyWidth + extWidth >= 99.95,
        });
      }
      if (fillExternalEl) {
        patchStyleVar(fillExternalEl, '--external-w', `${extWidth}%`);
        patchClasses(fillExternalEl, {
          'is-active': extWidth > 0,
          'has-sep':
            extWidth > 0 &&
            (safetyWidth > 0 ||
              (primaryWidth + rsvWidth > 0 && primaryWidth + rsvWidth + extWidth >= 99.95)),
        });
      }
      if (primaryWidth > 0) {
        quotaHoverMetaMap.set(fillEl, {
          kind: 'segment',
          swatchCls: 'is-actual',
          label: t('quota.legendRemaining'),
          pct: remVal,
          cost: buildQuotaSegmentCost(remVal, { eqFullUsd }),
          displayCurrency,
          fxStatus,
        });
      } else {
        quotaHoverMetaMap.delete(fillEl);
      }
    } else {
      const primaryWidth = +Math.min(100, selfUsedVal).toFixed(2);
      const safetyWidth =
        safetyVal > 0 ? +Math.min(Math.max(0, 100 - primaryWidth), safetyVal).toFixed(2) : 0;
      primaryFillPct = primaryWidth + safetyWidth;
      const extWidth =
        extVal > 0
          ? +Math.min(Math.max(0, 100 - primaryWidth - safetyWidth), extVal).toFixed(2)
          : 0;
      const rsvWidth =
        rsvVal > 0
          ? +Math.min(Math.max(0, 100 - primaryWidth - safetyWidth - extWidth), rsvVal).toFixed(2)
          : 0;
      patchStyleVar(fillEl, '--fill-w', `${primaryWidth}%`);
      patchClasses(fillEl, { 'is-active': primaryWidth > 0 });
      if (fillSafetyEl) {
        patchStyleVar(fillSafetyEl, '--safety-w', `${safetyWidth}%`);
        patchClasses(fillSafetyEl, {
          'is-active': safetyWidth > 0,
          'has-sep': safetyWidth > 0 && primaryWidth > 0,
        });
      }
      if (fillExternalEl) {
        patchStyleVar(fillExternalEl, '--external-w', `${extWidth}%`);
        patchClasses(fillExternalEl, {
          'is-active': extWidth > 0,
          'has-sep': extWidth > 0 && primaryWidth + safetyWidth > 0,
        });
      }
      patchStyleVar(fillReservedEl, '--reserved-w', `${rsvWidth}%`);
      patchClasses(fillReservedEl, {
        'is-active': rsvWidth > 0,
        'has-sep': rsvWidth > 0 && primaryWidth + safetyWidth + extWidth > 0,
      });
      if (primaryWidth > 0) {
        quotaHoverMetaMap.set(fillEl, {
          kind: 'segment',
          swatchCls: 'is-actual',
          label: t('quota.legendActual'),
          pct: selfUsedVal,
          cost: buildQuotaSegmentCost(selfUsedVal, {
            cycleCostUsd,
            eqFullUsd,
            isActualUsed: true,
          }),
          displayCurrency,
          fxStatus,
        });
      } else {
        quotaHoverMetaMap.delete(fillEl);
      }
    }

    if (fillSafetyEl) {
      if (safetyVal > 0) {
        quotaHoverMetaMap.set(fillSafetyEl, {
          kind: 'segment',
          swatchCls: 'is-safety',
          label: t('quota.legendSafety'),
          pct: safetyVal,
          cost: buildQuotaSegmentCost(safetyVal, { eqFullUsd }),
          displayCurrency,
          fxStatus,
        });
      } else {
        quotaHoverMetaMap.delete(fillSafetyEl);
      }
    }
    if (fillExternalEl) {
      if (extVal > 0) {
        quotaHoverMetaMap.set(fillExternalEl, {
          kind: 'segment',
          swatchCls: 'is-external',
          label: t('quota.legendExternal'),
          pct: extVal,
          cost: buildQuotaSegmentCost(extVal, { eqFullUsd }),
          displayCurrency,
          fxStatus,
        });
      } else {
        quotaHoverMetaMap.delete(fillExternalEl);
      }
    }
    if (rsvVal > 0) {
      quotaHoverMetaMap.set(fillReservedEl, {
        kind: 'segment',
        swatchCls: 'is-reserved',
        label: t('quota.legendReserved'),
        pct: rsvVal,
        cost: buildQuotaSegmentCost(rsvVal, { eqFullUsd }),
        leases: leases >= 2 ? leases : 0,
        displayCurrency,
        fxStatus,
      });
    } else {
      quotaHoverMetaMap.delete(fillReservedEl);
    }
  } else {
    const barWidth = isRemaining
      ? hasData
        ? Math.min(100, remVal)
        : 0
      : Math.min(100, usedVal);
    primaryFillPct = barWidth;
    patchStyleVar(fillEl, '--fill-w', `${barWidth}%`);
    patchClasses(fillEl, { 'is-active': barWidth > 0 });
    if (hasData && barWidth > 0) {
      quotaHoverMetaMap.set(fillEl, {
        kind: 'segment',
        swatchCls: 'is-actual',
        label: isRemaining ? t('quota.legendRemaining') : t('quota.legendActual'),
        pct: isRemaining ? remVal : usedVal,
        cost: buildQuotaSegmentCost(isRemaining ? remVal : usedVal, {
          cycleCostUsd,
          eqFullUsd,
          isActualUsed: !isRemaining,
        }),
        displayCurrency,
        fxStatus,
      });
    } else {
      quotaHoverMetaMap.delete(fillEl);
    }
    if (fillSafetyEl) {
      patchStyleVar(fillSafetyEl, '--safety-w', '0%');
      patchClasses(fillSafetyEl, { 'is-active': false, 'has-sep': false });
      quotaHoverMetaMap.delete(fillSafetyEl);
    }
    if (fillExternalEl) {
      patchStyleVar(fillExternalEl, '--external-w', '0%');
      patchClasses(fillExternalEl, { 'is-active': false, 'has-sep': false });
      quotaHoverMetaMap.delete(fillExternalEl);
    }
    patchStyleVar(fillReservedEl, '--reserved-w', '0%');
    patchClasses(fillReservedEl, { 'is-active': false, 'has-sep': false });
    quotaHoverMetaMap.delete(fillReservedEl);
  }

  if (paceEl) {
    if (paceInfo && paceInfo.showMarker !== false) {
      const isOnFill =
        primaryFillPct >= 99.5 ||
        (primaryFillPct > 0 && paceInfo.markerPct <= primaryFillPct - 0.5);
      paceEl.hidden = false;
      patchAttr(paceEl, 'hidden', false);
      patchStyleVar(paceEl, '--pace-x', `${paceInfo.markerPct}%`);
      patchClasses(paceEl, {
        'is-on-fill': isOnFill,
        'is-over-pace': Boolean(paceInfo.isOverPace),
      });
    } else {
      paceEl.hidden = true;
      patchAttr(paceEl, 'hidden', true);
      patchClasses(paceEl, {
        'is-on-fill': false,
        'is-over-pace': false,
      });
    }
  }

  const stage = hasData ? resolveMetricStageStyle('quota', usedVal, settings) : null;
  const stageTone = stage?.toneClass || '';
  const customHex = stage?.customHex || '';
  patchClasses(fillEl, {
    'tone-good': stageTone === 'tone-good',
    'tone-info': stageTone === 'tone-info',
    'tone-warn': stageTone === 'tone-warn',
    'tone-danger': stageTone === 'tone-danger',
    'tone-accent': stageTone === 'tone-accent',
    'tone-violet': stageTone === 'tone-violet',
    'tone-rose': stageTone === 'tone-rose',
  });
  applyStageColorVars(fillEl, customHex);

  if (ringResetEl && ringPctEl && ringFillEl) {
    patchAttr(ringResetEl, 'hidden', !showResetTime || !hasData);
    patchText(ringResetEl, hasData ? resetStr : fallbackMetaText);
    patchAttr(ringRightEl, 'hidden', !showPct && !hasData);
    patchAttr(ringPctEl, 'hidden', !showPct);
    patchText(ringPctEl, hasData ? pctPartText : '--');
    const ringPctVal = isRemaining ? remVal : usedVal;
    const dashOffset = hasData
      ? +(QUOTA_RING_CIRC * (1 - Math.max(0, Math.min(100, ringPctVal)) / 100)).toFixed(2)
      : QUOTA_RING_CIRC;
    ringFillEl.setAttribute('stroke-dashoffset', String(dashOffset));
    const ringToneMap = {
      'tone-good': stageTone === 'tone-good',
      'tone-info': stageTone === 'tone-info',
      'tone-warn': stageTone === 'tone-warn',
      'tone-danger': stageTone === 'tone-danger',
      'tone-accent': stageTone === 'tone-accent',
      'tone-violet': stageTone === 'tone-violet',
      'tone-rose': stageTone === 'tone-rose',
    };
    patchClasses(ringPctEl, ringToneMap);
    patchClasses(ringFillEl, ringToneMap);
    applyStageColorVars(ringPctEl, customHex);
    applyStageColorVars(ringFillEl, customHex);
  }
}

/**
 * 同步单个配额池行的 5h 及每周窗口状态。
 */
export function syncPoolQuotaRow(refs, item, idx, rowEl) {
  const {
    key: poolKey,
    poolData,
    poolLabel,
    fallbackWeekly,
    isActivePool,
    isPending,
    showReserved,
    showExternal = false,
    quotaDisplayMode = 'used',
    quotaResetTimeFormat = 'relative',
    quotaPaceMarker = 'off',
    displayCurrency = 'auto',
    fxStatus = null,
    quotaCfg = null,
    settings = null,
  } = item;
  const isRingStyle = quotaCfg?.rowStyle === 'ring';
  const showUsage = quotaCfg?.showUsage !== false;
  const showResetTime = quotaCfg?.showResetTime !== false;
  const showPct = quotaCfg?.showPct !== false;
  const hiddenWinSet = new Set(Array.isArray(quotaCfg?.hiddenWindows) ? quotaCfg.hiddenWindows : []);

  refs.setPoolContext?.({ poolKey, poolLabel });
  patchClasses(rowEl, {
    'quota-pool-row': true,
    'has-divider': idx > 0,
    'is-ring-style': isRingStyle,
  });
  if (refs.poolTitleEl) {
    if (isRingStyle) {
      patchAttr(refs.poolTitleEl, 'hidden', false);
      patchText(refs.poolTitleEl, poolLabel);
      if (refs.poolTitleEl.parentNode !== rowEl) {
        rowEl.insertBefore(refs.poolTitleEl, rowEl.firstChild || null);
      }
    } else {
      patchAttr(refs.poolTitleEl, 'hidden', true);
      if (refs.poolTitleEl.parentNode === rowEl) {
        rowEl.removeChild(refs.poolTitleEl);
      }
    }
  }

  const has5h = poolData?.usedPct != null && poolData?.remainingPct != null;
  const used5hVal = has5h ? Number(poolData.usedPct) : 0;
  const rem5hVal = has5h ? Number(poolData.remainingPct) : 0;

  const useCustomWeekly = Boolean(isActivePool && fallbackWeekly?.isOfficial === false);
  const wkUsedRaw = useCustomWeekly
    ? fallbackWeekly?.usedPct
    : poolData?.weeklyUsedPct ?? (isActivePool ? fallbackWeekly?.usedPct : null);
  const wkRemRaw = useCustomWeekly
    ? fallbackWeekly?.remainingPct
    : poolData?.weeklyRemainingPct ?? (isActivePool ? fallbackWeekly?.remainingPct : null);
  const wkResetRaw = useCustomWeekly
    ? fallbackWeekly?.resetTime || poolData?.weeklyResetTime
    : poolData?.weeklyResetTime || (isActivePool ? fallbackWeekly?.resetTime : null);
  const hasWk = wkUsedRaw != null && wkRemRaw != null;
  const usedWkVal = hasWk ? Number(wkUsedRaw) : 0;
  const remWkVal = hasWk ? Number(wkRemRaw) : 0;

  const win5hId = `${poolKey}:5h`;
  const winWkId = `${poolKey}:weekly`;
  const hide5h = (!has5h && hasWk) || hiddenWinSet.has(win5hId);
  const hideWk = (!hasWk && has5h) || hiddenWinSet.has(winWkId);
  refs.row5h.hidden = hide5h;
  refs.row5h.style.display = hide5h ? 'none' : 'flex';
  refs.rowWk.hidden = hideWk;
  refs.rowWk.style.display = hideWk ? 'none' : 'flex';

  if (refs.head5h && refs.ringRow5h) {
    patchAttr(refs.head5h, 'hidden', isRingStyle);
    patchAttr(refs.track5h, 'hidden', isRingStyle);
    patchAttr(refs.ringRow5h, 'hidden', !isRingStyle);
    if (isRingStyle) {
      if (refs.ringRow5h.parentNode !== refs.row5h) refs.row5h.appendChild(refs.ringRow5h);
    } else if (refs.ringRow5h.parentNode === refs.row5h) {
      refs.row5h.removeChild(refs.ringRow5h);
    }
  }
  if (refs.headWk && refs.ringRowWk) {
    patchAttr(refs.headWk, 'hidden', isRingStyle);
    patchAttr(refs.trackWk, 'hidden', isRingStyle);
    patchAttr(refs.ringRowWk, 'hidden', !isRingStyle);
    if (isRingStyle) {
      if (refs.ringRowWk.parentNode !== refs.rowWk) refs.rowWk.appendChild(refs.ringRowWk);
    } else if (refs.ringRowWk.parentNode === refs.rowWk) {
      refs.rowWk.removeChild(refs.ringRowWk);
    }
  }

  const fallbackMetaText = isPending ? t('quota.loading') : t('quota.failed');
  const allowReserved = Boolean(showReserved && quotaCfg?.showReservedBar !== false && !isPending);
  const allowExternal = Boolean(showExternal && !isPending);
  const paceMode = normalizeQuotaPaceMarker(quotaPaceMarker);
  const isRemainingMode = quotaDisplayMode === 'remaining';
  const paceNowMs = Date.now();
  const rawPace5h =
    !isPending && (paceMode === 'all' || paceMode === 'overpace')
      ? computeQuotaPaceInfo({
          hasData: has5h,
          resetTime: poolData?.resetTime,
          windowMs: QUOTA_5H_WINDOW_MS,
          isRemaining: isRemainingMode,
          remVal: rem5hVal,
          usedVal: used5hVal,
          nowMs: paceNowMs,
        })
      : null;
  const pace5h = rawPace5h
    ? { ...rawPace5h, showMarker: paceMode === 'overpace' ? rawPace5h.isOverPace : true }
    : null;
  const rawPaceWk =
    !isPending && (paceMode === 'weekly' || paceMode === 'all' || paceMode === 'overpace')
      ? computeQuotaPaceInfo({
          hasData: hasWk,
          resetTime: wkResetRaw,
          windowMs: QUOTA_WEEKLY_WINDOW_MS,
          isRemaining: isRemainingMode,
          remVal: remWkVal,
          usedVal: usedWkVal,
          nowMs: paceNowMs,
        })
      : null;
  const paceWk = rawPaceWk
    ? { ...rawPaceWk, showMarker: paceMode === 'overpace' ? rawPaceWk.isOverPace : true }
    : null;

  const title5hText = `5h (${poolLabel})`;
  patchText(refs.title5h, title5hText);
  if (refs.ringTitle5h) patchText(refs.ringTitle5h, t('quota.ring5hTitle'));
  refs.setCtx5h?.({ poolKey, poolLabel, windowId: win5hId, title: title5hText });
  const c5h = poolData?.cycle5h;
  const est = poolData?.rateEstimate;
  if (showUsage && !isPending && has5h && c5h && (c5h.tokens != null || c5h.costUsd != null)) {
    const tok5h = formatTokens(c5h.tokens || 0);
    const cost5h = formatUsd(c5h.costUsd || 0);
    const calls5h = Number(c5h.calls || 0);
    const full5hRef = formatPoolFullCapRef(est?.eqFull5hUsd, est?.eqFull5hTokens);
    const baseTip5h = t('quota.cycle5hTitle', {
      pool: poolLabel,
      tok: tok5h,
      cost: cost5h,
      calls: calls5h,
    });
    refs.usage5h.hidden = false;
    patchText(refs.usage5h, `· ${tok5h} (${cost5h})`);
    if (refs.ringUsage5h) {
      patchAttr(refs.ringUsage5h, 'hidden', false);
      patchText(refs.ringUsage5h, `· ${tok5h} (${cost5h})`);
    }
    patchAttr(refs.left5h, 'title', null);
    quotaHoverMetaMap.set(refs.left5h, {
      kind: 'cycle',
      text: baseTip5h,
      fullRef: full5hRef ? t('quota.cycleFullSuffix', { full: full5hRef }) : '',
    });
  } else {
    refs.usage5h.hidden = true;
    patchText(refs.usage5h, '');
    if (refs.ringUsage5h) {
      patchAttr(refs.ringUsage5h, 'hidden', true);
      patchText(refs.ringUsage5h, '');
    }
    patchAttr(refs.left5h, 'title', null);
    quotaHoverMetaMap.delete(refs.left5h);
  }
  syncQuotaWindowMeter({
    hasData: has5h,
    usedVal: used5hVal,
    remainingVal: rem5hVal,
    quotaDisplayMode,
    quotaResetTimeFormat,
    paceInfo: pace5h,
    resetTime: poolData?.resetTime,
    fallbackMetaText,
    showReserved: allowReserved,
    rawReservedPct: poolData?.reservedPct,
    leaseCount: poolData?.reservedLeaseCount,
    showExternal: allowExternal,
    rawExternalPct: poolData?.externalUsedPct,
    showSafetyReview: !isPending,
    rawSafetyReviewPct: poolData?.safetyReviewUsedPct,
    cycleCostUsd: c5h?.costUsd ?? null,
    eqFullUsd: est?.eqFull5hUsd ?? null,
    displayCurrency,
    fxStatus,
    metaEl: refs.meta5h,
    resetEl: refs.reset5h,
    sepEl: refs.sep5h,
    pctEl: refs.pct5h,
    ringResetEl: refs.ringReset5h,
    ringPctEl: refs.ringPct5h,
    ringRightEl: refs.ringRight5h,
    ringFillEl: refs.ringFill5h,
    showResetTime,
    showPct,
    settings,
    trackEl: refs.track5h,
    fillEl: refs.fill5h,
    fillSafetyEl: refs.fillSafety5h,
    fillExternalEl: refs.fillExternal5h,
    fillReservedEl: refs.fillReserved5h,
    paceEl: refs.pace5h,
  });

  const customTitle =
    useCustomWeekly && fallbackWeekly?.title
      ? fallbackWeekly.title
      : t('quota.weeklyPool', { pool: poolLabel });
  patchText(refs.titleWk, customTitle);
  if (refs.ringTitleWk) patchText(refs.ringTitleWk, t('quota.ringWeeklyTitle'));
  refs.setCtxWk?.({ poolKey, poolLabel, windowId: winWkId, title: customTitle });
  const cWk = useCustomWeekly
    ? fallbackWeekly
    : poolData?.cycleWeekly || (isActivePool ? fallbackWeekly : null);
  if (showUsage && !isPending && hasWk && cWk && (cWk.tokens != null || cWk.costUsd != null)) {
    const tokWk = formatTokens(cWk.tokens || 0);
    const costWk = formatUsd(cWk.costUsd || 0);
    const callsWk = Number(cWk.calls || 0);
    const fullWkRef = !useCustomWeekly
      ? formatPoolFullCapRef(est?.eqFullWeeklyUsd, est?.eqFullWeeklyTokens)
      : '';
    const baseTipWk = useCustomWeekly
      ? t('quota.cycleWkCustomTitle', { tok: tokWk, cost: costWk, calls: callsWk })
      : t('quota.cycleWkPoolTitle', {
          pool: poolLabel,
          tok: tokWk,
          cost: costWk,
          calls: callsWk,
        });
    refs.usageWk.hidden = false;
    patchText(refs.usageWk, `· ${tokWk} (${costWk})`);
    if (refs.ringUsageWk) {
      patchAttr(refs.ringUsageWk, 'hidden', false);
      patchText(refs.ringUsageWk, `· ${tokWk} (${costWk})`);
    }
    patchAttr(refs.leftWk, 'title', null);
    quotaHoverMetaMap.set(refs.leftWk, {
      kind: 'cycle',
      text: baseTipWk,
      fullRef: fullWkRef ? t('quota.cycleFullSuffix', { full: fullWkRef }) : '',
    });
  } else {
    refs.usageWk.hidden = true;
    patchText(refs.usageWk, '');
    if (refs.ringUsageWk) {
      patchAttr(refs.ringUsageWk, 'hidden', true);
      patchText(refs.ringUsageWk, '');
    }
    patchAttr(refs.leftWk, 'title', null);
    quotaHoverMetaMap.delete(refs.leftWk);
  }
  syncQuotaWindowMeter({
    hasData: hasWk,
    usedVal: usedWkVal,
    remainingVal: remWkVal,
    quotaDisplayMode,
    quotaResetTimeFormat,
    paceInfo: paceWk,
    resetTime: wkResetRaw,
    fallbackMetaText,
    showReserved: allowReserved && !useCustomWeekly,
    rawReservedPct: poolData?.weeklyReservedPct,
    leaseCount: poolData?.weeklyReservedLeaseCount,
    showExternal: allowExternal && !useCustomWeekly,
    rawExternalPct: poolData?.weeklyExternalUsedPct,
    showSafetyReview: !isPending && !useCustomWeekly,
    rawSafetyReviewPct: poolData?.weeklySafetyReviewUsedPct,
    cycleCostUsd: cWk?.costUsd ?? null,
    eqFullUsd: !useCustomWeekly ? (est?.eqFullWeeklyUsd ?? null) : null,
    displayCurrency,
    fxStatus,
    metaEl: refs.metaWk,
    resetEl: refs.resetWk,
    sepEl: refs.sepWk,
    pctEl: refs.pctWk,
    ringResetEl: refs.ringResetWk,
    ringPctEl: refs.ringPctWk,
    ringRightEl: refs.ringRightWk,
    ringFillEl: refs.ringFillWk,
    showResetTime,
    showPct,
    settings,
    trackEl: refs.trackWk,
    fillEl: refs.fillWk,
    fillSafetyEl: refs.fillSafetyWk,
    fillExternalEl: refs.fillExternalWk,
    fillReservedEl: refs.fillReservedWk,
    paceEl: refs.paceWk,
  });
}

export function quotaPoolRowSig(item, idx) {
  const c5h = item.poolData?.cycle5h;
  const cWk = item.poolData?.cycleWeekly;
  const est = item.poolData?.rateEstimate;
  const fw = item.fallbackWeekly;
  const qCfg = item.quotaCfg || {};
  const qStageSig = JSON.stringify(item.settings?.metricStageRules?.quota || null);
  return `${getEffectiveLocale()}:${getEffectiveTokenUnitSig()}:${idx}:${item.poolLabel}:${item.isActivePool}:${Boolean(item.isPending)}:${Boolean(item.showReserved)}:${Boolean(item.showExternal)}:${item.quotaDisplayMode || 'used'}:${item.quotaResetTimeFormat || 'relative'}:${item.quotaPaceMarker || 'off'}:${qCfg.rowStyle || 'bar'}:${qCfg.showUsage !== false}:${qCfg.showResetTime !== false}:${qCfg.showPct !== false}:${qCfg.showReservedBar !== false}:${(qCfg.hiddenWindows || []).join(',')}:${qStageSig}:${item.displayCurrency || 'auto'}:${item.fxStatus?.source || ''}:${Number(item.fxStatus?.fetchedAtMs || 0)}:${item.minuteTick}:${item.poolData?.usedPct}:${item.poolData?.remainingPct}:${item.poolData?.reservedPct}:${item.poolData?.reservedLeaseCount}:${item.poolData?.externalUsedPct}:${item.poolData?.safetyReviewUsedPct}:${item.poolData?.resetTime}:${item.poolData?.weeklyUsedPct}:${item.poolData?.weeklyRemainingPct}:${item.poolData?.weeklyReservedPct}:${item.poolData?.weeklyReservedLeaseCount}:${item.poolData?.weeklyExternalUsedPct}:${item.poolData?.weeklySafetyReviewUsedPct}:${item.poolData?.weeklyResetTime}:${c5h?.tokens}:${c5h?.costUsd}:${c5h?.calls}:${cWk?.tokens}:${cWk?.costUsd}:${cWk?.calls}:${est?.eqFull5hUsd}:${est?.eqFull5hTokens}:${est?.eqFullWeeklyUsd}:${est?.eqFullWeeklyTokens}:${fw?.isOfficial}:${fw?.usedPct}:${fw?.remainingPct}:${fw?.resetTime}:${fw?.title}:${fw?.tokens}:${fw?.costUsd}:${fw?.calls}`;
}

export function buildExternalChannelItems(
  quotas,
  { showUsage = true, displayCurrency = 'auto', fxStatus = null } = {}
) {
  const rawList = Array.isArray(quotas?.externalChannels) ? quotas.externalChannels : [];
  if (rawList.length === 0) return [];
  const effCurrency = normalizeDisplayCurrency(displayCurrency);
  return rawList.map((ch) => {
    const channelKey = String(ch?.channelKey || 'external_custom');
    const label =
      channelKey === 'gemini_api'
        ? t('quota.extChannelGeminiApi')
        : channelKey === 'vertex_ai'
          ? t('quota.extChannelVertexAi')
          : t('quota.extChannelCustom');
    const sources = Array.isArray(ch?.sources) ? ch.sources.filter(Boolean) : [];
    const models = Array.isArray(ch?.models) ? ch.models.filter(Boolean) : [];
    const subTag =
      channelKey === 'gemini_api'
        ? ch?.keySuffix
          ? `···${String(ch.keySuffix)}`
          : ''
        : channelKey === 'vertex_ai'
          ? ch?.isAdc
            ? 'ADC'
            : sources[0] || ''
          : sources.length > 1
            ? `${sources[0]} +${sources.length - 1}`
            : sources[0] || '';
    const tot = ch?.total || ch?.cycleWeekly || {};
    const hasActivity = Boolean(ch?.hasActivity || Number(tot.calls || 0) > 0);
    const tokTotal = formatTokens(tot.tokens || 0);
    const costNum = Number(tot.costUsd || 0);
    const summaryText = hasActivity
      ? showUsage && costNum > 0
        ? t('quota.extChannelTotalCost', { tok: tokTotal, cost: formatUsd(costNum) })
        : t('quota.extChannelTotalOnly', { tok: tokTotal })
      : t('quota.extChannelActiveIdle');
    return {
      key: channelKey,
      channelKey,
      label,
      subText: subTag ? `· ${subTag}` : '',
      runtimeActive: Boolean(ch?.runtimeActive),
      hasActivity,
      summaryText,
      models,
      sources,
      total: tot,
      displayCurrency: effCurrency,
      fxStatus,
    };
  });
}

export function externalChannelRowSig(item, idx) {
  const tot = item.total || {};
  return `${getEffectiveLocale()}:${getEffectiveTokenUnitSig()}:${idx}:${item.channelKey}:${item.label}:${item.subText}:${Boolean(item.runtimeActive)}:${Boolean(item.hasActivity)}:${item.summaryText}:${tot.tokens || 0}:${tot.costUsd || 0}:${tot.calls || 0}:${(item.models || []).join(',')}:${item.displayCurrency || 'auto'}:${item.fxStatus?.source || ''}`;
}

function createExternalChannelRow(hoverHandlers = null) {
  const titleEl = h('span', { className: 'quota-win-title quota-ext-title' });
  const subEl = h('span', { className: 'quota-win-usage quota-ext-sub', hidden: true });
  subEl.hidden = true;
  const leftEl = h('span', { className: 'quota-win-left' }, [titleEl, subEl]);
  const rightEl = h('span', { className: 'panel-meta quota-win-meta quota-ext-right text-mono' });
  const rowEl = h('div', { className: 'panel-header quota-win-head quota-ext-channel-row' }, [
    leftEl,
    rightEl,
  ]);
  bindQuotaHoverTarget(rowEl, hoverHandlers);
  return {
    el: rowEl,
    refs: {
      rowEl,
      titleEl,
      subEl,
      rightEl,
      hasRichHover: Boolean(hoverHandlers),
    },
  };
}

function syncExternalChannelRow(refs, item) {
  patchAttr(refs.rowEl, 'data-channel', item.channelKey);
  patchText(refs.titleEl, item.label);
  const hasSub = Boolean(item.subText);
  refs.subEl.hidden = !hasSub;
  patchAttr(refs.subEl, 'hidden', !hasSub);
  patchText(refs.subEl, item.subText || '');
  patchClasses(refs.rightEl, { 'is-idle': !item.hasActivity });
  patchText(refs.rightEl, item.summaryText);

  const tot = item.total || {};
  const lineTotal = t('quota.extChannelTipTotal', {
    tok: formatTokens(tot.tokens || 0),
    cost: formatUsd(tot.costUsd || 0),
    calls: Number(tot.calls || 0),
  });
  const modelsLine = Array.isArray(item.models) && item.models.length > 0 ? item.models.join(' · ') : '';
  if (refs.hasRichHover) {
    patchAttr(refs.rowEl, 'title', null);
    quotaHoverMetaMap.set(refs.rowEl, {
      kind: 'extChannel',
      lineTotal,
      modelsLine,
    });
  } else {
    quotaHoverMetaMap.delete(refs.rowEl);
    patchAttr(
      refs.rowEl,
      'title',
      [lineTotal, modelsLine, t('quota.extChannelTipNote')].filter(Boolean).join('\n')
    );
  }
}

/**
 * 格式化可用额度面板右上角的账号订阅徽章（区分 Ultra 5x / 20x，并对 Pro / Free 去重）。
 *
 * @param {object|null|undefined} account
 * @returns {string}
 */
export function formatAccountTierBadge(account) {
  const tierName = String(account?.tierName || '').trim() || 'Google AI';
  const tierId = String(account?.tierId || '').trim().toLowerCase();
  const explicitMult = String(account?.tierMultiplier || '').trim();
  const inferredMult =
    explicitMult ||
    (/(?:^|[-_\s])5x(?:$|[-_\s])|ultra[-_]?lite/i.test(`${tierId} ${tierName}`)
      ? '5x'
      : /(?:^|[-_\s])20x(?:$|[-_\s])/i.test(`${tierId} ${tierName}`) || tierId === 'g1-ultra-tier'
        ? '20x'
        : '');
  const rawPlan = String(account?.planName || '').trim();
  const isUltra = /\bultra\b/i.test(tierName) || /ultra/i.test(tierId);

  if (isUltra) {
    if (inferredMult) {
      const hasMultInTier = new RegExp(`(?:^|\\s|·)${inferredMult}(?:$|\\s)`, 'i').test(tierName);
      return hasMultInTier ? tierName : `${tierName} · ${inferredMult}`;
    }
    if (rawPlan && !/^(?:pro|ultra)$/i.test(rawPlan)) {
      return `${tierName} · ${rawPlan}`;
    }
    return tierName;
  }

  if (!rawPlan) return tierName;
  const escapedPlan = rawPlan.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(?:^|\\s|·)${escapedPlan}(?:$|\\s)`, 'i').test(tierName)) {
    return tierName;
  }
  return `${tierName} · ${rawPlan}`;
}

/**
 * 对账号邮箱或名称做轻量隐私脱敏（如 `sjee80343@gmail.com` -> `sj***43@gmail.com`），
 * 兼顾多账号辨识度及截图分享隐私安全。
 *
 * @param {string|null|undefined} raw
 * @returns {string}
 */
export function maskAccountLabel(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  const atIdx = str.indexOf('@');
  if (atIdx > 0 && atIdx < str.length - 1) {
    const local = str.slice(0, atIdx);
    const domain = str.slice(atIdx);
    const chars = Array.from(local);
    if (chars.length <= 1) return `*${domain}`;
    if (chars.length === 2) return `${chars[0]}*${domain}`;
    if (chars.length <= 4) return `${chars[0]}***${chars[chars.length - 1]}${domain}`;
    return `${chars.slice(0, 2).join('')}***${chars.slice(-2).join('')}${domain}`;
  }
  const chars = Array.from(str);
  if (chars.length <= 1) return '*';
  if (chars.length === 2) return `${chars[0]}*`;
  if (chars.length <= 4) return `${chars[0]}***${chars[chars.length - 1]}`;
  return `${chars.slice(0, 2).join('')}***${chars[chars.length - 1]}`;
}

function formatRateEqUsd(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return '--';
  if (num >= 10) return `$${Math.round(num)}`;
  return `$${Number(num.toFixed(1))}`;
}

function formatPoolFullCapRef(eqUsd, eqTok) {
  const usdNum = Number(eqUsd);
  if (!Number.isFinite(usdNum) || usdNum <= 0) return '';
  const usdStr = formatRateEqUsd(usdNum);
  const tokNum = Number(eqTok);
  if (Number.isFinite(tokNum) && tokNum > 0) {
    return `${usdStr} (${formatTokens(tokNum)})`;
  }
  return usdStr;
}

function formatRatePerUsdValue(rate) {
  const num = Number(rate);
  if (!Number.isFinite(num) || num <= 0) return '--';
  return String(Number(num.toFixed(2)));
}

function formatRateMultiplier(mult) {
  const num = Number(mult);
  if (!Number.isFinite(num) || num <= 0) return '';
  return `${Number(num.toFixed(1))}x`;
}

function createRateModelCard({
  name,
  isMutedName = false,
  isFallback = false,
  multiplier = null,
  rate5hPctPerUsd = null,
  rateWeeklyPctPerUsd = null,
  eqFull5hUsd = null,
  eqFullWeeklyUsd = null,
  eqFull5hTokens = null,
  eqFullWeeklyTokens = null,
  samples = 0,
  source = null,
  isPreliminary = false,
}) {
  const leftNodes = [
    h('span', {
      className: `quota-rate-model-name${isMutedName ? ' is-muted' : ''}`,
      text: name,
    }),
  ];
  const multText = formatRateMultiplier(multiplier);
  if (multText) {
    leftNodes.push(
      h('span', {
        className: `quota-rate-mult-badge${Number(multiplier) >= 1.5 ? ' is-high' : ''}`,
        text: multText,
      })
    );
  }

  const has5hRate = rate5hPctPerUsd != null;
  const primaryRate = has5hRate ? rate5hPctPerUsd : rateWeeklyPctPerUsd;
  const subParts = [];
  if (primaryRate != null) {
    subParts.push(
      t('quota.ratePopPerUsd', {
        win: has5hRate ? '5h' : t('quota.weeklyShort'),
        rate: formatRatePerUsdValue(primaryRate),
      })
    );
  }
  if (isPreliminary) {
    subParts.push(
      source === 'anchor_slope' ? t('quota.ratePopPrelimSlope') : t('quota.ratePopPrelimCycle')
    );
  } else if (Number(samples) > 0) {
    subParts.push(t('quota.ratePopSamples', { n: Number(samples) }));
  }

  const eqCells = [];
  if (eqFull5hUsd != null) {
    const cell5hChildren = [
      h('span', { className: 'quota-rate-eq-k', text: t('quota.ratePopEq5hLabel') }),
      h('span', {
        className: 'quota-rate-eq-v text-mono',
        text: `≈ ${formatRateEqUsd(eqFull5hUsd)}`,
      }),
    ];
    if (Number.isFinite(Number(eqFull5hTokens)) && Number(eqFull5hTokens) > 0) {
      cell5hChildren.push(
        h('span', {
          className: 'quota-rate-eq-tok text-mono',
          text: `· ${formatTokens(Number(eqFull5hTokens))}`,
        })
      );
    }
    eqCells.push(h('div', { className: 'quota-rate-eq-cell' }, cell5hChildren));
  }
  if (eqFullWeeklyUsd != null) {
    const cellWkChildren = [
      h('span', { className: 'quota-rate-eq-k', text: t('quota.ratePopEqWkLabel') }),
      h('span', {
        className: 'quota-rate-eq-v text-mono',
        text: `≈ ${formatRateEqUsd(eqFullWeeklyUsd)}`,
      }),
    ];
    if (Number.isFinite(Number(eqFullWeeklyTokens)) && Number(eqFullWeeklyTokens) > 0) {
      cellWkChildren.push(
        h('span', {
          className: 'quota-rate-eq-tok text-mono',
          text: `· ${formatTokens(Number(eqFullWeeklyTokens))}`,
        })
      );
    }
    eqCells.push(h('div', { className: 'quota-rate-eq-cell' }, cellWkChildren));
  }

  const cardChildren = [
    h('div', { className: 'quota-rate-row-top' }, [
      h('div', { className: 'quota-rate-model-left' }, leftNodes),
      ...(subParts.length > 0
        ? [h('span', { className: 'quota-rate-meta text-mono', text: subParts.join(' · ') })]
        : []),
    ]),
  ];
  if (eqCells.length > 0) {
    cardChildren.push(
      h(
        'div',
        { className: `quota-rate-eq-grid${eqCells.length === 1 ? ' is-single' : ''}` },
        eqCells
      )
    );
  }

  return h('div', { className: `quota-rate-model-row${isFallback ? ' is-fallback' : ''}` }, cardChildren);
}

function buildRatePopoverSig(data) {
  const locale = getEffectiveLocale();
  const acct = String(data?.account?.email || data?.account?.name || '').trim();
  const allowExternal = data?.settings?.detectExternalQuotaUsage === true;
  const pools = Array.isArray(data?.quotas?.pools) ? data.quotas.pools : [];
  const poolSig = pools
    .map((p) => `${p.poolKey || ''}:${p.poolLabel || ''}:${JSON.stringify(p.rateEstimate || null)}`)
    .join('|');
  return `${locale}|${acct}|${allowExternal ? 1 : 0}|${poolSig}`;
}

export const QuotaPoolsWidget = defineComponent({
  name: 'QuotaPoolsWidget',
  setup({ props, onCleanup }) {
    const compactHover = Boolean(props.compactHover);
    const widgetMode = props.mode === 'hover' || compactHover ? 'hover' : 'overview';
    const preview = Boolean(props.preview);
    const previewEditable = Boolean(props.previewEditable);
    const hoverInteractive = Boolean(props.hoverInteractive);
    const enableRichHover = !compactHover || preview || hoverInteractive;
    let filterPoolFamily = String(props.filterPoolFamily || '').toLowerCase();
    let lastUpdateArgs = null;
    const onClickSubElement =
      typeof props.onClickSubElement === 'function' ? props.onClickSubElement : null;
    const onRestoreSubElement =
      typeof props.onRestoreSubElement === 'function' ? props.onRestoreSubElement : null;

    function bindSubEditable(el, partKey, extra = {}) {
      if (!previewEditable || !onClickSubElement || !el) return;
      patchClasses(el, { 'is-canvas-sub-editable': true });
      patchAttr(el, 'data-sub-part', partKey);
      el.addEventListener?.('pointerdown', (e) => e?.stopPropagation?.());
      el.addEventListener?.('click', (e) => {
        e?.stopPropagation?.();
        onClickSubElement(partKey, el, extra);
      });
    }

    const titleIconEl = createSvgIcon('pulse', { size: 13 });
    const titleTextEl = h('span', { text: t('module.quotas') });
    bindSubEditable(titleTextEl, 'title');

    const tierBadge = h('span', { className: 'panel-meta', text: 'Google AI' });
    bindSubEditable(tierBadge, 'tierBadge');

    const ratePopTitleEl = h('span', {
      className: 'quota-rate-pop-title',
      text: t('quota.ratePopTitle'),
    });
    const ratePopAccountEl = h('span', {
      className: 'quota-rate-pop-account',
      text: t('quota.ratePopAccountCurrent'),
    });
    const ratePopBodyEl = h('div', { className: 'quota-rate-pop-body' });
    const ratePopScrollbar = CustomScrollbar({
      contentEl: ratePopBodyEl,
      className: 'quota-rate-scroll-host is-compact-scroll',
    });
    const ratePopoverEl = h(
      'div',
      {
        className: 'quota-rate-popover',
        role: 'tooltip',
        hidden: true,
      },
      [
        h('div', { className: 'quota-rate-pop-head' }, [ratePopTitleEl, ratePopAccountEl]),
        ratePopScrollbar.el,
      ]
    );
    ratePopoverEl.hidden = true;

    let ratePopOpen = false;
    let ratePopCloseTimer = null;
    let lastRatePopSig = '';

    const cancelRatePopClose = () => {
      if (ratePopCloseTimer) {
        clearTimeout(ratePopCloseTimer);
        ratePopCloseTimer = null;
      }
    };

    const setRatePopOpen = (open) => {
      const next = Boolean(open);
      ratePopOpen = next;
      ratePopoverEl.hidden = !next;
      patchAttr(ratePopoverEl, 'hidden', !next);
      patchAttr(rateHelpBtn, 'aria-expanded', next ? 'true' : 'false');
      patchClasses(rateHelpBtn, { 'is-open': next });
      if (next) {
        ratePopScrollbar.refresh({ sync: true });
        ratePopScrollbar.refresh();
      }
    };

    const openRatePop = () => {
      cancelRatePopClose();
      if (!ratePopOpen) setRatePopOpen(true);
    };

    const scheduleRatePopClose = () => {
      cancelRatePopClose();
      ratePopCloseTimer = setTimeout(() => {
        ratePopCloseTimer = null;
        setRatePopOpen(false);
      }, 130);
    };

    const rateHelpBtn = h(
      'button',
      {
        type: 'button',
        className: 'quota-rate-help-btn',
        'aria-label': t('quota.rateHelpAria'),
        'aria-haspopup': 'true',
        'aria-expanded': 'false',
        onMouseenter: openRatePop,
        onMouseleave: scheduleRatePopClose,
        onFocus: openRatePop,
        onBlur: scheduleRatePopClose,
        onClick: (ev) => {
          ev?.stopPropagation?.();
          if (previewEditable && onClickSubElement) {
            setRatePopOpen(false);
            onClickSubElement('rateHelp', rateHelpBtn, {});
            return;
          }
          cancelRatePopClose();
          setRatePopOpen(!ratePopOpen);
        },
        onKeydown: (ev) => {
          if (ev?.key === 'Escape' && ratePopOpen) {
            ev.stopPropagation?.();
            cancelRatePopClose();
            setRatePopOpen(false);
          }
        },
      },
      [createSvgIcon('help-circle', { size: 13 })]
    );

    ratePopoverEl.addEventListener?.('mouseenter', openRatePop);
    ratePopoverEl.addEventListener?.('mouseleave', scheduleRatePopClose);
    onCleanup?.(() => {
      cancelRatePopClose();
      ratePopScrollbar.destroy();
    });

    function syncRatePopoverContent(data) {
      const sig = buildRatePopoverSig(data);
      if (sig === lastRatePopSig) return;
      lastRatePopSig = sig;

      patchText(ratePopTitleEl, t('quota.ratePopTitle'));
      patchAttr(rateHelpBtn, 'aria-label', t('quota.rateHelpAria'));

      const acctMasked = maskAccountLabel(data?.account?.email || data?.account?.name || '');
      patchText(
        ratePopAccountEl,
        acctMasked
          ? t('quota.ratePopAccountScope', { account: acctMasked })
          : t('quota.ratePopAccountCurrent')
      );
      patchAttr(ratePopAccountEl, 'title', acctMasked || null);

      while (ratePopBodyEl.firstChild) {
        ratePopBodyEl.removeChild(ratePopBodyEl.firstChild);
      }

      const rawPools = Array.isArray(data?.quotas?.pools) ? data.quotas.pools : [];
      const allowExternal = data?.settings?.detectExternalQuotaUsage === true;
      const populatedGroups = [];

      for (const p of rawPools) {
        const est = p?.rateEstimate;
        if (!est || typeof est !== 'object') continue;
        const models = Array.isArray(est.models) ? est.models : [];
        const hasPoolFallback =
          models.length === 0 &&
          (Number.isFinite(est.rate5hPctPerUsd) || Number.isFinite(est.rateWeeklyPctPerUsd));
        const ext =
          allowExternal && est.externalUsage && est.externalUsage.detected
            ? est.externalUsage
            : null;
        if (models.length === 0 && !hasPoolFallback && !ext) continue;

        const poolLabel = p.poolLabel || p.family || p.poolKey || 'Pool';
        const fallbackPrimaryIs5h = est.rate5hPctPerUsd != null;
        const anyModelHasWeekly = models.some((m) => m?.eqFullWeeklyUsd != null);
        const needsWeeklyFallbackRow =
          models.length > 0 &&
          !anyModelHasWeekly &&
          Number.isFinite(est.rateWeeklyPctPerUsd) &&
          est.eqFullWeeklyUsd != null;
        const rows =
          models.length > 0
            ? [
                ...models.map((item) =>
                  createRateModelCard({
                    name: item.model,
                    multiplier: item.multiplier,
                    rate5hPctPerUsd: item.rate5hPctPerUsd,
                    rateWeeklyPctPerUsd: item.rateWeeklyPctPerUsd,
                    eqFull5hUsd: item.eqFull5hUsd,
                    eqFullWeeklyUsd: item.eqFullWeeklyUsd,
                    eqFull5hTokens: item.eqFull5hTokens,
                    eqFullWeeklyTokens: item.eqFullWeeklyTokens,
                    samples: item.samples,
                  })
                ),
                ...(needsWeeklyFallbackRow
                  ? [
                      createRateModelCard({
                        name: t('quota.ratePopPoolFallback'),
                        isMutedName: true,
                        isFallback: true,
                        rateWeeklyPctPerUsd: est.rateWeeklyPctPerUsd,
                        eqFullWeeklyUsd: est.eqFullWeeklyUsd,
                        eqFullWeeklyTokens: est.eqFullWeeklyTokens,
                        samples: Number(est.samplesWeekly) || 0,
                        source: est.sourceWeekly || null,
                        isPreliminary: Boolean(est.isPreliminaryWeekly),
                      }),
                    ]
                  : []),
              ]
            : hasPoolFallback
              ? [
                  createRateModelCard({
                    name: t('quota.ratePopPoolFallback'),
                    isMutedName: true,
                    isFallback: true,
                    rate5hPctPerUsd: est.rate5hPctPerUsd,
                    rateWeeklyPctPerUsd: est.rateWeeklyPctPerUsd,
                    eqFull5hUsd: est.eqFull5hUsd,
                    eqFullWeeklyUsd: est.eqFullWeeklyUsd,
                    eqFull5hTokens: est.eqFull5hTokens,
                    eqFullWeeklyTokens: est.eqFullWeeklyTokens,
                    samples: Math.max(Number(est.samples5h) || 0, Number(est.samplesWeekly) || 0),
                    source: fallbackPrimaryIs5h ? est.source5h || null : est.sourceWeekly || null,
                    isPreliminary: fallbackPrimaryIs5h
                      ? Boolean(est.isPreliminary5h)
                      : Boolean(est.isPreliminaryWeekly),
                  }),
                ]
              : [];

        const headChildren = [h('div', { className: 'quota-rate-pool-label', text: poolLabel })];
        if (ext?.activeRecently) {
          headChildren.push(
            h('span', {
              className: 'quota-rate-shared-badge',
              text: t('quota.ratePopSharedBadge'),
              title: t('quota.ratePopSharedBadgeTip'),
            })
          );
        }

        const groupChildren = [h('div', { className: 'quota-rate-pool-head' }, headChildren)];
        if (rows.length > 0) {
          groupChildren.push(h('div', { className: 'quota-rate-model-list' }, rows));
        } else {
          groupChildren.push(
            h('div', { className: 'quota-rate-pop-empty', text: t('quota.ratePopEmpty') })
          );
        }
        if (ext) {
          const hasExtAmount =
            Number(ext.used5hPct) >= 0.1 || Number(ext.usedWeeklyPct) >= 0.1;
          const extText = hasExtAmount
            ? t('quota.ratePopExternalDetail')
            : t('quota.ratePopExternalBaseline');
          groupChildren.push(
            h('div', {
              className: `quota-rate-ext-banner${ext.activeRecently ? ' is-active' : ''}`,
              text: extText,
            })
          );
        }

        populatedGroups.push(h('div', { className: 'quota-rate-pool-group' }, groupChildren));
      }

      if (populatedGroups.length === 0) {
        ratePopBodyEl.appendChild(
          h('div', { className: 'quota-rate-pop-empty', text: t('quota.ratePopEmpty') })
        );
      } else {
        for (const grp of populatedGroups) {
          ratePopBodyEl.appendChild(grp);
        }
      }
      if (ratePopOpen) {
        ratePopScrollbar.refresh();
      }
    }

    const poolsListEl = h(
      'div',
      compactHover
        ? { className: 'wm-hover-quota-pools' }
        : { className: 'quota-pools-list' }
    );
    const extChannelsListEl = h('div', { className: 'quota-ext-channels', hidden: true });
    extChannelsListEl.hidden = true;

    let quotaPanel = null;
    const hoverPopover = enableRichHover
      ? createHoverPopover({
          getHostEl: () => quotaPanel,
          className: 'quota-hover-popover',
          onCleanup,
        })
      : null;

    const showQuotaHoverForEl = (targetEl, ev = null) => {
      if (!hoverPopover || !targetEl) return;
      const meta = quotaHoverMetaMap.get(targetEl);
      const nodes = buildQuotaHoverContent(meta);
      if (!nodes) {
        hoverPopover.hide();
        return;
      }
      const isSeg = meta.kind === 'segment';
      const pointerX = isSeg && Number.isFinite(Number(ev?.clientX)) ? Number(ev.clientX) : null;
      hoverPopover.show({
        anchorEl: targetEl,
        contentNodes: nodes,
        interactive: false,
        pointerX,
        preferAbove: true,
        align: meta.kind === 'meta' ? 'right' : meta.kind === 'cycle' ? 'left' : 'center',
        gap: 6,
      });
    };

    const rowHoverHandlers = hoverPopover
      ? {
          onEnter: (targetEl, ev) => showQuotaHoverForEl(targetEl, ev),
          onMove: (targetEl, ev) => {
            if (!hoverPopover.isOpen() || hoverPopover.getAnchorEl() !== targetEl) return;
            const meta = quotaHoverMetaMap.get(targetEl);
            if (meta?.kind === 'segment' && Number.isFinite(Number(ev?.clientX))) {
              hoverPopover.reposition(Number(ev.clientX));
            }
          },
          onLeave: (targetEl) => {
            if (hoverPopover.getAnchorEl() === targetEl) {
              hoverPopover.hide();
            }
          },
        }
      : null;

    const editHandlers =
      previewEditable && onClickSubElement
        ? { onClickSub: (partKey, anchorEl, extra) => onClickSubElement(partKey, anchorEl, extra) }
        : null;
    const createRowBound = () => createPoolQuotaRow(rowHoverHandlers, editHandlers);
    const createExtRowBound = () => createExternalChannelRow(rowHoverHandlers);

    if (compactHover) {
      patchKeyedList(poolsListEl, buildQuotaPoolItems(null, 0, { isPending: true }), {
        keyFn: (item) => item.key,
        sigFn: quotaPoolRowSig,
        createRow: createRowBound,
        updateRow: syncPoolQuotaRow,
      });
    }

    const legendActualTextEl = h('span', { text: t('quota.legendActual') });
    const legendSafetyTextEl = h('span', { text: t('quota.legendSafety') });
    const legendExternalTextEl = h('span', { text: t('quota.legendExternal') });
    const legendReservedTextEl = h('span', { text: t('quota.legendReserved') });
    const legendActualItemEl = h('span', { className: 'quota-legend-item is-actual-item' }, [
      h('span', { className: 'quota-legend-line is-actual', 'aria-hidden': 'true' }),
      legendActualTextEl,
    ]);
    const legendSafetyItemEl = h(
      'span',
      { className: 'quota-legend-item is-safety-item', hidden: true },
      [
        h('span', { className: 'quota-legend-line is-safety', 'aria-hidden': 'true' }),
        legendSafetyTextEl,
      ]
    );
    legendSafetyItemEl.hidden = true;
    const legendExternalItemEl = h(
      'span',
      { className: 'quota-legend-item is-external-item', hidden: true },
      [
        h('span', { className: 'quota-legend-line is-external', 'aria-hidden': 'true' }),
        legendExternalTextEl,
      ]
    );
    legendExternalItemEl.hidden = true;
    const legendReservedItemEl = h(
      'span',
      { className: 'quota-legend-item is-reserved-item' },
      [
        h('span', { className: 'quota-legend-line is-reserved', 'aria-hidden': 'true' }),
        legendReservedTextEl,
      ]
    );
    bindSubEditable(legendActualItemEl, 'legendItem', { legendKey: 'actual' });
    bindSubEditable(legendSafetyItemEl, 'legendItem', { legendKey: 'safety' });
    bindSubEditable(legendExternalItemEl, 'legendItem', { legendKey: 'external' });
    bindSubEditable(legendReservedItemEl, 'legendItem', { legendKey: 'reserved' });
    if (previewEditable) {
      patchClasses(rateHelpBtn, { 'is-canvas-sub-editable': true });
      patchAttr(rateHelpBtn, 'data-sub-part', 'rateHelp');
      rateHelpBtn.addEventListener?.('pointerdown', (e) => e?.stopPropagation?.());
    }

    const reserveLegendEl = h(
      'div',
      { className: 'quota-reserve-legend', hidden: true },
      [legendActualItemEl, legendSafetyItemEl, legendExternalItemEl, legendReservedItemEl]
    );

    const panelTitleEl = h('span', { className: 'panel-title' }, [
      titleIconEl,
      titleTextEl,
      rateHelpBtn,
    ]);
    const panelHeaderEl = h('div', { className: 'panel-header' }, [panelTitleEl, tierBadge]);
    const restoreBarEl = previewEditable
      ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
      : null;

    const quotaPanelChildren = [
      panelHeaderEl,
      poolsListEl,
      extChannelsListEl,
      reserveLegendEl,
      ratePopoverEl,
    ];
    if (restoreBarEl) {
      quotaPanelChildren.push(restoreBarEl);
    }
    if (hoverPopover) {
      quotaPanelChildren.push(hoverPopover.el);
    }
    quotaPanel = h('section', { className: 'panel quota-panel' }, quotaPanelChildren);

    syncRatePopoverContent(null);

    function matchesPoolFilter(item, familyFilter) {
      if (!familyFilter) return true;
      const hay = `${item.key || ''} ${item.poolLabel || ''} ${item.poolData?.family || ''}`.toLowerCase();
      if (familyFilter === 'claude') return /claude|gpt|3p|oss|third/.test(hay);
      if (familyFilter === 'argon') return /argon/.test(hay);
      if (familyFilter === 'gemini') return /gemini/.test(hay) && !/argon/.test(hay);
      return true;
    }

    function update({ data, minuteTick } = {}) {
      lastUpdateArgs = { data, minuteTick };
      const quotaCfg = resolveEffectiveModuleConfigs(widgetMode, data?.settings).quotas;
      const quotaDisplayMode = data?.settings?.quotaDisplayMode === 'remaining' ? 'remaining' : 'used';
      const quotaResetTimeFormat =
        data?.settings?.quotaResetTimeFormat === 'exact' ? 'exact' : 'relative';
      const quotaPaceMarker = normalizeQuotaPaceMarker(data?.settings?.quotaPaceMarker);
      const displayCurrency = normalizeDisplayCurrency(data?.settings?.displayCurrency);
      const fxStatus = data?.fxStatus || null;
      const isRingStyle = quotaCfg.rowStyle === 'ring';
      const hiddenWinSet = new Set(Array.isArray(quotaCfg.hiddenWindows) ? quotaCfg.hiddenWindows : []);
      const hiddenLegendSet = new Set(
        Array.isArray(quotaCfg.hiddenLegendItems) ? quotaCfg.hiddenLegendItems : []
      );

      const showHeader = quotaCfg.showHeader !== false;
      const showTitle = showHeader && quotaCfg.showTitle !== false;
      const showRateHelp = showHeader && quotaCfg.showRateHelp !== false;
      const showTierBadge = showHeader && quotaCfg.showTierBadge !== false;
      patchAttr(titleIconEl, 'hidden', !showTitle);
      patchAttr(titleTextEl, 'hidden', !showTitle);
      patchAttr(rateHelpBtn, 'hidden', !showRateHelp);
      patchAttr(panelTitleEl, 'hidden', !showTitle && !showRateHelp);
      patchAttr(tierBadge, 'hidden', !showTierBadge);
      patchAttr(panelHeaderEl, 'hidden', !showHeader || (!showTitle && !showRateHelp && !showTierBadge));
      patchClasses(quotaPanel, { 'is-headerless': !showHeader, 'is-ring-style': isRingStyle });

      patchText(titleTextEl, t('module.quotas'));
      patchText(
        legendActualTextEl,
        quotaDisplayMode === 'remaining' ? t('quota.legendRemaining') : t('quota.legendActual')
      );
      patchText(legendSafetyTextEl, t('quota.legendSafety'));
      patchText(legendExternalTextEl, t('quota.legendExternal'));
      patchText(legendReservedTextEl, t('quota.legendReserved'));
      syncRatePopoverContent(data);
      if (!data) {
        hoverPopover?.hide();
        extChannelsListEl.hidden = true;
        patchAttr(extChannelsListEl, 'hidden', true);
        patchKeyedList(extChannelsListEl, [], {
          keyFn: (it) => it.key,
          sigFn: externalChannelRowSig,
          createRow: createExtRowBound,
          updateRow: syncExternalChannelRow,
        });
        reserveLegendEl.hidden = true;
        patchAttr(reserveLegendEl, 'hidden', true);
        legendSafetyItemEl.hidden = true;
        patchAttr(legendSafetyItemEl, 'hidden', true);
        legendExternalItemEl.hidden = true;
        patchAttr(legendExternalItemEl, 'hidden', true);
        if (compactHover) {
          patchKeyedList(poolsListEl, buildQuotaPoolItems(null, 0, { isPending: true }), {
            keyFn: (item) => item.key,
            sigFn: quotaPoolRowSig,
            createRow: createRowBound,
            updateRow: syncPoolQuotaRow,
          });
        }
        return;
      }

      const quotas = data.quotas || {};
      const showReserved =
        data.settings?.experimentalQuotaReservation !== false && quotaCfg.showReservedBar !== false;
      const showExternal = data.settings?.detectExternalQuotaUsage === true;
      const effTick = Number.isFinite(minuteTick) ? minuteTick : Math.floor(Date.now() / 30000);
      const allPoolItems = buildQuotaPoolItems(quotas, effTick, {
        showReserved,
        showExternal,
        quotaDisplayMode,
        quotaResetTimeFormat,
        quotaPaceMarker,
        displayCurrency,
        fxStatus,
      }).map((item) => ({
        ...item,
        quotaCfg,
        settings: data.settings,
      }));
      const poolItems = allPoolItems.filter((item) => {
        if (!matchesPoolFilter(item, filterPoolFamily)) return false;
        if (hiddenWinSet.has(item.key)) return false;
        const hide5h = hiddenWinSet.has(`${item.key}:5h`);
        const hideWk = hiddenWinSet.has(`${item.key}:weekly`);
        if (hide5h && hideWk) return false;
        return true;
      });
      const hasSafety = poolItems.some((item) => {
        if (item.isPending) return false;
        const pd = item.poolData;
        const has5hSafety = pd?.usedPct != null && Number(pd?.safetyReviewUsedPct || 0) >= 0.05;
        const useCustomWk = Boolean(item.isActivePool && item.fallbackWeekly?.isOfficial === false);
        const hasWkSafety =
          !useCustomWk &&
          pd?.weeklyUsedPct != null &&
          Number(pd?.weeklySafetyReviewUsedPct || 0) >= 0.05;
        return has5hSafety || hasWkSafety;
      });
      const hasExternal =
        showExternal &&
        poolItems.some((item) => {
          if (item.isPending) return false;
          const pd = item.poolData;
          const has5hExt = pd?.usedPct != null && Number(pd?.externalUsedPct || 0) >= 0.05;
          const useCustomWk = Boolean(item.isActivePool && item.fallbackWeekly?.isOfficial === false);
          const hasWkExt =
            !useCustomWk &&
            pd?.weeklyUsedPct != null &&
            Number(pd?.weeklyExternalUsedPct || 0) >= 0.05;
          return has5hExt || hasWkExt;
        });
      const showActualLegend = !hiddenLegendSet.has('actual');
      const showSafetyLegend = hasSafety && !hiddenLegendSet.has('safety');
      const showExternalLegend = hasExternal && !hiddenLegendSet.has('external');
      const showReservedLegend = showReserved && !hiddenLegendSet.has('reserved');
      const anyLegendItem =
        showActualLegend || showSafetyLegend || showExternalLegend || showReservedLegend;
      const showLegend =
        !isRingStyle &&
        quotaCfg.showLegend !== false &&
        (showReserved || hasExternal || hasSafety) &&
        anyLegendItem;
      reserveLegendEl.hidden = !showLegend;
      patchAttr(reserveLegendEl, 'hidden', !showLegend);
      legendActualItemEl.hidden = !showActualLegend;
      patchAttr(legendActualItemEl, 'hidden', !showActualLegend);
      legendSafetyItemEl.hidden = !showSafetyLegend;
      patchAttr(legendSafetyItemEl, 'hidden', !showSafetyLegend);
      legendExternalItemEl.hidden = !showExternalLegend;
      patchAttr(legendExternalItemEl, 'hidden', !showExternalLegend);
      legendReservedItemEl.hidden = !showReservedLegend;
      patchAttr(legendReservedItemEl, 'hidden', !showReservedLegend);
      patchText(tierBadge, formatAccountTierBadge(data.account));
      patchKeyedList(poolsListEl, poolItems, {
        keyFn: (item) => item.key,
        sigFn: quotaPoolRowSig,
        createRow: createRowBound,
        updateRow: syncPoolQuotaRow,
      });
      const extChannelItems = filterPoolFamily
        ? []
        : buildExternalChannelItems(quotas, {
            showUsage: quotaCfg.showUsage !== false,
            displayCurrency,
            fxStatus,
          });
      const showExtChannels = extChannelItems.length > 0;
      extChannelsListEl.hidden = !showExtChannels;
      patchAttr(extChannelsListEl, 'hidden', !showExtChannels);
      patchKeyedList(extChannelsListEl, extChannelItems, {
        keyFn: (it) => it.key,
        sigFn: externalChannelRowSig,
        createRow: createExtRowBound,
        updateRow: syncExternalChannelRow,
      });
      if (hoverPopover?.isOpen()) {
        const activeAnchor = hoverPopover.getAnchorEl();
        if (activeAnchor) {
          showQuotaHoverForEl(activeAnchor);
        }
      }

      if (restoreBarEl && onRestoreSubElement) {
        const restoreItems = [];
        if (quotaCfg.showHeader === false) {
          restoreItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
        } else {
          if (quotaCfg.showTitle === false) {
            restoreItems.push({ key: 'showTitle', label: t('settings.str.subTitle') });
          }
          if (quotaCfg.showRateHelp === false) {
            restoreItems.push({ key: 'showRateHelp', label: t('settings.str.quotaRateHelp') });
          }
          if (quotaCfg.showTierBadge === false) {
            restoreItems.push({ key: 'showTierBadge', label: t('settings.str.quotaTierBadge') });
          }
        }
        if (quotaCfg.showUsage === false) {
          restoreItems.push({ key: 'showUsage', label: t('settings.str.quotaUsage') });
        }
        if (quotaCfg.showResetTime === false) {
          restoreItems.push({ key: 'showResetTime', label: t('settings.str.quotaResetTime') });
        }
        if (quotaCfg.showPct === false) {
          restoreItems.push({ key: 'showPct', label: t('settings.str.quotaPct') });
        }
        if (quotaCfg.showReservedBar === false) {
          restoreItems.push({ key: 'showReservedBar', label: t('settings.str.quotaShowReservedBar') });
        }
        if (!isRingStyle && quotaCfg.showLegend === false) {
          restoreItems.push({ key: 'showLegend', label: t('settings.str.quotaShowLegend') });
        }
        const lgLabelMap = {
          actual: t('quota.legendActual'),
          safety: t('quota.legendSafety'),
          external: t('quota.legendExternal'),
          reserved: t('quota.legendReserved'),
        };
        for (const lgKey of hiddenLegendSet) {
          restoreItems.push({
            key: `lg:${lgKey}`,
            restoreKey: 'legendItem',
            extra: { legendKey: lgKey },
            label: lgLabelMap[lgKey] || lgKey,
          });
        }
        for (const winId of hiddenWinSet) {
          restoreItems.push({
            key: `win:${winId}`,
            restoreKey: 'window',
            extra: { windowId: winId },
            label: winId,
          });
        }
        patchAttr(restoreBarEl, 'hidden', restoreItems.length === 0);
        patchKeyedList(restoreBarEl, restoreItems, {
          keyFn: (it) => it.key,
          sigFn: (it) => `${it.key}:${it.label}`,
          createRow: () => {
            const txt = h('span');
            const rowRefs = { btn: null, txt, item: null };
            const btn = h(
              'button',
              {
                type: 'button',
                className: 'canvas-sub-restore-chip',
                onClick: (e) => {
                  e?.stopPropagation?.();
                  if (rowRefs.item) {
                    onRestoreSubElement(
                      rowRefs.item.restoreKey || rowRefs.item.key,
                      rowRefs.item.extra || {}
                    );
                  }
                },
              },
              [createSvgIcon('plus', { size: 10 }), txt]
            );
            rowRefs.btn = btn;
            return { el: btn, refs: rowRefs };
          },
          updateRow: (refs, it) => {
            refs.item = it;
            patchText(refs.txt, it.label);
          },
        });
      }
    }

    function setFilterPoolFamily(nextFamily) {
      filterPoolFamily = String(nextFamily || '').toLowerCase();
      if (lastUpdateArgs) update(lastUpdateArgs);
    }

    return {
      el: quotaPanel,
      refs: {
        update,
        setFilterPoolFamily,
        poolsListEl,
        extChannelsListEl,
        rateHelpBtn,
        ratePopoverEl,
        ...(hoverPopover ? { hoverPopoverEl: hoverPopover.el } : {}),
      },
    };
  },
});
