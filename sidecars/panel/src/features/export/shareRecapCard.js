/**
 * @fileoverview Zero-dependency SVG visual summary card generators and 2x PNG renderer (`shareRecapCard.js`).
 * Generates two cohesive, privacy-first cards aligned with Antigravity Usage Monitor's native UI:
 * 1. `period_recap`: Periodic usage summary card (triggered from ConsumptionView);
 * 2. `session_receipt`: Single-session usage summary card (triggered from StepsDetailView).
 *
 * Security & privacy invariants:
 * - `redactPrivate` defaults to `true`, strictly omitting workspace names, workspace paths, and raw session titles;
 * - Every dynamic text string passes through `escapeSvgXml()` and color inputs pass through `sanitizeSvgColor()`.
 */

import { tForLocale } from '../../i18n/index.js';
import {
  formatDateSpanBadge,
  formatMetric,
  formatPctNumber,
  formatSecondaryCostApprox,
  formatSpeedMetric,
  formatTokensPrecise,
  formatUsd,
} from '../../core/formatters.js';
import {
  THEME_ACCENT_PRESETS,
  normalizeClientThemeAccent,
} from '../../core/appearance.js';
import {
  buildDeterministicModelColorMap,
  getCanonicalModelColorSeed,
  mergeModelsByDisplayName,
  resolveModelDisplayInfo,
} from '../../domain/modelPresentation.js';
import {
  computeCacheHitRatio,
  formatExportDateTime,
  resolveExportLocale,
  resolveLocalizedRangeLabel,
  resolveRangeSpanNote,
} from '../../reports/exportCommon.js';

const FONT_SANS =
  'system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, PingFang SC, Hiragino Sans GB, Microsoft YaHei, Roboto, sans-serif';
const FONT_MONO =
  'ui-monospace, SFMono-Regular, SF Mono, Menlo, Monaco, Cascadia Mono, Consolas, monospace';

const ACCENT_HEX_DARK = Object.freeze({
  blue: '#4d8eff',
  emerald: '#34d399',
  amber: '#fbbf24',
  violet: '#a78bfa',
  cyan: '#22d3ee',
  rose: '#fb7185',
});

const ACCENT_HEX_LIGHT = Object.freeze({
  blue: '#2563eb',
  emerald: '#059669',
  amber: '#d97706',
  violet: '#7c3aed',
  cyan: '#0891b2',
  rose: '#e11d48',
});

const CARD_MODEL_FALLBACK_DARK = Object.freeze([
  '#60a5fa',
  '#34d399',
  '#f59e0b',
  '#a78bfa',
  '#f472b6',
]);

const CARD_MODEL_FALLBACK_LIGHT = Object.freeze([
  '#2563eb',
  '#059669',
  '#d97706',
  '#7c3aed',
  '#db2777',
]);

const SAFE_SVG_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\(\s*[0-9.%\s,/deg+-]+\))$/;

/**
 * Escapes arbitrary text for safe XML/SVG text nodes and attribute values,
 * while stripping illegal XML 1.0 control characters.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeSvgXml(value) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Validates a CSS color string for safe use inside SVG fill/stroke attributes.
 *
 * @param {unknown} rawColor
 * @param {string} fallback
 * @returns {string}
 */
export function sanitizeSvgColor(rawColor, fallback = '#4d8eff') {
  const s = String(rawColor ?? '').trim();
  if (s && SAFE_SVG_COLOR_RE.test(s)) return s;
  return fallback;
}

/**
 * Truncates text by approximate visual width (counting CJK/full-width glyphs as ~1.8x ASCII)
 * so labels fit predictably inside fixed SVG columns without overlapping numbers.
 *
 * @param {unknown} rawText
 * @param {number} [maxUnits=28]
 * @returns {string}
 */
export function truncateCardText(rawText, maxUnits = 28) {
  const clean = String(rawText ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  let units = 0;
  let out = '';
  for (const ch of clean) {
    const cp = ch.codePointAt(0) || 0;
    const w =
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff01 && cp <= 0xff60)
        ? 1.8
        : 1;
    if (units + w > maxUnits) {
      return `${out.trimEnd()}…`;
    }
    out += ch;
    units += w;
  }
  return out;
}

function resolveCssTokenColor(hostEl, tokenName) {
  if (
    !hostEl ||
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function' ||
    typeof document === 'undefined' ||
    typeof document.createElement !== 'function'
  ) {
    return '';
  }
  try {
    const rawDirect = String(window.getComputedStyle(hostEl)?.getPropertyValue?.(tokenName) || '').trim();
    if (rawDirect && SAFE_SVG_COLOR_RE.test(rawDirect)) {
      return rawDirect;
    }
    const probe = document.createElement('span');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.setProperty('position', 'absolute');
    probe.style.setProperty('visibility', 'hidden');
    probe.style.setProperty('pointer-events', 'none');
    probe.style.setProperty('color', `var(${tokenName})`);
    hostEl.appendChild(probe);
    const resolved = String(window.getComputedStyle(probe)?.color || '').trim();
    hostEl.removeChild(probe);
    if (resolved && resolved !== 'rgba(0, 0, 0, 0)' && SAFE_SVG_COLOR_RE.test(resolved)) {
      return resolved;
    }
  } catch {
    // Ignore probe errors in headless/mock DOM environments
  }
  return '';
}

/**
 * Reads the currently computed semantic `--accent-primary` token from a DOM host element.
 *
 * @param {Element | null | undefined} [targetEl]
 * @returns {string}
 */
export function resolveComputedPanelAccent(targetEl = null) {
  const el = targetEl || (typeof document !== 'undefined' ? document.documentElement : null);
  return resolveCssTokenColor(el, '--accent-primary');
}

/**
 * Mirrors live computed semantic design tokens from the mounted Antigravity panel
 * so exported cards visually match the user's running theme.
 *
 * @param {Element | null | undefined} [targetEl]
 * @returns {Record<string, string> | null}
 */
export function resolveComputedPanelTheme(targetEl = null) {
  const el = targetEl || (typeof document !== 'undefined' ? document.documentElement : null);
  if (!el) return null;
  const read = (token) => resolveCssTokenColor(el, token);
  const canvasBg = read('--modern-canvas-bg');
  const cardBg = read('--modern-surface-card');
  const textPrimary = read('--text-primary');
  if (!canvasBg && !cardBg && !textPrimary) return null;
  return {
    canvasBg,
    cardBg,
    divider: read('--border-hairline'),
    trackBg: read('--modern-progress-track'),
    stripeBg: read('--modern-stripe-bg'),
    textPrimary,
    textSecondary: read('--text-secondary'),
    textMuted: read('--text-muted'),
    accent: read('--accent-primary'),
    positive: read('--metric-ok'),
    ctxInput: read('--ctx-input'),
    ctxThinking: read('--ctx-thinking'),
    ctxOutput: read('--ctx-output'),
  };
}

/**
 * Builds a cohesive dark or light SVG card palette aligned with Antigravity Usage Monitor's
 * native `tokens.css` design tokens (optionally mirroring live host theme tokens).
 *
 * @param {{ theme?: 'dark' | 'light', accentKey?: string, accentColor?: string, liveTheme?: Record<string, string> | null }} [options]
 */
