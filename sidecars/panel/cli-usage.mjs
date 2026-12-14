#!/usr/bin/env node
/**
 * @fileoverview Antigravity Usage Monitor 独立终端历史会话与用量查询命令行 (`cli-usage.mjs`)。
 *
 * 直接只读复用本插件永久 SQLite 账本（`trajectory_store.sqlite`）、跨端本地会话 `.db` 与
 * `cli-status-snapshot.json`，提供零守护依赖、零配额消耗的终端查询体验：
 *   node sidecars/panel/cli-usage.mjs [overview|history|models|steps|quota] [flags]
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveCandidateDataDirs } from './backend/cli/install.mjs';
import {
  CLI_SGR_PALETTE,
  cliDisplayWidth,
  detectCliAsciiGlyphs,
  detectCliHostLocale,
} from './backend/cli/terminal.mjs';
import {
  ensureCliUsageHookConfigured,
  getCliUsageHookRuntimeStatus,
} from './backend/cli/usage-hook-config.mjs';
import { renderCliUsageReport } from './backend/cli/usage-render.mjs';
import { generateCliUsageReport } from './backend/cli/usage-report.mjs';
import { DATA_DIR, SETTINGS_FILE } from './backend/core/environment.mjs';
import { isDirectEntryScript } from './backend/core/paths.mjs';
import { normalizeFullSettings } from './backend/settings/schema.mjs';
import { loadSettings } from './backend/settings/store.mjs';
import { loadJson, saveJson } from './backend/storage/cache/json-files.mjs';
import {
  normalizeSearchAppSource,
  searchInMemoryTrajectoryEntries,
  searchLedgerSqliteFile,
} from './backend/storage/ledger/search.mjs';
import {
  CLI_USAGE_RANGES,
  CLI_USAGE_SOURCES,
  CLI_USAGE_VIEWS,
} from './shared/cli-usage-triggers.mjs';
import {
  normalizeLanguageSetting,
  resolveLocaleFromLanguageTag,
} from './shared/settings-normalization.mjs';

const VIEW_ALIASES = Object.freeze({
  overview: 'overview',
  summary: 'overview',
  history: 'history',
  hist: 'history',
  models: 'models',
  model: 'models',
  steps: 'steps',
  step: 'steps',
  session: 'steps',
  quota: 'quota',
  quotas: 'quota',
  search: 'search',
  find: 'search',
});

/**
 * 解析 `cli-usage.mjs` 命令行参数。
 *
 * @param {string[]} [argv=[]]
 */
