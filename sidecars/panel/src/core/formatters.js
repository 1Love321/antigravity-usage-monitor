/**
 * @fileoverview Pure formatting utilities for speed metrics, token counts,
 * USD estimates, countdown timers, and custom datetime displays.
 */

import { getEffectiveLocale, t, tForLocale } from '../i18n/index.js';
import {
  DEFAULT_TOKEN_UNIT_MODE,
  normalizeTokenUnitMode,
  resolveLocaleFromLanguageTag,
} from '../../shared/settings-normalization.mjs';
import {
  DEFAULT_DISPLAY_CURRENCY,
  formatConvertedApprox,
  formatFxRateValue,
  resolveCurrencyRateInfo,
  resolveEffectiveCurrency,
} from '../../shared/currency-catalog.mjs';
import {
  classifyCacheTier,
  classifySpeedTier,
  classifyStepCostTier,
  classifyTtftTier,
  evaluateMetricStage,
  formatCompactTokens,
  formatPctNumber,
  formatTokensWithUnit,
  resolveTokenUnitProfile,
} from '../../shared/telemetry-display-rules.mjs';

const LOCALE_MONTH_SHORT = Object.freeze({
  'en-US': Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']),
  'vi-VN': Object.freeze(['Th1', 'Th2', 'Th3', 'Th4', 'Th5', 'Th6', 'Th7', 'Th8', 'Th9', 'Th10', 'Th11', 'Th12']),
  'de-DE': Object.freeze(['Jan.', 'Feb.', 'Mär.', 'Apr.', 'Mai', 'Jun.', 'Jul.', 'Aug.', 'Sep.', 'Okt.', 'Nov.', 'Dez.']),
  'fr-FR': Object.freeze(['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.']),
  'ru-RU': Object.freeze(['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']),
  'it-IT': Object.freeze(['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic']),
});

const LOCALE_WEEKDAY_SHORT = Object.freeze({
  'zh-CN': Object.freeze(['周日', '周一', '周二', '周三', '周四', '周五', '周六']),
  'zh-TW': Object.freeze(['週日', '週一', '週二', '週三', '週四', '週五', '週六']),
  'en-US': Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']),
  'vi-VN': Object.freeze(['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']),
  'ja-JP': Object.freeze(['日', '月', '火', '水', '木', '金', '土']),
  'ko-KR': Object.freeze(['일', '월', '화', '수', '목', '금', '토']),
  'de-DE': Object.freeze(['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa']),
  'fr-FR': Object.freeze(['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.']),
  'ru-RU': Object.freeze(['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб']),
  'it-IT': Object.freeze(['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab']),
});

const MAX_INTL_LOCALE_CACHE = 64;
const INTL_SHORT_MONTHS_CACHE = new Map();
const INTL_SHORT_WEEKDAYS_CACHE = new Map();

function getLocaleShortMonths(locale) {
  if (LOCALE_MONTH_SHORT[locale]) return LOCALE_MONTH_SHORT[locale];
  if (INTL_SHORT_MONTHS_CACHE.has(locale)) return INTL_SHORT_MONTHS_CACHE.get(locale);
  let resolved = LOCALE_MONTH_SHORT['en-US'];
  if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    const fmt = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' });
    const list = Array.from({ length: 12 }, (_, m) => fmt.format(new Date(Date.UTC(2024, m, 15))));
    if (list.every((s) => typeof s === 'string' && s.trim().length > 0)) {
      resolved = Object.freeze(list);
    }
  }
  if (INTL_SHORT_MONTHS_CACHE.size < MAX_INTL_LOCALE_CACHE) {
    INTL_SHORT_MONTHS_CACHE.set(locale, resolved);
  }
  return resolved;
}

