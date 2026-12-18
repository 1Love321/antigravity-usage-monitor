/**
 * @fileoverview Per-model 24-hour local congestion radar matrix.
 * Each model renders its own 24-hour strip scored against its own baseline TTFT
 * plus absolute latency guard and server anomaly/429 rate, sharing one axis and
 * one floating tooltip controller.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchText,
} from '../../core/domPatch.js';
import { formatPctNumber, formatSpeedMetric } from '../../core/formatters.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import {
  computeModelHourlyCongestionScore,
  formatCompactCapsuleTtft,
  resolveCongestionTier,
} from '../../../shared/telemetry-display-rules.mjs';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { createFloatingChartTooltipController } from '../charts/chartTooltip.js';
import {
  bindCanvasSubEditable,
  syncCanvasSubRestoreBar,
} from '../../registries/consumptionRegistry.js';

export { resolveCongestionTier };

export const DEFAULT_VISIBLE_RADAR_MODELS = 5;
const RADAR_AXIS_HOURS = [0, 6, 12, 18, 23];

function padHour2(hour) {
  return String(Math.max(0, Math.min(23, Math.floor(Number(hour) || 0)))).padStart(2, '0');
}

export function formatHourRangeLabel(hour) {
  const hStr = padHour2(hour);
  return `${hStr}:00–${hStr}:59`;
}

function toFiniteNonNeg(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function createEmptyHourEntry(hour) {
  return {
    hour,
    calls: 0,
    ttftSamples: 0,
    p50TtftSec: null,
    p90TtftSec: null,
    avgTtftSec: null,
    avgTps: null,
    rateLimitCount: 0,
    severeAnomalyCount: 0,
    anomalyRatePct: 0,
    congestionScore: null,
  };
}

/**
 * Merges backend `modelCongestion` records according to active model display rules
 * (e.g., hiding reasoning tiers or displaying raw upstream IDs) and recalculates
 * merged hourly scores using the shared per-model scoring formula.
 *
 * @param {Array<object>} rawModels
 * @param {object} displaySettings
 * @param {Map<string, string>|null} modelColorMap
 * @returns {Array<object>}
 */