export function parseCliUsageArgs(argv = []) {
  const out = {
    view: '',
    range: '',
    source: 'all',
    session: '',
    search: '',
    limit: null,
    includeDeleted: false,
    watch: false,
    watchSec: 2,
    json: false,
    language: '',
    currency: '',
    width: 0,
    noColor: false,
    ascii: false,
    unicode: false,
    installHook: false,
    uninstallHook: false,
    hookStatus: false,
    help: false,
    error: '',
  };

  const searchPositional = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i] || '').trim();
    if (!raw) continue;
    if (raw === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (afterDoubleDash || !raw.startsWith('-')) {
      const mappedView = !afterDoubleDash ? VIEW_ALIASES[raw.toLowerCase()] : '';
      if (mappedView && !out.view) {
        out.view = mappedView;
        continue;
      }
      if (out.view === 'search') {
        searchPositional.push(raw);
        continue;
      }
      out.error = `Unknown argument: ${raw}`;
      return out;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const readVal = (allowDashValue = false) => {
      if (eqIdx > 0) return raw.slice(eqIdx + 1).trim();
      if (i + 1 < argv.length && (allowDashValue || !String(argv[i + 1]).startsWith('-'))) {
        i += 1;
        return String(argv[i] || '').trim();
      }
      return '';
    };

    if (flag === '--help' || flag === '-h') out.help = true;
    else if (flag === '--json') out.json = true;
    else if (flag === '--no-color') out.noColor = true;
    else if (flag === '--ascii') out.ascii = true;
    else if (flag === '--unicode') out.unicode = true;
    else if (flag === '--include-deleted') out.includeDeleted = true;
    else if (flag === '--install-hook') out.installHook = true;
    else if (flag === '--uninstall-hook') out.uninstallHook = true;
    else if (flag === '--hook-status') out.hookStatus = true;
    else if (flag === '--watch' || flag === '-w') {
      out.watch = true;
      const maybeSec =
        eqIdx > 0
          ? raw.slice(eqIdx + 1).trim()
          : i + 1 < argv.length && /^\d+(?:\.\d+)?$/.test(String(argv[i + 1]).trim())
            ? String(argv[++i]).trim()
            : '';
      if (maybeSec) {
        const sec = Number(maybeSec);
        if (!Number.isFinite(sec) || sec < 1 || sec > 300) {
          out.error = `Invalid --watch interval (expected 1..300 seconds): ${maybeSec}`;
          return out;
        }
        out.watchSec = sec;
      }
    } else if (flag === '--range' || flag === '-r') {
      const val = readVal().toLowerCase();
      if (!CLI_USAGE_RANGES.includes(val)) {
        out.error = `Invalid --range "${val}" (allowed: ${CLI_USAGE_RANGES.join(', ')})`;
        return out;
      }
      out.range = val;
    } else if (flag === '--source') {
      const val = readVal().toLowerCase();
      const mapped = val === 'standalone' || val === 'desktop' ? 'app' : val;
      if (!CLI_USAGE_SOURCES.includes(mapped)) {
        out.error = `Invalid --source "${val}" (allowed: ${CLI_USAGE_SOURCES.join(', ')})`;
        return out;
      }
      out.source = mapped;
    } else if (flag === '--session' || flag === '-s') {
      const val = readVal();
      if (!val) {
        out.error = 'Missing value for --session';
        return out;
      }
      out.session = val;
    } else if (flag === '--search' || flag === '-q') {
      const val = readVal(true);
      if (!val) {
        out.error = 'Missing value for --search';
        return out;
      }
      out.search = val;
    } else if (flag === '--limit' || flag === '-n') {
      const val = readVal();
      const num = Number(val);
      if (!Number.isInteger(num) || num < 1 || num > 100) {
        out.error = `Invalid --limit "${val}" (expected integer 1..100)`;
        return out;
      }
      out.limit = num;
    } else if (flag === '--lang' || flag === '--language') {
      const val = readVal();
      if (!val) {
        out.error = `Missing value for ${flag}`;
        return out;
      }
      out.language = val;
    } else if (flag === '--currency') {
      const val = readVal();
      if (!val) {
        out.error = 'Missing value for --currency';
        return out;
      }
      out.currency = val;
    } else if (flag === '--width') {
      const val = readVal();
      const num = Number(val);
      if (!Number.isInteger(num) || num < 40 || num > 240) {
        out.error = `Invalid --width "${val}" (expected integer 40..240)`;
        return out;
      }
      out.width = num;
    } else {
      out.error = `Unknown option: ${flag}`;
      return out;
    }
  }

  if (searchPositional.length > 0) {
    const joined = searchPositional.join(' ').trim();
    out.search = out.search ? `${out.search} ${joined}`.trim() : joined;
  }

  if (!out.view) {
    if (out.session) out.view = 'steps';
    else if (out.search) out.view = 'history';
    else out.view = 'overview';
  }
  if (out.view === 'search' && !out.search && !out.help) {
    out.error = 'Missing search query (usage: cli-usage.mjs search "<query>")';
    return out;
  }
  if (!out.range) {
    out.range = out.view === 'history' ? 'all' : '7d';
  }
  return out;
}

