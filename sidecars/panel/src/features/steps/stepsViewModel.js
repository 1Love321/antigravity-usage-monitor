/**
 * @fileoverview Agent aggregation and model-selection projections for the steps view.
 */

import { t } from '../../i18n/index.js';
import { getStepModelGroupKey } from '../../components/charts/stepChartMath.js';
import { CACHE_MISS_REASON_ORDER } from '../../domain/stepDiagnostics.js';

export function mergeSelectedAgentUnits(units) {
  const combinedSteps = [];
  const modelMap = new Map();
  const cacheMissByReason = new Map();
  let cacheMissTotalCount = 0;
  let cacheMissTotalPenaltyUsd = 0;
  let cacheMissTotalMissedTokens = 0;

  for (const ag of units) {
    if (!ag || typeof ag !== 'object') continue;
    const cms = ag.cacheMissSummary;
    if (cms && Number(cms.totalCount) > 0) {
      cacheMissTotalCount += Math.max(0, Math.floor(Number(cms.totalCount) || 0));
      cacheMissTotalPenaltyUsd += Math.max(0, Number(cms.totalPenaltyUsd) || 0);
      cacheMissTotalMissedTokens += Math.max(0, Math.floor(Number(cms.totalMissedTokens) || 0));
      if (Array.isArray(cms.byReason)) {
        for (const r of cms.byReason) {
          if (!r?.kind || !(Number(r.count) > 0)) continue;
          const kind = CACHE_MISS_REASON_ORDER.includes(r.kind) ? r.kind : 'upstream_miss';
          let acc = cacheMissByReason.get(kind);
          if (!acc) {
            acc = { kind, count: 0, penaltyUsd: 0, missedTokens: 0 };
            cacheMissByReason.set(kind, acc);
          }
          acc.count += Math.max(0, Math.floor(Number(r.count) || 0));
          acc.penaltyUsd += Math.max(0, Number(r.penaltyUsd) || 0);
          acc.missedTokens += Math.max(0, Math.floor(Number(r.missedTokens) || 0));
        }
      }
    }
    if (Array.isArray(ag.recentSteps)) {
      for (const step of ag.recentSteps) combinedSteps.push(step);
    }
    const breakdown = Array.isArray(ag.modelBreakdown) ? ag.modelBreakdown : [];
    for (const m of breakdown) {
      if (!m || typeof m !== 'object') continue;
      const gk = getStepModelGroupKey(m);
      let acc = modelMap.get(gk);
      if (!acc) {
        acc = {
          label: m.label || gk,
          shortName: m.shortName || gk,
          shortNameCounts: new Map(),
          rawModel: m.rawModel || '',
          upstreamName: m.upstreamName || m.upstreamModel || '',
          upstreamSet: new Set(
            Array.isArray(m.upstreamModels) ? m.upstreamModels.filter(Boolean) : []
          ),
          calls: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          responseTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          unpricedCalls: 0,
          anomalySteps: 0,
          anomalyCount: 0,
          anomalyDangerCount: 0,
          anomalyTotalDelaySec: 0,
          anomalyByKind: {},
          _hasAnySpeedSummary: false,
          _speedTokens: 0,
          _speedSeconds: 0,
          _speedSampleCount: 0,
          _speedExcludedCount: 0,
          _speedExcludedReasons: {},
          _ttftWeightedSum: 0,
          _ttftWeight: 0,
          _ttftSampleCount: 0,
        };
        if (acc.upstreamName) acc.upstreamSet.add(acc.upstreamName);
        modelMap.set(gk, acc);
      }
      if (!acc.upstreamName && (m.upstreamName || m.upstreamModel)) {
        acc.upstreamName = m.upstreamName || m.upstreamModel;
      }
      if (m.upstreamName) acc.upstreamSet.add(m.upstreamName);
      if (Array.isArray(m.upstreamModels)) {
        for (const u of m.upstreamModels) {
          if (u) acc.upstreamSet.add(u);
        }
      }
      const calls = Math.max(0, Number(m.calls || 0));
      if (m.shortName) {
        acc.shortNameCounts.set(
          m.shortName,
          (acc.shortNameCounts.get(m.shortName) || 0) + Math.max(1, calls)
        );
      }
      const inTok = Math.max(0, Number(m.inputTokens || 0));
      const cacheTok = Math.max(0, Number(m.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(m.outputTokens || 0));
      const thinkTok = Math.max(0, Number(m.thinkingTokens || 0));
      const respTok =
        m.responseTokens != null
          ? Math.max(0, Number(m.responseTokens))
          : Math.max(0, outTok - thinkTok);
      const totTok = Math.max(0, Number(m.totalTokens ?? inTok + cacheTok + outTok));
      const costUsd = Number.isFinite(Number(m.costUsd)) ? Math.max(0, Number(m.costUsd)) : 0;
      const unpricedCalls = Math.max(0, Number(m.unpricedCalls || 0));

      acc.calls += calls;
      acc.inputTokens += inTok;
      acc.cacheReadTokens += cacheTok;
      acc.outputTokens += outTok;
      acc.thinkingTokens += thinkTok;
      acc.responseTokens += respTok;
      acc.totalTokens += totTok;
      acc.costUsd += costUsd;
      acc.unpricedCalls += unpricedCalls;
      acc.anomalySteps += Math.max(0, Number(m.anomalySteps || 0));
      acc.anomalyCount += Math.max(0, Number(m.anomalyCount || 0));
      acc.anomalyDangerCount += Math.max(0, Number(m.anomalyDangerCount || 0));
      acc.anomalyTotalDelaySec += Math.max(0, Number(m.anomalyTotalDelaySec || 0));
      if (m.anomalyByKind && typeof m.anomalyByKind === 'object') {
        for (const [kind, cnt] of Object.entries(m.anomalyByKind)) {
          const n = Math.max(0, Number(cnt || 0));
          if (n > 0) acc.anomalyByKind[kind] = (acc.anomalyByKind[kind] || 0) + n;
        }
      }

      const rawSpeedTok = Number(m.speedSummary?.tokens);
      const rawSpeedSec = Number(m.speedSummary?.seconds);
      if (
        Number.isFinite(rawSpeedTok) &&
        Number.isFinite(rawSpeedSec) &&
        rawSpeedSec > 0 &&
        rawSpeedTok >= 0
      ) {
        acc._hasAnySpeedSummary = true;
        acc._speedTokens += rawSpeedTok;
        acc._speedSeconds += rawSpeedSec;
      } else if (Number.isFinite(Number(m.avgTokPerSec)) && Number(m.avgTokPerSec) > 0) {
        const fallbackTok = outTok > 0 ? outTok : Math.max(1, calls || 1);
        acc._speedTokens += fallbackTok;
        acc._speedSeconds += fallbackTok / Number(m.avgTokPerSec);
      }
      if (m.speedSummary) {
        acc._hasAnySpeedSummary = true;
        acc._speedSampleCount += Math.max(0, Number(m.speedSummary.sampleCount || 0));
        acc._speedExcludedCount += Math.max(0, Number(m.speedSummary.excludedCount || 0));
        if (m.speedSummary.excludedReasons && typeof m.speedSummary.excludedReasons === 'object') {
          for (const [rk, rv] of Object.entries(m.speedSummary.excludedReasons)) {
            const cnt = Math.max(0, Number(rv || 0));
            if (cnt > 0) acc._speedExcludedReasons[rk] = (acc._speedExcludedReasons[rk] || 0) + cnt;
          }
        }
      }
      if (
        m.avgTtftSec != null &&
        Number.isFinite(Number(m.avgTtftSec)) &&
        Number(m.avgTtftSec) >= 0
      ) {
        const ttftSamples = Math.max(0, Number(m.ttftSampleCount || 0));
        const w = ttftSamples > 0 ? ttftSamples : Math.max(1, calls || 1);
        acc._ttftWeightedSum += Number(m.avgTtftSec) * w;
        acc._ttftWeight += w;
        acc._ttftSampleCount += ttftSamples;
      }
    }
  }

  combinedSteps.sort(
    (a, b) =>
      (Number(b?.createdAtMs) || 0) - (Number(a?.createdAtMs) || 0) ||
      (Number(b?.agentIndex) || 0) - (Number(a?.agentIndex) || 0) ||
      (Number(b?.stepIndex) || 0) - (Number(a?.stepIndex) || 0)
  );

  const mergedModels = Array.from(modelMap.values())
    .map((acc) => {
      const promptTok = acc.inputTokens + acc.cacheReadTokens;
      const rawAvgTps = acc._speedSeconds > 0 ? acc._speedTokens / acc._speedSeconds : null;
      let primaryShortName = acc.shortName;
      let bestShortCount = -1;
      for (const [sn, cnt] of acc.shortNameCounts.entries()) {
        if (
          cnt > bestShortCount ||
          (cnt === bestShortCount &&
            (sn.length < primaryShortName.length ||
              (sn.length === primaryShortName.length && sn < primaryShortName)))
        ) {
          primaryShortName = sn;
          bestShortCount = cnt;
        }
      }
      return {
        label: acc.label,
        shortName: primaryShortName,
        rawModel: acc.rawModel,
        upstreamName: acc.upstreamName,
        upstreamModels: Array.from(acc.upstreamSet),
        calls: acc.calls,
        inputTokens: acc.inputTokens,
        cacheReadTokens: acc.cacheReadTokens,
        outputTokens: acc.outputTokens,
        thinkingTokens: acc.thinkingTokens,
        responseTokens: acc.responseTokens,
        totalTokens: acc.totalTokens,
        costUsd: +acc.costUsd.toFixed(6),
        unpricedCalls: acc.unpricedCalls,
        avgTokPerSec: rawAvgTps !== null ? +rawAvgTps.toFixed(1) : null,
        avgTtftSec:
          acc._ttftWeight > 0 ? +(acc._ttftWeightedSum / acc._ttftWeight).toFixed(1) : null,
        ttftSampleCount: acc._ttftSampleCount,
        ...(acc._hasAnySpeedSummary
          ? {
              speedSummary: {
                tokens: acc._speedTokens,
                seconds: +acc._speedSeconds.toFixed(6),
                sampleCount: acc._speedSampleCount,
                excludedCount: acc._speedExcludedCount,
                excludedReasons: acc._speedExcludedReasons,
                avgTokPerSec: rawAvgTps,
              },
            }
          : {}),
        cacheHitPct: promptTok > 0 ? +((acc.cacheReadTokens / promptTok) * 100).toFixed(1) : 0,
        ...(acc.anomalyCount > 0
          ? {
              anomalySteps: acc.anomalySteps,
              anomalyCount: acc.anomalyCount,
              anomalyDangerCount: acc.anomalyDangerCount,
              anomalyTotalDelaySec: +acc.anomalyTotalDelaySec.toFixed(1),
              anomalyByKind: acc.anomalyByKind,
            }
          : {}),
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);

  const cacheMissSummary =
    cacheMissTotalCount > 0
      ? {
          totalCount: cacheMissTotalCount,
          totalPenaltyUsd: +cacheMissTotalPenaltyUsd.toFixed(4),
          totalMissedTokens: cacheMissTotalMissedTokens,
          byReason: Array.from(cacheMissByReason.values())
            .sort((a, b) => {
              if (b.penaltyUsd !== a.penaltyUsd) return b.penaltyUsd - a.penaltyUsd;
              if (b.missedTokens !== a.missedTokens) return b.missedTokens - a.missedTokens;
              if (b.count !== a.count) return b.count - a.count;
              return CACHE_MISS_REASON_ORDER.indexOf(a.kind) - CACHE_MISS_REASON_ORDER.indexOf(b.kind);
            })
            .map((item) => {
              const share =
                cacheMissTotalPenaltyUsd > 0
                  ? (item.penaltyUsd / cacheMissTotalPenaltyUsd) * 100
                  : cacheMissTotalMissedTokens > 0
                    ? (item.missedTokens / cacheMissTotalMissedTokens) * 100
                    : (item.count / cacheMissTotalCount) * 100;
              return {
                kind: item.kind,
                count: item.count,
                penaltyUsd: +item.penaltyUsd.toFixed(4),
                missedTokens: item.missedTokens,
                sharePct: +Math.max(0, Math.min(100, share)).toFixed(1),
              };
            }),
        }
      : { totalCount: 0, totalPenaltyUsd: 0, totalMissedTokens: 0, byReason: [] };

  return { steps: combinedSteps, models: mergedModels, cacheMissSummary };
}

export function resolveDefaultActiveModelKey(scopedConv, chronoSteps, models, availableModelKeys) {
  if (scopedConv?.hasKnownModel !== false) {
    const activeCand = getStepModelGroupKey({
      baseModelLabel: scopedConv?.activeBaseModelLabel,
      baseModelShort: scopedConv?.activeBaseModelShort,
      modelLabel: scopedConv?.activeModelLabel,
      modelShort: scopedConv?.activeModelShort,
    });
    if (
      activeCand &&
      activeCand !== t('fmt.unknownModel') &&
      availableModelKeys.has(activeCand)
    ) {
      return activeCand;
    }
  }
  for (let i = chronoSteps.length - 1; i >= 0; i--) {
    const st = chronoSteps[i];
    if (!st || st.isCompactionStep || st.isFailedAttemptStep) continue;
    const gk = getStepModelGroupKey(st);
    if (gk && availableModelKeys.has(gk)) return gk;
  }
  if (chronoSteps.length > 0) {
    const gk = getStepModelGroupKey(chronoSteps[chronoSteps.length - 1]);
    if (gk && availableModelKeys.has(gk)) return gk;
  }
  if (models.length > 0) {
    const firstKey = getStepModelGroupKey(models[0]);
    if (firstKey && availableModelKeys.has(firstKey)) return firstKey;
  }
  return '__all__';
}

export function normalizeMultiModelSelection(rawSelection, availableModelKeys) {
  if (availableModelKeys.size <= 1) return ['__all__'];
  const arr = Array.isArray(rawSelection) ? rawSelection : [];
  if (arr.length === 0 || arr.includes('__all__')) return ['__all__'];
  const valid = Array.from(new Set(arr.filter((k) => availableModelKeys.has(k))));
  if (valid.length === 0) return ['__all__'];
  return valid;
}