function getLocaleShortWeekdays(locale) {
  if (LOCALE_WEEKDAY_SHORT[locale]) return LOCALE_WEEKDAY_SHORT[locale];
  if (INTL_SHORT_WEEKDAYS_CACHE.has(locale)) return INTL_SHORT_WEEKDAYS_CACHE.get(locale);
  let resolved = LOCALE_WEEKDAY_SHORT['en-US'];
  if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    const fmt = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
    // 2024-01-07 is Sunday in UTC
    const list = Array.from({ length: 7 }, (_, d) => fmt.format(new Date(Date.UTC(2024, 0, 7 + d))));
    if (list.every((s) => typeof s === 'string' && s.trim().length > 0)) {
      resolved = Object.freeze(list);
    }
  }
  if (INTL_SHORT_WEEKDAYS_CACHE.size < MAX_INTL_LOCALE_CACHE) {
    INTL_SHORT_WEEKDAYS_CACHE.set(locale, resolved);
  }
  return resolved;
}

export function formatShortMonthName(monthIndex, locale, { stripTrailingDot = false } = {}) {
  const loc = resolveFormatterLocale(locale);
  const raw = getLocaleShortMonths(loc)[monthIndex] || '';
  return stripTrailingDot ? raw.replace(/\.$/, '') : raw;
}

export function formatShortWeekdayName(dayIndex, locale) {
  const loc = resolveFormatterLocale(locale);
  return getLocaleShortWeekdays(loc)[dayIndex] || '';
}

export function resolveFormatterLocale(explicitLocale) {
  if (typeof explicitLocale === 'string' && explicitLocale.trim()) {
    return resolveLocaleFromLanguageTag(explicitLocale, getEffectiveLocale());
  }
  return getEffectiveLocale();
}

export function formatMetric(value, unit = '') {
  if (!Number.isFinite(value)) return '—';
  const numStr = Math.abs(value) >= 100 ? String(Math.round(value)) : value.toFixed(1);
  return `${numStr}${unit}`;
}

export function formatSpeedMetric(value, unit = ' tok/s') {
  return formatMetric(value, unit);
}

export function formatCachePct(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const num = Math.max(0, Math.min(100, +Number(value).toFixed(1)));
  return `${num}%`;
}

export { formatPctNumber };

export function resolveMetricStageStyle(family, rawValue, settings = null, options = {}) {
  return evaluateMetricStage(family, rawValue, settings, options);
}

export function getSpeedToneClass(tokPerSec, settings = null) {
  const stage = evaluateMetricStage('speed', tokPerSec, settings);
  return stage.toneClass || (stage.stageIndex < 0 ? 'tone-muted' : '');
}

export function getCacheToneClass(cacheHitPct, promptTokens = null, settings = null) {
  const stage = evaluateMetricStage('cache', cacheHitPct, settings, { promptTokens });
  return stage.toneClass || (stage.stageIndex < 0 ? 'tone-muted' : '');
}

export function getStepCostToneClass(costUsd, settings = null) {
  const stage = evaluateMetricStage('cost', costUsd, settings);
  return stage.stageIndex < 0 ? '' : stage.toneClass;
}

export function getTtftToneClass(ttftSec, settings = null) {
  const stage = evaluateMetricStage('ttft', ttftSec, settings);
  if (stage.stageIndex < 0 || stage.tier === 'muted') return '';
  return stage.toneClass;
}

let activeTokenUnitMode = DEFAULT_TOKEN_UNIT_MODE;

export function setTokenUnitMode(rawMode) {
  activeTokenUnitMode = normalizeTokenUnitMode(rawMode);
  return activeTokenUnitMode;
}

export function getTokenUnitMode() {
  return activeTokenUnitMode;
}

export function getEffectiveTokenUnitSig(locale = getEffectiveLocale()) {
  const units = resolveTokenUnitProfile(activeTokenUnitMode, locale);
  return units ? `${units.tenThousand}/${units.hundredMillion}` : 'kmb';
}

export function formatTokens(num, options = undefined) {
  const mode = options?.tokenUnitMode !== undefined ? options.tokenUnitMode : activeTokenUnitMode;
  const locale = options?.locale !== undefined ? resolveFormatterLocale(options.locale) : getEffectiveLocale();
  return formatTokensWithUnit(num, { tokenUnitMode: mode, locale, precise: false });
}

export function formatTokensPrecise(num, options = undefined) {
  const mode = options?.tokenUnitMode !== undefined ? options.tokenUnitMode : activeTokenUnitMode;
  const locale = options?.locale !== undefined ? resolveFormatterLocale(options.locale) : getEffectiveLocale();
  return formatTokensWithUnit(num, { tokenUnitMode: mode, locale, precise: true });
}

