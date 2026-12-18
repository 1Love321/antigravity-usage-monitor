/**
 * @fileoverview Consumption range helpers, model projections and shared color preparation.
 */

import { buildDeterministicModelColorMap, mergeModelsByDisplayName } from '../../domain/modelPresentation.js';
import { formatPctNumber, formatUsd } from '../../core/formatters.js';
import {
  buildModelDisplaySettingsSig,
  normalizeModelDisplayMode,
  normalizeModelHideEffortSuffix,
  normalizeModelHideVendorPrefix,
  normalizeModelPlaceholderCodeMode,
} from '../../../shared/settings-normalization.mjs';
import { normalizeDisplayCurrency } from '../../../shared/currency-catalog.mjs';
import { getEffectiveTokenUnitSig } from '../../core/formatters.js';
import { t } from '../../i18n/index.js';

export function floorToStartOfMinuteMs(ms) {
  const n = Number(ms);
  if (!(n > 0)) return 0;
  const d = new Date(n);
  d.setSeconds(0, 0);
  return d.getTime();
}

export function ceilToEndOfMinuteMs(ms) {
  const n = Number(ms);
  if (!(n > 0)) return 0;
  const d = new Date(n);
  d.setSeconds(59, 999);
  return d.getTime();
}

function formatCyclePoolShortLabel(poolKey, poolLabel) {
  if (poolKey === 'Argon') return 'Argon';
  if (poolKey === 'Carbon') return 'Carbon';
  if (poolKey === 'Claude & GPT') return 'Claude/GPT';
  return poolLabel || poolKey;
}

export function buildCyclePoolSelectOptions(pools, isCustomWeeklyMode = false) {
  const list = Array.isArray(pools) ? pools : [];
  let sumCycleCost = 0;
  let hasAnyCycleCost = false;
  for (let i = 0; i < list.length; i++) {
    const c = Number(list[i]?.cycleWeekly?.costUsd);
    if (Number.isFinite(c) && c >= 0 && list[i]?.cycleWeekly) {
      sumCycleCost += c;
      hasAnyCycleCost = true;
    }
  }
  const allLabel = t('cons.cyclePoolAll');
  const opts = [
    {
      value: 'all',
      label: allLabel,
      shortLabel: t('cons.cyclePoolAllShort'),
      meta: !isCustomWeeklyMode && hasAnyCycleCost ? formatUsd(sumCycleCost) : '',
      title: allLabel,
    },
  ];
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    const key = String(p?.poolKey || p?.family || '').trim();
    if (!key || key === 'Unknown') continue;
    const label = String(p?.poolLabel || key).trim();
    const shortLabel = formatCyclePoolShortLabel(key, label);
    const metaParts = [];
    if (
      !isCustomWeeklyMode &&
      p?.weeklyRemainingPct != null &&
      Number.isFinite(Number(p.weeklyRemainingPct))
    ) {
      metaParts.push(
        t('cons.cyclePoolRemMeta', {
          pct: formatPctNumber(p.weeklyRemainingPct, { withSymbol: true }),
        })
      );
    }
    if (!isCustomWeeklyMode && p?.cycleWeekly && Number.isFinite(Number(p.cycleWeekly.costUsd))) {
      metaParts.push(formatUsd(p.cycleWeekly.costUsd));
    }
    const meta = metaParts.join(' · ');
    opts.push({
      value: key,
      label,
      shortLabel,
      meta,
      title: meta ? `${label} (${meta})` : label,
    });
  }
  return opts;
}

