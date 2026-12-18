/**
 * @fileoverview Consumption View Registry & Shared Canvas Sub-Element Helpers (`consumptionRegistry.js`).
 * Single source of truth for:
 * - The 7 customizable Consumption cards (`overview`, `trend`, `ranking`, `congestion`, `sources`, `monthly`, `safety`);
 * - The 13 customizable Overview matrix metrics (`total_tokens` .. `avg_ttft`) with shared `metricStageRules` evaluation;
 * - The 8 customizable Time Range presets (`cycle` .. `custom`) and Default Range selector options;
 * - Reusable preview sub-element binding and dashed `+` restore-bar rendering.
 */

import {
  CONSUMPTION_DEFAULT_RANGE_KEYS,
  CONSUMPTION_LIST_LIMIT_OPTIONS,
  CONSUMPTION_MODULE_KEYS,
  CONSUMPTION_OVERVIEW_METRIC_KEYS,
  CONSUMPTION_TIME_RANGE_KEYS,
  normalizeConsumptionTimeRanges,
  resolveMetricStageFamilyForKey,
} from '../../shared/settings-normalization.mjs';
import { scaleBucketsExact } from '../../shared/telemetry-display-rules.mjs';
import { h, patchAttr, patchClasses, patchText } from '../core/domPatch.js';
import {
  formatFxRateCaption,
  formatMetric,
  formatPctNumber,
  formatSecondaryCostApprox,
  formatSpeedMetric,
  formatTokensPrecise,
  formatUsd,
  resolveMetricStageStyle,
} from '../core/formatters.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { t } from '../i18n/index.js';

export const CONSUMPTION_TIME_RANGE_LABEL_KEYS = Object.freeze({
  cycle: 'cons.rangeCycle',
  today: 'cons.rangeToday',
  '24h': 'cons.range24h',
  '7d': 'cons.range7d',
  '14d': 'cons.range14d',
  '30d': 'cons.range30d',
  all: 'cons.rangeAll',
  custom: 'cons.rangeCustom',
});

export function getConsumptionModuleOptions() {
  return CONSUMPTION_MODULE_KEYS.map((key) => ({
    value: key,
    label: t(`consMod.${key}`),
  }));
}

export function getConsumptionOverviewMetricOptions() {
  return CONSUMPTION_OVERVIEW_METRIC_KEYS.map((key) => ({
    value: key,
    label: t(`consMetric.${key}`),
  }));
}

export function getConsumptionTimeRangeOptions(allowedKeys = null) {
  const keys =
    Array.isArray(allowedKeys) && allowedKeys.length > 0
      ? normalizeConsumptionTimeRanges(allowedKeys)
      : CONSUMPTION_TIME_RANGE_KEYS;
  return keys.map((key) => ({
    value: key,
    label: t(CONSUMPTION_TIME_RANGE_LABEL_KEYS[key] || 'cons.rangeAll'),
  }));
}

export function getConsumptionDefaultRangeOptions() {
  return CONSUMPTION_DEFAULT_RANGE_KEYS.map((key) => ({
    value: key,
    label:
      key === 'last'
        ? t('settings.str.consDefaultRangeLast')
        : t(CONSUMPTION_TIME_RANGE_LABEL_KEYS[key] || 'cons.rangeToday'),
  }));
}

export function getConsumptionListLimitOptions() {
  return CONSUMPTION_LIST_LIMIT_OPTIONS.map((num) => ({
    value: String(num),
    label:
      num === 0
        ? t('settings.str.consLimitAll')
        : t('settings.str.consLimitCount', { count: num }),
  }));
}

/**
 * Computes derived stats shared across the 13 overview matrix cells in one pass.
 */