export function mergeModelCongestionForDisplay(rawModels = [], displaySettings = {}) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return [];
  const byDisplay = new Map();

  for (let i = 0; i < rawModels.length; i += 1) {
    const m = rawModels[i];
    if (!m || typeof m !== 'object' || !(Number(m.calls) > 0)) continue;
    const rawHourly = Array.isArray(m.hourly) ? m.hourly : [];
    if (rawHourly.length === 0) continue;

    const disp = resolveModelDisplayInfo(m, displaySettings, { preferLabelInShort: true });
    const key = String(disp.text || m.label || m.shortName || '—').trim() || '—';

    const calls = Math.max(0, Math.floor(Number(m.calls || 0)));
    const baselineSamples = Math.max(0, Math.floor(Number(m.baselineSamples || 0)));
    const baseWeight = baselineSamples > 0 ? baselineSamples : calls;
    const baseTtft = toFiniteNonNeg(m.baselineTtftSec);
    const baseP90 = toFiniteNonNeg(m.baselineP90TtftSec);
    const rateLimitCount = Math.max(0, Math.floor(Number(m.rateLimitCount || 0)));
    const severeAnomalyCount = Math.max(0, Math.floor(Number(m.severeAnomalyCount || 0)));

    let acc = byDisplay.get(key);
    if (!acc) {
      acc = {
        baseItem: m,
        mergedCount: 1,
        displayText: key,
        firstTitle: disp.title || key,
        titleSet: new Set(disp.title ? [disp.title] : []),
        sourceLabels: m.label ? [m.label] : [],
        calls,
        baselineSamples,
        baseWeightedSum: baseTtft !== null ? baseTtft * baseWeight : 0,
        baseWeight: baseTtft !== null ? baseWeight : 0,
        baseP90WeightedSum: baseP90 !== null ? baseP90 * baseWeight : 0,
        baseP90Weight: baseP90 !== null ? baseWeight : 0,
        rateLimitCount,
        severeAnomalyCount,
        hourlyMap: new Map(),
      };
      byDisplay.set(key, acc);
    } else {
      acc.mergedCount += 1;
      if (disp.title) acc.titleSet.add(disp.title);
      if (m.label && !acc.sourceLabels.includes(m.label)) acc.sourceLabels.push(m.label);
      acc.calls += calls;
      acc.baselineSamples += baselineSamples;
      if (baseTtft !== null) {
        acc.baseWeightedSum += baseTtft * baseWeight;
        acc.baseWeight += baseWeight;
      }
      if (baseP90 !== null) {
        acc.baseP90WeightedSum += baseP90 * baseWeight;
        acc.baseP90Weight += baseWeight;
      }
      acc.rateLimitCount += rateLimitCount;
      acc.severeAnomalyCount += severeAnomalyCount;
    }

    for (let j = 0; j < rawHourly.length; j += 1) {
      const hItem = rawHourly[j];
      const hr = Number(hItem?.hour);
      if (!Number.isInteger(hr) || hr < 0 || hr > 23) continue;
      const hCalls = Math.max(0, Math.floor(Number(hItem.calls || 0)));
      if (hCalls <= 0) continue;

      const ttftSamples = Math.max(0, Math.floor(Number(hItem.ttftSamples || 0)));
      const tWeight = ttftSamples > 0 ? ttftSamples : hCalls;
      const p50 = toFiniteNonNeg(hItem.p50TtftSec);
      const p90 = toFiniteNonNeg(hItem.p90TtftSec);
      const avg = toFiniteNonNeg(hItem.avgTtftSec);
      const speedTokens = Math.max(0, Number(hItem.speedTokens || 0));
      const speedSeconds = Math.max(0, Number(hItem.speedSeconds || 0));
      const hasExactSpeed = speedSeconds > 0 && speedTokens >= 0;
      const avgTps =
        hItem.avgTps !== null && hItem.avgTps !== undefined && Number(hItem.avgTps) > 0
          ? Number(hItem.avgTps)
          : null;
      const hRl = Math.max(0, Math.floor(Number(hItem.rateLimitCount || 0)));
      const hSevere = Math.max(0, Math.floor(Number(hItem.severeAnomalyCount || 0)));

      let hb = acc.hourlyMap.get(hr);
      if (!hb) {
        hb = {
          hour: hr,
          mergedParts: 1,
          rawItem: hItem,
          calls: hCalls,
          ttftSamples,
          p50Sum: p50 !== null ? p50 * tWeight : 0,
          p50Weight: p50 !== null ? tWeight : 0,
          p90Sum: p90 !== null ? p90 * tWeight : 0,
          p90Weight: p90 !== null ? tWeight : 0,
          avgSum: avg !== null ? avg * tWeight : 0,
          avgWeight: avg !== null ? tWeight : 0,
          allSpeedExact: avgTps === null || hasExactSpeed,
          speedTokens: hasExactSpeed ? speedTokens : 0,
          speedSeconds: hasExactSpeed ? speedSeconds : 0,
          tpsSum: avgTps !== null ? avgTps * hCalls : 0,
          tpsWeight: avgTps !== null ? hCalls : 0,
          rateLimitCount: hRl,
          severeAnomalyCount: hSevere,
        };
        acc.hourlyMap.set(hr, hb);
      } else {
        hb.mergedParts += 1;
        hb.calls += hCalls;
        hb.ttftSamples += ttftSamples;
        if (p50 !== null) {
          hb.p50Sum += p50 * tWeight;
          hb.p50Weight += tWeight;
        }
        if (p90 !== null) {
          hb.p90Sum += p90 * tWeight;
          hb.p90Weight += tWeight;
        }
        if (avg !== null) {
          hb.avgSum += avg * tWeight;
          hb.avgWeight += tWeight;
        }
        if (avgTps !== null && !hasExactSpeed) hb.allSpeedExact = false;
        if (hasExactSpeed) {
          hb.speedTokens += speedTokens;
          hb.speedSeconds += speedSeconds;
        }
        if (avgTps !== null) {
          hb.tpsSum += avgTps * hCalls;
          hb.tpsWeight += hCalls;
        }
        hb.rateLimitCount += hRl;
        hb.severeAnomalyCount += hSevere;
      }
    }
  }

  return Array.from(byDisplay.values())
    .sort((a, b) => b.calls - a.calls || a.displayText.localeCompare(b.displayText))
    .map((acc) => {
      const baselineTtftSec =
        acc.mergedCount === 1
          ? toFiniteNonNeg(acc.baseItem.baselineTtftSec)
          : acc.baseWeight > 0
            ? +(acc.baseWeightedSum / acc.baseWeight).toFixed(2)
            : null;
      const baselineP90TtftSec =
        acc.mergedCount === 1
          ? toFiniteNonNeg(acc.baseItem.baselineP90TtftSec)
          : acc.baseP90Weight > 0
            ? +(acc.baseP90WeightedSum / acc.baseP90Weight).toFixed(2)
            : null;

      const hourly24 = Array.from({ length: 24 }, (_, hour) => {
        const hb = acc.hourlyMap.get(hour);
        if (!hb) return createEmptyHourEntry(hour);

        if (acc.mergedCount === 1 && hb.mergedParts === 1 && hb.rawItem) {
          const r = hb.rawItem;
          return {
            hour,
            calls: hb.calls,
            ttftSamples: hb.ttftSamples,
            p50TtftSec: toFiniteNonNeg(r.p50TtftSec),
            p90TtftSec: toFiniteNonNeg(r.p90TtftSec),
            avgTtftSec: toFiniteNonNeg(r.avgTtftSec),
            avgTps:
              r.avgTps !== null && r.avgTps !== undefined && Number.isFinite(Number(r.avgTps))
                ? Number(r.avgTps)
                : null,
            rateLimitCount: hb.rateLimitCount,
            severeAnomalyCount: hb.severeAnomalyCount,
            anomalyRatePct:
              hb.calls > 0 ? +((hb.severeAnomalyCount / hb.calls) * 100).toFixed(1) : 0,
            congestionScore:
              r.congestionScore !== null &&
              r.congestionScore !== undefined &&
              Number.isFinite(Number(r.congestionScore))
                ? Number(r.congestionScore)
                : null,
          };
        }

        const p50TtftSec = hb.p50Weight > 0 ? +(hb.p50Sum / hb.p50Weight).toFixed(2) : null;
        const p90TtftSec = hb.p90Weight > 0 ? +(hb.p90Sum / hb.p90Weight).toFixed(2) : null;
        const avgTtftSec = hb.avgWeight > 0 ? +(hb.avgSum / hb.avgWeight).toFixed(2) : null;
        const rawTps =
          hb.allSpeedExact && hb.speedSeconds > 0
            ? hb.speedTokens / hb.speedSeconds
            : hb.tpsWeight > 0
              ? hb.tpsSum / hb.tpsWeight
              : null;
        const avgTps = rawTps !== null ? +rawTps.toFixed(1) : null;
        const anomalyRatePct =
          hb.calls > 0 ? +((hb.severeAnomalyCount / hb.calls) * 100).toFixed(1) : 0;
        const congestionScore = computeModelHourlyCongestionScore({
          calls: hb.calls,
          ttftSamples: hb.ttftSamples,
          p50TtftSec,
          avgTtftSec,
          p90TtftSec,
          baselineTtftSec,
          baselineSamples: acc.baselineSamples,
          rateLimitCount: hb.rateLimitCount,
          severeAnomalyCount: hb.severeAnomalyCount,
        });
        return {
          hour,
          calls: hb.calls,
          ttftSamples: hb.ttftSamples,
          p50TtftSec,
          p90TtftSec,
          avgTtftSec,
          avgTps,
          rateLimitCount: hb.rateLimitCount,
          severeAnomalyCount: hb.severeAnomalyCount,
          anomalyRatePct,
          congestionScore,
        };
      });

      return {
        key: acc.displayText,
        displayText: acc.displayText,
        displayTitle:
          acc.mergedCount === 1
            ? acc.firstTitle
            : Array.from(acc.titleSet).join(' / ') || acc.displayText,
        calls: acc.calls,
        baselineTtftSec,
        baselineP90TtftSec,
        baselineSamples: acc.baselineSamples,
        rateLimitCount: acc.rateLimitCount,
        severeAnomalyCount: acc.severeAnomalyCount,
        hourly24,
      };
    });
}

