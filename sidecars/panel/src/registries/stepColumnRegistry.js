/**
 * @fileoverview Decoupled Step Table Column Registry (`stepColumnRegistry.js`).
 * Defines all 12 customizable columns for `StepsDetailView` ("按步查看"),
 * preserving 100% of the 7 out-of-the-box default columns, clickable agent filter badges,
 * speed reason sub-lines, token combo tooltips, and high-cost highlights.
 */

import { applyStageColorVars, h, patchAttr, patchClasses, patchText } from '../core/domPatch.js';
import { formatCachePct, formatMetric, formatSpeedMetric, formatTokens, formatUsd, resolveMetricStageStyle } from '../core/formatters.js';
import { resolveModelDisplayInfo } from '../domain/modelPresentation.js';
import { formatStreamSpeedHoverTip, hasStepCacheDiagnosis, speedReasonText } from '../domain/stepDiagnostics.js';
import { t } from '../i18n/index.js';
import {
  DEFAULT_STEP_TABLE_COLUMNS,
  DEFAULT_STEP_TOKEN_COMBO_FORMAT,
  STEP_TABLE_COLUMN_KEYS,
  normalizeStepTokenComboFormat,
  parseStepTokenComboSegments,
} from '../../shared/settings-normalization.mjs';
import { stripMetricUnitText } from '../../shared/telemetry-display-rules.mjs';

function buildStepColStageSig(ctx, colKey, family) {
  const colCfg = ctx?.displaySettings?.stepColumnConfigs?.[colKey];
  const rule = family ? ctx?.displaySettings?.metricStageRules?.[family] : null;
  const colSig = colCfg ? `${colCfg.color ?? ''}:${colCfg.density || ''}` : '';
  const ruleSig = rule
    ? `${rule.stagesCount}:${rule.thresholds?.join(',')}:${rule.colors?.join(',')}`
    : '';
  return `${colSig}|${ruleSig}`;
}

export const STEP_COLUMN_KEYS = STEP_TABLE_COLUMN_KEYS;
export const DEFAULT_STEP_COLUMN_KEYS = DEFAULT_STEP_TABLE_COLUMNS;
const DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT = DEFAULT_STEP_TOKEN_COMBO_FORMAT;
const normalizeClientStepTokenComboFormat = normalizeStepTokenComboFormat;
const parseClientStepTokenComboSegments = parseStepTokenComboSegments;

export function resolveStepTokenParts(st) {
  const inTok = Math.max(0, Number(st?.inputTokens || 0));
  const cacheTok = Math.max(0, Number(st?.cacheReadTokens || 0));
  const outTok = Math.max(0, Number(st?.outputTokens || 0));
  const thinkTok = Math.max(0, Number(st?.thinkingTokens || 0));
  const respTok =
    st?.responseTokens != null
      ? Math.max(0, Number(st.responseTokens))
      : Math.max(0, outTok - thinkTok);
  const totalTok = inTok + cacheTok + outTok;
  const ctxTok = Math.max(0, Number(st?.contextTokens ?? totalTok));
  return { inTok, cacheTok, outTok, thinkTok, respTok, totalTok, ctxTok };
}

