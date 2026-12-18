/** @fileoverview CLI 槽位、进度样式、宽度预算和单行 ANSI / JSON 渲染。 */

import {
  evaluateMetricStage,
  formatCompactCapsuleCost,
  formatCompactCapsuleTtft,
  formatCompactTokens,
  formatPctNumber,
  hasAnyAvailableQuotaPool,
  hasArgonWeeklyQuotaPool,
  hasClaudeQuotaPool,
  resolveCapsuleQuotaSlotPct,
  resolveQuotaSlotPair,
} from '../../shared/telemetry-display-rules.mjs';
import {
  SGR_BG_PILL_BLUE,
  SGR_BG_PILL_GREEN,
  SGR_BG_PILL_TRACK,
  SGR_BOLD,
  SGR_FG_ACCENT,
  SGR_FG_BRIGHT,
  SGR_FG_DANGER,
  SGR_FG_DIM,
  SGR_FG_DOT_IDLE,
  SGR_FG_GOOD,
  SGR_FG_INFO,
  SGR_FG_MUTED,
  SGR_FG_NORMAL,
  SGR_FG_PILL_LABEL_BLUE,
  SGR_FG_PILL_LABEL_GREEN,
  SGR_FG_PILL_LABEL_TRACK,
  SGR_FG_PILL_VAL_FILLED,
  SGR_FG_PILL_VAL_TRACK,
  SGR_FG_SEP,
  SGR_FG_WARN,
  SGR_RESET,
  cliBuildLeftSegment,
  cliBuildRightSegment,
  cliComposeBalancedThreeColumn,
  cliDisplayWidth,
  cliStatusCacheSgr,
  cliStatusCostSgr,
  cliStatusSpeedSgr,
  cliStatusTtftSgr,
  detectCliHostLocale,
  getCliCopy,
  parseCliModelAndEffort,
  stageToCliFgSgr,
  stageToCliPillStyle,
} from './terminal.mjs';
import { normalizeCliStatusLineSlots, normalizeLanguageSetting, normalizeTopbarCapsuleSlots } from '../settings/schema.mjs';
import {
  CAPSULE_QUOTA_WINDOW_SLOT_KEYS,
  isTopbarMultiSessionVisible,
  normalizeMultiSessionCapsuleStyle,
  normalizeTopbarMultiSessionMode,
  resolveCliSlotConfig,
} from '../../shared/settings-normalization.mjs';

export const CLI_STATUSLINE_GAUGE_STYLES = Object.freeze(['pill', 'bar', 'compact']);

/**
 * 归一化 CLI 进度指示器样式（`pill` 底色胶囊 / `bar` 透明盲文条 / `compact` 极简纯文本）。
 *
 * @param {unknown} raw
 * @returns {'pill'|'bar'|'compact'}
 */
export function normalizeCliStatusLineGaugeStyle(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'bar' || val === 'braille') return 'bar';
  if (val === 'compact' || val === 'text' || val === 'plain') return 'compact';
  return 'pill';
}

// 24-bit ANSI SGR 调色板（和桌面端语义色阶及 CLI 原生底栏对齐；上下文和配额槽位采用 24-bit 底色胶囊填充，零 OSC 序列）

const cliFormatCompactCost = formatCompactCapsuleCost;

const cliFormatCompactTtft = formatCompactCapsuleTtft;

const cliFormatTokens = formatCompactTokens;

const cliResolveQuotaPct = resolveCapsuleQuotaSlotPct;

/**
 * 将标签和百分比渲染为从左往右按占比填充背景的 24-bit 底色胶囊（如 ` 上下文 17% ` / ` G5h 83% `）。
 * 百分比按 3-4 列右对齐以防数值变化引起整行抖动，CJK 全角字符按 2 列中点判定归属。
 */
function cliBuildPillGauge(
  label,
  pct,
  {
    fillBg = SGR_BG_PILL_BLUE,
    fillLabelFg = SGR_FG_PILL_LABEL_BLUE,
    fillValFg = SGR_FG_PILL_VAL_FILLED,
    trackBg = SGR_BG_PILL_TRACK,
    trackLabelFg = SGR_FG_PILL_LABEL_TRACK,
    trackValFg = SGR_FG_PILL_VAL_TRACK,
    valText: customValText = null,
  } = {}
) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const valStr = customValText != null ? String(customValText) : `${Math.round(clamped)}%`.padStart(3, ' ');
  const prefixText = ` ${label} `;
  const valText = `${valStr} `;

  const cells = [];
  let totalCols = 0;
  for (const ch of prefixText) {
    const w = cliDisplayWidth(ch) || 1;
    cells.push({ ch, w, col: totalCols, isVal: false });
    totalCols += w;
  }
  for (const ch of valText) {
    const w = cliDisplayWidth(ch) || 1;
    cells.push({ ch, w, col: totalCols, isVal: true });
    totalCols += w;
  }

  const exactFill = (clamped / 100) * totalCols;
  const lastIdx = cells.length - 1;
  let out = '';
  let curStyle = '';

  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    let isFilled = clamped > 0 && cell.col + cell.w / 2 <= exactFill;
    if (i === 0 && clamped > 0) isFilled = true;
    if (i === lastIdx && clamped < 96) isFilled = false;
    if (clamped >= 100) isFilled = true;

    const bg = isFilled ? fillBg : trackBg;
    const fg = isFilled
      ? cell.isVal
        ? fillValFg
        : fillLabelFg
      : cell.isVal
        ? trackValFg
        : trackLabelFg;
    const style = `${bg}${fg}`;
    if (style !== curStyle) {
      // 切换样式时若此前带粗体而目标不带粗体，先重置再写入避免粗体残留
      const prevBold = curStyle.includes(SGR_BOLD);
      const nextBold = style.includes(SGR_BOLD);
      out += prevBold && !nextBold ? `${SGR_RESET}${style}` : style;
      curStyle = style;
    }
    out += cell.ch;
  }
  return `${out}${SGR_RESET}`;
}

