/**
 * @fileoverview 前后端与 CLI 共用的偏好设置枚举常量、默认值与无状态纯函数归一化规则。
 */

export const SUPPORTED_LOCALE_ENTRIES = Object.freeze([
  Object.freeze({
    locale: 'zh-CN',
    nativeName: '简体中文',
    prefixes: Object.freeze(['zh']),
  }),
  Object.freeze({
    locale: 'zh-TW',
    nativeName: '繁體中文',
    exactTags: Object.freeze(['zh-tw', 'zh-hk', 'zh-mo']),
    prefixes: Object.freeze(['zh-hant']),
  }),
  Object.freeze({
    locale: 'en-US',
    nativeName: 'English',
    prefixes: Object.freeze(['en']),
  }),
  Object.freeze({
    locale: 'ja-JP',
    nativeName: '日本語',
    prefixes: Object.freeze(['ja']),
  }),
  Object.freeze({
    locale: 'ko-KR',
    nativeName: '한국어',
    prefixes: Object.freeze(['ko']),
  }),
  Object.freeze({
    locale: 'de-DE',
    nativeName: 'Deutsch',
    prefixes: Object.freeze(['de']),
  }),
  Object.freeze({
    locale: 'fr-FR',
    nativeName: 'Français',
    prefixes: Object.freeze(['fr']),
  }),
  Object.freeze({
    locale: 'vi-VN',
    nativeName: 'Tiếng Việt',
    prefixes: Object.freeze(['vi']),
  }),
  Object.freeze({
    locale: 'ru-RU',
    nativeName: 'Русский',
    prefixes: Object.freeze(['ru']),
  }),
  Object.freeze({
    locale: 'it-IT',
    nativeName: 'Italiano',
    prefixes: Object.freeze(['it']),
  }),
]);

export const SUPPORTED_LOCALES = Object.freeze(
  SUPPORTED_LOCALE_ENTRIES.map((entry) => entry.locale)
);
export const SUPPORTED_LANGUAGES = Object.freeze(['auto', ...SUPPORTED_LOCALES]);

const LOCALE_EXACT_TAG_MAP = new Map();
const LOCALE_PREFIX_MATCHERS = [];
for (const entry of SUPPORTED_LOCALE_ENTRIES) {
  LOCALE_EXACT_TAG_MAP.set(entry.locale.toLowerCase(), entry.locale);
  if (Array.isArray(entry.exactTags)) {
    for (const tag of entry.exactTags) {
      LOCALE_EXACT_TAG_MAP.set(String(tag).toLowerCase(), entry.locale);
    }
  }
  if (Array.isArray(entry.prefixes)) {
    for (const prefix of entry.prefixes) {
      LOCALE_PREFIX_MATCHERS.push({
        prefix: String(prefix).toLowerCase(),
        locale: entry.locale,
      });
    }
  }
}
// Match more specific subtags (e.g. `zh-hant`) before broader language prefixes (`zh`)
LOCALE_PREFIX_MATCHERS.sort((a, b) => b.prefix.length - a.prefix.length);

export const THEME_ACCENT_KEYS = Object.freeze([
  'host',
  'blue',
  'emerald',
  'amber',
  'violet',
  'cyan',
  'rose',
]);

export const FONT_SCALE_KEYS = Object.freeze(['sm', 'md', 'lg', 'xl']);

export const TOKEN_UNIT_MODES = Object.freeze(['compact', 'cjk', 'auto']);
export const DEFAULT_TOKEN_UNIT_MODE = 'compact';

export const TOPBAR_SLOT_KEYS = Object.freeze([
  'context',
  'tps',
  'stream_tps',
  'ttft',
  'avg_tps',
  'cost',
  'session_cost',
  'cache_hit',
  'cache_ttl',
  'session_tokens',
  'quota_auto',
  'quota_current',
  'gemini_quota',
  'claude_quota',
  'argon_weekly',
  'gemini_5h',
  'gemini_weekly',
  'claude_5h',
  'claude_weekly',
]);

export const DEFAULT_TOPBAR_SLOTS = Object.freeze(['tps', 'ttft', 'context']);
export const MIN_TOPBAR_SLOTS = 1;
export const MAX_TOPBAR_SLOTS = 5;

export const DEFAULT_CLI_STATUSLINE_SLOTS = Object.freeze([
  'tps',
  'ttft',
  'session_cost',
  'quota_auto',
  'context',
]);
export const MIN_CLI_STATUSLINE_SLOTS = 1;
export const MAX_CLI_STATUSLINE_SLOTS = 6;
export const CLI_STATUSLINE_PRESETS = Object.freeze({
  compact: Object.freeze(['tps', 'ttft', 'context']),
  balanced: DEFAULT_CLI_STATUSLINE_SLOTS,
  full: Object.freeze(['tps', 'ttft', 'cache_hit', 'session_cost', 'quota_auto', 'context']),
});

export const OVERVIEW_MODULE_KEYS = Object.freeze([
  'metrics',
  'context',
  'quotas',
  'live_tasks',
]);

export const DEFAULT_OVERVIEW_MODULES = Object.freeze([
  'metrics',
  'context',
  'quotas',
  'live_tasks',
]);

export const DEFAULT_HOVER_MODULES = Object.freeze(['metrics', 'context', 'quotas']);

export const METRIC_CARD_STYLES = Object.freeze(['medium', 'hybrid', 'large']);
export const HOVER_METRIC_STYLES = METRIC_CARD_STYLES;
export const DEFAULT_OVERVIEW_METRIC_STYLE = 'medium';
export const DEFAULT_HOVER_METRIC_STYLE = 'medium';
export const DEFAULT_HOVER_SYNC_OVERVIEW_METRICS = false;
export const MAX_LARGE_METRIC_SLOTS = 3;
export const METRIC_GRID_COLS = 12;
export const METRIC_GRID_ROWS = Object.freeze([1, 2]);
export const DEFAULT_METRIC_ROWS = 1;
export const DEFAULT_OVERVIEW_METRIC_ROWS = DEFAULT_METRIC_ROWS;
export const DEFAULT_HOVER_METRIC_ROWS = DEFAULT_METRIC_ROWS;
export const METRIC_CARD_SIZES = Object.freeze(['sm', 'third', 'wide', 'narrow', 'tall']);
export const DEFAULT_OVERVIEW_METRIC_SIZES = Object.freeze({});
export const DEFAULT_HOVER_METRIC_SIZES = Object.freeze({});
export const METRIC_TEXT_MODES = Object.freeze(['both', 'title', 'sub', 'none']);
export const DEFAULT_METRIC_TEXT_MODE = 'title';
export const DEFAULT_OVERVIEW_METRIC_TEXT_MODE = DEFAULT_METRIC_TEXT_MODE;
export const DEFAULT_HOVER_METRIC_TEXT_MODE = DEFAULT_METRIC_TEXT_MODE;
export const MAX_OVERVIEW_METRICS = 8;

export const OVERVIEW_METRIC_KEYS = Object.freeze([
  'tps',
  'stream_tps',
  'ttft',
  'avg_tps',
  'step_cost',
  'session_cost',
  'cache_hit',
  'session_tokens',
  'context_usage',
  'quota_tightest',
]);

export const DEFAULT_OVERVIEW_METRICS = Object.freeze([
  'tps',
  'ttft',
  'avg_tps',
  'step_cost',
]);
export const DEFAULT_HOVER_METRICS = DEFAULT_OVERVIEW_METRICS;

export const STEP_TABLE_COLUMN_KEYS = Object.freeze([
  'step',
  'time',
  'model',
  'tps',
  'stream_tps',
  'ttft',
  'duration',
  'tokens_combo',
  'tokens_io_cache',
  'tokens_custom',
  'input_tokens',
  'cache_tokens',
  'output_tokens',
  'cache',
  'cost',
]);

export const DEFAULT_STEP_TABLE_COLUMNS = Object.freeze([
  'step',
  'model',
  'tps',
  'ttft',
  'tokens_combo',
  'cache',
  'cost',
]);

export const DEFAULT_STEP_TOKEN_COMBO_FORMAT = 'context:in:cache';

export const STEP_TOKEN_SEGMENT_ALIASES = Object.freeze({
  context: 'context',
  ctx: 'context',
  '上下文': 'context',
  in: 'in',
  new: 'in',
  input: 'in',
  '输入': 'in',
  '新输入': 'in',
  out: 'out',
  output: 'out',
  '输出': 'out',
  '总输出': 'out',
  cache: 'cache',
  cached: 'cache',
  cache_read: 'cache',
  cacheread: 'cache',
  '缓存': 'cache',
  '缓存读': 'cache',
  think: 'think',
  thinking: 'think',
  '思考': 'think',
  reply: 'reply',
  body: 'reply',
  resp: 'reply',
  response: 'reply',
  text: 'reply',
  '正文': 'reply',
  '回复': 'reply',
  total: 'total',
  all: 'total',
  sum: 'total',
  '总计': 'total',
  '总token': 'total',
});

export const POPOVER_WIDTH_MODES = Object.freeze(['auto', 'custom']);
export const MIN_POPOVER_WIDTH = 440;
export const MAX_POPOVER_WIDTH = 1080;
export const DEFAULT_POPOVER_WIDTH = 580;

/**
 * 将任意 BCP-47 / POSIX 语言标签映射到 `SUPPORTED_LOCALES` 中的受支持界面 Locale。
 *
 * @param {unknown} rawTag
 * @param {string} [fallback='en-US']
 * @returns {string}
 */
export function resolveLocaleFromLanguageTag(rawTag, fallback = 'en-US') {
  const clean = String(rawTag ?? '')
    .trim()
    .replace(/_/g, '-')
    .replace(/\..*$/, '')
    .toLowerCase();
  if (!clean || clean === 'c' || clean === 'posix') return fallback;
  const exact = LOCALE_EXACT_TAG_MAP.get(clean);
  if (exact) return exact;
  for (let i = 0; i < LOCALE_PREFIX_MATCHERS.length; i += 1) {
    const { prefix, locale } = LOCALE_PREFIX_MATCHERS[i];
    if (clean === prefix || clean.startsWith(`${prefix}-`)) {
      return locale;
    }
  }
  return fallback;
}

/**
 * 归一化界面语言枚举（默认 `'auto'`，或 `SUPPORTED_LOCALES` 中任一受支持语言）。
 *
 * @param {unknown} lang
 * @returns {string}
 */
export function normalizeLanguageSetting(lang) {
  const raw = String(lang ?? '').trim();
  if (!raw) return 'auto';
  const lower = raw.toLowerCase().replace(/_/g, '-');
  if (lower === 'auto' || lower === 'system') return 'auto';
  const resolved = resolveLocaleFromLanguageTag(lower, /** @type {any} */ (''));
  return resolved || 'auto';
}

/**
 * 归一化主题强调色预设键（默认 `'host'` 跟随宿主原生主题）。
 *
 * @param {unknown} accent
 * @returns {'host'|'blue'|'emerald'|'amber'|'violet'|'cyan'|'rose'}
 */
export function normalizeThemeAccent(accent) {
  const clean = String(accent ?? '').trim().toLowerCase();
  return THEME_ACCENT_KEYS.includes(clean) ? /** @type {any} */ (clean) : 'host';
}

/**
 * 归一化面板字号档位（默认 `'md'` 标准 100%）。
 *
 * @param {unknown} scale
 * @returns {'sm'|'md'|'lg'|'xl'}
 */
export function normalizeFontScale(scale) {
  const clean = String(scale ?? '').trim().toLowerCase();
  return FONT_SCALE_KEYS.includes(clean) ? /** @type {any} */ (clean) : 'md';
}

/**
 * 归一化 Token 用量单位模式（默认 `'compact'` 国际简写 k/M/B；支持 `'cjk'` 万/亿 与 `'auto'` 跟随界面语言）。
 *
 * @param {unknown} mode
 * @returns {'compact'|'cjk'|'auto'}
 */
export function normalizeTokenUnitMode(mode) {
  const clean = String(mode ?? '').trim().toLowerCase();
  if (clean === 'cjk' || clean === 'zh' || clean === 'cn' || clean === 'wanyi' || clean === 'wan_yi') {
    return 'cjk';
  }
  if (clean === 'auto' || clean === 'system' || clean === 'locale') {
    return 'auto';
  }
  if (clean === 'compact' || clean === 'en' || clean === 'intl' || clean === 'kmb' || clean === 'short') {
    return 'compact';
  }
  return DEFAULT_TOKEN_UNIT_MODE;
}

export const MODEL_DISPLAY_MODES = Object.freeze([
  'label',
  'upstream',
  'upstream_compact',
]);
export const MODEL_PLACEHOLDER_CODE_MODES = Object.freeze(['off', 'append', 'only']);
export const DEFAULT_MODEL_PLACEHOLDER_CODE_MODE = 'off';

/**
 * 归一化模型名称展示模式（`'label'` | `'upstream'`，兼容历史 `'short'` -> `'label'`、`'upstream_compact'` 与 `showUpstreamModel`）。
 *
 * @param {unknown} mode
 * @param {unknown} [legacyShowUpstream]
 * @returns {'label'|'upstream'|'upstream_compact'}
 */
export function normalizeModelDisplayMode(mode, legacyShowUpstream) {
  const m = String(mode ?? '').trim().toLowerCase();
  if (m === 'upstream' || m === 'raw' || m === 'full') return 'upstream';
  if (m === 'upstream_compact' || m === 'compact_upstream' || m === 'trimmed') {
    return 'upstream_compact';
  }
  if (m === 'label' || m === 'official' || m === 'name' || m === 'display' || m === 'short') {
    return 'label';
  }
  if (legacyShowUpstream === true) return 'upstream';
  return 'label';
}

/**
 * 归一化是否隐藏模型厂商前缀（默认 `false`；历史 `'upstream_compact'` 且未显式指定时自动视为 `true`）。
 *
 * @param {unknown} raw
 * @param {unknown} [rawMode]
 * @returns {boolean}
 */
export function normalizeModelHideVendorPrefix(raw, rawMode = undefined) {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'on') return true;
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
  }
  if (rawMode !== undefined && normalizeModelDisplayMode(rawMode) === 'upstream_compact') {
    return true;
  }
  return false;
}

/**
 * 归一化宿主原始模型编号（如 `M429`）展示模式（`'off'` | `'append'` | `'only'`，默认 `'off'`）。
 *
 * @param {unknown} raw
 * @returns {'off'|'append'|'only'}
 */
export function normalizeModelPlaceholderCodeMode(raw) {
  if (raw === true) return 'append';
  const m = String(raw ?? '').trim().toLowerCase();
  if (m === 'only' || m === 'code_only' || m === 'id_only') return 'only';
  if (m === 'append' || m === 'short' || m === 'code' || m === 'show' || m === 'true' || m === 'on') {
    return 'append';
  }
  return DEFAULT_MODEL_PLACEHOLDER_CODE_MODE;
}

/**
 * 归一化是否隐藏模型推理档位后缀（如 `(High)` / `-high` / `(Thinking)`，默认 `false`）。
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function normalizeModelHideEffortSuffix(raw) {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    return lower === 'true' || lower === '1' || lower === 'on';
  }
  return false;
}

/**
 * 统一解析生效的模型标识显示组合参数（兼容旧布尔 `showUpstreamModel` 与历史 `'upstream_compact'`）。
 *
 * @param {object|boolean|null|undefined} settings
 */
export function resolveEffectiveModelDisplaySettings(settings) {
  if (typeof settings === 'boolean') {
    return {
      modelDisplayMode: settings ? 'upstream' : 'label',
      baseMode: settings ? 'upstream' : 'label',
      showUpstreamModel: settings,
      modelHideVendorPrefix: false,
      modelPlaceholderCodeMode: DEFAULT_MODEL_PLACEHOLDER_CODE_MODE,
      modelHideEffortSuffix: false,
    };
  }
  const s = settings && typeof settings === 'object' ? settings : {};
  const modelDisplayMode = normalizeModelDisplayMode(s.modelDisplayMode, s.showUpstreamModel);
  const isLegacyCompact = modelDisplayMode === 'upstream_compact';
  const baseMode = isLegacyCompact ? 'upstream' : modelDisplayMode;
  const modelHideVendorPrefix = normalizeModelHideVendorPrefix(
    s.modelHideVendorPrefix,
    modelDisplayMode
  );
  const modelPlaceholderCodeMode = normalizeModelPlaceholderCodeMode(s.modelPlaceholderCodeMode);
  const modelHideEffortSuffix = normalizeModelHideEffortSuffix(s.modelHideEffortSuffix);
  return {
    modelDisplayMode,
    baseMode,
    showUpstreamModel: baseMode === 'upstream',
    modelHideVendorPrefix,
    modelPlaceholderCodeMode,
    modelHideEffortSuffix,
  };
}

/**
 * 构建模型标识显示配置的稳定缓存签名，供表格、图表、汇总视图与对账器复用。
 *
 * @param {object|boolean|null|undefined} settings
 * @returns {string}
 */
export function buildModelDisplaySettingsSig(settings) {
  const eff = resolveEffectiveModelDisplaySettings(settings);
  return `${eff.baseMode}:${eff.modelHideVendorPrefix ? 1 : 0}:${eff.modelPlaceholderCodeMode}:${eff.modelHideEffortSuffix ? 1 : 0}`;
}

/**
 * 归一化悬浮主面板宽度模式（`'auto'` | `'custom'`，默认 `'auto'`）。
 *
 * @param {unknown} mode
 * @returns {'auto'|'custom'}
 */
