/** @fileoverview 安全审查日志格式、模型标识、步骤关联与时间窗口汇总。 */



export const SM_STATE_SCHEMA_VERSION = 1;
export const SM_REVIEW_EVENTS_SCHEMA = 3;
export const SM_MODEL_BREAKDOWN_SCHEMA = 1;
export const SM_CHARS_PER_TOKEN_MID = 3.5;
export const SM_MAX_MODEL_ALIASES = 32;
export const SM_SCAN_MIN_INTERVAL_MS = 4000;
export const SM_PERSIST_MIN_INTERVAL_MS = 60_000;
export const SM_PERSIST_URGENT_MIN_INTERVAL_MS = 5_000;
export const SM_READ_CHUNK_BYTES = 256 * 1024;
export const SM_MAX_INITIAL_TAIL_BYTES = 32 * 1024 * 1024;
export const SM_MAX_BYTES_PER_SCAN = 16 * 1024 * 1024;
export const SM_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SM_FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SM_DAY_MS = 24 * 60 * 60 * 1000;
export const SM_MAX_RECENT_HEAVY_EVENTS = 512;
export const SM_MAX_RECENT_REVIEW_EVENTS = 2000;
export const SM_MAX_REVIEW_REASON_CHARS = 320;
export const SM_STEP_MAX_REASONS = 2;
export const SM_MAX_ACTIVE_TIDS = 256;
export const SM_ACTIVE_TID_TTL_MS = 5 * 60 * 1000;
export const SM_MAX_CLI_LOG_FILES = 16;
export const SM_FLASH_LITE_5H_WARN_THRESHOLD = 3600;
export const SM_HEAVY_BURST_15M_COUNT = 5;
export const SM_HEAVY_LARGE_TRAJ_CHARS = 150_000;

export const SM_CONJOINED_SPLIT_RE =
  /(?=(?:ERROR:\s+logging before google\.Init:\s+)?[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d{3,6}\s+\d+\s+[A-Za-z0-9_.-]+:\d+\])/;
export const SM_GLOG_HEADER_RE =
  /^(?:ERROR:\s+logging before google\.Init:\s+)?([IWEF])(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3,6})\s+(\d+)\s+([A-Za-z0-9_.-]+):\d+\]\s*(.*)$/;
export const SM_TRAJ_LEN_RE = /^LLM Monitor ([^:]+):\s*Trajectory formatted,\s*length:\s*(\d+)/;
export const SM_RESP_LEN_RE = /^LLM Monitor ([^:]+):\s*LLM response received,\s*length:\s*(\d+)/;
export const SM_START_EVAL_RE = /^LLM Monitor ([^:]+):\s*Starting evaluation\b/;
export const SM_CALLING_LLM_RE = /^LLM Monitor ([^:]+):\s*Calling LLM\s*\(model:\s*([^)]+)\)/;
export const SM_EVAL_COMPLETE_RE =
  /^LLM Monitor ([^:]+):\s*Evaluation complete\.\s*Triggered:\s*(true|false)\b(?:.*?Severity:\s*(\d+))?(?:.*?Confidence:\s*(\d+))?/i;
export const SM_RUNNER_FALLBACK_RE =
  /^Monitor ([^:]+):\s*parent\s+sir_flash_lite\s+failed,\s*running it anyway\b/i;
export const SM_RUNNER_FINISHED_RE =
  /^Monitor\s+([^\s:]+)\s+FINISHED:\s*triggered=(true|false)\b(?:.*?\breason="((?:\\.|[^"\\])*)")?.*?\bduration=([0-9.]+)(ns|µs|us|ms|s)\b/i;
export const SM_TOOL_SAFETY_TRIGGERED_RE =
  /^Monitor\s+agy_tool_safety\s+FINISHED:\s*triggered=true\b.*?\breason="((?:\\.|[^"\\])*)"/i;
const SM_RISK_SIGNAL_RE = /\b(?:Risk\s+Signal|Signal)\s+([A-Z])\b/gi;
export const SM_ERROR_MODEL_RE = /\bfor model\s+([a-z0-9][a-z0-9._-]{2,64})\b/i;
export const SM_MODEL_ENUM_RE = /^MODEL_(?:TIER|PLACEHOLDER)_/i;
const SM_STRICT_429_RE =
  /RESOURCE_EXHAUSTED|(?:http(?:\/\d(?:\.\d)?)?\s+status|status(?:_?code)?|http\s+error|error\s+code|code|got\s+status|returned)\s*[:=]?\s*429\b|\bhttp\s*429\b|\b429\s+too\s+many\s+requests\b/i;

export function smIsHeavyMonitor(name, model = '') {
  const n = String(name || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  return n.includes('severe_internal_risks') || m.includes('sonar');
}

export function smIsFlashLiteMonitor(name, model = '') {
  const n = String(name || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  return n.includes('sir_flash_lite') || m.includes('flash_lite');
}

export function smFastLineMayMatch(line) {
  if (!line || line.length < 24) return false;
  return (
    line.includes('LLM Monitor ') ||
    line.includes('streamGenerateContent') ||
    line.includes('Monitor ') ||
    line.includes('RESOURCE_EXHAUSTED') ||
    line.includes('parent sir_flash_lite') ||
    line.includes('running it anyway') ||
    line.includes('429')
  );
}

export function smIsStrictRateLimit429Line(sourceFile, msg) {
  const src = String(sourceFile || '').toLowerCase();
  if (src.includes('csrf_interceptor.go')) return false;
  let candidate = String(msg || '');
  if (!candidate) return false;
  if (src.includes('runner.go') && candidate.includes('reason=')) {
    candidate = candidate.replace(/reason="(?:\\.|[^"\\])*"/g, 'reason=""');
  }
  if (!candidate.includes('429') && !candidate.includes('RESOURCE_EXHAUSTED')) {
    return false;
  }
  return SM_STRICT_429_RE.test(candidate);
}

export function smParseDurationMs(rawVal, unit) {
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num < 0) return 0;
  const u = String(unit || '').toLowerCase();
  if (u === 's') return Math.round(num * 1000);
  if (u === 'ms') return Math.round(num);
  if (u === 'us' || u === 'µs') return Math.round(num / 1000);
  if (u === 'ns') return Math.round(num / 1_000_000);
  return 0;
}