export function formatCycleMinuteSpanTip(startMs, endMs, isFallbackWeek = false) {
  const s = Number(startMs);
  const e = Number(endMs);
  if (!(s > 0 && e > 0 && Number.isFinite(s) && Number.isFinite(e))) return null;
  const sd = new Date(s);
  const ed = new Date(e);
  const pad2 = (n) => String(n).padStart(2, '0');
  const sTime = `${pad2(sd.getHours())}:${pad2(sd.getMinutes())}`;
  const eTime = `${pad2(ed.getHours())}:${pad2(ed.getMinutes())}`;
  const sameDay =
    sd.getFullYear() === ed.getFullYear() &&
    sd.getMonth() === ed.getMonth() &&
    sd.getDate() === ed.getDate();
  const sDate = `${sd.getMonth() + 1}/${pad2(sd.getDate())}`;
  const eDate = `${ed.getMonth() + 1}/${pad2(ed.getDate())}`;
  const base = sameDay ? `${sDate} ${sTime} ~ ${eTime}` : `${sDate} ${sTime} ~ ${eDate} ${eTime}`;
  return isFallbackWeek ? `${base} · ${t('cons.cycleFallbackWeekTip')}` : base;
}

export function createConsumptionViewModel() {
  let cachedMonthlySeriesRef = null;
  let cachedMonthlyDisplayKey = '';
  let cachedMonthsMergedModels = null;
  let cachedAllMonthMergedModels = null;


  function prepare(slice, cons, modelsSortBy, localeSig, activeModules = null) {
    const hasMod = (k) => !activeModules || activeModules.has(k);
    const needRanking = hasMod('ranking');
    const needSources = hasMod('sources');
    const needMonthly = hasMod('monthly');
    const needTrend = hasMod('trend');
    const displaySettings = {
      modelDisplayMode: normalizeModelDisplayMode(
        slice.modelDisplayMode,
        slice.showUpstreamModel
      ),
      showUpstreamModel: Boolean(slice.showUpstreamModel),
      modelHideVendorPrefix: normalizeModelHideVendorPrefix(
        slice.modelHideVendorPrefix,
        slice.modelDisplayMode
      ),
      modelPlaceholderCodeMode: normalizeModelPlaceholderCodeMode(slice.modelPlaceholderCodeMode),
      modelHideEffortSuffix: normalizeModelHideEffortSuffix(slice.modelHideEffortSuffix),
    };
    const mergeAndSortBucketModels = (rawList) =>
      mergeModelsByDisplayName(rawList || [], displaySettings, {
        preferLabelInShort: true,
      })
        .filter((m) => Number(m.totalTokens || 0) > 0 || Number(m.calls || 0) > 0)
        .sort(
          (a, b) =>
            (b.totalTokens || 0) - (a.totalTokens || 0) || (b.calls || 0) - (a.calls || 0)
        );

    const models = mergeModelsByDisplayName(slice.modelBreakdown || [], displaySettings, {
      preferLabelInShort: true,
    }).sort((a, b) => {
      if (modelsSortBy === 'cost') {
        return (b.costUsd || 0) - (a.costUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0);
      }
      if (modelsSortBy === 'speed') {
        const sa = Number(a.avgTokPerSec) > 0 ? Number(a.avgTokPerSec) : -1;
        const sb = Number(b.avgTokPerSec) > 0 ? Number(b.avgTokPerSec) : -1;
        return sb - sa || (b.totalTokens || 0) - (a.totalTokens || 0);
      }
      if (modelsSortBy === 'calls') {
        return (b.calls || 0) - (a.calls || 0) || (b.totalTokens || 0) - (a.totalTokens || 0);
      }
      return (b.totalTokens || 0) - (a.totalTokens || 0) || (b.calls || 0) - (a.calls || 0);
    });
    const modelsTotalTok = models.reduce((s, m) => s + Number(m.totalTokens || 0), 0);
    const modelsTotalCost = models.reduce((s, m) => s + Math.max(0, Number(m.costUsd || 0)), 0);
    const modelsTotalCalls = models.reduce((s, m) => s + Math.max(0, Number(m.calls || 0)), 0);
    const modelsMaxAvgTps = models.reduce((mx, m) => {
      const v = Number(m.avgTokPerSec || 0);
      return Number.isFinite(v) && v > mx ? v : mx;
    }, 0);
    const modelsTotalsCtx = {
      totalTokens: modelsTotalTok,
      totalCost: modelsTotalCost,
      totalCalls: modelsTotalCalls,
      maxAvgTps: modelsMaxAvgTps,
      displayCurrency: normalizeDisplayCurrency(slice.displayCurrency),
      locale: localeSig,
      fxStatus: slice.fxStatus || null,
    };
    const modelsCurrencySig = `${modelsTotalsCtx.displayCurrency}|${getEffectiveTokenUnitSig(localeSig)}|${slice.fxStatus?.source || 'builtin'}|${Number(slice.fxStatus?.fetchedAtMs || 0)}`;

    const rawTopConvs = needRanking && Array.isArray(cons.topConversations) ? cons.topConversations : [];
    const allTopConvMergedModels = [];
    const topConvsWithModels = rawTopConvs.map((c) => {
      const mergedModels = mergeAndSortBucketModels(c.models);
      for (const m of mergedModels) {
        allTopConvMergedModels.push(m);
      }
      return { ...c, mergedModels };
    });

    const rawTopWorkspaces = needRanking && Array.isArray(cons.topWorkspaces) ? cons.topWorkspaces : [];
    const allWorkspaceMergedModels = [];
    const topWorkspacesWithModels = rawTopWorkspaces.map((w) => {
      const mergedModels = mergeAndSortBucketModels(w.models);
      for (const m of mergedModels) {
        allWorkspaceMergedModels.push(m);
      }
      return { ...w, isWorkspaceRow: true, mergedModels };
    });

    const rawSources = needSources ? cons.sourcesBreakdown || [] : [];
    const sourcesTotalTok = rawSources.reduce((s, x) => s + Number(x.totalTokens || 0), 0);
    const allSourceMergedModels = [];
    const sourcesWithModels = rawSources.map((s) => {
      const mergedModels = mergeAndSortBucketModels(s.models);
      for (const m of mergedModels) {
        allSourceMergedModels.push(m);
      }
      return { ...s, mergedModels };
    });

    const monthlySeries = needMonthly ? cons.monthlySeries || [] : [];
    const monthlyDisplayKey = buildModelDisplaySettingsSig(displaySettings);
    let monthsMergedModels;
    let allMonthMergedModels;
    if (!needMonthly) {
      monthsMergedModels = [];
      allMonthMergedModels = [];
    } else if (
      cachedMonthlySeriesRef === monthlySeries &&
      cachedMonthlyDisplayKey === monthlyDisplayKey &&
      cachedMonthsMergedModels &&
      cachedAllMonthMergedModels
    ) {
      monthsMergedModels = cachedMonthsMergedModels;
      allMonthMergedModels = cachedAllMonthMergedModels;
    } else {
      allMonthMergedModels = [];
      monthsMergedModels = Array.from({ length: 12 }, (_, idx) => {
        const merged = mergeAndSortBucketModels(monthlySeries[idx]?.models);
        for (const m of merged) {
          allMonthMergedModels.push(m);
        }
        return merged;
      });
      cachedMonthlySeriesRef = monthlySeries;
      cachedMonthlyDisplayKey = monthlyDisplayKey;
      cachedMonthsMergedModels = monthsMergedModels;
      cachedAllMonthMergedModels = allMonthMergedModels;
    }

    const rawTrendSeries = needTrend ? cons.trendSeries || [] : [];
    const allTrendMergedModels = [];
    const trendMergedByIdx = rawTrendSeries.map((slot) => {
      if (!Array.isArray(slot?.models) || slot.models.length === 0) return null;
      const merged = mergeAndSortBucketModels(slot.models);
      for (const m of merged) {
        allTrendMergedModels.push(m);
      }
      return merged;
    });

    const modelColorMap = buildDeterministicModelColorMap([
      ...models,
      ...allSourceMergedModels,
      ...allTopConvMergedModels,
      ...allWorkspaceMergedModels,
      ...allMonthMergedModels,
      ...allTrendMergedModels,
    ]);


    return { localeSig, displaySettings, models, modelsTotalTok, modelsTotalCost, modelsTotalCalls, modelsMaxAvgTps, modelsTotalsCtx, modelsCurrencySig, topConvsWithModels, topWorkspacesWithModels, sourcesWithModels, sourcesTotalTok, monthlySeries, monthsMergedModels, rawTrendSeries, trendMergedByIdx, modelColorMap };
  }
  return { prepare };
}