export function normalizePopoverWidthMode(mode) {
  const m = String(mode ?? '').trim().toLowerCase();
  return m === 'custom' || m === 'fixed' ? 'custom' : 'auto';
}

/**
 * 归一化悬浮主面板自定义宽度像素值（范围 `440..1080`，默认 `580`）。
 *
 * @param {unknown} width
 * @returns {number}
 */
export function normalizePopoverWidth(width) {
  const num = Number(width);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_POPOVER_WIDTH;
  return Math.max(MIN_POPOVER_WIDTH, Math.min(MAX_POPOVER_WIDTH, Math.round(num)));
}

/**
 * 解析步骤表自定义 Token 组合表达式，支持 `:`、`/`、`,`、`|` 分隔与中英文别名（1~4 项不重复）。
 *
 * @param {unknown} raw
 * @returns {Array<'context'|'in'|'out'|'cache'|'think'|'reply'|'total'>}
 */
export function parseStepTokenComboSegments(raw) {
  const str = String(raw ?? '').trim();
  const out = [];
  const seen = new Set();
  if (str) {
    for (const part of str.split(/[:/,|]+/)) {
      const key = part.trim().toLowerCase();
      if (!key) continue;
      const mapped = Object.prototype.hasOwnProperty.call(STEP_TOKEN_SEGMENT_ALIASES, key)
        ? STEP_TOKEN_SEGMENT_ALIASES[key]
        : null;
      if (!mapped || seen.has(mapped)) continue;
      seen.add(mapped);
      out.push(/** @type {any} */ (mapped));
      if (out.length >= 4) break;
    }
  }
  return out.length > 0 ? out : ['context', 'in', 'cache'];
}

/**
 * 归一化步骤表自定义 Token 组合格式字符串（如 `'context:new:cache'` -> `'context:in:cache'`）。
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeStepTokenComboFormat(raw) {
  return parseStepTokenComboSegments(raw).join(':');
}

/**
 * 归一化插件更新策略枚举（兼容历史 `autoUpdatePlugin` 布尔开关，默认 `'manual'`）。
 *
 * @param {unknown} mode
 * @param {unknown} [legacyAutoUpdate]
 * @returns {'off'|'manual'|'auto'}
 */
export function normalizePluginUpdateMode(mode, legacyAutoUpdate) {
  const m = String(mode ?? '').trim().toLowerCase();
  if (m === 'off' || m === 'manual' || m === 'auto') return m;
  if (legacyAutoUpdate === true) return 'auto';
  return 'manual';
}

/**
 * 归一化面板挂载方式枚举（`'dual'` | `'composer'` | `'sidebar'`），兼容历史 `enableWindowOverlay`。
 *
 * @param {unknown} mode
 * @param {unknown} [legacyEnableOverlay]
 * @returns {'dual'|'composer'|'sidebar'}
 */
export function normalizeWindowMountMode(mode, legacyEnableOverlay) {
  const m = String(mode ?? '').trim().toLowerCase();
  if (m === 'composer' || m === 'input') return 'composer';
  if (m === 'sidebar' || m === 'sidebar_only' || m === 'off') return 'sidebar';
  if (m === 'dual' || m === 'topbar') return 'dual';
  if (legacyEnableOverlay === false) return 'sidebar';
  return 'dual';
}

export const VSCODE_MOUNT_MODES = Object.freeze(['composer', 'dual']);
export const DEFAULT_VSCODE_MOUNT_MODE = 'composer';

/**
 * 归一化标准 VS Code / VS Code Insiders 宿主挂载方式（默认 `'composer'` 输入框，可选 `'dual'` 顶部栏，严格拒绝 `'sidebar'`）。
 *
 * @param {unknown} mode
 * @returns {'composer'|'dual'}
 */
export function normalizeVsCodeMountMode(mode) {
  const m = String(mode ?? '').trim().toLowerCase();
  if (m === 'dual' || m === 'topbar') return 'dual';
  return 'composer';
}

/**
 * 归一化每周额度统计模式枚举（`'official'` | `'custom_tokens'` | `'custom_cost'`）。
 *
 * @param {unknown} mode
 * @returns {'official'|'custom_tokens'|'custom_cost'}
 */
export function normalizeWeeklyLimitMode(mode) {
  const m = String(mode || '').trim().toLowerCase();
  if (m === 'custom_tokens' || m === 'tokens') return 'custom_tokens';
  if (m === 'custom_cost' || m === 'cost') return 'custom_cost';
  return 'official';
}

/**
 * 归一化顶栏/输入框胶囊槽位数组（1~5 项动态自添加，默认 3 项，自动清洗历史 `'none'` 与重复项）。
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeTopbarCapsuleSlots(raw) {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_TOPBAR_SLOTS];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const val = String(item ?? '').trim();
    if (!val || val === 'none') continue;
    const mapped = val === 'step_cost' ? 'cost' : val;
    if (!TOPBAR_SLOT_KEYS.includes(mapped) || seen.has(mapped)) continue;
    seen.add(mapped);
    out.push(mapped);
    if (out.length >= MAX_TOPBAR_SLOTS) break;
  }
  if (out.length < MIN_TOPBAR_SLOTS) {
    return ['context'];
  }
  return out;
}

/**
 * 归一化 CLI 底部状态栏独立槽位配置（`null` 表示自动跟随宽屏默认或自定义顶栏槽位；
 * 支持预设名 `compact` / `balanced` / `full`、逗号分隔列表或数组，保留 1~6 个去重合法槽位）。
 *
 * @param {unknown} raw
 * @returns {string[]|null}
 */
export function normalizeCliStatusLineSlots(raw) {
  if (raw === undefined || raw === null) return null;
  let items = null;
  if (typeof raw === 'string') {
    const clean = raw.trim();
    const lower = clean.toLowerCase();
    if (!clean || lower === 'auto' || lower === 'default') {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(CLI_STATUSLINE_PRESETS, lower)) {
      return [...CLI_STATUSLINE_PRESETS[lower]];
    }
    items = clean.split(/[\s,|:]+/);
  } else if (Array.isArray(raw)) {
    items = raw;
  } else {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const val = String(item ?? '').trim();
    if (!val || val === 'none') continue;
    const mapped = val === 'step_cost' ? 'cost' : val;
    if (!TOPBAR_SLOT_KEYS.includes(mapped) || seen.has(mapped)) continue;
    seen.add(mapped);
    out.push(mapped);
    if (out.length >= MAX_CLI_STATUSLINE_SLOTS) break;
  }
  return out.length >= MIN_CLI_STATUSLINE_SLOTS ? out : null;
}

/**
 * 解析当前生效的 CLI 底栏槽位列表：
 * 1. 若用户显式设置了 `cliStatusLineSlots`，优先使用；
 * 2. 若用户自定义了非默认 `topbarCapsuleSlots`，沿用其自定义顺序保持兼容；
 * 3. 否则采用面向宽终端的 5 槽默认组合（速度 / 首字 / 费用 / 配额 / 上下文）。
 *
 * @param {object|null|undefined} settings
 * @returns {string[]}
 */
export function resolveEffectiveCliStatusLineSlots(settings) {
  const customCli = normalizeCliStatusLineSlots(settings?.cliStatusLineSlots);
  if (customCli && customCli.length > 0) {
    return customCli;
  }
  const topbar = normalizeTopbarCapsuleSlots(settings?.topbarCapsuleSlots);
  const isDefaultTopbar =
    topbar.length === DEFAULT_TOPBAR_SLOTS.length &&
    topbar.every((k, i) => k === DEFAULT_TOPBAR_SLOTS[i]);
  if (!isDefaultTopbar) {
    return topbar;
  }
  return [...DEFAULT_CLI_STATUSLINE_SLOTS];
}

/**
 * 归一化实时监控指标矩阵的槽位与顺序（1~8 项，默认 4 项）。
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeOverviewMetrics(raw) {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_OVERVIEW_METRICS];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const rawVal = String(item ?? '').trim();
    const val = rawVal === 'cost' ? 'step_cost' : rawVal;
    if (!OVERVIEW_METRIC_KEYS.includes(val) || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
    if (out.length >= MAX_OVERVIEW_METRICS) break;
  }
  return out.length > 0 ? out : ['tps'];
}

/**
 * 归一化实时监控视图展示的模块及上下顺序（1~4 项，默认 4 项全开）。
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeOverviewModules(raw) {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_OVERVIEW_MODULES];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const val = String(item ?? '').trim();
    if (!OVERVIEW_MODULE_KEYS.includes(val) || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
    if (out.length >= OVERVIEW_MODULE_KEYS.length) break;
  }
  return out.length > 0 ? out : ['metrics'];
}

/**
 * 归一化鼠标悬停速览窗展示的模块及上下顺序（0~4 项，默认 3 项；显式空数组 `[]` 表示禁用悬停弹窗）。
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeHoverModules(raw) {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_HOVER_MODULES];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const val = String(item ?? '').trim();
    if (!OVERVIEW_MODULE_KEYS.includes(val) || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
    if (out.length >= OVERVIEW_MODULE_KEYS.length) break;
  }
  return out;
}

/**
 * 归一化实时指标卡片展示尺寸（兼容旧版 `'medium'` / `'hybrid'` / `'large'` 枚举）。
 *
 * @param {unknown} raw
 * @returns {'medium'|'hybrid'|'large'}
 */
export function normalizeMetricCardStyle(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'large' || val === 'sparkline' || val === 'trend') return 'large';
  if (val === 'hybrid' || val === 'mixed' || val === 'mix') return 'hybrid';
  return 'medium';
}

export const normalizeOverviewMetricStyle = normalizeMetricCardStyle;
export const normalizeHoverMetricStyle = normalizeMetricCardStyle;

/**
 * 归一化实时指标网格层高档位（严格限定 `1` 层或 `2` 层，兼容旧版 `'hybrid'` 自动升级为 `2` 层）。
 *
 * @param {unknown} raw
 * @param {unknown} [legacyStyle]
 * @returns {1|2}
 */
export function normalizeMetricGridRows(raw, legacyStyle) {
  if (raw === 2 || raw === '2') return 2;
  if (raw === 1 || raw === '1') return 1;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === '2' || lower === 'two' || lower === 'double') return 2;
    if (lower === '1' || lower === 'one' || lower === 'single') return 1;
  }
  if (legacyStyle !== undefined && normalizeMetricCardStyle(legacyStyle) === 'hybrid') {
    return 2;
  }
  return DEFAULT_METRIC_ROWS;
}

export const normalizeOverviewMetricRows = normalizeMetricGridRows;
export const normalizeHoverMetricRows = normalizeMetricGridRows;

/**
 * 归一化单张实时指标卡片的 12 列 Bento 网格尺寸：
 * - `'sm'`（小 1×1，占 3/12 列）
 * - `'third'`（中 1/3 宽，占 4/12 列，每行 3 张）
 * - `'wide'`（宽 2×1，占 6/12 列，每行 2 张）
 * - `'narrow'`（竖 1×2，占 3/12 列 × 2 层）
 * - `'tall'`（大 2×2，占 6/12 列 × 2 层）
 *
 * @param {unknown} raw
 * @returns {'sm'|'third'|'wide'|'narrow'|'tall'}
 */
export function normalizeMetricCardSize(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'tall' || val === 'large' || val === 'lg' || val === '2x2' || val === 'hero') {
    return 'tall';
  }
  if (val === 'narrow' || val === 'col' || val === 'slim' || val === 'vertical' || val === '1x2') {
    return 'narrow';
  }
  if (val === 'wide' || val === '2x1' || val === 'trend' || val === 'half') {
    return 'wide';
  }
  if (
    val === 'third' ||
    val === 'md' ||
    val === 'medium_trend' ||
    val === '1/3' ||
    val === '3up' ||
    val === '1.33x1' ||
    val === '1.333x1' ||
    val === 'tri'
  ) {
    return 'third';
  }
  return 'sm';
}

/**
 * 归一化实时指标单卡尺寸映射表（仅持久化非 `'sm'` 项；兼容旧版 `large` / `hybrid` 样式自动派生）。
 *
 * @param {unknown} raw
 * @param {string[]} [metricsList]
 * @param {unknown} [legacyStyle]
 * @returns {Record<string, 'third'|'wide'|'narrow'|'tall'>}
 */
export function normalizeMetricCardSizes(raw, metricsList = null, legacyStyle = undefined) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const cleanKey = String(k ?? '').trim();
      const mappedKey = cleanKey === 'cost' ? 'step_cost' : cleanKey;
      if (!OVERVIEW_METRIC_KEYS.includes(mappedKey)) continue;
      const size = normalizeMetricCardSize(v);
      if (size !== 'sm') {
        out[mappedKey] = size;
      }
    }
    return out;
  }
  if (legacyStyle !== undefined) {
    const style = normalizeMetricCardStyle(legacyStyle);
    const list = Array.isArray(metricsList) && metricsList.length > 0
      ? metricsList
      : DEFAULT_OVERVIEW_METRICS;
    if (style === 'large') {
      const out = {};
      for (const key of list) {
        if (OVERVIEW_METRIC_KEYS.includes(key)) out[key] = 'third';
      }
      return out;
    }
    if (style === 'hybrid' && list[0] && OVERVIEW_METRIC_KEYS.includes(list[0])) {
      const out = { [list[0]]: 'tall' };
      if (list.length === 3) {
        if (list[1] && OVERVIEW_METRIC_KEYS.includes(list[1])) out[list[1]] = 'wide';
        if (list[2] && OVERVIEW_METRIC_KEYS.includes(list[2])) out[list[2]] = 'wide';
      }
      return out;
    }
  }
  return {};
}

export const normalizeOverviewMetricSizes = normalizeMetricCardSizes;
export const normalizeHoverMetricSizes = normalizeMetricCardSizes;

/**
 * 归一化实时指标卡片辅助文字显示模式（`'both'` 都有 / `'title'` 仅标题 / `'sub'` 仅副标 / `'none'` 仅数值）。
 *
 * @param {unknown} raw
 * @returns {'both'|'title'|'sub'|'none'}
 */
export function normalizeMetricTextMode(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'both' || val === 'all' || val === 'full') {
    return 'both';
  }
  if (val === 'title' || val === 'title_only' || val === 'label' || val === 'label_only') {
    return 'title';
  }
  if (val === 'sub' || val === 'sub_only' || val === 'subtitle' || val === 'meta') {
    return 'sub';
  }
  if (val === 'none' || val === 'minimal' || val === 'value' || val === 'value_only') {
    return 'none';
  }
  return DEFAULT_METRIC_TEXT_MODE;
}

export const normalizeOverviewMetricTextMode = normalizeMetricTextMode;
export const normalizeHoverMetricTextMode = normalizeMetricTextMode;

/**
 * 根据层数与单卡尺寸表反推兼容旧版的 `metricStyle` 摘要值（`'medium'` | `'hybrid'` | `'large'`）。
 *
 * @param {number} rows
 * @param {string[]} metrics
 * @param {Record<string, string>} sizesMap
 * @returns {'medium'|'hybrid'|'large'}
 */
export function deriveMetricCardStyleFromLayout(rows, metrics, sizesMap) {
  const safeRows = normalizeMetricGridRows(rows);
  const list = Array.isArray(metrics) ? metrics : [];
  if (safeRows === 1 && list.length > 0) {
    const effSizes = list.map((key) => {
      const s = normalizeMetricCardSize(sizesMap?.[key]);
      if (s === 'tall') return 'wide';
      if (s === 'narrow') return 'sm';
      return s;
    });
    if (effSizes.every((s) => s === 'sm')) return 'medium';
    const checkLen = Math.min(MAX_LARGE_METRIC_SLOTS, effSizes.length);
    if (effSizes.slice(0, checkLen).every((s) => s === 'third' || s === 'wide')) return 'large';
  }
  return 'hybrid';
}

function getMetricCardColSpan(effSize) {
  if (effSize === 'wide' || effSize === 'tall') return 6;
  if (effSize === 'third') return 4;
  return 3;
}

function pushMetricGhostRunsForRow(occRow, rowNumber, out) {
  let c = 0;
  while (c < METRIC_GRID_COLS) {
    if (occRow[c]) {
      c += 1;
      continue;
    }
    const start = c;
    while (c < METRIC_GRID_COLS && !occRow[c]) c += 1;
    let pos = start;
    let rem = c - start;
    const step = rem === 4 || rem === 8 ? 4 : 3;
    while (rem > 0) {
      const span = rem >= step ? step : rem;
      out.push({ colStart: pos + 1, colSpan: span, rowStart: rowNumber });
      pos += span;
      rem -= span;
    }
  }
}

/**
 * 将实时指标列表与单卡尺寸打包进 12 列 × (1 或 2) 层固定高度的 Bento 网格：
 * - 每张卡片严格按真实有效尺寸占格（`sm` 3/12、`third` 4/12、`wide` 6/12、`narrow` 3/12×2、`tall` 6/12×2），绝不偷偷变形；
 * - 1 层模式下 `tall` (2×2) 视觉降级为 `wide` (2×1)、`narrow` (1×2) 降级为 `sm` (1×1)，同时完整保留原始偏好；
 * - 2 层模式下支持上 3 张 `third` + 下 4 张 `sm`、两层 6 张 `third` 等自由组合；若前置单行卡占满第 1 行导致后续跨双层卡片（1×2 / 2×2）放不下，自动将前置卡片紧凑折入左侧列区腾出右侧整列；
 * - 编辑态 (`includeGhostCells: true`) 在未占用连续列段按 1/3 或 1/4 宽度合并渲染诚实虚线引导空槽。
 *
 * @param {{
 *   rows?: 1|2|number,
 *   metrics?: string[],
 *   sizes?: Record<string, string>,
 *   includeGhostCells?: boolean,
 * }} options
 */