export function formatCliUsageHelp() {
  return [
    'Antigravity Usage Monitor - CLI Usage & History Viewer',
    'Reads the plugin SQLite ledger, local CLI/App/IDE SQLite DBs, and cached quota snapshot (read-only).',
    '',
    'Usage:',
    '  node sidecars/panel/cli-usage.mjs [view] [options]',
    '',
    `Views: ${[...CLI_USAGE_VIEWS, 'search'].join(' | ')} (default: overview)`,
    '  overview                  Current/latest session, Today/7d/30d/All totals, 14d sparkline, models & quotas',
    '  history                   Recent historical sessions across CLI / App / IDE',
    '  search <query>            Full-text FTS5 search across titles, user prompts, artifacts & workspaces',
    '  models                    Per-model calls, tokens, cache hit, TPS, TTFT, cost & true share %',
    '  steps | session           Detailed metrics and recent model steps for one conversation',
    '  quota                     Cached multi-pool 5h & weekly quota status',
    '',
    'Options:',
    `  --range, -r <window>      ${CLI_USAGE_RANGES.join('|')} (default: 7d, history: all)`,
    `  --source <client>         ${CLI_USAGE_SOURCES.join('|')} (default: all)`,
    '  --session, -s <id|prefix> Inspect a specific conversation by UUID or short prefix',
    '  --search, -q <text>       Filter history by title, workspace, model, or ID',
    '  --limit, -n <1..100>      Max rows for history / steps (default: 12)',
    '  --include-deleted         Include archived/deleted ledger sessions in history view',
    '  --watch, -w [seconds]     Auto-refresh every N seconds (default: 2, Ctrl+C to stop)',
    '  --json                    Print structured JSON output',
    '  --lang <locale>           Override language (zh-CN|zh-TW|en-US|ja-JP|ko-KR|de-DE|fr-FR|vi-VN|ru-RU|auto)',
    '  --currency <code>         Override secondary currency (auto|USD|CNY|TWD|JPY|KRW|EUR|...)',
    '  --width <40..240>         Override layout width in columns',
    '  --no-color                Disable ANSI colors (also honors NO_COLOR and TERM=dumb)',
    '  --ascii | --unicode       Force ASCII-only or Unicode symbols (default: auto)',
    '',
    'Optional in-CLI #usage hook (~/.gemini/config/hooks.json):',
    '  --install-hook            Register PreInvocation hook for #usage / #history / #models / #steps / #quota',
    '  --uninstall-hook          Remove managed PreInvocation hook cleanly',
    '  --hook-status             Print current managed hook status as JSON',
  ].join('\n');
}

function buildPublicJsonOutput(report) {
  return {
    timestamp: new Date(report.nowMs).toISOString(),
    view: report.view,
    range: report.range,
    source: report.source,
    hasData: report.hasData,
    isCurrentSession: report.isCurrentSession,
    session: report.session,
    windows: report.windows,
    daily14: report.daily14,
    models: report.models,
    sources: report.sources,
    workspaces: report.workspaces,
    history: report.history,
    historyTotalCount: report.historyTotalCount,
    quotas: report.quotas,
    diagnostics: report.diagnostics,
  };
}