function createModelRadarRow(previewEditable = false) {
  const nameEl = h('span', { className: 'mcr-model-name' });
  const identityEl = h('div', { className: 'mcr-model-id' }, [nameEl]);

  const cells = [];
  for (let hour = 0; hour < 24; hour += 1) {
    const cell = h('span', {
      className: 'mcr-cell is-lv-empty',
      role: previewEditable ? null : 'button',
      tabindex: previewEditable ? null : '0',
      'data-hour': String(hour),
    });
    cells.push(cell);
  }
  const stripEl = h('div', { className: 'mcr-strip' }, cells);
  const baselineEl = h('span', { className: 'mcr-baseline text-mono' });

  const rowEl = h('div', { className: 'mcr-row' }, [identityEl, stripEl, baselineEl]);
  return {
    el: rowEl,
    refs: {
      rowEl,
      nameEl,
      identityEl,
      stripEl,
      cells,
      baselineEl,
    },
  };
}

function updateModelRadarRow(refs, item) {
  patchAttr(refs.rowEl, 'data-model-key', item.key);
  patchText(refs.nameEl, item.displayText || '—');
  patchAttr(
    refs.identityEl,
    'title',
    `${item.displayTitle || item.displayText} · ${t('cons.callsCount', { calls: item.calls })}`
  );
  patchAttr(
    refs.stripEl,
    'aria-label',
    t('bench.rowStripAria', { model: item.displayText || '—' })
  );

  const hasBase = item.baselineTtftSec !== null && Number.isFinite(Number(item.baselineTtftSec));
  const hasBaseP90 =
    item.baselineP90TtftSec !== null && Number.isFinite(Number(item.baselineP90TtftSec));
  patchText(refs.baselineEl, hasBase ? formatCompactCapsuleTtft(item.baselineTtftSec) : '—');
  patchAttr(
    refs.baselineEl,
    'title',
    hasBase && hasBaseP90
      ? t('bench.rowBaselineTipP90', {
          p50: formatCompactCapsuleTtft(item.baselineTtftSec),
          p90: formatCompactCapsuleTtft(item.baselineP90TtftSec),
          calls: item.calls,
        })
      : hasBase
        ? t('bench.rowBaselineTip', {
            p50: formatCompactCapsuleTtft(item.baselineTtftSec),
            calls: item.calls,
          })
        : t('cons.callsCount', { calls: item.calls })
  );

  for (let hour = 0; hour < 24; hour += 1) {
    const hItem = item.hourly24[hour];
    const tier = resolveCongestionTier(hItem.congestionScore);
    const hasAnyCalls = hItem.calls > 0;
    const cell = refs.cells[hour];
    patchClasses(cell, {
      'is-lv-empty': tier === 'empty',
      'is-lv-low': tier === 'low',
      'is-lv-moderate': tier === 'moderate',
      'is-lv-warn': tier === 'warn',
      'is-lv-danger': tier === 'danger',
      'has-calls': hasAnyCalls,
    });
    patchAttr(cell, 'data-tier', tier);
    patchAttr(cell, 'data-calls', String(hItem.calls));
  }
}