export function resolveShareCardPalette({
  theme = 'dark',
  accentKey = 'host',
  accentColor = '',
  liveTheme = null,
} = {}) {
  const isLight = String(theme || '').toLowerCase() === 'light';
  const normAccent = normalizeClientThemeAccent(accentKey);
  const presetFallback = isLight
    ? ACCENT_HEX_LIGHT[normAccent] || ACCENT_HEX_LIGHT.blue
    : ACCENT_HEX_DARK[normAccent] || ACCENT_HEX_DARK.blue;
  const presetDef = THEME_ACCENT_PRESETS.find((p) => p.key === normAccent);
  const explicitAccent =
    normAccent !== 'host'
      ? presetFallback || presetDef?.cssColor || ''
      : accentColor || liveTheme?.accent || presetFallback;
  const accent = sanitizeSvgColor(explicitAccent, presetFallback);

  const pick = (liveVal, fallback) => sanitizeSvgColor(liveVal || '', fallback);

  if (isLight) {
    return {
      theme: 'light',
      canvasBg: pick(liveTheme?.canvasBg, '#f1f3f6'),
      cardBg: pick(liveTheme?.cardBg, '#ffffff'),
      cardEdge: 'rgba(15, 23, 42, 0.07)',
      divider: pick(liveTheme?.divider, 'rgba(15, 23, 42, 0.08)'),
      trackBg: pick(liveTheme?.trackBg, 'rgba(15, 23, 42, 0.08)'),
      stripeBg: pick(liveTheme?.stripeBg, 'rgba(15, 23, 42, 0.024)'),
      barMuted: 'rgba(15, 23, 42, 0.16)',
      textPrimary: pick(liveTheme?.textPrimary, '#1d2430'),
      textSecondary: pick(liveTheme?.textSecondary, '#4b5565'),
      textMuted: pick(liveTheme?.textMuted, '#7a8599'),
      accent,
      positive: pick(liveTheme?.positive, '#1f9d5a'),
      ctxInput: pick(liveTheme?.ctxInput, '#d96318'),
      ctxThinking: pick(liveTheme?.ctxThinking, '#229456'),
      ctxOutput: pick(liveTheme?.ctxOutput, '#138ba3'),
      modelFallback: CARD_MODEL_FALLBACK_LIGHT,
    };
  }

  return {
    theme: 'dark',
    canvasBg: pick(liveTheme?.canvasBg, '#14171f'),
    cardBg: pick(liveTheme?.cardBg, '#1c202a'),
    cardEdge: 'rgba(255, 255, 255, 0.06)',
    divider: pick(liveTheme?.divider, 'rgba(255, 255, 255, 0.075)'),
    trackBg: pick(liveTheme?.trackBg, 'rgba(255, 255, 255, 0.085)'),
    stripeBg: pick(liveTheme?.stripeBg, 'rgba(255, 255, 255, 0.025)'),
    barMuted: 'rgba(255, 255, 255, 0.16)',
    textPrimary: pick(liveTheme?.textPrimary, '#e7ecf5'),
    textSecondary: pick(liveTheme?.textSecondary, '#b5bfd2'),
    textMuted: pick(liveTheme?.textMuted, '#808b9f'),
    accent,
    positive: pick(liveTheme?.positive, '#34c77b'),
    ctxInput: pick(liveTheme?.ctxInput, '#ea762c'),
    ctxThinking: pick(liveTheme?.ctxThinking, '#2fa866'),
    ctxOutput: pick(liveTheme?.ctxOutput, '#199fb8'),
    modelFallback: CARD_MODEL_FALLBACK_DARK,
  };
}

function extractShortSessionId(cascadeId) {
  const clean = String(cascadeId || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
  return clean ? clean.slice(0, 8) : 'session';
}

function extractWorkspaceDisplayName(workspaceName, workspacePath) {
  const direct = String(workspaceName || '').trim();
  if (direct) return direct;
  const rawPath = String(workspacePath || '').trim();
  if (!rawPath) return '';
  const parts = rawPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

function downsampleSeries(values, maxPoints) {
  if (values.length <= maxPoints) return values;
  const step = values.length / maxPoints;
  const out = [];
  for (let i = 0; i < maxPoints; i += 1) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.min(values.length, Math.floor((i + 1) * step)));
    let peak = 0;
    for (let j = start; j < end; j += 1) {
      if (values[j] > peak) peak = values[j];
    }
    out.push(peak);
  }
  return out;
}

function resolveHeroNumFontSize(text, base = 26) {
  const len = String(text || '').length;
  if (len >= 11) return Math.max(18, base - 7);
  if (len >= 9) return Math.max(20, base - 4);
  return base;
}

/**
 * Renders the plugin's native 5px rounded token composition bar (Cache / Input / Output).
 */
function buildTokenSegmentBarSvg(
  { inputTokens = 0, cacheReadTokens = 0, outputTokens = 0 },
  { x, y, width, height = 5, palette }
) {
  const total = Math.max(0, Number(inputTokens || 0)) +
    Math.max(0, Number(cacheReadTokens || 0)) +
    Math.max(0, Number(outputTokens || 0));
  const rx = +(height / 2).toFixed(1);
  const track = `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${rx}" fill="${palette.trackBg}"/>`;
  if (total <= 0) return track;

  const rawSegs = [
    { val: Math.max(0, Number(cacheReadTokens || 0)), color: palette.accent },
    { val: Math.max(0, Number(inputTokens || 0)), color: palette.ctxInput },
    { val: Math.max(0, Number(outputTokens || 0)), color: palette.ctxOutput },
  ].filter((s) => s.val > 0);

  if (rawSegs.length === 0) return track;
  const gap = rawSegs.length > 1 ? 2 : 0;
  const usableW = Math.max(0, width - gap * (rawSegs.length - 1));
  let cursor = x;
  const segRects = rawSegs.map((seg, idx) => {
    const isLast = idx === rawSegs.length - 1;
    const rawW = (seg.val / total) * usableW;
    const remaining = x + width - cursor;
    const drawW = isLast ? Math.max(2, remaining) : Math.min(remaining, Math.max(3, rawW));
    const rect = `<rect x="${cursor.toFixed(1)}" y="${y}" width="${drawW.toFixed(1)}" height="${height}" rx="${rx}" fill="${sanitizeSvgColor(seg.color, palette.accent)}"/>`;
    cursor += drawW + gap;
    return rect;
  });

  return `${track}${segRects.join('')}`;
}