const CLI_SEARCH_COPY = Object.freeze({
  'zh-CN': {
    heading: '本地记忆检索',
    noMatches: '未找到匹配的会话、提问或产物记录。',
    steps: '步',
    untitled: '(未命名会话)',
    matchedIn: { title: '标题命中', prompt: '提问命中', artifact: '产物命中', workspace: '工作区命中' },
    srcLabels: { cli: 'CLI', app: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'zh-TW': {
    heading: '本機記憶檢索',
    noMatches: '未找到符合的對話、提問或產物紀錄。',
    steps: '步',
    untitled: '(未命名對話)',
    matchedIn: { title: '標題命中', prompt: '提問命中', artifact: '產物命中', workspace: '工作區命中' },
    srcLabels: { cli: 'CLI', app: 'App', ide: 'IDE', ssh: 'SSH' },
  },
  'en-US': {
    heading: 'Session Search',
    noMatches: 'No matching conversations, prompts, or artifacts found.',
    steps: 'steps',
    untitled: '(untitled)',
    matchedIn: { title: 'Title', prompt: 'Prompt', artifact: 'Artifact', workspace: 'Workspace' },
    srcLabels: { cli: 'CLI', app: 'App', ide: 'IDE', ssh: 'SSH' },
  },
});

function cliSearchTruncateCols(text, maxCols) {
  const str = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (maxCols <= 0 || cliDisplayWidth(str) <= maxCols) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const w = cliDisplayWidth(ch) || 1;
    if (used + w > maxCols - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

function cliSearchFormatTime(tsMs, nowMs) {
  if (!tsMs || !Number.isFinite(tsMs) || tsMs <= 0) return '--';
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;
}

function cliSearchHighlightSnippet(snippet, matchRanges, { color = false, maxCols = 96 } = {}) {
  const truncated = cliSearchTruncateCols(snippet, maxCols);
  if (!color || !Array.isArray(matchRanges) || matchRanges.length === 0) return truncated;
  const pal = CLI_SGR_PALETTE;
  const highlightStart = `${pal.bold}${pal.warn}`;
  let out = '';
  let cursor = 0;
  for (const r of matchRanges) {
    const start = Math.max(cursor, Math.min(truncated.length, Number(r?.start || 0)));
    const end = Math.max(start, Math.min(truncated.length, Number(r?.end || 0)));
    if (end <= start) continue;
    if (start > cursor) out += truncated.slice(cursor, start);
    out += `${highlightStart}${truncated.slice(start, end)}${pal.reset}`;
    cursor = end;
  }
  if (cursor < truncated.length) out += truncated.slice(cursor);
  return out;
}

/**
 * Runs local FTS5 session search using the shared ledger search engine (strictly read-only).
 *
 * @param {{
 *   query: string,
 *   source?: string,
 *   limit?: number|null,
 *   includeArchived?: boolean,
 *   dataDir?: string,
 *   geminiBase?: string,
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   nowMs?: number,
 * }} options
 */
export function runCliSessionSearch({
  query = '',
  source = 'all',
  limit = 15,
  includeArchived = true,
  dataDir = '',
  geminiBase = '',
  env = process.env,
  homeDir = homedir(),
  nowMs = Date.now(),
} = {}) {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 15)));
  const sourceFilter = normalizeSearchAppSource(source, { allowAll: true });
  const effectiveGeminiBase =
    String(geminiBase || '').trim() ||
    String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() ||
    join(homeDir, '.gemini');
  const brainDirs = ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-idea'].map((dirName) =>
    join(effectiveGeminiBase, dirName, 'brain')
  );
  const explicitDataDir = String(dataDir || '').trim();
  const candidateDataDirs = explicitDataDir
    ? [explicitDataDir]
    : resolveCandidateDataDirs({
        env,
        homeDir,
        defaultDataDir: DATA_DIR,
      });

  const mergedByLower = new Map();
  let engine = 'none';
  let sawLedgerFile = false;

  for (const dir of candidateDataDirs) {
    const sqlitePath = join(dir, 'trajectory_store.sqlite');
    if (existsSync(sqlitePath)) {
      sawLedgerFile = true;
      const res = searchLedgerSqliteFile(sqlitePath, {
        query,
        limit: safeLimit,
        source: sourceFilter,
        includeArchived,
        readOnly: true,
        brainDirs,
      });
      if (engine === 'none' && res.engine && res.engine !== 'none') engine = res.engine;
      for (const item of res.results || []) {
        const key = String(item.cascadeId || '').toLowerCase();
        if (!key) continue;
        const prev = mergedByLower.get(key);
        if (!prev || Number(item.updatedAtMs || 0) > Number(prev.updatedAtMs || 0)) {
          mergedByLower.set(key, item);
        }
      }
      continue;
    }
    const legacyJson = join(dir, 'trajectory_usage_cache.json');
    if (!sawLedgerFile && existsSync(legacyJson)) {
      const parsed = loadJson(legacyJson, null);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const res = searchInMemoryTrajectoryEntries(Object.entries(parsed), {
          query,
          limit: safeLimit,
          source: sourceFilter,
          includeArchived,
          brainDirs,
        });
        if (engine === 'none') engine = res.engine;
        for (const item of res.results || []) {
          const key = String(item.cascadeId || '').toLowerCase();
          if (key && !mergedByLower.has(key)) mergedByLower.set(key, item);
        }
      }
    }
  }

  const results = Array.from(mergedByLower.values()).slice(0, safeLimit);
  let settingsLang = 'auto';
  try {
    settingsLang = loadSettings()?.language || 'auto';
  } catch {
    settingsLang = 'auto';
  }

  return {
    timestamp: new Date(nowMs).toISOString(),
    nowMs,
    view: 'search',
    query: String(query || '').trim(),
    source: sourceFilter,
    limit: safeLimit,
    engine,
    total: results.length,
    results,
    settingsLanguage: settingsLang,
  };
}

