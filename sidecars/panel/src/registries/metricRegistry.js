/**
 * @fileoverview Decoupled Metric Registry (`metricRegistry.js`).
 * Centralizes presentation & option metadata for:
 * 1. Topbar / Composer Capsule Slots (1..5 items out of 13 metrics)
 * 2. Live Overview / Hover First-Row Metric Matrix (1..4 items out of 9 metrics)
 */

import { formatAgentBadgeText } from '../domain/agentPresentation.js';
import {
  formatCachePct,
  formatMetric,
  formatPctNumber,
  formatQuotaPoolLabel,
  formatTokens,
  formatUsd,
  resolveMetricStageStyle,
} from '../core/formatters.js';
import { resolveModelDisplayInfo } from '../domain/modelPresentation.js';
import {
  formatStreamSpeedHoverTip,
  formatTimingDetailSec,
  sampleSummary,
  speedReasonText,
} from '../domain/stepDiagnostics.js';
import { t } from '../i18n/index.js';
import {
  CAPSULE_QUOTA_WINDOW_SLOT_KEYS,
  OVERVIEW_METRIC_KEYS,
  TOPBAR_SLOT_KEYS,
  resolveCapsuleSlotConfig,
} from '../../shared/settings-normalization.mjs';
import {
  evaluatePromptCacheStatus,
  formatCompactCapsuleCost,
  formatCompactCapsuleTtft,
  formatPromptCacheCountdown,
  hasAnyAvailableQuotaPool,
  hasArgonWeeklyQuotaPool,
  hasClaudeQuotaPool,
  resolveCapsuleQuotaSlotPct,
  resolveQuotaSlotPair,
  resolveQuotaSlotWindowCapabilities,
  stripMetricUnitText,
} from '../../shared/telemetry-display-rules.mjs';

export {
  OVERVIEW_METRIC_KEYS,
  formatCompactCapsuleCost,
  formatCompactCapsuleTtft,
  hasAnyAvailableQuotaPool,
  hasArgonWeeklyQuotaPool,
  hasClaudeQuotaPool,
  resolveQuotaSlotWindowCapabilities,
};
export const CAPSULE_METRIC_KEYS = TOPBAR_SLOT_KEYS;

const LEGACY_SPLIT_QUOTA_SLOT_KEYS = new Set([
  'gemini_5h',
  'gemini_weekly',
  'claude_5h',
  'claude_weekly',
]);

export function getCapsuleMetricOptions({
  quotas = null,
  selectedSlots = [],
  settings = null,
  includeCacheTtl = false,
} = {}) {
  const selectedSet = new Set(Array.isArray(selectedSlots) ? selectedSlots : []);
  const showArgonWeekly = hasArgonWeeklyQuotaPool(quotas) || selectedSet.has('argon_weekly');
  const hideClaudeSlots = hasAnyAvailableQuotaPool(quotas) && !hasClaudeQuotaPool(quotas);
  const showCacheTtl =
    (includeCacheTtl && settings?.promptCacheAlertEnabled === true) ||
    selectedSet.has('cache_ttl');
  return CAPSULE_METRIC_KEYS.filter((key) => {
    if (LEGACY_SPLIT_QUOTA_SLOT_KEYS.has(key)) {
      return selectedSet.has(key);
    }
    if (key === 'argon_weekly') return showArgonWeekly;
    if (key === 'cache_ttl') return showCacheTtl;
    if (key === 'claude_quota' && hideClaudeSlots) {
      return selectedSet.has(key);
    }
    return true;
  }).map((key) => ({
    value: key,
    label: t(`capMetric.${key}`),
  }));
}

export function getOverviewMetricOptions() {
  return OVERVIEW_METRIC_KEYS.map((key) => ({
    value: key,
    label: t(`ovMetric.${key}`),
  }));
}

/**
 * 将格式化后的指标文本拆分为主体数值与尾随单位（如 `'68.4 tok/s'` → `{ main: '68.4', unit: 'tok/s' }`），
 * 便于大尺寸趋势卡片将数值加粗放大、单位轻量化排版。
 *
 * @param {string} valueText
 * @returns {{ main: string, unit: string }}
 */
export function splitMetricValueAndUnit(valueText) {
  const str = String(valueText ?? '—').trim();
  if (!str) return { main: '—', unit: '' };
  const match = str.match(/^([+-]?\$?[\d.,]+[kKmMbB]?)(?:\s*(tok\/s|t\/s|ms|s|%))$/);
  if (match) {
    return { main: match[1], unit: match[2] };
  }
  return { main: str, unit: '' };
}

const SPARKLINE_DEFAULT_WIDTH_BY_COLS = Object.freeze({ 1: 248, 2: 136, 3: 74 });
const SPARKLINE_DEFAULT_HEIGHT = 34;
const SPARKLINE_MIN_WIDTH = 28;
const SPARKLINE_MAX_WIDTH = 640;
const SPARKLINE_MIN_HEIGHT = 24;
const SPARKLINE_MAX_HEIGHT = 120;
const SPARKLINE_PAD_X = 4;
const SPARKLINE_TARGET_PITCH_PX = 7.5;
const SPARKLINE_MIN_POINTS = 5;
const SPARKLINE_MAX_POINTS = 48;

/**
 * 根据折线容器实际可用像素宽高，自适应计算 SVG 画布尺寸、采样步数上限与笔触粗细：
 * - 保持约 7.5px / 步的均衡节奏：极窄 3 列悬浮卡收敛为 5~7 步避免锯齿拥挤，
 *   宽卡 / 单列 / 宽屏面板则平滑扩展至最多 48 步以展示更长趋势；
 * - 支持按容器实测高度自适应拉伸纵轴（宽卡满高、2×2 大卡随隐藏标题/副标自动舒展），
 * - 未挂载或无法测宽时（如首帧 / 无头测试）按列数回退至默认基准尺寸。
 *
 * @param {number} [availableWidth]
 * @param {number} [colCount=3]
 * @param {number} [availableHeight=0]
 */