/**
 * 将磁盘字节数格式化为紧凑易读的存储占用文本（支持 B / KB / MB / GB，并平滑处理 0 / 负数 / NaN 及单位进位边界）。
 *
 * @param {number|string|null|undefined} bytes
 * @returns {string}
 */
export function formatCompactBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const kb = n / 1024;
  if (kb < 1023.5) {
    return kb < 10 ? `${Number(kb.toFixed(1))} KB` : `${Math.round(kb)} KB`;
  }
  const mb = n / (1024 * 1024);
  if (mb < 1023.95) {
    return `${mb.toFixed(1)} MB`;
  }
  const gb = n / (1024 * 1024 * 1024);
  return gb >= 10 ? `${gb.toFixed(1)} GB` : `${gb.toFixed(2)} GB`;
}

export function formatCnyApprox(usdAmount, rate = 7.2) {
  return formatConvertedApprox(usdAmount, {
    displayCurrency: 'CNY',
    rateOverride: rate,
  });
}

/**
 * 按当前设置（或 `'auto'` 随语言映射）及实时/兜底汇率，格式化 USD 旁边的参考货币近似值。
 * 生效货币为 `USD` 时返回 `''`（由调用方隐藏副标签）。
 */
export function formatSecondaryCostApprox(
  usdAmount,
  { displayCurrency = DEFAULT_DISPLAY_CURRENCY, locale, fxStatus = null } = {}
) {
  return formatConvertedApprox(usdAmount, {
    displayCurrency,
    locale: resolveFormatterLocale(locale),
    fxStatus,
  });
}

/**
 * 格式化当前生效参考货币的汇率与来源说明（供「常规设置」提示行与「用量」副标 tooltip 复用）。
 */
export function formatFxRateCaption({
  displayCurrency = DEFAULT_DISPLAY_CURRENCY,
  locale,
  fxStatus = null,
} = {}) {
  const loc = resolveFormatterLocale(locale);
  const code = resolveEffectiveCurrency(displayCurrency, loc);
  if (code === 'USD') {
    return tForLocale(loc, 'settings.gen.currencyUsdOnlyHint');
  }
  const info = resolveCurrencyRateInfo(code, fxStatus);
  const rateText = formatFxRateValue(info.rate, info.zeroDecimal);
  const sourceLabel =
    info.source === 'frankfurter'
      ? 'Frankfurter'
      : info.source === 'er-api'
        ? 'ExchangeRate-API'
        : info.source === 'mixed'
          ? 'Frankfurter / ER-API'
          : tForLocale(loc, 'settings.gen.currencySrcBuiltin');
  const meta = info.date ? `${sourceLabel} · ${info.date}` : sourceLabel;
  return tForLocale(loc, 'settings.gen.currencyRateMeta', {
    rate: rateText,
    code: info.code,
    meta,
  });
}

function formatLocalizedDayDate(dateObj, locale, includeYear) {
  const y = dateObj.getFullYear();
  const m = dateObj.getMonth() + 1;
  const d = dateObj.getDate();
  if (locale === 'zh-CN' || locale === 'zh-TW' || locale === 'ja-JP') {
    return includeYear ? `${y}年${m}月${d}日` : `${m}月${d}日`;
  }
  if (locale === 'ko-KR') {
    return includeYear ? `${y}년 ${m}월 ${d}일` : `${m}월 ${d}일`;
  }
  const mon = formatShortMonthName(dateObj.getMonth(), locale);
  if (locale === 'de-DE') {
    return includeYear ? `${d}. ${mon} ${y}` : `${d}. ${mon}`;
  }
  if (locale === 'fr-FR' || locale === 'vi-VN' || locale === 'ru-RU' || locale === 'it-IT') {
    return includeYear ? `${d} ${mon} ${y}` : `${d} ${mon}`;
  }
  return includeYear ? `${mon} ${d}, ${y}` : `${mon} ${d}`;
}