export function renderCliSearchOutput(
  searchResult,
  { language = '', color = false, ascii, width = 80 } = {}
) {
  const pal = CLI_SGR_PALETTE;
  const useAscii = typeof ascii === 'boolean' ? ascii : detectCliAsciiGlyphs();
  const rawLang = String(language || '').trim();
  const locale =
    rawLang && rawLang.toLowerCase() !== 'auto'
      ? resolveLocaleFromLanguageTag(rawLang, 'en-US')
      : normalizeLanguageSetting(searchResult?.settingsLanguage) === 'auto'
        ? detectCliHostLocale()
        : normalizeLanguageSetting(searchResult?.settingsLanguage);
  const w = CLI_SEARCH_COPY[locale] || CLI_SEARCH_COPY['en-US'];
  const maxWidth = Math.max(48, Math.min(160, Math.floor(Number(width) || 80)));
  const ruleWidth = Math.min(maxWidth, 68);
  const paint = (text, sgr) => (color && sgr ? `${sgr}${text}${pal.reset}` : String(text));
  const bold = (text, sgr = pal.bright) => (color ? `${pal.bold}${sgr}${text}${pal.reset}` : String(text));
  const dim = (text) => paint(text, pal.dim);
  const muted = (text) => paint(text, pal.muted);

  const srcBadge =
    searchResult?.source && searchResult.source !== 'all'
      ? ` · ${w.srcLabels[searchResult.source] || searchResult.source}`
      : '';
  const list = Array.isArray(searchResult?.results) ? searchResult.results : [];
  const lines = [
    `${bold(`Usage Monitor · ${w.heading}`, pal.accent)}${dim(` · "${searchResult?.query || ''}" (${list.length})${srcBadge}`)}`,
    dim((useAscii ? '-' : '─').repeat(ruleWidth)),
  ];

  if (list.length === 0) {
    lines.push(muted(w.noMatches));
    return lines.join('\n');
  }

  const nowMs = Number(searchResult?.nowMs || Date.now());
  for (const item of list) {
    const timeStr = cliSearchFormatTime(item.updatedAtMs, nowMs);
    const srcTag = w.srcLabels[item.appSource] || item.appSource || 'App';
    const titleStr = cliSearchTruncateCols(item.title || w.untitled, Math.max(18, maxWidth - 36));
    const shortId = String(item.cascadeId || '').slice(0, 8);
    const stepsPart = item.stepCount > 0 ? ` (${item.stepCount} ${w.steps})` : '';
    lines.push(
      `${dim(timeStr)}  ${muted(`[${srcTag}]`)}  ${bold(titleStr)}${dim(`${stepsPart}  ${shortId}`)}`
    );
    const baseMatchLabel = w.matchedIn[item.matchedIn] || w.matchedIn.prompt;
    const matchBadge =
      item.matchedIn === 'prompt' && item.matchedStepIndex != null
        ? `[${baseMatchLabel} #${item.matchedStepIndex}]`
        : `[${baseMatchLabel}]`;
    const badgeColor =
      item.matchedIn === 'prompt'
        ? pal.accent
        : item.matchedIn === 'artifact'
          ? pal.good
          : pal.muted;
    const snippetMaxCols = Math.max(24, maxWidth - cliDisplayWidth(matchBadge) - 5);
    const snippetStr = cliSearchHighlightSnippet(item.snippet || item.workspacePath || '', item.matchRanges, {
      color,
      maxCols: snippetMaxCols,
    });
    lines.push(`  ${paint(matchBadge, badgeColor)} ${snippetStr}`);
  }

  const out = lines.join('\n');
  return useAscii ? out.replace(/[·─…]/g, (ch) => (ch === '·' ? '|' : ch === '─' ? '-' : '.')) : out;
}

function syncHookPreferenceSetting(enabled) {
  try {
    const current = loadSettings();
    if (Boolean(current.enableCliUsageHook) === Boolean(enabled)) return;
    const updated = normalizeFullSettings({
      ...current,
      enableCliUsageHook: Boolean(enabled),
    });
    saveJson(SETTINGS_FILE, updated);
  } catch {
    // 忽略无写权限环境下的设置同步失败
  }
}