function finiteSortNum(val, { allowZero = true } = {}) {
  if (val == null || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  if (!allowZero && !(num > 0)) return null;
  return num;
}

function formatPartWithOptionalCost(tokCount, costVal) {
  const countStr = Math.round(Number(tokCount || 0)).toLocaleString();
  if (costVal != null && Number.isFinite(Number(costVal))) {
    return `${countStr} (${formatUsd(Number(costVal), { precise: true })})`;
  }
  return countStr;
}

export function formatCustomTokenComboHeader(rawFormat) {
  const segs = parseClientStepTokenComboSegments(rawFormat);
  return segs.map((seg) => t(`steps.tokSeg.${seg}.th`)).join(' / ');
}

function resolveSegmentDisplay(seg, parts, st) {
  switch (seg) {
    case 'context':
      return {
        short: formatTokens(parts.ctxTok),
        tip: `${t('steps.tokSeg.context.tip')} ${Math.round(parts.ctxTok).toLocaleString()}`,
      };
    case 'in':
      return {
        short: formatTokens(parts.inTok),
        tip: `${t('steps.tokSeg.in.tip')} ${formatPartWithOptionalCost(parts.inTok, st?.inCostUsd)}`,
      };
    case 'out':
      return {
        short: formatTokens(parts.outTok),
        tip: `${t('steps.tokSeg.out.tip')} ${formatPartWithOptionalCost(parts.outTok, st?.outCostUsd)}`,
      };
    case 'cache':
      return {
        short: formatTokens(parts.cacheTok),
        tip: `${t('steps.tokSeg.cache.tip')} ${formatPartWithOptionalCost(parts.cacheTok, st?.cacheCostUsd)}`,
      };
    case 'think':
      return {
        short: formatTokens(parts.thinkTok),
        tip: `${t('steps.tokSeg.think.tip')} ${Math.round(parts.thinkTok).toLocaleString()}`,
      };
    case 'reply':
      return {
        short: formatTokens(parts.respTok),
        tip: `${t('steps.tokSeg.reply.tip')} ${Math.round(parts.respTok).toLocaleString()}`,
      };
    case 'total':
    default:
      return {
        short: formatTokens(parts.totalTok),
        tip: `${t('steps.tokSeg.total.tip')} ${formatPartWithOptionalCost(parts.totalTok, st?.costUsd)}`,
      };
  }
}

function formatStepClockTime(createdAtMs, { compact = false } = {}) {
  const ms = Number(createdAtMs || 0);
  if (!(ms > 0) || !Number.isFinite(ms)) {
    return { text: '—', title: '' };
  }
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const hhmmss = `${hhmm}:${pad(d.getSeconds())}`;
  const full = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmmss}`;
  return { text: compact ? hhmm : hhmmss, title: full };
}

export function isCompactionStepItem(st) {
  if (!st || typeof st !== 'object') return false;
  if (st.isCompactionStep) return true;
  const raw = `${st.activeModelShort ?? st.modelShort ?? ''} ${st.activeModelLabel ?? st.modelLabel ?? ''} ${st.activeModelUpstream ?? st.modelUpstream ?? ''}`;
  return /·(?:压缩|compact)(?=\s|$)|\[自动压缩\]/iu.test(raw);
}

export const STEP_COLUMN_REGISTRY = Object.freeze({
  step: {
    key: 'step',
    thLabel: () => t('stepCol.step.th'),
    optLabel: () => t('stepCol.step.opt'),
    sigPart: (st, ctx) => `${st.stepIndex}:${buildStepColStageSig(ctx, 'step', '')}`,
    sortValue: (st) => finiteSortNum(st?.stepIndex),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st, ctx) => {
      const colCfg = ctx?.displaySettings?.stepColumnConfigs?.step;
      const stepNum = Number(st.stepIndex);
      patchText(refs.valEl, colCfg?.density === 'compact' ? `${stepNum}` : `#${stepNum}`);
    },
  },

  time: {
    key: 'time',
    thLabel: () => t('stepCol.time.th'),
    optLabel: () => t('stepCol.time.opt'),
    sigPart: (st, ctx) => `${st.createdAtMs || 0}:${buildStepColStageSig(ctx, 'time', '')}`,
    sortValue: (st) => finiteSortNum(st?.createdAtMs, { allowZero: false }),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', { className: 'text-muted' }, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st, ctx) => {
      const colCfg = ctx?.displaySettings?.stepColumnConfigs?.time;
      const { text, title } = formatStepClockTime(st.createdAtMs, {
        compact: colCfg?.density === 'compact',
      });
      patchText(refs.valEl, text);
      patchAttr(refs.td, 'title', title || null);
    },
  },

  model: {
    key: 'model',
    thLabel: () => t('stepCol.model.th'),
    optLabel: () => t('stepCol.model.opt'),
    defaultSortDir: 'asc',
    sigPart: (st, ctx) => {
      const disp = resolveModelDisplayInfo(st, ctx.displaySettings, { fallback: '—' });
      return `${disp.baseText}:${disp.title}`;
    },
    sortValue: (st, ctx) => {
      const disp = resolveModelDisplayInfo(st, ctx?.displaySettings, { fallback: '' });
      return String(disp.baseText || '').toLowerCase() || null;
    },
    createCell: () => {
      const nameEl = h('span', { className: 'step-model-name' });
      const wrapEl = h('span', { className: 'step-model-cell' }, [nameEl]);
      const td = h('td', {}, [wrapEl]);
      return { td, refs: { td, wrapEl, nameEl } };
    },
    updateCell: (refs, st, ctx) => {
      const modelDisplay = resolveModelDisplayInfo(st, ctx.displaySettings, { fallback: '—' });
      patchText(refs.nameEl, modelDisplay.baseText);
      patchAttr(refs.td, 'title', modelDisplay.title);
    },
  },

  tps: {
    key: 'tps',
    thLabel: () => t('stepCol.tps.th'),
    optLabel: () => t('stepCol.tps.opt'),
    sigPart: (st, ctx) =>
      `${st.tokPerSec}:${st.selectedSpeedReason || ''}:${st.anomaly?.count ? 1 : 0}:${isCompactionStepItem(st) ? 1 : 0}:${ctx?.showStepSpeedColor === true ? 1 : 0}:${buildStepColStageSig(ctx, 'tps', 'speed')}`,
    sortValue: (st) => finiteSortNum(st?.tokPerSec, { allowZero: false }),
    createCell: () => {
      const speedMain = h('strong', {
        className: 'cell-value step-cell-metric tone-muted',
      });
      const td = h('td', {}, [speedMain]);
      return { td, refs: { td, speedMain } };
    },
    updateCell: (refs, st, ctx) => {
      const colCfg = ctx?.displaySettings?.stepColumnConfigs?.tps;
      const rawText = formatSpeedMetric(st.tokPerSec, ' tok/s');
      patchText(refs.speedMain, colCfg?.density === 'compact' ? stripMetricUnitText(rawText) : rawText);
      const hasValidSpeed =
        st.tokPerSec != null && Number.isFinite(Number(st.tokPerSec)) && Number(st.tokPerSec) > 0;
      const colorEnabled =
        typeof colCfg?.color === 'boolean'
          ? colCfg.color
          : ctx?.showStepSpeedColor === true || Boolean(ctx?.displaySettings?.metricStageRules?.speed);
      const stage = colorEnabled
        ? resolveMetricStageStyle('speed', st.tokPerSec, ctx?.displaySettings)
        : null;
      const toneCls = colorEnabled
        ? stage?.toneClass || (hasValidSpeed ? '' : 'tone-muted')
        : hasValidSpeed
          ? ''
          : 'tone-muted';
      patchAttr(refs.speedMain, 'class', toneCls ? `cell-value step-cell-metric ${toneCls}` : 'cell-value step-cell-metric');
      applyStageColorVars(refs.speedMain, colorEnabled ? stage?.customHex || '' : '');
      const hasCustomRowTip = Boolean(Number(st.anomaly?.count) > 0 || isCompactionStepItem(st));
      const reasonTip = !hasValidSpeed && !hasCustomRowTip ? speedReasonText(st.selectedSpeedReason) : '';
      patchAttr(refs.td, 'title', reasonTip || null);
    },
  },

  stream_tps: {
    key: 'stream_tps',
    thLabel: () => t('stepCol.stream_tps.th'),
    optLabel: () => t('stepCol.stream_tps.opt'),
    sigPart: (st, ctx) =>
      `${st.streamTokPerSec}:${st.streamSpeedReason || ''}:${st.nativeStreamSec ?? ''}:${st.outputTokens ?? ''}:${st.thinkingTokens ?? ''}:${st.streamBufferedHint ? 1 : 0}:${ctx?.showStepSpeedColor === true ? 1 : 0}:${buildStepColStageSig(ctx, 'stream_tps', 'speed')}`,
    sortValue: (st) => finiteSortNum(st?.streamTokPerSec, { allowZero: false }),
    createCell: () => {
      const speedMain = h('strong', {
        className: 'cell-value step-cell-metric tone-muted',
      });
      const td = h('td', {}, [speedMain]);
      return { td, refs: { td, speedMain } };
    },
    updateCell: (refs, st, ctx) => {
      const colCfg = ctx?.displaySettings?.stepColumnConfigs?.stream_tps;
      const rawText = formatSpeedMetric(st.streamTokPerSec, ' tok/s');
      patchText(refs.speedMain, colCfg?.density === 'compact' ? stripMetricUnitText(rawText) : rawText);
      const hasValidSpeed =
        st.streamTokPerSec != null &&
        Number.isFinite(Number(st.streamTokPerSec)) &&
        Number(st.streamTokPerSec) > 0;
      const colorEnabled =
        typeof colCfg?.color === 'boolean'
          ? colCfg.color
          : ctx?.showStepSpeedColor === true || Boolean(ctx?.displaySettings?.metricStageRules?.speed);
      const stage = colorEnabled
        ? resolveMetricStageStyle('speed', st.streamTokPerSec, ctx?.displaySettings)
        : null;
      const toneCls = colorEnabled
        ? stage?.toneClass || (hasValidSpeed ? '' : 'tone-muted')
        : hasValidSpeed
          ? ''
          : 'tone-muted';
      patchAttr(
        refs.speedMain,
        'class',
        toneCls ? `cell-value step-cell-metric ${toneCls}` : 'cell-value step-cell-metric'
      );
      applyStageColorVars(refs.speedMain, colorEnabled ? stage?.customHex || '' : '');
      const tip = formatStreamSpeedHoverTip({
        outputTokens: st.outputTokens,
        thinkingTokens: st.thinkingTokens,
        streamSec: st.nativeStreamSec,
        bufferedHint: Boolean(st.streamBufferedHint),
        reason: hasValidSpeed ? null : st.streamSpeedReason,
      });
      patchAttr(refs.td, 'title', tip || null);
    },
  },

  ttft: {
    key: 'ttft',
    thLabel: () => t('stepCol.ttft.th'),
    optLabel: () => t('stepCol.ttft.opt'),
    sigPart: (st, ctx) =>
      `${st.ttftSec ?? ''}:${st.totalDurationSec ?? ''}:${st.nativeStreamSec ?? ''}:${st.thinkingDurationSec ?? ''}:${st.hasToolCalls ? 1 : 0}:${buildStepColStageSig(ctx, 'ttft', 'ttft')}`,
    sortValue: (st) => finiteSortNum(st?.ttftSec),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st, ctx) => {
      const colCfg = ctx?.displaySettings?.stepColumnConfigs?.ttft;
      const rawText = formatMetric(st.ttftSec, 's');
      patchText(refs.valEl, colCfg?.density === 'compact' ? stripMetricUnitText(rawText) : rawText);
      const colorEnabled = colCfg?.color !== false;
      const stage = colorEnabled
        ? resolveMetricStageStyle('ttft', st.ttftSec, ctx?.displaySettings)
        : null;
      const tone =
        colorEnabled && stage && stage.stageIndex >= 0 && stage.tier !== 'muted'
          ? stage.toneClass
          : '';
      patchAttr(refs.valEl, 'class', tone ? `step-cell-metric ${tone}` : null);
      applyStageColorVars(refs.valEl, colorEnabled ? stage?.customHex || '' : '');
    },
  },

  duration: {
    key: 'duration',
    thLabel: () => t('stepCol.duration.th'),
    optLabel: () => t('stepCol.duration.opt'),
    sigPart: (st, ctx) =>
      `${st.totalDurationSec ?? st.streamDurationSec ?? ''}:${st.ttftSec ?? ''}:${st.nativeStreamSec ?? ''}:${st.thinkingDurationSec ?? ''}:${st.hasToolCalls ? 1 : 0}:${buildStepColStageSig(ctx, 'duration', '')}`,
    sortValue: (st) => finiteSortNum(st?.totalDurationSec ?? st?.streamDurationSec),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st, ctx) => {
      const colCfg = ctx?.displaySettings?.stepColumnConfigs?.duration;
      const dur = st.totalDurationSec ?? st.streamDurationSec ?? null;
      const rawText = formatMetric(dur, 's');
      patchText(refs.valEl, colCfg?.density === 'compact' ? stripMetricUnitText(rawText) : rawText);
    },
  },

  tokens_combo: {
    key: 'tokens_combo',
    thLabel: () => t('stepCol.tokens_combo.th'),
    optLabel: () => t('stepCol.tokens_combo.opt'),
    sigPart: (st) =>
      `${st.isFailedAttemptStep ? 1 : 0}:${st.contextTokens}:${st.outputTokens}:${st.thinkingTokens}:${st.responseTokens}`,
    sortValue: (st) => (st?.isFailedAttemptStep ? null : resolveStepTokenParts(st).ctxTok),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st) => {
      if (st?.isFailedAttemptStep) {
        patchText(refs.valEl, '—');
        patchAttr(refs.valEl, 'class', 'tone-muted');
        patchAttr(refs.td, 'title', null);
        return;
      }
      const parts = resolveStepTokenParts(st);
      patchText(
        refs.valEl,
        `${formatTokens(parts.ctxTok)} / ${formatTokens(parts.thinkTok)} / ${formatTokens(parts.respTok)}`
      );
      patchAttr(refs.valEl, 'class', null);
      patchAttr(
        refs.td,
        'title',
        t('steps.ctxTitle', {
          ctx: Math.round(parts.ctxTok),
          think: Math.round(parts.thinkTok),
          resp: Math.round(parts.respTok),
        })
      );
    },
  },

  tokens_io_cache: {
    key: 'tokens_io_cache',
    thLabel: () => t('stepCol.tokens_io_cache.th'),
    optLabel: () => t('stepCol.tokens_io_cache.opt'),
    sigPart: (st) =>
      `${st.isFailedAttemptStep ? 1 : 0}:${st.inputTokens || 0}:${st.outputTokens || 0}:${st.cacheReadTokens || 0}:${st.inCostUsd ?? ''}:${st.outCostUsd ?? ''}:${st.cacheCostUsd ?? ''}`,
    sortValue: (st) => (st?.isFailedAttemptStep ? null : resolveStepTokenParts(st).totalTok),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st) => {
      if (st?.isFailedAttemptStep) {
        patchText(refs.valEl, '—');
        patchAttr(refs.valEl, 'class', 'tone-muted');
        patchAttr(refs.td, 'title', null);
        return;
      }
      const parts = resolveStepTokenParts(st);
      patchText(
        refs.valEl,
        `${formatTokens(parts.inTok)} / ${formatTokens(parts.outTok)} / ${formatTokens(parts.cacheTok)}`
      );
      patchAttr(refs.valEl, 'class', null);
      patchAttr(
        refs.td,
        'title',
        t('steps.ioCacheTitle', {
          inPart: formatPartWithOptionalCost(parts.inTok, st?.inCostUsd),
          outPart: formatPartWithOptionalCost(parts.outTok, st?.outCostUsd),
          cachePart: formatPartWithOptionalCost(parts.cacheTok, st?.cacheCostUsd),
        })
      );
    },
  },

  tokens_custom: {
    key: 'tokens_custom',
    thLabel: (ctx) => formatCustomTokenComboHeader(ctx?.stepTokenComboFormat),
    optLabel: (ctx) =>
      t('stepCol.tokens_custom.opt', {
        fmt: formatCustomTokenComboHeader(ctx?.stepTokenComboFormat),
      }),
    sigPart: (st, ctx) =>
      `${st.isFailedAttemptStep ? 1 : 0}:${normalizeClientStepTokenComboFormat(ctx?.stepTokenComboFormat)}:${st.contextTokens || 0}:${st.inputTokens || 0}:${st.cacheReadTokens || 0}:${st.outputTokens || 0}:${st.thinkingTokens || 0}:${st.responseTokens ?? ''}:${st.costUsd ?? ''}`,
    sortValue: (st, ctx) => {
      if (st?.isFailedAttemptStep) return null;
      const firstSeg = parseClientStepTokenComboSegments(ctx?.stepTokenComboFormat)[0] || 'total';
      const parts = resolveStepTokenParts(st);
      switch (firstSeg) {
        case 'context': return parts.ctxTok;
        case 'in': return parts.inTok;
        case 'out': return parts.outTok;
        case 'cache': return parts.cacheTok;
        case 'think': return parts.thinkTok;
        case 'reply': return parts.respTok;
        default: return parts.totalTok;
      }
    },
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st, ctx) => {
      if (st?.isFailedAttemptStep) {
        patchText(refs.valEl, '—');
        patchAttr(refs.valEl, 'class', 'tone-muted');
        patchAttr(refs.td, 'title', null);
        return;
      }
      const segs = parseClientStepTokenComboSegments(ctx?.stepTokenComboFormat);
      const parts = resolveStepTokenParts(st);
      const rendered = segs.map((seg) => resolveSegmentDisplay(seg, parts, st));
      patchText(
        refs.valEl,
        rendered.map((r) => r.short).join(' / ')
      );
      patchAttr(refs.valEl, 'class', null);
      patchAttr(
        refs.td,
        'title',
        rendered.map((r) => r.tip).join(' · ')
      );
    },
  },

  input_tokens: {
    key: 'input_tokens',
    thLabel: () => t('stepCol.input_tokens.th'),
    optLabel: () => t('stepCol.input_tokens.opt'),
    sigPart: (st) => `${st.isFailedAttemptStep ? 1 : 0}:${st.inputTokens || 0}`,
    sortValue: (st) => (st?.isFailedAttemptStep ? null : finiteSortNum(st?.inputTokens ?? 0)),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st) => {
      if (st?.isFailedAttemptStep) {
        patchText(refs.valEl, '—');
        patchAttr(refs.valEl, 'class', 'tone-muted');
        return;
      }
      patchText(refs.valEl, formatTokens(st.inputTokens || 0));
      patchAttr(refs.valEl, 'class', null);
    },
  },

  cache_tokens: {
    key: 'cache_tokens',
    thLabel: () => t('stepCol.cache_tokens.th'),
    optLabel: () => t('stepCol.cache_tokens.opt'),
    sigPart: (st) => `${st.isFailedAttemptStep ? 1 : 0}:${st.cacheReadTokens || 0}`,
    sortValue: (st) => (st?.isFailedAttemptStep ? null : finiteSortNum(st?.cacheReadTokens ?? 0)),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st) => {
      if (st?.isFailedAttemptStep) {
        patchText(refs.valEl, '—');
        patchAttr(refs.valEl, 'class', 'tone-muted');
        return;
      }
      patchText(refs.valEl, formatTokens(st.cacheReadTokens || 0));
      patchAttr(refs.valEl, 'class', null);
    },
  },

  output_tokens: {
    key: 'output_tokens',
    thLabel: () => t('stepCol.output_tokens.th'),
    optLabel: () => t('stepCol.output_tokens.opt'),
    sigPart: (st) => `${st.isFailedAttemptStep ? 1 : 0}:${st.outputTokens || 0}`,
    sortValue: (st) => (st?.isFailedAttemptStep ? null : finiteSortNum(st?.outputTokens ?? 0)),
    createCell: () => {
      const valEl = h('span');
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st) => {
      if (st?.isFailedAttemptStep) {
        patchText(refs.valEl, '—');
        patchAttr(refs.valEl, 'class', 'tone-muted');
        return;
      }
      patchText(refs.valEl, formatTokens(st.outputTokens || 0));
      patchAttr(refs.valEl, 'class', null);
    },
  },

  cache: {
    key: 'cache',
    thLabel: () => t('stepCol.cache.th'),
    optLabel: () => t('stepCol.cache.opt'),
    sigPart: (st, ctx) =>
      `${st.isFailedAttemptStep ? 1 : 0}:${st.cacheHitPct ?? ''}:${(st.inputTokens || 0) + (st.cacheReadTokens || 0) > 0 ? 1 : 0}:${st.cacheDiagnosisSig || ''}:${buildStepColStageSig(ctx, 'cache', 'cache')}`,
    sortValue: (st) => {
      if (st?.isFailedAttemptStep || st?.cacheHitPct == null) return null;
      const prompt = Number(st?.inputTokens || 0) + Number(st?.cacheReadTokens || 0);
      return prompt > 0 ? finiteSortNum(st?.cacheHitPct ?? 0) : null;
    },
    createCell: () => {
      const valEl = h('span', {
        className: 'cell-value step-cell-metric tone-muted',
      });
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st, ctx) => {
      if (st?.isFailedAttemptStep || st?.cacheHitPct == null) {
        patchText(refs.valEl, '—');
        patchAttr(refs.valEl, 'class', 'cell-value step-cell-metric tone-muted');
        applyStageColorVars(refs.valEl, '');
        patchClasses(refs.td, { 'has-cache-diag': false });
        return;
      }
      const colCfg = ctx?.displaySettings?.stepColumnConfigs?.cache;
      const promptTokens = Number(st.inputTokens || 0) + Number(st.cacheReadTokens || 0);
      const rawText = formatCachePct(st.cacheHitPct ?? 0);
      patchText(refs.valEl, colCfg?.density === 'compact' ? stripMetricUnitText(rawText) : rawText);
      const colorEnabled = colCfg?.color !== false;
      const stage = colorEnabled
        ? resolveMetricStageStyle('cache', st.cacheHitPct ?? 0, ctx?.displaySettings, {
            promptTokens,
          })
        : null;
      const tone = colorEnabled
        ? stage?.toneClass || (stage?.stageIndex < 0 ? 'tone-muted' : '')
        : '';
      patchAttr(
        refs.valEl,
        'class',
        tone ? `cell-value step-cell-metric ${tone}` : 'cell-value step-cell-metric'
      );
      applyStageColorVars(refs.valEl, colorEnabled ? stage?.customHex || '' : '');
      patchClasses(refs.td, { 'has-cache-diag': hasStepCacheDiagnosis(st) });
    },
  },

  cost: {
    key: 'cost',
    thLabel: () => t('stepCol.cost.th'),
    optLabel: () => t('stepCol.cost.opt'),
    sigPart: (st, ctx) =>
      `${st.isFailedAttemptStep ? 1 : 0}:${st.costUsd}:${buildStepColStageSig(ctx, 'cost', 'cost')}`,
    sortValue: (st) => (st?.isFailedAttemptStep ? null : finiteSortNum(st?.costUsd)),
    createCell: () => {
      const valEl = h('span', { className: 'step-cost-value' });
      const td = h('td', {}, [valEl]);
      return { td, refs: { td, valEl } };
    },
    updateCell: (refs, st, ctx) => {
      if (st?.isFailedAttemptStep) {
        patchText(refs.valEl, '—');
        patchAttr(refs.valEl, 'class', 'step-cost-value tone-muted');
        applyStageColorVars(refs.valEl, '');
        return;
      }
      const colCfg = ctx?.displaySettings?.stepColumnConfigs?.cost;
      const costVal = st.costUsd;
      const rawText = formatUsd(costVal, { precise: true });
      patchText(refs.valEl, colCfg?.density === 'compact' ? stripMetricUnitText(rawText) : rawText);
      const colorEnabled = colCfg?.color !== false;
      const stage = colorEnabled
        ? resolveMetricStageStyle('cost', costVal, ctx?.displaySettings)
        : null;
      const tone = colorEnabled && stage && stage.stageIndex >= 0 ? stage.toneClass : '';
      patchAttr(refs.valEl, 'class', `step-cost-value${tone ? ` ${tone}` : ''}`);
      applyStageColorVars(refs.valEl, colorEnabled ? stage?.customHex || '' : '');
    },
  },
});