export function packMetricBentoLayout({
  rows = DEFAULT_METRIC_ROWS,
  metrics = DEFAULT_OVERVIEW_METRICS,
  sizes = {},
  includeGhostCells = false,
} = {}) {
  const safeRows = normalizeMetricGridRows(rows);
  const list = normalizeOverviewMetrics(metrics);
  const sizesMap = normalizeMetricCardSizes(sizes);
  const resolveEffSize = (key) => {
    const rawSize = normalizeMetricCardSize(sizesMap[key]);
    if (safeRows === 1) {
      if (rawSize === 'tall') return 'wide';
      if (rawSize === 'narrow') return 'sm';
    }
    return rawSize;
  };

  const occ = Array.from({ length: safeRows }, () => Array(METRIC_GRID_COLS).fill(false));
  const placements = [];
  const overflowKeys = [];

  function tryRepackForTwoRowCard(existingPlacements, newWidth) {
    if (safeRows !== 2) return null;
    const leftLimit = METRIC_GRID_COLS - newWidth;
    if (leftLimit < 3) return null;
    const leftOcc = [Array(leftLimit).fill(false), Array(leftLimit).fill(false)];
    const coords = new Array(existingPlacements.length);

    // First preserve/place existing 2-row items inside [0 .. leftLimit - 1]
    for (let idx = 0; idx < existingPlacements.length; idx += 1) {
      const item = existingPlacements[idx];
      if (item.rowSpan !== 2) continue;
      const w = item.colSpan;
      if (w > leftLimit) return null;
      let fitCol = -1;
      const prefCol = item.colStart - 1;
      if (prefCol >= 0 && prefCol + w <= leftLimit) {
        let prefFree = true;
        for (let dc = 0; dc < w; dc += 1) {
          if (leftOcc[0][prefCol + dc] || leftOcc[1][prefCol + dc]) {
            prefFree = false;
            break;
          }
        }
        if (prefFree) fitCol = prefCol;
      }
      if (fitCol < 0) {
        for (let c = 0; c <= leftLimit - w; c += 1) {
          let free = true;
          for (let dc = 0; dc < w; dc += 1) {
            if (leftOcc[0][c + dc] || leftOcc[1][c + dc]) {
              free = false;
              break;
            }
          }
          if (free) {
            fitCol = c;
            break;
          }
        }
      }
      if (fitCol < 0) return null;
      for (let dc = 0; dc < w; dc += 1) {
        leftOcc[0][fitCol + dc] = true;
        leftOcc[1][fitCol + dc] = true;
      }
      coords[idx] = { colStart: fitCol + 1, rowStart: 1 };
    }

    // Then pack all existing 1-row items cleanly into remaining slots of [0 .. leftLimit - 1]
    for (let idx = 0; idx < existingPlacements.length; idx += 1) {
      const item = existingPlacements[idx];
      if (item.rowSpan !== 1) continue;
      const w = item.colSpan;
      if (w > leftLimit) return null;
      let fit = null;
      for (let r = 0; r < 2 && !fit; r += 1) {
        for (let c = 0; c <= leftLimit - w && !fit; c += 1) {
          let free = true;
          for (let dc = 0; dc < w; dc += 1) {
            if (leftOcc[r][c + dc]) {
              free = false;
              break;
            }
          }
          if (free) {
            for (let dc = 0; dc < w; dc += 1) {
              leftOcc[r][c + dc] = true;
            }
            fit = { colStart: c + 1, rowStart: r + 1 };
          }
        }
      }
      if (!fit) return null;
      coords[idx] = fit;
    }

    return { leftOcc, leftLimit, coords };
  }

  for (let i = 0; i < list.length; i += 1) {
    const key = list[i];
    const rawSize = normalizeMetricCardSize(sizesMap[key]);
    const effSize = resolveEffSize(key);
    const w = getMetricCardColSpan(effSize);
    const h = effSize === 'narrow' || effSize === 'tall' ? 2 : 1;
    let placed = false;

    for (let r = 0; r <= safeRows - h && !placed; r += 1) {
      for (let c = 0; c <= METRIC_GRID_COLS - w && !placed; c += 1) {
        let free = true;
        for (let dr = 0; dr < h && free; dr += 1) {
          for (let dc = 0; dc < w; dc += 1) {
            if (occ[r + dr][c + dc]) {
              free = false;
              break;
            }
          }
        }
        if (free) {
          for (let dr = 0; dr < h; dr += 1) {
            for (let dc = 0; dc < w; dc += 1) {
              occ[r + dr][c + dc] = true;
            }
          }
          placements.push({
            key,
            index: i,
            rawSize,
            size: effSize,
            isTrend: effSize !== 'sm',
            isThird: effSize === 'third',
            isWide: effSize === 'wide',
            isNarrow: effSize === 'narrow',
            isTall: effSize === 'tall',
            colStart: c + 1,
            colSpan: w,
            rowStart: r + 1,
            rowSpan: h,
          });
          placed = true;
        }
      }
    }

    // 2 层模式下，若前置单行卡占满第 1 行导致后续跨双层卡片（2×2 或 1×2）放不下，尝试将前置卡片紧凑折入左侧列区，把右侧整列让给跨双层卡片
    if (!placed && safeRows === 2 && h === 2) {
      const repacked = tryRepackForTwoRowCard(placements, w);
      if (repacked) {
        for (let r = 0; r < 2; r += 1) {
          for (let c = 0; c < METRIC_GRID_COLS; c += 1) {
            occ[r][c] = c < repacked.leftLimit ? repacked.leftOcc[r][c] : false;
          }
        }
        for (let k = 0; k < placements.length; k += 1) {
          placements[k].colStart = repacked.coords[k].colStart;
          placements[k].rowStart = repacked.coords[k].rowStart;
        }
        const targetCol = repacked.leftLimit;
        for (let dr = 0; dr < 2; dr += 1) {
          for (let dc = 0; dc < w; dc += 1) {
            occ[dr][targetCol + dc] = true;
          }
        }
        placements.push({
          key,
          index: i,
          rawSize,
          size: effSize,
          isTrend: true,
          isThird: false,
          isWide: false,
          isNarrow: effSize === 'narrow',
          isTall: effSize === 'tall',
          colStart: targetCol + 1,
          colSpan: w,
          rowStart: 1,
          rowSpan: 2,
        });
        placed = true;
      }
    }

    if (!placed) {
      overflowKeys.push(key);
    }
  }

  if (safeRows === 1) {
    const usedCols = placements.reduce((acc, item) => acc + item.colSpan, 0);
    const isUniformThirdRow = placements.length > 0 && placements.every((p) => p.size === 'third');
    const showRow1Ghosts = includeGhostCells && overflowKeys.length > 0 && usedCols < METRIC_GRID_COLS;
    const ghostCells = [];
    if (showRow1Ghosts) {
      pushMetricGhostRunsForRow(occ[0], 1, ghostCells);
    }
    return {
      rows: 1,
      effectiveRows: 1,
      gridCols: showRow1Ghosts ? METRIC_GRID_COLS : Math.max(1, Math.min(METRIC_GRID_COLS, usedCols)),
      displayCols: Math.max(1, Math.min(4, placements.length)),
      isThreeUpTrend: isUniformThirdRow,
      placements,
      overflowKeys,
      ghostCells,
    };
  }

  const row2HasAny = occ[1].some(Boolean);
  if (!row2HasAny && !includeGhostCells) {
    const usedCols = placements.reduce((acc, item) => acc + item.colSpan, 0);
    const isUniformThirdRow = placements.length > 0 && placements.every((p) => p.size === 'third');
    return {
      rows: 2,
      effectiveRows: 1,
      gridCols: Math.max(1, Math.min(METRIC_GRID_COLS, usedCols)),
      displayCols: Math.max(1, Math.min(4, placements.length)),
      isThreeUpTrend: isUniformThirdRow,
      placements,
      overflowKeys,
      ghostCells: [],
    };
  }

  const ghostCells = [];
  if (includeGhostCells) {
    pushMetricGhostRunsForRow(occ[0], 1, ghostCells);
    pushMetricGhostRunsForRow(occ[1], 2, ghostCells);
  }

  const allThird = placements.length > 0 && placements.every((p) => p.size === 'third');
  return {
    rows: 2,
    effectiveRows: 2,
    gridCols: METRIC_GRID_COLS,
    displayCols: allThird ? 3 : 4,
    isThreeUpTrend: false,
    placements,
    overflowKeys,
    ghostCells,
  };
}

/**
 * 归一化鼠标悬浮窗是否同步「实时监控」的实时指标层高、单卡尺寸与列表（默认开启）。
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function normalizeHoverSyncOverviewMetrics(raw) {
  return raw === true;
}

/**
 * 归一化鼠标悬浮窗独立实时指标列表及左右顺序（1~8 项，与 `overviewMetrics` 共用完整候选集）。
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeHoverMetrics(raw) {
  return normalizeOverviewMetrics(raw);
}

/**
 * 解析实时监控 (`overview`) 或鼠标悬浮窗 (`hover`) 当前生效的实时指标 Bento 布局配置：
 * - `hover` 且开启 `hoverSyncOverviewMetrics` 时直接复用 `overviewMetricRows` + `overviewMetricSizes` + `overviewMetrics`；
 * - 无损兼容仅有旧版 `overviewMetricStyle` / `hoverMetricStyle` 的历史配置。
 *
 * @param {'overview'|'hover'|string} mode
 * @param {Record<string, any>|null|undefined} [settings]
 * @param {{ includeGhostCells?: boolean }} [options]
 */
export function resolveEffectiveMetricMatrixConfig(
  mode,
  settings = {},
  { includeGhostCells = false } = {}
) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const isHover = mode === 'hover';
  const syncOverview = !isHover || normalizeHoverSyncOverviewMetrics(s.hoverSyncOverviewMetrics);
  const allMetrics = syncOverview
    ? normalizeOverviewMetrics(s.overviewMetrics)
    : normalizeHoverMetrics(s.hoverMetrics);
  const rawRows = syncOverview ? s.overviewMetricRows : s.hoverMetricRows;
  const rawSizes = syncOverview ? s.overviewMetricSizes : s.hoverMetricSizes;
  const rawStyle = syncOverview ? s.overviewMetricStyle : s.hoverMetricStyle;
  const rawTextMode = syncOverview ? s.overviewMetricTextMode : s.hoverMetricTextMode;
  const hasExplicitBento = rawRows !== undefined || rawSizes !== undefined;
  const rows = normalizeMetricGridRows(rawRows, hasExplicitBento ? undefined : rawStyle);
  const sizes = normalizeMetricCardSizes(
    rawSizes,
    allMetrics,
    hasExplicitBento ? undefined : rawStyle
  );
  const textMode = normalizeMetricTextMode(rawTextMode);
  const showTitle = textMode === 'both' || textMode === 'title';
  const showSub = textMode === 'both' || textMode === 'sub';
  const style = deriveMetricCardStyleFromLayout(rows, allMetrics, sizes);
  const layout = packMetricBentoLayout({
    rows,
    metrics: allMetrics,
    sizes,
    includeGhostCells,
  });
  const metrics = layout.placements.map((p) => p.key);
  const isLarge = style === 'large';
  const isHybrid = style === 'hybrid';
  return {
    syncOverview,
    rows,
    sizes,
    textMode,
    showTitle,
    showSub,
    style,
    isLarge,
    isHybrid,
    allMetrics,
    metrics,
    layout,
  };
}

/**
 * 归一化调用明细「按步查看」表格列配置与左右顺序（2~14 列，默认保留现有 7 列）。
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeStepTableColumns(raw) {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_STEP_TABLE_COLUMNS];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const val = String(item ?? '').trim();
    if (!STEP_TABLE_COLUMN_KEYS.includes(val) || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
    if (out.length >= STEP_TABLE_COLUMN_KEYS.length) break;
  }
  if (out.length < 2) {
    for (const fallbackCol of ['step', 'model', 'tps']) {
      if (!seen.has(fallbackCol)) {
        seen.add(fallbackCol);
        out.push(fallbackCol);
      }
      if (out.length >= 2) break;
    }
  }
  return out;
}

/**
 * 归一化独立 Web 服务自动托管端口（`0` 表示关闭自动拉起，合法监听端口范围 `1024..65535`）。
 *
 * @param {unknown} port
 * @returns {number}
 */
export function normalizeStandalonePort(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num <= 0) return 0;
  if (num >= 1024 && num <= 65535) return num;
  return 0;
}

/**
 * 现代化 UI 已作为唯一基准视觉方案（忽略历史 `false` 配置，恒返回 `true`）。
 *
 * @param {unknown} _val
 * @returns {boolean}
 */
export function normalizeModernUi(_val) {
  return true;
}

export const CONTEXT_AGENT_MODES = Object.freeze(['main', 'auto']);
export const DEFAULT_CONTEXT_AGENT_MODE = 'main';

export const TOPBAR_MULTI_SESSION_MODES = Object.freeze(['show', 'running_only', 'hide']);
export const DEFAULT_TOPBAR_MULTI_SESSION_MODE = 'show';

/**
 * 归一化顶栏/输入框实时运行会话入口展示模式（`'show'` | `'running_only'` | `'hide'`），
 * 兼容历史布尔开关 `showTopbarMultiSession`。
 *
 * @param {unknown} mode
 * @param {unknown} [legacyShowMulti]
 * @returns {'show'|'running_only'|'hide'}
 */
export function normalizeTopbarMultiSessionMode(mode, legacyShowMulti) {
  const m = String(mode ?? '').trim().toLowerCase();
  if (m === 'running_only' || m === 'running' || m === 'active_only' || m === 'when_running') {
    return 'running_only';
  }
  if (m === 'hide' || m === 'hidden' || m === 'off' || m === 'false') {
    return 'hide';
  }
  if (m === 'show' || m === 'always' || m === 'on' || m === 'true') {
    return 'show';
  }
  if (legacyShowMulti === false) {
    return 'hide';
  }
  return DEFAULT_TOPBAR_MULTI_SESSION_MODE;
}

/**
 * 根据实时运行会话展示模式与当前运行中会话数量，判断入口按钮是否应当显示。
 *
 * @param {unknown} mode
 * @param {number} [runningCount=0]
 * @param {unknown} [legacyShowMulti]
 * @returns {boolean}
 */
export function isTopbarMultiSessionVisible(mode, runningCount = 0, legacyShowMulti = undefined) {
  const normalized = normalizeTopbarMultiSessionMode(mode, legacyShowMulti);
  if (normalized === 'hide') return false;
  if (normalized === 'running_only') return Number(runningCount) > 0;
  return true;
}

export const QUOTA_DISPLAY_MODES = Object.freeze(['used', 'remaining']);
export const DEFAULT_QUOTA_DISPLAY_MODE = 'used';

/**
 * 归一化可用额度进度条与百分比显示口径（默认 `'used'` 显示已用，可选 `'remaining'` 显示剩余）。
 *
 * @param {unknown} raw
 * @returns {'used'|'remaining'}
 */
export function normalizeQuotaDisplayMode(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return val === 'remaining' ? 'remaining' : 'used';
}

export const QUOTA_RESET_TIME_FORMATS = Object.freeze(['relative', 'exact']);
export const DEFAULT_QUOTA_RESET_TIME_FORMAT = 'relative';

/**
 * 归一化配额重置时间显示格式（默认 `'relative'` 显示相对倒计时，可选 `'exact'` 显示本地具体时刻）。
 *
 * @param {unknown} raw
 * @returns {'relative'|'exact'}
 */
export function normalizeQuotaResetTimeFormat(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return val === 'exact' ? 'exact' : 'relative';
}

export const QUOTA_PACE_MARKER_MODES = Object.freeze(['off', 'overpace', 'weekly', 'all']);
export const DEFAULT_QUOTA_PACE_MARKER = 'off';

/**
 * 归一化可用额度进度条上的匀速参考线与超速预警范围：
 * - `'off'`：关闭（默认）
 * - `'overpace'`：仅在按当前速率预计早于重置耗尽时显示刻线
 * - `'weekly'`：仅在每周配额条上显示
 * - `'all'`：5h 与每周配额条均显示
 * 兼容布尔旧值（`true` -> `'all'`，`false` -> `'off'`）。
 *
 * @param {unknown} raw
 * @returns {'off'|'overpace'|'weekly'|'all'}
 */
export function normalizeQuotaPaceMarker(raw) {
  if (raw === true) return 'all';
  if (raw === false || raw === null || raw === undefined) return DEFAULT_QUOTA_PACE_MARKER;
  const val = String(raw).trim().toLowerCase();
  if (val === 'overpace' || val === 'weekly' || val === 'all' || val === 'off') return val;
  return DEFAULT_QUOTA_PACE_MARKER;
}

export const ACCOUNT_QUOTA_REFRESH_MINUTES = Object.freeze([10, 30, 60, 180, 360, 720, 1440, 0]);
export const DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES = 0;

/**
 * 归一化非当前账号的后台配额刷新间隔（分钟，默认 `0` 即关闭自动刷新）。
 *
 * @param {unknown} raw
 * @returns {10|30|60|180|360|720|1440|0}
 */
