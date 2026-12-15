/**
 * @fileoverview Session charts, fit selection and model summary presentation.
 */

import { h, patchAttr, patchClasses, patchKeyedList, patchText } from '../../core/domPatch.js';
import { findWidthMorphingPopover } from '../../core/geometry.js';
import {
  buildCacheMissSummaryDiagnostic,
  buildModelAnomalyDiagnostic,
  formatAnomalyKindLabel,
  formatAnomalyTagText,
  resolveModelAnomalySummary,
  summarizeStepListCacheMisses,
} from '../../domain/stepDiagnostics.js';
import { formatMetric, formatPctNumber, formatSpeedMetric, formatTokens, formatTokensPrecise, formatUsd, getEffectiveTokenUnitSig } from '../../core/formatters.js';
import { mergeModelsByDisplayName } from '../../domain/modelPresentation.js';
import { t } from '../../i18n/index.js';
import { getStepModelGroupKey, toChronologicalSteps } from '../../components/charts/stepChartMath.js';
import { createModelFitChart } from '../../components/charts/ModelFitChart.js';
import { createSessionLineChart } from '../../components/charts/SessionLineChart.js';
import { CustomScrollbar } from '../../components/ui/CustomScrollbar.js';
import { CustomSelect } from '../../components/ui/CustomSelect.js';
import { createFourSegmentBar } from '../../components/ui/FourSegmentBar.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { resolveDefaultActiveModelKey, normalizeMultiModelSelection } from './stepsViewModel.js';

function getLineMetricSwitchOptions() {
  return [
    { value: 'totalTokens', label: t('steps.metricTotalTokens') },
    { value: 'context', label: t('steps.metricContext') },
    { value: 'tps', label: t('steps.metricTps') },
    { value: 'ttft', label: t('steps.metricTtft') },
    { value: 'cost', label: t('steps.metricCost') },
  ];
}

function getFitMetricSwitchOptions() {
  return [
    { value: 'tps', label: t('steps.metricTps') },
    { value: 'ttft', label: t('steps.metricTtft') },
    { value: 'cache', label: t('steps.metricCache') },
    { value: 'cost', label: t('steps.metricCost') },
  ];
}