export function computeConsumptionOverviewStats(acct = {}, modelBreakdown = []) {
  const safeAcct = acct && typeof acct === 'object' ? acct : {};
  const totalTokens = Math.max(0, Number(safeAcct.totalTokens || 0));
  const inputTokens = Math.max(0, Number(safeAcct.inputTokens || 0));
  const cacheTokens = Math.max(0, Number(safeAcct.cacheReadTokens || 0));
  const outputTokens = Math.max(0, Number(safeAcct.outputTokens || 0));
  const thinkingTokens = Math.max(0, Number(safeAcct.thinkingTokens || 0));
  const responseTokens =
    safeAcct.responseTokens != null
      ? Math.max(0, Number(safeAcct.responseTokens || 0))
      : Math.max(0, outputTokens - thinkingTokens);
  const costUsd = Math.max(0, Number(safeAcct.costUsd || 0));
  const savedCostUsd = Math.max(0, Number(safeAcct.savedCostUsd || 0));
  const calls = Math.max(0, Math.floor(Number(safeAcct.calls || 0)));
  const promptTokens = inputTokens + cacheTokens;
  const cacheHitPct =
    safeAcct.cacheHitPct != null && Number.isFinite(Number(safeAcct.cacheHitPct))
      ? Number(safeAcct.cacheHitPct)
      : promptTokens > 0
        ? +((cacheTokens / promptTokens) * 100).toFixed(1)
        : 0;

  let inPct = 0;
  let cachePct = 0;
  let outPct = 0;
  if (totalTokens > 0) {
    const scaled = scaleBucketsExact(
      { in: inputTokens, cache: cacheTokens, out: outputTokens },
      ['in', 'cache', 'out'],
      1000
    );
    const scaledIn = scaled['in'];
    inPct = +(scaledIn / 10).toFixed(1);
    cachePct = +(scaled.cache / 10).toFixed(1);
    outPct = +(scaled.out / 10).toFixed(1);
  }

  const outBase = thinkingTokens + responseTokens || outputTokens;
  const thinkingSharePct = outBase > 0 ? +((thinkingTokens / outBase) * 100).toFixed(1) : 0;
  const responseSharePct = outBase > 0 ? +((responseTokens / outBase) * 100).toFixed(1) : 0;

  let tpsWeightedSum = 0;
  let tpsWeight = 0;
  let ttftWeightedSum = 0;
  let ttftWeight = 0;
  const models = Array.isArray(modelBreakdown) ? modelBreakdown : [];
  for (let i = 0; i < models.length; i += 1) {
    const m = models[i];
    if (!m || typeof m !== 'object') continue;
    const w = Math.max(1, Math.floor(Number(m.speedSamples || m.calls || 0)));
    const tps = Number(m.avgTokPerSec);
    if (Number.isFinite(tps) && tps > 0) {
      tpsWeightedSum += tps * w;
      tpsWeight += w;
    }
    const tw = Math.max(1, Math.floor(Number(m.ttftSamples || m.calls || 0)));
    const ttft = Number(m.avgTtftSec);
    if (Number.isFinite(ttft) && ttft >= 0 && m.avgTtftSec != null) {
      ttftWeightedSum += ttft * tw;
      ttftWeight += tw;
    }
  }

  return {
    totalTokens,
    inputTokens,
    cacheTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    promptTokens,
    costUsd,
    savedCostUsd,
    calls,
    cacheHitPct,
    inPct,
    cachePct,
    outPct,
    thinkingSharePct,
    responseSharePct,
    avgTokensPerCall: calls > 0 ? totalTokens / calls : 0,
    avgCostPerCall: calls > 0 ? costUsd / calls : 0,
    avgTokPerSec: tpsWeight > 0 ? +(tpsWeightedSum / tpsWeight).toFixed(1) : null,
    avgTtftSec: ttftWeight > 0 ? +(ttftWeightedSum / ttftWeight).toFixed(2) : null,
  };
}

/**
 * Resolves the display model of a single Consumption Overview matrix cell.
 */