export function normalizeAccountQuotaRefreshMinutes(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES;
  }
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (!clean) return DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES;
    if (clean === 'off' || clean === 'disabled' || clean === 'none') return 0;
  }
  const num = Number(raw);
  return ACCOUNT_QUOTA_REFRESH_MINUTES.includes(num)
    ? /** @type {any} */ (num)
    : DEFAULT_ACCOUNT_QUOTA_REFRESH_MINUTES;
}

export const ACCOUNT_AUTO_SWITCH_THRESHOLDS = Object.freeze([0, 95, 98]);
export const DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD = 0;

/**
 * 归一化自动切换账号的配额消耗阈值（`0` 关闭，`95` / `98` 表示当前消耗额度池 5h 或周限已用高于该百分比时立刻切换）。
 *
 * @param {unknown} raw
 * @returns {0|95|98}
 */
export function normalizeAccountAutoSwitchThreshold(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD;
  }
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase().replace(/%$/, '');
    if (!clean) return DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD;
    if (clean === 'off' || clean === 'disabled' || clean === 'none') return 0;
    const parsed = Number(clean);
    return ACCOUNT_AUTO_SWITCH_THRESHOLDS.includes(parsed)
      ? /** @type {any} */ (parsed)
      : DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD;
  }
  const num = Number(raw);
  return ACCOUNT_AUTO_SWITCH_THRESHOLDS.includes(num)
    ? /** @type {any} */ (num)
    : DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD;
}

/**
 * 归一化顶栏胶囊及悬停速览浮窗的上下文代理来源（默认 `'main'` 锁定主代理，可选 `'auto'` 跟随活跃）。
 *
 * @param {unknown} raw
 * @returns {'main'|'auto'}
 */
export function normalizeContextAgentMode(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return val === 'auto' ? 'auto' : 'main';
}

/**
 * 归一化配额预占估算开关（默认 `true`）。
 *
 * @param {unknown} val
 * @returns {boolean}
 */
export function normalizeExperimentalQuotaReservation(val) {
  if (val === undefined || val === null || val === '') return true;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
    if (lower === 'true' || lower === '1' || lower === 'on') return true;
    return true;
  }
  return Boolean(val);
}

/**
 * 兼容旧版实验性新 UI 字段（现代化 UI 已作为唯一基准，恒返回 `true`）。
 *
 * @param {unknown} _val
 * @returns {boolean}
 */
export function normalizeExperimentalModernUi(_val) {
  return true;
}

/**
 * 归一化宿主启动参数自动维护开关（默认 `true`）。
 *
 * @param {unknown} val
 * @returns {boolean}
 */
export function normalizeAutoConfigureLaunch(val) {
  if (val === undefined || val === null || val === '') return true;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
    if (lower === 'true' || lower === '1' || lower === 'on' || lower === 'auto') return true;
    return true;
  }
  return Boolean(val);
}

/**
 * 归一化 IDE Remote-SSH 远端守护发现与独立端点遥测开关（默认 `true`）。
 *
 * @param {unknown} val
 * @returns {boolean}
 */
export function normalizeEnableRemoteSshTelemetry(val) {
  if (val === undefined || val === null || val === '') return true;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
    if (lower === 'true' || lower === '1' || lower === 'on') return true;
    return true;
  }
  return Boolean(val);
}

/**
 * 归一化 Antigravity CLI `#usage` / `#history` `PreInvocation` Hook 开关（默认 `false`，按需显式开启）。
 *
 * @param {unknown} val
 * @returns {boolean}
 */
export function normalizeEnableCliUsageHook(val) {
  if (val === undefined || val === null || val === '') return false;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'on') return true;
    return false;
  }
  return Boolean(val);
}

/**
 * 归一化开发者模式开关（默认 `false`，严格仅接受显式 `true`）。
 *
 * @param {unknown} val
 * @returns {boolean}
 */
export function normalizeDeveloperModeEnabled(val) {
  return val === true;
}

export const DEVELOPER_EXPERIMENT_VALUE_TYPES = Object.freeze([
  'string',
  'json',
  'bool',
  'int',
  'double',
]);

export const MAX_DEVELOPER_EXPERIMENT_MODELS = 64;
export const MAX_DEVELOPER_EXPERIMENTS_PER_MODEL = 64;
export const MAX_DEVELOPER_UNIGNORE_PER_MODEL = 64;
export const MAX_DEVELOPER_EXPERIMENT_VALUE_LEN = 8192;

const DEV_EXP_MODEL_TARGET_RE = /^(?:\*|MODEL_[A-Z0-9_]{1,120}|[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119})$/;
const DEV_EXP_KEY_RE = /^[a-zA-Z0-9._:/-]{1,160}$/;

function normalizeSingleDeveloperExperimentRule(rawRule) {
  if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) return null;
  const mode = rawRule.mode === 'delete' ? 'delete' : 'override';
  if (mode === 'delete') {
    return { mode: 'delete' };
  }
  const rawType = String(rawRule.valueType || 'string').trim().toLowerCase();
  const valueType = DEVELOPER_EXPERIMENT_VALUE_TYPES.includes(rawType) ? rawType : 'string';
  const rawVal = rawRule.value;
  if (valueType === 'bool') {
    const asBool =
      rawVal === true ||
      String(rawVal || '').trim().toLowerCase() === 'true' ||
      String(rawVal || '').trim() === '1';
    return { mode: 'override', valueType: 'bool', value: asBool ? 'true' : 'false' };
  }
  if (valueType === 'int') {
    const num = Number(String(rawVal ?? '').trim());
    if (!Number.isFinite(num) || !Number.isSafeInteger(Math.trunc(num))) return null;
    return { mode: 'override', valueType: 'int', value: String(Math.trunc(num)) };
  }
  if (valueType === 'double') {
    const num = Number(String(rawVal ?? '').trim());
    if (!Number.isFinite(num)) return null;
    return { mode: 'override', valueType: 'double', value: String(num) };
  }
  if (valueType === 'json') {
    const text = typeof rawVal === 'string' ? rawVal.trim() : JSON.stringify(rawVal ?? {});
    if (!text || text.length > MAX_DEVELOPER_EXPERIMENT_VALUE_LEN) return null;
    try {
      const parsed = JSON.parse(text);
      const canonical = JSON.stringify(parsed);
      if (canonical.length > MAX_DEVELOPER_EXPERIMENT_VALUE_LEN) return null;
      return { mode: 'override', valueType: 'json', value: canonical };
    } catch {
      return null;
    }
  }
  const strVal = String(rawVal ?? '');
  if (strVal.length > MAX_DEVELOPER_EXPERIMENT_VALUE_LEN) return null;
  return { mode: 'override', valueType: 'string', value: strVal };
}

/**
 * 归一化开发者模式下的 CloudCode 云端实验参数覆盖配置（按模型键或 `'*'` 全局通配）。
 *
 * @param {unknown} raw
 * @returns {Record<string, { unignore: string[], experiments: Record<string, { mode: 'override'|'delete', valueType?: string, value?: string }> }>}
 */
export function normalizeDeveloperExperimentOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let modelCount = 0;
  for (const [rawModelKey, rawEntry] of Object.entries(raw)) {
    if (modelCount >= MAX_DEVELOPER_EXPERIMENT_MODELS) break;
    const modelKey = String(rawModelKey || '').trim();
    if (!DEV_EXP_MODEL_TARGET_RE.test(modelKey)) continue;
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;

    const unignore = [];
    const seenUnignore = new Set();
    if (Array.isArray(rawEntry.unignore)) {
      for (const item of rawEntry.unignore) {
        if (unignore.length >= MAX_DEVELOPER_UNIGNORE_PER_MODEL) break;
        const clean = String(item || '').trim();
        if (!clean || seenUnignore.has(clean)) continue;
        if (clean !== '*' && !DEV_EXP_KEY_RE.test(clean)) continue;
        seenUnignore.add(clean);
        unignore.push(clean);
      }
    }

    const experiments = {};
    let expCount = 0;
    if (
      rawEntry.experiments &&
      typeof rawEntry.experiments === 'object' &&
      !Array.isArray(rawEntry.experiments)
    ) {
      for (const [rawExpKey, rawRule] of Object.entries(rawEntry.experiments)) {
        if (expCount >= MAX_DEVELOPER_EXPERIMENTS_PER_MODEL) break;
        const expKey = String(rawExpKey || '').trim();
        if (!DEV_EXP_KEY_RE.test(expKey)) continue;
        const normRule = normalizeSingleDeveloperExperimentRule(rawRule);
        if (!normRule) continue;
        experiments[expKey] = normRule;
        expCount += 1;
      }
    }

    if (unignore.length > 0 || expCount > 0) {
      out[modelKey] = { unignore, experiments };
      modelCount += 1;
    }
  }
  return out;
}

export function countDeveloperExperimentOverrides(overrides) {
  const norm = normalizeDeveloperExperimentOverrides(overrides);
  let total = 0;
  for (const entry of Object.values(norm)) {
    total += entry.unignore.length + Object.keys(entry.experiments).length;
  }
  return total;
}

export function hasDeveloperExperimentOverrides(overrides) {
  return countDeveloperExperimentOverrides(overrides) > 0;
}

export function isDeveloperExperimentFeatureActive(settings) {
  return Boolean(
    isRiskyFeaturesGateOpen(settings) && settings.developerExperimentRiskAccepted === true
  );
}

export function getActiveDeveloperExperimentOverrides(settings) {
  if (!isDeveloperExperimentFeatureActive(settings)) return {};
  return normalizeDeveloperExperimentOverrides(settings.developerExperimentOverrides);
}

export function getActiveDeveloperProxyOptions(settings) {
  if (!isDeveloperExperimentFeatureActive(settings)) {
    return {
      observeEnabled: false,
      blockTelemetry: false,
    };
  }
  return {
    observeEnabled: settings.developerProxyObserveEnabled === true,
    blockTelemetry: settings.developerProxyBlockTelemetry === true,
  };
}

export function hasActiveDeveloperExperimentOverrides(settings) {
  if (!isDeveloperExperimentFeatureActive(settings)) return false;
  return Boolean(
    settings.developerProxyObserveEnabled === true ||
      settings.developerProxyBlockTelemetry === true ||
      hasDeveloperExperimentOverrides(settings.developerExperimentOverrides)
  );
}

/**
 * 归一化高风险功能总开关（必须同时开启开发者模式，默认 `false`）。
 *
 * @param {unknown} val
 * @param {unknown} [developerModeEnabled=false]
 * @returns {boolean}
 */
export function normalizeRiskyFeaturesEnabled(val, developerModeEnabled = false) {
  return developerModeEnabled === true && val === true;
}

/**
 * 归一化高风险功能下的单项模块入口开关（账号凭证 / 模型上下文 / 自动压缩）。
 * 兼容旧版配置：当该入口键未显式落盘时，若旧版对应风险确认键已为 `true` 则自动视为开启。
 *
 * @param {unknown} val
 * @param {unknown} [riskyFeaturesEnabled=false]
 * @param {unknown} [legacyRiskAccepted=false]
 * @returns {boolean}
 */
export function normalizeRiskySubFeatureEnabled(
  val,
  riskyFeaturesEnabled = false,
  legacyRiskAccepted = false
) {
  if (riskyFeaturesEnabled !== true) return false;
  if (val === undefined) return legacyRiskAccepted === true;
  return val === true;
}

/**
 * 判断「开发者模式 -> 高风险功能」双层显示闸门是否已开启。
 *
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {boolean}
 */
export function isRiskyFeaturesGateOpen(settings) {
  return Boolean(
    settings &&
      settings.developerModeEnabled === true &&
      settings.riskyFeaturesEnabled === true
  );
}

/**
 * 判断高风险「多账号和凭证」入口是否已开启（兼容未含入口键的旧配置）。
 *
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {boolean}
 */
export function isRiskyAccountEntryOpen(settings) {
  return Boolean(
    isRiskyFeaturesGateOpen(settings) &&
      (settings.riskyAccountEnabled === true ||
        (settings.riskyAccountEnabled === undefined && settings.accountSwitchRiskAccepted === true))
  );
}

/**
 * 判断高风险「模型上下文窗口覆写」入口是否已开启（兼容未含入口键的旧配置）。
 *
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {boolean}
 */
export function isRiskyContextWindowEntryOpen(settings) {
  return Boolean(
    isRiskyFeaturesGateOpen(settings) &&
      (settings.riskyContextWindowEnabled === true ||
        (settings.riskyContextWindowEnabled === undefined &&
          settings.contextWindowRiskAccepted === true))
  );
}

/**
 * 判断高风险「主会话缓存临期自动 `/compact`」入口是否已开启（兼容未含入口键的旧配置）。
 *
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {boolean}
 */
export function isRiskyAutoCompactEntryOpen(settings) {
  return Boolean(
    isRiskyFeaturesGateOpen(settings) &&
      (settings.riskyAutoCompactEnabled === true ||
        (settings.riskyAutoCompactEnabled === undefined &&
          settings.promptCacheAutoCompactRiskAccepted === true))
  );
}

/**
 * 判断非官方模型上下文覆写能力是否已同时通过三层闸门和风险确认。
 *
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {boolean}
 */
export function isContextWindowFeatureActive(settings) {
  return Boolean(
    isRiskyContextWindowEntryOpen(settings) && settings.contextWindowRiskAccepted === true
  );
}

/**
 * 判断非官方多账号凭证切换能力是否已同时通过三层闸门和风险确认。
 *
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {boolean}
 */
export function isAccountSwitchFeatureActive(settings) {
  return Boolean(
    isRiskyAccountEntryOpen(settings) && settings.accountSwitchRiskAccepted === true
  );
}

// ---------------------------------------------------------------------------
// 全结构自定义、胶囊简/繁、全局阶段色阶与布局预设归一化规则
// ---------------------------------------------------------------------------

export const STAGE_COLOR_TOKENS = Object.freeze([
  'none',
  'accent',
  'ok',
  'info',
  'warn',
  'danger',
  'violet',
  'rose',
]);

export const METRIC_STAGE_FAMILY_KEYS = Object.freeze([
  'speed',
  'ttft',
  'cost',
  'cache',
  'context',
  'quota',
]);

export const METRIC_STAGE_FAMILY_DEFS = Object.freeze({
  speed: Object.freeze({
    key: 'speed',
    direction: 'asc',
    unit: 'tok/s',
    min: 0,
    max: 500,
    step: 5,
    precision: 0,
    defaultStages: 4,
    defaultThresholds4: Object.freeze([60, 35, 20]),
    defaultColors4: Object.freeze(['ok', 'info', 'warn', 'danger']),
    defaultThresholds3: Object.freeze([50, 20]),
    defaultColors3: Object.freeze(['ok', 'warn', 'danger']),
  }),
  ttft: Object.freeze({
    key: 'ttft',
    direction: 'desc',
    unit: 's',
    min: 0,
    max: 120,
    step: 0.5,
    precision: 1,
    defaultStages: 3,
    defaultThresholds3: Object.freeze([18, 30]),
    defaultColors3: Object.freeze(['none', 'warn', 'danger']),
    defaultThresholds4: Object.freeze([1.5, 5, 18]),
    defaultColors4: Object.freeze(['ok', 'info', 'warn', 'danger']),
  }),
  cost: Object.freeze({
    key: 'cost',
    direction: 'desc',
    unit: '$',
    min: 0,
    max: 50,
    step: 0.05,
    precision: 2,
    defaultStages: 3,
    defaultThresholds3: Object.freeze([0.15, 0.3]),
    defaultColors3: Object.freeze(['none', 'warn', 'danger']),
    defaultThresholds4: Object.freeze([0.05, 0.15, 0.3]),
    defaultColors4: Object.freeze(['ok', 'info', 'warn', 'danger']),
  }),
  cache: Object.freeze({
    key: 'cache',
    direction: 'asc',
    unit: '%',
    min: 0,
    max: 100,
    step: 5,
    precision: 0,
    defaultStages: 4,
    defaultThresholds4: Object.freeze([85, 65, 30]),
    defaultColors4: Object.freeze(['ok', 'info', 'warn', 'danger']),
    defaultThresholds3: Object.freeze([75, 35]),
    defaultColors3: Object.freeze(['ok', 'warn', 'danger']),
  }),
  context: Object.freeze({
    key: 'context',
    direction: 'desc',
    unit: '%',
    min: 0,
    max: 100,
    step: 5,
    precision: 0,
    defaultStages: 3,
    defaultThresholds3: Object.freeze([70, 88]),
    defaultColors3: Object.freeze(['none', 'warn', 'danger']),
    defaultThresholds4: Object.freeze([50, 70, 88]),
    defaultColors4: Object.freeze(['ok', 'info', 'warn', 'danger']),
  }),
  quota: Object.freeze({
    key: 'quota',
    direction: 'desc',
    unit: '%',
    min: 0,
    max: 100,
    step: 5,
    precision: 0,
    defaultStages: 3,
    defaultThresholds3: Object.freeze([70, 85]),
    defaultColors3: Object.freeze(['none', 'warn', 'danger']),
    defaultThresholds4: Object.freeze([40, 70, 85]),
    defaultColors4: Object.freeze(['ok', 'info', 'warn', 'danger']),
  }),
});

export const CONTEXT_UI_CHANNEL_KEYS = Object.freeze([
  'assistant',
  'toolResults',
  'userInput',
  'subagent',
  'checkpoint',
  'systemPrompt',
  'systemTools',
  'mcpTools',
  'skills',
  'userRules',
  'free',
]);

