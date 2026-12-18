/**
 * @fileoverview 当前会话步骤级线性走势图。
 */

import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import {
  POPOVER_WIDTH_SETTLED_EVENT,
  findWidthMorphingPopover,
  resolvePopoverMorphWidthDelta,
} from '../../core/geometry.js';
import { formatMetric, formatSpeedMetric, formatTokens, formatUsd, getEffectiveTokenUnitSig } from '../../core/formatters.js';
import { formatStepAnomalyInlineSummary, speedReasonText } from '../../domain/stepDiagnostics.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import { buildModelDisplaySettingsSig } from '../../../shared/settings-normalization.mjs';
import { SVG_NS } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { MODEL_COLOR_VARS, buildSplinePath, computeStepTickIndices, downsampleStepPointsForPlot, evalStepSplineYAtX, formatChartMetricCompact, formatChartMetricValue, formatStepAxisTag, getStepModelGroupKey } from './stepChartMath.js';
import { createCubicCurveMorphController, createMultiSeriesCurveMorphController, createReadyClassArmer, pointsToNormalizedCubicSegs } from './chartMotion.js';
import { createFloatingChartTooltipController } from './chartTooltip.js';

let sessionChartUid = 0;

/**
 * 创建会话全模型线性走势图（支持 `totalTokens` | `context` | `tps` | `ttft` | `cost`，全宽 1:1 贴边对齐）。
 */