function buildTrendSparklineSvg(trendSeries, { x, y, width, height, palette, gradId }) {
  const raw = Array.isArray(trendSeries) ? trendSeries : [];
  const vals = raw.map((slot) => Math.max(0, Number(slot?.tokens || 0)));
  const maxVal = vals.reduce((mx, v) => (v > mx ? v : mx), 0);

  const baselineY = y + height - 2;
  if (vals.length === 0 || maxVal <= 0) {
    return {
      peakVal: 0,
      hasDenseArea: false,
      svg: `<line x1="${x}" y1="${baselineY}" x2="${x + width}" y2="${baselineY}" stroke="${palette.divider}" stroke-width="1"/>`,
    };
  }

  // Native rounded pill bars for compact bucket counts (<= 16 slots); smooth area curve for denser series
  if (vals.length <= 16) {
    const count = vals.length;
    const gap = count > 10 ? 3 : 6;
    const barW = Math.max(4, Math.min(22, (width - gap * (count - 1)) / count));
    const totalW = barW * count + gap * (count - 1);
    const offsetX = x + Math.max(0, (width - totalW) / 2);
    let peakIdx = 0;
    for (let i = 1; i < count; i += 1) {
      if (vals[i] >= vals[peakIdx]) peakIdx = i;
    }
    const usableH = Math.max(10, height - 8);
    const rects = vals.map((v, idx) => {
      const h = v > 0 ? Math.max(3, (v / maxVal) * usableH) : 2;
      const bx = +(offsetX + idx * (barW + gap)).toFixed(1);
      const by = +(baselineY - h).toFixed(1);
      const fill = idx === peakIdx ? palette.accent : v > 0 ? palette.barMuted : palette.trackBg;
      return `<rect x="${bx}" y="${by}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2.5" fill="${fill}"/>`;
    });
    return {
      peakVal: maxVal,
      hasDenseArea: false,
      svg: `<line x1="${x}" y1="${baselineY + 1}" x2="${x + width}" y2="${baselineY + 1}" stroke="${palette.divider}" stroke-width="1"/>${rects.join('')}`,
    };
  }

  const sampled = downsampleSeries(vals, 36);
  const usableH = Math.max(10, height - 10);
  let peakIdx = 0;
  for (let i = 1; i < sampled.length; i += 1) {
    if (sampled[i] >= sampled[peakIdx]) peakIdx = i;
  }
  const pts = sampled.map((v, idx) => {
    const px = +(x + (sampled.length > 1 ? (idx / (sampled.length - 1)) * width : width / 2)).toFixed(1);
    const py = +(baselineY - (v / maxVal) * usableH).toFixed(1);
    return { x: px, y: py };
  });

  const lineParts = [`M ${pts[0].x} ${pts[0].y}`];
  for (let i = 1; i < pts.length; i += 1) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const midX = +((prev.x + curr.x) / 2).toFixed(1);
    lineParts.push(`C ${midX} ${prev.y} ${midX} ${curr.y} ${curr.x} ${curr.y}`);
  }
  const lineD = lineParts.join(' ');
  const areaD = `${lineD} L ${pts[pts.length - 1].x} ${baselineY} L ${pts[0].x} ${baselineY} Z`;
  const peakPt = pts[peakIdx];

  return {
    peakVal: maxVal,
    hasDenseArea: true,
    svg: [
      `<line x1="${x}" y1="${baselineY}" x2="${x + width}" y2="${baselineY}" stroke="${palette.divider}" stroke-width="1"/>`,
      `<path d="${areaD}" fill="url(#${gradId})"/>`,
      `<path d="${lineD}" fill="none" stroke="${palette.accent}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>`,
      `<circle cx="${peakPt.x}" cy="${peakPt.y}" r="3" fill="${palette.accent}" stroke="${palette.cardBg}" stroke-width="1.5"/>`,
    ].join(''),
  };
}

/**
 * Generates a native-styled SVG Periodic Usage Summary Card (`period_recap`, 720x464)
 * mirroring ConsumptionView's borderless card layout, 3-column metrics, 5px token bar,
 * deterministic perceptual model dots/bars, and smooth trend visual.
 *
 * @param {object} [input={}]
 * @param {{
 *   redactPrivate?: boolean,
 *   theme?: 'dark' | 'light',
 *   accentKey?: string,
 *   accentColor?: string,
 *   liveTheme?: Record<string, string> | null,
 *   locale?: string,
 *   nowMs?: number,
 * }} [options={}]
 * @returns {{ svg: string, width: number, height: number, fileBaseName: string, summary: object }}
 */