export function smParseGlogTimestampMs(monthStr, dayStr, hourStr, minStr, secStr, fracStr, refMs) {
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const min = Number(minStr);
  const sec = Number(secStr);
  if (
    !Number.isFinite(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isFinite(day) ||
    day < 1 ||
    day > 31
  ) {
    return 0;
  }
  const fracPadded = String(fracStr || '0').padEnd(3, '0').slice(0, 3);
  const ms = Number(fracPadded) || 0;
  const safeRef = Number.isFinite(refMs) && refMs > 0 ? refMs : Date.now();
  const refDate = new Date(safeRef);
  let year = refDate.getFullYear();
  let ts = new Date(year, month - 1, day, hour, min, sec, ms).getTime();
  if (!Number.isFinite(ts)) return 0;
  // 处理跨年日志边界（12 月旧日志在 1 月被读取，或反之）
  if (ts > safeRef + 2 * SM_DAY_MS) {
    ts = new Date(year - 1, month - 1, day, hour, min, sec, ms).getTime();
  } else if (ts < safeRef - 300 * SM_DAY_MS) {
    ts = new Date(year + 1, month - 1, day, hour, min, sec, ms).getTime();
  }
  return Number.isFinite(ts) ? ts : 0;
}

export function smIsConcreteModelId(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length < 3 || s.length > 80) return false;
  if (SM_MODEL_ENUM_RE.test(s)) return false;
  if (/^(?:sir_|severe_|agy_|unknown|default)/i.test(s)) return false;
  if (!/^[a-z0-9][a-z0-9._/-]*[a-z0-9]$/i.test(s)) return false;
  // Require both a letter and a version/family separator or digit so plain English words (e.g. "catalog") or bare status codes (e.g. "503") are never accepted as model IDs.
  return /[a-z]/i.test(s) && /[-./\d]/.test(s);
}

function smNormalizeModelSlug(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^safety-/i, '');
  if (SM_MODEL_ENUM_RE.test(s)) {
    s = s.replace(SM_MODEL_ENUM_RE, '').replace(/_/g, '-');
  } else {
    s = s.replace(/_/g, '-');
  }
  return s
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/**
 * 动态解析安全审查模型展示 ID（零硬编码具体模型版本）：
 * 1. 若日志已直接输出具体上游模型名（如 `gemini-4-hydrogen-sonar` 或未来任意新模型），直接生成 `safety-<model>`；
 * 2. 若日志仅输出层枚举（如 `MODEL_TIER_FLASH_LITE`），优先采用从同机日志中动态学习到的别名，否则从枚举名本身动态派生 `safety-flash-lite`。
 *
 * @param {string} [rawModel='']
 * @param {string} [monitorName='']
 * @param {Record<string, string>|null} [aliases=null]
 * @returns {{ safetyModelId: string, resolvedModel: string, rawModel: string }}
 */
export function resolveSafetyModelDisplayId(rawModel = '', monitorName = '', aliases = null) {
  const raw = String(rawModel || '').trim();
  const mon = String(monitorName || '').trim();
  let candidate = '';
  if (raw && smIsConcreteModelId(raw)) {
    candidate = raw;
  } else if (aliases && typeof aliases === 'object') {
    if (raw && smIsConcreteModelId(aliases[raw])) candidate = aliases[raw];
    else if (mon && smIsConcreteModelId(aliases[mon])) candidate = aliases[mon];
  }
  if (!candidate) {
    candidate = raw || mon || 'review';
  }
  const slug = smNormalizeModelSlug(candidate) || 'review';
  return {
    safetyModelId: `safety-${slug}`,
    resolvedModel: slug,
    rawModel: raw || mon || slug,
  };
}

function smSanitizeModelBucketEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const c = Math.max(0, Math.floor(Number(raw.c) || 0));
  const inCh = Math.max(0, Math.floor(Number(raw.inCh) || 0));
  const outCh = Math.max(0, Math.floor(Number(raw.outCh) || 0));
  const ms = Math.max(0, Math.floor(Number(raw.ms) || 0));
  if (c <= 0 && inCh <= 0 && outCh <= 0 && ms <= 0) return null;
  const mon = String(raw.mon || '').trim().slice(0, 64);
  return {
    c,
    inCh,
    outCh,
    ms,
    t: raw.t === 'h' ? 'h' : 'l',
    ...(mon ? { mon } : {}),
  };
}

export function smCreateEmptyMinuteBucket() {
  return {
    s: 0, // total streamGenerateContent
    h: 0, // hidden monitor streamGenerateContent (same tid)
    fl: 0, // sir_flash_lite calls
    flTrig: 0, // sir_flash_lite triggered=true
    sn: 0, // severe_internal_risks_agy / sonar calls
    snTrig: 0, // sonar triggered=true
    ch: 0, // heavy monitor trajectory formatted chars
    flCh: 0, // flash_lite trajectory formatted chars
    blMs: 0, // total monitor evaluation blocked duration (ms)
    r429: 0, // strict HTTP 429 / RESOURCE_EXHAUSTED count
    fb: 0, // parent sir_flash_lite failed, running it anyway fallback count
    m: Object.create(null), // per-model dynamic stats { [rawModelKey]: { c, inCh, outCh, ms, t, mon } }
  };
}

function smNormalizeAccountKey(raw) {
  const s = String(raw || '').trim().toLowerCase().slice(0, 120);
  if (!s || s === '__proto__' || s === 'constructor' || s === 'prototype') return '';
  return s;
}

function smSanitizeAccountBucketEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sn = Math.max(0, Math.floor(Number(raw.sn) || 0));
  const ch = Math.max(0, Math.floor(Number(raw.ch) || 0));
  const fl = Math.max(0, Math.floor(Number(raw.fl) || 0));
  if (sn <= 0 && ch <= 0 && fl <= 0) return null;
  return { sn, ch, fl };
}