export const QUOTA_LEGEND_ITEM_KEYS = Object.freeze([
  'actual',
  'safety',
  'external',
  'reserved',
]);

export const CAPSULE_HOVER_MODES = Object.freeze(['overview', 'slot', 'off']);
export const DEFAULT_CAPSULE_HOVER_MODE = 'slot';
export const DEFAULT_HOVER_INTERACTIVE = true;
export const CAPSULE_CLICK_ACTIONS = Object.freeze(['toggle_panel', 'slot_target', 'none']);
export const DEFAULT_CAPSULE_CLICK_ACTION = 'toggle_panel';
export const MULTI_SESSION_CAPSULE_STYLES = Object.freeze(['full', 'compact_count', 'dot_only']);
export const DEFAULT_MULTI_SESSION_CAPSULE_STYLE = 'full';
export const CAPSULE_PCT_SLOT_KEYS = Object.freeze([
  'context',
  'cache_hit',
  'quota_auto',
  'quota_current',
  'gemini_quota',
  'claude_quota',
  'argon_weekly',
  'gemini_5h',
  'gemini_weekly',
  'claude_5h',
  'claude_weekly',
]);
export const CAPSULE_QUOTA_WINDOW_SLOT_KEYS = Object.freeze([
  'quota_current',
  'gemini_quota',
  'claude_quota',
  'argon_weekly',
]);
export const CAPSULE_QUOTA_WINDOW_MODES = Object.freeze(['both', '5h', 'weekly']);
export const DEFAULT_CAPSULE_QUOTA_WINDOW = 'both';
export const CAPSULE_GRAPHIC_MODES = Object.freeze(['ring', 'bar', 'text']);
export const CAPSULE_CONTEXT_HOVER_LEGEND_MODES = Object.freeze([
  'detailed_list',
  'detailed',
  'hidden',
]);
export const DEFAULT_CAPSULE_CONTEXT_HOVER_LEGEND_MODE = 'detailed_list';
export const CLI_GRAPHIC_MODES = Object.freeze(['pill', 'bar', 'text']);
export const SLOT_DENSITY_MODES = Object.freeze(['full', 'compact']);

export const STEP_COLORABLE_COLUMN_KEYS = Object.freeze([
  'tps',
  'stream_tps',
  'ttft',
  'cache',
  'cost',
]);

export const STEP_UNIT_COLUMN_KEYS = Object.freeze([
  'tps',
  'stream_tps',
  'ttft',
  'duration',
  'cache',
  'cost',
]);

export const STEP_DENSITY_COLUMN_KEYS = Object.freeze([
  'step',
  'time',
  ...STEP_UNIT_COLUMN_KEYS,
]);

export const MAX_CUSTOM_STRUCTURE_PRESETS = 8;

export const DEFAULT_MODULE_CONFIGS = Object.freeze({
  metrics: Object.freeze({
    cardOverrides: Object.freeze({}),
  }),
  context: Object.freeze({
    showHeader: true,
    showTitle: true,
    showAgentBadge: true,
    showCapacity: true,
    showPct: true,
    showBar: true,
    showAgentPills: true,
    legendMode: 'detailed',
    hideZeroChannels: false,
    showLegendPct: false,
    showFreeChannel: false,
    hiddenChannels: Object.freeze([]),
  }),
  quotas: Object.freeze({
    showHeader: true,
    showTitle: true,
    showRateHelp: true,
    showTierBadge: true,
    rowStyle: 'bar',
    showUsage: true,
    showResetTime: true,
    showPct: true,
    showLegend: true,
    showReservedBar: true,
    hiddenLegendItems: Object.freeze([]),
    hiddenWindows: Object.freeze([]),
  }),
  live_tasks: Object.freeze({
    showTitle: true,
    showTimer: true,
    showMainAction: true,
    showTaskSteps: true,
    showSubagents: true,
  }),
});

export const DEFAULT_HOVER_MODULE_CONFIGS = Object.freeze({
  context: Object.freeze({
    legendMode: 'detailed_list',
    showFreeChannel: true,
  }),
});

export function cloneDefaultHoverModuleConfigs() {
  return {
    context: {
      legendMode: 'detailed_list',
      showFreeChannel: true,
    },
  };
}

export function normalizeStageColorValue(raw, fallback = 'none') {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'good') return 'ok';
  if (STAGE_COLOR_TOKENS.includes(val)) return val;
  if (/^#[0-9a-f]{6}$/.test(val)) return val;
  if (/^#[0-9a-f]{3}$/.test(val)) {
    return `#${val[1]}${val[1]}${val[2]}${val[2]}${val[3]}${val[3]}`;
  }
  return fallback;
}

export function getDefaultMetricStageRule(family, stagesOverride = null) {
  const def = METRIC_STAGE_FAMILY_DEFS[family];
  if (!def) return null;
  const stagesCount =
    stagesOverride === 3 || stagesOverride === 4 ? stagesOverride : def.defaultStages;
  const thresholds =
    stagesCount === 4 ? [...def.defaultThresholds4] : [...def.defaultThresholds3];
  const colors = stagesCount === 4 ? [...def.defaultColors4] : [...def.defaultColors3];
  return { stagesCount, thresholds, colors };
}

export function normalizeSingleMetricStageRule(family, rawRule) {
  const def = METRIC_STAGE_FAMILY_DEFS[family];
  if (!def) return null;
  const baseDefault = getDefaultMetricStageRule(family);
  if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
    return baseDefault;
  }
  const rawCount = Number(rawRule.stagesCount);
  const inferredCount =
    rawCount === 3 || rawCount === 4
      ? rawCount
      : Array.isArray(rawRule.colors) && rawRule.colors.length === 4
        ? 4
        : Array.isArray(rawRule.colors) && rawRule.colors.length === 3
          ? 3
          : def.defaultStages;
  const template = getDefaultMetricStageRule(family, inferredCount);
  const rawThresholds = Array.isArray(rawRule.thresholds) ? rawRule.thresholds : [];
  const thrCount = inferredCount - 1;
  const thresholds = [];
  const scale = Math.pow(10, def.precision);
  for (let i = 0; i < thrCount; i += 1) {
    const num = Number(rawThresholds[i]);
    const clamped = Number.isFinite(num)
      ? Math.max(def.min, Math.min(def.max, Math.round(num * scale) / scale))
      : template.thresholds[i];
    thresholds.push(clamped);
  }
  if (def.direction === 'asc') {
    thresholds.sort((a, b) => b - a);
  } else {
    thresholds.sort((a, b) => a - b);
  }

  const rawColors = Array.isArray(rawRule.colors) ? rawRule.colors : [];
  const colors = [];
  for (let i = 0; i < inferredCount; i += 1) {
    colors.push(normalizeStageColorValue(rawColors[i], template.colors[i]));
  }
  return { stagesCount: inferredCount, thresholds, colors };
}

export function isDefaultMetricStageRule(family, rule) {
  const def = getDefaultMetricStageRule(family);
  if (!def || !rule) return true;
  if (rule.stagesCount !== def.stagesCount) return false;
  if (rule.thresholds.length !== def.thresholds.length) return false;
  if (rule.colors.length !== def.colors.length) return false;
  for (let i = 0; i < def.thresholds.length; i += 1) {
    if (Math.abs(Number(rule.thresholds[i]) - Number(def.thresholds[i])) > 1e-6) return false;
  }
  for (let i = 0; i < def.colors.length; i += 1) {
    if (rule.colors[i] !== def.colors[i]) return false;
  }
  return true;
}

export function normalizeMetricStageRules(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const family of METRIC_STAGE_FAMILY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, family)) continue;
    const norm = normalizeSingleMetricStageRule(family, raw[family]);
    if (norm && !isDefaultMetricStageRule(family, norm)) {
      out[family] = norm;
    }
  }
  return out;
}

export function resolveMetricStageRule(family, settings = null) {
  const rules = settings?.metricStageRules;
  if (rules && typeof rules === 'object' && rules[family]) {
    return normalizeSingleMetricStageRule(family, rules[family]);
  }
  return getDefaultMetricStageRule(family);
}

export function resolveMetricStageFamilyForKey(key) {
  const k = String(key || '').trim();
  if (k === 'tps' || k === 'stream_tps' || k === 'avg_tps') return 'speed';
  if (k === 'ttft' || k === 'avg_ttft') return 'ttft';
  if (k === 'cost' || k === 'step_cost' || k === 'session_cost') return 'cost';
  if (k === 'cache_hit' || k === 'cache' || k === 'cache_hit_rate') return 'cache';
  if (k === 'context' || k === 'context_usage') return 'context';
  if (
    k === 'quota_auto' ||
    k === 'quota_current' ||
    k === 'gemini_quota' ||
    k === 'claude_quota' ||
    k === 'quota_tightest' ||
    k === 'gemini_5h' ||
    k === 'gemini_weekly' ||
    k === 'argon_weekly' ||
    k === 'claude_5h' ||
    k === 'claude_weekly' ||
    k === 'quotas'
  ) {
    return 'quota';
  }
  return '';
}

export function normalizeContextChannelColors(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const chKey of CONTEXT_UI_CHANNEL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, chKey)) continue;
    const norm = normalizeStageColorValue(raw[chKey], '');
    if (norm && norm !== 'none') {
      out[chKey] = norm;
    }
  }
  return out;
}

export function normalizeCapsuleHoverMode(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'overview' || val === 'full' || val === 'all') return 'overview';
  if (val === 'slot' || val === 'single' || val === 'item') return 'slot';
  if (val === 'off' || val === 'none' || val === 'disabled') return 'off';
  return DEFAULT_CAPSULE_HOVER_MODE;
}

export function normalizeHoverInteractive(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_HOVER_INTERACTIVE;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
    return true;
  }
  return Boolean(raw);
}

export function normalizeCapsuleClickAction(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'slot_target' || val === 'target' || val === 'smart') return 'slot_target';
  if (val === 'none' || val === 'off' || val === 'disabled') return 'none';
  return DEFAULT_CAPSULE_CLICK_ACTION;
}

export function normalizeMultiSessionCapsuleStyle(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'dot_only' || val === 'dot') return 'dot_only';
  if (val === 'compact_count' || val === 'compact' || val === 'count') return 'compact_count';
  return DEFAULT_MULTI_SESSION_CAPSULE_STYLE;
}

export function normalizeCapsuleContextHoverLegendMode(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'detailed') return 'detailed';
  if (val === 'hidden') return 'hidden';
  return DEFAULT_CAPSULE_CONTEXT_HOVER_LEGEND_MODE;
}

export function normalizeCapsuleQuotaWindow(raw) {
  const val = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (val === '5h' || val === 'five_hour' || val === '5hour') return '5h';
  if (val === 'weekly' || val === 'week' || val === 'wk') return 'weekly';
  return DEFAULT_CAPSULE_QUOTA_WINDOW;
}

export function getDefaultCapsuleSlotConfig(slotKey) {
  const hasRingDefault =
    slotKey === 'context' ||
    slotKey === 'quota_auto' ||
    slotKey === 'quota_current' ||
    slotKey === 'gemini_quota' ||
    slotKey === 'claude_quota' ||
    slotKey === 'gemini_5h' ||
    slotKey === 'gemini_weekly' ||
    slotKey === 'argon_weekly' ||
    slotKey === 'claude_5h' ||
    slotKey === 'claude_weekly';
  const base = {
    density: 'full',
    graphic: hasRingDefault ? 'ring' : 'text',
  };
  if (slotKey === 'context') {
    base.hoverLegendMode = DEFAULT_CAPSULE_CONTEXT_HOVER_LEGEND_MODE;
  }
  if (CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(slotKey)) {
    base.quotaWindow = DEFAULT_CAPSULE_QUOTA_WINDOW;
  }
  return base;
}

export function resolveCapsuleSlotConfig(slotKey, settings = null) {
  const def = getDefaultCapsuleSlotConfig(slotKey);
  const raw = settings?.capsuleSlotConfigs?.[slotKey];
  if (!raw || typeof raw !== 'object') return def;
  const density = raw.density === 'compact' ? 'compact' : 'full';
  const canGraphic = CAPSULE_PCT_SLOT_KEYS.includes(slotKey);
  const graphic =
    canGraphic && CAPSULE_GRAPHIC_MODES.includes(raw.graphic) ? raw.graphic : def.graphic;
  const out = { density, graphic };
  if (slotKey === 'context') {
    out.hoverLegendMode = normalizeCapsuleContextHoverLegendMode(raw.hoverLegendMode);
  }
  if (CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(slotKey)) {
    out.quotaWindow = normalizeCapsuleQuotaWindow(raw.quotaWindow);
  }
  return out;
}

export function normalizeCapsuleSlotConfigs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!TOPBAR_SLOT_KEYS.includes(key) || !val || typeof val !== 'object' || Array.isArray(val)) {
      continue;
    }
    const def = getDefaultCapsuleSlotConfig(key);
    const density = val.density === 'compact' ? 'compact' : 'full';
    const canGraphic = CAPSULE_PCT_SLOT_KEYS.includes(key);
    const graphic =
      canGraphic && CAPSULE_GRAPHIC_MODES.includes(val.graphic) ? val.graphic : def.graphic;
    const hoverLegendMode =
      key === 'context'
        ? normalizeCapsuleContextHoverLegendMode(val.hoverLegendMode)
        : undefined;
    const legendChanged = key === 'context' && hoverLegendMode !== def.hoverLegendMode;
    const hasQuotaWindow = CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(key);
    const quotaWindow = hasQuotaWindow ? normalizeCapsuleQuotaWindow(val.quotaWindow) : undefined;
    const windowChanged = hasQuotaWindow && quotaWindow !== def.quotaWindow;
    if (density !== def.density || graphic !== def.graphic || legendChanged || windowChanged) {
      const entry = { density, graphic };
      if (legendChanged) entry.hoverLegendMode = hoverLegendMode;
      if (windowChanged) entry.quotaWindow = quotaWindow;
      out[key] = entry;
    }
  }
  return out;
}

export const DEFAULT_COMPOSER_MOUNT_ZONE = 'composer_right_start';

export const COMPOSER_MOUNT_ZONES = Object.freeze([
  'composer_left_start',
  'composer_left_mid',
  'composer_left_end',
  'composer_right_start',
  'composer_right_after_mode',
  'composer_right_after_context',
  'composer_right_before_send',
]);

export const CAPSULE_MOUNT_ZONES = Object.freeze(['topbar', ...COMPOSER_MOUNT_ZONES]);

export const CAPSULE_ZONE_ITEM_KEYS = Object.freeze(['multi', ...TOPBAR_SLOT_KEYS]);

export function isComposerMountZone(zoneId) {
  return COMPOSER_MOUNT_ZONES.includes(zoneId);
}

export function isValidCapsuleMountZone(zoneId) {
  return CAPSULE_MOUNT_ZONES.includes(zoneId);
}

export function normalizeCapsuleItemZones(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, zoneId] of Object.entries(raw)) {
    if (!CAPSULE_ZONE_ITEM_KEYS.includes(key)) continue;
    if (!isValidCapsuleMountZone(zoneId)) continue;
    out[key] = zoneId;
  }
  return out;
}

export function resolveEffectiveCapsuleItemZone(itemKey, settings = null, options = undefined) {
  const forceZone = isValidCapsuleMountZone(options?.forceZone) ? options.forceZone : null;
  if (forceZone) return forceZone;
  const raw = settings?.capsuleItemZones?.[itemKey];
  if (isValidCapsuleMountZone(raw)) return raw;
  const mountMode =
    options?.mountMode ||
    normalizeWindowMountMode(settings?.windowMountMode, settings?.enableWindowOverlay);
  return mountMode === 'composer' ? DEFAULT_COMPOSER_MOUNT_ZONE : 'topbar';
}

export function groupCapsuleItemsByZone(settings = null, options = undefined) {
  const slots = normalizeTopbarCapsuleSlots(
    options?.slots !== undefined ? options.slots : settings?.topbarCapsuleSlots
  );
  const includeMulti =
    options?.includeMulti !== undefined
      ? Boolean(options.includeMulti)
      : normalizeTopbarMultiSessionMode(
          settings?.topbarMultiSessionMode,
          settings?.showTopbarMultiSession
        ) !== 'hide';
  const mountMode =
    options?.mountMode ||
    normalizeWindowMountMode(settings?.windowMountMode, settings?.enableWindowOverlay);
  const forceZone = isValidCapsuleMountZone(options?.forceZone) ? options.forceZone : null;
  const fallbackZone =
    forceZone || (mountMode === 'composer' ? DEFAULT_COMPOSER_MOUNT_ZONE : 'topbar');
  const rawZones = forceZone ? {} : normalizeCapsuleItemZones(settings?.capsuleItemZones);

  const byZone = new Map();
  const ensureZone = (zoneId) => {
    let bucket = byZone.get(zoneId);
    if (!bucket) {
      bucket = { zoneId, hasMulti: false, slots: [] };
      byZone.set(zoneId, bucket);
    }
    return bucket;
  };

  if (includeMulti) {
    const mz = rawZones.multi || fallbackZone;
    ensureZone(mz).hasMulti = true;
  }
  for (const slotKey of slots) {
    const sz = rawZones[slotKey] || fallbackZone;
    ensureZone(sz).slots.push(slotKey);
  }

  const orderedZones = [];
  for (const zoneId of CAPSULE_MOUNT_ZONES) {
    const bucket = byZone.get(zoneId);
    if (bucket && (bucket.hasMulti || bucket.slots.length > 0)) {
      orderedZones.push(bucket);
    }
  }
  const topbarBucket = byZone.get('topbar') || null;
  const composerZones = orderedZones.filter((b) => isComposerMountZone(b.zoneId));
  return {
    mountMode,
    fallbackZone,
    byZone,
    orderedZones,
    topbarBucket,
    composerZones,
    hasTopbarItems: Boolean(
      topbarBucket && (topbarBucket.hasMulti || topbarBucket.slots.length > 0)
    ),
    hasComposerItems: composerZones.length > 0,
    isSplitAcrossZones: orderedZones.length > 1,
  };
}