export function resolveConsumptionOverviewMetricCell(
  metricKey,
  { stats, settings = null, displayCurrency = 'auto', fxStatus = null, locale = 'zh-CN' }
) {
  const s = stats || computeConsumptionOverviewStats();
  const secondaryOpts = { displayCurrency, locale, fxStatus };

  const formatSecondary = (usd) => {
    const text = formatSecondaryCostApprox(usd, secondaryOpts);
    return {
      text,
      hidden: !text,
      title: text ? formatFxRateCaption(secondaryOpts) : null,
    };
  };

  switch (metricKey) {
    case 'total_tokens':
      return {
        label: t('cons.totalTokens'),
        labelMuted: true,
        dotClass: '',
        mainText: formatTokensPrecise(s.totalTokens),
        subText: t('cons.callsCount', { calls: s.calls }),
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: '',
        customColor: '',
      };

    case 'est_cost': {
      const sec = formatSecondary(s.costUsd);
      return {
        label: t('cons.estCost'),
        labelMuted: true,
        dotClass: '',
        mainText: formatUsd(s.costUsd),
        subText: sec.text,
        subHidden: sec.hidden,
        subTitle: sec.title,
        valueClass: 'cons-hero-cost',
        toneClass: '',
        customColor: '',
      };
    }

    case 'cache_hit_rate': {
      const hasCustomRule = Boolean(settings?.metricStageRules?.cache);
      const stage = hasCustomRule
        ? resolveMetricStageStyle('cache', s.cacheHitPct, settings, {
            promptTokens: s.promptTokens,
          })
        : null;
      return {
        label: t('cons.cacheHitRate'),
        labelMuted: false,
        dotClass: 'seg-cached',
        mainText: formatPctNumber(s.cacheHitPct, { withSymbol: true }),
        subText: t('cons.cacheHitTokens', { tokens: formatTokensPrecise(s.cacheTokens) }),
        subHidden: false,
        subTitle: null,
        valueClass: stage && (stage.toneClass || stage.customHex) ? 'cons-hero-num' : 'cons-hero-cache',
        toneClass: stage?.toneClass || '',
        customColor: stage?.customHex || '',
      };
    }

    case 'new_input':
      return {
        label: t('cons.newInput'),
        labelMuted: true,
        dotClass: 'seg-input',
        mainText: formatTokensPrecise(s.inputTokens),
        subText: `${s.inPct}%`,
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: '',
        customColor: '',
      };

    case 'cache_read':
      return {
        label: t('cons.cacheRead'),
        labelMuted: true,
        dotClass: 'seg-cached',
        mainText: formatTokensPrecise(s.cacheTokens),
        subText: `${s.cachePct}%`,
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: '',
        customColor: '',
      };

    case 'output_usage':
      return {
        label: t('cons.outputUsage'),
        labelMuted: true,
        dotClass: 'seg-output',
        mainText: formatTokensPrecise(s.outputTokens),
        subText: `${s.outPct}%`,
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: '',
        customColor: '',
      };

    case 'saved_cost': {
      const sec = formatSecondary(s.savedCostUsd);
      return {
        label: t('consMetric.saved_cost'),
        labelMuted: true,
        dotClass: 'seg-cached',
        mainText: formatUsd(s.savedCostUsd),
        subText: sec.text,
        subHidden: sec.hidden,
        subTitle: sec.title,
        valueClass: 'cons-hero-cache',
        toneClass: '',
        customColor: '',
      };
    }

    case 'thinking_tokens':
      return {
        label: t('consMetric.thinking_tokens'),
        labelMuted: true,
        dotClass: 'seg-thinking',
        mainText: formatTokensPrecise(s.thinkingTokens),
        subText: `${s.thinkingSharePct}%`,
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: '',
        customColor: '',
      };

    case 'response_tokens':
      return {
        label: t('consMetric.response_tokens'),
        labelMuted: true,
        dotClass: 'seg-output',
        mainText: formatTokensPrecise(s.responseTokens),
        subText: `${s.responseSharePct}%`,
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: '',
        customColor: '',
      };

    case 'avg_tokens_call':
      return {
        label: t('consMetric.avg_tokens_call'),
        labelMuted: true,
        dotClass: '',
        mainText: formatTokensPrecise(s.avgTokensPerCall),
        subText: t('cons.callsCount', { calls: s.calls }),
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: '',
        customColor: '',
      };

    case 'avg_cost_call': {
      const sec = formatSecondary(s.avgCostPerCall);
      return {
        label: t('consMetric.avg_cost_call'),
        labelMuted: true,
        dotClass: '',
        mainText: formatUsd(s.avgCostPerCall, {
          precise: s.avgCostPerCall > 0 && s.avgCostPerCall < 0.1,
        }),
        subText: sec.text,
        subHidden: sec.hidden,
        subTitle: sec.title,
        valueClass: 'cons-hero-cost',
        toneClass: '',
        customColor: '',
      };
    }

    case 'avg_tps': {
      const stage =
        s.avgTokPerSec != null
          ? resolveMetricStageStyle('speed', s.avgTokPerSec, settings)
          : null;
      return {
        label: t('consMetric.avg_tps'),
        labelMuted: true,
        dotClass: '',
        mainText: formatSpeedMetric(s.avgTokPerSec, ' tok/s'),
        subText: t('cons.callsCount', { calls: s.calls }),
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: stage?.toneClass || '',
        customColor: stage?.customHex || '',
      };
    }

    case 'avg_ttft': {
      const stage =
        s.avgTtftSec != null
          ? resolveMetricStageStyle('ttft', s.avgTtftSec, settings)
          : null;
      return {
        label: t('consMetric.avg_ttft'),
        labelMuted: true,
        dotClass: '',
        mainText: formatMetric(s.avgTtftSec, 's'),
        subText: t('cons.callsCount', { calls: s.calls }),
        subHidden: false,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: stage && stage.tier !== 'muted' ? stage.toneClass || '' : '',
        customColor: stage?.customHex || '',
      };
    }

    default:
      return {
        label: t(`consMetric.${metricKey}`),
        labelMuted: true,
        dotClass: '',
        mainText: '—',
        subText: '',
        subHidden: true,
        subTitle: null,
        valueClass: 'cons-hero-num',
        toneClass: '',
        customColor: '',
      };
  }
}