export function createStepsSummaryPanel({ onChange, onFilterSteps, showAnomalyTip, hideAnomalyTip, onLayoutChange }) {
  let selectedLineModels = ['__all__'];
  let selectedLineMetric = 'totalTokens';
  let selectedFitMetric = 'tps';

  let fitLockedCascadeId = null;
  let fitLockedModelKeys = [];
  let fitPinnedWhileVisible = false;
  let fitUserPicked = false;

  const lineTitleEl = h('span', { className: 'sstep-card-title', text: t('steps.lineTitle') });
  const lineSummaryBadge = h('span', {
    className: 'cons-badge text-mono',
    text: t('header.convMetaSteps', { count: 0 }),
  });
  const lineModelSelect = CustomSelect({
    multiple: true,
    allValue: '__all__',
    collapseAll: false,
    multiUnit: t('steps.unitModel'),
    modelValue: selectedLineModels,
    placeholder: t('steps.allModels'),
    className: 'sstep-fit-model-select sstep-line-model-select',
    options: [{ value: '__all__', label: t('steps.allModels') }],
    onUpdateModelValue: (nextModels) => {
      if (!Array.isArray(nextModels) || nextModels.length === 0) return;
      selectedLineModels = nextModels;
      onChange();
    },
  });
  lineModelSelect.el.setAttribute('hidden', '');

  const lineMetricSwitch = SegmentedControl({
    ariaLabel: t('steps.lineTitle'),
    modelValue: selectedLineMetric,
    options: getLineMetricSwitchOptions(),
    onUpdateModelValue: (nextMetric) => {
      selectedLineMetric = nextMetric;
      onChange();
    },
  });
  const sessionLineChart = createSessionLineChart();
  const sessionLineCard = h('div', { className: 'sstep-card sstep-line-card' }, [
    h('div', { className: 'sstep-card-head' }, [
      h('div', { className: 'sstep-card-title-group' }, [lineTitleEl, lineSummaryBadge]),
      h('div', { className: 'sstep-fit-controls' }, [
        lineModelSelect.el,
        lineMetricSwitch.el,
      ]),
    ]),
    sessionLineChart.el,
  ]);

  const fitTitleEl = h('span', { className: 'sstep-card-title', text: t('steps.fitTitle') });
  const fitSummaryBadge = h('span', {
    className: 'cons-badge text-mono',
    text: t('header.convMetaSteps', { count: 0 }),
  });
  const fitModelSelect = CustomSelect({
    multiple: true,
    allValue: '__all__',
    collapseAll: false,
    multiUnit: t('steps.unitModel'),
    modelValue: ['__all__'],
    placeholder: t('steps.selectModel'),
    className: 'sstep-fit-model-select',
    options: [{ value: '__all__', label: t('steps.allModels') }],
    onUpdateModelValue: (nextModelKeys) => {
      if (!Array.isArray(nextModelKeys) || nextModelKeys.length === 0) return;
      fitLockedModelKeys = nextModelKeys;
      fitUserPicked = true;
      fitPinnedWhileVisible = true;
      onChange();
    },
  });
  fitModelSelect.el.setAttribute('hidden', '');

  const fitMetricSwitch = SegmentedControl({
    ariaLabel: t('steps.fitTitle'),
    modelValue: selectedFitMetric,
    options: getFitMetricSwitchOptions(),
    onUpdateModelValue: (nextMetric) => {
      selectedFitMetric = nextMetric;
      onChange();
    },
  });
  const modelFitChart = createModelFitChart();
  const modelFitCard = h('div', { className: 'sstep-card sstep-fit-card' }, [
    h('div', { className: 'sstep-card-head' }, [
      h('div', { className: 'sstep-card-title-group' }, [fitTitleEl, fitSummaryBadge]),
      h('div', { className: 'sstep-fit-controls' }, [fitModelSelect.el, fitMetricSwitch.el]),
    ]),
    modelFitChart.el,
  ]);

  const modelsSectionTitleEl = h('span', {
    className: 'sstep-card-title',
    text: t('steps.modelsTitle'),
  });
  const modelsSummaryMeta = h('span', {
    className: 'cons-badge text-mono',
    text: t('cons.callsCount', { calls: 0 }),
  });
  const modelsAnomalyMetaEl = h('button', {
    type: 'button',
    className: 'steps-anomaly-strip-meta text-mono',
    onclick: () => {
      hideAnomalyTip();
      onFilterSteps(['__all__'], '');
    },
  });
  const modelsAnomalyTagsEl = h('div', { className: 'steps-anomaly-strip-tags' });
  const modelsAnomalyStripEl = h(
    'div',
    { className: 'steps-anomaly-strip', hidden: true },
    [modelsAnomalyMetaEl, modelsAnomalyTagsEl]
  );
  let lastAnomalyStripSig = '';
  const modelsEmptyEl = h('div', {
    className: 'smodel-empty text-muted',
    text: t('steps.modelsEmpty'),
  });
  const modelsListEl = h('div', { className: 'smodel-list' });
  const modelsSummarySection = h('div', { className: 'smodel-section' }, [
    h('div', { className: 'smodel-section-head' }, [modelsSectionTitleEl, modelsSummaryMeta]),
    modelsAnomalyStripEl,
    modelsEmptyEl,
    modelsListEl,
  ]);

  const modelsAnalyticsPane = h('div', { className: 'table-viewport models-analytics-pane' }, [
    sessionLineCard,
    modelFitCard,
    modelsSummarySection,
  ]);
  const onModelsPaneScroll = () => hideAnomalyTip();
  modelsAnalyticsPane.addEventListener('scroll', onModelsPaneScroll, { passive: true });
  const modelsScroll = CustomScrollbar({
    contentEl: modelsAnalyticsPane,
    className: 'table-scroll-host',
  });
  modelsScroll.el.setAttribute('hidden', '');

  let cachedChronoSrc = null;
  let cachedChronoMerged = false;
  let cachedChronoOut = [];

  function getMemoizedChronoSteps(steps, isMergedMultiAgents) {
    if (cachedChronoSrc === steps && cachedChronoMerged === isMergedMultiAgents) {
      return cachedChronoOut;
    }
    cachedChronoSrc = steps;
    cachedChronoMerged = isMergedMultiAgents;
    cachedChronoOut = toChronologicalSteps(steps, isMergedMultiAgents);
    return cachedChronoOut;
  }

  function render({ steps, isMergedMultiAgents, models, activeModelSource, availableModelKeys, hasMultipleModels, modelSelectOptions, modelColorByGroup, showAgentPrefix, displaySettings, locale, cacheMissSummary = null, currencyOpts = null, skipChartMorph = false }) {
    const chronoSteps = getMemoizedChronoSteps(steps, isMergedMultiAgents);
    const stepTtftFallbackMap = new Map();
    const needTtftFallback = models.some((m) => m && m.avgTtftSec == null);
    if (needTtftFallback) {
      for (const st of chronoSteps) {
        if (!st.isCompactionStep && !st.isFailedAttemptStep && Number.isFinite(st.ttftSec) && st.ttftSec >= 0) {
          const gk = getStepModelGroupKey(st);
          const prev = stepTtftFallbackMap.get(gk) || { sum: 0, count: 0 };
          prev.sum += Number(st.ttftSec);
          prev.count += 1;
          stepTtftFallbackMap.set(gk, prev);
        }
      }
    }

    // 2. 顶部“会话走势”更新
    selectedLineModels = normalizeMultiModelSelection(
      selectedLineModels,
      availableModelKeys
    );

    // 3. 顶部“趋势拟合”模型锁定随当前会话与代理范围更新。
    const defaultActiveModelKey = resolveDefaultActiveModelKey(
      activeModelSource,
      chronoSteps,
      models,
      availableModelKeys
    );
    const sanitizedLocked = fitLockedModelKeys.includes('__all__')
      ? ['__all__']
      : Array.from(new Set(fitLockedModelKeys.filter((k) => availableModelKeys.has(k))));

    if ((!fitPinnedWhileVisible && !fitUserPicked) || sanitizedLocked.length === 0) {
      fitLockedModelKeys = [defaultActiveModelKey];
    } else {
      fitLockedModelKeys = sanitizedLocked;
    }
    if (availableModelKeys.size > 0) fitPinnedWhileVisible = true;

    patchAttr(lineModelSelect.el, 'hidden', !hasMultipleModels);
    if (hasMultipleModels) {
      lineModelSelect.setProps({
        modelValue: selectedLineModels,
        options: modelSelectOptions,
        placeholder: t('steps.allModels'),
        multiUnit: t('steps.unitModel'),
      });
    } else {
      lineModelSelect.close();
    }

    const lineRes = sessionLineChart.update({
      steps: chronoSteps,
      modelGroupKey: selectedLineModels[0] || '__all__',
      modelGroupKeys: selectedLineModels,
      modelColorByGroup,
      metric: selectedLineMetric,
      showAgentPrefix,
      displaySettings,
      _skipMorph: Boolean(skipChartMorph),
    });
    patchText(lineSummaryBadge, lineRes.summaryBadge);

    const effectiveFitModelKeys =
      availableModelKeys.size === 0
        ? ['__all__']
        : !hasMultipleModels
          ? [Array.from(availableModelKeys)[0]]
          : fitLockedModelKeys.length > 0
            ? fitLockedModelKeys
            : [defaultActiveModelKey];

    patchAttr(fitModelSelect.el, 'hidden', !hasMultipleModels);
    if (hasMultipleModels) {
      fitModelSelect.setProps({
        modelValue: effectiveFitModelKeys,
        options: modelSelectOptions,
        placeholder: t('steps.selectModel'),
        multiUnit: t('steps.unitModel'),
      });
    } else {
      fitModelSelect.close();
    }

    const fitRes = modelFitChart.update({
      steps: chronoSteps,
      modelGroupKey: effectiveFitModelKeys[0] || '__all__',
      modelGroupKeys: effectiveFitModelKeys,
      modelColorByGroup,
      metric: selectedFitMetric,
      showAgentPrefix,
      displaySettings,
      _skipMorph: Boolean(skipChartMorph),
    });
    patchText(fitSummaryBadge, fitRes.summaryBadge);

    // 4. 极简模型总览列表增量对账
    const displayModels = mergeModelsByDisplayName(models, displaySettings, { fallback: '—' });
    const needStepAnomalyFallback = displayModels.every((m) => !(Number(m?.anomalyCount) > 0));
    let stepAnomalyByGroup = null;
    if (needStepAnomalyFallback) {
      for (const st of chronoSteps) {
        const a = st?.anomaly;
        if (!a || !(Number(a.count) > 0)) continue;
        if (!stepAnomalyByGroup) stepAnomalyByGroup = new Map();
        const gk = getStepModelGroupKey(st);
        let acc = stepAnomalyByGroup.get(gk);
        if (!acc) {
          acc = {
            anomalySteps: 0,
            anomalyCount: 0,
            anomalyDangerCount: 0,
            anomalyTotalDelaySec: 0,
            anomalyByKind: {},
          };
          stepAnomalyByGroup.set(gk, acc);
        }
        acc.anomalySteps += 1;
        acc.anomalyCount += Number(a.count) || 0;
        if (a.severity === 'danger') acc.anomalyDangerCount += 1;
        acc.anomalyTotalDelaySec += Number(a.totalDelaySec) || 0;
        if (a.kinds && typeof a.kinds === 'object') {
          for (const [k, cnt] of Object.entries(a.kinds)) {
            const n = Math.max(0, Number(cnt || 0));
            if (n > 0) acc.anomalyByKind[k] = (acc.anomalyByKind[k] || 0) + n;
          }
        }
      }
    }
    const resolveEffectiveAnomalyModel = (m) => {
      if (Number(m?.anomalyCount) > 0 || !stepAnomalyByGroup) return m;
      const gk = getStepModelGroupKey(m);
      const groupKeys =
        Array.isArray(m.sourceLabels) && m.sourceLabels.length > 0
          ? Array.from(new Set(m.sourceLabels.map((lbl) => getStepModelGroupKey({ label: lbl }))))
          : [gk];
      let anomalySteps = 0;
      let anomalyCount = 0;
      let anomalyDangerCount = 0;
      let anomalyTotalDelaySec = 0;
      const anomalyByKind = {};
      for (const key of groupKeys) {
        const hit = stepAnomalyByGroup.get(key);
        if (!hit) continue;
        anomalySteps += hit.anomalySteps;
        anomalyCount += hit.anomalyCount;
        anomalyDangerCount += hit.anomalyDangerCount;
        anomalyTotalDelaySec += hit.anomalyTotalDelaySec;
        for (const [k, cnt] of Object.entries(hit.anomalyByKind)) {
          anomalyByKind[k] = (anomalyByKind[k] || 0) + cnt;
        }
      }
      if (anomalyCount <= 0) return m;
      return {
        ...m,
        anomalySteps,
        anomalyCount,
        anomalyDangerCount,
        anomalyTotalDelaySec: +anomalyTotalDelaySec.toFixed(1),
        anomalyByKind,
      };
    };

    let sumCalls = 0;
    let sumTokens = 0;
    let sumCost = 0;
    let sumUnpriced = 0;
    let sumAnomalyCount = 0;
    let sumAnomalySteps = 0;
    const sumAnomalyByKind = {};
    const effectiveAnomalyModels = new Map();
    for (const m of displayModels) {
      sumCalls += Math.max(0, Number(m.calls || 0));
      sumTokens += Math.max(0, Number(m.totalTokens || 0));
      sumUnpriced += Math.max(0, Number(m.unpricedCalls || 0));
      if (Number.isFinite(Number(m.costUsd))) {
        sumCost += Math.max(0, Number(m.costUsd));
      }
      const effM = resolveEffectiveAnomalyModel(m);
      effectiveAnomalyModels.set(m, effM);
      const anomSum = resolveModelAnomalySummary(effM);
      if (anomSum) {
        sumAnomalyCount += anomSum.count;
        sumAnomalySteps += anomSum.steps;
        for (const [k, v] of anomSum.entries) {
          sumAnomalyByKind[k] = (sumAnomalyByKind[k] || 0) + v;
        }
      }
    }

    const effectiveCacheMissSummary =
      cacheMissSummary && Number.isFinite(Number(cacheMissSummary.totalCount))
        ? cacheMissSummary
        : activeModelSource?.cacheMissSummary && Number.isFinite(Number(activeModelSource.cacheMissSummary.totalCount))
          ? activeModelSource.cacheMissSummary
          : summarizeStepListCacheMisses(chronoSteps);
    const hasAnomalies = sumAnomalyCount > 0;
    const hasCacheMisses = Boolean(
      effectiveCacheMissSummary && Number(effectiveCacheMissSummary.totalCount) > 0
    );

    if (hasAnomalies || hasCacheMisses) {
      patchAttr(modelsAnomalyStripEl, 'hidden', false);
      patchAttr(modelsAnomalyMetaEl, 'hidden', !hasAnomalies);
      const sortedKinds = hasAnomalies
        ? Object.entries(sumAnomalyByKind)
            .filter(([, v]) => v > 0)
            .sort((a, b) => b[1] - a[1])
        : [];
      const hasDangerKind = sortedKinds.some(
        ([kind]) => kind === 'rate_limit' || kind === 'auth_or_model'
      );
      patchClasses(modelsAnomalyStripEl, { 'has-danger': hasDangerKind });
      const cacheReasonsSig = hasCacheMisses && Array.isArray(effectiveCacheMissSummary.byReason)
        ? effectiveCacheMissSummary.byReason
            .map((r) => `${r.kind}=${r.count}:${r.penaltyUsd}:${r.missedTokens}`)
            .join(',')
        : '';
      const cacheSig = hasCacheMisses
        ? `${effectiveCacheMissSummary.totalCount}:${effectiveCacheMissSummary.totalPenaltyUsd}:${effectiveCacheMissSummary.totalMissedTokens}:${cacheReasonsSig}:${currencyOpts?.displayCurrency || ''}:${currencyOpts?.fxStatus?.fetchedAtMs || 0}`
        : '';
      const stripSig = `${locale}:${getEffectiveTokenUnitSig(locale)}:${sumAnomalyCount}:${sumAnomalySteps}:${sortedKinds.map(([k, v]) => `${k}=${v}`).join(',')}|${cacheSig}`;
      if (stripSig !== lastAnomalyStripSig) {
        lastAnomalyStripSig = stripSig;
        if (hasAnomalies) {
          patchText(
            modelsAnomalyMetaEl,
            t('steps.anomalySummaryMeta', { count: sumAnomalyCount, steps: sumAnomalySteps })
          );
        }
        while (modelsAnomalyTagsEl.firstChild) {
          modelsAnomalyTagsEl.removeChild(modelsAnomalyTagsEl.firstChild);
        }
        for (const [kind, cnt] of sortedKinds) {
          const isDanger = kind === 'rate_limit' || kind === 'auth_or_model';
          const btn = h('button', {
            type: 'button',
            className: `step-anomaly-tag smodel-anomaly-tag text-mono${isDanger ? ' is-danger' : ''}`,
            text: formatAnomalyTagText(kind, cnt),
            title: `${formatAnomalyKindLabel(kind)} · ${t('steps.anomalyModelClickHint')}`,
            onclick: () => {
              hideAnomalyTip();
              onFilterSteps(['__all__'], kind);
            },
          });
          modelsAnomalyTagsEl.appendChild(btn);
        }
        if (hasCacheMisses) {
          const cacheMissBtn = h('button', {
            type: 'button',
            className: 'step-anomaly-tag smodel-anomaly-tag is-cache-miss text-mono',
            text: formatAnomalyTagText('cache_miss', effectiveCacheMissSummary.totalCount),
            onclick: () => {
              hideAnomalyTip();
              onFilterSteps(['__all__'], 'cache_miss');
            },
          });
          const showCacheMissTip = () => {
            const diag = buildCacheMissSummaryDiagnostic(effectiveCacheMissSummary, currencyOpts);
            if (diag) showAnomalyTip(cacheMissBtn, diag);
          };
          cacheMissBtn.onmouseenter = showCacheMissTip;
          cacheMissBtn.onfocus = showCacheMissTip;
          cacheMissBtn.onmouseleave = hideAnomalyTip;
          cacheMissBtn.onblur = hideAnomalyTip;
          modelsAnomalyTagsEl.appendChild(cacheMissBtn);
        }
      }
    } else {
      lastAnomalyStripSig = '';
      patchAttr(modelsAnomalyStripEl, 'hidden', true);
    }

    if (displayModels.length === 0) {
      patchText(modelsSummaryMeta, t('cons.callsCount', { calls: 0 }));
    } else {
      const modelCountPart =
        displayModels.length > 1
          ? t('steps.modelsSummaryPrefix', { count: displayModels.length })
          : '';
      const isAllUnpricedSum = sumCalls > 0 && sumUnpriced >= sumCalls && !(sumCost > 0);
      patchText(
        modelsSummaryMeta,
        `${modelCountPart}${t('cons.callsCount', { calls: sumCalls })} · ${formatTokens(sumTokens)} · ${formatUsd(
          isAllUnpricedSum ? null : sumCost,
          {
            precise: sumCost > 0 && sumCost < 0.1,
          }
        )}`
      );
    }
    patchAttr(modelsEmptyEl, 'hidden', displayModels.length > 0);
    patchAttr(modelsListEl, 'hidden', displayModels.length === 0);

    const isFitPooledAll = effectiveFitModelKeys.includes('__all__');
    const fitActiveKeySet = new Set(isFitPooledAll ? [] : effectiveFitModelKeys);

    patchKeyedList(modelsListEl, displayModels, {
      keyFn: (m) => m.displayText || m.label || m.shortName,
      sigFn: (m) => {
        const gk = getStepModelGroupKey(m);
        const fbTtft = stepTtftFallbackMap.get(gk);
        const avgTtft =
          m.avgTtftSec != null
            ? m.avgTtftSec
            : fbTtft && fbTtft.count > 0
              ? +(fbTtft.sum / fbTtft.count).toFixed(1)
              : null;
        const cardGroupKeys =
          Array.isArray(m.sourceLabels) && m.sourceLabels.length > 0
            ? m.sourceLabels.map((lbl) => getStepModelGroupKey({ label: lbl }))
            : [gk];
        const isActiveFit =
          hasMultipleModels && cardGroupKeys.some((k) => fitActiveKeySet.has(k));
        const effM = effectiveAnomalyModels.get(m) || m;
        const anomSum = resolveModelAnomalySummary(effM);
        const anomSig = anomSum
          ? `${anomSum.count}:${anomSum.steps}:${anomSum.primaryKind}:${anomSum.severity}:${anomSum.totalDelaySec}`
          : '';
        return `${locale}:${m.displayText}:${m.displayTitle}:${m.calls}:${sumCalls}:${sumTokens}:${displayModels.length}:${m.avgTokPerSec}:${avgTtft}:${m.cacheHitPct}:${m.inputTokens}:${m.cacheReadTokens}:${m.thinkingTokens}:${m.responseTokens}:${m.totalTokens}:${m.costUsd}:${m.unpricedCalls}:${isActiveFit}:${hasMultipleModels}:${anomSig}`;
      },
      createRow: () => {
        const nameEl = h('strong', { className: 'cons-row-title-text smodel-name' });
        const anomalyTagEl = h('span', {
          className: 'step-anomaly-tag smodel-anomaly-tag text-mono',
          title: '',
          hidden: true,
        });
        const titleWrapEl = h('strong', { className: 'cons-row-title smodel-ident' }, [
          nameEl,
          anomalyTagEl,
        ]);
        const pctBadgeEl = h('span', { className: 'cons-share-pill text-mono', text: '0%' });
        const tokEl = h('span', { className: 'cons-row-tok smodel-tok text-mono' });
        const costEl = h('strong', { className: 'cons-row-cost smodel-cost text-mono' });
        const segBar = createFourSegmentBar();
        segBar.el.classList.add('smodel-seg-bar');

        const inLbl = h('span', { text: t('cons.footInput') });
        const cacheLbl = h('span', { text: t('cons.footCache') });
        const thinkLbl = h('span', { text: t('cons.footThinking') });
        const outLbl = h('span', { text: t('cons.footOutput') });
        const callsLbl = h('span', { text: t('cons.footCalls') });
        const inVal = h('strong', { className: 'text-mono' });
        const cacheVal = h('strong', { className: 'text-mono' });
        const thinkVal = h('strong', { className: 'text-mono' });
        const outVal = h('strong', { className: 'text-mono' });
        const callsVal = h('strong', { className: 'text-mono' });
        const footEl = h('div', { className: 'cons-item-foot smodel-foot' }, [
          h('span', { className: 'legend-left' }, [
            h('span', { className: 'dot-swatch seg-input' }),
            inLbl,
            inVal,
          ]),
          h('span', { className: 'legend-left' }, [
            h('span', { className: 'dot-swatch seg-cached' }),
            cacheLbl,
            cacheVal,
          ]),
          h('span', { className: 'legend-left' }, [
            h('span', { className: 'dot-swatch seg-thinking' }),
            thinkLbl,
            thinkVal,
          ]),
          h('span', { className: 'legend-left' }, [
            h('span', { className: 'dot-swatch seg-output' }),
            outLbl,
            outVal,
          ]),
          h('span', { className: 'legend-left' }, [callsLbl, callsVal]),
        ]);
        const perfEl = h('span', { className: 'cons-model-perf-main smodel-perf text-mono' });
        const unitCostEl = h('span', {
          className: 'cons-model-unit-cost smodel-unit-cost text-mono',
          hidden: true,
        });
        const perfFootEl = h('div', { className: 'cons-model-perf-foot smodel-perf-foot' }, [
          perfEl,
          unitCostEl,
        ]);

        const cardEl = h('div', { className: 'cons-item-row smodel-card' }, [
          h('div', { className: 'panel-header smodel-head' }, [
            titleWrapEl,
            h('span', { className: 'cons-row-metrics smodel-totals' }, [
              pctBadgeEl,
              tokEl,
              costEl,
            ]),
          ]),
          segBar.el,
          footEl,
          perfFootEl,
        ]);

        return {
          el: cardEl,
          refs: {
            nameEl,
            pctBadgeEl,
            anomalyTagEl,
            tokEl,
            costEl,
            segBar,
            perfEl,
            unitCostEl,
            inLbl,
            cacheLbl,
            thinkLbl,
            outLbl,
            callsLbl,
            inVal,
            cacheVal,
            thinkVal,
            outVal,
            callsVal,
            cardTitle: '',
            isHoveringAnomaly: false,
          },
        };
      },
      updateRow: (refs, m, _idx, cardEl) => {
        const gk = getStepModelGroupKey(m);
        const cardGroupKeys =
          Array.isArray(m.sourceLabels) && m.sourceLabels.length > 0
            ? Array.from(
                new Set(m.sourceLabels.map((lbl) => getStepModelGroupKey({ label: lbl })))
              )
            : [gk];
        const dispText = m.displayText || '—';
        const dispTitle = m.displayTitle || dispText;
        patchText(refs.nameEl, dispText);
        patchAttr(refs.nameEl, 'title', dispTitle);

        const calls = Math.max(0, Number(m.calls || 0));

        const effM = effectiveAnomalyModels.get(m) || m;
        const anomSum = resolveModelAnomalySummary(effM);
        patchAttr(refs.anomalyTagEl, 'hidden', !anomSum);
        if (anomSum) {
          patchText(refs.anomalyTagEl, anomSum.tagText);
          patchClasses(refs.anomalyTagEl, { 'is-danger': anomSum.severity === 'danger' });
          patchAttr(refs.anomalyTagEl, 'title', '');
          refs.anomalyTagEl.onmouseenter = () => {
            refs.isHoveringAnomaly = true;
            patchAttr(cardEl, 'title', null);
            showAnomalyTip(refs.anomalyTagEl, buildModelAnomalyDiagnostic(effM));
          };
          refs.anomalyTagEl.onmouseleave = () => {
            refs.isHoveringAnomaly = false;
            patchAttr(cardEl, 'title', refs.cardTitle || null);
            hideAnomalyTip();
          };
          refs.anomalyTagEl.onclick = (e) => {
            e?.stopPropagation?.();
            refs.isHoveringAnomaly = false;
            patchAttr(cardEl, 'title', refs.cardTitle || null);
            hideAnomalyTip();
            onFilterSteps(hasMultipleModels ? [...cardGroupKeys] : ['__all__'], '');
          };
        } else {
          refs.isHoveringAnomaly = false;
          refs.anomalyTagEl.onmouseenter = null;
          refs.anomalyTagEl.onmouseleave = null;
          refs.anomalyTagEl.onclick = null;
        }

        const inTok = Math.max(0, Number(m.inputTokens || 0));
        const cacheTok = Math.max(0, Number(m.cacheReadTokens || 0));
        const outTok = Math.max(0, Number(m.outputTokens || 0));
        const thinkTok = Math.max(0, Number(m.thinkingTokens || 0));
        const respTok =
          m.responseTokens != null
            ? Math.max(0, Number(m.responseTokens))
            : Math.max(0, outTok - thinkTok);

        const modelTok = Math.max(0, Number(m.totalTokens || 0));
        const tokSharePct =
          sumTokens > 0 ? (modelTok / sumTokens) * 100 : sumCalls > 0 ? (calls / sumCalls) * 100 : 0;
        patchText(refs.pctBadgeEl, formatPctNumber(tokSharePct, { withSymbol: true }));
        patchText(refs.tokEl, formatTokensPrecise(modelTok));
        const costNum = Number(m.costUsd || 0);
        const isAllUnpriced =
          calls > 0 && Number(m.unpricedCalls || 0) >= calls && !(costNum > 0);
        patchText(
          refs.costEl,
          formatUsd(isAllUnpriced ? null : costNum, { precise: costNum > 0 && costNum < 0.1 })
        );

        const scaleRatio =
          displayModels.length > 1 && sumTokens > 0 && modelTok > 0
            ? Math.min(1, Math.max(0.008, modelTok / sumTokens))
            : 1;
        refs.segBar.update({
          inputTokens: inTok,
          cacheReadTokens: cacheTok,
          responseTokens: respTok,
          thinkingTokens: thinkTok,
          scaleRatio,
        });

        const fbTtft = stepTtftFallbackMap.get(gk);
        const resolvedAvgTtft =
          m.avgTtftSec != null
            ? Number(m.avgTtftSec)
            : fbTtft && fbTtft.count > 0
              ? fbTtft.sum / fbTtft.count
              : null;
        const promptTok = inTok + cacheTok;
        const resolvedCachePct =
          m.cacheHitPct != null
            ? Number(m.cacheHitPct)
            : promptTok > 0
              ? +((cacheTok / promptTok) * 100).toFixed(1)
              : 0;

        patchText(refs.inLbl, t('cons.footInput'));
        patchText(refs.cacheLbl, t('cons.footCache'));
        patchText(refs.thinkLbl, t('cons.footThinking'));
        patchText(refs.outLbl, t('cons.footOutput'));
        patchText(refs.callsLbl, t('cons.footCalls'));
        patchText(refs.inVal, formatTokensPrecise(inTok));
        patchText(refs.cacheVal, formatTokensPrecise(cacheTok));
        patchText(refs.thinkVal, formatTokensPrecise(thinkTok));
        patchText(refs.outVal, formatTokensPrecise(respTok));
        patchText(refs.callsVal, String(calls));

        patchText(
          refs.perfEl,
          t('steps.modelPerfFoot', {
            tps: formatSpeedMetric(m.avgTokPerSec, ' tok/s'),
            ttft: formatMetric(resolvedAvgTtft, 's'),
            cache: resolvedCachePct,
          })
        );
        const effCostPer1M =
          !isAllUnpriced && costNum > 0 && modelTok >= 1000
            ? costNum / (modelTok / 1_000_000)
            : null;
        patchAttr(refs.unitCostEl, 'hidden', effCostPer1M === null);
        patchText(
          refs.unitCostEl,
          effCostPer1M !== null
            ? t('cons.modelUnitCost', {
                cost: formatUsd(effCostPer1M, { precise: effCostPer1M < 0.1 }),
              })
            : ''
        );

        const isActiveFit =
          hasMultipleModels && cardGroupKeys.some((k) => fitActiveKeySet.has(k));
        patchClasses(cardEl, { 'is-fit-active': isActiveFit });
        refs.cardTitle = !hasMultipleModels
          ? dispTitle
          : isActiveFit
            ? t('steps.fitActiveCardTitle', { title: dispTitle })
            : t('steps.fitInactiveCardTitle', { text: dispText });
        patchAttr(cardEl, 'title', refs.isHoveringAnomaly ? null : refs.cardTitle);
        cardEl.onclick = (e) => {
          if (!hasMultipleModels) return;
          if (e && (e.ctrlKey || e.metaKey || e.shiftKey) && !isFitPooledAll) {
            const cardSet = new Set(cardGroupKeys);
            const next = isActiveFit
              ? effectiveFitModelKeys.filter((k) => !cardSet.has(k))
              : Array.from(new Set([...effectiveFitModelKeys, ...cardGroupKeys]));
            fitLockedModelKeys = next.length > 0 ? next : [...cardGroupKeys];
            fitUserPicked = true;
            fitPinnedWhileVisible = true;
            onChange();
            return;
          }
          const isAlreadySole =
            !isFitPooledAll &&
            effectiveFitModelKeys.length === cardGroupKeys.length &&
            cardGroupKeys.every((k) => fitActiveKeySet.has(k));
          if (!isAlreadySole || !fitUserPicked) {
            fitLockedModelKeys = [...cardGroupKeys];
            fitUserPicked = true;
            fitPinnedWhileVisible = true;
            onChange();
          }
        };
      },
    });

    if (!findWidthMorphingPopover(modelsScroll.el)) {
      modelsScroll.refresh();
      onLayoutChange?.();
    }
  }
  function syncConversation(cascadeId) {
    if (cascadeId === fitLockedCascadeId) return false;
    const hadPrevious = fitLockedCascadeId !== null;
    if (hadPrevious) selectedLineModels = ['__all__'];
    fitLockedCascadeId = cascadeId;
    fitUserPicked = false;
    fitPinnedWhileVisible = false;
    fitLockedModelKeys = [];
    return hadPrevious;
  }
  function refreshLocale() {
    patchText(lineTitleEl, t('steps.lineTitle'));
    patchText(fitTitleEl, t('steps.fitTitle'));
    patchText(modelsSectionTitleEl, t('steps.modelsTitle'));
    patchText(modelsEmptyEl, t('steps.modelsEmpty'));
    lastAnomalyStripSig = '';
    lineMetricSwitch.setProps({
      modelValue: selectedLineMetric,
      options: getLineMetricSwitchOptions(),
    });
    fitMetricSwitch.setProps({
      modelValue: selectedFitMetric,
      options: getFitMetricSwitchOptions(),
    });
  }
  function releasePin() { fitPinnedWhileVisible = false; }
  function suspendAutomaticPin() { if (!fitUserPicked) releasePin(); }
  function destroy() {
    modelsAnalyticsPane.removeEventListener('scroll', onModelsPaneScroll);
    sessionLineChart.destroy();
    modelFitChart.destroy();
    lineModelSelect.destroy();
    lineMetricSwitch.destroy();
    fitModelSelect.destroy();
    fitMetricSwitch.destroy();
    modelsScroll.destroy();
  }

  return { render, syncConversation, refreshLocale, releasePin, suspendAutomaticPin, destroy, refs: { modelsScroll, modelsAnomalyStripEl, modelsAnomalyTagsEl, modelsListEl, lineModelSelect, lineMetricSwitch, fitModelSelect, fitMetricSwitch } };
}