export function resolveAdaptiveSparklineSpec(availableWidth, colCount = 3, availableHeight = 0) {
  const safeCols = colCount === 1 || colCount === 2 ? colCount : 3;
  const fallbackWidth = SPARKLINE_DEFAULT_WIDTH_BY_COLS[safeCols];
  const rawWidth = Number(availableWidth);
  const width =
    Number.isFinite(rawWidth) && rawWidth > 0
      ? Math.max(SPARKLINE_MIN_WIDTH, Math.min(SPARKLINE_MAX_WIDTH, Math.round(rawWidth)))
      : fallbackWidth;
  const rawHeight = Number(availableHeight);
  const height =
    Number.isFinite(rawHeight) && rawHeight > 0
      ? Math.max(SPARKLINE_MIN_HEIGHT, Math.min(SPARKLINE_MAX_HEIGHT, Math.round(rawHeight)))
      : SPARKLINE_DEFAULT_HEIGHT;
  const plotWidth = Math.max(8, width - SPARKLINE_PAD_X * 2);
  const maxPoints = Math.max(
    SPARKLINE_MIN_POINTS,
    Math.min(SPARKLINE_MAX_POINTS, Math.floor(plotWidth / SPARKLINE_TARGET_PITCH_PX) + 1)
  );
  return {
    width,
    height,
    maxPoints,
    strokeWidth: width < 64 ? '1.5' : width < 100 ? '1.55' : height >= 56 ? '1.8' : '1.65',
    dotRadius: width < 64 ? '2.25' : width < 100 ? '2.5' : height >= 56 ? '3' : '2.75',
  };
}

/**
 * 从 `recentSteps`（默认按时间倒序）提取指定指标的时间顺序序列（从旧到新，最多取末 `maxPoints` 点），
 * 用于驱动悬浮窗大尺寸实时指标卡片右侧的迷你走势折线图。
 *
 * @param {string} metricKey
 * @param {Array<Record<string, any>>} [steps=[]]
 * @param {{ maxPoints?: number, limitTokens?: number }} [options]
 * @returns {number[]}
 */
export function extractOverviewMetricSeries(
  metricKey,
  steps = [],
  { maxPoints = 16, limitTokens = 256000 } = {}
) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const cap = Math.max(2, Number(maxPoints) || 16);
  const safeLimit = Number(limitTokens) > 0 ? Number(limitTokens) : 256000;
  const series = [];

  if (metricKey === 'avg_tps') {
    let sum = 0;
    let count = 0;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const v = Number(steps[i]?.tokPerSec);
      if (Number.isFinite(v) && v > 0) {
        sum += v;
        count += 1;
        series.push(+(sum / count).toFixed(2));
      }
    }
    return series.slice(-cap);
  }

  if (metricKey === 'session_cost') {
    let acc = 0;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const raw = steps[i]?.costUsd;
      if (raw != null && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
        acc += Number(raw);
        series.push(+acc.toFixed(4));
      }
    }
    return series.slice(-cap);
  }

  if (metricKey === 'session_tokens') {
    let acc = 0;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i];
      if (!s) continue;
      const inTok = Math.max(0, Number(s.inputTokens || 0));
      const cacheTok = Math.max(0, Number(s.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(s.outputTokens || 0));
      const stepTotal = inTok + cacheTok + outTok || Math.max(0, Number(s.contextTokens || 0));
      if (stepTotal > 0) {
        acc += stepTotal;
        series.push(acc);
      }
    }
    return series.slice(-cap);
  }

  // Non-cumulative per-step metrics: collect at most `cap` most recent valid points in O(cap)
  const rev = [];
  for (let i = 0; i < steps.length && rev.length < cap; i += 1) {
    const s = steps[i];
    if (!s) continue;
    let val = null;
    if (metricKey === 'tps') {
      const v = Number(s.tokPerSec);
      if (Number.isFinite(v) && v > 0) val = v;
    } else if (metricKey === 'stream_tps') {
      const v = Number(s.streamTokPerSec);
      if (Number.isFinite(v) && v > 0) val = v;
    } else if (metricKey === 'ttft') {
      if (s.ttftSec != null && Number.isFinite(Number(s.ttftSec)) && Number(s.ttftSec) >= 0) {
        val = Number(s.ttftSec);
      }
    } else if (metricKey === 'step_cost') {
      if (s.costUsd != null && Number.isFinite(Number(s.costUsd)) && Number(s.costUsd) >= 0) {
        val = Number(s.costUsd);
      }
    } else if (metricKey === 'cache_hit') {
      if (
        s.cacheHitPct != null &&
        Number.isFinite(Number(s.cacheHitPct)) &&
        Number(s.cacheHitPct) >= 0
      ) {
        val = Math.min(100, Number(s.cacheHitPct));
      }
    } else if (metricKey === 'context_usage') {
      const v = Number(s.contextTokens);
      if (Number.isFinite(v) && v > 0) {
        val = Math.min(100, +((v / safeLimit) * 100).toFixed(2));
      }
    }
    if (val !== null) rev.push(val);
  }
  rev.reverse();
  return rev;
}

/**
 * 将数值序列映射为轻量迷你折线图 SVG 几何路径（含折线坐标、底部渐变面积闭合路径与末端圆点坐标）。
 *
 * @param {number[]} values
 * @param {{ width?: number, height?: number, padTop?: number, padBottom?: number, padX?: number }} [dims]
 */