function buildRowSignature(item, localeSig) {
  let hourlySig = '';
  for (let i = 0; i < 24; i += 1) {
    const hItem = item.hourly24[i];
    if (hItem.calls > 0) {
      hourlySig += `${i}:${hItem.calls}:${hItem.congestionScore ?? ''}:${hItem.p50TtftSec ?? ''}:${hItem.p90TtftSec ?? ''}:${hItem.rateLimitCount}|`;
    }
  }
  return `${localeSig}|${item.key}|${item.displayTitle}|${item.calls}|${item.baselineTtftSec ?? ''}|${item.baselineP90TtftSec ?? ''}|${hourlySig}`;
}

export const ModelCongestionCard = defineComponent({
  name: 'ModelCongestionCard',
  setup({ props, onCleanup }) {
    const previewEditable = Boolean(props?.previewEditable);
    const onClickSubElement =
      typeof props?.onClickSubElement === 'function' ? props.onClickSubElement : null;
    const onRestoreSubElement =
      typeof props?.onRestoreSubElement === 'function' ? props.onRestoreSubElement : null;
    let showAll = false;
    let hoveredModelKey = '';
    let hoveredHour = -1;
    let hoveredCellEl = null;
    let hoveredRowEl = null;
    let latestState = {
      modelCongestion: [],
      displaySettings: {},
      rangeLabel: '',
      dateSpan: '',
      config: null,
    };
    const modelByKey = new Map();

    // 1. Header: title + active range badge on left, compact 4-tier legend on right
    const titleEl = h('span', { text: t('bench.radarTitle') });
    const rangeBadgeEl = h('span', { className: 'cons-badge', hidden: true });
    const legEmptyEl = h('span', { text: t('bench.legendEmpty') });
    const legSmoothEl = h('span', { text: t('bench.legendSmooth') });
    const legWarnEl = h('span', { text: t('bench.legendWarn') });
    const legDangerEl = h('span', { text: t('bench.legendDanger') });
    const legendEl = h('div', { className: 'mcr-legend' }, [
      h('span', { className: 'mcr-legend-item' }, [
        h('span', { className: 'mcr-swatch is-lv-empty' }),
        legEmptyEl,
      ]),
      h('span', { className: 'mcr-legend-item' }, [
        h('span', { className: 'mcr-swatch is-lv-low' }),
        legSmoothEl,
      ]),
      h('span', { className: 'mcr-legend-item' }, [
        h('span', { className: 'mcr-swatch is-lv-warn' }),
        legWarnEl,
      ]),
      h('span', { className: 'mcr-legend-item' }, [
        h('span', { className: 'mcr-swatch is-lv-danger' }),
        legDangerEl,
      ]),
    ]);

    // 2. Column Header (aligned to the exact 3-column grid of every model row)
    const colModelEl = h('span', { className: 'mcr-col-label', text: t('bench.colModel') });
    const axisTicksEl = h(
      'div',
      { className: 'mcr-axis-ticks text-mono' },
      RADAR_AXIS_HOURS.map((hr) => h('span', { text: padHour2(hr) }))
    );
    const colBaseEl = h('span', {
      className: 'mcr-col-label mcr-col-base',
      text: t('bench.colBaseline'),
      title: t('bench.colBaselineTip'),
    });
    const axisRowEl = h('div', { className: 'mcr-axis-row' }, [colModelEl, axisTicksEl, colBaseEl]);

    // 3. Per-Model Matrix List & Shared Floating Tooltip
    const listEl = h('div', { className: 'mcr-list' });

    const tipModelEl = h('span', { className: 'mcr-tip-model' });
    const tipTimeEl = h('span', { className: 'trend-tip-time text-mono' });
    const tipCallsEl = h('span', { className: 'trend-tip-calls text-mono' });
    const tipScoreEl = h('span', { className: 'mcr-tip-score text-mono' });
    const tipBaseEl = h('span', { className: 'mcr-tip-base text-mono', hidden: true });
    const tipMetaRowEl = h('div', { className: 'mcr-tip-meta' }, [tipScoreEl, tipBaseEl]);

    const tipTtftLblEl = h('span', {
      className: 'trend-tip-stat-label',
      text: t('bench.tipTtftLabel'),
    });
    const tipTtftValEl = h('strong', { className: 'trend-tip-stat-val text-mono' });
    const tipSpeedLblEl = h('span', {
      className: 'trend-tip-stat-label',
      text: t('bench.tipSpeedLabel'),
    });
    const tipSpeedValEl = h('strong', { className: 'trend-tip-stat-val text-mono' });
    const tipAnomLblEl = h('span', {
      className: 'trend-tip-stat-label',
      text: t('bench.tipAnomalyLabel'),
    });
    const tipAnomValEl = h('strong', { className: 'trend-tip-stat-val text-mono' });
    const tipStatsGridEl = h('div', { className: 'trend-tip-sub is-grid' }, [
      h('div', { className: 'trend-tip-stat' }, [tipTtftLblEl, tipTtftValEl]),
      h('div', { className: 'trend-tip-stat' }, [tipSpeedLblEl, tipSpeedValEl]),
      h('div', { className: 'trend-tip-stat' }, [tipAnomLblEl, tipAnomValEl]),
    ]);
    const tipEmptyMsgEl = h('div', { className: 'mcr-tip-empty', hidden: true });

    const tooltipEl = h('div', { className: 'mcr-tooltip', hidden: true }, [
      h('div', { className: 'trend-tip-head' }, [
        h('span', { className: 'mcr-tip-title' }, [tipModelEl, tipTimeEl]),
        tipCallsEl,
      ]),
      tipMetaRowEl,
      tipStatsGridEl,
      tipEmptyMsgEl,
    ]);

    const stageEl = h('div', { className: 'mcr-stage' }, [axisRowEl, listEl, tooltipEl]);
    const tooltipCtrl = createFloatingChartTooltipController({
      containerEl: stageEl,
      tooltipEl,
      defaultTipWidth: 256,
      defaultTipHeight: 92,
      defaultViewWidth: 480,
      defaultViewHeight: 160,
    });

    // 4. Optional Overflow Toggle (> 5 models)
    const moreLabelEl = h('span');
    const moreIconEl = createSvgIcon('chevron-down', { size: 12 });
    const moreBtnEl = h(
      'button',
      {
        type: 'button',
        className: 'mcr-more-btn',
        hidden: true,
        'aria-expanded': 'false',
        onClick: () => {
          showAll = !showAll;
          render();
          props?.onLayoutChange?.();
        },
      },
      [moreLabelEl, moreIconEl]
    );

    const headerEl = h('div', { className: 'panel-header mcr-head' }, [
      h('span', { className: 'panel-title mcr-title' }, [titleEl, rangeBadgeEl]),
      legendEl,
    ]);
    const restoreBarEl = previewEditable
      ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
      : null;

    if (previewEditable && onClickSubElement) {
      const bind = (el, key) =>
        bindCanvasSubEditable(el, key, { previewEditable: true, onClickSubElement });
      bind(titleEl, 'title');
      bind(rangeBadgeEl, 'rangeBadge');
      bind(legendEl, 'legend');
      bind(axisRowEl, 'colHeader');
      bind(colBaseEl, 'baselineCol');
    }

    const rootEl = h(
      'section',
      { className: 'panel model-congestion-panel', hidden: true },
      [headerEl, stageEl, moreBtnEl, ...(restoreBarEl ? [restoreBarEl] : [])]
    );

    function clearHoverHighlight() {
      if (hoveredCellEl) {
        patchClasses(hoveredCellEl, { 'is-hovered': false });
        hoveredCellEl = null;
      }
      if (hoveredRowEl) {
        patchClasses(hoveredRowEl, { 'is-hovered-row': false });
        hoveredRowEl = null;
      }
    }

    function hideTooltip() {
      clearHoverHighlight();
      hoveredModelKey = '';
      hoveredHour = -1;
      tooltipCtrl.hide();
    }

    function showCellTooltip(modelKey, hour, cellEl, ev = null) {
      const model = modelByKey.get(modelKey);
      if (!model) {
        hideTooltip();
        return;
      }
      const hIdx = Math.max(0, Math.min(23, Math.floor(Number(hour) || 0)));
      const rowEl = cellEl?.closest?.('.mcr-row') || null;
      if (hoveredCellEl && hoveredCellEl !== cellEl) {
        patchClasses(hoveredCellEl, { 'is-hovered': false });
      }
      if (hoveredRowEl && hoveredRowEl !== rowEl) {
        patchClasses(hoveredRowEl, { 'is-hovered-row': false });
      }
      hoveredModelKey = modelKey;
      hoveredHour = hIdx;
      hoveredCellEl = cellEl || null;
      hoveredRowEl = rowEl;
      if (hoveredCellEl) patchClasses(hoveredCellEl, { 'is-hovered': true });
      if (hoveredRowEl) patchClasses(hoveredRowEl, { 'is-hovered-row': true });

      const item = model.hourly24[hIdx] || createEmptyHourEntry(hIdx);
      const calls = item.calls;
      patchText(tipModelEl, model.displayText || '—');
      patchText(tipTimeEl, formatHourRangeLabel(hIdx));
      patchText(tipCallsEl, t('cons.callsCount', { calls }));

      const hasScore =
        item.congestionScore !== null && Number.isFinite(Number(item.congestionScore));
      const tier = resolveCongestionTier(item.congestionScore);
      patchClasses(tipScoreEl, {
        'is-lv-empty': tier === 'empty',
        'is-lv-low': tier === 'low',
        'is-lv-moderate': tier === 'moderate',
        'is-lv-warn': tier === 'warn',
        'is-lv-danger': tier === 'danger',
      });

      if (calls === 0) {
        patchAttr(tipMetaRowEl, 'hidden', true);
        patchAttr(tipStatsGridEl, 'hidden', true);
        patchAttr(tipEmptyMsgEl, 'hidden', false);
        patchText(tipEmptyMsgEl, t('bench.tipNoCalls'));
      } else {
        patchAttr(tipMetaRowEl, 'hidden', false);
        patchAttr(tipStatsGridEl, 'hidden', false);
        patchAttr(tipEmptyMsgEl, 'hidden', true);
        patchText(
          tipScoreEl,
          hasScore
            ? t('bench.tipScore', { score: Math.round(Number(item.congestionScore)) })
            : t('bench.tipInsufficient')
        );
        const hasBase =
          model.baselineTtftSec !== null && Number.isFinite(Number(model.baselineTtftSec));
        patchAttr(tipBaseEl, 'hidden', !hasBase);
        if (hasBase) {
          patchText(
            tipBaseEl,
            t('bench.tipBaseline', { ttft: formatCompactCapsuleTtft(model.baselineTtftSec) })
          );
        }

        patchText(tipTtftLblEl, t('bench.tipTtftLabel'));
        const mainTtft = item.p50TtftSec ?? item.avgTtftSec;
        const mainStr =
          mainTtft !== null && Number.isFinite(Number(mainTtft))
            ? formatCompactCapsuleTtft(mainTtft)
            : '—';
        const p90Str =
          item.p90TtftSec !== null && Number.isFinite(Number(item.p90TtftSec))
            ? formatCompactCapsuleTtft(item.p90TtftSec)
            : '—';
        patchText(tipTtftValEl, mainStr === '—' && p90Str === '—' ? '—' : `${mainStr} / ${p90Str}`);

        patchText(tipSpeedLblEl, t('bench.tipSpeedLabel'));
        patchText(
          tipSpeedValEl,
          item.avgTps !== null && Number.isFinite(Number(item.avgTps))
            ? formatSpeedMetric(Number(item.avgTps), ' t/s')
            : '—'
        );

        patchText(tipAnomLblEl, t('bench.tipAnomalyLabel'));
        const pctStr = formatPctNumber(item.anomalyRatePct || 0);
        const rl = Math.max(0, Math.floor(Number(item.rateLimitCount || 0)));
        patchText(
          tipAnomValEl,
          rl > 0 ? t('bench.tipAnomalyWith429', { pct: pctStr, rl }) : `${pctStr}%`
        );
      }

      const stageRect = tooltipCtrl.getWrapRect();
      const cellRect = cellEl?.getBoundingClientRect?.() || null;
      let fallbackX = ((hIdx + 0.5) / 24) * Number(stageRect?.width || stageEl.clientWidth || 480);
      let fallbackY = 36;
      if (stageRect && cellRect && cellRect.width > 0 && stageRect.width > 0) {
        fallbackX = cellRect.left - stageRect.left + cellRect.width / 2;
        fallbackY = cellRect.top - stageRect.top + cellRect.height / 2;
      }
      tooltipCtrl.show({
        fallbackX,
        fallbackY,
        pointer: ev,
        sizeKey: calls === 0 ? 'empty' : hasScore ? 'scored' : 'insufficient',
      });
    }

    function resolveCellTarget(ev) {
      const target = ev?.target;
      if (!target || typeof target.closest !== 'function') return null;
      const cellEl = target.closest('.mcr-cell');
      if (!cellEl) return null;
      const rowEl = cellEl.closest('.mcr-row');
      const modelKey = rowEl?.getAttribute?.('data-model-key') || '';
      const hourRaw = cellEl.getAttribute?.('data-hour');
      if (!modelKey || hourRaw === null || hourRaw === undefined) return null;
      return { cellEl, modelKey, hour: Number(hourRaw) };
    }

    function isInterCellGapTarget(target) {
      if (!target) return false;
      if (target === listEl) return true;
      if (target.classList?.contains?.('mcr-row')) return true;
      if (typeof target.closest === 'function' && target.closest('.mcr-strip')) return true;
      return false;
    }

    const onStageMouseOver = (ev) => {
      const hit = resolveCellTarget(ev);
      if (!hit) return;
      showCellTooltip(hit.modelKey, hit.hour, hit.cellEl, ev);
    };
    const onStageMouseMove = (ev) => {
      const hit = resolveCellTarget(ev);
      if (hit) {
        showCellTooltip(hit.modelKey, hit.hour, hit.cellEl, ev);
        return;
      }
      if (!tooltipEl.hasAttribute('hidden') && !isInterCellGapTarget(ev?.target)) {
        hideTooltip();
      }
    };
    const onStageFocusIn = (ev) => {
      const hit = resolveCellTarget(ev);
      if (!hit) return;
      showCellTooltip(hit.modelKey, hit.hour, hit.cellEl, null);
    };
    const onStageFocusOut = (ev) => {
      const next = ev?.relatedTarget || null;
      if (next && typeof stageEl.contains === 'function' && stageEl.contains(next)) {
        const nextHit = resolveCellTarget({ target: next });
        if (nextHit) return;
      }
      hideTooltip();
    };
    const onStageMouseLeave = () => {
      hideTooltip();
    };

    if (!previewEditable) {
      stageEl.addEventListener('mouseover', onStageMouseOver);
      stageEl.addEventListener('mousemove', onStageMouseMove);
      stageEl.addEventListener('focusin', onStageFocusIn);
      stageEl.addEventListener('focusout', onStageFocusOut);
      stageEl.addEventListener('mouseleave', onStageMouseLeave);
    }

    function render() {
      const { modelCongestion, displaySettings, rangeLabel, dateSpan, config } = latestState;
      const cfg = config && typeof config === 'object' ? config : {};
      const showHeader = cfg.showHeader !== false;
      const showTitle = cfg.showTitle !== false;
      const showRangeBadge = cfg.showRangeBadge !== false;
      const showLegend = cfg.showLegend !== false;
      const showColHeader = cfg.showColHeader !== false;
      const showBaselineCol = cfg.showBaselineCol !== false;
      const limitNum =
        Number.isInteger(Number(cfg.modelsLimit)) && Number(cfg.modelsLimit) >= 0
          ? Number(cfg.modelsLimit)
          : DEFAULT_VISIBLE_RADAR_MODELS;
      const mergedModels = mergeModelCongestionForDisplay(modelCongestion, displaySettings);

      modelByKey.clear();
      for (let i = 0; i < mergedModels.length; i += 1) {
        modelByKey.set(mergedModels[i].key, mergedModels[i]);
      }

      const shouldShow = mergedModels.length > 0;
      patchAttr(rootEl, 'hidden', !shouldShow);
      if (!shouldShow) {
        hideTooltip();
        return;
      }

      if (limitNum === 0 || mergedModels.length <= limitNum) {
        showAll = false;
      }

      const localeSig = getEffectiveLocale();
      patchAttr(headerEl, 'hidden', !showHeader);
      patchClasses(rootEl, {
        'is-headerless': !showHeader,
        'is-hide-baseline': !showBaselineCol,
      });
      patchText(titleEl, t('bench.radarTitle'));
      patchAttr(titleEl, 'hidden', !showTitle);
      const badgeText = String(rangeLabel || '').trim();
      patchAttr(rangeBadgeEl, 'hidden', !showRangeBadge || !badgeText);
      patchText(rangeBadgeEl, badgeText);
      patchAttr(rangeBadgeEl, 'title', badgeText && dateSpan ? dateSpan : null);
      patchAttr(legendEl, 'hidden', !showLegend);
      patchText(legEmptyEl, t('bench.legendEmpty'));
      patchText(legSmoothEl, t('bench.legendSmooth'));
      patchText(legWarnEl, t('bench.legendWarn'));
      patchText(legDangerEl, t('bench.legendDanger'));
      patchAttr(axisRowEl, 'hidden', !showColHeader);
      patchText(colModelEl, t('bench.colModel'));
      patchText(colBaseEl, t('bench.colBaseline'));
      patchAttr(colBaseEl, 'hidden', !showBaselineCol);
      patchAttr(colBaseEl, 'title', t('bench.colBaselineTip'));

      const visibleModels =
        limitNum === 0 || showAll ? mergedModels : mergedModels.slice(0, limitNum);
      const hiddenCount = Math.max(0, mergedModels.length - visibleModels.length);
      const hasOverflow = limitNum > 0 && mergedModels.length > limitNum;
      patchAttr(moreBtnEl, 'hidden', !hasOverflow);
      if (hasOverflow) {
        patchAttr(moreBtnEl, 'aria-expanded', showAll ? 'true' : 'false');
        patchText(
          moreLabelEl,
          showAll ? t('bench.showLessModels') : t('bench.showMoreModels', { count: hiddenCount })
        );
        patchSvgIcon(moreIconEl, showAll ? 'chevron-up' : 'chevron-down');
      }

      patchKeyedList(listEl, visibleModels, {
        keyFn: (m) => m.key,
        sigFn: (m) => `${buildRowSignature(m, localeSig)}:${showBaselineCol ? 1 : 0}`,
        createRow: () => createModelRadarRow(previewEditable),
        updateRow: (refs, item) => {
          updateModelRadarRow(refs, item);
          patchAttr(refs.baselineEl, 'hidden', !showBaselineCol);
        },
      });

      if (restoreBarEl) {
        const hiddenItems = [];
        if (!showHeader) hiddenItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
        if (showHeader && !showTitle) hiddenItems.push({ key: 'showTitle', label: t('settings.str.subTitle') });
        if (showHeader && !showRangeBadge) hiddenItems.push({ key: 'showRangeBadge', label: t('settings.str.consRangeBadge') });
        if (showHeader && !showLegend) hiddenItems.push({ key: 'showLegend', label: t('settings.str.consRadarLegend') });
        if (!showColHeader) hiddenItems.push({ key: 'showColHeader', label: t('settings.str.consRadarColHeader') });
        if (!showBaselineCol) hiddenItems.push({ key: 'showBaselineCol', label: t('settings.str.consRadarBaselineCol') });
        syncCanvasSubRestoreBar(restoreBarEl, hiddenItems, onRestoreSubElement);
      }

      if (hoveredModelKey && hoveredHour >= 0 && !tooltipEl.hasAttribute('hidden')) {
        const stillVisible = visibleModels.some((m) => m.key === hoveredModelKey);
        if (stillVisible) {
          tooltipCtrl.invalidateRects();
          showCellTooltip(hoveredModelKey, hoveredHour, hoveredCellEl, null);
        } else {
          hideTooltip();
        }
      }
    }

    function update({
      modelCongestion = [],
      displaySettings = {},
      rangeLabel = '',
      dateSpan = '',
      config = null,
    } = {}) {
      latestState = {
        modelCongestion: Array.isArray(modelCongestion) ? modelCongestion : [],
        displaySettings: displaySettings || {},
        rangeLabel: String(rangeLabel || ''),
        dateSpan: String(dateSpan || ''),
        config: config || null,
      };
      render();
    }

    function refreshLabels() {
      render();
    }

    onCleanup(() => {
      stageEl.removeEventListener('mouseover', onStageMouseOver);
      stageEl.removeEventListener('mousemove', onStageMouseMove);
      stageEl.removeEventListener('focusin', onStageFocusIn);
      stageEl.removeEventListener('focusout', onStageFocusOut);
      stageEl.removeEventListener('mouseleave', onStageMouseLeave);
      tooltipCtrl.destroy();
    });

    return {
      el: rootEl,
      refs: {
        update,
        refreshLabels,
        hideTooltip,
        showCellTooltip,
        setShowAll: (next) => {
          showAll = Boolean(next);
          render();
        },
        isShowAll: () => showAll,
        stageEl,
        listEl,
        tooltipEl,
        moreBtnEl,
        rangeBadgeEl,
      },
    };
  },
});