export function resolveConsumptionMatrixCols(count) {
  const n = Math.max(1, Math.floor(Number(count) || 1));
  if (n <= 3) return n;
  if (n === 4) return 2;
  return 3;
}

export function hasConsumptionMetricStageFamily(metricKey) {
  return Boolean(resolveMetricStageFamilyForKey(metricKey));
}

/**
 * Attaches standard canvas sub-element click inspection to a preview DOM node.
 */
export function bindCanvasSubEditable(
  el,
  subKey,
  { previewEditable = false, onClickSubElement = null, extraFn = null, capture = false } = {}
) {
  if (!previewEditable || typeof onClickSubElement !== 'function' || !el) return;
  patchClasses(el, { 'is-canvas-sub-editable': true });
  patchAttr(el, 'data-sub-part', subKey);
  el.addEventListener?.(
    'pointerdown',
    (e) => {
      e?.stopPropagation?.();
    },
    capture
  );
  el.addEventListener?.(
    'click',
    (e) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
      onClickSubElement(subKey, el, typeof extraFn === 'function' ? extraFn() : {});
    },
    capture
  );
}

/**
 * Reconciles the inline dashed `+` restore-chip strip shown inside preview cards
 * when one or more sub-elements are currently hidden.
 */
export function syncCanvasSubRestoreBar(barEl, hiddenItems = [], onRestore = null) {
  if (!barEl) return;
  if (!Array.isArray(hiddenItems) || hiddenItems.length === 0 || typeof onRestore !== 'function') {
    patchAttr(barEl, 'hidden', true);
    barEl.textContent = '';
    return;
  }
  patchAttr(barEl, 'hidden', false);
  const sig = hiddenItems.map((it) => `${it.key}:${it.label}`).join('|');
  if (barEl.__restoreSig === sig) return;
  barEl.__restoreSig = sig;
  barEl.textContent = '';
  for (const item of hiddenItems) {
    const chip = h(
      'button',
      {
        type: 'button',
        className: 'canvas-sub-restore-chip',
        'data-restore-key': item.key,
        onPointerdown: (e) => e?.stopPropagation?.(),
        onClick: (e) => {
          e?.preventDefault?.();
          e?.stopPropagation?.();
          onRestore(item.key, item.extra || {});
        },
      },
      [createSvgIcon('plus', { size: 10 }), h('span', { text: item.label })]
    );
    barEl.appendChild(chip);
  }
}

export function patchStageToneClasses(el, toneClass = '') {
  if (!el) return;
  patchClasses(el, {
    'tone-good': toneClass === 'tone-good',
    'tone-info': toneClass === 'tone-info',
    'tone-warn': toneClass === 'tone-warn',
    'tone-danger': toneClass === 'tone-danger',
    'tone-accent': toneClass === 'tone-accent',
    'tone-violet': toneClass === 'tone-violet',
    'tone-rose': toneClass === 'tone-rose',
    'tone-muted': toneClass === 'tone-muted',
  });
}

export function createSimpleRestoreLabel(label) {
  return String(label || '').trim();
}

export function patchPreviewClickableText(el, text) {
  patchText(el, text);
}