const CLI_BAR_PARTIAL_GLYPHS = Object.freeze([' ', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█']);

const CLI_BAR_TRACK_GLYPH = '⢕';

/**
 * 渲染零背景色的透明迷你进度条（如 `上下文 ██▌⢕⢕ 42%` / `G5h █████ 95%`），适配浅色/透明终端及老旧 SSH 复用器。
 */
function cliBuildBarGauge(
  label,
  pct,
  { fillFg = SGR_FG_ACCENT, valFg = SGR_FG_BRIGHT, compactOnly = false, valText: customValText = null } = {}
) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const width = 5;
  const exactEighths = Math.round((clamped / 100) * width * 8);
  const fullCells = Math.floor(exactEighths / 8);
  const remEighths = exactEighths % 8;
  const filledPart =
    '█'.repeat(Math.min(width, fullCells)) +
    (fullCells < width && remEighths > 0 ? CLI_BAR_PARTIAL_GLYPHS[remEighths] : '');
  const emptyCount = Math.max(0, width - fullCells - (remEighths > 0 ? 1 : 0));
  const emptyPart = CLI_BAR_TRACK_GLYPH.repeat(emptyCount);
  if (compactOnly) {
    return `${fillFg}${filledPart}${emptyPart ? `${SGR_FG_DIM}${emptyPart}` : ''}${SGR_RESET}`;
  }
  const valStr = customValText != null ? String(customValText) : `${Math.round(clamped)}%`.padStart(3, ' ');
  return `${SGR_FG_MUTED}${label} ${fillFg}${filledPart}${emptyPart ? `${SGR_FG_DIM}${emptyPart}` : ''} ${valFg}${valStr}${SGR_RESET}`;
}

const CJK_NEUTRAL_QUOTA_LOCALES = new Set(['zh-CN', 'zh-TW', 'ja-JP', 'ko-KR']);

function readCliQuotaNumber(raw) {
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

/**
 * 与 `resolveCapsuleQuotaSlotPct(quotas, 'quota_auto')` 对齐，识别当前最紧俏配额实际归属的时间窗口。
 *
 * @param {object|null|undefined} quotas
 * @returns {'5h'|'weekly'|'unknown'}
 */
function resolveCliQuotaAutoWindow(quotas) {
  if (!quotas || typeof quotas !== 'object') return 'unknown';
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const activePool = quotas.activePool || null;
  const weekly = quotas.weekly || null;
  const candidates = [];

  const pushPoolCandidates = (pool) => {
    if (!pool || typeof pool !== 'object') return;
    const p5h = readCliQuotaNumber(pool.remainingPct);
    if (p5h != null) {
      candidates.push({ pct: p5h, window: pool.windowUnknown ? 'unknown' : '5h' });
    }
    const pWk = readCliQuotaNumber(pool.weeklyRemainingPct ?? pool.remainingWeeklyPct);
    if (pWk != null) {
      candidates.push({ pct: pWk, window: 'weekly' });
    }
  };

  pushPoolCandidates(activePool);
  if (!candidates.length) {
    const legacyWeekly = readCliQuotaNumber(weekly?.remainingPct);
    if (legacyWeekly != null) {
      candidates.push({ pct: legacyWeekly, window: 'weekly' });
    }
  }
  if (!candidates.length && pools.length > 0) {
    for (const p of pools) {
      pushPoolCandidates(p);
    }
  }
  if (!candidates.length) return 'unknown';

  let tightest = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    const cur = candidates[i];
    if (
      cur.pct < tightest.pct ||
      (cur.pct === tightest.pct && cur.window === 'weekly' && tightest.window !== 'weekly')
    ) {
      tightest = cur;
    }
  }
  return tightest.window;
}

function cliResolveQuotaSlotPrefix(metricKey, locale, quotas = null, quotaPair = null) {
  const copy = getCliCopy(locale);
  if (CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(metricKey)) {
    const pair = quotaPair || resolveQuotaSlotPair(quotas, metricKey);
    if (pair?.d5h) return pair.d5h.prefixLetter ? `${pair.d5h.prefixLetter}5h` : '5h';
    if (pair?.dWk) return pair.dWk.prefixLetter ? `${pair.dWk.prefixLetter}${copy.wk}` : copy.wk;
    if (metricKey === 'gemini_quota') return 'G5h';
    if (metricKey === 'claude_quota') return 'C5h';
    if (metricKey === 'argon_weekly') return `A${copy.wk}`;
    return copy.quotaAuto;
  }
  if (metricKey === 'gemini_5h') return 'G5h';
  if (metricKey === 'gemini_weekly') return `G${copy.wk}`;
  if (metricKey === 'claude_5h') return 'C5h';
  if (metricKey === 'claude_weekly') return `C${copy.wk}`;
  const autoWin = resolveCliQuotaAutoWindow(quotas);
  if (autoWin === 'weekly') return copy.quotaWk;
  if (autoWin === '5h' && !CJK_NEUTRAL_QUOTA_LOCALES.has(locale)) return copy.quota5h;
  return copy.quotaAuto;
}

/**
 * 将单槽位指标格式化为纯文本及 24-bit 终端语义 SGR 片段（上下文和配额支持底色胶囊填充）。
 */
function cliRenderSingleSlot(
  metricKey,
  slotCtx,
  { locale = 'zh-CN', useColor = true, slotSet, usePill = true, gaugeStyle = '', settings = null } = {}
) {
  const copy = getCliCopy(locale);
  const hasTelemetry = slotCtx.hasTelemetry !== false;
  const slotCfg = resolveCliSlotConfig(metricKey, settings);
  const isCompactSlot = slotCfg.density === 'compact';
  const baseStyle = gaugeStyle
    ? normalizeCliStatusLineGaugeStyle(gaugeStyle)
    : usePill
      ? 'pill'
      : 'compact';
  const hasExplicitCliGraphic = Boolean(settings?.cliSlotConfigs?.[metricKey]?.graphic);
  const resolvedStyle = hasExplicitCliGraphic
    ? slotCfg.graphic === 'text'
      ? 'compact'
      : slotCfg.graphic
    : baseStyle;

  if (metricKey === 'context') {
    const valid = hasTelemetry && slotCtx.usedPct != null && Number.isFinite(Number(slotCtx.usedPct));
    const pctNum = valid ? Math.max(0, Math.min(100, Math.round(Number(slotCtx.usedPct)))) : null;
    const label = copy.ctx;
    const textVal = pctNum != null ? (isCompactSlot ? `${pctNum}` : `${pctNum}%`) : (isCompactSlot ? '--' : '--%');
    if (!useColor) {
      return isCompactSlot ? textVal : `${label} ${textVal}`;
    }
    const stage = pctNum != null ? evaluateMetricStage('context', pctNum, settings) : null;
    if (isCompactSlot && (resolvedStyle === 'pill' || resolvedStyle === 'bar') && pctNum != null) {
      const fillFg = stageToCliFgSgr(stage, SGR_FG_ACCENT);
      return cliBuildBarGauge(label, pctNum, { fillFg, compactOnly: true });
    }
    if (resolvedStyle === 'pill' && pctNum != null) {
      const { fillBg, fillLabelFg } = stageToCliPillStyle(stage, SGR_BG_PILL_BLUE, SGR_FG_PILL_LABEL_BLUE);
      return cliBuildPillGauge(label, pctNum, { fillBg, fillLabelFg });
    }
    const fgSgr = stageToCliFgSgr(stage, pctNum != null ? SGR_FG_BRIGHT : SGR_FG_MUTED);
    const valColor = pctNum != null ? `${SGR_BOLD}${fgSgr}` : SGR_FG_MUTED;
    if (resolvedStyle === 'bar' && pctNum != null) {
      const fillFg = stageToCliFgSgr(stage, SGR_FG_ACCENT);
      return cliBuildBarGauge(label, pctNum, { fillFg, valFg: valColor });
    }
    if (isCompactSlot) {
      return `${valColor}${textVal}${SGR_RESET}`;
    }
    return `${SGR_FG_MUTED}${label} ${valColor}${textVal}${SGR_RESET}`;
  }

  if (metricKey === 'tps') {
    const valid = hasTelemetry && Number.isFinite(Number(slotCtx.tps)) && Number(slotCtx.tps) > 0;
    const numVal = valid ? Number(slotCtx.tps) : 0;
    const numStr = numVal >= 100 ? String(Math.round(numVal)) : numVal.toFixed(1);
    const textVal = valid
      ? isCompactSlot
        ? numStr
        : `${numStr} t/s`
      : slotCtx.isRunning
        ? copy.gen
        : copy.idle;
    if (!useColor) return textVal;
    const color = valid
      ? `${SGR_BOLD}${cliStatusSpeedSgr(numVal, settings)}`
      : slotCtx.isRunning
        ? SGR_FG_INFO
        : SGR_FG_MUTED;
    return `${color}${textVal}${SGR_RESET}`;
  }

  if (metricKey === 'stream_tps') {
    const valid =
      hasTelemetry && Number.isFinite(Number(slotCtx.streamTps)) && Number(slotCtx.streamTps) > 0;
    const numVal = valid ? Number(slotCtx.streamTps) : 0;
    const needPrefix = !isCompactSlot && slotSet?.has('tps');
    const prefix = needPrefix ? copy.stream : '';
    const numStr = numVal >= 100 ? String(Math.round(numVal)) : numVal.toFixed(1);
    const textVal = valid
      ? isCompactSlot
        ? numStr
        : `${prefix}${numStr} t/s`
      : isCompactSlot
        ? '--'
        : `${prefix}-- t/s`;
    if (!useColor) return textVal;
    const color = valid ? cliStatusSpeedSgr(numVal, settings) : SGR_FG_MUTED;
    return `${color}${textVal}${SGR_RESET}`;
  }

  if (metricKey === 'avg_tps') {
    const valid =
      hasTelemetry && Number.isFinite(Number(slotCtx.avgTps)) && Number(slotCtx.avgTps) > 0;
    const numVal = valid ? Number(slotCtx.avgTps) : 0;
    const needPrefix = !isCompactSlot && slotSet?.has('tps');
    const prefix = needPrefix ? copy.avg : '';
    const numStr = numVal >= 100 ? String(Math.round(numVal)) : numVal.toFixed(1);
    const textVal = valid
      ? isCompactSlot
        ? numStr
        : `${prefix}${numStr} t/s`
      : isCompactSlot
        ? '--'
        : `${prefix}-- t/s`;
    if (!useColor) return textVal;
    const color = valid ? cliStatusSpeedSgr(numVal, settings) : SGR_FG_MUTED;
    return `${color}${textVal}${SGR_RESET}`;
  }

  if (metricKey === 'ttft') {
    const valid =
      hasTelemetry && slotCtx.ttft != null && Number.isFinite(Number(slotCtx.ttft)) && Number(slotCtx.ttft) >= 0;
    const textVal = valid
      ? cliFormatCompactTtft(Number(slotCtx.ttft), { stripUnit: isCompactSlot })
      : isCompactSlot
        ? '--'
        : '--s';
    if (!useColor) return textVal;
    const color = valid ? cliStatusTtftSgr(Number(slotCtx.ttft), settings) : SGR_FG_MUTED;
    return `${color}${textVal}${SGR_RESET}`;
  }

  if (metricKey === 'cost' || metricKey === 'session_cost') {
    const rawVal = !hasTelemetry
      ? null
      : metricKey === 'session_cost'
        ? slotCtx.sessionCost
        : slotCtx.stepCost;
    const needPrefix = !isCompactSlot && metricKey === 'session_cost' && slotSet?.has('cost') ? copy.sum : '';
    const textVal = `${needPrefix}${hasTelemetry ? cliFormatCompactCost(rawVal, { stripCurrency: isCompactSlot }) : '--'}`;
    if (!useColor) return textVal;
    const color =
      hasTelemetry && rawVal != null && (metricKey === 'cost' || Boolean(settings?.metricStageRules?.cost))
        ? cliStatusCostSgr(rawVal, settings)
        : rawVal != null
          ? SGR_FG_NORMAL
          : SGR_FG_MUTED;
    return `${color}${textVal}${SGR_RESET}`;
  }

  if (metricKey === 'cache_hit') {
    const valid =
      hasTelemetry && slotCtx.cacheHitPct != null && Number.isFinite(Number(slotCtx.cacheHitPct));
    const numVal = valid ? Math.max(0, Math.min(100, Number(slotCtx.cacheHitPct))) : 0;
    const pctText = valid ? formatPctNumber(numVal, { withSymbol: true }) : '--%';
    const stage = valid
      ? evaluateMetricStage('cache', numVal, settings, {
          promptTokens: slotCtx.latestPromptTokens,
        })
      : null;
    if (useColor && valid && (resolvedStyle === 'bar' || (hasExplicitCliGraphic && resolvedStyle === 'pill'))) {
      if (isCompactSlot) {
        return cliBuildBarGauge(copy.cache.trim(), numVal, {
          fillFg: stageToCliFgSgr(stage, SGR_FG_GOOD),
          compactOnly: true,
        });
      }
      if (resolvedStyle === 'pill') {
        const { fillBg, fillLabelFg } = stageToCliPillStyle(stage, SGR_BG_PILL_GREEN, SGR_FG_PILL_LABEL_GREEN);
        return cliBuildPillGauge(copy.cache.trim(), numVal, { fillBg, fillLabelFg, valText: pctText });
      }
      return cliBuildBarGauge(copy.cache.trim(), numVal, {
        fillFg: stageToCliFgSgr(stage, SGR_FG_GOOD),
        valFg: stageToCliFgSgr(stage, SGR_FG_BRIGHT),
        valText: pctText,
      });
    }
    const prefix = isCompactSlot ? '' : copy.cache;
    const textVal = valid
      ? isCompactSlot
        ? formatPctNumber(numVal, { withSymbol: false })
        : `${prefix}${pctText}`
      : isCompactSlot
        ? '--'
        : `${prefix}--%`;
    if (!useColor) return textVal;
    const color = valid
      ? cliStatusCacheSgr(numVal, slotCtx.latestPromptTokens, settings)
      : SGR_FG_MUTED;
    return `${color}${textVal}${SGR_RESET}`;
  }

  if (metricKey === 'session_tokens') {
    const valid =
      hasTelemetry &&
      slotCtx.sessionTokens != null &&
      Number.isFinite(Number(slotCtx.sessionTokens)) &&
      Number(slotCtx.sessionTokens) >= 0;
    const tokOpts = { tokenUnitMode: settings?.tokenUnitMode, locale };
    const textVal = valid
      ? isCompactSlot
        ? cliFormatTokens(Number(slotCtx.sessionTokens), tokOpts)
        : `${cliFormatTokens(Number(slotCtx.sessionTokens), tokOpts)} tok`
      : isCompactSlot
        ? '--'
        : '-- tok';
    if (!useColor) return textVal;
    return `${valid ? SGR_FG_NORMAL : SGR_FG_MUTED}${textVal}${SGR_RESET}`;
  }

  const quotaPair =
    hasTelemetry && CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(metricKey)
      ? resolveQuotaSlotPair(slotCtx.quotas, metricKey, slotCfg.quotaWindow)
      : null;
  const quotaPct = quotaPair
    ? quotaPair.tightestPct
    : hasTelemetry
      ? cliResolveQuotaPct(slotCtx.quotas, metricKey)
      : null;
  const prefix = cliResolveQuotaSlotPrefix(
    metricKey,
    locale,
    hasTelemetry ? slotCtx.quotas : null,
    quotaPair
  );
  const stage =
    quotaPct != null
      ? evaluateMetricStage('quota', quotaPct, settings, { isRemainingPct: true })
      : null;
  const fgSgr = stageToCliFgSgr(stage, quotaPct != null ? SGR_FG_GOOD : SGR_FG_MUTED);
  const isBoldStage = stage?.tier === 'danger' || stage?.tier === 'warn';
  const pctSgr = quotaPct != null ? `${isBoldStage ? SGR_BOLD : ''}${fgSgr}` : SGR_FG_MUTED;

  if (quotaPct == null) {
    const emptyText = isCompactSlot
      ? '--'
      : metricKey === 'quota_auto' || metricKey === 'quota_current'
        ? copy.quotaEmpty
        : `${prefix} --%`;
    return useColor ? `${SGR_FG_MUTED}${emptyText}${SGR_RESET}` : emptyText;
  }

  let valFullText = `${quotaPct}%`;
  let valCompactText = `${quotaPct}`;
  if (quotaPair?.d5h && quotaPair?.dWk) {
    const wkLabel =
      quotaPair.dWk.prefixLetter && quotaPair.dWk.prefixLetter !== quotaPair.d5h.prefixLetter
        ? `${quotaPair.dWk.prefixLetter}${copy.wk}`
        : copy.wk;
    valFullText = `${quotaPair.d5h.roundedPct}% · ${wkLabel} ${quotaPair.dWk.roundedPct}%`;
    valCompactText = `${quotaPair.d5h.roundedPct}/${quotaPair.dWk.roundedPct}`;
  }

  if (!useColor) {
    return isCompactSlot ? valCompactText : `${prefix} ${valFullText}`;
  }

  if (isCompactSlot && (resolvedStyle === 'pill' || resolvedStyle === 'bar')) {
    return cliBuildBarGauge(prefix, quotaPct, { fillFg: fgSgr, compactOnly: true });
  }

  if (resolvedStyle === 'pill') {
    if (quotaPair?.d5h && quotaPair?.dWk) {
      return `${SGR_FG_MUTED}${prefix} ${pctSgr}${valFullText}${SGR_RESET}`;
    }
    const { fillBg, fillLabelFg } = stageToCliPillStyle(stage, SGR_BG_PILL_GREEN, SGR_FG_PILL_LABEL_GREEN);
    return cliBuildPillGauge(prefix, quotaPct, { fillBg, fillLabelFg });
  }

  if (resolvedStyle === 'bar') {
    if (quotaPair?.d5h && quotaPair?.dWk) {
      return `${SGR_FG_MUTED}${prefix} ${pctSgr}${valFullText}${SGR_RESET}`;
    }
    return cliBuildBarGauge(prefix, quotaPct, { fillFg: fgSgr, valFg: pctSgr });
  }

  if (isCompactSlot) {
    return `${pctSgr}${valCompactText}${SGR_RESET}`;
  }
  return `${SGR_FG_MUTED}${prefix} ${pctSgr}${valFullText}${SGR_RESET}`;
}

const CLI_STATUS_SLOT_KEEP_PRIORITY = Object.freeze({
  context: 100,
  tps: 90,
  quota_auto: 80,
  quota_current: 79,
  gemini_quota: 78,
  claude_quota: 77,
  gemini_5h: 77,
  claude_5h: 76,
  stream_tps: 74,
  ttft: 70,
  session_cost: 60,
  cost: 58,
  cache_hit: 50,
  avg_tps: 45,
  session_tokens: 40,
  gemini_weekly: 35,
  argon_weekly: 33,
  claude_weekly: 30,
});

function cliStatusHasRenderableValue(metricKey, slotCtx) {
  if (slotCtx.hasTelemetry === false) return false;
  if (metricKey === 'context') {
    return slotCtx.usedPct != null && Number.isFinite(Number(slotCtx.usedPct));
  }
  if (metricKey === 'tps') {
    return Number.isFinite(Number(slotCtx.tps)) && Number(slotCtx.tps) > 0;
  }
  if (metricKey === 'stream_tps') {
    return Number.isFinite(Number(slotCtx.streamTps)) && Number(slotCtx.streamTps) > 0;
  }
  if (metricKey === 'avg_tps') {
    return Number.isFinite(Number(slotCtx.avgTps)) && Number(slotCtx.avgTps) > 0;
  }
  if (metricKey === 'ttft') {
    return (
      slotCtx.ttft != null &&
      Number.isFinite(Number(slotCtx.ttft)) &&
      Number(slotCtx.ttft) >= 0
    );
  }
  if (metricKey === 'cost') {
    return slotCtx.stepCost != null && Number.isFinite(Number(slotCtx.stepCost));
  }
  if (metricKey === 'session_cost') {
    return slotCtx.sessionCost != null && Number.isFinite(Number(slotCtx.sessionCost));
  }
  if (metricKey === 'cache_hit') {
    return slotCtx.cacheHitPct != null && Number.isFinite(Number(slotCtx.cacheHitPct));
  }
  if (metricKey === 'session_tokens') {
    return (
      slotCtx.sessionTokens != null &&
      Number.isFinite(Number(slotCtx.sessionTokens)) &&
      Number(slotCtx.sessionTokens) >= 0
    );
  }
  return cliResolveQuotaPct(slotCtx.quotas, metricKey) != null;
}

function cliStatusFormatAnomalyTag(anomaly, { locale = 'zh-CN', useColor = true } = {}) {
  if (!anomaly || !(Number(anomaly.count) > 0)) return '';
  const n = Math.max(1, Math.floor(Number(anomaly.count) || 1));
  const kind = String(anomaly.primaryKind || 'error');
  const copy = getCliCopy(locale);
  const fmt = copy.anom[kind] || copy.anom.error;
  const label = fmt(n);
  const plain = `! ${label}`;
  if (!useColor) return plain;
  const color =
    anomaly.severity === 'danger' || kind === 'rate_limit' || kind === 'auth_or_model'
      ? `${SGR_BOLD}${SGR_FG_DANGER}`
      : `${SGR_BOLD}${SGR_FG_WARN}`;
  return `${color}${plain}${SGR_RESET}`;
}

function cliStatusShedLowestPrioritySlot(slotKeys) {
  if (!Array.isArray(slotKeys) || slotKeys.length <= 1) return slotKeys;
  let dropIdx = slotKeys.length - 1;
  let lowestPrio = Infinity;
  for (let i = 0; i < slotKeys.length; i += 1) {
    const prio = CLI_STATUS_SLOT_KEEP_PRIORITY[slotKeys[i]] ?? 50;
    if (prio <= lowestPrio) {
      lowestPrio = prio;
      dropIdx = i;
    }
  }
  return slotKeys.filter((_, idx) => idx !== dropIdx);
}

export function formatCliStatusLineCapsule(slotCtx = {}, options = {}) {
  const normalizedCliSlots = normalizeCliStatusLineSlots(options.slots);
  const rawSlots = normalizedCliSlots || normalizeTopbarCapsuleSlots(options.slots);
  const runningCount = Math.max(0, Math.floor(Number(slotCtx.runningCount) || 0));
  const multiSessionMode =
    options.multiSessionMode !== undefined
      ? normalizeTopbarMultiSessionMode(options.multiSessionMode, options.showMultiSession)
      : typeof options.showMultiSession === 'string'
        ? normalizeTopbarMultiSessionMode(options.showMultiSession)
        : options.showMultiSession === false
          ? 'hide'
          : 'show';
  const showMulti = isTopbarMultiSessionVisible(multiSessionMode, runningCount);
  const showAnomaly = options.showAnomaly !== false;
  const normLang = normalizeLanguageSetting(options.language);
  const locale = normLang === 'auto' ? detectCliHostLocale() : normLang;
  const copy = getCliCopy(locale);
  const useColor = options.color !== false;

  // 新会话尚无任何完成步骤（stepCount === 0）时，隐藏纯占位性的 "--s" / "--" 槽位，避免刚启动显得满屏缺数据
  let activeSlots = rawSlots;
  if (slotCtx.hasTelemetry !== false && activeSlots.includes('argon_weekly') && !hasArgonWeeklyQuotaPool(slotCtx.quotas)) {
    const withoutArgon = activeSlots.filter((key) => key !== 'argon_weekly');
    if (withoutArgon.length > 0) {
      activeSlots = withoutArgon;
    }
  }
  if (
    slotCtx.hasTelemetry !== false &&
    (activeSlots.includes('claude_quota') ||
      activeSlots.includes('claude_5h') ||
      activeSlots.includes('claude_weekly')) &&
    hasAnyAvailableQuotaPool(slotCtx.quotas) &&
    !hasClaudeQuotaPool(slotCtx.quotas)
  ) {
    const withoutClaude = activeSlots.filter(
      (key) => key !== 'claude_quota' && key !== 'claude_5h' && key !== 'claude_weekly'
    );
    if (withoutClaude.length > 0) {
      activeSlots = withoutClaude;
    }
  }
  if (slotCtx.stepCount === 0) {
    const filtered = activeSlots.filter(
      (key) => key === 'tps' || cliStatusHasRenderableValue(key, slotCtx)
    );
    if (filtered.length > 0) {
      activeSlots = filtered;
    }
  }

  const runningSubCount = Math.max(0, Math.floor(Number(slotCtx.runningSubCount) || 0));
  const hasWaiting = Boolean(slotCtx.hasWaiting);

  const multiStyle = normalizeMultiSessionCapsuleStyle(
    options.multiSessionCapsuleStyle ?? options.settings?.multiSessionCapsuleStyle
  );
  let multiCore = '';
  if (showMulti) {
    const labelText =
      multiStyle === 'dot_only'
        ? ''
        : multiStyle === 'compact_count'
          ? String(runningCount)
          : runningCount > 0
            ? runningSubCount > 0
              ? copy.activeSub(runningCount, runningSubCount)
              : copy.active(runningCount)
            : copy.idleZero;
    if (!useColor) {
      multiCore = labelText ? `● ${labelText}` : '●';
    } else {
      const dotSgr =
        runningCount > 0
          ? hasWaiting
            ? SGR_FG_WARN
            : SGR_FG_GOOD
          : SGR_FG_DOT_IDLE;
      const textSgr = runningCount > 0 ? SGR_FG_NORMAL : SGR_FG_DIM;
      multiCore = labelText
        ? `${dotSgr}● ${textSgr}${labelText}${SGR_RESET}`
        : `${dotSgr}●${SGR_RESET}`;
    }
  }

  const sep = useColor ? `${SGR_FG_SEP} | ${SGR_RESET}` : ' | ';
  const anomalyBadge = showAnomaly
    ? cliStatusFormatAnomalyTag(slotCtx.latestAnomaly, { locale, useColor })
    : '';

  const primaryGaugeStyle =
    options.gaugeStyle != null && String(options.gaugeStyle).trim()
      ? normalizeCliStatusLineGaugeStyle(options.gaugeStyle)
      : options.showProgressBars === false
        ? 'compact'
        : 'pill';
  const defaultUseGauge = primaryGaugeStyle !== 'compact';
  const effectiveSettings = options.settings || (
    options.metricStageRules || options.cliSlotConfigs
      ? {
          metricStageRules: options.metricStageRules,
          cliSlotConfigs: options.cliSlotConfigs,
        }
      : null
  );

  const buildCapsulesForSlots = (
    slotList,
    includeAnomaly = true,
    gaugeStyle = primaryGaugeStyle
  ) => {
    const slotSet = new Set(slotList);
    const rendered = slotList.map((key) =>
      cliRenderSingleSlot(key, slotCtx, {
        locale,
        useColor,
        slotSet,
        gaugeStyle,
        settings: effectiveSettings,
      })
    );
    if (includeAnomaly && anomalyBadge) {
      rendered.push(anomalyBadge);
    }
    const body = rendered.join(sep);
    return {
      slotsBody: body,
      fullCapsule: multiCore ? `${multiCore}   ${body}` : body,
      compactCapsule: multiCore ? `${multiCore}  ${body}` : body,
    };
  };

  const baseCapsules = buildCapsulesForSlots(activeSlots, true, primaryGaugeStyle);
  const rawWidth = Number(options.terminalWidth);
  if (!Number.isFinite(rawWidth) || rawWidth <= 0) {
    return baseCapsules.fullCapsule;
  }

  // 预留右侧 1 列安全边距，和 `agy` 原生底栏右边缘对齐并避免 Windows `conhost`/`cmd.exe` 末列自动折行
  const maxWidth = Math.max(1, Math.floor(rawWidth) - 1);
  const fullLeft = cliBuildLeftSegment({ vimMode: options.vimMode, short: false, useColor });
  const shortLeft = cliBuildLeftSegment({ vimMode: '', short: true, useColor });
  const fullRight = cliBuildRightSegment({
    cycleMode: options.cycleMode,
    modelDisplayName: options.modelDisplayName,
    modelEffort: options.modelEffort,
    includeEffort: true,
    useColor,
  });
  const compactRight = cliBuildRightSegment({
    cycleMode: options.cycleMode,
    modelDisplayName: options.modelDisplayName,
    modelEffort: options.modelEffort,
    includeEffort: false,
    useColor,
  });

  const CLI_STATUS_HIGH_PRIORITY_THRESHOLD = 85;
  const getLowestSlotPriority = (slotKeys) => {
    let lowestPrio = Infinity;
    for (let i = 0; i < slotKeys.length; i += 1) {
      const prio = CLI_STATUS_SLOT_KEEP_PRIORITY[slotKeys[i]] ?? 50;
      if (prio <= lowestPrio) lowestPrio = prio;
    }
    return lowestPrio;
  };

  const tryCompose = (cap) =>
    cliComposeBalancedThreeColumn(fullLeft, cap.fullCapsule, fullRight, maxWidth) ||
    cliComposeBalancedThreeColumn(shortLeft, cap.fullCapsule, fullRight, maxWidth) ||
    cliComposeBalancedThreeColumn(shortLeft, cap.compactCapsule, compactRight, maxWidth) ||
    cliComposeBalancedThreeColumn('', cap.compactCapsule, compactRight, maxWidth);

  const tryComposeWithoutRight = (cap) =>
    cliComposeBalancedThreeColumn(shortLeft, cap.compactCapsule, '', maxWidth) ||
    cliComposeBalancedThreeColumn('', cap.compactCapsule, '', maxWidth) ||
    (cliDisplayWidth(cap.compactCapsule) <= maxWidth ? cap.compactCapsule : '');

  const fullPrimary = cliComposeBalancedThreeColumn(
    fullLeft,
    baseCapsules.fullCapsule,
    fullRight,
    maxWidth
  );
  if (fullPrimary) return fullPrimary;

  const primaryComposed = tryCompose(baseCapsules);
  if (primaryComposed) return primaryComposed;

  if (defaultUseGauge) {
    const noGaugeCapsules = buildCapsulesForSlots(activeSlots, true, 'compact');
    const noGaugeComposed = tryCompose(noGaugeCapsules);
    if (noGaugeComposed) return noGaugeComposed;
  }

  let reducedSlots = [...activeSlots];
  let triedDropRightForHighPrio = false;
  while (reducedSlots.length > 1) {
    // 在丢弃高优先级指标（如 context=100、tps=90）前，先尝试去掉右侧附属文字以保住核心指标
    if (
      !triedDropRightForHighPrio &&
      getLowestSlotPriority(reducedSlots) >= CLI_STATUS_HIGH_PRIORITY_THRESHOLD
    ) {
      triedDropRightForHighPrio = true;
      const keepCap = buildCapsulesForSlots(reducedSlots, true, primaryGaugeStyle);
      const keepNoRight = tryComposeWithoutRight(keepCap);
      if (keepNoRight) return keepNoRight;
      if (defaultUseGauge) {
        const keepPlain = buildCapsulesForSlots(reducedSlots, true, 'compact');
        const keepPlainNoRight = tryComposeWithoutRight(keepPlain);
        if (keepPlainNoRight) return keepPlainNoRight;
      }
    }

    reducedSlots = cliStatusShedLowestPrioritySlot(reducedSlots);
    const reducedCap = buildCapsulesForSlots(reducedSlots, true, primaryGaugeStyle);
    const composed = tryCompose(reducedCap);
    if (composed) return composed;
    if (defaultUseGauge) {
      const reducedPlain = buildCapsulesForSlots(reducedSlots, true, 'compact');
      const composedPlain = tryCompose(reducedPlain);
      if (composedPlain) return composedPlain;
    }
    if (triedDropRightForHighPrio) {
      const reducedNoRight = tryComposeWithoutRight(reducedCap);
      if (reducedNoRight) return reducedNoRight;
      if (defaultUseGauge) {
        const reducedPlain = buildCapsulesForSlots(reducedSlots, true, 'compact');
        const reducedPlainNoRight = tryComposeWithoutRight(reducedPlain);
        if (reducedPlainNoRight) return reducedPlainNoRight;
      }
    }
  }

  if (cliDisplayWidth(baseCapsules.fullCapsule) <= maxWidth) {
    return baseCapsules.fullCapsule;
  }
  const minimalCap = buildCapsulesForSlots(reducedSlots, false, 'compact');
  if (cliDisplayWidth(minimalCap.fullCapsule) <= maxWidth) {
    return minimalCap.fullCapsule;
  }
  return minimalCap.slotsBody;
}

/**
 * 构建供外部终端提示符（Starship / Oh-My-Posh / tmux / Waybar）或脚本消费的结构化单行 JSON 遥测快照，
 * 内含压缩线对齐后的上下文占比及各配额池剩余额度状态。
 *
 * @param {object} slotCtx
 * @param {{ modelDisplayName?: string, modelEffort?: string, cycleMode?: string, nowMs?: number }} [meta]
 * @returns {object}
 */
export function buildCliJsonStatusOutput(
  slotCtx = {},
  { modelDisplayName = '', modelEffort = '', cycleMode = '', nowMs = Date.now() } = {}
) {
  const parsedModel = parseCliModelAndEffort(modelDisplayName, modelEffort);
  const pools = Array.isArray(slotCtx?.quotas?.pools) ? slotCtx.quotas.pools : [];
  const quotaPools = pools.map((p) => ({
    poolKey: p?.poolKey || p?.family || '',
    remaining5hPct: p?.remainingPct ?? null,
    remainingWeeklyPct: p?.weeklyRemainingPct ?? null,
    reset5h: p?.resetTime || null,
    resetWeekly: p?.weeklyResetTime || null,
  }));

  const externalChannels = Array.isArray(slotCtx?.quotas?.externalChannels)
    ? slotCtx.quotas.externalChannels
    : [];

  return {
    timestamp: new Date(nowMs).toISOString(),
    hasTelemetry: slotCtx.hasTelemetry !== false,
    isRunning: Boolean(slotCtx.isRunning),
    hasWaiting: Boolean(slotCtx.hasWaiting),
    runningCount: Math.max(0, Math.floor(Number(slotCtx.runningCount) || 0)),
    runningSubCount: Math.max(0, Math.floor(Number(slotCtx.runningSubCount) || 0)),
    stepCount: slotCtx.stepCount ?? null,
    model: {
      displayName: parsedModel.modelName || '',
      effort: parsedModel.effort || '',
      cycleMode: String(cycleMode || '').trim(),
    },
    speed: {
      tps: slotCtx.tps ?? null,
      streamTps: slotCtx.streamTps ?? null,
      avgTps: slotCtx.avgTps ?? null,
      ttftSec: slotCtx.ttft ?? null,
    },
    cost: {
      stepUsd: slotCtx.stepCost ?? null,
      sessionUsd: slotCtx.sessionCost ?? null,
    },
    cache: {
      hitPct: slotCtx.cacheHitPct ?? null,
      latestPromptTokens: slotCtx.latestPromptTokens ?? null,
      sessionTokens: slotCtx.sessionTokens ?? null,
    },
    context: {
      usedPct: slotCtx.usedPct ?? null,
    },
    quotas: {
      autoRemainingPct: resolveCapsuleQuotaSlotPct(slotCtx.quotas, 'quota_auto'),
      pools: quotaPools,
      ...(externalChannels.length > 0 ? { externalChannels } : {}),
    },
    latestAnomaly: slotCtx.latestAnomaly || null,
  };
}