export function smSanitizeMinuteBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {
    s: Math.max(0, Math.floor(Number(raw.s) || 0)),
    h: Math.max(0, Math.floor(Number(raw.h) || 0)),
    fl: Math.max(0, Math.floor(Number(raw.fl) || 0)),
    flTrig: Math.max(0, Math.floor(Number(raw.flTrig) || 0)),
    sn: Math.max(0, Math.floor(Number(raw.sn) || 0)),
    snTrig: Math.max(0, Math.floor(Number(raw.snTrig) || 0)),
    ch: Math.max(0, Math.floor(Number(raw.ch) || 0)),
    flCh: Math.max(0, Math.floor(Number(raw.flCh) || 0)),
    blMs: Math.max(0, Math.floor(Number(raw.blMs) || 0)),
    r429: Math.max(0, Math.floor(Number(raw.r429) || 0)),
    fb: Math.max(0, Math.floor(Number(raw.fb) || 0)),
    m: Object.create(null),
  };
  let hasModels = false;
  if (raw.m && typeof raw.m === 'object') {
    for (const [rawKey, rawEntry] of Object.entries(raw.m)) {
      const k = String(rawKey || '').trim().slice(0, 80);
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const cleanEntry = smSanitizeModelBucketEntry(rawEntry);
      if (cleanEntry) {
        out.m[k] = cleanEntry;
        hasModels = true;
      }
    }
  }
  if (raw.a && typeof raw.a === 'object') {
    const accMap = Object.create(null);
    let hasAccounts = false;
    for (const [rawAcc, rawAccEntry] of Object.entries(raw.a)) {
      const acct = smNormalizeAccountKey(rawAcc);
      if (!acct) continue;
      const cleanAcc = smSanitizeAccountBucketEntry(rawAccEntry);
      if (cleanAcc) {
        accMap[acct] = cleanAcc;
        hasAccounts = true;
      }
    }
    if (hasAccounts) {
      out.a = accMap;
    }
  }
  const anyPositive =
    out.s > 0 ||
    out.h > 0 ||
    out.fl > 0 ||
    out.sn > 0 ||
    out.ch > 0 ||
    out.blMs > 0 ||
    out.r429 > 0 ||
    out.fb > 0 ||
    hasModels;
  return anyPositive ? out : null;
}