export function formatDateSpanBadge(startMs, endMs, { locale } = {}) {
  const s = startMs && Number.isFinite(startMs) ? new Date(startMs) : new Date();
  const e = endMs && Number.isFinite(endMs) ? new Date(endMs) : new Date();
  const loc = resolveFormatterLocale(locale);
  const sameYear = s.getFullYear() === e.getFullYear();
  const sameMonth = sameYear && s.getMonth() === e.getMonth();
  const sameDay = sameMonth && s.getDate() === e.getDate();

  if (!sameYear) {
    return `${formatLocalizedDayDate(s, loc, true)} ~ ${formatLocalizedDayDate(e, loc, true)}`;
  }
  if (sameDay) {
    return formatLocalizedDayDate(s, loc, false);
  }
  if (sameMonth) {
    if (loc === 'zh-CN' || loc === 'zh-TW' || loc === 'ja-JP') {
      return `${s.getMonth() + 1}月${s.getDate()}日 ~ ${e.getDate()}日`;
    }
    if (loc === 'ko-KR') {
      return `${s.getMonth() + 1}월 ${s.getDate()}일 ~ ${e.getDate()}일`;
    }
    if (loc === 'en-US') {
      const sMon = LOCALE_MONTH_SHORT['en-US'][s.getMonth()] || '';
      return `${sMon} ${s.getDate()} ~ ${e.getDate()}`;
    }
  }
  return `${formatLocalizedDayDate(s, loc, false)} ~ ${formatLocalizedDayDate(e, loc, false)}`;
}

export function formatTrendSlotFullLabel(slot, { locale, showFullYear = false } = {}) {
  const loc = resolveFormatterLocale(locale);
  const isZhCn = loc === 'zh-CN';
  const sMs = Number(slot?.startMs);
  if (Number.isFinite(sMs) && sMs > 0) {
    const sd = new Date(sMs);
    const pad2 = (n) => String(n).padStart(2, '0');
    const rawFull = String(slot?.fullLabel || '');
    const includeYear = Boolean(
      showFullYear || /^\d{4}年/.test(rawFull) || sd.getFullYear() !== new Date().getFullYear()
    );
    const gran = String(slot?.granularity || '').toLowerCase();
    const isSubDay =
      gran === 'minute' ||
      gran === 'hour' ||
      (!gran && Number(slot?.endMs) > sMs && Number(slot.endMs) - sMs <= 3600_000 * 2);

    const datePart = formatLocalizedDayDate(sd, loc, includeYear);
    if (isSubDay) {
      const eMs = Number(slot?.endMs);
      const ed = Number.isFinite(eMs) && eMs > 0 ? new Date(eMs) : new Date(sMs + 3600_000);
      const hh = `${pad2(sd.getHours())}:${pad2(sd.getMinutes())}`;
      const endHh = `${pad2(ed.getHours())}:${pad2(ed.getMinutes())}`;
      const sep = loc === 'en-US' ? ', ' : ' ';
      return `${datePart}${sep}${hh} - ${endHh}`;
    }

    const wday = formatShortWeekdayName(sd.getDay(), loc);
    return `${datePart} (${wday})`;
  }

  const rawFull = String(slot?.fullLabel || '').trim();
  const rawShort = String(slot?.label || '').trim();
  if (!isZhCn && rawFull && /[\u4e00-\u9fff]/.test(rawFull)) {
    return rawShort || rawFull;
  }
  return rawFull || rawShort;
}

export function formatUsd(amount, { precise = false } = {}) {
  if (amount == null || !Number.isFinite(Number(amount))) return t('fmt.pending');
  const val = Number(amount || 0);
  if (precise) {
    if (val > 0 && val < 0.001) return '<$0.001';
    return val >= 1 ? `$${val.toFixed(2)}` : `$${val.toFixed(3)}`;
  }
  return `$${val.toFixed(2)}`;
}