export function getStepColumnOptions(
  stepTokenComboFormat = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT
) {
  const ctx = { stepTokenComboFormat };
  return STEP_COLUMN_KEYS.map((key) => ({
    value: key,
    label: STEP_COLUMN_REGISTRY[key].optLabel(ctx),
  }));
}

/**
 * 按指定列对步骤数组进行稳定排序（空值/不可用测速值始终置底）。
 *
 * @param {Array<object>} steps
 * @param {string} sortKey
 * @param {'asc'|'desc'|''} sortDir
 * @param {object} [ctx]
 * @returns {Array<object>}
 */
export function sortStepsByColumn(steps, sortKey, sortDir, ctx = {}) {
  if (!Array.isArray(steps) || steps.length <= 1 || !sortKey || !sortDir) {
    return Array.isArray(steps) ? steps : [];
  }
  const col = STEP_COLUMN_REGISTRY[sortKey];
  if (!col || typeof col.sortValue !== 'function') return steps;
  const mul = sortDir === 'asc' ? 1 : -1;
  const decorated = steps.map((st, origIdx) => ({
    st,
    origIdx,
    val: col.sortValue(st, ctx),
  }));
  decorated.sort((a, b) => {
    const aNull = a.val === null || a.val === undefined;
    const bNull = b.val === null || b.val === undefined;
    if (aNull && bNull) return a.origIdx - b.origIdx;
    if (aNull) return 1;
    if (bNull) return -1;
    let cmp = 0;
    if (typeof a.val === 'string' || typeof b.val === 'string') {
      cmp = String(a.val).localeCompare(String(b.val));
    } else {
      cmp = Number(a.val) - Number(b.val);
    }
    if (cmp !== 0) return cmp * mul;
    return a.origIdx - b.origIdx;
  });
  return decorated.map((d) => d.st);
}