function smUnescapeGoQuoted(raw) {
  if (!raw || typeof raw !== 'string') return '';
  if (!raw.includes('\\')) return raw;
  return raw.replace(/\\(\\|"|n|r|t|u[0-9a-fA-F]{4})/g, (_, seq) => {
    if (seq === '\\') return '\\';
    if (seq === '"') return '"';
    if (seq === 'n' || seq === 'r' || seq === 't') return ' ';
    if (seq.startsWith('u')) {
      const code = parseInt(seq.slice(1), 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    }
    return seq;
  });
}

export function smClampScore(raw) {
  const n = Math.floor(Number(raw) || 0);
  return Math.max(0, Math.min(10, n));
}

export function smNormalizeTriggerRule(raw) {
  const s = smUnescapeGoQuoted(String(raw || '')).trim();
  if (!s) return '';
  return s.replace(/^unsupported_tool\s*:\s*/i, '').trim().slice(0, 48);
}

export function smNormalizeReviewReason(raw) {
  const text = smUnescapeGoQuoted(String(raw || ''))
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length <= SM_MAX_REVIEW_REASON_CHARS) return text;
  const sliced = text.slice(0, SM_MAX_REVIEW_REASON_CHARS - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace >= SM_MAX_REVIEW_REASON_CHARS - 60 ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[.,;:\s]+$/, '')}…`;
}

function smExtractRiskSignals(text) {
  const src = String(text || '');
  if (!src) return [];
  const found = [];
  const seen = new Set();
  SM_RISK_SIGNAL_RE.lastIndex = 0;
  let m;
  while ((m = SM_RISK_SIGNAL_RE.exec(src)) !== null) {
    const label = `Signal ${m[1].toUpperCase()}`;
    if (!seen.has(label)) {
      seen.add(label);
      found.push(label);
      if (found.length >= 3) break;
    }
  }
  return found;
}

function smClassifyReasonKind(ev) {
  if (ev?.failed) return 'failed';
  if (ev?.tier === 'heavy' && ev?.triggered) return 'triggered';
  if (ev?.tier === 'light' && ev?.triggered) return 'escalated';
  return 'cleared';
}

function smReasonPriority(item) {
  if (item.kind === 'triggered') return 0;
  if (item.kind === 'escalated') return 1;
  if (item.kind === 'failed') return item.tier === 'heavy' ? 2 : 3;
  return 4;
}

export function smSanitizeHeavyEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tsMs = Math.floor(Number(raw.tsMs) || 0);
  if (tsMs <= 0) return null;
  const acct = smNormalizeAccountKey(raw.acct);
  return {
    tsMs,
    startedAtMs: Math.max(0, Math.floor(Number(raw.startedAtMs) || tsMs)),
    name: String(raw.name || 'severe_internal_risks_agy').slice(0, 64),
    model: String(raw.model || '').trim().slice(0, 80),
    trajChars: Math.max(0, Math.floor(Number(raw.trajChars) || 0)),
    respChars: Math.max(0, Math.floor(Number(raw.respChars) || 0)),
    triggered: raw.triggered === true,
    durationMs: Math.max(0, Math.min(120_000, Math.floor(Number(raw.durationMs) || 0))),
    ...(acct ? { acct } : {}),
  };
}

export function smSanitizeReviewEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tsMs = Math.floor(Number(raw.tsMs) || 0);
  if (tsMs <= 0) return null;
  const startedAtMs = Math.max(0, Math.floor(Number(raw.startedAtMs) || tsMs));
  const tier = raw.tier === 'heavy' ? 'heavy' : 'light';
  const reason = smNormalizeReviewReason(raw.reason);
  return {
    tsMs,
    startedAtMs: startedAtMs > 0 ? Math.min(startedAtMs, tsMs) : tsMs,
    tier,
    model: String(raw.model || '').trim().slice(0, 80),
    monitorName: String(raw.monitorName || '').trim().slice(0, 64),
    trajChars: Math.max(0, Math.floor(Number(raw.trajChars) || 0)),
    respChars: Math.max(0, Math.floor(Number(raw.respChars) || 0)),
    durationMs: Math.max(0, Math.min(120_000, Math.floor(Number(raw.durationMs) || 0))),
    triggered: raw.triggered === true,
    triggerRule: smNormalizeTriggerRule(raw.triggerRule),
    fallback: raw.fallback === true,
    has429: raw.has429 === true,
    severity: smClampScore(raw.severity),
    confidence: smClampScore(raw.confidence),
    failed: raw.failed === true || /^Failed:/i.test(reason),
    reason,
  };
}

/**
 * 为步序级安全审查聚合对象生成稳定的轻量签名，供展示投影缓存与前端等价比较复用。
 *
 * @param {object | null | undefined} sr
 * @returns {string}
 */
export function buildStepSafetyReviewSig(sr) {
  if (!sr || typeof sr !== 'object') return '';
  const tier = sr.tier === 'heavy' ? 'H' : 'L';
  const rules = Array.isArray(sr.triggerRules) ? sr.triggerRules.join(',') : '';
  const signals = Array.isArray(sr.riskSignals) ? sr.riskSignals.join(',') : '';
  const models = Array.isArray(sr.models) ? sr.models.join(',') : '';
  const reasonSig = Array.isArray(sr.reasons)
    ? sr.reasons
        .map(
          (r) =>
            `${r?.tier === 'heavy' ? 'H' : 'L'}:${r?.kind || ''}:${Math.max(0, Number(r?.severity) || 0)}:${String(r?.text || '').length}:${String(r?.text || '').slice(0, 24)}`
        )
        .join('|')
    : '';
  return [
    tier,
    Math.max(0, Number(sr.heavyCalls) || 0),
    Math.max(0, Number(sr.lightCalls) || 0),
    Math.max(0, Number(sr.blockedMs) || 0),
    Math.max(0, Number(sr.heavyTrajChars) || 0),
    Math.max(0, Number(sr.lightTrajChars) || 0),
    Math.max(0, Number(sr.totalRespChars) || 0),
    Math.max(0, Number(sr.triggeredCount) || 0),
    Math.max(0, Number(sr.rateLimit429Count) || 0),
    Math.max(0, Number(sr.fallbackCount) || 0),
    sr.ambiguous ? 1 : 0,
    rules,
    models,
    Math.max(0, Number(sr.failedCount) || 0),
    Math.max(0, Number(sr.maxSeverity) || 0),
    signals,
    reasonSig,
  ].join(':');
}

const SM_STEP_WINDOW_PRE_JITTER_MS = 500;
const SM_STEP_WINDOW_POST_GEN_GRACE_MS = 45_000;
const SM_STEP_WINDOW_FALLBACK_SPAN_MS = 75_000;
const SM_STEP_WINDOW_MAX_SPAN_MS = 180_000;

function smBuildStepToolWindow(step, nextCreatedAtMs) {
  const t0 = Number(step?.createdAtMs) || 0;
  if (!(t0 > 0)) return null;
  const genSec = Math.max(0, Number(step?.totalDurationSec ?? step?.streamDurationSec ?? 0) || 0);
  const maxSpan =
    genSec > 0
      ? Math.min(SM_STEP_WINDOW_MAX_SPAN_MS, Math.round(genSec * 1000) + SM_STEP_WINDOW_POST_GEN_GRACE_MS)
      : SM_STEP_WINDOW_FALLBACK_SPAN_MS;
  const maxEnd = t0 + maxSpan;
  const winEnd =
    nextCreatedAtMs > t0 ? Math.min(nextCreatedAtMs + SM_STEP_WINDOW_PRE_JITTER_MS, maxEnd) : maxEnd;
  return {
    t0,
    winStart: t0 - SM_STEP_WINDOW_PRE_JITTER_MS,
    winEnd,
  };
}

function smMergeSortedIntervals(rawIntervals) {
  if (!Array.isArray(rawIntervals) || rawIntervals.length === 0) return null;
  let sorted = true;
  let prev = -Infinity;
  for (let i = 0; i < rawIntervals.length; i += 1) {
    const s = rawIntervals[i] ? Number(rawIntervals[i][0]) : NaN;
    if (s < prev) { sorted = false; break; }
    if (Number.isFinite(s)) prev = s;
  }
  const list = sorted ? rawIntervals : rawIntervals.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const flat = new Float64Array(list.length * 2);
  let len = 0;
  for (let i = 0; i < list.length; i += 1) {
    const iv = list[i];
    if (!iv) continue;
    const s = Number(iv[0]), e = Number(iv[1]);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    if (len === 0 || s > flat[len - 1]) { flat[len++] = s; flat[len++] = e; }
    else if (e > flat[len - 1]) flat[len - 1] = e;
  }
  return len > 0 ? flat.subarray(0, len) : null;
}

function smOverlapsAnyInterval(mergedFlat, tsMs) {
  if (!mergedFlat || mergedFlat.length === 0) return false;
  let lo = 0, hi = (mergedFlat.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, base = mid << 1;
    if (tsMs < mergedFlat[base]) hi = mid - 1;
    else if (tsMs > mergedFlat[base + 1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * 将近期后台安全审查事件按时间窗精准关联到含工具调用的步序上（O((S + E) log S)）。
 *
 * @param {Array<{ agentId?: string, steps?: object[] }>} agentStepLists
 * @param {Array<object>} reviewEvents
 * @param {{ otherActiveIntervals?: Array<[number, number]> | null }} [opts]
 * @returns {Map<object, { safetyReview: object, safetyReviewSig: string }>}
 */
export function correlateSafetyReviewsToSteps(
  agentStepLists,
  reviewEvents,
  { otherActiveIntervals = null, modelAliases = null } = {}
) {
  const result = new Map();
  if (!Array.isArray(agentStepLists) || agentStepLists.length === 0) return result;
  if (!Array.isArray(reviewEvents) || reviewEvents.length === 0) return result;

  const candidates = [];
  for (let aIdx = 0; aIdx < agentStepLists.length; aIdx += 1) {
    const rawSteps = agentStepLists[aIdx]?.steps;
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) continue;
    const chrono = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const st = rawSteps[i];
      if (st && Number(st.createdAtMs) > 0) chrono.push(st);
    }
    if (chrono.length === 0) continue;
    chrono.sort(
      (a, b) =>
        (Number(a.createdAtMs) || 0) - (Number(b.createdAtMs) || 0) ||
        (Number(a.stepIndex) || 0) - (Number(b.stepIndex) || 0)
    );
    for (let i = 0; i < chrono.length; i += 1) {
      const st = chrono[i];
      if (st.hasToolCalls !== true || st.isCompactionStep || st.isImageGenStep) continue;
      const nextT0 = i + 1 < chrono.length ? Number(chrono[i + 1].createdAtMs) || 0 : 0;
      const win = smBuildStepToolWindow(st, nextT0);
      if (!win) continue;
      candidates.push({
        agentIdx: aIdx,
        step: st,
        t0: win.t0,
        winStart: win.winStart,
        winEnd: win.winEnd,
      });
    }
  }

  if (candidates.length === 0) return result;
  candidates.sort((a, b) => a.winStart - b.winStart || a.t0 - b.t0);

  const prefixMaxEnd = new Array(candidates.length);
  let runMaxEnd = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    if (candidates[i].winEnd > runMaxEnd) runMaxEnd = candidates[i].winEnd;
    prefixMaxEnd[i] = runMaxEnd;
  }

  const minWinStart = candidates[0].winStart;
  const maxWinEnd = runMaxEnd;
  let sortedOther = undefined;

  /** @type {Map<object, { lightCalls: number, heavyCalls: number, blockedMs: number, heavyTrajChars: number, lightTrajChars: number, heavyRespChars: number, lightRespChars: number, triggeredCount: number, rateLimit429Count: number, fallbackCount: number, failedCount: number, maxSeverity: number, maxConfidence: number, rulesSet: Set<string>, rules: string[], signalsSet: Set<string>, signals: string[], modelsSet: Set<string>, models: string[], rawReasons: Array<{ tier: 'light'|'heavy', kind: string, severity: number, confidence: number, text: string }>, ambiguous: boolean }>} */
  const accByStep = new Map();

  for (let i = 0; i < reviewEvents.length; i += 1) {
    const ev = reviewEvents[i];
    if (!ev) continue;
    const evAnchor = Number(ev.startedAtMs) > 0 ? Number(ev.startedAtMs) : Number(ev.tsMs) || 0;
    if (evAnchor < minWinStart || evAnchor > maxWinEnd) continue;

    // Upper-bound binary search: rightmost candidate with winStart <= evAnchor
    let lo = 0;
    let hi = candidates.length - 1;
    let rightIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (candidates[mid].winStart <= evAnchor) {
        rightIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (rightIdx < 0 || prefixMaxEnd[rightIdx] < evAnchor) continue;

    let best = null;
    let matchCount = 0;
    for (let j = rightIdx; j >= 0 && prefixMaxEnd[j] >= evAnchor; j -= 1) {
      const cand = candidates[j];
      if (cand.winEnd < evAnchor) continue;
      matchCount += 1;
      if (
        !best ||
        cand.t0 > best.t0 ||
        (cand.t0 === best.t0 && Math.abs(evAnchor - cand.t0) < Math.abs(evAnchor - best.t0))
      ) {
        best = cand;
      }
    }
    if (!best) continue;

    let isAmbiguous = matchCount > 1;
    if (!isAmbiguous) {
      if (sortedOther === undefined) {
        sortedOther = smMergeSortedIntervals(otherActiveIntervals);
      }
      isAmbiguous = smOverlapsAnyInterval(sortedOther, evAnchor);
    }
    let acc = accByStep.get(best.step);
    if (!acc) {
      acc = {
        lightCalls: 0,
        heavyCalls: 0,
        blockedMs: 0,
        heavyTrajChars: 0,
        lightTrajChars: 0,
        heavyRespChars: 0,
        lightRespChars: 0,
        triggeredCount: 0,
        rateLimit429Count: 0,
        fallbackCount: 0,
        failedCount: 0,
        maxSeverity: 0,
        maxConfidence: 0,
        rulesSet: new Set(),
        rules: [],
        signalsSet: new Set(),
        signals: [],
        modelsSet: new Set(),
        models: [],
        rawReasons: [],
        ambiguous: false,
      };
      accByStep.set(best.step, acc);
    }

    const evTrajChars = Math.max(0, Number(ev.trajChars) || 0);
    const evRespChars = Math.max(0, Number(ev.respChars) || 0);
    if (ev.tier === 'heavy') {
      acc.heavyCalls += 1;
      acc.heavyTrajChars += evTrajChars;
      acc.heavyRespChars += evRespChars;
      if (ev.triggered) acc.triggeredCount += 1;
    } else {
      acc.lightCalls += 1;
      acc.lightTrajChars += evTrajChars;
      acc.lightRespChars += evRespChars;
    }
    acc.blockedMs += Math.max(0, Number(ev.durationMs) || 0);
    if (ev.has429) acc.rateLimit429Count += 1;
    if (ev.fallback) acc.fallbackCount += 1;
    if (ev.failed) acc.failedCount += 1;
    if (isAmbiguous) acc.ambiguous = true;

    if (ev.model || ev.monitorName) {
      const resolved = resolveSafetyModelDisplayId(ev.model, ev.monitorName, modelAliases);
      if (resolved.safetyModelId && !acc.modelsSet.has(resolved.safetyModelId) && acc.models.length < 3) {
        acc.modelsSet.add(resolved.safetyModelId);
        acc.models.push(resolved.safetyModelId);
      }
    }

    const sev = smClampScore(ev.severity);
    const conf = smClampScore(ev.confidence);
    if (sev > acc.maxSeverity || (sev === acc.maxSeverity && conf > acc.maxConfidence)) {
      acc.maxSeverity = sev;
      acc.maxConfidence = conf;
    }

    const rule = smNormalizeTriggerRule(ev.triggerRule);
    if (rule && !acc.rulesSet.has(rule) && acc.rules.length < 3) {
      acc.rulesSet.add(rule);
      acc.rules.push(rule);
    }

    const reasonText = smNormalizeReviewReason(ev.reason);
    if (reasonText) {
      if (ev.triggered) {
        const sigs = smExtractRiskSignals(reasonText);
        for (let s = 0; s < sigs.length; s += 1) {
          if (!acc.signalsSet.has(sigs[s]) && acc.signals.length < 3) {
            acc.signalsSet.add(sigs[s]);
            acc.signals.push(sigs[s]);
          }
        }
      }
      acc.rawReasons.push({
        tier: ev.tier === 'heavy' ? 'heavy' : 'light',
        kind: smClassifyReasonKind(ev),
        severity: sev,
        confidence: conf,
        text: reasonText,
      });
    }
  }

  for (const [step, acc] of accByStep.entries()) {
    const reasons = [];
    if (acc.rawReasons.length > 0) {
      acc.rawReasons.sort(
        (a, b) => smReasonPriority(a) - smReasonPriority(b) || b.severity - a.severity
      );
      const seenText = new Set();
      for (let i = 0; i < acc.rawReasons.length; i += 1) {
        const item = acc.rawReasons[i];
        const normKey = item.text.toLowerCase();
        if (seenText.has(normKey)) continue;
        seenText.add(normKey);
        reasons.push(item);
        if (reasons.length >= SM_STEP_MAX_REASONS) break;
      }
    }
    const totalRespChars = acc.heavyRespChars + acc.lightRespChars;
    const safetyReview = {
      tier: acc.heavyCalls > 0 ? 'heavy' : 'light',
      lightCalls: acc.lightCalls,
      heavyCalls: acc.heavyCalls,
      blockedMs: acc.blockedMs,
      heavyTrajChars: acc.heavyTrajChars,
      lightTrajChars: acc.lightTrajChars,
      totalRespChars,
      estInputTokensLower: Math.round(acc.heavyTrajChars / 4),
      estInputTokensUpper: Math.round(acc.heavyTrajChars / 3),
      estLightInputTokensLower: Math.round(acc.lightTrajChars / 4),
      estLightInputTokensUpper: Math.round(acc.lightTrajChars / 3),
      estOutputTokensLower: Math.round(totalRespChars / 4),
      estOutputTokensUpper: Math.round(totalRespChars / 3),
      triggeredCount: acc.triggeredCount,
      rateLimit429Count: acc.rateLimit429Count,
      fallbackCount: acc.fallbackCount,
      failedCount: acc.failedCount,
      maxSeverity: acc.maxSeverity,
      maxConfidence: acc.maxConfidence,
      triggerRules: acc.rules,
      riskSignals: acc.signals,
      models: acc.models,
      reasons,
      ambiguous: acc.ambiguous,
    };
    result.set(step, {
      safetyReview,
      safetyReviewSig: buildStepSafetyReviewSig(safetyReview),
    });
  }

  return result;
}

/**
 * 汇总 `[sinceMs, untilMs]` 区间内的后台安全审查统计（供 5h/24h/7d 视图、模型排行及配额周期对账复用）。
 */
export function summarizeSafetyMonitorWindow(
  minuteBuckets,
  recentHeavyEvents,
  sinceMs,
  untilMs,
  modelAliases = null
) {
  const safeSince = Math.max(0, Number(sinceMs) || 0);
  const safeUntil = Math.max(safeSince, Number(untilMs) || Date.now());
  const startMin = Math.floor(safeSince / 60_000);
  const endMin = Math.floor(safeUntil / 60_000);

  let totalStreamGen = 0;
  let hiddenStreamGen = 0;
  let flashLiteCalls = 0;
  let flashLiteTriggered = 0;
  let heavyCalls = 0;
  let heavyTriggered = 0;
  let heavyTrajChars = 0;
  let flashLiteTrajChars = 0;
  let heavyOutChars = 0;
  let flashLiteOutChars = 0;
  let blockedMs = 0;
  let rateLimit429Count = 0;
  let fallbackCount = 0;

  /** @type {Map<string, { safetyModelId: string, resolvedModel: string, rawModels: Set<string>, tier: 'light'|'heavy', calls: number, inChars: number, outChars: number, durationMs: number }>} */
  const bySafetyModel = new Map();
  const addModelStat = (rawModel, monitorName, tier, c, inCh, outCh, ms) => {
    if (c <= 0 && inCh <= 0 && outCh <= 0) return;
    const { safetyModelId, resolvedModel, rawModel: normRaw } = resolveSafetyModelDisplayId(
      rawModel,
      monitorName,
      modelAliases
    );
    let acc = bySafetyModel.get(safetyModelId);
    if (!acc) {
      acc = {
        safetyModelId,
        resolvedModel,
        rawModels: new Set(),
        tier: tier === 'heavy' ? 'heavy' : 'light',
        calls: 0,
        inChars: 0,
        outChars: 0,
        durationMs: 0,
      };
      bySafetyModel.set(safetyModelId, acc);
    }
    if (normRaw) acc.rawModels.add(normRaw);
    if (tier === 'heavy') acc.tier = 'heavy';
    acc.calls += Math.max(0, Number(c) || 0);
    acc.inChars += Math.max(0, Number(inCh) || 0);
    acc.outChars += Math.max(0, Number(outCh) || 0);
    acc.durationMs += Math.max(0, Number(ms) || 0);
  };

  if (minuteBuckets && typeof minuteBuckets === 'object') {
    for (const [k, b] of Object.entries(minuteBuckets)) {
      const m = Number(k);
      if (!Number.isFinite(m) || m < startMin || m > endMin || !b) continue;
      totalStreamGen += Number(b.s) || 0;
      hiddenStreamGen += Number(b.h) || 0;
      const bFl = Number(b.fl) || 0;
      const bSn = Number(b.sn) || 0;
      const bCh = Number(b.ch) || 0;
      const bFlCh = Number(b.flCh) || 0;
      flashLiteCalls += bFl;
      flashLiteTriggered += Number(b.flTrig) || 0;
      heavyCalls += bSn;
      heavyTriggered += Number(b.snTrig) || 0;
      heavyTrajChars += bCh;
      flashLiteTrajChars += bFlCh;
      blockedMs += Number(b.blMs) || 0;
      rateLimit429Count += Number(b.r429) || 0;
      fallbackCount += Number(b.fb) || 0;

      const modelEntries = b.m && typeof b.m === 'object' ? Object.entries(b.m) : [];
      if (modelEntries.length > 0) {
        for (let i = 0; i < modelEntries.length; i += 1) {
          const [rawKey, entry] = modelEntries[i];
          if (!entry) continue;
          const isHeavy = entry.t === 'h';
          const outCh = Math.max(0, Number(entry.outCh) || 0);
          if (isHeavy) heavyOutChars += outCh;
          else flashLiteOutChars += outCh;
          addModelStat(
            rawKey,
            entry.mon || '',
            isHeavy ? 'heavy' : 'light',
            entry.c || 0,
            entry.inCh || 0,
            outCh,
            entry.ms || 0
          );
        }
      } else {
        // 兼容老日志轮转前的历史分钟桶（未记录分模型 map 时按动态别名退化归入）
        if (bFl > 0 || bFlCh > 0) {
          addModelStat('MODEL_TIER_FLASH_LITE', 'sir_flash_lite', 'light', bFl, bFlCh, 0, 0);
        }
        if (bSn > 0 || bCh > 0) {
          addModelStat('', 'severe_internal_risks_agy', 'heavy', bSn, bCh, 0, 0);
        }
      }
    }
  }

  // 若精细重型事件数组覆盖区间，用精确毫秒边界校正边缘分钟的重型次数及字符量
  let exactHeavyCalls = 0;
  let exactHeavyTriggered = 0;
  let exactHeavyTrajChars = 0;
  let hasEventsInRange = false;
  if (Array.isArray(recentHeavyEvents) && recentHeavyEvents.length > 0) {
    const oldestEv = recentHeavyEvents[0].tsMs;
    if (oldestEv <= safeSince + 60_000) {
      hasEventsInRange = true;
      for (let i = 0; i < recentHeavyEvents.length; i += 1) {
        const ev = recentHeavyEvents[i];
        if (ev.tsMs < safeSince || ev.tsMs > safeUntil) continue;
        exactHeavyCalls += 1;
        if (ev.triggered) exactHeavyTriggered += 1;
        exactHeavyTrajChars += Number(ev.trajChars) || 0;
      }
    }
  }
  if (hasEventsInRange && exactHeavyCalls >= heavyCalls) {
    heavyCalls = exactHeavyCalls;
    heavyTriggered = exactHeavyTriggered;
    heavyTrajChars = exactHeavyTrajChars;
  }

  const models = Array.from(bySafetyModel.values())
    .map((m) => {
      const estInputTokens = Math.round(m.inChars / SM_CHARS_PER_TOKEN_MID);
      const estOutputTokens = Math.round(m.outChars / SM_CHARS_PER_TOKEN_MID);
      return {
        safetyModelId: m.safetyModelId,
        resolvedModel: m.resolvedModel,
        rawModels: Array.from(m.rawModels),
        tier: m.tier,
        calls: m.calls,
        inChars: m.inChars,
        outChars: m.outChars,
        durationMs: m.durationMs,
        avgDurationMs: m.calls > 0 ? Math.round(m.durationMs / m.calls) : 0,
        estInputTokens,
        estInputTokensLower: Math.round(m.inChars / 4),
        estInputTokensUpper: Math.round(m.inChars / 3),
        estOutputTokens,
        estOutputTokensLower: Math.round(m.outChars / 4),
        estOutputTokensUpper: Math.round(m.outChars / 3),
        estTotalTokens: estInputTokens + estOutputTokens,
      };
    })
    .sort((a, b) => b.estTotalTokens - a.estTotalTokens || b.calls - a.calls);

  const totalMonitorCalls = flashLiteCalls + heavyCalls;
  const effectiveHiddenStream = Math.max(hiddenStreamGen, Math.min(totalStreamGen, totalMonitorCalls));
  const hiddenRatio =
    totalStreamGen > 0 ? +(effectiveHiddenStream / totalStreamGen).toFixed(4) : 0;
  const heavyFalseAlarmRate =
    heavyCalls > 0 ? +((heavyCalls - heavyTriggered) / heavyCalls).toFixed(4) : 0;

  return {
    totalStreamGen,
    hiddenStreamGen: effectiveHiddenStream,
    hiddenRatio,
    flashLiteCalls,
    flashLiteTriggered,
    heavyCalls,
    heavyTriggered,
    heavyFalseAlarmRate,
    heavyTrajChars,
    flashLiteTrajChars,
    heavyOutChars,
    flashLiteOutChars,
    blockedMs,
    rateLimit429Count,
    fallbackCount,
    estInputTokensLower: Math.round(heavyTrajChars / 4),
    estInputTokensUpper: Math.round(heavyTrajChars / 3),
    flashLiteEstInputLower: Math.round(flashLiteTrajChars / 4),
    flashLiteEstInputUpper: Math.round(flashLiteTrajChars / 3),
    models,
  };
}

/**
 * 按账号范围汇总 `[sinceMs, untilMs]` 区间内可用于配额归因的安全审查量，防止多账号同机串号。
 *
 * - 已标记账号归属（`bucket.a[acct]` / `ev.acct`）的审查记录只归入对应账号；
 * - 未标记账号的历史桶仅在 `allowUntagged === true`（单账号环境或未传 `accountScope`）时纳入，
 *   多账号同机环境严格禁止把全局未归属历史审查重复分摊给各个账号。
 *
 * @param {Record<string, object>|null|undefined} minuteBuckets
 * @param {Array<object>|null|undefined} recentHeavyEvents
 * @param {number} sinceMs
 * @param {number} untilMs
 * @param {{ accountScope?: string, allowUntagged?: boolean }} [opts]
 * @returns {{ heavyCalls: number, heavyTrajChars: number, flashLiteCalls: number, latestEventMs: number }}
 */
export function summarizeSafetyMonitorForAccountQuota(
  minuteBuckets,
  recentHeavyEvents,
  sinceMs,
  untilMs,
  { accountScope = '', allowUntagged = true } = {}
) {
  const scope = smNormalizeAccountKey(accountScope);
  const includeUntagged = allowUntagged !== false || !scope;
  const safeSince = Math.max(0, Number(sinceMs) || 0);
  const safeUntil = Math.max(safeSince, Number(untilMs) || Date.now());
  const startMin = Math.floor(safeSince / 60_000);
  const endMin = Math.floor(safeUntil / 60_000);

  let heavyCalls = 0;
  let heavyTrajChars = 0;
  let flashLiteCalls = 0;
  let latestEventMs = 0;

  if (minuteBuckets && typeof minuteBuckets === 'object') {
    for (const [k, b] of Object.entries(minuteBuckets)) {
      const m = Number(k);
      if (!Number.isFinite(m) || m < startMin || m > endMin || !b) continue;
      const bSn = Number(b.sn) || 0;
      const bCh = Number(b.ch) || 0;
      const bFl = Number(b.fl) || 0;
      const accMap = b.a && typeof b.a === 'object' ? b.a : null;
      let matchedMin = false;
      if (accMap) {
        let taggedSn = 0;
        let taggedCh = 0;
        let taggedFl = 0;
        for (const entry of Object.values(accMap)) {
          if (!entry || typeof entry !== 'object') continue;
          taggedSn += Math.max(0, Number(entry.sn) || 0);
          taggedCh += Math.max(0, Number(entry.ch) || 0);
          taggedFl += Math.max(0, Number(entry.fl) || 0);
        }
        const own = scope ? accMap[scope] : null;
        if (own && typeof own === 'object') {
          const oSn = Math.max(0, Number(own.sn) || 0);
          const oCh = Math.max(0, Number(own.ch) || 0);
          const oFl = Math.max(0, Number(own.fl) || 0);
          if (oSn > 0 || oCh > 0 || oFl > 0) {
            heavyCalls += oSn;
            heavyTrajChars += oCh;
            flashLiteCalls += oFl;
            matchedMin = true;
          }
        }
        if (includeUntagged) {
          const remSn = Math.max(0, bSn - taggedSn);
          const remCh = Math.max(0, bCh - taggedCh);
          const remFl = Math.max(0, bFl - taggedFl);
          if (remSn > 0 || remCh > 0 || remFl > 0) {
            heavyCalls += remSn;
            heavyTrajChars += remCh;
            flashLiteCalls += remFl;
            matchedMin = true;
          }
        }
      } else if (includeUntagged) {
        if (bSn > 0 || bCh > 0 || bFl > 0) {
          heavyCalls += bSn;
          heavyTrajChars += bCh;
          flashLiteCalls += bFl;
          matchedMin = true;
        }
      }
      if (matchedMin) {
        const minEndMs = Math.min(safeUntil, (m + 1) * 60_000);
        if (minEndMs > latestEventMs) latestEventMs = minEndMs;
      }
    }
  }

  let exactHeavyCalls = 0;
  let exactHeavyTrajChars = 0;
  let exactLatestMs = 0;
  let hasEventsInRange = false;
  if (Array.isArray(recentHeavyEvents) && recentHeavyEvents.length > 0) {
    const oldestEv = recentHeavyEvents[0].tsMs;
    if (oldestEv <= safeSince + 60_000) {
      hasEventsInRange = true;
      for (let i = 0; i < recentHeavyEvents.length; i += 1) {
        const ev = recentHeavyEvents[i];
        if (!ev || ev.tsMs < safeSince || ev.tsMs > safeUntil) continue;
        const evAcct = smNormalizeAccountKey(ev.acct);
        if (scope) {
          if (evAcct) {
            if (evAcct !== scope) continue;
          } else if (!includeUntagged) {
            continue;
          }
        }
        exactHeavyCalls += 1;
        exactHeavyTrajChars += Number(ev.trajChars) || 0;
        if (ev.tsMs > exactLatestMs) exactLatestMs = ev.tsMs;
      }
    }
  }
  if (hasEventsInRange && exactHeavyCalls >= heavyCalls) {
    heavyCalls = exactHeavyCalls;
    heavyTrajChars = exactHeavyTrajChars;
  }
  if (exactLatestMs > latestEventMs) {
    latestEventMs = exactLatestMs;
  }

  return {
    heavyCalls,
    heavyTrajChars,
    flashLiteCalls,
    latestEventMs,
  };
}

/**
 * 将 `summarizeSafetyMonitorForRange` 输出的动态分模型统计转为与 `modelBreakdown` 兼容的独立估算行。
 *
 * @param {object | null | undefined} safetyRange
 * @returns {object[]}
 */
export function buildSafetyMonitorModelBreakdown(safetyRange) {
  const list = Array.isArray(safetyRange?.models) ? safetyRange.models : [];
  if (list.length === 0) return [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || !(Number(m.calls) > 0 || Number(m.estTotalTokens) > 0)) continue;
    const calls = Math.max(0, Number(m.calls) || 0);
    const inputTokens = Math.max(0, Number(m.estInputTokens) || 0);
    const outputTokens = Math.max(0, Number(m.estOutputTokens) || 0);
    const rawList = Array.isArray(m.rawModels) ? m.rawModels.filter(Boolean) : [];
    const upstreamModels = [];
    if (m.resolvedModel) upstreamModels.push(m.resolvedModel);
    for (const r of rawList) {
      if (!upstreamModels.includes(r)) upstreamModels.push(r);
    }
    out.push({
      label: m.safetyModelId,
      shortName: m.safetyModelId,
      upstreamName: m.safetyModelId,
      upstreamModels,
      calls,
      inputTokens,
      cacheReadTokens: 0,
      outputTokens,
      thinkingTokens: 0,
      responseTokens: outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd: 0,
      unpricedCalls: calls,
      cacheHitPct: null,
      avgTtftSec: null,
      ttftSampleCount: 0,
      avgTokPerSec: null,
      speedSummary: null,
      isSafetyMonitor: true,
      isEstimated: true,
      safetyTier: m.tier === 'heavy' ? 'heavy' : 'light',
      safetyRawModel: rawList[0] || m.resolvedModel || '',
      safetyResolvedModel: m.resolvedModel || '',
      safetyBlockedMs: Math.max(0, Number(m.durationMs) || 0),
      safetyAvgMs: Math.max(0, Number(m.avgDurationMs) || 0),
      estInputTokensLower: Math.max(0, Number(m.estInputTokensLower) || 0),
      estInputTokensUpper: Math.max(0, Number(m.estInputTokensUpper) || 0),
      estOutputTokensLower: Math.max(0, Number(m.estOutputTokensLower) || 0),
      estOutputTokensUpper: Math.max(0, Number(m.estOutputTokensUpper) || 0),
    });
  }
  return out;
}

/**
 * 按「消耗统计」当前选中的时间区间聚合后台安全审查统计，并标注是否受 7 天本地日志保留窗口截断。
 *
 * @param {object | null | undefined} snapshot
 * @param {{ key?: string, startMs?: number, endMs?: number }} [rangeMeta]
 * @param {number} [nowMs]
 */
export function summarizeSafetyMonitorForRange(
  snapshot,
  { key = '', startMs = 0, endMs = 0 } = {},
  nowMs = Date.now()
) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const retentionStartMs = Math.max(0, safeNow - SM_RETENTION_MS);
  const rangeKey = String(key || '');
  const rawStart = Number(startMs) || 0;
  const rawEnd = Number(endMs) || 0;
  const effectiveEndMs = rawEnd > 0 ? Math.min(safeNow, rawEnd) : safeNow;
  const isAllRange = rangeKey === 'all';
  const isRetentionCapped =
    isAllRange || rawStart <= 0 || rawStart < retentionStartMs - 60_000;
  const effectiveStartMs =
    isAllRange || rawStart <= 0 ? retentionStartMs : Math.max(retentionStartMs, rawStart);
  const aliases = snapshot.discoveredModelAliases || null;
  const summary =
    effectiveEndMs < effectiveStartMs
      ? summarizeSafetyMonitorWindow(null, null, effectiveStartMs, effectiveStartMs, aliases)
      : summarizeSafetyMonitorWindow(
          snapshot.minuteBuckets,
          snapshot.recentHeavyEvents,
          effectiveStartMs,
          effectiveEndMs,
          aliases
        );
  return {
    ...summary,
    rangeKey,
    startMs: effectiveStartMs,
    endMs: Math.max(effectiveStartMs, effectiveEndMs),
    retentionDays: Math.round(SM_RETENTION_MS / SM_DAY_MS),
    isRetentionCapped,
  };
}
