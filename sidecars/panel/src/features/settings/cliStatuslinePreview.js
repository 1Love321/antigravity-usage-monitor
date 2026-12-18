/**
 * @fileoverview CLI slot preview labels, percentages and semantic tones.
 */
import {
  formatMetric,
  formatTokens,
  formatUsd,
  resolveMetricStageStyle,
} from '../../core/formatters.js';
import { resolveSpecificQuotaSlotSummary } from '../../registries/metricRegistry.js';
import { t } from '../../i18n/index.js';
import {
  CAPSULE_QUOTA_WINDOW_SLOT_KEYS,
  resolveCliSlotConfig,
} from '../../../shared/settings-normalization.mjs';

function stageToneForCli(stage, fallbackTone = 'normal') {
  if (!stage || stage.stageIndex < 0) return { tone: fallbackTone, customHex: '' };
  if (stage.customHex) return { tone: 'custom', customHex: stage.customHex };
  if (stage.tier) return { tone: stage.tier, customHex: '' };
  return { tone: 'normal', customHex: '' };
}

export function formatCliPreviewSlot(slotKey, slotCtx) {
  const safeCtx = slotCtx || {};
  const settings = safeCtx.settings || null;
  const quotas = safeCtx.quotas || {};
  const slotCfg = resolveCliSlotConfig(slotKey, settings);
  const isCompact = slotCfg.density === 'compact';
  const showBar = slotCfg.graphic === 'pill' || slotCfg.graphic === 'bar';
  const wkCompact = t('fmt.weekCompact');
  const quotaPct = (key, fallback) => {
    const summary = resolveSpecificQuotaSlotSummary(quotas, key);
    return summary && Number.isFinite(summary.roundedPct) ? summary.roundedPct : fallback;
  };
  switch (slotKey) {
    case 'tps': {
      const raw = Number.isFinite(Number(safeCtx.tps)) ? Number(safeCtx.tps) : 68.4;
      const val = raw.toFixed(1);
      const st = stageToneForCli(resolveMetricStageStyle('speed', raw, settings), 'good');
      return { prefix: '', text: isCompact ? val : `${val} t/s`, ...st, pillPct: null };
    }
    case 'stream_tps': {
      const raw = Number.isFinite(Number(safeCtx.streamTps)) ? Number(safeCtx.streamTps) : 124.0;
      const val = raw.toFixed(1);
      const st = stageToneForCli(resolveMetricStageStyle('speed', raw, settings), 'good');
      return {
        prefix: '',
        text: isCompact ? val : t('fmt.cliStream', { val }),
        ...st,
        pillPct: null,
      };
    }
    case 'avg_tps': {
      const raw = Number.isFinite(Number(safeCtx.avgTps)) ? Number(safeCtx.avgTps) : 59.6;
      const val = raw.toFixed(1);
      const st = stageToneForCli(resolveMetricStageStyle('speed', raw, settings), 'info');
      return {
        prefix: '',
        text: isCompact ? val : t('fmt.cliAvg', { val }),
        ...st,
        pillPct: null,
      };
    }
    case 'ttft': {
      const raw = Number.isFinite(Number(safeCtx.ttft)) ? Number(safeCtx.ttft) : 1.1;
      const val = formatMetric(raw, isCompact ? '' : 's');
      const st = stageToneForCli(resolveMetricStageStyle('ttft', raw, settings), 'normal');
      return { prefix: '', text: val, ...st, pillPct: null };
    }
    case 'cost': {
      const num = Number.isFinite(Number(safeCtx.stepCost)) ? Number(safeCtx.stepCost) : 0.042;
      const st = stageToneForCli(resolveMetricStageStyle('cost', num, settings), 'normal');
      return { prefix: '', text: isCompact ? num.toFixed(3) : `$${num.toFixed(3)}`, ...st, pillPct: null };
    }
    case 'session_cost': {
      const num = Number.isFinite(Number(safeCtx.sessionCost)) ? Number(safeCtx.sessionCost) : 1.28;
      return {
        prefix: '',
        text: isCompact ? num.toFixed(2) : formatUsd(num),
        tone: 'normal',
        customHex: '',
        pillPct: null,
      };
    }
    case 'cache_hit': {
      const pct = Number.isFinite(Number(safeCtx.cacheHitPct))
        ? Math.round(Number(safeCtx.cacheHitPct))
        : 95;
      const st = stageToneForCli(resolveMetricStageStyle('cache', pct, settings), 'good');
      if (isCompact && showBar) {
        return { prefix: '', text: '', ...st, pillPct: pct };
      }
      return {
        prefix: '',
        text: isCompact ? String(pct) : t('fmt.cliCache', { pct }),
        ...st,
        pillPct: showBar ? pct : null,
      };
    }
    case 'cache_ttl': {
      return {
        prefix: isCompact ? '' : t('fmt.capsuleCacheTtlPrefix'),
        text: '3m40s',
        tone: 'good',
        customHex: '',
        pillPct: null,
      };
    }
    case 'session_tokens': {
      const tokStr = Number.isFinite(Number(safeCtx.sessionTokens))
        ? formatTokens(Number(safeCtx.sessionTokens))
        : '1.8M';
      return {
        prefix: '',
        text: isCompact ? tokStr : `${tokStr} tok`,
        tone: 'muted',
        customHex: '',
        pillPct: null,
      };
    }
    case 'quota_auto':
    case 'quota_current':
    case 'gemini_quota':
    case 'claude_quota':
    case 'gemini_5h':
    case 'gemini_weekly':
    case 'argon_weekly':
    case 'claude_5h':
    case 'claude_weekly': {
      const fallbackMap = {
        quota_auto: 64,
        quota_current: 52,
        gemini_quota: 52,
        claude_quota: 32,
        gemini_5h: 64,
        gemini_weekly: 52,
        argon_weekly: 42,
        claude_5h: 32,
        claude_weekly: 59,
      };
      const isUnifiedSlot = CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(slotKey);
      const dynamicSummary = isUnifiedSlot
        ? resolveSpecificQuotaSlotSummary(quotas, slotKey, slotCfg.quotaWindow)
        : null;
      const prefixMap = {
        quota_auto: t('fmt.cliQuotaAuto'),
        quota_current: `${dynamicSummary?.poolPrefix || 'G5h'} `,
        gemini_quota: `${dynamicSummary?.poolPrefix || 'G5h'} `,
        claude_quota: `${dynamicSummary?.poolPrefix || 'C5h'} `,
        gemini_5h: 'G5h ',
        gemini_weekly: `G${wkCompact} `,
        argon_weekly: `${dynamicSummary?.poolPrefix || `A${wkCompact}`} `,
        claude_5h: 'C5h ',
        claude_weekly: `C${wkCompact} `,
      };
      const pct =
        dynamicSummary && Number.isFinite(dynamicSummary.roundedPct)
          ? dynamicSummary.roundedPct
          : quotaPct(slotKey, fallbackMap[slotKey] ?? 60);
      const st = stageToneForCli(
        resolveMetricStageStyle('quota', pct, settings, { isRemainingPct: true }),
        'good'
      );
      if (isCompact && showBar) {
        return { prefix: '', text: '', ...st, pillPct: pct };
      }
      const displayText = isCompact
        ? dynamicSummary?.compactText || (slotKey === 'quota_current' ? '64/52' : String(pct))
        : dynamicSummary?.fullText ||
          (slotKey === 'quota_current' ? `64% · ${wkCompact} 52%` : `${pct}%`);
      return {
        prefix: isCompact ? '' : prefixMap[slotKey] || '',
        text: displayText,
        ...st,
        pillPct: showBar ? pct : null,
      };
    }
    case 'context':
    default: {
      const pct = Number.isFinite(Number(safeCtx.usedPct))
        ? Math.round(Number(safeCtx.usedPct))
        : 56;
      const st = stageToneForCli(resolveMetricStageStyle('context', pct, settings), 'accent');
      if (isCompact && showBar) {
        return { prefix: '', text: '', ...st, pillPct: pct };
      }
      return {
        prefix: isCompact ? '' : t('fmt.cliCtx'),
        text: isCompact ? String(pct) : `${pct}%`,
        ...st,
        pillPct: showBar ? pct : null,
      };
    }
  }
}