function formatExactResetDate(targetDate, locale) {
  const pad = (n) => String(n).padStart(2, '0');
  const monthIdx = targetDate.getMonth();
  const monthNum = monthIdx + 1;
  const dayNum = targetDate.getDate();
  if (locale === 'zh-CN' || locale === 'zh-TW' || locale === 'ja-JP' || locale === 'ko-KR') {
    return `${pad(monthNum)}/${pad(dayNum)}`;
  }
  if (locale === 'en-US') {
    return `${formatShortMonthName(monthIdx, locale)} ${dayNum}`;
  }
  if (locale === 'ru-RU') {
    return `${dayNum} ${formatShortMonthName(monthIdx, locale)}`;
  }
  if (locale === 'de-DE') {
    return `${pad(dayNum)}.${pad(monthNum)}.`;
  }
  return `${pad(dayNum)}/${pad(monthNum)}`;
}

export function formatCountdown(isoTime, nowMs = Date.now(), { format = 'relative', locale } = {}) {
  const explicitLocale = typeof locale === 'string' && locale.trim().length > 0;
  const resolvedLocale = explicitLocale ? resolveFormatterLocale(locale) : getEffectiveLocale();
  const tr = (key, params) =>
    explicitLocale ? tForLocale(resolvedLocale, key, params) : t(key, params);

  if (!isoTime) return tr('fmt.resetUnknown');
  const targetMs = Date.parse(isoTime);
  if (!Number.isFinite(targetMs) || targetMs <= 0) return tr('fmt.resetUnknown');
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return tr('fmt.resetSoon');

  if (format === 'exact') {
    const target = new Date(targetMs);
    const now = new Date(nowMs);
    const pad = (n) => String(n).padStart(2, '0');
    const time = `${pad(target.getHours())}:${pad(target.getMinutes())}`;
    const isSameDay =
      target.getFullYear() === now.getFullYear() &&
      target.getMonth() === now.getMonth() &&
      target.getDate() === now.getDate();
    if (isSameDay) {
      return tr('fmt.resetAtTime', { time });
    }
    return tr('fmt.resetAtDateTime', {
      date: formatExactResetDate(target, resolvedLocale),
      time,
    });
  }

  if (diffMs < 60_000) return tr('fmt.resetUnder1m');

  const totalMinutes = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return tr('fmt.resetDaysHours', { d: days, h: hours });
  if (hours > 0) return tr('fmt.resetHoursMins', { h: hours, m: minutes });
  return tr('fmt.resetMins', { m: minutes });
}

export function formatAlternateResetTime(isoTime, currentFormat = 'relative', nowMs = Date.now(), locale) {
  if (!isoTime) return '';
  const targetMs = Date.parse(isoTime);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return '';
  return formatCountdown(isoTime, nowMs, {
    format: currentFormat === 'exact' ? 'relative' : 'exact',
    locale,
  });
}

export function formatCompactDateTime(ms) {
  if (!ms || !Number.isFinite(ms)) return t('fmt.selectTime');
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatElapsedSec(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) {
    return `${m}m ${String(remS).padStart(2, '0')}s`;
  }
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

/**
 * 将毫秒时长格式化为紧凑的跨语言可读间隔（如 `<1m`、`28m`、`3h 15m`、`2d 10h`），
 * 供配额速率预测与提前耗尽时长提示复用。
 *
 * @param {number} durationMs
 * @returns {string}
 */
export function formatCompactDurationMs(durationMs) {
  const ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms <= 0) return '<1m';
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 1) return '<1m';
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

/**
 * 格式化后端配额池展示名称，将默认兜底的 `'未知'` / `'Unknown'` 本地化为当前语言文本，
 * 保留真实配额池名（如 `'Gemini'`、`'Claude & GPT'`、`'Gemini 4 Argon'`）不变。
 *
 * @param {string|null|undefined} rawLabel
 * @param {{ fallback?: string, locale?: string }} [options]
 * @returns {string}
 */
export function formatQuotaPoolLabel(rawLabel, { fallback = '', locale } = {}) {
  const text = String(rawLabel || '').trim();
  const explicitLocale = typeof locale === 'string' && locale.trim().length > 0;
  const resolvedLocale = explicitLocale
    ? resolveFormatterLocale(locale)
    : getEffectiveLocale();
  const unknownText = explicitLocale
    ? tForLocale(resolvedLocale, 'fmt.unknownPool')
    : t('fmt.unknownPool');
  if (!text) return fallback || unknownText;
  if (text === '未知' || text.toLowerCase() === 'unknown') return unknownText;
  return text;
}
