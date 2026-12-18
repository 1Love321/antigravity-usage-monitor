/**
 * @fileoverview 模型散点、LOESS 回归与置信带拟合图。
 */

import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import {
  POPOVER_WIDTH_SETTLED_EVENT,
  findWidthMorphingPopover,
  resolvePopoverMorphWidthDelta,
} from '../../core/geometry.js';
import { formatTokens, getEffectiveTokenUnitSig } from '../../core/formatters.js';
import { formatStepAnomalyInlineSummary } from '../../domain/stepDiagnostics.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import { buildModelDisplaySettingsSig } from '../../../shared/settings-normalization.mjs';
import { SVG_NS } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { MODEL_COLOR_VARS, buildPolylinePath, clampValue, computeNiceXStepTicks, computeNiceYScale, computePublicationFit, formatChartMetricCompact, formatChartMetricValue, formatStepAxisTag, formatYAxisTick, getStepModelGroupKey } from './stepChartMath.js';
import { createFitGridMorphController } from './chartMotion.js';
import { createFloatingChartTooltipController } from './chartTooltip.js';

/**
 * 创建学术论文风格散点回归与 95% 置信带拟合图（全宽 1:1 贴边对齐 + 项目统一冷蓝灰设计语言）：
 * - 全宽水平参考网格与底部线性步序刻度轴（内嵌左对齐 Y 轴刻度标签，零左右缩进留白）；
 * - 半透明冷蓝灰实心观测散点（自然呈现重叠密度）；
 * - 围绕回归曲线的 95% CI 置信区间阴影带（绝不向 y=0 做面积图填充）；
 * - 高斯局部线性回归曲线（LOESS, n >= 6）或精确线性回归（OLS, n <= 5），配相关系数 r 与拟合优度 R²。
 */