export function createSessionLineChart() {
  const DEFAULT_VIEW_W = 460;
  const VIEW_H = 106;
  const TOP_Y = 18;
  const BOTTOM_Y = 94;
  const SPAN_Y = BOTTOM_Y - TOP_Y;

  let viewW = DEFAULT_VIEW_W;

  function resolvePlotBounds(w) {
    const leftX = 1;
    const rightX = Math.max(leftX + 20, w - 1);
    return { leftX, rightX, spanX: rightX - leftX };
  }

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${viewW} ${VIEW_H}`);
  svg.setAttribute('class', 'sstep-svg');
  svg.setAttribute('aria-hidden', 'true');

  const gradId = `sstep-line-grad-${++sessionChartUid}`;
  const defs = document.createElementNS(SVG_NS, 'defs');
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.setAttribute('id', gradId);
  grad.setAttribute('x1', '0');
  grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '0');
  grad.setAttribute('y2', '1');
  const stop1 = document.createElementNS(SVG_NS, 'stop');
  stop1.setAttribute('offset', '0%');
  stop1.setAttribute('stop-color', 'var(--ctx-cached)');
  stop1.setAttribute('stop-opacity', '0.28');
  const stop2 = document.createElementNS(SVG_NS, 'stop');
  stop2.setAttribute('offset', '100%');
  stop2.setAttribute('stop-color', 'var(--ctx-cached)');
  stop2.setAttribute('stop-opacity', '0.0');
  grad.appendChild(stop1);
  grad.appendChild(stop2);
  defs.appendChild(grad);
  svg.appendChild(defs);

  const gridGroup = document.createElementNS(SVG_NS, 'g');
  gridGroup.setAttribute('class', 'trend-grid');
  const gridLines = [];
  for (const y of [TOP_Y, Math.round((TOP_Y + BOTTOM_Y) / 2), BOTTOM_Y]) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', '0');
    line.setAttribute('y1', String(y));
    line.setAttribute('x2', String(viewW));
    line.setAttribute('y2', String(y));
    gridGroup.appendChild(line);
    gridLines.push(line);
  }
  svg.appendChild(gridGroup);

  const areaPath = document.createElementNS(SVG_NS, 'path');
  areaPath.setAttribute('fill', `url(#${gradId})`);
  svg.appendChild(areaPath);

  const multiAreaGroup = document.createElementNS(SVG_NS, 'g');
  multiAreaGroup.setAttribute('class', 'sstep-multi-area-group');
  svg.appendChild(multiAreaGroup);

  const linePath = document.createElementNS(SVG_NS, 'path');
  linePath.setAttribute('class', 'trend-line');
  linePath.setAttribute('fill', 'none');
  svg.appendChild(linePath);

  const multiLineGroup = document.createElementNS(SVG_NS, 'g');
  multiLineGroup.setAttribute('class', 'sstep-multi-line-group');
  svg.appendChild(multiLineGroup);

  const dotsGroup = document.createElementNS(SVG_NS, 'g');
  svg.appendChild(dotsGroup);

  const anomalyDotsGroup = document.createElementNS(SVG_NS, 'g');
  anomalyDotsGroup.setAttribute('class', 'sstep-anomaly-dots');
  svg.appendChild(anomalyDotsGroup);

  const hoverLine = document.createElementNS(SVG_NS, 'line');
  hoverLine.setAttribute('class', 'trend-hover-line');
  hoverLine.setAttribute('y1', '10');
  hoverLine.setAttribute('y2', String(BOTTOM_Y));
  hoverLine.setAttribute('hidden', 'true');
  svg.appendChild(hoverLine);

  const hoverDot = document.createElementNS(SVG_NS, 'circle');
  hoverDot.setAttribute('r', '3.4');
  hoverDot.setAttribute('class', 'trend-hover-dot');
  hoverDot.setAttribute('hidden', 'true');
  svg.appendChild(hoverDot);

  const emptyHintEl = h('div', {
    className: 'sstep-empty-hint text-muted',
    text: t('chart.step.empty'),
    hidden: true,
  });

  const peakPill = h('span', { className: 'trend-peak-pill text-mono', hidden: true });

  const tipHeadLeft = h('span', { className: 'trend-tip-time text-mono' });
  const tipHeadRight = h('span', { className: 'trend-tip-calls text-mono' });
  const tipMainLeft = h('strong', { className: 'trend-tip-tokens text-mono' });
  const tipMainRight = h('span', { className: 'trend-tip-cost text-mono' });
  const tipInLabelEl = h('span', { className: 'trend-tip-stat-label', text: t('cons.legInput') });
  const tipInValEl = h('span', { className: 'trend-tip-stat-val text-mono' });
  const tipCacheLabelEl = h('span', { className: 'trend-tip-stat-label', text: t('cons.legCache') });
  const tipCacheValEl = h('span', { className: 'trend-tip-stat-val text-mono' });
  const tipOutLabelEl = h('span', { className: 'trend-tip-stat-label', text: t('cons.legOutput') });
  const tipOutValEl = h('span', { className: 'trend-tip-stat-val text-mono' });
  const tipIoGrid = h('div', { className: 'trend-tip-sub is-grid', hidden: true }, [
    h('div', { className: 'trend-tip-stat' }, [tipInLabelEl, tipInValEl]),
    h('div', { className: 'trend-tip-stat' }, [tipCacheLabelEl, tipCacheValEl]),
    h('div', { className: 'trend-tip-stat' }, [tipOutLabelEl, tipOutValEl]),
  ]);
  const tipSub = h('div', { className: 'trend-tip-sub text-mono', hidden: true });
  const tipAnomaly = h('div', { className: 'trend-tip-anomaly text-mono', hidden: true });
  const tooltipEl = h('div', { className: 'trend-tooltip', hidden: true }, [
    h('div', { className: 'trend-tip-head' }, [tipHeadLeft, tipHeadRight]),
    h('div', { className: 'trend-tip-main' }, [tipMainLeft, tipMainRight]),
    tipIoGrid,
    tipSub,
    tipAnomaly,
  ]);

  const xAxisEl = h('div', { className: 'trend-x-axis' });
  const modelLegendEl = h('div', { className: 'sstep-model-legend', hidden: true });
  const plotStage = h('div', { className: 'sstep-plot-stage' }, [
    peakPill,
    emptyHintEl,
    svg,
  ]);
  const rootEl = h('div', { className: 'sstep-chart-wrap' }, [
    plotStage,
    xAxisEl,
    modelLegendEl,
    tooltipEl,
  ]);

  let currentPoints = [];
  let currentMaxVal = 0;
  let currentMetric = 'totalTokens';
  let hoveredIdx = -1;
  let lastPointer = null;
  let tickElsByIdx = new Map();
  let lastSig = '';
  let lastDataPreSig = '';
  let lastLegendDataSig = '';
  let cachedPrepared = null;
  let lastRenderedViewW = 0;
  let lastSummaryBadge = '';
  let lastUpdateParams = null;
  let cachedPlotSvgRect = null;
  let lastLineMode = '';
  let lastSingleLineKey = '';
  let morphPopoverEl = null;
  let morphPendingResize = false;
  const multiSeriesNodesByKey = new Map();
  const anomalyDotElsByKey = new Map();

  const singleCurveMorphCtrl = createCubicCurveMorphController();
  const multiCurveMorphCtrl = createMultiSeriesCurveMorphController();
  const peakReadyArmer = createReadyClassArmer(peakPill, 'is-ready');
  const lineTooltipCtrl = createFloatingChartTooltipController({
    containerEl: rootEl,
    tooltipEl,
    defaultTipWidth: 212,
    defaultTipHeight: 86,
    defaultViewWidth: DEFAULT_VIEW_W,
    defaultViewHeight: VIEW_H,
  });

  function invalidatePlotSvgRect() {
    cachedPlotSvgRect = null;
    lineTooltipCtrl.invalidateRects();
  }

  function syncViewWidth({ preferTargetMorphWidth = false } = {}) {
    const rawMeasured = Math.round(
      plotStage.clientWidth ||
        svg.clientWidth ||
        plotStage.getBoundingClientRect?.()?.width ||
        0
    );
    let measured = rawMeasured;
    if (preferTargetMorphWidth && rawMeasured >= 160) {
      const delta = resolvePopoverMorphWidthDelta(plotStage);
      if (delta !== 0) {
        measured = Math.max(160, Math.round(rawMeasured + delta));
      }
    }
    if (measured >= 160 && measured !== viewW) {
      viewW = measured;
      svg.setAttribute('viewBox', `0 0 ${viewW} ${VIEW_H}`);
      for (const line of gridLines) {
        line.setAttribute('x1', '0');
        line.setAttribute('x2', String(viewW));
      }
      return true;
    }
    return false;
  }

  function clearMorphStretch() {
    if (svg.hasAttribute('preserveAspectRatio')) {
      svg.removeAttribute('preserveAspectRatio');
    }
    if (morphPopoverEl) {
      morphPopoverEl.removeEventListener?.(POPOVER_WIDTH_SETTLED_EVENT, onPopoverWidthSettled);
      morphPopoverEl = null;
    }
    morphPendingResize = false;
  }

  function onPopoverWidthSettled() {
    const hadPending = morphPendingResize;
    clearMorphStretch();
    invalidatePlotSvgRect();
    const widthChanged = syncViewWidth();
    if ((widthChanged || hadPending) && cachedPrepared && lastRenderedViewW !== viewW) {
      renderProjectedFromPrepared(cachedPrepared, { skipMorph: true });
    } else if (widthChanged && lastUpdateParams) {
      lastSig = '';
      lastDataPreSig = '';
      update({ ...lastUpdateParams, _skipMorph: true });
    }
  }

  function bindPopoverWidthMorph(popEl) {
    if (!popEl) return;
    if (morphPopoverEl !== popEl) {
      if (morphPopoverEl) {
        morphPopoverEl.removeEventListener?.(POPOVER_WIDTH_SETTLED_EVENT, onPopoverWidthSettled);
      }
      morphPopoverEl = popEl;
      popEl.addEventListener?.(POPOVER_WIDTH_SETTLED_EVENT, onPopoverWidthSettled);
    }
    patchAttr(svg, 'preserveAspectRatio', 'none');
  }

  function ensurePointTooltipFields(pt) {
    if (pt._tipReady) return;
    pt._tipReady = true;
    const st = pt.st;
    const metric = pt._metric;
    let secondaryRight = '';
    let subDetail = '';
    let ioParts = null;

    if (metric === 'totalTokens') {
      secondaryRight = t('chart.step.stepAdd', { tokens: formatTokens(pt._stepTotalTok) });
      ioParts = {
        inTok: formatTokens(pt._inTok),
        cacheTok: formatTokens(pt._cacheTok),
        outTok: formatTokens(pt._outTok),
      };
      subDetail = t('chart.step.ioSplit', ioParts);
    } else if (metric === 'context') {
      if (pt._hasPrevCtx) {
        const sign = pt._ctxDelta >= 0 ? '+' : '-';
        secondaryRight = `${sign}${formatTokens(Math.abs(pt._ctxDelta))}`;
      } else {
        secondaryRight = t('chart.step.cacheShort', { pct: Number(st.cacheHitPct ?? 0) });
      }
      subDetail = st.isCompactionStep
        ? t('chart.step.compactionCheckpoint')
        : t('chart.step.cacheHitOut', {
            pct: Number(st.cacheHitPct ?? 0),
            outTok: formatTokens(pt._outTok),
          });
    } else if (metric === 'tps') {
      secondaryRight = Number.isFinite(st.ttftSec)
        ? t('chart.step.ttftShort', { sec: formatMetric(st.ttftSec, '') })
        : '';
      subDetail = pt.valid
        ? t('chart.step.outAndCtx', {
            outTok: formatTokens(pt._outTok),
            ctxTok: formatTokens(pt._ctxTok),
          })
        : speedReasonText(st.selectedSpeedReason) ||
          (st.isCompactionStep ? t('chart.step.compactionStep') : t('chart.step.noSpeedSample'));
    } else if (metric === 'ttft') {
      secondaryRight = Number.isFinite(st.tokPerSec) ? formatSpeedMetric(st.tokPerSec, ' tok/s') : '';
      subDetail = pt.valid
        ? t('chart.step.ctxAndCache', {
            ctxTok: formatTokens(pt._ctxTok),
            pct: Number(st.cacheHitPct ?? 0),
          })
        : st.isCompactionStep
          ? t('chart.step.compactionStep')
          : t('chart.step.noTtftSample');
    } else if (metric === 'cost') {
      secondaryRight = t('chart.step.cumCost', {
        cost: formatUsd(pt._shownCumCost, {
          precise: pt._shownCumCost > 0 && pt._shownCumCost < 0.1,
        }),
      });
      subDetail = t('chart.step.cacheAndStepTok', {
        pct: Number(st.cacheHitPct ?? 0),
        tokens: formatTokens(pt._stepTotalTok),
      });
    }

    pt.secondaryRight = secondaryRight;
    pt.subDetail = subDetail;
    pt.ioParts = ioParts;
  }

  function showHoverAt(idx, pointer = null, { forceRefresh = false } = {}) {
    if (idx < 0 || idx >= currentPoints.length) {
      clearHover();
      return;
    }
    const wasHidden = tooltipEl.hasAttribute('hidden');
    const changedIdx = forceRefresh || wasHidden || idx !== hoveredIdx;
    hoveredIdx = idx;
    if (pointer) {
      lastPointer = pointer;
    }
    const pt = currentPoints[idx];
    ensurePointTooltipFields(pt);
    const hasIoParts = Boolean(pt.ioParts);

    if (changedIdx) {
      patchAttr(hoverLine, 'hidden', false);
      patchAttr(hoverLine, 'x1', pt.x.toFixed(1));
      patchAttr(hoverLine, 'x2', pt.x.toFixed(1));

      patchAttr(hoverDot, 'hidden', false);
      patchAttr(hoverDot, 'cx', pt.x.toFixed(1));
      patchAttr(hoverDot, 'cy', pt.y.toFixed(1));
      const hoverAccent = pt.anomalySummary
        ? pt.anomalySeverity === 'danger'
          ? 'var(--metric-danger)'
          : 'var(--metric-warn)'
        : pt.hoverColor || 'var(--ctx-cached)';
      patchStyleVar(hoverDot, '--hover-dot-color', hoverAccent);

      patchAttr(peakPill, 'hidden', true);

      patchText(tipHeadLeft, pt.stepTag);
      patchText(tipHeadRight, pt.modelText);
      patchText(
        tipMainLeft,
        pt.valid ? formatChartMetricValue(currentMetric, pt.value) : t('chart.step.excluded')
      );
      patchText(tipMainRight, pt.secondaryRight || '');
      patchAttr(tipIoGrid, 'hidden', !hasIoParts);
      if (hasIoParts) {
        patchText(tipInLabelEl, t('cons.legInput'));
        patchText(tipCacheLabelEl, t('cons.legCache'));
        patchText(tipOutLabelEl, t('cons.legOutput'));
        patchText(tipInValEl, pt.ioParts.inTok);
        patchText(tipCacheValEl, pt.ioParts.cacheTok);
        patchText(tipOutValEl, pt.ioParts.outTok);
      }
      patchAttr(tipSub, 'hidden', hasIoParts || !pt.subDetail);
      if (!hasIoParts && pt.subDetail) {
        patchText(tipSub, pt.subDetail);
      }
      patchAttr(tipAnomaly, 'hidden', !pt.anomalySummary);
      if (pt.anomalySummary) {
        patchText(tipAnomaly, pt.anomalySummary);
        patchClasses(tipAnomaly, { 'is-danger': pt.anomalySeverity === 'danger' });
      }

      for (const [tIdx, el] of tickElsByIdx.entries()) {
        patchClasses(el, { 'is-hovered': tIdx === idx });
      }
    }

    const wrapRect = lineTooltipCtrl.getWrapRect();
    const wrapW =
      wrapRect && wrapRect.width > 0
        ? wrapRect.width
        : Number(rootEl.clientWidth || viewW || DEFAULT_VIEW_W);
    const fallbackX = (pt.x / Math.max(1, viewW)) * wrapW;
    const fallbackY = pt.y + 4;
    lineTooltipCtrl.show({
      fallbackX,
      fallbackY,
      pointer: pointer || lastPointer,
      trackedDots: [hoverDot],
      viewWidth: viewW,
      viewHeight: VIEW_H,
      sizeKey: `${hasIoParts ? 'io' : pt.subDetail ? 'sub' : 'min'}:${pt.anomalySummary ? 'a' : '0'}`,
    });
  }

  function clearHover() {
    hoveredIdx = -1;
    lastPointer = null;
    lineTooltipCtrl.hide();
    patchAttr(hoverLine, 'hidden', true);
    patchAttr(hoverDot, 'hidden', true);
    patchClasses(hoverDot, { 'is-tracking': false });
    if (currentMaxVal > 0 && currentPoints.some((p) => p.valid)) {
      patchAttr(peakPill, 'hidden', false);
    }
    for (const el of tickElsByIdx.values()) {
      patchClasses(el, { 'is-hovered': false });
    }
  }

  plotStage.addEventListener('mousemove', (e) => {
    if (!currentPoints.length) return;
    if (!cachedPlotSvgRect) {
      cachedPlotSvgRect = svg.getBoundingClientRect();
    }
    const rect = cachedPlotSvgRect;
    if (!rect || rect.width <= 0) {
      cachedPlotSvgRect = null;
      return;
    }
    const relX = ((e.clientX - rect.left) / rect.width) * viewW;
    const { leftX, spanX } = resolvePlotBounds(viewW);
    const ratio = (relX - leftX) / Math.max(1, spanX);
    const idx = Math.max(
      0,
      Math.min(currentPoints.length - 1, Math.round(ratio * (currentPoints.length - 1)))
    );
    const pointer =
      Number.isFinite(Number(e?.clientX)) && Number.isFinite(Number(e?.clientY))
        ? { clientX: Number(e.clientX), clientY: Number(e.clientY) }
        : null;
    showHoverAt(idx, pointer);
  });
  plotStage.addEventListener('mouseleave', () => {
    invalidatePlotSvgRect();
    clearHover();
  });

  let resizeObs = null;
  let onWinResize = null;
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => {
      invalidatePlotSvgRect();
      const morphPop = findWidthMorphingPopover(plotStage);
      if (morphPop) {
        bindPopoverWidthMorph(morphPop);
        morphPendingResize = true;
        return;
      }
      if (syncViewWidth()) {
        if (cachedPrepared) {
          renderProjectedFromPrepared(cachedPrepared, { skipMorph: true });
        } else if (lastUpdateParams) {
          lastSig = '';
          lastDataPreSig = '';
          update({ ...lastUpdateParams, _skipMorph: true });
        }
      }
    });
    resizeObs.observe(plotStage);
  } else if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    onWinResize = () => {
      const morphPop = findWidthMorphingPopover(plotStage);
      if (morphPop) {
        bindPopoverWidthMorph(morphPop);
        morphPendingResize = true;
        return;
      }
      if (syncViewWidth()) {
        if (cachedPrepared) {
          renderProjectedFromPrepared(cachedPrepared, { skipMorph: true });
        } else if (lastUpdateParams) {
          lastSig = '';
          update({ ...lastUpdateParams, _skipMorph: true });
        }
      }
    };
    window.addEventListener('resize', onWinResize);
  }

  function destroy() {
    clearMorphStretch();
    singleCurveMorphCtrl.cancel();
    multiCurveMorphCtrl.cancel();
    peakReadyArmer.cancel();
    lineTooltipCtrl.destroy();
    resizeObs?.disconnect();
    resizeObs = null;
    cachedPrepared = null;
    if (onWinResize && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onWinResize);
      onWinResize = null;
    }
  }

  /**
   * @param {{
   *   steps: Array<object>,
   *   modelGroupKey?: string,
   *   modelGroupKeys?: string[]|null,
   *   modelColorByGroup?: Map<string, string>|null,
   *   metric: 'totalTokens'|'context'|'tps'|'ttft'|'cost',
   *   showAgentPrefix?: boolean,
   *   displaySettings?: object,
   * }} params
   * @returns {{ summaryBadge: string }}
   */
  function update({
    steps = [],
    modelGroupKey = '__all__',
    modelGroupKeys = null,
    modelColorByGroup = null,
    metric = 'totalTokens',
    showAgentPrefix = false,
    displaySettings = {},
    _skipMorph = false,
  } = {}) {
    lastUpdateParams = {
      steps,
      modelGroupKey,
      modelGroupKeys,
      modelColorByGroup,
      metric,
      showAgentPrefix,
      displaySettings,
    };
    currentMetric = metric;
    const morphPop = findWidthMorphingPopover(plotStage);
    if (morphPop) {
      bindPopoverWidthMorph(morphPop);
    } else {
      clearMorphStretch();
    }
    syncViewWidth({ preferTargetMorphWidth: Boolean(morphPop) });

    const accentColor = 'var(--ctx-cached)';
    patchAttr(stop1, 'stop-color', accentColor);
    patchAttr(stop2, 'stop-color', accentColor);
    patchStyleVar(rootEl, '--sstep-accent', accentColor);

    const rawKeys =
      Array.isArray(modelGroupKeys) && modelGroupKeys.length > 0
        ? modelGroupKeys
        : [modelGroupKey || '__all__'];
    const isPooledAll = rawKeys.includes('__all__');
    const targetKeys = isPooledAll
      ? ['__all__']
      : Array.from(new Set(rawKeys.map((k) => String(k || '')).filter(Boolean)));
    const targetKeySet = new Set(targetKeys);
    const isMultiCompare = !isPooledAll && targetKeys.length >= 2;

    const matchedSteps = steps.filter(
      (st) =>
        st &&
        !st.isFailedAttemptStep &&
        (isPooledAll || targetKeySet.has(getStepModelGroupKey(st)))
    );

    patchText(emptyHintEl, t('chart.step.empty'));
    if (!matchedSteps.length) {
      currentPoints = [];
      cachedPrepared = null;
      lastRenderedViewW = 0;
      patchClasses(rootEl, { 'is-dense': false });
      lastSig = 'empty';
      lastDataPreSig = '';
      lastLegendDataSig = '';
      lastLineMode = '';
      lastSingleLineKey = '';
      singleCurveMorphCtrl.reset();
      multiCurveMorphCtrl.reset();
      lastSummaryBadge = t('chart.step.zeroSteps');
      invalidatePlotSvgRect();
      patchAttr(areaPath, 'd', '');
      patchAttr(linePath, 'd', '');
      while (multiAreaGroup.firstChild) multiAreaGroup.removeChild(multiAreaGroup.firstChild);
      while (multiLineGroup.firstChild) multiLineGroup.removeChild(multiLineGroup.firstChild);
      while (dotsGroup.firstChild) dotsGroup.removeChild(dotsGroup.firstChild);
      while (anomalyDotsGroup.firstChild) anomalyDotsGroup.removeChild(anomalyDotsGroup.firstChild);
      anomalyDotElsByKey.clear();
      while (xAxisEl.firstChild) xAxisEl.removeChild(xAxisEl.firstChild);
      patchAttr(modelLegendEl, 'hidden', true);
      patchAttr(peakPill, 'hidden', true);
      patchAttr(emptyHintEl, 'hidden', false);
      clearHover();
      return { summaryBadge: lastSummaryBadge };
    }

    const locale = getEffectiveLocale();
    const tokenUnitSig = getEffectiveTokenUnitSig(locale);
    const extColorSig = modelColorByGroup
      ? Array.from(modelColorByGroup.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join(',')
      : '';
    let preStepParts = `${matchedSteps.length}:`;
    for (let i = 0; i < matchedSteps.length; i += 1) {
      const s = matchedSteps[i];
      preStepParts += `${s.stepIndex ?? i},${s.agentIndex ?? 0},${s.modelKey || s.modelShort || ''},${s.inputTokens || 0},${s.cacheReadTokens || 0},${s.outputTokens || 0},${s.contextTokens || 0},${s.tokPerSec ?? ''},${s.ttftSec ?? ''},${s.costUsd ?? ''},${s.anomalySig || ''};`;
    }
    const dataPreSig = `${locale}|${tokenUnitSig}|${metric}|${showAgentPrefix}|${buildModelDisplaySettingsSig(displaySettings)}|${targetKeys.join(',')}|${extColorSig}|${preStepParts}`;
    if (dataPreSig === lastDataPreSig && cachedPrepared) {
      if (lastRenderedViewW !== viewW) {
        renderProjectedFromPrepared(cachedPrepared, { skipMorph: _skipMorph });
      }
      return { summaryBadge: cachedPrepared.summaryBadge };
    }

    const modelColorMap = new Map();
    const modelLabelByGroup = new Map();
    if (isMultiCompare) {
      for (let i = 0; i < targetKeys.length; i++) {
        const gk = targetKeys[i];
        const colorVar =
          modelColorByGroup?.get(gk) || MODEL_COLOR_VARS[i % MODEL_COLOR_VARS.length];
        modelColorMap.set(gk, colorVar);
        const disp = resolveModelDisplayInfo({ modelLabel: gk, label: gk }, displaySettings, {
          fallback: gk,
        });
        modelLabelByGroup.set(gk, disp.baseText || disp.text || gk);
      }
    }
    for (const st of matchedSteps) {
      const gk = getStepModelGroupKey(st);
      if (!modelColorMap.has(gk)) {
        const colorVar =
          modelColorByGroup?.get(gk) ||
          MODEL_COLOR_VARS[modelColorMap.size % MODEL_COLOR_VARS.length];
        modelColorMap.set(gk, colorVar);
      }
      if (!modelLabelByGroup.has(gk)) {
        const disp = resolveModelDisplayInfo(st, displaySettings, { fallback: gk });
        modelLabelByGroup.set(gk, disp.baseText || disp.text || gk);
      }
    }

    let runningTokens = 0;
    let runningCost = 0;
    let validSum = 0;
    let validCount = 0;
    const perModelRunningTokens = new Map();
    const perModelRunningCost = new Map();
    const perModelPrevCtx = new Map();
    const perModelStats = new Map();
    const modelDispCache = new Map();

    const rawItems = matchedSteps.map((st, idx) => {
      const gk = getStepModelGroupKey(st);
      const inTok = Math.max(0, Number(st.inputTokens || 0));
      const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(st.outputTokens || 0));
      const stepTotalTok = inTok + cacheTok + outTok;
      runningTokens += stepTotalTok;
      const modelCumTok = (perModelRunningTokens.get(gk) || 0) + stepTotalTok;
      perModelRunningTokens.set(gk, modelCumTok);

      const stepCost = Number.isFinite(Number(st.costUsd)) ? Math.max(0, Number(st.costUsd)) : null;
      if (stepCost !== null) {
        runningCost += stepCost;
        perModelRunningCost.set(gk, (perModelRunningCost.get(gk) || 0) + stepCost);
      }
      const modelCumCost = perModelRunningCost.get(gk) || 0;

      const ctxTok = Math.max(0, Number(st.contextTokens ?? stepTotalTok));
      const hasPrevModelCtx = perModelPrevCtx.has(gk);
      const prevSameModelCtx = hasPrevModelCtx ? perModelPrevCtx.get(gk) : ctxTok;
      perModelPrevCtx.set(gk, ctxTok);

      const prevGlobalCtx =
        idx > 0
          ? Math.max(
              0,
              Number(
                matchedSteps[idx - 1].contextTokens ??
                  Number(matchedSteps[idx - 1].inputTokens || 0) +
                    Number(matchedSteps[idx - 1].cacheReadTokens || 0) +
                    Number(matchedSteps[idx - 1].outputTokens || 0)
              )
            )
          : ctxTok;
      const hasPrevCtx = isMultiCompare ? hasPrevModelCtx : idx > 0;
      const ctxDelta = isMultiCompare ? ctxTok - prevSameModelCtx : idx > 0 ? ctxTok - prevGlobalCtx : 0;

      const dispKey = `${st.modelKey || ''}|${st.baseModelShort || st.modelShort || ''}|${st.baseModelLabel || st.modelLabel || ''}|${st.baseModelUpstream || st.modelUpstream || st.upstreamModel || ''}|${st.responseModel || ''}|${st.isCompactionStep ? 1 : 0}`;
      let disp = modelDispCache.get(dispKey);
      if (!disp) {
        disp = resolveModelDisplayInfo(st, displaySettings, { fallback: '—' });
        modelDispCache.set(dispKey, disp);
      }
      const stepTag = formatStepAxisTag(st, showAgentPrefix);

      let valid = true;
      let value = 0;
      const shownCumCost = isMultiCompare ? modelCumCost : runningCost;

      if (metric === 'totalTokens') {
        value = isMultiCompare ? modelCumTok : runningTokens;
      } else if (metric === 'context') {
        value = ctxTok;
      } else if (metric === 'tps') {
        valid = !st.isCompactionStep && Number.isFinite(st.tokPerSec) && st.tokPerSec > 0;
        value = valid ? Number(st.tokPerSec) : 0;
      } else if (metric === 'ttft') {
        valid = !st.isCompactionStep && Number.isFinite(st.ttftSec) && st.ttftSec >= 0;
        value = valid ? Number(st.ttftSec) : 0;
      } else if (metric === 'cost') {
        valid = stepCost !== null;
        value = valid ? stepCost : 0;
      }

      if (valid) {
        validSum += value;
        validCount += 1;
        let stStat = perModelStats.get(gk);
        if (!stStat) {
          stStat = { count: 0, sum: 0, max: 0, last: 0, cumTok: 0, cumCost: 0 };
          perModelStats.set(gk, stStat);
        }
        stStat.count += 1;
        stStat.sum += value;
        if (value > stStat.max) stStat.max = value;
        stStat.last = value;
        stStat.cumTok = modelCumTok;
        stStat.cumCost = modelCumCost;
      }

      const dotColor = modelColorMap.get(gk) || accentColor;
      const anomalySummary = st.anomaly ? formatStepAnomalyInlineSummary(st.anomaly) : '';
      return {
        idx,
        st,
        stepTag,
        modelGroupKey: gk,
        modelText: disp.text,
        dotColor,
        hoverColor: isMultiCompare ? dotColor : accentColor,
        valid,
        value,
        secondaryRight: '',
        subDetail: '',
        ioParts: null,
        _tipReady: false,
        _metric: metric,
        _inTok: inTok,
        _cacheTok: cacheTok,
        _outTok: outTok,
        _stepTotalTok: stepTotalTok,
        _ctxTok: ctxTok,
        _hasPrevCtx: hasPrevCtx,
        _ctxDelta: ctxDelta,
        _shownCumCost: shownCumCost,
        anomalySummary,
        anomalySeverity: st.anomaly?.severity || '',
      };
    });

    let maxVal = 0;
    let peakIdx = -1;
    for (let i = 0; i < rawItems.length; i++) {
      if (rawItems[i].valid && rawItems[i].value >= maxVal) {
        maxVal = rawItems[i].value;
        peakIdx = i;
      }
    }
    const denom = maxVal > 0 ? maxVal : 1;
    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      const ratio = item.valid && maxVal > 0 ? item.value / denom : 0;
      item.y = item.valid ? BOTTOM_Y - ratio * SPAN_Y : BOTTOM_Y;
    }

    const colorSig = Array.from(modelColorMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    const dataSig =
      `${locale}|${tokenUnitSig}|${metric}|${showAgentPrefix}|${isMultiCompare ? 'multi' : 'single'}:${targetKeys.join(',')}|${colorSig}|` +
      rawItems
        .map(
          (p) =>
            `${p.stepTag}:${p.modelText}:${p.valid ? p.value.toFixed(4) : 'x'}:${p.st?.anomalySig || ''}`
        )
        .join('|');

    let summaryBadge = t('chart.step.stepsCount', { count: matchedSteps.length });
    const activeCompareCount = isMultiCompare ? targetKeys.length : 1;
    const multiPrefix = isMultiCompare
      ? t('chart.step.multiPrefix', { count: activeCompareCount })
      : '';
    if (metric === 'totalTokens') {
      summaryBadge = t('chart.step.sumTokens', {
        prefix: multiPrefix,
        tokens: formatTokens(runningTokens),
      });
    } else if (metric === 'context') {
      const lastCtx = rawItems[rawItems.length - 1]?.value || 0;
      summaryBadge = isMultiCompare
        ? t('chart.step.peakTokens', { prefix: multiPrefix, tokens: formatTokens(maxVal) })
        : t('chart.step.currentCtx', { tokens: formatTokens(lastCtx) });
    } else if (metric === 'tps') {
      summaryBadge =
        validCount > 0
          ? t('chart.step.meanTps', {
              prefix: multiPrefix,
              val: (validSum / validCount).toFixed(1),
            })
          : t('chart.step.noValidSamples');
    } else if (metric === 'ttft') {
      summaryBadge =
        validCount > 0
          ? t('chart.step.meanSec', {
              prefix: multiPrefix,
              val: (validSum / validCount).toFixed(1),
            })
          : t('chart.step.noValidSamples');
    } else if (metric === 'cost') {
      summaryBadge = t('chart.step.sumCost', {
        prefix: multiPrefix,
        cost: formatUsd(runningCost, { precise: runningCost > 0 && runningCost < 0.1 }),
      });
    }

    cachedPrepared = {
      rawItems,
      maxVal,
      peakIdx,
      isMultiCompare,
      isPooledAll,
      targetKeys,
      modelColorMap,
      modelLabelByGroup,
      perModelStats,
      metric,
      accentColor,
      dataSig,
      summaryBadge,
    };
    lastDataPreSig = dataPreSig;
    lastSummaryBadge = summaryBadge;
    renderProjectedFromPrepared(cachedPrepared, { skipMorph: _skipMorph });
    return { summaryBadge };
  }

  function renderProjectedFromPrepared(prepared, { skipMorph = false } = {}) {
    const {
      rawItems,
      maxVal,
      peakIdx,
      isMultiCompare,
      isPooledAll,
      targetKeys,
      modelColorMap,
      modelLabelByGroup,
      perModelStats,
      metric,
      accentColor,
      dataSig,
    } = prepared;
    currentMaxVal = maxVal;

    const { leftX, rightX, spanX } = resolvePlotBounds(viewW);
    const maxPlotPoints = Math.max(128, Math.min(256, Math.floor(spanX / 2.1)));
    const isSingle = rawItems.length === 1;
    const xStep = rawItems.length > 1 ? spanX / (rawItems.length - 1) : 0;
    const validPoints = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      item.x = isSingle ? (leftX + rightX) / 2 : leftX + i * xStep;
      if (item.valid) validPoints.push(item);
    }
    const points = rawItems;

    let hoverPoints = points;
    if (isMultiCompare) {
      if (points.length > maxPlotPoints * targetKeys.length) {
        const merged = [];
        for (const gk of targetKeys) {
          const rawSeries = points.filter((p) => p.modelGroupKey === gk && p.valid);
          merged.push(...downsampleStepPointsForPlot(rawSeries, maxPlotPoints));
        }
        merged.sort((a, b) => a.idx - b.idx);
        if (merged.length > 0) hoverPoints = merged;
      }
    } else if (validPoints.length > maxPlotPoints) {
      hoverPoints = downsampleStepPointsForPlot(validPoints, maxPlotPoints);
    }
    currentPoints = hoverPoints;
    patchClasses(rootEl, {
      'is-dense': isMultiCompare
        ? hoverPoints.length > 120 * targetKeys.length
        : hoverPoints.length > 120,
    });
    patchAttr(emptyHintEl, 'hidden', validPoints.length > 0);

    const sig = `${viewW}|${dataSig}`;

    if (sig !== lastSig) {
      lastSig = sig;
      while (dotsGroup.firstChild) dotsGroup.removeChild(dotsGroup.firstChild);
      const plottedSeriesByKey = new Map();
      let singlePlottedPts = null;

      if (isMultiCompare) {
        if (lastLineMode === 'single') {
          const prevSingleSegs = singleCurveMorphCtrl.getCurrentSegs();
          if (prevSingleSegs.length > 0) {
            if (lastSingleLineKey && lastSingleLineKey !== '__all__') {
              multiCurveMorphCtrl.seedSeries(lastSingleLineKey, prevSingleSegs);
            } else {
              for (const gk of targetKeys) {
                multiCurveMorphCtrl.seedSeries(gk, prevSingleSegs);
              }
            }
          }
        }
        singleCurveMorphCtrl.reset();
        lastLineMode = 'multi';
        lastSingleLineKey = '';
        patchAttr(linePath, 'd', '');
        patchAttr(areaPath, 'd', '');
        for (let ci = multiLineGroup.children.length - 1; ci >= 0; ci--) {
          const ch = multiLineGroup.children[ci];
          if (ch.getAttribute?.('class') === 'sstep-series-single-dot') {
            ch.remove();
          }
        }

        const activeGks = new Set();
        const morphItems = [];

        for (const gk of targetKeys) {
          const seriesColor = modelColorMap.get(gk) || accentColor;
          const rawSeriesPts = points.filter((p) => p.modelGroupKey === gk && p.valid);
          const seriesPts = downsampleStepPointsForPlot(rawSeriesPts, maxPlotPoints);
          if (seriesPts.length === 0) continue;
          plottedSeriesByKey.set(gk, seriesPts);

          if (seriesPts.length === 1) {
            const singleDot = document.createElementNS(SVG_NS, 'circle');
            singleDot.setAttribute('cx', seriesPts[0].x.toFixed(1));
            singleDot.setAttribute('cy', seriesPts[0].y.toFixed(1));
            singleDot.setAttribute('r', '3.1');
            singleDot.setAttribute('class', 'sstep-series-single-dot');
            patchStyleVar(singleDot, '--sstep-series-color', seriesColor);
            multiLineGroup.appendChild(singleDot);
          } else {
            activeGks.add(gk);
            let nodes = multiSeriesNodesByKey.get(gk);
            if (!nodes) {
              const mArea = document.createElementNS(SVG_NS, 'path');
              mArea.setAttribute('class', 'sstep-multi-area');
              const mLine = document.createElementNS(SVG_NS, 'path');
              mLine.setAttribute('class', 'sstep-fit-line');
              mLine.setAttribute('fill', 'none');
              nodes = { mArea, mLine };
              multiSeriesNodesByKey.set(gk, nodes);
            }
            patchStyleVar(nodes.mArea, '--sstep-series-color', seriesColor);
            patchStyleVar(nodes.mLine, '--sstep-fit-accent', seriesColor);
            multiAreaGroup.appendChild(nodes.mArea);
            multiLineGroup.appendChild(nodes.mLine);

            const seriesLineD = buildSplinePath(seriesPts);
            const firstX = seriesPts[0].x.toFixed(1);
            const lastX = seriesPts[seriesPts.length - 1].x.toFixed(1);
            const seriesAreaD = `${seriesLineD} L ${lastX} ${BOTTOM_Y} L ${firstX} ${BOTTOM_Y} Z`;

            morphItems.push({
              key: gk,
              nextSegs: pointsToNormalizedCubicSegs(seriesPts, BOTTOM_Y, {
                leftX,
                spanX,
              }),
              lineEl: nodes.mLine,
              areaEl: nodes.mArea,
              endDotEl: null,
              endX: NaN,
              endY: NaN,
              finalLineD: seriesLineD,
              finalAreaD: seriesAreaD,
            });
          }
        }

        for (const [gk, nodes] of multiSeriesNodesByKey.entries()) {
          if (!activeGks.has(gk)) {
            nodes.mArea.remove();
            nodes.mLine.remove();
          }
        }

        multiCurveMorphCtrl.morphSeries({
          items: morphItems,
          leftX,
          spanX,
          bottomY: BOTTOM_Y,
          skipMorph,
          allowBaselineEntry: true,
        });
      } else {
        const nextSingleKey = isPooledAll ? '__all__' : targetKeys[0] || '__all__';
        if (lastLineMode === 'multi') {
          const seedSegs =
            multiCurveMorphCtrl.getSeriesSegs(nextSingleKey) ||
            multiCurveMorphCtrl.getFirstSegs();
          if (seedSegs && seedSegs.length > 0) {
            singleCurveMorphCtrl.seedSegs(seedSegs);
          }
        }
        multiCurveMorphCtrl.reset();
        lastLineMode = 'single';
        lastSingleLineKey = nextSingleKey;
        for (const nodes of multiSeriesNodesByKey.values()) {
          nodes.mArea.remove();
          nodes.mLine.remove();
        }
        const plotValidPoints = downsampleStepPointsForPlot(validPoints, maxPlotPoints);
        singlePlottedPts = plotValidPoints;
        if (plotValidPoints.length === 0) {
          singleCurveMorphCtrl.reset();
          patchAttr(linePath, 'd', '');
          patchAttr(areaPath, 'd', '');
        } else if (plotValidPoints.length === 1) {
          const yVal = plotValidPoints[0].y;
          const yStr = yVal.toFixed(1);
          const lineD = `M ${leftX.toFixed(1)} ${yStr} L ${rightX.toFixed(1)} ${yStr}`;
          const areaD = `${lineD} L ${rightX.toFixed(1)} ${BOTTOM_Y} L ${leftX.toFixed(1)} ${BOTTOM_Y} Z`;
          const flatPts = [
            { x: leftX, y: yVal },
            { x: rightX, y: yVal },
          ];
          singleCurveMorphCtrl.morphTo({
            nextSegs: pointsToNormalizedCubicSegs(flatPts, BOTTOM_Y, { leftX, spanX }),
            leftX,
            spanX,
            bottomY: BOTTOM_Y,
            linePath,
            areaPath,
            finalLineD: lineD,
            finalAreaD: areaD,
            skipMorph,
          });
        } else {
          const lineD = buildSplinePath(plotValidPoints);
          const firstX = plotValidPoints[0].x.toFixed(1);
          const lastX = plotValidPoints[plotValidPoints.length - 1].x.toFixed(1);
          const areaD = `${lineD} L ${lastX} ${BOTTOM_Y} L ${firstX} ${BOTTOM_Y} Z`;
          singleCurveMorphCtrl.morphTo({
            nextSegs: pointsToNormalizedCubicSegs(plotValidPoints, BOTTOM_Y, { leftX, spanX }),
            leftX,
            spanX,
            bottomY: BOTTOM_Y,
            linePath,
            areaPath,
            finalLineD: lineD,
            finalAreaD: areaD,
            skipMorph,
          });
        }
      }

      const clusteredAnomalies = [];
      for (const pt of points) {
        if (!pt.valid || !pt.anomalySummary) continue;
        const curvePts = isMultiCompare
          ? plottedSeriesByKey.get(pt.modelGroupKey)
          : singlePlottedPts;
        if (!curvePts || curvePts.length === 0) continue;
        const onCurveY =
          curvePts.length === 1 ? curvePts[0].y : evalStepSplineYAtX(curvePts, pt.x);
        const prevCluster = clusteredAnomalies[clusteredAnomalies.length - 1];
        if (
          prevCluster &&
          (!isMultiCompare || prevCluster.modelGroupKey === pt.modelGroupKey) &&
          Math.abs(pt.x - prevCluster.x) < 3.0
        ) {
          if (pt.anomalySeverity === 'danger' && prevCluster.severity !== 'danger') {
            prevCluster.key = `${pt.stepTag}:${pt.modelGroupKey}`;
            prevCluster.x = pt.x;
            prevCluster.y = onCurveY;
            prevCluster.severity = 'danger';
          }
          continue;
        }
        clusteredAnomalies.push({
          key: `${pt.stepTag}:${pt.modelGroupKey}`,
          modelGroupKey: pt.modelGroupKey,
          x: pt.x,
          y: onCurveY,
          severity: pt.anomalySeverity === 'danger' ? 'danger' : 'warn',
        });
      }
      clusteredAnomalies.sort((a, b) =>
        a.severity === 'danger' ? 1 : b.severity === 'danger' ? -1 : 0
      );

      const activeAnomalyKeys = new Set();
      for (const item of clusteredAnomalies) {
        activeAnomalyKeys.add(item.key);
        let dotEl = anomalyDotElsByKey.get(item.key);
        if (!dotEl) {
          dotEl = document.createElementNS(SVG_NS, 'circle');
          dotEl.setAttribute('r', '2.1');
          anomalyDotElsByKey.set(item.key, dotEl);
        }
        patchAttr(dotEl, 'cx', item.x.toFixed(1));
        patchAttr(dotEl, 'cy', item.y.toFixed(1));
        patchAttr(
          dotEl,
          'class',
          `sstep-anomaly-dot${item.severity === 'danger' ? ' is-danger' : ''}`
        );
        anomalyDotsGroup.appendChild(dotEl);
      }
      for (const [k, el] of anomalyDotElsByKey.entries()) {
        if (!activeAnomalyKeys.has(k)) {
          el.remove();
          anomalyDotElsByKey.delete(k);
        }
      }

      const tickIndices = computeStepTickIndices(currentPoints.length);
      while (xAxisEl.firstChild) xAxisEl.removeChild(xAxisEl.firstChild);
      tickElsByIdx = new Map();
      for (let i = 0; i < tickIndices.length; i++) {
        const tIdx = tickIndices[i];
        const pt = currentPoints[tIdx];
        if (!pt) continue;
        const isFirst = !isSingle && i === 0;
        const isLast = !isSingle && i === tickIndices.length - 1;
        const pct = isFirst ? 0 : isLast ? 100 : (pt.x / viewW) * 100;
        const tickEl = h('span', {
          className: `trend-x-tick text-mono${isFirst ? ' is-start' : isLast ? ' is-end' : ''}`,
          text: pt.stepTag,
          title: `${pt.stepTag} · ${pt.modelText}`,
        });
        patchStyleVar(tickEl, '--tick-x', `${pct.toFixed(2)}%`);
        tickEl.onclick = () => {
          lastPointer = null;
          showHoverAt(tIdx, null);
        };
        xAxisEl.appendChild(tickEl);
        tickElsByIdx.set(tIdx, tickEl);
      }

      if (dataSig !== lastLegendDataSig) {
        lastLegendDataSig = dataSig;
        while (modelLegendEl.firstChild) modelLegendEl.removeChild(modelLegendEl.firstChild);
        if (isMultiCompare) {
          patchAttr(modelLegendEl, 'hidden', false);
          for (const gk of targetKeys) {
            const colorVar = modelColorMap.get(gk) || accentColor;
            const swatch = h('span', { className: 'sstep-legend-line' });
            patchStyleVar(swatch, '--swatch-bg', colorVar);
            const stStat = perModelStats.get(gk);
            const baseLabel = modelLabelByGroup.get(gk) || gk;
            let summarySuffix = t('chart.step.noSamples');
            if (stStat && stStat.count > 0) {
              if (metric === 'totalTokens') {
                summarySuffix = formatTokens(stStat.cumTok);
              } else if (metric === 'context') {
                summarySuffix = t('chart.step.peakShort', { val: formatTokens(stStat.max) });
              } else if (metric === 'tps' || metric === 'ttft') {
                summarySuffix = formatChartMetricCompact(metric, stStat.sum / stStat.count);
              } else if (metric === 'cost') {
                summarySuffix = formatUsd(stStat.cumCost, {
                  precise: stStat.cumCost > 0 && stStat.cumCost < 0.1,
                });
              }
            }
            modelLegendEl.appendChild(
              h('span', { className: 'sstep-legend-item' }, [
                swatch,
                h('span', { text: `${baseLabel} (${summarySuffix})` }),
              ])
            );
          }
        } else {
          const showPooledDotLegend = points.length <= 64 && modelColorMap.size > 1;
          patchAttr(modelLegendEl, 'hidden', !showPooledDotLegend);
          if (showPooledDotLegend) {
            for (const [gk, colorVar] of modelColorMap.entries()) {
              const swatch = h('span', { className: 'sstep-legend-dot' });
              patchStyleVar(swatch, '--swatch-bg', colorVar);
              modelLegendEl.appendChild(
                h('span', { className: 'sstep-legend-item' }, [
                  swatch,
                  h('span', { text: modelLabelByGroup.get(gk) || gk }),
                ])
              );
            }
          }
        }
      }
    }

    if (peakIdx >= 0 && validPoints.length > 0 && maxVal > 0) {
      const peakPt = points[peakIdx];
      patchText(
        peakPill,
        t('chart.step.peakPill', {
          tag: peakPt.stepTag,
          val: formatChartMetricCompact(metric, peakPt.value),
        })
      );
      patchStyleVar(peakPill, '--sstep-accent', isMultiCompare ? peakPt.dotColor : accentColor);
      const pctLeft = Math.max(14, Math.min(86, (peakPt.x / viewW) * 100));
      patchStyleVar(peakPill, '--peak-x', `${pctLeft.toFixed(1)}%`);
      peakReadyArmer.arm();
      if (hoveredIdx < 0) patchAttr(peakPill, 'hidden', false);
    } else {
      patchAttr(peakPill, 'hidden', true);
    }

    if (hoveredIdx >= currentPoints.length) {
      clearHover();
    } else if (hoveredIdx >= 0) {
      showHoverAt(hoveredIdx, lastPointer, { forceRefresh: true });
    }
    lastRenderedViewW = viewW;
  }

  return { el: rootEl, update, destroy };
}