export function buildSparklineGeometry(
  values = [],
  { width = 108, height = 34, padTop = 4, padBottom = 5, padX = 4 } = {}
) {
  const pts = Array.isArray(values)
    ? values.map(Number).filter((n) => Number.isFinite(n))
    : [];
  const baselineY = +(height - 2).toFixed(1);
  const plotTop = padTop;
  const plotBottom = height - padBottom;
  const plotH = Math.max(4, plotBottom - plotTop);
  const plotW = Math.max(8, width - padX * 2);

  if (pts.length === 0) {
    return {
      hasLine: false,
      hasDot: false,
      linePoints: '',
      areaPath: '',
      lastX: 0,
      lastY: 0,
      baselineY,
    };
  }

  if (pts.length === 1) {
    const midY = +(plotTop + plotH * 0.5).toFixed(1);
    const startX = +(padX + plotW * 0.52).toFixed(1);
    const endX = +(width - padX).toFixed(1);
    return {
      hasLine: true,
      hasDot: true,
      linePoints: `${startX},${midY} ${endX},${midY}`,
      areaPath: `M ${startX},${midY} L ${endX},${midY} L ${endX},${baselineY} L ${startX},${baselineY} Z`,
      lastX: endX,
      lastY: midY,
      baselineY,
    };
  }

  let min = pts[0];
  let max = pts[0];
  for (let i = 1; i < pts.length; i += 1) {
    if (pts[i] < min) min = pts[i];
    if (pts[i] > max) max = pts[i];
  }
  const span = max - min;
  const coords = [];
  for (let i = 0; i < pts.length; i += 1) {
    const x = +(padX + (i / (pts.length - 1)) * plotW).toFixed(1);
    const y =
      span > 1e-9
        ? +(plotBottom - ((pts[i] - min) / span) * plotH).toFixed(1)
        : +(plotTop + plotH * 0.5).toFixed(1);
    coords.push([x, y]);
  }

  const linePoints = coords.map(([x, y]) => `${x},${y}`).join(' ');
  const first = coords[0];
  const last = coords[coords.length - 1];
  const lineSegments = coords
    .slice(1)
    .map(([x, y]) => `L ${x},${y}`)
    .join(' ');
  const areaPath = `M ${first[0]},${first[1]} ${lineSegments} L ${last[0]},${baselineY} L ${first[0]},${baselineY} Z`;

  return {
    hasLine: true,
    hasDot: true,
    linePoints,
    areaPath,
    lastX: last[0],
    lastY: last[1],
    baselineY,
  };
}

function isPresentPct(value) {
  return value != null && Number.isFinite(Number(value));
}