export function buildPeriodRecapCardSvg(
  input = {},
  {
    redactPrivate = true,
    theme = 'dark',
    accentKey = 'host',
    accentColor = '',
    liveTheme = null,
    locale,
    nowMs = Date.now(),
  } = {}
) {
  const exportLocale = resolveExportLocale(locale);
  const tr = (key, vars) => tForLocale(exportLocale, key, vars);
  const palette = resolveShareCardPalette({ theme, accentKey, accentColor, liveTheme });

  const cons = input?.consumption || {};
  const acc = cons.account || {};
  const range = cons.selectedRange || { key: input?.rangeKey || 'all' };
  const displaySettings = input?.displaySettings || {};
  const displayCurrency = input?.displayCurrency || 'auto';
  const fxStatus = input?.fxStatus || null;

  const totalTokens = Math.max(0, Number(acc.totalTokens || 0));
  const inputTokens = Math.max(0, Number(acc.inputTokens || 0));
  const cacheReadTokens = Math.max(0, Number(acc.cacheReadTokens || 0));
  const outputTokens = Math.max(0, Number(acc.outputTokens || 0));
  const totalCalls = Math.max(0, Number(acc.calls || 0));
  const costUsd = Math.max(0, Number(acc.costUsd || 0));
  const savedCostUsd = Math.max(0, Number(acc.savedCostUsd || 0));
  const cacheHitPct = computeCacheHitRatio(inputTokens, cacheReadTokens, acc.cacheHitPct) * 100;

  const rangeLabel = resolveLocalizedRangeLabel(range, exportLocale);
  const dateSpan =
    Number(range.startMs) > 0 && Number(range.endMs) > 0 && Number.isFinite(Number(range.endMs))
      ? formatDateSpanBadge(range.startMs, range.endMs, { locale: exportLocale })
      : resolveRangeSpanNote(range) || formatExportDateTime(nowMs, false);

  const mergedModels = mergeModelsByDisplayName(input?.modelBreakdown || [], displaySettings, {
    preferLabelInShort: true,
    locale: exportLocale,
  })
    .filter((m) => Number(m.totalTokens || 0) > 0 || Number(m.calls || 0) > 0)
    .sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0) || (b.costUsd || 0) - (a.costUsd || 0));

  const topModels = mergedModels.slice(0, 3);
  const modelColorMap = buildDeterministicModelColorMap(topModels);
  const denomTokens =
    totalTokens > 0
      ? totalTokens
      : mergedModels.reduce((s, m) => s + Math.max(0, Number(m.totalTokens || 0)), 0);

  const workspaces = Array.isArray(cons.topWorkspaces) ? cons.topWorkspaces : [];
  const conversations = Array.isArray(cons.topConversations) ? cons.topConversations : [];
  const sessionsCount = Math.max(
    Number(acc.conversationsCount || 0),
    conversations.length
  );
  const projectsCount = workspaces.length;

  const topWorkspaceLabel =
    !redactPrivate && workspaces.length > 0
      ? extractWorkspaceDisplayName(workspaces[0]?.label, workspaces[0]?.workspacePath)
      : '';

  const tokensPrimaryText = formatTokensPrecise(totalTokens);
  const costPrimaryText = formatUsd(costUsd, { precise: costUsd > 0 && costUsd < 0.01 });
  const costSecondaryText = formatSecondaryCostApprox(costUsd, {
    displayCurrency,
    locale: exportLocale,
    fxStatus,
  });
  const cacheHitPrimaryText = formatPctNumber(cacheHitPct, { withSymbol: true });
  const cacheHitTokensSub = tr('cons.cacheHitTokens', {
    tokens: formatTokensPrecise(cacheReadTokens),
  });

  const width = 720;
  const height = 464;
  const cardPad = 16;
  const innerL = 44;
  const innerR = width - 44;

  const tokenBarSvg = buildTokenSegmentBarSvg(
    { inputTokens, cacheReadTokens, outputTokens },
    { x: innerL, y: 174, width: innerR - innerL, height: 5, palette }
  );

  const spark = buildTrendSparklineSvg(cons.trendSeries, {
    x: 448,
    y: 256,
    width: innerR - 448,
    height: 62,
    palette,
    gradId: 'recapSparkGrad',
  });

  const modelColRight = 408;
  const modelBarW = 224;
  const modelRowsSvg =
    topModels.length > 0
      ? topModels
          .map((m, idx) => {
            const rowY = 266 + idx * 45;
            const mTok = Math.max(0, Number(m.totalTokens || 0));
            const mCalls = Math.max(0, Number(m.calls || 0));
            const mCost = Math.max(0, Number(m.costUsd || 0));
            const sharePct = denomTokens > 0 ? Math.min(100, (mTok / denomTokens) * 100) : 0;
            const seed = getCanonicalModelColorSeed(m);
            const fallbackCol = palette.modelFallback[idx % palette.modelFallback.length];
            const dotColor = sanitizeSvgColor(modelColorMap.get(seed) || fallbackCol, palette.accent);
            const nameText = truncateCardText(m.displayText || m.label || m.shortName || '—', 22);
            const tokStr = formatTokensPrecise(mTok);
            const costStr = formatUsd(mCost, { precise: mCost > 0 && mCost < 0.01 });
            const pctStr = formatPctNumber(sharePct, { withSymbol: true });
            const barFillW = sharePct > 0 ? Math.max(4, (sharePct / 100) * modelBarW) : 0;
            const metaStr = `${pctStr} · ${tr('cons.callsCount', { calls: mCalls })}`;

            return [
              `<g>`,
              `<circle cx="${innerL + 3}" cy="${rowY - 4}" r="3" fill="${dotColor}"/>`,
              `<text x="${innerL + 13}" y="${rowY}" font-family="${FONT_SANS}" font-size="12.5" font-weight="600" fill="${palette.textPrimary}">${escapeSvgXml(nameText)}</text>`,
              `<text x="${modelColRight}" y="${rowY}" text-anchor="end" font-family="${FONT_MONO}" font-size="12"><tspan fill="${palette.textSecondary}">${escapeSvgXml(tokStr)}</tspan><tspan fill="${palette.textMuted}">  </tspan><tspan font-weight="700" fill="${palette.textPrimary}">${escapeSvgXml(costStr)}</tspan></text>`,
              `<rect x="${innerL + 13}" y="${rowY + 11}" width="${modelBarW}" height="5" rx="2.5" fill="${palette.trackBg}"/>`,
              barFillW > 0
                ? `<rect x="${innerL + 13}" y="${rowY + 11}" width="${barFillW.toFixed(1)}" height="5" rx="2.5" fill="${dotColor}"/>`
                : '',
              `<text x="${modelColRight}" y="${rowY + 16}" text-anchor="end" font-family="${FONT_MONO}" font-size="10.5" fill="${palette.textMuted}">${escapeSvgXml(metaStr)}</text>`,
              `</g>`,
            ].join('');
          })
          .join('')
      : `<text x="${innerL}" y="272" font-family="${FONT_SANS}" font-size="12.5" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.noModels'))}</text>`;

  const scopeParts = [];
  if (sessionsCount > 0) scopeParts.push(tr('shareCard.sessionsCount', { count: sessionsCount }));
  if (projectsCount > 0) scopeParts.push(tr('shareCard.projectsCount', { count: projectsCount }));
  const scopePrimaryLine =
    scopeParts.length > 0 ? scopeParts.join(' · ') : tr('cons.callsCount', { calls: totalCalls });

  const scopeSecondaryLine =
    !redactPrivate && topWorkspaceLabel
      ? tr('shareCard.topProject', { name: truncateCardText(topWorkspaceLabel, 26) })
      : '';

  const tokenSplitCaption = tr('shareCard.tokenSplitLine', {
    inTok: formatTokensPrecise(inputTokens),
    cacheTok: formatTokensPrecise(cacheReadTokens),
    outTok: formatTokensPrecise(outputTokens),
  });
  const stampText = formatExportDateTime(nowMs, false);
  const headerRightText = truncateCardText(dateSpan, 30);

  const defsSvg = spark.hasDenseArea
    ? [
        `<defs>`,
        `<linearGradient id="recapSparkGrad" x1="0" y1="0" x2="0" y2="1">`,
        `<stop offset="0%" stop-color="${palette.accent}" stop-opacity="0.18"/>`,
        `<stop offset="100%" stop-color="${palette.accent}" stop-opacity="0"/>`,
        `</linearGradient>`,
        `</defs>`,
      ].join('')
    : '';

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeSvgXml(tr('shareCard.modalRecapTitle'))}">`,
    defsSvg,
    // Native plugin canvas + single borderless elevated card (zero nested boxes)
    `<rect width="${width}" height="${height}" rx="14" fill="${palette.canvasBg}"/>`,
    `<rect x="${cardPad}" y="${cardPad}" width="${width - cardPad * 2}" height="${height - cardPad * 2}" rx="10" fill="${palette.cardBg}" stroke="${palette.cardEdge}" stroke-width="1"/>`,
    // Native panel header row (clean whitespace separation, zero extra rule)
    `<text x="${innerL}" y="54" font-family="${FONT_SANS}" font-size="15.5" font-weight="600" fill="${palette.textPrimary}">${escapeSvgXml(tr('shareCard.modalRecapTitle'))}<tspan font-weight="400" fill="${palette.textMuted}">  ·  </tspan><tspan font-size="13.5" font-weight="500" fill="${palette.textSecondary}">${escapeSvgXml(truncateCardText(rangeLabel, 20))}</tspan></text>`,
    `<text x="${innerR}" y="53" text-anchor="end" font-family="${FONT_MONO}" font-size="11" fill="${palette.textMuted}">${escapeSvgXml(headerRightText)}</text>`,
    // 3 open hero KPI columns (matching ConsumptionView .cons-split-3)
    `<text x="${innerL}" y="92" font-family="${FONT_SANS}" font-size="11.5" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.totalTokens'))}</text>`,
    `<text x="${innerL}" y="128" font-family="${FONT_MONO}" font-size="${resolveHeroNumFontSize(tokensPrimaryText, 27)}" font-weight="700" letter-spacing="-0.6" fill="${palette.textPrimary}">${escapeSvgXml(tokensPrimaryText)}</text>`,
    `<text x="${innerL}" y="150" font-family="${FONT_MONO}" font-size="11.5" fill="${palette.textSecondary}">${escapeSvgXml(tr('cons.callsCount', { calls: totalCalls }))}</text>`,

    `<text x="258" y="92" font-family="${FONT_SANS}" font-size="11.5" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.equivCost'))}</text>`,
    `<text x="258" y="128" font-family="${FONT_MONO}" font-size="${resolveHeroNumFontSize(costPrimaryText, 27)}" font-weight="700" letter-spacing="-0.6" fill="${palette.accent}">${escapeSvgXml(costPrimaryText)}</text>`,
    `<text x="258" y="150" font-family="${FONT_MONO}" font-size="11.5" fill="${palette.textSecondary}">${escapeSvgXml(costSecondaryText || 'USD')}</text>`,

    `<text x="468" y="92" font-family="${FONT_SANS}" font-size="11.5" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('cons.cacheHitRate'))}</text>`,
    `<text x="468" y="128" font-family="${FONT_MONO}" font-size="${resolveHeroNumFontSize(cacheHitPrimaryText, 27)}" font-weight="700" letter-spacing="-0.6" fill="${palette.positive}">${escapeSvgXml(cacheHitPrimaryText)}</text>`,
    `<text x="468" y="150" font-family="${FONT_MONO}" font-size="11.5" fill="${palette.textSecondary}">${escapeSvgXml(cacheHitTokensSub)}</text>`,
    // Native 5px token composition bar + legend
    tokenBarSvg,
    `<text x="${innerL}" y="196" font-family="${FONT_MONO}" font-size="10.5" fill="${palette.textMuted}">${escapeSvgXml(tokenSplitCaption)}</text>`,
    `<line x1="${innerL}" y1="212" x2="${innerR}" y2="212" stroke="${palette.divider}" stroke-width="1"/>`,
    // Bottom 2-column grid (Models left, Trend + Scope right)
    `<line x1="428" y1="226" x2="428" y2="394" stroke="${palette.divider}" stroke-width="1"/>`,
    `<text x="${innerL}" y="238" font-family="${FONT_SANS}" font-size="11.5" font-weight="600" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.topModels'))}</text>`,
    modelRowsSvg,
    `<text x="448" y="238" font-family="${FONT_SANS}" font-size="11.5" font-weight="600" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.activityTrend'))}</text>`,
    spark.peakVal > 0
      ? `<text x="${innerR}" y="238" text-anchor="end" font-family="${FONT_MONO}" font-size="10.5" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.peakLabel', { val: formatTokensPrecise(spark.peakVal) }))}</text>`
      : '',
    spark.svg,
    `<text x="448" y="354" font-family="${FONT_SANS}" font-size="11.5" font-weight="600" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.scopeSummary'))}</text>`,
    `<text x="448" y="376" font-family="${FONT_SANS}" font-size="13" font-weight="500" fill="${palette.textPrimary}">${escapeSvgXml(truncateCardText(scopePrimaryLine, 26))}</text>`,
    scopeSecondaryLine
      ? `<text x="448" y="394" font-family="${FONT_MONO}" font-size="10.5" fill="${palette.textMuted}">${escapeSvgXml(truncateCardText(scopeSecondaryLine, 36))}</text>`
      : '',
    // Quiet brand footer
    `<line x1="${innerL}" y1="408" x2="${innerR}" y2="408" stroke="${palette.divider}" stroke-width="1"/>`,
    `<text x="${innerL}" y="431" font-family="${FONT_SANS}" font-size="11" font-weight="500" fill="${palette.textMuted}">Antigravity Usage Monitor</text>`,
    `<text x="${innerR}" y="431" text-anchor="end" font-family="${FONT_MONO}" font-size="10.5" fill="${palette.textMuted}">${escapeSvgXml(stampText)}</text>`,
    `</svg>`,
  ].join('');

  const safeRangeSlug = String(range.key || input?.rangeKey || 'all').trim() || 'all';
  const fileBaseName = tr('shareCard.recapFilePrefix', {
    range: exportLocale === 'en-US' ? safeRangeSlug : rangeLabel,
  });

  return {
    svg,
    width,
    height,
    fileBaseName,
    summary: {
      mode: 'period_recap',
      redactPrivate: Boolean(redactPrivate),
      theme: palette.theme,
      totalTokens,
      totalCalls,
      costUsd,
      savedCostUsd,
      cacheHitPct: +cacheHitPct.toFixed(1),
      sessionsCount,
      projectsCount,
      topModelsCount: topModels.length,
    },
  };
}