export function hasActiveComposerZoneItems(settings = null, options = undefined) {
  const mountMode =
    options?.mountMode ||
    normalizeWindowMountMode(settings?.windowMountMode, settings?.enableWindowOverlay);
  if (mountMode === 'sidebar') return false;
  return groupCapsuleItemsByZone(settings, { ...options, mountMode }).hasComposerItems;
}

export function hasActiveTopbarZoneItems(settings = null, options = undefined) {
  const mountMode =
    options?.mountMode ||
    normalizeWindowMountMode(settings?.windowMountMode, settings?.enableWindowOverlay);
  if (mountMode === 'sidebar') return false;
  return groupCapsuleItemsByZone(settings, { ...options, mountMode }).hasTopbarItems;
}

export function deriveMountSettingsFromItemZones(
  itemZonesByKey,
  slots,
  options = undefined
) {
  const normalizedSlots = normalizeTopbarCapsuleSlots(slots);
  const includeMulti = options?.includeMulti !== false;
  const fallbackZone = isValidCapsuleMountZone(options?.fallbackZone)
    ? options.fallbackZone
    : 'topbar';
  const activeKeys = includeMulti ? ['multi', ...normalizedSlots] : [...normalizedSlots];
  const resolved = {};
  let hasTopbar = false;
  let hasComposer = false;
  let allDefaultComposer = true;
  let allTopbar = true;

  for (const key of activeKeys) {
    const raw = itemZonesByKey?.[key];
    const zoneId = isValidCapsuleMountZone(raw) ? raw : fallbackZone;
    resolved[key] = zoneId;
    if (isComposerMountZone(zoneId)) {
      hasComposer = true;
      allTopbar = false;
      if (zoneId !== DEFAULT_COMPOSER_MOUNT_ZONE) {
        allDefaultComposer = false;
      }
    } else {
      hasTopbar = true;
      allDefaultComposer = false;
    }
  }

  if (allTopbar || (!hasComposer && !hasTopbar)) {
    return {
      windowMountMode: 'dual',
      enableWindowOverlay: true,
      capsuleItemZones: {},
    };
  }
  if (allDefaultComposer) {
    return {
      windowMountMode: 'composer',
      enableWindowOverlay: true,
      capsuleItemZones: {},
    };
  }
  if (!hasTopbar && hasComposer) {
    const nextZones = {};
    for (const key of activeKeys) {
      if (resolved[key] !== DEFAULT_COMPOSER_MOUNT_ZONE) {
        nextZones[key] = resolved[key];
      }
    }
    return {
      windowMountMode: 'composer',
      enableWindowOverlay: true,
      capsuleItemZones: nextZones,
    };
  }
  const nextZones = {};
  for (const key of activeKeys) {
    if (resolved[key] !== 'topbar') {
      nextZones[key] = resolved[key];
    }
  }
  return {
    windowMountMode: 'dual',
    enableWindowOverlay: true,
    capsuleItemZones: nextZones,
  };
}

export function getDefaultCliSlotConfig(slotKey) {
  const hasGaugeDefault =
    slotKey === 'context' ||
    slotKey === 'quota_auto' ||
    slotKey === 'quota_current' ||
    slotKey === 'gemini_quota' ||
    slotKey === 'claude_quota' ||
    slotKey === 'gemini_5h' ||
    slotKey === 'gemini_weekly' ||
    slotKey === 'argon_weekly' ||
    slotKey === 'claude_5h' ||
    slotKey === 'claude_weekly';
  const base = {
    density: 'full',
    graphic: hasGaugeDefault ? 'pill' : 'text',
  };
  if (CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(slotKey)) {
    base.quotaWindow = DEFAULT_CAPSULE_QUOTA_WINDOW;
  }
  return base;
}

export function resolveCliSlotConfig(slotKey, settings = null) {
  const def = getDefaultCliSlotConfig(slotKey);
  const raw = settings?.cliSlotConfigs?.[slotKey];
  if (!raw || typeof raw !== 'object') return def;
  const density = raw.density === 'compact' ? 'compact' : 'full';
  const canGraphic = CAPSULE_PCT_SLOT_KEYS.includes(slotKey);
  const graphic =
    canGraphic && CLI_GRAPHIC_MODES.includes(raw.graphic) ? raw.graphic : def.graphic;
  const out = { density, graphic };
  if (CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(slotKey)) {
    out.quotaWindow = normalizeCapsuleQuotaWindow(raw.quotaWindow);
  }
  return out;
}

export function normalizeCliSlotConfigs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!TOPBAR_SLOT_KEYS.includes(key) || !val || typeof val !== 'object' || Array.isArray(val)) {
      continue;
    }
    const def = getDefaultCliSlotConfig(key);
    const density = val.density === 'compact' ? 'compact' : 'full';
    const canGraphic = CAPSULE_PCT_SLOT_KEYS.includes(key);
    const graphic =
      canGraphic && CLI_GRAPHIC_MODES.includes(val.graphic) ? val.graphic : def.graphic;
    const hasQuotaWindow = CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(key);
    const quotaWindow = hasQuotaWindow ? normalizeCapsuleQuotaWindow(val.quotaWindow) : undefined;
    const windowChanged = hasQuotaWindow && quotaWindow !== def.quotaWindow;
    if (density !== def.density || graphic !== def.graphic || windowChanged) {
      out[key] = windowChanged ? { density, graphic, quotaWindow } : { density, graphic };
    }
  }
  return out;
}

function normalizeStringListSubset(raw, allowedSet = null, maxLen = 24) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const val = String(item ?? '').trim();
    if (!val || seen.has(val)) continue;
    if (allowedSet && !allowedSet.has(val)) continue;
    seen.add(val);
    out.push(val);
    if (out.length >= maxLen) break;
  }
  return out;
}

const ALL_CTX_HIDEABLE_SET = new Set(CONTEXT_UI_CHANNEL_KEYS);
const QUOTA_LEGEND_SET = new Set(QUOTA_LEGEND_ITEM_KEYS);

export function normalizeModuleConfigs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};

  if (raw.metrics && typeof raw.metrics === 'object' && !Array.isArray(raw.metrics)) {
    const rawOverrides = raw.metrics.cardOverrides;
    if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
      const cardOverrides = {};
      for (const [mKey, cfg] of Object.entries(rawOverrides)) {
        const mapped = mKey === 'cost' ? 'step_cost' : mKey;
        if (!OVERVIEW_METRIC_KEYS.includes(mapped) || !cfg || typeof cfg !== 'object') continue;
        const entry = {};
        if (cfg.textMode !== undefined && cfg.textMode !== 'default' && cfg.textMode !== '') {
          entry.textMode = normalizeMetricTextMode(cfg.textMode);
        }
        if (cfg.unitMode === 'compact') {
          entry.unitMode = 'compact';
        }
        if (Object.keys(entry).length > 0) {
          cardOverrides[mapped] = entry;
        }
      }
      if (Object.keys(cardOverrides).length > 0) {
        out.metrics = { cardOverrides };
      }
    }
  }

  if (raw.context && typeof raw.context === 'object' && !Array.isArray(raw.context)) {
    const src = raw.context;
    const def = DEFAULT_MODULE_CONFIGS.context;
    const ctx = {};
    const resolvedCap =
      typeof src.showCapacity === 'boolean'
        ? src.showCapacity
        : typeof src.showUsageTokens === 'boolean'
          ? src.showUsageTokens
          : undefined;
    const resolvedPct =
      typeof src.showPct === 'boolean'
        ? src.showPct
        : typeof src.showUsagePct === 'boolean'
          ? src.showUsagePct
          : undefined;
    if (resolvedCap !== undefined && resolvedCap !== def.showCapacity) {
      ctx.showCapacity = resolvedCap;
    }
    if (resolvedPct !== undefined && resolvedPct !== def.showPct) {
      ctx.showPct = resolvedPct;
    }
    for (const boolKey of [
      'showHeader',
      'showTitle',
      'showAgentBadge',
      'showBar',
      'showAgentPills',
      'hideZeroChannels',
      'showLegendPct',
      'showFreeChannel',
    ]) {
      if (typeof src[boolKey] === 'boolean' && src[boolKey] !== def[boolKey]) {
        ctx[boolKey] = src[boolKey];
      }
    }
    if (src.legendMode === 'detailed_list' || src.legendMode === 'grouped') {
      ctx.legendMode = 'detailed_list';
    } else if (src.legendMode === 'hidden') {
      ctx.legendMode = 'hidden';
    }
    const hiddenChannels = normalizeStringListSubset(src.hiddenChannels, ALL_CTX_HIDEABLE_SET, 16);
    if (hiddenChannels.length > 0) ctx.hiddenChannels = hiddenChannels;
    if (Object.keys(ctx).length > 0) out.context = ctx;
  }

  if (raw.quotas && typeof raw.quotas === 'object' && !Array.isArray(raw.quotas)) {
    const src = raw.quotas;
    const def = DEFAULT_MODULE_CONFIGS.quotas;
    const q = {};
    const resolvedUsage =
      typeof src.showUsage === 'boolean'
        ? src.showUsage
        : typeof src.showCycleUsage === 'boolean'
          ? src.showCycleUsage
          : undefined;
    const resolvedPct =
      typeof src.showPct === 'boolean'
        ? src.showPct
        : typeof src.showPctText === 'boolean'
          ? src.showPctText
          : undefined;
    if (resolvedUsage !== undefined && resolvedUsage !== def.showUsage) {
      q.showUsage = resolvedUsage;
    }
    if (resolvedPct !== undefined && resolvedPct !== def.showPct) {
      q.showPct = resolvedPct;
    }
    for (const boolKey of [
      'showHeader',
      'showTitle',
      'showRateHelp',
      'showTierBadge',
      'showResetTime',
      'showLegend',
      'showReservedBar',
    ]) {
      if (typeof src[boolKey] === 'boolean' && src[boolKey] !== def[boolKey]) {
        q[boolKey] = src[boolKey];
      }
    }
    if (src.rowStyle === 'ring') q.rowStyle = 'ring';
    const hiddenLegendItems = normalizeStringListSubset(src.hiddenLegendItems, QUOTA_LEGEND_SET, 4);
    if (hiddenLegendItems.length > 0) q.hiddenLegendItems = hiddenLegendItems;
    const hiddenWindows = normalizeStringListSubset(src.hiddenWindows, null, 24);
    if (hiddenWindows.length > 0) q.hiddenWindows = hiddenWindows;
    if (Object.keys(q).length > 0) out.quotas = q;
  }

  if (raw.live_tasks && typeof raw.live_tasks === 'object' && !Array.isArray(raw.live_tasks)) {
    const src = raw.live_tasks;
    const def = DEFAULT_MODULE_CONFIGS.live_tasks;
    const lt = {};
    for (const boolKey of [
      'showTitle',
      'showTimer',
      'showMainAction',
      'showTaskSteps',
      'showSubagents',
    ]) {
      if (typeof src[boolKey] === 'boolean' && src[boolKey] !== def[boolKey]) {
        lt[boolKey] = src[boolKey];
      }
    }
    if (Object.keys(lt).length > 0) out.live_tasks = lt;
  }

  return out;
}

export function normalizeHoverModuleConfigs(raw) {
  if (raw === undefined || raw === null) {
    return cloneDefaultHoverModuleConfigs();
  }
  return normalizeModuleConfigs(raw);
}

export function resolveEffectiveModuleConfigs(mode = 'overview', settings = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const isHover = mode === 'hover';
  const syncOverview = !isHover || normalizeHoverSyncOverviewMetrics(s.hoverSyncOverviewMetrics);
  const rawSparse = syncOverview
    ? normalizeModuleConfigs(s.overviewModuleConfigs)
    : normalizeHoverModuleConfigs(s.hoverModuleConfigs);
  return {
    metrics: {
      cardOverrides: { ...(rawSparse.metrics?.cardOverrides || {}) },
    },
    context: {
      ...DEFAULT_MODULE_CONFIGS.context,
      ...(rawSparse.context || {}),
      hiddenChannels: [...(rawSparse.context?.hiddenChannels || [])],
    },
    quotas: {
      ...DEFAULT_MODULE_CONFIGS.quotas,
      ...(rawSparse.quotas || {}),
      hiddenLegendItems: [...(rawSparse.quotas?.hiddenLegendItems || [])],
      hiddenWindows: [...(rawSparse.quotas?.hiddenWindows || [])],
    },
    live_tasks: {
      ...DEFAULT_MODULE_CONFIGS.live_tasks,
      ...(rawSparse.live_tasks || {}),
    },
  };
}

export function normalizeStepColumnConfigs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [colKey, cfg] of Object.entries(raw)) {
    if (!STEP_TABLE_COLUMN_KEYS.includes(colKey) || !cfg || typeof cfg !== 'object') continue;
    const entry = {};
    if (STEP_COLORABLE_COLUMN_KEYS.includes(colKey) && typeof cfg.color === 'boolean') {
      entry.color = cfg.color;
    }
    if (STEP_DENSITY_COLUMN_KEYS.includes(colKey) && cfg.density === 'compact') {
      entry.density = 'compact';
    }
    if (Object.keys(entry).length > 0) {
      out[colKey] = entry;
    }
  }
  return out;
}

export const CONSUMPTION_MODULE_KEYS = Object.freeze([
  'overview',
  'trend',
  'ranking',
  'congestion',
  'sources',
  'monthly',
  'safety',
]);
export const DEFAULT_CONSUMPTION_MODULES = CONSUMPTION_MODULE_KEYS;

export const CONSUMPTION_OVERVIEW_METRIC_KEYS = Object.freeze([
  'total_tokens',
  'est_cost',
  'cache_hit_rate',
  'new_input',
  'cache_read',
  'output_usage',
  'saved_cost',
  'thinking_tokens',
  'response_tokens',
  'avg_tokens_call',
  'avg_cost_call',
  'avg_tps',
  'avg_ttft',
]);
export const DEFAULT_CONSUMPTION_OVERVIEW_METRICS = Object.freeze([
  'total_tokens',
  'est_cost',
  'cache_hit_rate',
  'new_input',
  'cache_read',
  'output_usage',
]);
export const MIN_CONSUMPTION_OVERVIEW_METRICS = 1;
export const MAX_CONSUMPTION_OVERVIEW_METRICS = 9;

export const CONSUMPTION_TIME_RANGE_KEYS = Object.freeze([
  'cycle',
  'today',
  '24h',
  '7d',
  '14d',
  '30d',
  'all',
  'custom',
]);
export const DEFAULT_CONSUMPTION_TIME_RANGES = CONSUMPTION_TIME_RANGE_KEYS;

export const CONSUMPTION_DEFAULT_RANGE_KEYS = Object.freeze([
  'last',
  'cycle',
  'today',
  '24h',
  '7d',
  '14d',
  '30d',
  'all',
]);
export const DEFAULT_CONSUMPTION_DEFAULT_RANGE = 'last';

export const CONSUMPTION_RANKING_TAB_KEYS = Object.freeze(['models', 'workspaces', 'sessions']);
export const CONSUMPTION_MODELS_SORT_KEYS = Object.freeze(['tokens', 'cost', 'speed', 'calls']);
export const CONSUMPTION_OTHER_SORT_KEYS = Object.freeze(['cost', 'tokens']);
export const CONSUMPTION_HEATMAP_MODES = Object.freeze(['day', 'week', 'month', 'all']);
export const CONSUMPTION_TREND_THRESHOLD_MODES = Object.freeze(['auto', 'line']);
export const CONSUMPTION_LIST_LIMIT_OPTIONS = Object.freeze([3, 5, 10, 0]);

export const DEFAULT_CONSUMPTION_MODULE_CONFIGS = Object.freeze({
  toolbar: Object.freeze({
    showDateSpan: true,
    showExport: true,
  }),
  overview: Object.freeze({
    showHeader: true,
    showSegBar: true,
  }),
  trend: Object.freeze({
    showHeader: true,
    showTitle: true,
    showRangeBadge: true,
    showHint: true,
    heatmapThresholdMode: 'auto',
    defaultHeatmapMode: 'day',
  }),
  ranking: Object.freeze({
    showHeader: true,
    visibleTabs: CONSUMPTION_RANKING_TAB_KEYS,
    defaultTab: 'models',
    showSortBar: true,
    defaultModelsSort: 'tokens',
    defaultOtherSort: 'cost',
    modelsLimit: 5,
    showSharePill: true,
    showTotalTokens: true,
    showCost: true,
    showSegBar: true,
    showTokenFoot: true,
    showPerfFoot: true,
  }),
  congestion: Object.freeze({
    showHeader: true,
    showTitle: true,
    showRangeBadge: true,
    showLegend: true,
    showColHeader: true,
    showBaselineCol: true,
    modelsLimit: 5,
  }),
  sources: Object.freeze({
    showHeader: true,
    showTitle: true,
    showHint: true,
    showSharePill: true,
    showTotalTokens: true,
    showCost: true,
    showSegBar: true,
    showCalls: true,
  }),
  monthly: Object.freeze({
    showHeader: true,
    showTitle: true,
    showYearBadge: true,
    showHint: true,
    showTopCost: true,
    showBottomTokens: true,
  }),
  safety: Object.freeze({
    showHeader: true,
    showTitle: true,
    showRangeBadge: true,
    showAlertBanner: true,
    showBottomRow: true,
    showSegBar: true,
  }),
});