export function resolveQuotaCapsuleSummary(quotas) {
  if (!quotas) return null;
  const activePool = quotas.activePool;
  const weekly = quotas.weekly;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const candidates = [];
  const defaultPoolName = t('fmt.activePool');
  const wkTag = t('fmt.weekTag');
  const wkCompact = t('fmt.weekCompact');

  if (activePool && isPresentPct(activePool.remainingPct)) {
    candidates.push({
      pct: Number(activePool.remainingPct),
      label: formatQuotaPoolLabel(activePool.poolLabel || activePool.family, {
        fallback: defaultPoolName,
      }),
      windowTag: '5h',
    });
  }
  if (activePool && isPresentPct(activePool.weeklyRemainingPct)) {
    candidates.push({
      pct: Number(activePool.weeklyRemainingPct),
      label: formatQuotaPoolLabel(activePool.poolLabel || activePool.family, {
        fallback: defaultPoolName,
      }),
      windowTag: wkTag,
    });
  }
  if (!candidates.length && weekly && isPresentPct(weekly.remainingPct)) {
    candidates.push({
      pct: Number(weekly.remainingPct),
      label: formatQuotaPoolLabel(weekly.poolFamily, {
        fallback: t('fmt.weeklyQuota'),
      }),
      windowTag: wkTag,
    });
  }
  if (!candidates.length && pools.length > 0) {
    for (const p of pools) {
      const pLabel = formatQuotaPoolLabel(p?.poolLabel || p?.family, {
        fallback: defaultPoolName,
      });
      if (p && isPresentPct(p.remainingPct)) {
        candidates.push({ pct: Number(p.remainingPct), label: pLabel, windowTag: '5h' });
      }
      if (p && isPresentPct(p.weeklyRemainingPct)) {
        candidates.push({ pct: Number(p.weeklyRemainingPct), label: pLabel, windowTag: wkTag });
      }
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.pct - b.pct);
  const tightest = candidates[0];
  const runnerUp = candidates.length > 1 ? candidates[1] : null;
  const rounded = Math.max(0, Math.min(100, Math.round(tightest.pct)));
  const runnerPct = runnerUp ? Math.max(0, Math.min(100, Math.round(runnerUp.pct))) : null;
  const subLabelText = runnerUp
    ? runnerUp.label === tightest.label
      ? `${tightest.label} ${tightest.windowTag} · ${runnerUp.windowTag} ${runnerPct}%`
      : `${tightest.label} ${tightest.windowTag} · ${runnerUp.label} ${runnerUp.windowTag} ${runnerPct}%`
    : `${tightest.label} · ${tightest.windowTag}`;
  const tightestIsClaude = /claude|gpt|fable|oss|third/i.test(String(tightest.label || ''));
  const tightestIsArgon = !tightestIsClaude && /\bargon\b/i.test(String(tightest.label || ''));
  const tightestIsGemini =
    !tightestIsClaude && !tightestIsArgon && /gemini|carbon|neon|flash|pro/i.test(String(tightest.label || ''));
  const tightestWinShort = tightest.windowTag === '5h' ? '5h' : wkCompact;
  const poolPrefix = tightestIsClaude
    ? `C${tightestWinShort}`
    : tightestIsArgon
      ? `A${tightestWinShort}`
      : tightestIsGemini
        ? `G${tightestWinShort}`
        : tightest.windowTag === '5h'
          ? '5h'
          : wkTag;
  return {
    roundedPct: rounded,
    shortText: t('capsule.quotaLeft', { pct: rounded }),
    poolPrefix,
    subLabelText,
    detailText: candidates
      .map((c) => {
        const cPct = Math.max(0, Math.min(100, Math.round(c.pct)));
        return `${c.label} ${c.windowTag} ${t('capsule.quotaLeft', { pct: cPct })}`;
      })
      .join(' · '),
  };
}

function resolveQuotaCapsulePrefix(metricKey, quotaSum) {
  const wkCompact = t('fmt.weekCompact');
  if (metricKey === 'gemini_5h') return 'G5h';
  if (metricKey === 'gemini_weekly') return `G${wkCompact}`;
  if (metricKey === 'claude_5h') return 'C5h';
  if (metricKey === 'claude_weekly') return `C${wkCompact}`;
  if (quotaSum?.poolPrefix) return quotaSum.poolPrefix;
  if (metricKey === 'gemini_quota') return 'G5h';
  if (metricKey === 'claude_quota') return 'C5h';
  if (metricKey === 'argon_weekly') return `A${wkCompact}`;
  return t('fmt.quotaPrefix');
}

/**
 * 解析指定模型池（Gemini / Claude & GPT / Argon）或动态当前模型槽位的剩余百分比摘要。
 *
 * @param {object|null|undefined} quotas
 * @param {string} slotKey
 * @param {'both'|'5h'|'weekly'} [quotaWindow='both']
 * @returns {{ roundedPct: number, shortText: string, poolPrefix?: string, fullText?: string, compactText?: string } | null}
 */
export function resolveSpecificQuotaSlotSummary(quotas, slotKey, quotaWindow = 'both') {
  if (CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(slotKey)) {
    const pair = resolveQuotaSlotPair(quotas, slotKey, quotaWindow);
    if (!pair) return null;
    const wkCompact = t('fmt.weekCompact');
    const { d5h, dWk, tightestPct } = pair;
    if (d5h && dWk) {
      const p5 = d5h.prefixLetter ? `${d5h.prefixLetter}5h` : '5h';
      const wkLabel =
        dWk.prefixLetter && dWk.prefixLetter !== d5h.prefixLetter
          ? `${dWk.prefixLetter}${wkCompact}`
          : wkCompact;
      return {
        roundedPct: tightestPct,
        shortText: t('capsule.quotaLeft', { pct: tightestPct }),
        poolPrefix: p5,
        fullText: `${d5h.roundedPct}% · ${wkLabel} ${dWk.roundedPct}%`,
        compactText: `${d5h.roundedPct}/${dWk.roundedPct}`,
      };
    }
    const single = d5h || dWk;
    const winTag = single.windowTag === '5h' ? '5h' : wkCompact;
    const poolPrefix = single.prefixLetter ? `${single.prefixLetter}${winTag}` : winTag;
    return {
      roundedPct: single.roundedPct,
      shortText: t('capsule.quotaLeft', { pct: single.roundedPct }),
      poolPrefix,
      fullText: `${single.roundedPct}%`,
      compactText: String(single.roundedPct),
    };
  }
  const rounded = resolveCapsuleQuotaSlotPct(quotas, slotKey, quotaWindow);
  if (rounded == null) return null;
  return {
    roundedPct: rounded,
    shortText: t('capsule.quotaLeft', { pct: rounded }),
  };
}

/**
 * 解析顶栏/输入框精简胶囊单槽位展示结构（支持每槽位 `简/繁`、`圆环/进度条/文字` 及全局 3-4 档色阶）。
 *
 * @param {string} metricKey
 * @param {object} slotCtx
 * @param {number} ringCircumference
 * @param {{ settings?: object|null, slotConfig?: object|null }} [options]
 */
export function resolveCapsuleMetricPresentation(
  metricKey,
  slotCtx,
  ringCircumference,
  options = {}
) {
  const effSettings = options?.settings || slotCtx?.settings || null;
  const slotCfg = resolveCapsuleSlotConfig(
    metricKey,
    options?.slotConfig ? { capsuleSlotConfigs: { [metricKey]: options.slotConfig } } : effSettings
  );
  const isCompact = slotCfg.density === 'compact';
  const graphic = slotCfg.graphic || 'text';

  if (!metricKey || metricKey === 'none') {
    return {
      hidden: true,
      metric: 'none',
      segClass: 'wm-cap-slot',
      textClass: 'wm-slot-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact: false,
      graphic: 'text',
      dashOffset: ringCircumference,
      text: '',
      toneClass: '',
      customHex: '',
      running: false,
      warn: false,
      danger: false,
    };
  }

  if (metricKey === 'context') {
    const showRing = graphic === 'ring';
    const showBar = graphic === 'bar';
    const hideText = isCompact && (showRing || showBar);
    const extraSegCls = `${showRing ? ' is-ring-slot' : showBar ? ' is-bar-slot' : ' is-text-only-slot'}${hideText ? ' is-graphic-only' : ''}${isCompact ? ' is-slot-compact' : ''}`;
    if (!slotCtx.hasTelemetry) {
      return {
        hidden: false,
        metric: 'context',
        segClass: `wm-cap-slot wm-ctx-seg${extraSegCls}`,
        textClass: 'wm-slot-text wm-ctx-pct',
        showRing,
        showBar,
        barPct: 0,
        hideText,
        isCompact,
        graphic,
        dashOffset: ringCircumference,
        text: isCompact ? '--' : '--%',
        toneClass: '',
        customHex: '',
        running: false,
        warn: false,
        danger: false,
      };
    }
    const clampedPct = Math.max(0, Math.min(100, Number(slotCtx.usedPct || 0)));
    const stage = resolveMetricStageStyle('context', clampedPct, effSettings);
    const toneClass = stage.toneClass || '';
    return {
      hidden: false,
      metric: 'context',
      segClass: `wm-cap-slot wm-ctx-seg${extraSegCls}`,
      textClass: 'wm-slot-text wm-ctx-pct',
      showRing,
      showBar,
      barPct: clampedPct,
      hideText,
      isCompact,
      graphic,
      dashOffset: slotCtx.dashOffset,
      text: isCompact ? String(Math.round(clampedPct)) : `${Math.round(clampedPct)}%`,
      toneClass,
      customHex: stage.customHex || '',
      running: false,
      warn: stage.tier === 'warn',
      danger: stage.tier === 'danger',
    };
  }

  if (metricKey === 'tps') {
    const extraSegCls = isCompact ? ' is-slot-compact' : '';
    if (!slotCtx.hasTelemetry) {
      return {
        hidden: false,
        metric: 'tps',
        segClass: `wm-cap-slot wm-seg-speed${extraSegCls}`,
        textClass: 'wm-slot-text wm-speed-text',
        showRing: false,
        showBar: false,
        barPct: 0,
        hideText: false,
        isCompact,
        graphic: 'text',
        dashOffset: ringCircumference,
        text: isCompact ? '--' : '-- t/s',
        toneClass: '',
        customHex: '',
        running: false,
        warn: false,
        danger: false,
      };
    }
    const hasValidTps = Number.isFinite(slotCtx.tps) && slotCtx.tps > 0;
    const stage = hasValidTps ? resolveMetricStageStyle('speed', slotCtx.tps, effSettings) : null;
    const toneClass = stage ? stage.toneClass : '';
    const numStr = hasValidTps
      ? slotCtx.tps >= 100
        ? String(Math.round(slotCtx.tps))
        : slotCtx.tps.toFixed(1)
      : '';
    const tpsText = hasValidTps
      ? isCompact
        ? numStr
        : `${numStr} t/s`
      : slotCtx.isRunning
        ? t('capsule.tpsRunning')
        : t('capsule.tpsIdle');
    return {
      hidden: false,
      metric: 'tps',
      segClass: `wm-cap-slot wm-seg-speed${extraSegCls}`,
      textClass: 'wm-slot-text wm-speed-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact,
      graphic: 'text',
      dashOffset: ringCircumference,
      text: tpsText,
      toneClass,
      customHex: stage?.customHex || '',
      running: Boolean(slotCtx.isRunning),
      warn: stage?.tier === 'warn',
      danger: stage?.tier === 'danger',
    };
  }

  if (metricKey === 'stream_tps') {
    const extraSegCls = isCompact ? ' is-slot-compact' : '';
    const streamVal = slotCtx.hasTelemetry ? slotCtx.streamTps : null;
    const valid = Number.isFinite(streamVal) && streamVal > 0;
    const stage = valid ? resolveMetricStageStyle('speed', streamVal, effSettings) : null;
    const toneClass = stage ? stage.toneClass : '';
    const numStr = valid
      ? streamVal >= 100
        ? String(Math.round(streamVal))
        : streamVal.toFixed(1)
      : '';
    return {
      hidden: false,
      metric: 'stream_tps',
      segClass: `wm-cap-slot wm-seg-speed${extraSegCls}`,
      textClass: 'wm-slot-text wm-speed-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact,
      graphic: 'text',
      dashOffset: ringCircumference,
      prefix: isCompact ? '' : t('fmt.capsuleStreamPrefix'),
      text: valid ? (isCompact ? numStr : `${numStr} t/s`) : isCompact ? '--' : '-- t/s',
      toneClass,
      customHex: stage?.customHex || '',
      running: false,
      warn: stage?.tier === 'warn',
      danger: stage?.tier === 'danger',
    };
  }

  if (metricKey === 'avg_tps') {
    const extraSegCls = isCompact ? ' is-slot-compact' : '';
    const avgVal = slotCtx.hasTelemetry ? slotCtx.avgTps : null;
    const valid = Number.isFinite(avgVal) && avgVal > 0;
    const stage = valid ? resolveMetricStageStyle('speed', avgVal, effSettings) : null;
    const toneClass = stage ? stage.toneClass : '';
    const numStr = valid
      ? avgVal >= 100
        ? String(Math.round(avgVal))
        : avgVal.toFixed(1)
      : '';
    return {
      hidden: false,
      metric: 'avg_tps',
      segClass: `wm-cap-slot wm-seg-speed${extraSegCls}`,
      textClass: 'wm-slot-text wm-speed-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact,
      graphic: 'text',
      dashOffset: ringCircumference,
      text: valid ? (isCompact ? numStr : `${numStr} t/s`) : isCompact ? '--' : '-- t/s',
      toneClass,
      customHex: stage?.customHex || '',
      running: false,
      warn: stage?.tier === 'warn',
      danger: stage?.tier === 'danger',
    };
  }

  if (metricKey === 'ttft') {
    const extraSegCls = isCompact ? ' is-slot-compact' : '';
    const val = slotCtx.hasTelemetry ? slotCtx.ttft : null;
    const valid = val != null && Number.isFinite(Number(val)) && Number(val) >= 0;
    const numVal = valid ? Number(val) : 0;
    const stage = valid ? resolveMetricStageStyle('ttft', numVal, effSettings) : null;
    const toneClass = stage && stage.stageIndex >= 0 && stage.tier !== 'muted' ? stage.toneClass : '';
    return {
      hidden: false,
      metric: 'ttft',
      segClass: `wm-cap-slot wm-seg-ttft${extraSegCls}`,
      textClass: 'wm-slot-text wm-ttft-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact,
      graphic: 'text',
      dashOffset: ringCircumference,
      text: valid
        ? formatCompactCapsuleTtft(numVal, { stripUnit: isCompact })
        : isCompact
          ? '--'
          : '--s',
      toneClass,
      customHex: stage?.customHex || '',
      running: false,
      warn: stage?.tier === 'warn',
      danger: stage?.tier === 'danger',
    };
  }

  if (metricKey === 'cost' || metricKey === 'session_cost') {
    const extraSegCls = isCompact ? ' is-slot-compact' : '';
    const costVal = !slotCtx.hasTelemetry
      ? null
      : metricKey === 'session_cost'
        ? slotCtx.sessionCost
        : slotCtx.stepCost;
    const stage =
      metricKey === 'cost' && slotCtx.hasTelemetry && costVal != null
        ? resolveMetricStageStyle('cost', costVal, effSettings)
        : null;
    const toneClass = stage && stage.stageIndex >= 0 ? stage.toneClass : '';
    return {
      hidden: false,
      metric: metricKey,
      segClass: `wm-cap-slot wm-seg-cost${extraSegCls}`,
      textClass: 'wm-slot-text wm-cost-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact,
      graphic: 'text',
      dashOffset: ringCircumference,
      text: slotCtx.hasTelemetry
        ? formatCompactCapsuleCost(costVal, { stripCurrency: isCompact })
        : '--',
      toneClass,
      customHex: stage?.customHex || '',
      running: false,
      warn: stage?.tier === 'warn',
      danger: stage?.tier === 'danger',
    };
  }

  if (metricKey === 'cache_hit') {
    const showRing = graphic === 'ring';
    const showBar = graphic === 'bar';
    const hideText = isCompact && (showRing || showBar);
    const extraSegCls = `${showRing ? ' is-ring-slot' : showBar ? ' is-bar-slot' : ''}${hideText ? ' is-graphic-only' : ''}${isCompact ? ' is-slot-compact' : ''}`;
    const cachePct = slotCtx.hasTelemetry ? slotCtx.cacheHitPct : null;
    const valid = cachePct != null && Number.isFinite(Number(cachePct));
    const numVal = valid ? Math.max(0, Math.min(100, Number(cachePct))) : 0;
    const stage = valid
      ? resolveMetricStageStyle('cache', numVal, effSettings, {
          promptTokens: slotCtx.latestPromptTokens,
        })
      : null;
    const toneClass = stage ? stage.toneClass : '';
    const cacheDashOffset = valid
      ? +(ringCircumference * (1 - numVal / 100)).toFixed(2)
      : ringCircumference;
    return {
      hidden: false,
      metric: 'cache_hit',
      segClass: `wm-cap-slot wm-seg-cache${extraSegCls}`,
      textClass: 'wm-slot-text wm-cache-text',
      showRing,
      showBar,
      barPct: valid ? numVal : 0,
      ringEmpty: !valid,
      hideText,
      isCompact,
      graphic,
      dashOffset: cacheDashOffset,
      text: valid ? formatPctNumber(numVal, { withSymbol: !isCompact }) : isCompact ? '--' : '--%',
      toneClass,
      customHex: stage?.customHex || '',
      running: false,
      warn: stage?.tier === 'warn',
      danger: stage?.tier === 'danger',
    };
  }

  if (metricKey === 'cache_ttl') {
    const extraSegCls = isCompact ? ' is-slot-compact' : '';
    const ev = slotCtx.hasTelemetry
      ? evaluatePromptCacheStatus(slotCtx.promptCache, effSettings)
      : null;
    let text = '--';
    let prefix = isCompact ? '' : t('fmt.capsuleCacheTtlPrefix');
    let toneClass = '';
    let running = false;
    let warn = false;
    let danger = false;
    if (ev && ev.enabled) {
      if (ev.state === 'warm') {
        text = formatPromptCacheCountdown(ev.remainingSec);
        toneClass = 'tone-good';
      } else if (ev.state === 'expiring') {
        text = formatPromptCacheCountdown(ev.remainingSec);
        prefix = isCompact ? '' : t('fmt.capsuleCacheExpiringPrefix');
        toneClass = 'tone-warn';
        warn = true;
      } else if (ev.state === 'expired') {
        text = t('capsule.cacheExpired');
        prefix = '';
        toneClass = 'tone-danger';
        danger = true;
      } else if (ev.state === 'running') {
        text = t('capsule.cacheRunning');
        prefix = '';
        toneClass = 'tone-info';
        running = true;
      }
    }
    return {
      hidden: false,
      metric: 'cache_ttl',
      segClass: `wm-cap-slot wm-seg-cache-ttl${extraSegCls}`,
      textClass: 'wm-slot-text wm-cache-ttl-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact,
      graphic: 'text',
      dashOffset: ringCircumference,
      prefix,
      text,
      toneClass,
      customHex: '',
      running,
      warn,
      danger,
    };
  }

  if (metricKey === 'session_tokens') {
    const extraSegCls = isCompact ? ' is-slot-compact' : '';
    const tokVal = slotCtx.hasTelemetry ? slotCtx.sessionTokens : null;
    const valid = tokVal != null && Number.isFinite(Number(tokVal)) && Number(tokVal) >= 0;
    return {
      hidden: false,
      metric: 'session_tokens',
      segClass: `wm-cap-slot wm-seg-tokens${extraSegCls}`,
      textClass: 'wm-slot-text wm-tokens-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact,
      graphic: 'text',
      dashOffset: ringCircumference,
      text: valid ? formatTokens(Number(tokVal)) : '--',
      toneClass: '',
      customHex: '',
      running: false,
      warn: false,
      danger: false,
    };
  }

  const hideUnavailableSpecificPoolSlot =
    slotCtx.hasTelemetry &&
    ((metricKey === 'argon_weekly' && !hasArgonWeeklyQuotaPool(slotCtx.quotas)) ||
      ((metricKey === 'claude_quota' || metricKey === 'claude_5h' || metricKey === 'claude_weekly') &&
        hasAnyAvailableQuotaPool(slotCtx.quotas) &&
        !hasClaudeQuotaPool(slotCtx.quotas)));
  if (hideUnavailableSpecificPoolSlot) {
    return {
      hidden: true,
      metric: 'none',
      segClass: 'wm-cap-slot',
      textClass: 'wm-slot-text',
      showRing: false,
      showBar: false,
      barPct: 0,
      hideText: false,
      isCompact: false,
      graphic: 'ring',
      dashOffset: ringCircumference,
      text: '',
      toneClass: '',
      customHex: '',
      running: false,
      warn: false,
      danger: false,
    };
  }

  const showRing = graphic === 'ring';
  const showBar = graphic === 'bar';
  const hideText = isCompact && (showRing || showBar);
  const extraSegCls = `${showRing ? ' is-ring-slot' : showBar ? ' is-bar-slot' : ' is-text-only-slot'}${hideText ? ' is-graphic-only' : ''}${isCompact ? ' is-slot-compact' : ''}`;
  const quotaSum = !slotCtx.hasTelemetry
    ? null
    : metricKey === 'quota_auto'
      ? resolveQuotaCapsuleSummary(slotCtx.quotas)
      : resolveSpecificQuotaSlotSummary(slotCtx.quotas, metricKey, slotCfg.quotaWindow);
  const hasQuotaPct = Boolean(quotaSum && Number.isFinite(quotaSum.roundedPct));
  const clampedPct = hasQuotaPct ? Math.max(0, Math.min(100, quotaSum.roundedPct)) : 0;
  const quotaDashOffset = hasQuotaPct
    ? +(ringCircumference * (1 - clampedPct / 100)).toFixed(2)
    : ringCircumference;
  const stage = hasQuotaPct
    ? resolveMetricStageStyle('quota', clampedPct, effSettings, { isRemainingPct: true })
    : null;
  const toneClass = stage ? stage.toneClass : '';
  return {
    hidden: false,
    metric: metricKey,
    segClass: `wm-cap-slot wm-seg-quota${extraSegCls}`,
    textClass: 'wm-slot-text wm-quota-text',
    showRing,
    showBar,
    barPct: hasQuotaPct ? clampedPct : 0,
    ringKind: 'quota',
    ringEmpty: !hasQuotaPct,
    hideText,
    isCompact,
    graphic,
    dashOffset: quotaDashOffset,
    prefix: isCompact ? '' : resolveQuotaCapsulePrefix(metricKey, quotaSum),
    text: hasQuotaPct
      ? isCompact
        ? quotaSum.compactText || String(clampedPct)
        : quotaSum.fullText || `${clampedPct}%`
      : isCompact
        ? '--'
        : '--%',
    toneClass,
    customHex: stage?.customHex || '',
    running: false,
    warn: stage?.tier === 'warn',
    danger: stage?.tier === 'danger',
  };
}

function resolveActiveBadgeText(active) {
  if (!active?.activeAgentBadge && !active?.activeAgentKind) return '';
  return formatAgentBadgeText({
    agentKind:
      active.activeAgentKind ||
      (!active.activeAgentId || active.activeAgentId === 'main' ? 'main' : 'subagent'),
    agentOrdinal: Number(active.activeAgentOrdinal || 0),
    isMain: !active.activeAgentId || active.activeAgentId === 'main',
    badgeText: active.activeAgentBadge,
  });
}

/**
 * 解析实时监控第一行矩阵单个单元格的展示数据。
 *
 * @param {string} metricKey
 * @param {{ active?: object, ctx?: object, quotas?: object, settings?: object, hasSubagents?: boolean }} cellCtx
 */
export function resolveOverviewMetricCell(metricKey, cellCtx = {}) {
  const active = cellCtx.active || {};
  const ctx = cellCtx.ctx || active.context || {};
  const quotas = cellCtx.quotas || {};
  const settings = cellCtx.settings || {};
  const hasSubagents = Boolean(cellCtx.hasSubagents);
  const hasAnySteps = Number(active.stepCount || 0) > 0;
  const isCompactUnit = cellCtx.unitMode === 'compact';
  const maybeCompact = (text) => (isCompactUnit ? stripMetricUnitText(text) || '—' : text);

  if (metricKey === 'tps') {
    const activeModelDisplay = resolveModelDisplayInfo(active, settings, {
      fallback: t('fmt.unknownModel'),
    }).text;
    const reason = speedReasonText(active.latestSpeedReason);
    const badgeStr = resolveActiveBadgeText(active);
    const modelAndAgent =
      hasSubagents && badgeStr ? `[${badgeStr}] ${activeModelDisplay}` : activeModelDisplay;
    const hasSpeed = Number.isFinite(active.latestTokPerSec) && Number(active.latestTokPerSec) > 0;
    const stage =
      hasAnySteps && hasSpeed ? resolveMetricStageStyle('speed', active.latestTokPerSec, settings) : null;
    const speedTone = stage?.toneClass || '';
    return {
      key: 'tps',
      label: t('ovMetric.tps'),
      icon: 'dot',
      iconSize: 10,
      isPulsing: Boolean(active.isRunning),
      valueText: maybeCompact(formatMetric(active.latestTokPerSec, ' tok/s')),
      valueClass: speedTone ? `cell-value ${speedTone}` : 'cell-value',
      customHex: stage?.customHex || '',
      subText: reason
        ? !hasSpeed
          ? `${reason} · ${modelAndAgent}`
          : `${modelAndAgent} · ${reason}`
        : modelAndAgent,
      subClass: 'cell-sub',
    };
  }

  if (metricKey === 'ttft') {
    const stage =
      hasAnySteps && active.latestTtftSec != null && Number.isFinite(Number(active.latestTtftSec))
        ? resolveMetricStageStyle('ttft', active.latestTtftSec, settings)
        : null;
    const ttftTone =
      stage && stage.stageIndex >= 0 && stage.tier !== 'muted' ? stage.toneClass : '';
    return {
      key: 'ttft',
      label: t('ovMetric.ttft'),
      icon: 'clock',
      iconSize: 11,
      isPulsing: false,
      valueText: maybeCompact(formatMetric(active.latestTtftSec, 's')),
      valueClass: ttftTone ? `cell-value ${ttftTone}` : 'cell-value',
      customHex: stage?.customHex || '',
      subText: t('ovMetric.subAvgTtft', {
        val: formatMetric(active.ttftSummary?.avgSec, 's'),
      }),
      subClass: 'cell-sub',
    };
  }

  if (metricKey === 'stream_tps') {
    const activeModelDisplay = resolveModelDisplayInfo(active, settings, {
      fallback: t('fmt.unknownModel'),
    }).text;
    const badgeStr = resolveActiveBadgeText(active);
    const modelAndAgent =
      hasSubagents && badgeStr ? `[${badgeStr}] ${activeModelDisplay}` : activeModelDisplay;
    const streamVal = active.latestStreamTokPerSec;
    const hasSpeed = Number.isFinite(streamVal) && Number(streamVal) > 0;
    const stage =
      hasAnySteps && hasSpeed ? resolveMetricStageStyle('speed', streamVal, settings) : null;
    const speedTone = stage?.toneClass || '';
    const streamSec = active.latestStreamSec;
    const outTok = active.latestOutputTokens;
    const thinkTok = active.latestThinkingTokens;
    const reason = !hasSpeed ? speedReasonText(active.latestStreamSpeedReason) : '';
    const tooltip = formatStreamSpeedHoverTip({
      outputTokens: outTok,
      thinkingTokens: thinkTok,
      streamSec,
      bufferedHint: Boolean(active.latestStreamBufferedHint),
      reason: hasSpeed ? null : active.latestStreamSpeedReason,
    });
    const subText =
      hasSpeed && Number.isFinite(Number(outTok)) && Number(streamSec) > 0
        ? `${formatTokens(outTok)} / ${formatTimingDetailSec(streamSec)}`
        : reason
          ? `${reason} · ${modelAndAgent}`
          : modelAndAgent;
    return {
      key: 'stream_tps',
      label: t('ovMetric.stream_tps'),
      icon: 'dot',
      iconSize: 10,
      isPulsing: Boolean(active.isRunning),
      valueText: maybeCompact(formatMetric(streamVal, ' tok/s')),
      valueClass: speedTone ? `cell-value ${speedTone}` : 'cell-value',
      customHex: stage?.customHex || '',
      subText,
      subClass: 'cell-sub',
      tooltip,
    };
  }

  if (metricKey === 'avg_tps') {
    const hasAvgSpeed = Number.isFinite(active.avgTokPerSec) && Number(active.avgTokPerSec) > 0;
    const stage =
      hasAnySteps && hasAvgSpeed ? resolveMetricStageStyle('speed', active.avgTokPerSec, settings) : null;
    const avgSpeedTone = stage?.toneClass || '';
    return {
      key: 'avg_tps',
      label: t('ovMetric.avg_tps'),
      icon: 'pulse',
      iconSize: 11,
      isPulsing: false,
      valueText: maybeCompact(formatMetric(active.avgTokPerSec, ' tok/s')),
      valueClass: avgSpeedTone ? `cell-value ${avgSpeedTone}` : 'cell-value',
      customHex: stage?.customHex || '',
      subText: t('ovMetric.subValidSamples', {
        samples: sampleSummary(active.speedSummary),
      }),
      subClass: 'cell-sub',
    };
  }

  if (metricKey === 'step_cost' || metricKey === 'session_cost') {
    const stepCost = active.latestStepCostUsd;
    const sessCost = Number(active.sessionCostUsd || 0);
    const stepCnt = Number(active.stepCount || 0);
    const isAllUnpriced =
      stepCnt > 0 && Number(active.sessionUnpricedCalls || 0) >= stepCnt && !(sessCost > 0);
    const stepCostText =
      !hasAnySteps && stepCost == null ? '—' : formatUsd(stepCost, { precise: true });
    const totalCostText =
      !hasAnySteps && active.sessionCostUsd == null
        ? '—'
        : formatUsd(isAllUnpriced ? null : sessCost, {
            precise: sessCost > 0 && sessCost < 0.1,
          });

    if (metricKey === 'step_cost') {
      const stage =
        hasAnySteps && stepCost != null ? resolveMetricStageStyle('cost', stepCost, settings) : null;
      const costTone = stage && stage.stageIndex >= 0 ? stage.toneClass : '';
      return {
        key: 'step_cost',
        label: t('ovMetric.step_cost'),
        icon: 'bolt',
        iconSize: 11,
        isPulsing: false,
        valueText: maybeCompact(stepCostText),
        valueClass: costTone ? `cell-value ${costTone}` : 'cell-value',
        customHex: stage?.customHex || '',
        subText: t('ovMetric.subTotalCost', { cost: totalCostText }),
        subClass: 'cell-sub',
      };
    }

    return {
      key: 'session_cost',
      label: t('ovMetric.session_cost'),
      icon: 'bolt',
      iconSize: 11,
      isPulsing: false,
      valueText: maybeCompact(totalCostText),
      valueClass: 'cell-value',
      customHex: '',
      subText: t('ovMetric.subStepCost', { cost: stepCostText }),
      subClass: 'cell-sub',
    };
  }

  if (metricKey === 'cache_hit') {
    const latestCache = active.latestCacheHitPct;
    const avgCache = active.sessionCacheHitPct ?? active.latestCacheHitPct;
    const hasLatest = hasAnySteps && latestCache != null && Number.isFinite(Number(latestCache));
    const hasAvg = hasAnySteps && avgCache != null && Number.isFinite(Number(avgCache));
    const stage = hasLatest
      ? resolveMetricStageStyle('cache', latestCache, settings, {
          promptTokens: active.latestPromptTokens,
        })
      : null;
    const cacheTone = stage?.toneClass || '';
    return {
      key: 'cache_hit',
      label: t('ovMetric.cache_hit'),
      icon: 'layers',
      iconSize: 11,
      isPulsing: false,
      valueText: hasLatest ? maybeCompact(formatCachePct(latestCache)) : '—',
      valueClass: cacheTone ? `cell-value ${cacheTone}` : 'cell-value',
      customHex: stage?.customHex || '',
      subText: t('ovMetric.subAvgCache', {
        val: hasAvg ? formatCachePct(avgCache) : '—',
      }),
      subClass: 'cell-sub',
    };
  }

  if (metricKey === 'session_tokens') {
    const inTok = Math.max(0, Number(active.inputTokens || 0));
    const cacheTok = Math.max(0, Number(active.cacheReadTokens || 0));
    const outTok = Math.max(0, Number(active.outputTokens || 0));
    const totalTok = Math.max(0, Number(active.totalTokens ?? inTok + cacheTok + outTok));
    return {
      key: 'session_tokens',
      label: t('ovMetric.session_tokens'),
      icon: 'chart-bar',
      iconSize: 11,
      isPulsing: false,
      valueText: !hasAnySteps && !totalTok ? '—' : formatTokens(totalTok),
      valueClass: 'cell-value',
      customHex: '',
      subText: t('ovMetric.subInOutTokens', {
        inTok: formatTokens(inTok + cacheTok),
        outTok: formatTokens(outTok),
      }),
      subClass: 'cell-sub',
    };
  }

  if (metricKey === 'context_usage') {
    const limitTokens = Number(ctx.compactionLimitTokens || ctx.limitTokens || 256000);
    const totalTokens = Number(ctx.totalTokens || 0);
    const usedPct =
      limitTokens > 0 ? Math.min(100, +((totalTokens / limitTokens) * 100).toFixed(1)) : 0;
    const stage = resolveMetricStageStyle('context', usedPct, settings);
    const toneCls = stage.toneClass ? `cell-value ${stage.toneClass}` : 'cell-value';
    return {
      key: 'context_usage',
      label: t('ovMetric.context_usage'),
      icon: 'layers',
      iconSize: 11,
      isPulsing: false,
      valueText: isCompactUnit ? String(usedPct) : `${usedPct}%`,
      valueClass: toneCls,
      customHex: stage.customHex || '',
      subText: t('ovMetric.subCtxRatio', {
        used: formatTokens(totalTokens),
        limit: formatTokens(limitTokens),
      }),
      subClass: 'cell-sub',
    };
  }

  const quotaSum = resolveQuotaCapsuleSummary(quotas);
  const quotaStage = quotaSum
    ? resolveMetricStageStyle('quota', quotaSum.roundedPct, settings, { isRemainingPct: true })
    : null;
  const quotaToneCls = quotaStage?.toneClass ? `cell-value ${quotaStage.toneClass}` : 'cell-value';
  return {
    key: 'quota_tightest',
    label: t('ovMetric.quota_tightest'),
    icon: 'pulse',
    iconSize: 11,
    isPulsing: false,
    valueText: quotaSum
      ? isCompactUnit
        ? String(quotaSum.roundedPct)
        : quotaSum.shortText
      : '—',
    valueClass: quotaToneCls,
    customHex: quotaStage?.customHex || '',
    subText: quotaSum
      ? t('ovMetric.subQuotaPool', { label: quotaSum.subLabelText })
      : t('ovMetric.subQuotaPending'),
    subClass: 'cell-sub',
  };
}