function summarizeSessionStepsForReceipt(steps, activeConv, displaySettings, exportLocale, explicitSavedUsd) {
  const list = Array.isArray(steps) ? steps.filter(Boolean) : [];
  let sumIn = 0;
  let sumCache = 0;
  let sumOut = 0;
  let sumCost = 0;
  let tpsTokSum = 0;
  let tpsSecSum = 0;
  let peakTokPerSec = null;
  let fallbackPeakTps = null;
  let ttftSum = 0;
  let ttftCnt = 0;
  let compactionCount = 0;
  const subagentIds = new Set();
  const modelInRatePool = new Map();
  const byModel = new Map();

  // Pass 1: pool input token pricing per model for accurate cache-saved calculation
  for (let i = 0; i < list.length; i += 1) {
    const st = list[i];
    if (st.isFailedAttemptStep) continue;
    const inTok = Math.max(0, Number(st.inputTokens || 0));
    const inCost = Number(st.inCostUsd);
    if (inTok > 0 && Number.isFinite(inCost) && inCost > 0) {
      const mDisp = resolveModelDisplayInfo(st, displaySettings, { locale: exportLocale });
      const mKey = mDisp.baseText || mDisp.text || '—';
      const entry = modelInRatePool.get(mKey) || { tok: 0, cost: 0 };
      entry.tok += inTok;
      entry.cost += inCost;
      modelInRatePool.set(mKey, entry);
    }
  }

  let computedSavedCostUsd = 0;

  for (let i = 0; i < list.length; i += 1) {
    const st = list[i];
    const inTok = Math.max(0, Number(st.inputTokens || 0));
    const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
    const outTok = Math.max(0, Number(st.outputTokens || 0));
    const cost = Number(st.costUsd);

    sumIn += inTok;
    sumCache += cacheTok;
    sumOut += outTok;
    if (Number.isFinite(cost) && cost > 0) sumCost += cost;

    if (st.isCompactionStep) compactionCount += 1;
    if (st.isSubagent || st.agentKind === 'subagent' || st.agentKind === 'swarm_worker') {
      subagentIds.add(String(st.agentCascadeId || st.agentId || `sub-${st.agentIndex || i}`));
    }

    const rawTps = Number(st.tokPerSec);
    const nonSpecial = !st.isCompactionStep && !st.isImageGenStep && !st.isFailedAttemptStep;
    if (nonSpecial && Number.isFinite(rawTps) && rawTps > 0) {
      if (fallbackPeakTps === null || rawTps > fallbackPeakTps) fallbackPeakTps = rawTps;
    }
    const validTps =
      nonSpecial &&
      outTok >= 50 &&
      !st.selectedSpeedReason &&
      Number.isFinite(rawTps) &&
      rawTps > 0;
    if (validTps) {
      if (peakTokPerSec === null || rawTps > peakTokPerSec) peakTokPerSec = rawTps;
      const durSec =
        st.totalDurationSec != null && Number(st.totalDurationSec) >= 0.5
          ? Number(st.totalDurationSec)
          : outTok / rawTps;
      if (durSec > 0) {
        tpsTokSum += outTok;
        tpsSecSum += durSec;
      }
    }

    const rawTtft = st.ttftSec;
    if (nonSpecial && rawTtft != null && Number.isFinite(Number(rawTtft)) && Number(rawTtft) >= 0) {
      ttftSum += Number(rawTtft);
      ttftCnt += 1;
    }

    const mInfo = resolveModelDisplayInfo(st, displaySettings, { locale: exportLocale });
    const mKey = mInfo.baseText || mInfo.text || tForLocale(exportLocale, 'fmt.unknownModel');

    if (st.savedCostUsd != null && Number.isFinite(Number(st.savedCostUsd))) {
      computedSavedCostUsd += Math.max(0, Number(st.savedCostUsd));
    } else if (!st.isFailedAttemptStep && cacheTok > 0 && st.cacheCostUsd != null && Number.isFinite(Number(st.cacheCostUsd))) {
      let unitInRate = 0;
      if (inTok > 0 && st.inCostUsd != null && Number(st.inCostUsd) > 0) {
        unitInRate = Number(st.inCostUsd) / inTok;
      } else {
        const pool = modelInRatePool.get(mKey);
        if (pool && pool.tok > 0) unitInRate = pool.cost / pool.tok;
      }
      if (unitInRate > 0) {
        computedSavedCostUsd += Math.max(0, cacheTok * unitInRate - Math.max(0, Number(st.cacheCostUsd)));
      }
    }

    let acc = byModel.get(mKey);
    if (!acc) {
      acc = {
        label: mKey,
        shortName: st.modelShort || mKey,
        calls: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      byModel.set(mKey, acc);
    }
    if (!st.isFailedAttemptStep) acc.calls += 1;
    acc.totalTokens += inTok + cacheTok + outTok;
    if (Number.isFinite(cost) && cost > 0) acc.costUsd += cost;
  }

  const totalTokens =
    sumIn + sumCache + sumOut > 0
      ? sumIn + sumCache + sumOut
      : Math.max(0, Number(activeConv?.totalTokens || 0));
  const effIn = sumIn > 0 || list.length > 0 ? sumIn : Math.max(0, Number(activeConv?.inputTokens || 0));
  const effCache =
    sumCache > 0 || list.length > 0 ? sumCache : Math.max(0, Number(activeConv?.cacheReadTokens || 0));
  const effOut =
    sumOut > 0 || list.length > 0 ? sumOut : Math.max(0, Number(activeConv?.outputTokens || 0));
  const totalCostUsd =
    sumCost > 0
      ? sumCost
      : Math.max(0, Number(activeConv?.aggregated?.sessionCostUsd ?? activeConv?.sessionCostUsd ?? 0));

  const savedCostUsd =
    explicitSavedUsd != null && Number.isFinite(Number(explicitSavedUsd))
      ? Math.max(0, Number(explicitSavedUsd))
      : computedSavedCostUsd;

  const avgTokPerSec =
    tpsSecSum > 0
      ? tpsTokSum / tpsSecSum
      : Number(activeConv?.avgTokPerSec) > 0
        ? Number(activeConv.avgTokPerSec)
        : null;
  const resolvedPeakTps = peakTokPerSec ?? fallbackPeakTps ?? avgTokPerSec;
  const avgTtftSec =
    ttftCnt > 0
      ? ttftSum / ttftCnt
      : activeConv?.ttftSummary?.avgTtftSec != null && Number.isFinite(Number(activeConv.ttftSummary.avgTtftSec))
        ? Number(activeConv.ttftSummary.avgTtftSec)
        : null;

  const subagentCount = Math.max(
    Number(activeConv?.subagentCount || 0),
    subagentIds.size
  );

  const sortedModels = Array.from(byModel.values()).sort(
    (a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls
  );

  let latestStepMs = 0;
  for (let i = 0; i < list.length; i += 1) {
    const ts = Number(list[i]?.createdAtMs || 0);
    if (ts > latestStepMs) latestStepMs = ts;
  }

  return {
    stepsCount: list.length || Math.max(0, Number(activeConv?.stepCount || 0)),
    inputTokens: effIn,
    cacheReadTokens: effCache,
    outputTokens: effOut,
    totalTokens,
    cacheHitPct: computeCacheHitRatio(effIn, effCache, activeConv?.sessionCacheHitPct) * 100,
    costUsd: totalCostUsd,
    savedCostUsd,
    peakTokPerSec: resolvedPeakTps,
    avgTokPerSec,
    avgTtftSec,
    compactionCount,
    subagentCount,
    sortedModels,
    latestStepMs: latestStepMs || Number(activeConv?.lastModifiedMs || 0),
  };
}

/**
 * Generates a native-styled SVG Single-Session Summary Card (`session_receipt`, 500 x dynamic height)
 * mirroring StepsDetailView & StepsSummaryPanel (clean borderless card, 2-column hero metrics,
 * 5px token bar, 3-column performance row, and crisp model breakdown table — zero fake barcode).
 *
 * @param {object} [input={}]
 * @param {{
 *   redactPrivate?: boolean,
 *   theme?: 'dark' | 'light',
 *   accentKey?: string,
 *   accentColor?: string,
 *   liveTheme?: Record<string, string> | null,
 *   locale?: string,
 *   nowMs?: number,
 * }} [options={}]
 * @returns {{ svg: string, width: number, height: number, fileBaseName: string, summary: object }}
 */
export function buildSessionReceiptCardSvg(
  input = {},
  {
    redactPrivate = true,
    theme = 'dark',
    accentKey = 'host',
    accentColor = '',
    liveTheme = null,
    locale,
    nowMs = Date.now(),
  } = {}
) {
  const exportLocale = resolveExportLocale(locale);
  const tr = (key, vars) => tForLocale(exportLocale, key, vars);
  const palette = resolveShareCardPalette({ theme, accentKey, accentColor, liveTheme });

  const activeConv = input?.activeConversation || {};
  const steps = Array.isArray(input?.steps)
    ? input.steps
    : Array.isArray(activeConv.recentSteps)
      ? activeConv.recentSteps
      : [];
  const cascadeId = String(input?.cascadeId || activeConv.cascadeId || '').trim();
  const shortId = extractShortSessionId(cascadeId);
  const rawTitle = String(input?.title || activeConv.title || '').trim();
  const workspaceLabel = extractWorkspaceDisplayName(
    input?.workspaceName || activeConv.workspaceName,
    input?.workspacePath || activeConv.workspacePath
  );
  const displaySettings = input?.displaySettings || {};
  const displayCurrency = input?.displayCurrency || 'auto';
  const fxStatus = input?.fxStatus || null;

  const agg = summarizeSessionStepsForReceipt(
    steps,
    activeConv,
    displaySettings,
    exportLocale,
    input?.savedCostUsd
  );

  // Privacy-first title and workspace resolution
  const displayTitle = redactPrivate
    ? tr('shareCard.protectedSession', { id: shortId })
    : truncateCardText(rawTitle || tr('shareCard.protectedSession', { id: shortId }), 36);
  const showWorkspaceRow = !redactPrivate && Boolean(workspaceLabel);
  const workspaceRowText = showWorkspaceRow
    ? tr('shareCard.workspacePrefix', { name: truncateCardText(workspaceLabel, 36) })
    : '';

  // Compact top-5 model breakdown lines (folding tail models into "Other (+N)")
  let modelLines = agg.sortedModels.slice(0, 5);
  if (agg.sortedModels.length > 5) {
    const rest = agg.sortedModels.slice(4);
    const otherAcc = rest.reduce(
      (acc, m) => ({
        calls: acc.calls + m.calls,
        totalTokens: acc.totalTokens + m.totalTokens,
        costUsd: acc.costUsd + m.costUsd,
      }),
      { calls: 0, totalTokens: 0, costUsd: 0 }
    );
    modelLines = [
      ...agg.sortedModels.slice(0, 4),
      {
        label: tr('shareCard.otherModels', { count: rest.length }),
        isOther: true,
        calls: otherAcc.calls,
        totalTokens: otherAcc.totalTokens,
        costUsd: otherAcc.costUsd,
      },
    ];
  }
  const modelColorMap = buildDeterministicModelColorMap(modelLines.filter((m) => !m.isOther));

  const width = 500;
  const cardPad = 16;
  const innerL = 40;
  const innerR = width - 40;

  let curY = 48;
  const kickerY = curY;
  curY += 26;
  const titleY = curY;
  curY += showWorkspaceRow ? 20 : 18;
  const wsY = curY;
  curY += showWorkspaceRow ? 18 : 0;
  const metaY = curY + 2;
  curY = metaY + 26;

  // Open 3-column Hero (Cost / Total Tokens / Cache Saved) + 5px Token Bar (whitespace grouping, no divider)
  const heroLabelY = curY;
  const heroValY = heroLabelY + 28;
  const heroSubY = heroValY + 19;
  const tokenBarY = heroSubY + 15;
  const tokenSplitY = tokenBarY + 19;
  curY = tokenSplitY + 22;

  // Open 3-column Performance strip (whitespace grouping, no divider)
  const perfY = curY;
  curY += 48;

  // Single structural hairline before Model Breakdown Table
  const divModelY = curY;
  curY += 22;
  const modelHeadY = curY;
  curY += 8;
  const modelRowsStartY = curY;
  const modelRowStep = 28;
  const modelRowsCount = Math.max(1, modelLines.length);
  curY += modelRowsCount * modelRowStep + 14;

  // Quiet footer rule
  const divFooterY = curY;
  const footerY = divFooterY + 23;
  const height = footerY + 28;

  const metaParts = [tr('shareCard.receiptSteps', { count: agg.stepsCount })];
  if (agg.compactionCount > 0) {
    metaParts.push(tr('shareCard.receiptCompactions', { count: agg.compactionCount }));
  }
  if (agg.subagentCount > 0) {
    metaParts.push(tr('shareCard.receiptSubagents', { count: agg.subagentCount }));
  }
  const metaLineText = metaParts.join(' · ');

  const totalCostPrimary = formatUsd(agg.costUsd, {
    precise: agg.costUsd > 0 && agg.costUsd < 0.1,
  });
  const totalSecondaryText = formatSecondaryCostApprox(agg.costUsd, {
    displayCurrency,
    locale: exportLocale,
    fxStatus,
  });
  const tokensPrimaryText = formatTokensPrecise(agg.totalTokens);
  const cacheHitPrimary = formatPctNumber(agg.cacheHitPct, { withSymbol: true });
  const cacheHitTokensSub = tr('cons.cacheHitTokens', {
    tokens: formatTokensPrecise(agg.cacheReadTokens),
  });

  const tokenBarSvg = buildTokenSegmentBarSvg(
    {
      inputTokens: agg.inputTokens,
      cacheReadTokens: agg.cacheReadTokens,
      outputTokens: agg.outputTokens,
    },
    { x: innerL, y: tokenBarY, width: innerR - innerL, height: 5, palette }
  );
  const tokenSplitCaption = tr('shareCard.tokenSplitLine', {
    inTok: formatTokensPrecise(agg.inputTokens),
    cacheTok: formatTokensPrecise(agg.cacheReadTokens),
    outTok: formatTokensPrecise(agg.outputTokens),
  });

  const perfCols = [
    {
      x: innerL,
      label: tr('shareCard.peakSpeed'),
      value: agg.peakTokPerSec != null ? formatSpeedMetric(agg.peakTokPerSec, ' tok/s') : '—',
    },
    {
      x: innerL + 148,
      label: tr('shareCard.avgSpeed'),
      value: agg.avgTokPerSec != null ? formatSpeedMetric(agg.avgTokPerSec, ' tok/s') : '—',
    },
    {
      x: innerL + 296,
      label: tr('shareCard.avgTtft'),
      value: agg.avgTtftSec != null ? formatMetric(agg.avgTtftSec, 's') : '—',
    },
  ];
  const perfStripSvg = perfCols
    .map((col) =>
      [
        `<text x="${col.x}" y="${perfY + 11}" font-family="${FONT_SANS}" font-size="11" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(col.label)}</text>`,
        `<text x="${col.x}" y="${perfY + 33}" font-family="${FONT_MONO}" font-size="14" font-weight="600" fill="${palette.textPrimary}">${escapeSvgXml(col.value)}</text>`,
      ].join('')
    )
    .join('');

  const modelRowsSvg =
    modelLines.length > 0
      ? modelLines
          .map((m, idx) => {
            const topY = modelRowsStartY + idx * modelRowStep;
            const textY = topY + 18;
            const seed = m.isOther ? '' : getCanonicalModelColorSeed(m);
            const fallbackCol = palette.modelFallback[idx % palette.modelFallback.length];
            const dotColor = m.isOther
              ? palette.textMuted
              : sanitizeSvgColor(modelColorMap.get(seed) || fallbackCol, palette.accent);
            const costStr = formatUsd(m.costUsd, { precise: m.costUsd > 0 && m.costUsd < 0.1 });
            const stripeRect =
              idx % 2 === 1
                ? `<rect x="${innerL - 6}" y="${topY + 1}" width="${innerR - innerL + 12}" height="${modelRowStep - 2}" rx="5" fill="${palette.stripeBg}"/>`
                : '';
            return [
              stripeRect,
              `<circle cx="${innerL + 3}" cy="${textY - 4}" r="3" fill="${dotColor}"/>`,
              `<text x="${innerL + 13}" y="${textY}" font-family="${FONT_SANS}" font-size="12" font-weight="500" fill="${palette.textPrimary}">${escapeSvgXml(truncateCardText(m.label, 22))}</text>`,
              `<text x="${innerR - 144}" y="${textY}" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" fill="${palette.textSecondary}">${escapeSvgXml(`${m.calls}x`)}</text>`,
              `<text x="${innerR - 74}" y="${textY}" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" fill="${palette.textSecondary}">${escapeSvgXml(formatTokensPrecise(m.totalTokens))}</text>`,
              `<text x="${innerR}" y="${textY}" text-anchor="end" font-family="${FONT_MONO}" font-size="12" font-weight="600" fill="${palette.textPrimary}">${escapeSvgXml(costStr)}</text>`,
            ].join('');
          })
          .join('')
      : `<text x="${innerL}" y="${modelRowsStartY + 18}" font-family="${FONT_SANS}" font-size="12" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.noModels'))}</text>`;

  const stampText = formatExportDateTime(agg.latestStepMs || nowMs, false);
  const kickerRightText = `#${shortId.slice(0, 8)}`;

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeSvgXml(tr('shareCard.modalReceiptTitle'))}">`,
    // Native plugin canvas + single borderless elevated card
    `<rect width="${width}" height="${height}" rx="14" fill="${palette.canvasBg}"/>`,
    `<rect x="${cardPad}" y="${cardPad}" width="${width - cardPad * 2}" height="${height - cardPad * 2}" rx="10" fill="${palette.cardBg}" stroke="${palette.cardEdge}" stroke-width="1"/>`,
    // Quiet header
    `<text x="${innerL}" y="${kickerY}" font-family="${FONT_SANS}" font-size="11.5" font-weight="600" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.modalReceiptTitle'))}</text>`,
    `<text x="${innerR}" y="${kickerY}" text-anchor="end" font-family="${FONT_MONO}" font-size="11" fill="${palette.textMuted}">${escapeSvgXml(kickerRightText)}</text>`,
    `<text x="${innerL}" y="${titleY}" font-family="${FONT_SANS}" font-size="16" font-weight="600" fill="${palette.textPrimary}">${escapeSvgXml(displayTitle)}</text>`,
    showWorkspaceRow
      ? `<text x="${innerL}" y="${wsY}" font-family="${FONT_SANS}" font-size="11.5" fill="${palette.textSecondary}">${escapeSvgXml(workspaceRowText)}</text>`
      : '',
    `<text x="${innerL}" y="${metaY}" font-family="${FONT_MONO}" font-size="11" fill="${palette.textMuted}">${escapeSvgXml(metaLineText)}</text>`,
    // Open 3-column Hero (Cost / Tokens / Cache Hit Rate) + 5px token bar
    `<text x="${innerL}" y="${heroLabelY}" font-family="${FONT_SANS}" font-size="11" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.receiptTotal'))}</text>`,
    `<text x="${innerL}" y="${heroValY}" font-family="${FONT_MONO}" font-size="${resolveHeroNumFontSize(totalCostPrimary, 21)}" font-weight="700" letter-spacing="-0.5" fill="${palette.accent}">${escapeSvgXml(totalCostPrimary)}</text>`,
    `<text x="${innerL}" y="${heroSubY}" font-family="${FONT_MONO}" font-size="11" fill="${palette.textSecondary}">${escapeSvgXml(totalSecondaryText || 'USD')}</text>`,

    `<text x="${innerL + 148}" y="${heroLabelY}" font-family="${FONT_SANS}" font-size="11" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.totalTokens'))}</text>`,
    `<text x="${innerL + 148}" y="${heroValY}" font-family="${FONT_MONO}" font-size="${resolveHeroNumFontSize(tokensPrimaryText, 21)}" font-weight="700" letter-spacing="-0.5" fill="${palette.textPrimary}">${escapeSvgXml(tokensPrimaryText)}</text>`,
    `<text x="${innerL + 148}" y="${heroSubY}" font-family="${FONT_MONO}" font-size="11" fill="${palette.textSecondary}">${escapeSvgXml(tr('cons.callsCount', { calls: agg.stepsCount }))}</text>`,

    `<text x="${innerL + 296}" y="${heroLabelY}" font-family="${FONT_SANS}" font-size="11" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('cons.cacheHitRate'))}</text>`,
    `<text x="${innerL + 296}" y="${heroValY}" font-family="${FONT_MONO}" font-size="${resolveHeroNumFontSize(cacheHitPrimary, 21)}" font-weight="700" letter-spacing="-0.5" fill="${palette.positive}">${escapeSvgXml(cacheHitPrimary)}</text>`,
    `<text x="${innerL + 296}" y="${heroSubY}" font-family="${FONT_MONO}" font-size="11" fill="${palette.textSecondary}">${escapeSvgXml(cacheHitTokensSub)}</text>`,
    tokenBarSvg,
    `<text x="${innerL}" y="${tokenSplitY}" font-family="${FONT_MONO}" font-size="10.5" fill="${palette.textMuted}">${escapeSvgXml(tokenSplitCaption)}</text>`,
    // Open 3-column performance row
    perfStripSvg,
    // Model breakdown table (single hairline above, no extra header rule)
    `<line x1="${innerL}" y1="${divModelY}" x2="${innerR}" y2="${divModelY}" stroke="${palette.divider}" stroke-width="1"/>`,
    `<text x="${innerL}" y="${modelHeadY}" font-family="${FONT_SANS}" font-size="10.5" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.colModel'))}</text>`,
    `<text x="${innerR - 144}" y="${modelHeadY}" text-anchor="end" font-family="${FONT_SANS}" font-size="10.5" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.colSteps'))}</text>`,
    `<text x="${innerR - 74}" y="${modelHeadY}" text-anchor="end" font-family="${FONT_SANS}" font-size="10.5" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.colTokens'))}</text>`,
    `<text x="${innerR}" y="${modelHeadY}" text-anchor="end" font-family="${FONT_SANS}" font-size="10.5" font-weight="500" fill="${palette.textMuted}">${escapeSvgXml(tr('shareCard.colCost'))}</text>`,
    modelRowsSvg,
    // Quiet brand footer
    `<line x1="${innerL}" y1="${divFooterY}" x2="${innerR}" y2="${divFooterY}" stroke="${palette.divider}" stroke-width="1"/>`,
    `<text x="${innerL}" y="${footerY}" font-family="${FONT_SANS}" font-size="11" font-weight="500" fill="${palette.textMuted}">Antigravity Usage Monitor</text>`,
    `<text x="${innerR}" y="${footerY}" text-anchor="end" font-family="${FONT_MONO}" font-size="10.5" fill="${palette.textMuted}">${escapeSvgXml(stampText)}</text>`,
    `</svg>`,
  ].join('');

  const fileTag = redactPrivate ? shortId : truncateCardText(rawTitle || shortId, 18);
  const fileBaseName = tr('shareCard.receiptFilePrefix', { tag: fileTag || shortId });

  return {
    svg,
    width,
    height,
    fileBaseName,
    summary: {
      mode: 'session_receipt',
      redactPrivate: Boolean(redactPrivate),
      theme: palette.theme,
      shortId,
      stepsCount: agg.stepsCount,
      totalTokens: agg.totalTokens,
      costUsd: agg.costUsd,
      savedCostUsd: agg.savedCostUsd,
      cacheHitPct: +agg.cacheHitPct.toFixed(1),
      peakTokPerSec: agg.peakTokPerSec,
      avgTokPerSec: agg.avgTokPerSec,
      avgTtftSec: agg.avgTtftSec,
      compactionCount: agg.compactionCount,
      subagentCount: agg.subagentCount,
      modelsCount: modelLines.length,
    },
  };
}