const CONSUMPTION_MODULE_KEY_SET = new Set(CONSUMPTION_MODULE_KEYS);
const CONSUMPTION_OVERVIEW_METRIC_SET = new Set(CONSUMPTION_OVERVIEW_METRIC_KEYS);
const CONSUMPTION_TIME_RANGE_SET = new Set(CONSUMPTION_TIME_RANGE_KEYS);
const CONSUMPTION_DEFAULT_RANGE_SET = new Set(CONSUMPTION_DEFAULT_RANGE_KEYS);
const CONSUMPTION_RANKING_TAB_SET = new Set(CONSUMPTION_RANKING_TAB_KEYS);
const CONSUMPTION_MODELS_SORT_SET = new Set(CONSUMPTION_MODELS_SORT_KEYS);
const CONSUMPTION_OTHER_SORT_SET = new Set(CONSUMPTION_OTHER_SORT_KEYS);
const CONSUMPTION_HEATMAP_MODE_SET = new Set(CONSUMPTION_HEATMAP_MODES);
const CONSUMPTION_TREND_THRESHOLD_SET = new Set(CONSUMPTION_TREND_THRESHOLD_MODES);
const CONSUMPTION_LIST_LIMIT_SET = new Set(CONSUMPTION_LIST_LIMIT_OPTIONS);

export function normalizeConsumptionModules(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_CONSUMPTION_MODULES];
  if (raw.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const key = String(item || '').trim();
    if (!CONSUMPTION_MODULE_KEY_SET.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out.length > 0 ? out : [...DEFAULT_CONSUMPTION_MODULES];
}

export function normalizeConsumptionOverviewMetrics(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_CONSUMPTION_OVERVIEW_METRICS];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const key = String(item || '').trim();
    if (!CONSUMPTION_OVERVIEW_METRIC_SET.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_CONSUMPTION_OVERVIEW_METRICS) break;
  }
  return out.length >= MIN_CONSUMPTION_OVERVIEW_METRICS
    ? out
    : [...DEFAULT_CONSUMPTION_OVERVIEW_METRICS];
}

export function normalizeConsumptionTimeRanges(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_CONSUMPTION_TIME_RANGES];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const key = String(item || '').trim();
    if (!CONSUMPTION_TIME_RANGE_SET.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out.length > 0 ? out : [...DEFAULT_CONSUMPTION_TIME_RANGES];
}

export function normalizeConsumptionDefaultRange(raw) {
  const key = String(raw || '').trim();
  return CONSUMPTION_DEFAULT_RANGE_SET.has(key) ? key : DEFAULT_CONSUMPTION_DEFAULT_RANGE;
}

function normalizeConsumptionListLimit(raw, fallback = 5) {
  const n = Number(raw);
  return Number.isInteger(n) && CONSUMPTION_LIST_LIMIT_SET.has(n) ? n : fallback;
}

function normalizeConsumptionBoolDiffs(src, def, keys) {
  const out = {};
  for (const key of keys) {
    if (typeof src[key] === 'boolean' && src[key] !== def[key]) {
      out[key] = src[key];
    }
  }
  return out;
}

export function normalizeConsumptionModuleConfigs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};

  if (raw.toolbar && typeof raw.toolbar === 'object' && !Array.isArray(raw.toolbar)) {
    const tb = normalizeConsumptionBoolDiffs(
      raw.toolbar,
      DEFAULT_CONSUMPTION_MODULE_CONFIGS.toolbar,
      ['showDateSpan', 'showExport']
    );
    if (Object.keys(tb).length > 0) out.toolbar = tb;
  }

  if (raw.overview && typeof raw.overview === 'object' && !Array.isArray(raw.overview)) {
    const ov = normalizeConsumptionBoolDiffs(
      raw.overview,
      DEFAULT_CONSUMPTION_MODULE_CONFIGS.overview,
      ['showHeader', 'showSegBar']
    );
    if (Object.keys(ov).length > 0) out.overview = ov;
  }

  if (raw.trend && typeof raw.trend === 'object' && !Array.isArray(raw.trend)) {
    const src = raw.trend;
    const def = DEFAULT_CONSUMPTION_MODULE_CONFIGS.trend;
    const tr = normalizeConsumptionBoolDiffs(src, def, [
      'showHeader',
      'showTitle',
      'showRangeBadge',
      'showHint',
    ]);
    const tm = String(src.heatmapThresholdMode || '').trim();
    if (CONSUMPTION_TREND_THRESHOLD_SET.has(tm) && tm !== def.heatmapThresholdMode) {
      tr.heatmapThresholdMode = tm;
    }
    const hm = String(src.defaultHeatmapMode || '').trim();
    if (CONSUMPTION_HEATMAP_MODE_SET.has(hm) && hm !== def.defaultHeatmapMode) {
      tr.defaultHeatmapMode = hm;
    }
    if (Object.keys(tr).length > 0) out.trend = tr;
  }

  if (raw.ranking && typeof raw.ranking === 'object' && !Array.isArray(raw.ranking)) {
    const src = raw.ranking;
    const def = DEFAULT_CONSUMPTION_MODULE_CONFIGS.ranking;
    const rk = normalizeConsumptionBoolDiffs(src, def, [
      'showHeader',
      'showSortBar',
      'showSharePill',
      'showTotalTokens',
      'showCost',
      'showSegBar',
      'showTokenFoot',
      'showPerfFoot',
    ]);
    if (Array.isArray(src.visibleTabs)) {
      const seen = new Set();
      const tabs = [];
      for (const item of src.visibleTabs) {
        const k = String(item || '').trim();
        if (!CONSUMPTION_RANKING_TAB_SET.has(k) || seen.has(k)) continue;
        seen.add(k);
        tabs.push(k);
      }
      if (
        tabs.length > 0 &&
        (tabs.length !== def.visibleTabs.length || tabs.some((t, i) => t !== def.visibleTabs[i]))
      ) {
        rk.visibleTabs = tabs;
      }
    }
    const effectiveTabs = rk.visibleTabs || def.visibleTabs;
    const dt = String(src.defaultTab || '').trim();
    if (CONSUMPTION_RANKING_TAB_SET.has(dt) && effectiveTabs.includes(dt) && dt !== def.defaultTab) {
      rk.defaultTab = dt;
    } else if (!effectiveTabs.includes(def.defaultTab) && effectiveTabs[0] !== def.defaultTab) {
      rk.defaultTab = effectiveTabs[0];
    }
    const ms = String(src.defaultModelsSort || '').trim();
    if (CONSUMPTION_MODELS_SORT_SET.has(ms) && ms !== def.defaultModelsSort) {
      rk.defaultModelsSort = ms;
    }
    const os = String(src.defaultOtherSort || '').trim();
    if (CONSUMPTION_OTHER_SORT_SET.has(os) && os !== def.defaultOtherSort) {
      rk.defaultOtherSort = os;
    }
    if (src.modelsLimit !== undefined) {
      const lim = normalizeConsumptionListLimit(src.modelsLimit, def.modelsLimit);
      if (lim !== def.modelsLimit) rk.modelsLimit = lim;
    }
    if (Object.keys(rk).length > 0) out.ranking = rk;
  }

  if (raw.congestion && typeof raw.congestion === 'object' && !Array.isArray(raw.congestion)) {
    const src = raw.congestion;
    const def = DEFAULT_CONSUMPTION_MODULE_CONFIGS.congestion;
    const cg = normalizeConsumptionBoolDiffs(src, def, [
      'showHeader',
      'showTitle',
      'showRangeBadge',
      'showLegend',
      'showColHeader',
      'showBaselineCol',
    ]);
    if (src.modelsLimit !== undefined) {
      const lim = normalizeConsumptionListLimit(src.modelsLimit, def.modelsLimit);
      if (lim !== def.modelsLimit) cg.modelsLimit = lim;
    }
    if (Object.keys(cg).length > 0) out.congestion = cg;
  }

  if (raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources)) {
    const sc = normalizeConsumptionBoolDiffs(
      raw.sources,
      DEFAULT_CONSUMPTION_MODULE_CONFIGS.sources,
      [
        'showHeader',
        'showTitle',
        'showHint',
        'showSharePill',
        'showTotalTokens',
        'showCost',
        'showSegBar',
        'showCalls',
      ]
    );
    if (Object.keys(sc).length > 0) out.sources = sc;
  }

  if (raw.monthly && typeof raw.monthly === 'object' && !Array.isArray(raw.monthly)) {
    const mo = normalizeConsumptionBoolDiffs(
      raw.monthly,
      DEFAULT_CONSUMPTION_MODULE_CONFIGS.monthly,
      ['showHeader', 'showTitle', 'showYearBadge', 'showHint', 'showTopCost', 'showBottomTokens']
    );
    if (Object.keys(mo).length > 0) out.monthly = mo;
  }

  if (raw.safety && typeof raw.safety === 'object' && !Array.isArray(raw.safety)) {
    const sf = normalizeConsumptionBoolDiffs(
      raw.safety,
      DEFAULT_CONSUMPTION_MODULE_CONFIGS.safety,
      [
        'showHeader',
        'showTitle',
        'showRangeBadge',
        'showAlertBanner',
        'showBottomRow',
        'showSegBar',
      ]
    );
    if (Object.keys(sf).length > 0) out.safety = sf;
  }

  return out;
}

export function resolveEffectiveConsumptionModuleConfigs(settings = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const sparse = normalizeConsumptionModuleConfigs(s.consumptionModuleConfigs);
  const rankTabs = sparse.ranking?.visibleTabs
    ? [...sparse.ranking.visibleTabs]
    : [...DEFAULT_CONSUMPTION_MODULE_CONFIGS.ranking.visibleTabs];
  const rawDefaultTab = sparse.ranking?.defaultTab || DEFAULT_CONSUMPTION_MODULE_CONFIGS.ranking.defaultTab;
  return {
    toolbar: { ...DEFAULT_CONSUMPTION_MODULE_CONFIGS.toolbar, ...(sparse.toolbar || {}) },
    overview: { ...DEFAULT_CONSUMPTION_MODULE_CONFIGS.overview, ...(sparse.overview || {}) },
    trend: { ...DEFAULT_CONSUMPTION_MODULE_CONFIGS.trend, ...(sparse.trend || {}) },
    ranking: {
      ...DEFAULT_CONSUMPTION_MODULE_CONFIGS.ranking,
      ...(sparse.ranking || {}),
      visibleTabs: rankTabs,
      defaultTab: rankTabs.includes(rawDefaultTab) ? rawDefaultTab : rankTabs[0],
    },
    congestion: { ...DEFAULT_CONSUMPTION_MODULE_CONFIGS.congestion, ...(sparse.congestion || {}) },
    sources: { ...DEFAULT_CONSUMPTION_MODULE_CONFIGS.sources, ...(sparse.sources || {}) },
    monthly: { ...DEFAULT_CONSUMPTION_MODULE_CONFIGS.monthly, ...(sparse.monthly || {}) },
    safety: { ...DEFAULT_CONSUMPTION_MODULE_CONFIGS.safety, ...(sparse.safety || {}) },
  };
}

export const ALL_CONSUMPTION_COMPUTE_FLAGS = Object.freeze({
  any: true,
  overview: true,
  trend: true,
  ranking: true,
  congestion: true,
  sources: true,
  monthly: true,
  safety: true,
  modelBreakdown: true,
  topConversations: true,
  topWorkspaces: true,
  presetRanges: Object.freeze(['cycle', 'today', '24h', '7d', '14d', '30d', 'all']),
  sig: '11111111111|cycle,today,24h,7d,14d,30d,all',
});

export function resolveConsumptionComputeFlags(settings) {
  if (!settings || typeof settings !== 'object') return ALL_CONSUMPTION_COMPUTE_FLAGS;
  const mods = normalizeConsumptionModules(settings.consumptionModules);
  const modSet = new Set(mods);
  const any = mods.length > 0;
  const overview = modSet.has('overview');
  const trend = modSet.has('trend');
  const ranking = modSet.has('ranking');
  const congestion = modSet.has('congestion');
  const sources = modSet.has('sources');
  const monthly = modSet.has('monthly');
  const safety = modSet.has('safety');
  const effCfgs = any ? resolveEffectiveConsumptionModuleConfigs(settings) : null;
  const rankTabs = ranking && Array.isArray(effCfgs?.ranking?.visibleTabs)
    ? effCfgs.ranking.visibleTabs
    : [];
  const topConversations = ranking && rankTabs.includes('sessions');
  const topWorkspaces = ranking && rankTabs.includes('workspaces');
  const rankingModels = ranking && rankTabs.includes('models');
  const showExport = Boolean(any && effCfgs?.toolbar?.showExport !== false);
  const ovMetrics = overview
    ? normalizeConsumptionOverviewMetrics(settings.consumptionOverviewMetrics)
    : [];
  const overviewNeedsModelSpeed =
    overview && (ovMetrics.includes('avg_tps') || ovMetrics.includes('avg_ttft'));
  const modelBreakdown = Boolean(
    any && (rankingModels || overviewNeedsModelSpeed || showExport)
  );
  const presetRanges = any
    ? normalizeConsumptionTimeRanges(settings.consumptionTimeRanges).filter((k) => k !== 'custom')
    : [];
  const sig = `${any ? 1 : 0}${overview ? 1 : 0}${trend ? 1 : 0}${ranking ? 1 : 0}${congestion ? 1 : 0}${sources ? 1 : 0}${monthly ? 1 : 0}${safety ? 1 : 0}${modelBreakdown ? 1 : 0}${topConversations ? 1 : 0}${topWorkspaces ? 1 : 0}|${presetRanges.join(',')}`;
  return {
    any,
    overview,
    trend,
    ranking,
    congestion,
    sources,
    monthly,
    safety,
    modelBreakdown,
    topConversations,
    topWorkspaces,
    presetRanges,
    sig,
  };
}

export function normalizeStructurePresetSnapshot(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const hoverMetrics = normalizeHoverMetrics(s.hoverMetrics);
  const hoverMetricRows = normalizeHoverMetricRows(s.hoverMetricRows);
  const hoverMetricSizes = normalizeHoverMetricSizes(s.hoverMetricSizes, hoverMetrics);
  const overviewMetrics = normalizeOverviewMetrics(s.overviewMetrics);
  const overviewMetricRows = normalizeOverviewMetricRows(s.overviewMetricRows);
  const overviewMetricSizes = normalizeOverviewMetricSizes(s.overviewMetricSizes, overviewMetrics);
  return {
    topbarMultiSessionMode: normalizeTopbarMultiSessionMode(
      s.topbarMultiSessionMode,
      s.showTopbarMultiSession
    ),
    multiSessionCapsuleStyle: normalizeMultiSessionCapsuleStyle(s.multiSessionCapsuleStyle),
    topbarCapsuleSlots: normalizeTopbarCapsuleSlots(s.topbarCapsuleSlots),
    capsuleSlotConfigs: normalizeCapsuleSlotConfigs(s.capsuleSlotConfigs),
    capsuleItemZones: normalizeCapsuleItemZones(s.capsuleItemZones),
    capsuleHoverMode: normalizeCapsuleHoverMode(s.capsuleHoverMode),
    hoverInteractive: normalizeHoverInteractive(s.hoverInteractive),
    capsuleClickAction: normalizeCapsuleClickAction(s.capsuleClickAction),
    cliStatusLineSlots: normalizeCliStatusLineSlots(s.cliStatusLineSlots),
    cliSlotConfigs: normalizeCliSlotConfigs(s.cliSlotConfigs),
    hoverModules: normalizeHoverModules(s.hoverModules),
    hoverSyncOverviewMetrics: normalizeHoverSyncOverviewMetrics(s.hoverSyncOverviewMetrics),
    hoverMetrics,
    hoverMetricRows,
    hoverMetricSizes,
    hoverMetricTextMode: normalizeHoverMetricTextMode(s.hoverMetricTextMode),
    hoverModuleConfigs: normalizeHoverModuleConfigs(s.hoverModuleConfigs),
    overviewModules: normalizeOverviewModules(s.overviewModules),
    overviewMetrics,
    overviewMetricRows,
    overviewMetricSizes,
    overviewMetricTextMode: normalizeOverviewMetricTextMode(s.overviewMetricTextMode),
    overviewModuleConfigs: normalizeModuleConfigs(s.overviewModuleConfigs),
    quotaDisplayMode: normalizeQuotaDisplayMode(s.quotaDisplayMode),
    quotaResetTimeFormat: normalizeQuotaResetTimeFormat(s.quotaResetTimeFormat),
    quotaPaceMarker: normalizeQuotaPaceMarker(s.quotaPaceMarker),
    consumptionModules: normalizeConsumptionModules(s.consumptionModules),
    consumptionOverviewMetrics: normalizeConsumptionOverviewMetrics(s.consumptionOverviewMetrics),
    consumptionTimeRanges: normalizeConsumptionTimeRanges(s.consumptionTimeRanges),
    consumptionDefaultRange: normalizeConsumptionDefaultRange(s.consumptionDefaultRange),
    consumptionModuleConfigs: normalizeConsumptionModuleConfigs(s.consumptionModuleConfigs),
    stepTableColumns: normalizeStepTableColumns(s.stepTableColumns),
    stepColumnConfigs: normalizeStepColumnConfigs(s.stepColumnConfigs),
    metricStageRules: normalizeMetricStageRules(s.metricStageRules),
    contextChannelColors: normalizeContextChannelColors(s.contextChannelColors),
  };
}