export async function runCliUsageMain(argv = process.argv.slice(2)) {
  const args = parseCliUsageArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n\n${formatCliUsageHelp()}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    process.stdout.write(`${formatCliUsageHelp()}\n`);
    return;
  }
  if (args.hookStatus) {
    process.stdout.write(`${JSON.stringify(getCliUsageHookRuntimeStatus())}\n`);
    return;
  }
  if (args.installHook) {
    const res = ensureCliUsageHookConfigured({
      enabled: true,
      allowWithoutCliDir: true,
    });
    if (res?.updated || res?.alreadyConfigured) {
      syncHookPreferenceSetting(true);
    } else if (
      res?.reason === 'invalid_json' ||
      res?.reason === 'non_object_json' ||
      res?.reason === 'io_error'
    ) {
      process.exitCode = 1;
    }
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return;
  }
  if (args.uninstallHook) {
    const res = ensureCliUsageHookConfigured({ enabled: false });
    if (res?.updated || res?.alreadyRemoved) {
      syncHookPreferenceSetting(false);
    } else if (
      res?.reason === 'invalid_json' ||
      res?.reason === 'non_object_json' ||
      res?.reason === 'io_error'
    ) {
      process.exitCode = 1;
    }
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return;
  }

  const isStdoutTty = process.stdout.isTTY === true;
  const colorEnabled =
    !args.noColor &&
    isStdoutTty &&
    process.env.TERM !== 'dumb' &&
    (!Object.prototype.hasOwnProperty.call(process.env, 'NO_COLOR') ||
      String(process.env.NO_COLOR || '') === '');
  const useAscii = args.ascii || (!args.unicode && detectCliAsciiGlyphs());
  const effectiveWidth =
    args.width ||
    (Number.isInteger(process.stdout.columns) && process.stdout.columns > 0
      ? process.stdout.columns
      : 80);

  const renderOnce = () => {
    if (args.view === 'search') {
      const searchResult = runCliSessionSearch({
        query: args.search,
        source: args.source,
        limit: args.limit ?? 15,
      });
      if (args.json) {
        const { nowMs: _nowMs, settingsLanguage: _settingsLanguage, ...publicJson } = searchResult;
        return `${JSON.stringify(publicJson)}\n`;
      }
      return `${renderCliSearchOutput(searchResult, {
        language: args.language,
        color: colorEnabled,
        ascii: useAscii,
        width: effectiveWidth,
      })}\n`;
    }
    const report = generateCliUsageReport({
      view: args.view,
      snapshotOnly: args.view === 'quota' && !args.json,
      range: args.range,
      source: args.source,
      conversationId: args.session,
      sessionLabelMode: args.session ? 'selected' : 'recent',
      search: args.search,
      limit: args.limit,
      includeDeleted: args.includeDeleted,
    });
    if (args.json) {
      return `${JSON.stringify(buildPublicJsonOutput(report))}\n`;
    }
    return `${renderCliUsageReport(report, {
      language: args.language,
      currency: args.currency,
      color: colorEnabled,
      ascii: useAscii,
      width: effectiveWidth,
      forHook: false,
    })}\n`;
  };

  if (!args.watch) {
    process.stdout.write(renderOnce());
    return;
  }

  // 非重叠串行定时刷新循环，避免慢磁盘环境下 setInterval 回调堆积
  let stopped = false;
  let timer = null;

  await new Promise((resolveDone) => {
    const onSignal = () => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      resolveDone();
    };
    const step = () => {
      if (stopped) {
        resolveDone();
        return;
      }
      const frame = renderOnce();
      if (!args.json && isStdoutTty) {
        process.stdout.write(`\x1b[H\x1b[2J${frame}`);
      } else {
        process.stdout.write(frame);
      }
      if (stopped) {
        resolveDone();
        return;
      }
      timer = setTimeout(step, Math.round(args.watchSec * 1000));
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    step();
  });
}

const isDirectEntry =
  isDirectEntryScript(import.meta.url) || import.meta.url.endsWith('#autorun');

if (isDirectEntry) {
  runCliUsageMain().catch((err) => {
    process.stderr.write(`Usage Monitor CLI error: ${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