/**
 * Encodes an SVG markup string into a standalone `data:image/svg+xml` URI.
 *
 * @param {string} svgString
 * @returns {string}
 */
export function svgToDataUri(svgString) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(String(svgString || ''))}`;
}

function decodeBase64ToUint8Array(base64Str) {
  if (typeof atob !== 'function') return null;
  const bin = atob(base64Str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function loadSvgImageElement(svgString, timeoutMs) {
  return new Promise((resolve) => {
    if (typeof Image !== 'function') {
      resolve({ ok: false, reason: 'image_unavailable' });
      return;
    }
    const img = new Image();
    let settled = false;
    let objectUrl = '';
    const timer = setTimeout(() => {
      finish({ ok: false, reason: 'image_timeout' });
    }, Math.max(1000, Number(timeoutMs) || 8000));

    function finish(res) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      if (objectUrl && typeof URL?.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // ignore revoke failures
        }
      }
      resolve(res);
    }

    img.onload = () => finish({ ok: true, img });
    img.onerror = () => {
      if (!objectUrl && typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
        try {
          objectUrl = URL.createObjectURL(new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' }));
          img.onerror = () => finish({ ok: false, reason: 'image_load_failed' });
          img.src = objectUrl;
          return;
        } catch {
          // fall through to error
        }
      }
      finish({ ok: false, reason: 'image_load_failed' });
    };
    img.decoding = 'async';
    img.src = svgToDataUri(svgString);
  });
}

/**
 * Renders an SVG string onto a crisp 2x HTML5 Canvas and returns PNG bytes + Blob.
 * Fails gracefully (`{ ok: false, reason }`) when Canvas/Image APIs are unavailable.
 *
 * @param {string} svgString
 * @param {{ width?: number, height?: number, scale?: number, timeoutMs?: number }} [options={}]
 * @returns {Promise<{ ok: boolean, bytes?: Uint8Array, blob?: Blob, width?: number, height?: number, reason?: string }>}
 */
export async function renderSvgToPngBytes(
  svgString,
  { width = 720, height = 464, scale = 2, timeoutMs = 8000 } = {}
) {
  const markup = String(svgString || '').trim();
  if (!markup || typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return { ok: false, reason: 'canvas_unavailable' };
  }

  const loaded = await loadSvgImageElement(markup, timeoutMs);
  if (!loaded.ok || !loaded.img) {
    return { ok: false, reason: loaded.reason || 'image_load_failed' };
  }

  const w = Math.max(1, Math.round(Number(width) || Number(loaded.img.naturalWidth) || 720));
  const h = Math.max(1, Math.round(Number(height) || Number(loaded.img.naturalHeight) || 464));
  const pxScale = Math.max(1, Math.min(4, Number(scale) || 2));

  try {
    const canvas = document.createElement('canvas');
    if (!canvas || typeof canvas.getContext !== 'function') {
      return { ok: false, reason: 'canvas_unavailable' };
    }
    canvas.width = Math.round(w * pxScale);
    canvas.height = Math.round(h * pxScale);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { ok: false, reason: 'canvas_context_unavailable' };
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.scale(pxScale, pxScale);
    ctx.drawImage(loaded.img, 0, 0, w, h);

    if (typeof canvas.toBlob === 'function') {
      const blob = await new Promise((resolve) => {
        try {
          canvas.toBlob((b) => resolve(b || null), 'image/png');
        } catch {
          resolve(null);
        }
      });
      if (blob && typeof blob.arrayBuffer === 'function') {
        const ab = await blob.arrayBuffer();
        const bytes = new Uint8Array(ab);
        if (bytes.length > 0) {
          return { ok: true, bytes, blob, width: canvas.width, height: canvas.height };
        }
      }
    }

    if (typeof canvas.toDataURL === 'function') {
      const dataUrl = canvas.toDataURL('image/png');
      const prefix = 'data:image/png;base64,';
      if (dataUrl && dataUrl.startsWith(prefix)) {
        const bytes = decodeBase64ToUint8Array(dataUrl.slice(prefix.length));
        if (bytes && bytes.length > 0) {
          const blob =
            typeof Blob === 'function' ? new Blob([bytes], { type: 'image/png' }) : undefined;
          return { ok: true, bytes, blob, width: canvas.width, height: canvas.height };
        }
      }
    }

    return { ok: false, reason: 'png_encode_failed' };
  } catch (error) {
    console.error('SVG to PNG rendering failed', error);
    return { ok: false, reason: 'canvas_render_error' };
  }
}