export function normalizeStructurePresets(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = String(item.id || '').trim().slice(0, 48);
    const name = String(item.name || '').trim().slice(0, 32);
    if (!id || !name || seenIds.has(id) || id === 'default_full' || id === 'compact_focus') {
      continue;
    }
    seenIds.add(id);
    out.push({
      id,
      name,
      snapshot: normalizeStructurePresetSnapshot(item.snapshot),
    });
    if (out.length >= MAX_CUSTOM_STRUCTURE_PRESETS) break;
  }
  return out;
}

export const BUILT_IN_STRUCTURE_PRESETS = Object.freeze({
  default_full: Object.freeze(normalizeStructurePresetSnapshot({})),
  compact_focus: Object.freeze(
    normalizeStructurePresetSnapshot({
      topbarMultiSessionMode: 'running_only',
      multiSessionCapsuleStyle: 'dot_only',
      topbarCapsuleSlots: ['tps', 'quota_auto', 'context'],
      capsuleSlotConfigs: {
        tps: { density: 'compact', graphic: 'text' },
        quota_auto: { density: 'compact', graphic: 'ring' },
        context: { density: 'compact', graphic: 'ring' },
      },
      capsuleHoverMode: 'slot',
      hoverInteractive: true,
      capsuleClickAction: 'toggle_panel',
      hoverModules: ['context', 'quotas'],
      hoverSyncOverviewMetrics: false,
      hoverModuleConfigs: {
        context: {
          showAgentBadge: false,
          showAgentPills: false,
          legendMode: 'detailed_list',
          showFreeChannel: true,
        },
        quotas: {
          showRateHelp: false,
          showTierBadge: false,
          rowStyle: 'ring',
          showUsage: false,
          showLegend: false,
          showReservedBar: false,
        },
      },
      quotaDisplayMode: 'remaining',
      consumptionModules: ['overview', 'trend', 'ranking'],
      consumptionTimeRanges: ['cycle', 'today', '7d', '30d', 'all'],
      consumptionOverviewMetrics: ['total_tokens', 'est_cost', 'cache_hit_rate'],
      consumptionModuleConfigs: {
        overview: { showSegBar: false },
        ranking: { visibleTabs: ['models'], showTokenFoot: false, showPerfFoot: false },
      },
    })
  ),
});

export const NETWORK_PROXY_MODES = Object.freeze(['off', 'system', 'manual']);
export const DEFAULT_NETWORK_PROXY_MODE = 'system';
export const DEFAULT_NETWORK_PROXY_BYPASS = 'localhost,127.0.0.1,::1';

const NETWORK_PROXY_ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);
const NETWORK_PROXY_UNSAFE_URL_RE = /[\x00-\x1f\x7f\s'"`\\;$|&<>]/;
const NETWORK_PROXY_UNSAFE_BYPASS_RE = /[\x00-\x1f\x7f'"`\\$|&<>]/;
const NETWORK_PROXY_REQUIRED_LOOPBACK = Object.freeze(['localhost', '127.0.0.1', '::1']);

/**
 * 归一化应用独立代理模式（`'off'` | `'system'` | `'manual'`，默认 `'system'`）。
 *
 * @param {unknown} val
 * @returns {'off'|'system'|'manual'}
 */
export function normalizeNetworkProxyMode(val) {
  const clean = String(val ?? '').trim().toLowerCase();
  if (clean === 'off' || clean === 'disabled' || clean === 'none' || clean === 'false') {
    return 'off';
  }
  if (clean === 'manual' || clean === 'custom') return 'manual';
  if (clean === 'system' || clean === 'os') return 'system';
  return DEFAULT_NETWORK_PROXY_MODE;
}

/**
 * 将主机名规范化为 URL 主机格式（自动剥离多余方括号并为 IPv6 字面量补齐 `[...]`）。
 *
 * @param {unknown} rawHost
 * @returns {string}
 */
export function formatNetworkProxyHost(rawHost) {
  const clean = String(rawHost ?? '').trim().replace(/^\[|\]$/g, '');
  if (!clean) return '';
  return clean.includes(':') ? `[${clean}]` : clean;
}

/**
 * 校验并规范化代理服务器 URL（仅允许 `http://`、`https://`、`socks5://`、`socks5h://`，拒绝路径、查询参数与 Shell 元字符）。
 * 非法输入返回空字符串 `''`。
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeNetworkProxyUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || NETWORK_PROXY_UNSAFE_URL_RE.test(trimmed)) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  const proto = parsed.protocol.toLowerCase();
  if (!NETWORK_PROXY_ALLOWED_PROTOCOLS.has(proto)) return '';
  if (!parsed.hostname) return '';
  if (parsed.pathname && parsed.pathname !== '/') return '';
  if (parsed.search || parsed.hash) return '';
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return '';
  }
  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : '';
  const host = formatNetworkProxyHost(parsed.hostname);
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${proto}//${auth}${host}${port}`;
}

/**
 * 判断代理地址是否为合法值（允许空字符串表示未填）。
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isValidNetworkProxyUrl(raw) {
  if (typeof raw !== 'string') return false;
  if (!raw.trim()) return true;
  return Boolean(normalizeNetworkProxyUrl(raw));
}

/**
 * 脱敏展示代理 URL（隐藏可能包含的用户名密码）。
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function maskNetworkProxyUrl(raw) {
  const normalized = normalizeNetworkProxyUrl(raw);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    if (!parsed.username && !parsed.password) return normalized;
    const host = formatNetworkProxyHost(parsed.hostname);
    const port = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol.toLowerCase()}//***@${host}${port}`;
  } catch {
    return normalized;
  }
}

/**
 * 归一化代理绕过列表（`NO_PROXY`），强制前置保留 `localhost,127.0.0.1,::1` 防止本地回环被代理劫持。
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeNetworkProxyBypass(raw) {
  const str = typeof raw === 'string' ? raw : '';
  if (!str || str.length > 512 || NETWORK_PROXY_UNSAFE_BYPASS_RE.test(str)) {
    return DEFAULT_NETWORK_PROXY_BYPASS;
  }
  const seen = new Set();
  const ordered = [];
  const push = (item) => {
    const trimmed = String(item || '').trim();
    const clean = trimmed === '[::1]' ? '::1' : trimmed;
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) return;
    seen.add(key);
    ordered.push(clean);
  };
  for (const required of NETWORK_PROXY_REQUIRED_LOOPBACK) push(required);
  for (const part of str.split(/[,;\s]+/)) push(part);
  return ordered.join(',');
}

/**
 * 判断代理绕过列表字符串是否不包含非法控制/注入字符。
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isValidNetworkProxyBypass(raw) {
  if (typeof raw !== 'string') return false;
  return raw.length <= 512 && !NETWORK_PROXY_UNSAFE_BYPASS_RE.test(raw);
}

/**
 * 判断插件代理功能是否可用（已作为常规功能常驻开放，保留导出以维持向后兼容）。
 *
 * @returns {boolean}
 */
export function isNetworkProxyGateOpen() {
  return true;
}

/**
 * 判断插件代理当前是否处于有效启用状态（非 `'off'` 且手动模式具有有效地址）。
 *
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {boolean}
 */
export function isNetworkProxyFeatureActive(settings) {
  if (!settings || typeof settings !== 'object') return false;
  const mode = normalizeNetworkProxyMode(settings.networkProxyMode);
  if (mode === 'system') return true;
  if (mode === 'manual') return Boolean(normalizeNetworkProxyUrl(settings.networkProxyUrl));
  return false;
}

// ---------------------------------------------------------------------------
// 主会话 Prompt Cache 临期预警设置（纯本地估算、默认关闭、在运行设置中手动开启）
// ---------------------------------------------------------------------------

export const DEFAULT_PROMPT_CACHE_ALERT_ENABLED = false;
export const DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT = 50;
export const PROMPT_CACHE_MIN_CONTEXT_PCT_PRESETS = Object.freeze([
  0,
  20,
  30,
  40,
  50,
  60,
  70,
  80,
  90,
]);
export const DEFAULT_PROMPT_CACHE_WARN_BEFORE_SEC = 60;
export const PROMPT_CACHE_WARN_BEFORE_PRESETS = Object.freeze([30, 60, 90, 120, 180]);
export const DEFAULT_PROMPT_CACHE_OVERLAY_ALERT = true;
export const DEFAULT_PROMPT_CACHE_OVERLAY_GLOW = true;
export const DEFAULT_PROMPT_CACHE_DESKTOP_NOTIFY = false;
export const DEFAULT_PROMPT_CACHE_AUTO_COMPACT_ENABLED = false;
export const DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT = 60;
export const PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT_PRESETS = Object.freeze([
  30,
  40,
  50,
  60,
  70,
  80,
  90,
]);
export const DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC = 30;
export const PROMPT_CACHE_AUTO_COMPACT_BEFORE_PRESETS = Object.freeze([
  15,
  20,
  30,
  45,
  60,
  90,
  120,
]);
export const PROMPT_CACHE_FAMILIES = Object.freeze(['Claude', 'Gemini', 'GPT', 'Other']);
export const DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC = Object.freeze({
  Claude: 300,
  Gemini: 300,
  GPT: 300,
  Other: 0,
});
export const PROMPT_CACHE_TTL_PRESET_SECONDS = Object.freeze([
  0,
  120,
  180,
  240,
  300,
  480,
  600,
  900,
  1800,
  3600,
]);
export const MIN_PROMPT_CACHE_TTL_SEC = 60;
export const MAX_PROMPT_CACHE_TTL_SEC = 7200;
const MAX_PROMPT_CACHE_MODEL_OVERRIDES = 128;
const PROMPT_CACHE_MODEL_KEY_RE =
  /^(?:model:[a-z0-9][a-z0-9._-]{0,119}|MODEL_[A-Z0-9_]{1,120})$/;

export function normalizePromptCacheAlertEnabled(val) {
  return val === true;
}

export function normalizePromptCacheMinContextPct(val) {
  if (val === undefined || val === null || val === '') {
    return DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT;
  return Math.min(100, Math.round(num));
}

export function normalizePromptCacheWarnBeforeSec(val) {
  if (val === undefined || val === null || val === '') {
    return DEFAULT_PROMPT_CACHE_WARN_BEFORE_SEC;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_PROMPT_CACHE_WARN_BEFORE_SEC;
  return Math.max(15, Math.min(600, Math.round(num)));
}

export function normalizePromptCacheOverlayAlert(val) {
  return val !== false;
}

export function normalizePromptCacheOverlayGlow(val, fallback = DEFAULT_PROMPT_CACHE_OVERLAY_GLOW) {
  if (val === undefined || val === null) {
    return fallback !== false;
  }
  return val !== false;
}

export function normalizePromptCacheDesktopNotify(val) {
  return val === true;
}

export function normalizePromptCacheAutoCompactEnabled(val) {
  return val === true;
}

export function normalizePromptCacheAutoCompactMinContextPct(val) {
  if (val === undefined || val === null || val === '') {
    return DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT;
  return Math.min(100, Math.round(num));
}

export function normalizePromptCacheAutoCompactBeforeSec(val) {
  if (val === undefined || val === null || val === '') {
    return DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC;
  return Math.max(15, Math.min(300, Math.round(num)));
}

export function isPromptCacheAutoCompactGateOpen(settings) {
  return Boolean(
    isRiskyAutoCompactEntryOpen(settings) && settings.promptCacheAutoCompactRiskAccepted === true
  );
}

export function isPromptCacheAutoCompactActive(settings) {
  return (
    isPromptCacheAutoCompactGateOpen(settings) &&
    normalizePromptCacheAutoCompactEnabled(settings?.promptCacheAutoCompactEnabled)
  );
}

export function normalizePromptCacheTtlSeconds(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  if (num === 0) return 0;
  return Math.max(MIN_PROMPT_CACHE_TTL_SEC, Math.min(MAX_PROMPT_CACHE_TTL_SEC, Math.round(num)));
}

export function normalizePromptCacheFamilyTtlSec(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const family of PROMPT_CACHE_FAMILIES) {
    const defVal = DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC[family];
    const parsed = normalizePromptCacheTtlSeconds(src[family], defVal);
    out[family] = parsed === null ? defVal : parsed;
  }
  return out;
}

export function normalizePromptCacheModelTtlSec(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(src)) {
    if (count >= MAX_PROMPT_CACHE_MODEL_OVERRIDES) break;
    const key = String(rawKey || '').trim();
    if (!PROMPT_CACHE_MODEL_KEY_RE.test(key)) continue;
    const parsed = normalizePromptCacheTtlSeconds(rawVal, null);
    if (parsed === null) continue;
    out[key] = parsed;
    count += 1;
  }
  return out;
}

export function normalizePromptCacheFamilyName(rawFamily) {
  const text = String(rawFamily || '').trim().toLowerCase();
  if (text === 'claude' || text.includes('anthropic')) return 'Claude';
  if (text === 'gemini' || text.includes('google')) return 'Gemini';
  if (text === 'gpt' || text.includes('openai')) return 'GPT';
  return 'Other';
}

/**
 * 将主会话模型标识归一为与上下文窗口配置一致的 `model:<baseId>` 模型组 ID
 * （例如 `gemini-4-carbon-high` -> `model:gemini-4-carbon`、`claude-opus-5-5-max` -> `model:claude-opus-5-5`）。
 *
 * @param {{ modelKey?: string, modelUpstream?: string, modelLabel?: string }} [info]
 * @returns {string}
 */
export function derivePromptCacheModelGroupId({
  modelKey = '',
  modelUpstream = '',
  modelLabel = '',
} = {}) {
  const cleanUpstream = String(modelUpstream || '')
    .trim()
    .replace(/·(?:压缩|Compact)\s*$/iu, '')
    .replace(/\s*\[[^\]]+\]\s*$/, '')
    .trim()
    .toLowerCase();
  const pickSlug = (raw) => {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || /^model_placeholder_/i.test(s) || s === 'unknown') return '';
    const stripped = s
      .replace(/-(?:extra-high|extra-low|low|medium|high|xhigh|extra|max)$/i, '')
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    return stripped && /^[a-z0-9][a-z0-9._-]{0,119}$/.test(stripped) ? `model:${stripped}` : '';
  };
  const fromUpstream = pickSlug(cleanUpstream);
  if (fromUpstream) return fromUpstream;

  const cleanKey = String(modelKey || '').trim();
  if (/^MODEL_[A-Z0-9_]{1,120}$/.test(cleanKey) && cleanKey !== 'MODEL_UNSPECIFIED' && cleanKey !== 'MODEL_UNKNOWN') {
    return cleanKey;
  }
  const fromKey = pickSlug(cleanKey);
  if (fromKey) return fromKey;

  const cleanLabel = String(modelLabel || '')
    .trim()
    .replace(/\s*\[[^\]]+\]\s*$/, '')
    .replace(/\s*\((?:Max|XHigh|High|Medium|Low|Extra[ -]High|Extra[ -]Low|Extra)\)\s*$/i, '')
    .trim();
  return pickSlug(cleanLabel);
}

/**
 * 按「模型组精确覆盖 > 原始模型键覆盖 > 模型家族默认」解析主会话当前模型的参考缓存时间（秒）。
 *
 * @param {{ modelGroupId?: string, modelKey?: string, modelFamily?: string } | null | undefined} info
 * @param {Record<string, unknown> | null | undefined} settings
 * @returns {{ ttlSec: number, source: 'model' | 'family' | 'disabled', family: string, familyDefaultSec: number }}
 */
export function resolvePromptCacheTtlSec(info, settings = null) {
  const family = normalizePromptCacheFamilyName(info?.modelFamily);
  const familyMap = normalizePromptCacheFamilyTtlSec(settings?.promptCacheFamilyTtlSec);
  const modelMap = normalizePromptCacheModelTtlSec(settings?.promptCacheModelTtlSec);
  const familyDefaultSec = Number(familyMap[family] ?? 0);
  const groupId = String(info?.modelGroupId || '').trim();
  const modelKey = String(info?.modelKey || '').trim();

  if (groupId && Object.prototype.hasOwnProperty.call(modelMap, groupId)) {
    const val = Number(modelMap[groupId]);
    return {
      ttlSec: val,
      source: val > 0 ? 'model' : 'disabled',
      family,
      familyDefaultSec,
    };
  }
  if (groupId.endsWith('-thinking')) {
    const baseGroupId = groupId.slice(0, -'-thinking'.length);
    if (baseGroupId && Object.prototype.hasOwnProperty.call(modelMap, baseGroupId)) {
      const val = Number(modelMap[baseGroupId]);
      return {
        ttlSec: val,
        source: val > 0 ? 'model' : 'disabled',
        family,
        familyDefaultSec,
      };
    }
  }
  if (modelKey && Object.prototype.hasOwnProperty.call(modelMap, modelKey)) {
    const val = Number(modelMap[modelKey]);
    return {
      ttlSec: val,
      source: val > 0 ? 'model' : 'disabled',
      family,
      familyDefaultSec,
    };
  }
  return {
    ttlSec: familyDefaultSec,
    source: familyDefaultSec > 0 ? 'family' : 'disabled',
    family,
    familyDefaultSec,
  };
}