export function createModelFitChart() {
  const DEFAULT_VIEW_W = 460;
  const VIEW_H = 136;
  const TOP_Y = 16;
  const BOTTOM_Y = 116;
  const SPAN_Y = BOTTOM_Y - TOP_Y;

  let viewW = DEFAULT_VIEW_W;

  function resolveFitBounds(w) {
    const plotLeft = 2;
    const plotRight = Math.max(plotLeft + 20, w - 2);
    return { plotLeft, plotRight, plotSpanX: plotRight - plotLeft };
  }

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${viewW} ${VIEW_H}`);
  svg.setAttribute('class', 'sstep-svg sstep-fit-svg');
  svg.setAttribute('aria-hidden', 'true');

  const gridGroup = document.createElementNS(SVG_NS, 'g');
  gridGroup.setAttribute('class', 'sstep-sci-grid');
  svg.appendChild(gridGroup);

  const axesGroup = document.createElementNS(SVG_NS, 'g');
  axesGroup.setAttribute('class', 'sstep-sci-axes');
  svg.appendChild(axesGroup);

  const multiBandGroup = document.createElementNS(SVG_NS, 'g');
  multiBandGroup.setAttribute('class', 'sstep-multi-band-group');
  svg.appendChild(multiBandGroup);

  const scatterGroup = document.createElementNS(SVG_NS, 'g');
  scatterGroup.setAttribute('class', 'sstep-scatter-group');
  svg.appendChild(scatterGroup);

  const multiCurveGroup = document.createElementNS(SVG_NS, 'g');
  multiCurveGroup.setAttribute('class', 'sstep-multi-curve-group');
  svg.appendChild(multiCurveGroup);

  const ciBandPath = document.createElementNS(SVG_NS, 'path');
  ciBandPath.setAttribute('class', 'sstep-ci-band');
  svg.appendChild(ciBandPath);

  const olsLine = document.createElementNS(SVG_NS, 'line');
  olsLine.setAttribute('class', 'sstep-ols-line');
  olsLine.setAttribute('hidden', 'true');
  svg.appendChild(olsLine);

  const fitPath = document.createElementNS(SVG_NS, 'path');
  fitPath.setAttribute('class', 'sstep-fit-line');
  fitPath.setAttribute('fill', 'none');
  svg.appendChild(fitPath);

  const hoverLine = document.createElementNS(SVG_NS, 'line');
  hoverLine.setAttribute('class', 'trend-hover-line');
  hoverLine.setAttribute('y1', String(TOP_Y));
  hoverLine.setAttribute('y2', String(BOTTOM_Y));
  hoverLine.setAttribute('hidden', 'true');
  svg.appendChild(hoverLine);

  const hoverRawDot = document.createElementNS(SVG_NS, 'circle');
  hoverRawDot.setAttribute('r', '3.0');
  hoverRawDot.setAttribute('class', 'sstep-hover-raw-dot');
  hoverRawDot.setAttribute('hidden', 'true');
  svg.appendChild(hoverRawDot);

  const hoverFitDot = document.createElementNS(SVG_NS, 'circle');
  hoverFitDot.setAttribute('r', '3.1');
  hoverFitDot.setAttribute('class', 'trend-hover-dot');
  hoverFitDot.setAttribute('hidden', 'true');
  svg.appendChild(hoverFitDot);

  const emptyHintEl = h('div', {
    className: 'sstep-empty-hint text-muted',
    text: t('chart.fit.empty'),
    hidden: true,
  });

  const tipHeadLeft = h('span', { className: 'trend-tip-time text-mono' });
  const tipHeadRight = h('span', { className: 'trend-tip-calls text-mono' });
  const tipMainLeft = h('strong', { className: 'trend-tip-tokens text-mono' });
  const tipMainRight = h('span', { className: 'trend-tip-cost text-mono' });
  const tipSub = h('div', { className: 'trend-tip-sub text-mono', hidden: true });
  const tipAnomaly = h('div', { className: 'trend-tip-anomaly text-mono', hidden: true });
  const tooltipEl = h('div', { className: 'trend-tooltip', hidden: true }, [
    h('div', { className: 'trend-tip-head' }, [tipHeadLeft, tipHeadRight]),
    h('div', { className: 'trend-tip-main' }, [tipMainLeft, tipMainRight]),
    tipSub,
    tipAnomaly,
  ]);

  const fitMethodLabelEl = h('span', { text: t('chart.fit.loess') });
  const olsLegendTextEl = h('span', { text: t('chart.fit.olsLinear') });
  const olsLegendWrapEl = h('span', { className: 'sstep-fit-legend-ols' }, [
    h('span', { className: 'sstep-fit-swatch is-ols' }),
    olsLegendTextEl,
  ]);
  const obsLegendTextEl = h('span', { text: t('chart.fit.observed') });
  const singleLegendEl = h('span', { className: 'sstep-fit-legend' }, [
    h('span', { className: 'sstep-fit-swatch is-scatter' }),
    obsLegendTextEl,
    h('span', { className: 'sstep-fit-swatch is-curve' }),
    fitMethodLabelEl,
    h('span', { className: 'sstep-fit-swatch is-ci' }),
    h('span', { text: '95% CI' }),
    olsLegendWrapEl,
  ]);
  const multiLegendEl = h('div', { className: 'sstep-model-legend', hidden: true });
  const fitStatsEl = h('span', { className: 'sstep-fit-delta text-mono text-muted' });

  const fitLegendFoot = h('div', { className: 'sstep-fit-foot' }, [
    singleLegendEl,
    multiLegendEl,
    fitStatsEl,
  ]);

  const plotStage = h('div', { className: 'sstep-plot-stage' }, [emptyHintEl, svg]);
  const rootEl = h('div', { className: 'sstep-chart-wrap' }, [plotStage, fitLegendFoot, tooltipEl]);

  let currentSamples = [];
  let currentMetric = 'tps';
  let hoveredIdx = -1;
  let lastFitPointer = null;
  let lastSig = '';
  let lastDataPreSig = '';
  let lastLegendDataSig = '';
  let cachedPrepared = null;
  let lastRenderedViewW = 0;
  let lastUpdateParams = null;
  let fitCacheMetric = '';
  let morphPopoverEl = null;
  let morphPendingResize = false;
  const fitCache = new Map();
  const multiFitNodesByKey = new Map();
  const scatterDotPool = [];
  let activeScatterDotCount = 0;

  const fitMorphCtrl = createFitGridMorphController();
  let lastFitMode = '';
  let lastSingleFitKey = '';
  const fitTooltipCtrl = createFloatingChartTooltipController({
    containerEl: rootEl,
    tooltipEl,
    defaultTipWidth: 216,
    defaultTipHeight: 82,
    defaultViewWidth: DEFAULT_VIEW_W,
    defaultViewHeight: VIEW_H,
  });

  function reusePublicationFit(key, xs, ys, maxVal, isMultiCompare) {
    const previous = fitCache.get(key);
    if (
      previous && previous.xs.length === xs.length &&
      xs.every((x, i) => x === previous.xs[i] && ys[i] === previous.ys[i])
    ) {
      return previous.result;
    }
    const result = computePublicationFit(xs, ys, {
      minVal: 0,
      maxVal,
      gridSize: isMultiCompare ? 56 : 64,
      span: 0.5,
    });
    fitCache.set(key, { xs, ys, result });
    return result;
  }

  function clearScatterCircles() {
    for (let i = 0; i < activeScatterDotCount; i += 1) {
      const dot = scatterDotPool[i];
      if (dot.parentNode === scatterGroup) {
        scatterGroup.removeChild(dot);
      }
    }
    activeScatterDotCount = 0;
    while (scatterGroup.firstChild) {
      scatterGroup.removeChild(scatterGroup.firstChild);
    }
  }

  function syncScatterCircles(specs, dotRadius) {
    const needed = specs.length;
    const frag =
      needed > activeScatterDotCount && typeof document.createDocumentFragment === 'function'
        ? document.createDocumentFragment()
        : null;
    let appendedToFrag = 0;
    for (let i = 0; i < needed; i += 1) {
      const spec = specs[i];
      let dot = scatterDotPool[i];
      if (!dot) {
        dot = document.createElementNS(SVG_NS, 'circle');
        scatterDotPool.push(dot);
      }
      patchAttr(dot, 'cx', spec.cx);
      patchAttr(dot, 'cy', spec.cy);
      patchAttr(dot, 'r', dotRadius);
      patchAttr(dot, 'class', spec.className);
      if (spec.colorVar) {
        patchStyleVar(dot, '--sstep-fit-accent', spec.colorVar);
      } else if (dot.style?.getPropertyValue?.('--sstep-fit-accent')) {
        dot.style.removeProperty?.('--sstep-fit-accent');
      }
      if (dot.parentNode !== scatterGroup) {
        if (frag) {
          frag.appendChild(dot);
          appendedToFrag += 1;
        } else {
          scatterGroup.appendChild(dot);
        }
      }
    }
    if (frag && appendedToFrag > 0) {
      scatterGroup.appendChild(frag);
    }
    for (let i = needed; i < activeScatterDotCount; i += 1) {
      const extra = scatterDotPool[i];
      if (extra.parentNode === scatterGroup) {
        scatterGroup.removeChild(extra);
      }
    }
    activeScatterDotCount = needed;
    const maxRetained = Math.max(256, needed * 2);
    if (scatterDotPool.length > maxRetained) {
      scatterDotPool.length = maxRetained;
    }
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
    cachedFitSvgRect = null;
    fitTooltipCtrl.invalidateRects();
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

  function ensureSampleCompareHint(sp) {
    if (sp._compareHintReady) return;
    sp._compareHintReady = true;
    const seriesList = sp._peerSeriesList;
    if (!seriesList || seriesList.length < 2) return;
    const peerParts = [];
    for (const other of seriesList) {
      if (other.key === sp._seriesKey) continue;
      const interp = interpolateSeriesGridFit(other.pubFit.grid, sp.xVal);
      if (interp !== null) {
        peerParts.push(`${other.label} ${formatChartMetricCompact(sp._metric, interp)}`);
      } else {
        peerParts.push(
          t('chart.fit.peerMean', {
            label: other.label,
            val: formatChartMetricCompact(sp._metric, other.pubFit.mean),
          })
        );
      }
    }
    sp.compareHint =
      peerParts.length > 0 ? t('chart.fit.peerCompare', { peers: peerParts.join(' · ') }) : '';
  }

  function showHoverAt(idx, pointer = null, { forceRefresh = false } = {}) {
    if (idx < 0 || idx >= currentSamples.length) {
      clearHover();
      return;
    }
    const wasHidden = tooltipEl.hasAttribute('hidden');
    const changedIdx = forceRefresh || wasHidden || idx !== hoveredIdx;
    hoveredIdx = idx;
    if (pointer) {
      lastFitPointer = pointer;
    }
    const sp = currentSamples[idx];
    ensureSampleCompareHint(sp);

    if (changedIdx) {
      patchAttr(hoverLine, 'hidden', false);
      patchAttr(hoverLine, 'x1', sp.x.toFixed(1));
      patchAttr(hoverLine, 'x2', sp.x.toFixed(1));

      patchAttr(hoverFitDot, 'hidden', false);
      patchAttr(hoverFitDot, 'cx', sp.x.toFixed(1));
      patchAttr(hoverFitDot, 'cy', sp.fitY.toFixed(1));
      patchStyleVar(hoverFitDot, '--hover-dot-color', sp.seriesColor || 'var(--accent-primary)');

      patchAttr(hoverRawDot, 'hidden', false);
      patchAttr(hoverRawDot, 'cx', sp.x.toFixed(1));
      patchAttr(hoverRawDot, 'cy', sp.rawY.toFixed(1));
      patchClasses(hoverRawDot, {
        'is-anomaly': Boolean(sp.anomalySummary),
        'is-danger': Boolean(sp.anomalySummary && sp.anomalySeverity === 'danger'),
      });

      patchText(tipHeadLeft, sp.stepTag);
      patchText(tipHeadRight, sp.modelText);
      patchText(
        tipMainLeft,
        t('chart.fit.tipFit', { val: formatChartMetricValue(currentMetric, sp.fitVal) })
      );
      patchText(
        tipMainRight,
        t('chart.fit.tipObs', { val: formatChartMetricValue(currentMetric, sp.rawVal) })
      );

      patchAttr(tipSub, 'hidden', false);
      if (sp.compareHint) {
        patchText(tipSub, sp.compareHint);
      } else if (currentSamples.length >= 3 && sp.ciHalf > 0) {
        patchText(
          tipSub,
          `95% CI [${formatChartMetricCompact(currentMetric, sp.ciLow)}, ${formatChartMetricCompact(currentMetric, sp.ciHigh)}]`
        );
      } else {
        const ctxTok = Math.max(0, Number(sp.st?.contextTokens || 0));
        patchText(
          tipSub,
          t('chart.step.ctxAndCache', {
            ctxTok: formatTokens(ctxTok),
            pct: Number(sp.st?.cacheHitPct ?? 0),
          })
        );
      }
      patchAttr(tipAnomaly, 'hidden', !sp.anomalySummary);
      if (sp.anomalySummary) {
        patchText(tipAnomaly, sp.anomalySummary);
        patchClasses(tipAnomaly, { 'is-danger': sp.anomalySeverity === 'danger' });
      }
    }

    const wrapRect = fitTooltipCtrl.getWrapRect();
    const wrapW =
      wrapRect && wrapRect.width > 0
        ? wrapRect.width
        : Number(rootEl.clientWidth || viewW || DEFAULT_VIEW_W);
    const fallbackX = (sp.x / Math.max(1, viewW)) * wrapW;
    const fallbackY = sp.fitY + 4;
    fitTooltipCtrl.show({
      fallbackX,
      fallbackY,
      pointer: pointer || lastFitPointer,
      trackedDots: [hoverFitDot, hoverRawDot],
      viewWidth: viewW,
      viewHeight: VIEW_H,
      sizeKey: sp.anomalySummary ? 'fit:a' : 'fit:0',
    });
  }

  function clearHover() {
    hoveredIdx = -1;
    lastFitPointer = null;
    fitTooltipCtrl.hide();
    patchAttr(hoverLine, 'hidden', true);
    patchAttr(hoverFitDot, 'hidden', true);
    patchAttr(hoverRawDot, 'hidden', true);
    patchClasses(hoverFitDot, { 'is-tracking': false });
    patchClasses(hoverRawDot, { 'is-tracking': false });
  }

  let cachedFitSvgRect = null;
  plotStage.addEventListener('mousemove', (e) => {
    if (!currentSamples.length) return;
    if (!cachedFitSvgRect) {
      cachedFitSvgRect = svg.getBoundingClientRect();
    }
    const rect = cachedFitSvgRect;
    if (!rect || rect.width <= 0) {
      cachedFitSvgRect = null;
      return;
    }
    const relX = ((e.clientX - rect.left) / rect.width) * viewW;
    let lo = 0;
    let hi = currentSamples.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (currentSamples[mid].x < relX) lo = mid + 1;
      else hi = mid;
    }
    let bestIdx = lo;
    if (
      lo > 0 &&
      Math.abs(currentSamples[lo - 1].x - relX) <= Math.abs(currentSamples[lo].x - relX)
    ) {
      bestIdx = lo - 1;
    }
    const pointer =
      Number.isFinite(Number(e?.clientX)) && Number.isFinite(Number(e?.clientY))
        ? { clientX: Number(e.clientX), clientY: Number(e.clientY) }
        : null;
    showHoverAt(bestIdx, pointer);
  });
  plotStage.addEventListener('mouseleave', () => {
    cachedFitSvgRect = null;
    fitTooltipCtrl.invalidateRects();
    clearHover();
  });

  let resizeObs = null;
  let onWinResize = null;
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => {
      cachedFitSvgRect = null;
      fitTooltipCtrl.invalidateRects();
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
    fitMorphCtrl.cancel();
    fitTooltipCtrl.destroy();
    resizeObs?.disconnect();
    resizeObs = null;
    cachedPrepared = null;
    scatterDotPool.length = 0;
    activeScatterDotCount = 0;
    if (onWinResize && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onWinResize);
      onWinResize = null;
    }
  }

  /**
   * 在给定横坐标 x0 处对某模型的回归网格做线性插值（仅当 x0 位于该模型观测区间内时返回拟合值）。
   */
  function interpolateSeriesGridFit(grid, x0) {
    if (!Array.isArray(grid) || grid.length === 0) return null;
    if (grid.length === 1) {
      return Math.abs(grid[0].x - x0) < 1e-6 ? grid[0].fit : null;
    }
    const gMin = grid[0].x;
    const gMax = grid[grid.length - 1].x;
    if (x0 < gMin - 1e-6 || x0 > gMax + 1e-6) return null;
    if (x0 <= gMin) return grid[0].fit;
    if (x0 >= gMax) return grid[grid.length - 1].fit;
    for (let i = 0; i < grid.length - 1; i++) {
      const a = grid[i];
      const b = grid[i + 1];
      if (x0 >= a.x && x0 <= b.x) {
        const span = b.x - a.x;
        const t = span > 1e-9 ? (x0 - a.x) / span : 0;
        return a.fit + t * (b.fit - a.fit);
      }
    }
    return grid[grid.length - 1].fit;
  }

  /**
   * 绘制共享的水平网格线、底部步序坐标轴及左对齐内联 Y 轴刻度标签。
   */
  function renderFitAxesAndGrid({ yScale, mapY, mapX, xs, isSingle, plotLeft, plotRight, metric, showAgentPrefix }) {
    while (gridGroup.firstChild) gridGroup.removeChild(gridGroup.firstChild);
    while (axesGroup.firstChild) axesGroup.removeChild(axesGroup.firstChild);

    const xMin = xs[0];
    const xMax = xs[xs.length - 1];

    const xSpine = document.createElementNS(SVG_NS, 'line');
    xSpine.setAttribute('x1', '0');
    xSpine.setAttribute('y1', String(BOTTOM_Y));
    xSpine.setAttribute('x2', String(viewW));
    xSpine.setAttribute('y2', String(BOTTOM_Y));
    xSpine.setAttribute('class', 'sstep-axis-spine');
    axesGroup.appendChild(xSpine);

    for (const tv of yScale.ticks) {
      const ty = mapY(tv);
      if (Math.abs(ty - BOTTOM_Y) > 1.5) {
        const gLine = document.createElementNS(SVG_NS, 'line');
        gLine.setAttribute('x1', '0');
        gLine.setAttribute('y1', ty.toFixed(1));
        gLine.setAttribute('x2', String(viewW));
        gLine.setAttribute('y2', ty.toFixed(1));
        gridGroup.appendChild(gLine);
      }

      const labelEl = document.createElementNS(SVG_NS, 'text');
      labelEl.setAttribute('x', '0');
      labelEl.setAttribute('y', (ty - 3.5).toFixed(1));
      labelEl.setAttribute('text-anchor', 'start');
      labelEl.setAttribute('class', 'sstep-axis-label is-y-inline');
      labelEl.textContent = formatYAxisTick(metric, tv, yScale.step);
      axesGroup.appendChild(labelEl);
    }

    const xTickEntries = [];
    if (isSingle) {
      xTickEntries.push({
        xv: Math.round(xMin),
        tickX: mapX(xMin),
        labelX: mapX(xMin),
        anchor: 'middle',
      });
    } else {
      xTickEntries.push({
        xv: Math.round(xMin),
        tickX: plotLeft,
        labelX: 0,
        anchor: 'start',
      });
      const interiorTicks = computeNiceXStepTicks(xs);
      for (const xv of interiorTicks) {
        if (xv <= xMin || xv >= xMax) continue;
        const tx = mapX(xv);
        if (tx < plotLeft + 38 || tx > plotRight - 38) continue;
        xTickEntries.push({
          xv,
          tickX: tx,
          labelX: tx,
          anchor: 'middle',
        });
      }
      xTickEntries.push({
        xv: Math.round(xMax),
        tickX: plotRight,
        labelX: viewW,
        anchor: 'end',
      });
    }

    for (const xt of xTickEntries) {
      const tickMark = document.createElementNS(SVG_NS, 'line');
      tickMark.setAttribute('x1', xt.tickX.toFixed(1));
      tickMark.setAttribute('y1', String(BOTTOM_Y));
      tickMark.setAttribute('x2', xt.tickX.toFixed(1));
      tickMark.setAttribute('y2', (BOTTOM_Y + 3.2).toFixed(1));
      tickMark.setAttribute('class', 'sstep-axis-tick');
      axesGroup.appendChild(tickMark);

      const labelEl = document.createElementNS(SVG_NS, 'text');
      labelEl.setAttribute('x', xt.labelX.toFixed(1));
      labelEl.setAttribute('y', (BOTTOM_Y + 13.5).toFixed(1));
      labelEl.setAttribute('text-anchor', xt.anchor);
      labelEl.setAttribute('class', 'sstep-axis-label');
      labelEl.textContent = showAgentPrefix ? `${xt.xv}` : `#${xt.xv}`;
      axesGroup.appendChild(labelEl);
    }
  }

  /**
   * @param {{
   *   steps: Array<object>,
   *   modelGroupKey?: string,
   *   modelGroupKeys?: string[]|null,
   *   modelColorByGroup?: Map<string, string>|null,
   *   metric: 'tps'|'ttft'|'cache'|'cost',
   *   showAgentPrefix?: boolean,
   *   displaySettings?: object,
   * }} params
   * @returns {{ sampleCount: number, summaryBadge: string }}
   */
  function update({
    steps = [],
    modelGroupKey = '__all__',
    modelGroupKeys = null,
    modelColorByGroup = null,
    metric = 'tps',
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

    patchStyleVar(rootEl, '--sstep-fit-accent', 'var(--ctx-cached)');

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

    const locale = getEffectiveLocale();
    patchText(emptyHintEl, t('chart.fit.empty'));
    patchText(obsLegendTextEl, t('chart.fit.observed'));
    patchText(olsLegendTextEl, t('chart.fit.olsLinear'));

    const extColorSig = modelColorByGroup
      ? Array.from(modelColorByGroup.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join(',')
      : '';
    let preStepParts = `${steps.length}:`;
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i];
      if (!s || typeof s !== 'object') continue;
      const metricRaw =
        metric === 'tps'
          ? s.tokPerSec ?? ''
          : metric === 'ttft'
            ? s.ttftSec ?? ''
            : metric === 'cache'
              ? s.cacheHitPct ?? ''
              : s.costUsd ?? '';
      preStepParts += `${s.stepIndex ?? i},${s.agentIndex ?? 0},${s.isFailedAttemptStep ? 1 : 0},${s.isCompactionStep ? 1 : 0},${s.modelKey || s.modelShort || s.modelLabel || ''},${metricRaw},${s.contextTokens || 0},${s.cacheHitPct ?? ''},${s.anomalySig || ''};`;
    }
    const tokenUnitSig = getEffectiveTokenUnitSig(locale);
    const dataPreSig = `${locale}|${tokenUnitSig}|${metric}|${showAgentPrefix}|${buildModelDisplaySettingsSig(displaySettings)}|${targetKeys.join(',')}|${extColorSig}|${preStepParts}`;
    if (dataPreSig === lastDataPreSig && cachedPrepared) {
      if (lastRenderedViewW !== viewW) {
        renderProjectedFromPrepared(cachedPrepared, { skipMorph: _skipMorph });
      }
      return {
        sampleCount: cachedPrepared.sampleCount,
        summaryBadge: cachedPrepared.summaryBadge,
      };
    }

    const matchedItems = [];
    const modelDispCache = new Map();
    let prevXVal = -Infinity;
    for (let idx = 0; idx < steps.length; idx++) {
      const st = steps[idx];
      if (!st || typeof st !== 'object') continue;
      let globalX = showAgentPrefix ? idx + 1 : Number(st.stepIndex ?? idx + 1);
      if (!Number.isFinite(globalX) || globalX <= prevXVal) {
        globalX = prevXVal === -Infinity ? idx + 1 : prevXVal + 1;
      }
      prevXVal = globalX;

      const gk = getStepModelGroupKey(st);
      if (st?.isFailedAttemptStep || (!isPooledAll && !targetKeySet.has(gk))) {
        continue;
      }
      let valid = false;
      let rawVal = 0;
      if (metric === 'tps') {
        valid = !st.isCompactionStep && Number.isFinite(st.tokPerSec) && st.tokPerSec > 0;
        rawVal = valid ? Number(st.tokPerSec) : 0;
      } else if (metric === 'ttft') {
        valid = !st.isCompactionStep && Number.isFinite(st.ttftSec) && st.ttftSec >= 0;
        rawVal = valid ? Number(st.ttftSec) : 0;
      } else if (metric === 'cache') {
        valid = !st.isCompactionStep && Number.isFinite(st.cacheHitPct) && st.cacheHitPct >= 0;
        rawVal = valid ? Number(st.cacheHitPct) : 0;
      } else if (metric === 'cost') {
        valid = Number.isFinite(Number(st.costUsd)) && Number(st.costUsd) >= 0;
        rawVal = valid ? Number(st.costUsd) : 0;
      }
      if (valid) {
        const dispKey = `${st.modelKey || ''}|${st.baseModelShort || st.modelShort || ''}|${st.baseModelLabel || st.modelLabel || ''}|${st.baseModelUpstream || st.modelUpstream || st.upstreamModel || ''}|${st.responseModel || ''}|${st.isCompactionStep ? 1 : 0}`;
        let disp = modelDispCache.get(dispKey);
        if (!disp) {
          disp = resolveModelDisplayInfo(st, displaySettings, { fallback: '—' });
          modelDispCache.set(dispKey, disp);
        }
        matchedItems.push({
          st,
          gk,
          xVal: globalX,
          rawVal,
          stepTag: formatStepAxisTag(st, showAgentPrefix),
          modelText: disp.baseText || disp.text,
          anomalySummary: st.anomaly ? formatStepAnomalyInlineSummary(st.anomaly) : '',
          anomalySeverity: st.anomaly?.severity || '',
        });
      }
    }

    if (fitCacheMetric !== metric) {
      fitCache.clear();
      fitCacheMetric = metric;
    }
    for (const key of fitCache.keys()) {
      if (isMultiCompare ? !targetKeySet.has(key) : key !== null) fitCache.delete(key);
    }

    if (matchedItems.length === 0) {
      fitCache.clear();
      fitMorphCtrl.reset();
      cachedPrepared = null;
      lastDataPreSig = '';
      lastLegendDataSig = '';
      lastRenderedViewW = 0;
      lastFitMode = '';
      lastSingleFitKey = '';
      currentSamples = [];
      lastSig = 'empty';
      patchAttr(ciBandPath, 'd', '');
      patchAttr(fitPath, 'd', '');
      patchAttr(olsLine, 'hidden', true);
      for (const nodes of multiFitNodesByKey.values()) {
        nodes.bandEl.remove();
        nodes.curveEl.remove();
      }
      while (gridGroup.firstChild) gridGroup.removeChild(gridGroup.firstChild);
      while (axesGroup.firstChild) axesGroup.removeChild(axesGroup.firstChild);
      clearScatterCircles();
      patchAttr(singleLegendEl, 'hidden', false);
      patchAttr(multiLegendEl, 'hidden', true);
      patchAttr(emptyHintEl, 'hidden', false);
      patchText(fitMethodLabelEl, t('chart.fit.loess'));
      patchText(fitStatsEl, 'n = 0');
      clearHover();
      return { sampleCount: 0, summaryBadge: t('chart.fit.zeroSamples') };
    }

    patchAttr(emptyHintEl, 'hidden', true);
    const minBound = 0;
    const maxBound = metric === 'cache' ? 100 : Infinity;

    // 分支 A：多模型同图独立拟合曲线对比模式（勾选 >= 2 个模型）
    if (isMultiCompare) {
      const seriesList = [];
      for (let kIdx = 0; kIdx < targetKeys.length; kIdx++) {
        const key = targetKeys[kIdx];
        const items = matchedItems.filter((it) => it.gk === key);
        if (items.length === 0) continue;
        const xs = items.map((d) => d.xVal);
        const rawYs = items.map((d) => d.rawVal);
        const pubFit = reusePublicationFit(key, xs, rawYs, maxBound, true);
        const colorVar =
          modelColorByGroup?.get(key) || MODEL_COLOR_VARS[kIdx % MODEL_COLOR_VARS.length];
        seriesList.push({
          key,
          label: items[0].modelText || key,
          colorVar,
          items,
          xs,
          rawYs,
          pubFit,
        });
      }

      const allXs = matchedItems.map((d) => d.xVal);
      let dataMin = Infinity;
      let dataMax = -Infinity;
      for (const s of seriesList) {
        for (const v of s.rawYs) {
          if (v < dataMin) dataMin = v;
          if (v > dataMax) dataMax = v;
        }
        for (const g of s.pubFit.grid) {
          if (g.ciLow < dataMin) dataMin = g.ciLow;
          if (g.ciHigh > dataMax) dataMax = g.ciHigh;
        }
      }

      const yScale = computeNiceYScale(dataMin, dataMax, {
        minBound,
        maxBound,
        tickCount: 4,
      });
      const yRange = Math.max(1e-9, yScale.max - yScale.min);
      const mapY = (v) =>
        BOTTOM_Y - ((clampValue(v, yScale.min, yScale.max) - yScale.min) / yRange) * SPAN_Y;

      const xMin = allXs[0];
      const xMax = allXs[allXs.length - 1];
      const isSingle = matchedItems.length === 1 || xMax - xMin <= 1e-9;

      let totalSampleCount = 0;
      for (const s of seriesList) {
        const baseSamples = s.items.map((item, i) => {
          const rawY = mapY(item.rawVal);
          const fitVal = s.pubFit.sampleFits[i];
          const fitY = mapY(fitVal);
          return {
            ...item,
            x: 0,
            rawY,
            fitVal,
            fitY,
            ciLow: s.pubFit.sampleCiLow[i],
            ciHigh: s.pubFit.sampleCiHigh[i],
            ciHalf: s.pubFit.sampleCiHalf[i],
            seriesColor: s.colorVar,
            compareHint: '',
            _compareHintReady: false,
            _peerSeriesList: seriesList,
            _seriesKey: s.key,
            _metric: metric,
          };
        });
        s.baseSamples = baseSamples;
        totalSampleCount += baseSamples.length;
      }

      const dataSig =
        `multi|${locale}|${tokenUnitSig}|${targetKeys.join(',')}|${metric}|${showAgentPrefix}|${yScale.min.toFixed(4)}|${yScale.max.toFixed(4)}|` +
        seriesList
          .map(
            (s) =>
              `${s.key}:${s.colorVar}:` +
              s.baseSamples
                .map(
                  (p) =>
                    `${p.xVal}:${p.rawVal.toFixed(3)}:${p.fitVal.toFixed(3)}:${p.st?.anomalySig || ''}`
                )
                .join(',')
          )
          .join('||');

      const fitStatsTitle = seriesList
        .map((s) => {
          const rSign = s.pubFit.r >= 0 ? '+' : '';
          return `${s.label}: n=${s.baseSamples.length}, r=${rSign}${s.pubFit.r.toFixed(2)}, R²=${s.pubFit.r2.toFixed(2)}`;
        })
        .join(' | ');
      const fitStatsText =
        seriesList.length <= 2
          ? seriesList.map((s) => `R²=${s.pubFit.r2.toFixed(2)}`).join(' · ')
          : t('chart.fit.curvesCount', { count: seriesList.length });
      const summaryBadge = t('chart.fit.multiBadge', {
        steps: totalSampleCount,
        models: seriesList.length,
      });

      cachedPrepared = {
        isMultiCompare: true,
        locale,
        metric,
        showAgentPrefix,
        minBound,
        maxBound,
        yScale,
        yRange,
        allXs,
        xMin,
        xMax,
        isSingle,
        seriesList,
        dataSig,
        fitStatsText,
        fitStatsTitle,
        sampleCount: totalSampleCount,
        summaryBadge,
      };
      lastDataPreSig = dataPreSig;
      renderProjectedFromPrepared(cachedPrepared, { skipMorph: _skipMorph });
      return { sampleCount: totalSampleCount, summaryBadge };
    }

    // 分支 B：单模型或整体合并单曲线模式
    const nextSingleFitKey = isPooledAll ? '__all__' : targetKeys[0] || '__all__';
    const filtered = matchedItems;
    const xs = filtered.map((d) => d.xVal);
    const rawYs = filtered.map((d) => d.rawVal);
    const pubFit = reusePublicationFit(null, xs, rawYs, maxBound, false);

    let dataMin = Infinity;
    let dataMax = -Infinity;
    for (let i = 0; i < filtered.length; i++) {
      if (rawYs[i] < dataMin) dataMin = rawYs[i];
      if (rawYs[i] > dataMax) dataMax = rawYs[i];
    }
    for (const g of pubFit.grid) {
      if (g.ciLow < dataMin) dataMin = g.ciLow;
      if (g.ciHigh > dataMax) dataMax = g.ciHigh;
    }

    const yScale = computeNiceYScale(dataMin, dataMax, {
      minBound,
      maxBound,
      tickCount: 4,
    });
    const yRange = Math.max(1e-9, yScale.max - yScale.min);
    const mapY = (v) =>
      BOTTOM_Y - ((clampValue(v, yScale.min, yScale.max) - yScale.min) / yRange) * SPAN_Y;

    const xMin = xs[0];
    const xMax = xs[xs.length - 1];
    const isSingle = filtered.length === 1 || xMax - xMin <= 1e-9;

    const baseSamples = filtered.map((item, i) => {
      const rawY = mapY(item.rawVal);
      const fitVal = pubFit.sampleFits[i];
      const fitY = mapY(fitVal);
      return {
        ...item,
        x: 0,
        rawY,
        fitVal,
        fitY,
        ciLow: pubFit.sampleCiLow[i],
        ciHigh: pubFit.sampleCiHigh[i],
        ciHalf: pubFit.sampleCiHalf[i],
        seriesColor: 'var(--accent-primary)',
        compareHint: '',
      };
    });

    const dataSig =
      `single|${locale}|${tokenUnitSig}|${targetKeys[0]}|${metric}|${showAgentPrefix}|${yScale.min.toFixed(4)}|${yScale.max.toFixed(4)}|` +
      baseSamples
        .map(
          (s) => `${s.xVal}:${s.rawVal.toFixed(4)}:${s.fitVal.toFixed(4)}:${s.st?.anomalySig || ''}`
        )
        .join('|');

    const summaryBadge = t('chart.fit.singleBadge', {
      steps: baseSamples.length,
      mean: formatChartMetricCompact(metric, pubFit.mean),
    });
    let fitStatsText = `n = ${baseSamples.length}`;
    let fitStatsTitle = '';
    if (baseSamples.length >= 2) {
      const rSign = pubFit.r >= 0 ? '+' : '';
      const slopeSign = pubFit.slope >= 0 ? '+' : '';
      fitStatsText = `r = ${rSign}${pubFit.r.toFixed(2)} · R² = ${pubFit.r2.toFixed(2)}`;
      fitStatsTitle = t('chart.fit.olsTitle', {
        slope: `${slopeSign}${pubFit.slope.toFixed(3)}`,
        intercept: pubFit.intercept.toFixed(2),
        sd: pubFit.sd.toFixed(2),
      });
    }

    cachedPrepared = {
      isMultiCompare: false,
      locale,
      metric,
      showAgentPrefix,
      minBound,
      maxBound,
      yScale,
      yRange,
      allXs: xs,
      xMin,
      xMax,
      isSingle,
      nextSingleFitKey,
      pubFit,
      baseSamples,
      fitMethodLabel: pubFit.method === 'LOESS' ? t('chart.fit.loess') : t('chart.fit.olsReg'),
      hideOlsLegend: filtered.length < 6,
      dataSig,
      fitStatsText,
      fitStatsTitle,
      sampleCount: baseSamples.length,
      summaryBadge,
    };
    lastDataPreSig = dataPreSig;
    renderProjectedFromPrepared(cachedPrepared, { skipMorph: _skipMorph });
    return { sampleCount: baseSamples.length, summaryBadge };
  }

  function renderProjectedFromPrepared(prepared, { skipMorph = false } = {}) {
    const {
      isMultiCompare,
      metric,
      showAgentPrefix,
      minBound,
      maxBound,
      yScale,
      yRange,
      allXs,
      xMin,
      xMax,
      isSingle,
      dataSig,
      fitStatsText,
      fitStatsTitle,
    } = prepared;

    const mapY = (v) =>
      BOTTOM_Y - ((clampValue(v, yScale.min, yScale.max) - yScale.min) / yRange) * SPAN_Y;
    const { plotLeft, plotRight, plotSpanX } = resolveFitBounds(viewW);
    const xSpan = xMax - xMin;
    const mapX = (xv) =>
      isSingle ? (plotLeft + plotRight) / 2 : plotLeft + ((xv - xMin) / xSpan) * plotSpanX;

    if (isMultiCompare) {
      const { seriesList } = prepared;
      patchAttr(singleLegendEl, 'hidden', true);
      patchAttr(multiLegendEl, 'hidden', false);
      patchAttr(ciBandPath, 'd', '');
      patchAttr(fitPath, 'd', '');
      patchAttr(olsLine, 'hidden', true);

      const combinedSamples = [];
      for (const s of seriesList) {
        const sSamples = s.baseSamples;
        for (let i = 0; i < sSamples.length; i += 1) {
          const sp = sSamples[i];
          sp.x = mapX(sp.xVal);
          combinedSamples.push(sp);
        }
      }
      combinedSamples.sort((a, b) => a.x - b.x || a.xVal - b.xVal);
      currentSamples = combinedSamples;

      const sig = `${viewW}|${dataSig}`;

      if (sig !== lastSig) {
        lastSig = sig;
        renderFitAxesAndGrid({
          yScale,
          mapY,
          mapX,
          xs: allXs,
          isSingle,
          plotLeft,
          plotRight,
          metric,
          showAgentPrefix,
        });

        const dotRadius =
          combinedSamples.length > 80 ? '1.8' : combinedSamples.length > 36 ? '2.1' : '2.4';
        const dedupOverdraw = combinedSamples.length > 200;
        const scatterSpecs = [];
        const anomalyOverlayDots = [];
        const activeFitKeys = new Set();
        const fitMorphItems = [];

        for (const s of seriesList) {
          const binCounts = dedupOverdraw ? new Map() : null;
          for (const sp of s.baseSamples) {
            if (sp.anomalySummary) {
              anomalyOverlayDots.push(sp);
              continue;
            }
            if (binCounts) {
              const binKey = (Math.round(sp.x * 2) << 11) ^ Math.round(sp.rawY * 2);
              const prevCnt = binCounts.get(binKey) || 0;
              if (prevCnt >= 6) continue;
              binCounts.set(binKey, prevCnt + 1);
            }
            scatterSpecs.push({
              cx: sp.x.toFixed(1),
              cy: sp.rawY.toFixed(1),
              className: 'sstep-scatter-dot is-multi',
              colorVar: s.colorVar,
            });
          }

          activeFitKeys.add(s.key);
          let nodes = multiFitNodesByKey.get(s.key);
          if (!nodes) {
            const bandEl = document.createElementNS(SVG_NS, 'path');
            bandEl.setAttribute('class', 'sstep-ci-band is-multi');
            const curveEl = document.createElementNS(SVG_NS, 'path');
            curveEl.setAttribute('class', 'sstep-fit-line');
            curveEl.setAttribute('fill', 'none');
            nodes = { bandEl, curveEl };
            multiFitNodesByKey.set(s.key, nodes);
          }
          patchStyleVar(nodes.bandEl, '--sstep-fit-accent', s.colorVar);
          patchStyleVar(nodes.curveEl, '--sstep-fit-accent', s.colorVar);

          if (s.baseSamples.length === 1) {
            const sp = s.baseSamples[0];
            const segHalf = Math.min(12, plotSpanX * 0.04);
            const x1 = Math.max(plotLeft, sp.x - segHalf);
            const x2 = Math.min(plotRight, sp.x + segHalf);
            const yStr = sp.fitY.toFixed(1);
            const flatCurveD = `M ${x1.toFixed(1)} ${yStr} L ${x2.toFixed(1)} ${yStr}`;
            nodes.bandEl.setAttribute('d', '');
            nodes.bandEl.remove();
            multiCurveGroup.appendChild(nodes.curveEl);
            fitMorphItems.push({
              key: `multi:${s.key}`,
              gridPts: [
                { x: x1, fitY: sp.fitY, lowY: sp.fitY, highY: sp.fitY },
                { x: x2, fitY: sp.fitY, lowY: sp.fitY, highY: sp.fitY },
              ],
              curveEl: nodes.curveEl,
              bandEl: null,
              olsEl: null,
              olsCoords: null,
              finalCurveD: flatCurveD,
              finalBandD: '',
            });
          } else {
            const gridPts = s.pubFit.grid.map((g) => ({
              x: mapX(g.x),
              fitY: mapY(g.fit),
              lowY: mapY(g.ciLow),
              highY: mapY(g.ciHigh),
            }));

            let bandD = '';
            if (s.baseSamples.length >= 3) {
              bandD = `M ${gridPts[0].x.toFixed(1)} ${gridPts[0].highY.toFixed(1)}`;
              for (let i = 1; i < gridPts.length; i++) {
                bandD += ` L ${gridPts[i].x.toFixed(1)} ${gridPts[i].highY.toFixed(1)}`;
              }
              for (let i = gridPts.length - 1; i >= 0; i--) {
                bandD += ` L ${gridPts[i].x.toFixed(1)} ${gridPts[i].lowY.toFixed(1)}`;
              }
              bandD += ' Z';
              multiBandGroup.appendChild(nodes.bandEl);
            } else {
              nodes.bandEl.setAttribute('d', '');
              nodes.bandEl.remove();
            }

            const curveD = buildPolylinePath(gridPts.map((p) => ({ x: p.x, y: p.fitY })));
            multiCurveGroup.appendChild(nodes.curveEl);
            fitMorphItems.push({
              key: `multi:${s.key}`,
              gridPts,
              curveEl: nodes.curveEl,
              bandEl: bandD ? nodes.bandEl : null,
              olsEl: null,
              olsCoords: null,
              finalCurveD: curveD,
              finalBandD: bandD,
            });
          }
        }

        for (const [k, nodes] of multiFitNodesByKey.entries()) {
          if (!activeFitKeys.has(k)) {
            nodes.bandEl.remove();
            nodes.curveEl.remove();
          }
        }
        if (lastFitMode === 'single') {
          const prevSingleGrid = fitMorphCtrl.getGrid('single');
          if (prevSingleGrid && prevSingleGrid.length > 0) {
            if (lastSingleFitKey && lastSingleFitKey !== '__all__') {
              fitMorphCtrl.seedGrid(`multi:${lastSingleFitKey}`, prevSingleGrid);
            } else {
              for (const s of seriesList) {
                fitMorphCtrl.seedGrid(`multi:${s.key}`, prevSingleGrid);
              }
            }
          }
        }
        lastFitMode = 'multi';
        lastSingleFitKey = '';
        fitMorphCtrl.morphFits({
          items: fitMorphItems,
          skipMorph,
          allowBaselineEntry: true,
          bottomY: BOTTOM_Y,
        });
        anomalyOverlayDots.sort((a, b) =>
          a.anomalySeverity === 'danger' ? 1 : b.anomalySeverity === 'danger' ? -1 : 0
        );
        for (const sp of anomalyOverlayDots) {
          scatterSpecs.push({
            cx: sp.x.toFixed(1),
            cy: sp.rawY.toFixed(1),
            className: `sstep-scatter-dot is-anomaly${sp.anomalySeverity === 'danger' ? ' is-danger' : ''}`,
            colorVar: '',
          });
        }
        syncScatterCircles(scatterSpecs, dotRadius);

        if (dataSig !== lastLegendDataSig) {
          lastLegendDataSig = dataSig;
          while (multiLegendEl.firstChild) multiLegendEl.removeChild(multiLegendEl.firstChild);
          for (const s of seriesList) {
            const swatch = h('span', { className: 'sstep-legend-line' });
            patchStyleVar(swatch, '--swatch-bg', s.colorVar);
            multiLegendEl.appendChild(
              h('span', { className: 'sstep-legend-item' }, [
                swatch,
                h('span', {
                  text: `${s.label} (${formatChartMetricCompact(metric, s.pubFit.mean)})`,
                }),
              ])
            );
          }
        }
      }

      patchText(fitStatsEl, fitStatsText);
      patchAttr(fitStatsEl, 'title', fitStatsTitle);

      if (hoveredIdx >= currentSamples.length) {
        clearHover();
      } else if (hoveredIdx >= 0) {
        showHoverAt(hoveredIdx, lastFitPointer, { forceRefresh: true });
      }
      lastRenderedViewW = viewW;
      return;
    }

    const { nextSingleFitKey, pubFit, baseSamples, fitMethodLabel, hideOlsLegend } = prepared;
    if (lastFitMode === 'multi') {
      const seedGrid =
        fitMorphCtrl.getGrid(`multi:${nextSingleFitKey}`) || fitMorphCtrl.getFirstGrid();
      if (seedGrid && seedGrid.length > 0) {
        fitMorphCtrl.seedGrid('single', seedGrid);
      }
    }
    lastFitMode = 'single';
    lastSingleFitKey = nextSingleFitKey;
    for (const nodes of multiFitNodesByKey.values()) {
      nodes.bandEl.remove();
      nodes.curveEl.remove();
    }
    patchAttr(singleLegendEl, 'hidden', false);
    patchAttr(multiLegendEl, 'hidden', true);
    patchText(fitMethodLabelEl, fitMethodLabel);
    patchAttr(olsLegendWrapEl, 'hidden', hideOlsLegend);

    for (let i = 0; i < baseSamples.length; i += 1) {
      baseSamples[i].x = mapX(baseSamples[i].xVal);
    }
    const samples = baseSamples;
    currentSamples = samples;

    const sig = `${viewW}|${dataSig}`;

    if (sig !== lastSig) {
      lastSig = sig;
      renderFitAxesAndGrid({
        yScale,
        mapY,
        mapX,
        xs: allXs,
        isSingle,
        plotLeft,
        plotRight,
        metric,
        showAgentPrefix,
      });

      // 2. 绘制半透明冷蓝灰实心观测散点（池化复用 SVG circle 节点，避免高频重建）
      const dotRadius = samples.length > 80 ? '1.8' : samples.length > 36 ? '2.1' : '2.4';
      const binCounts = samples.length > 200 ? new Map() : null;
      const scatterSpecs = [];
      const singleAnomalyDots = [];
      for (const s of samples) {
        if (s.anomalySummary) {
          singleAnomalyDots.push(s);
          continue;
        }
        if (binCounts) {
          const binKey = (Math.round(s.x * 2) << 11) ^ Math.round(s.rawY * 2);
          const prevCnt = binCounts.get(binKey) || 0;
          if (prevCnt >= 6) continue;
          binCounts.set(binKey, prevCnt + 1);
        }
        scatterSpecs.push({
          cx: s.x.toFixed(1),
          cy: s.rawY.toFixed(1),
          className: 'sstep-scatter-dot',
          colorVar: '',
        });
      }
      singleAnomalyDots.sort((a, b) =>
        a.anomalySeverity === 'danger' ? 1 : b.anomalySeverity === 'danger' ? -1 : 0
      );
      for (const s of singleAnomalyDots) {
        scatterSpecs.push({
          cx: s.x.toFixed(1),
          cy: s.rawY.toFixed(1),
          className: `sstep-scatter-dot is-anomaly${s.anomalySeverity === 'danger' ? ' is-danger' : ''}`,
          colorVar: '',
        });
      }
      syncScatterCircles(scatterSpecs, dotRadius);

      // 3. 绘制 95% CI 置信带闭合多边形和回归拟合曲线（支持 240ms 平滑连续形变，绝不向底部 X 轴填充面积）
      if (isSingle) {
        const yVal = samples[0].fitY;
        const yStr = yVal.toFixed(1);
        const flatCurveD = `M ${plotLeft.toFixed(1)} ${yStr} L ${plotRight.toFixed(1)} ${yStr}`;
        patchAttr(ciBandPath, 'd', '');
        patchAttr(olsLine, 'hidden', true);
        const flatGrid = Array.from({ length: 64 }, (_, gi) => ({
          x: plotLeft + (gi / 63) * plotSpanX,
          fitY: yVal,
          lowY: yVal,
          highY: yVal,
        }));
        fitMorphCtrl.morphFits({
          items: [
            {
              key: 'single',
              gridPts: flatGrid,
              curveEl: fitPath,
              bandEl: null,
              olsEl: null,
              olsCoords: null,
              finalCurveD: flatCurveD,
              finalBandD: '',
            },
          ],
          skipMorph,
        });
      } else {
        const gridPts = pubFit.grid.map((g) => ({
          x: mapX(g.x),
          fitY: mapY(g.fit),
          lowY: mapY(g.ciLow),
          highY: mapY(g.ciHigh),
        }));

        const curveD = buildPolylinePath(gridPts.map((p) => ({ x: p.x, y: p.fitY })));
        let bandD = '';
        if (samples.length >= 3) {
          bandD = `M ${gridPts[0].x.toFixed(1)} ${gridPts[0].highY.toFixed(1)}`;
          for (let i = 1; i < gridPts.length; i++) {
            bandD += ` L ${gridPts[i].x.toFixed(1)} ${gridPts[i].highY.toFixed(1)}`;
          }
          for (let i = gridPts.length - 1; i >= 0; i--) {
            bandD += ` L ${gridPts[i].x.toFixed(1)} ${gridPts[i].lowY.toFixed(1)}`;
          }
          bandD += ' Z';
        } else {
          patchAttr(ciBandPath, 'd', '');
        }

        const showOlsRef = samples.length >= 6;
        patchAttr(olsLine, 'hidden', !showOlsRef);
        let olsCoords = null;
        if (showOlsRef) {
          const olsStartVal = clampValue(pubFit.intercept + pubFit.slope * xMin, minBound, maxBound);
          const olsEndVal = clampValue(pubFit.intercept + pubFit.slope * xMax, minBound, maxBound);
          olsCoords = {
            x1: plotLeft,
            y1: mapY(olsStartVal),
            x2: plotRight,
            y2: mapY(olsEndVal),
          };
        }

        fitMorphCtrl.morphFits({
          items: [
            {
              key: 'single',
              gridPts,
              curveEl: fitPath,
              bandEl: bandD ? ciBandPath : null,
              olsEl: showOlsRef ? olsLine : null,
              olsCoords,
              finalCurveD: curveD,
              finalBandD: bandD,
            },
          ],
          skipMorph,
        });
      }
    }

    patchText(fitStatsEl, fitStatsText);
    patchAttr(fitStatsEl, 'title', fitStatsTitle);

    if (hoveredIdx >= samples.length) {
      clearHover();
    } else if (hoveredIdx >= 0) {
      showHoverAt(hoveredIdx, lastFitPointer, { forceRefresh: true });
    }
    lastRenderedViewW = viewW;
  }

  return { el: rootEl, update, destroy };
}
