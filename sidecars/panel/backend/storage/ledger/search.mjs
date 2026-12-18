/**
 * @fileoverview Local SQLite FTS5 session memory search index & query engine (`search.mjs`).
 *
 * Indexes ONLY compact high-signal fields per conversation inside `trajectory_store.sqlite`:
 * `cascade_id`, `title`, `workspace_path`, `app_source`, deduplicated bounded `prompts_text`
 * (capped at 16 KB per conversation) + compact turn offsets, and `artifact_names` basenames
 * from `brain/<cid>/` (never reads raw file dumps).
 *
 * Uses SQLite FTS5 (`tokenize='trigram'`) for fast CJK & Latin substring search, with automatic
 * exact-substring fallback for 1–2 char terms (e.g. `"配额"`, `"UI"`) and strict FTS5 literal
 * double-quoting so punctuation / boolean operators never cause syntax errors.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BRAIN_DIRS } from '../../core/environment.mjs';
import { isPlainObject } from '../../core/http-helpers.mjs';
import { parseIsoMs } from '../../metrics/measurement.mjs';
import { extractCleanUserRequestBody } from '../../../shared/prompt-clean.mjs';
import { decodeWorkspaceFileUriToPath, normalizeWorkspaceBucket } from '../../../shared/workspace-uri.mjs';
import { DEFAULT_REDACTED_SESSION_TITLE } from './codec.mjs';
import { tslWithSqliteConnection } from './read.mjs';
import { SQLITE_IN_CHUNK_SIZE, hasBuiltinNodeSqlite, isSqliteDbReadyForRead, withReadOnlySqliteDb } from '../sqlite/client.mjs';

export const TSL_SEARCH_MAX_PROMPTS_CHARS = 16 * 1024;
export const TSL_SEARCH_DEFAULT_BACKFILL_BATCH = 128;

const TSL_SEARCH_MAX_SINGLE_PROMPT_CHARS = 2048;
const TSL_SEARCH_MAX_TITLE_CHARS = 512;
const TSL_SEARCH_MAX_WORKSPACE_CHARS = 512;
const TSL_SEARCH_MAX_ARTIFACTS_CHARS = 2048;
const TSL_SEARCH_MAX_ARTIFACT_ITEMS = 64;
const TSL_SEARCH_MAX_QUERY_CHARS = 200;
const TSL_SEARCH_MAX_QUERY_TERMS = 8;
const TSL_SEARCH_SNIPPET_MAX_CHARS = 160;
const TSL_SEARCH_SNIPPET_LEAD_CHARS = 38;
const TSL_SEARCH_SKIP_BRAIN_DIRS = new Set(['.system_generated', 'scratch', 'tempmediastorage', 'node_modules', '.git']);
const TSL_SEARCH_HEX_PREFIX_RE = /^[0-9a-f-]{4,36}$/i;

const TSL_SEARCH_PENDING_SQL = `
  SELECT c.cascade_id, c.lower_id, c.is_archived, c.step_count, c.write_seq, c.updated_at_ms, c.meta_json
  FROM conversations c
  LEFT JOIN session_search_docs d ON d.lower_id = c.lower_id
  WHERE d.lower_id IS NULL OR d.source_write_seq < c.write_seq
  ORDER BY c.updated_at_ms DESC
  LIMIT ?
`;

const TSL_SEARCH_UPSERT_SQL = `
  INSERT INTO session_search_docs (
    cascade_id, lower_id, title, workspace_path, app_source,
    prompts_text, prompt_turns_json, artifact_names,
    updated_at_ms, step_count, is_archived, is_redacted, source_write_seq
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(lower_id) DO UPDATE SET
    cascade_id = excluded.cascade_id, title = excluded.title,
    workspace_path = excluded.workspace_path, app_source = excluded.app_source,
    prompts_text = excluded.prompts_text, prompt_turns_json = excluded.prompt_turns_json,
    artifact_names = excluded.artifact_names, updated_at_ms = excluded.updated_at_ms,
    step_count = excluded.step_count, is_archived = excluded.is_archived,
    is_redacted = excluded.is_redacted, source_write_seq = excluded.source_write_seq
`;

const TSL_SEARCH_BUMP_SEQ_SQL =
  'UPDATE session_search_docs SET source_write_seq = ? WHERE lower_id = ?';

const TSL_SEARCH_BACKFILL_UPSERT_SQL = `${TSL_SEARCH_UPSERT_SQL}
  WHERE excluded.source_write_seq >= session_search_docs.source_write_seq
    AND session_search_docs.is_redacted = 0
`;

const TSL_SEARCH_SUBSTRING_CLAUSE_ASCII =
  '(instr(lower(d.title), ?) > 0 OR instr(lower(d.prompts_text), ?) > 0 OR instr(lower(d.artifact_names), ?) > 0 OR instr(lower(d.workspace_path), ?) > 0)';
const TSL_SEARCH_SUBSTRING_CLAUSE_DIRECT =
  '(instr(d.title, ?) > 0 OR instr(d.prompts_text, ?) > 0 OR instr(d.artifact_names, ?) > 0 OR instr(d.workspace_path, ?) > 0)';
const TSL_SEARCH_ASCII_LETTER_RE = /[a-z]/i;
const TSL_SEARCH_ARTIFACT_CACHE_TTL_MS = 15_000;
const TSL_SEARCH_ARTIFACT_CACHE_MAX = 512;
const tslSearchArtifactCache = new Map();

function tslSearchBuildSubstringClause(lowerTerm, { includeLowerId = false } = {}) {
  const base = TSL_SEARCH_ASCII_LETTER_RE.test(lowerTerm)
    ? TSL_SEARCH_SUBSTRING_CLAUSE_ASCII
    : TSL_SEARCH_SUBSTRING_CLAUSE_DIRECT;
  if (!includeLowerId) return base;
  return `(${base.slice(1, -1)} OR instr(d.lower_id, ?) > 0)`;
}

export function normalizeSearchAppSource(raw, { allowAll = false } = {}) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return allowAll ? 'all' : 'app';
  if (allowAll && s === 'all') return 'all';
  if (s === 'cli' || s === 'agy' || s === 'antigravity-cli' || /(?:^|[\\/])antigravity-cli(?:[\\/]|$)/.test(s)) {
    return 'cli';
  }
  if (
    s === 'ide' || s === 'ide_legacy' || s === 'antigravity-ide' || s === 'antigravity-idea' ||
    /(?:^|[\\/])antigravity-ide(?:a)?(?:[\\/]|$)/.test(s)
  ) {
    return 'ide';
  }
  if (s === 'ssh') return 'ssh';
  if (s === 'app' || s === 'desktop' || s === 'standalone' || s === 'antigravity') return 'app';
  return allowAll ? 'all' : 'app';
}

export function sanitizeFtsSearchQuery(rawQuery) {
  const cleaned = String(rawQuery || '').replace(/\0/g, '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, TSL_SEARCH_MAX_QUERY_CHARS);
  if (!cleaned) {
    return { query: '', terms: [], lowerTerms: [], ftsTerms: [], shortTerms: [], ftsMatchExpr: '' };
  }
  const terms = [];
  const lowerTerms = [];
  const seen = new Set();
  for (const tok of cleaned.split(/\s+/).filter(Boolean)) {
    const low = tok.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    terms.push(tok);
    lowerTerms.push(low);
    if (terms.length >= TSL_SEARCH_MAX_QUERY_TERMS) break;
  }
  const ftsTerms = [];
  const shortTerms = [];
  for (const tok of terms) {
    if (Array.from(tok).length >= 3) ftsTerms.push(tok);
    else shortTerms.push(tok.toLowerCase());
  }
  const ftsMatchExpr = ftsTerms.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' ');
  return { query: cleaned, terms, lowerTerms, ftsTerms, shortTerms, ftsMatchExpr };
}

function tslSearchResolveBrainDirs({ brainDirs = null, geminiDir = '' } = {}) {
  if (Array.isArray(brainDirs) && brainDirs.length > 0) {
    return brainDirs.map((d) => String(d || '').trim()).filter(Boolean);
  }
  const explicitGemini = String(geminiDir || '').trim();
  if (explicitGemini) {
    return [
      join(explicitGemini, 'antigravity', 'brain'),
      join(explicitGemini, 'antigravity-cli', 'brain'),
      join(explicitGemini, 'antigravity-ide', 'brain'),
      join(explicitGemini, 'antigravity-idea', 'brain'),
    ];
  }
  return Array.isArray(BRAIN_DIRS) ? BRAIN_DIRS : [];
}

function tslSearchIsIgnoredArtifactName(name) {
  const low = String(name || '').toLowerCase();
  return !low || low.startsWith('.') || low.endsWith('.metadata.json') || /\.resolved(?:\.\d+)?$/i.test(low);
}

export function collectConversationArtifactNames(cascadeId, brainDirs = null) {
  const cid = String(cascadeId || '').trim();
  if (!cid || typeof existsSync !== 'function' || typeof readdirSync !== 'function') return '';
  const dirs = tslSearchResolveBrainDirs({ brainDirs });
  if (dirs.length === 0) return '';

  const lowerCid = cid.toLowerCase();
  const names = [];
  const seen = new Set();
  let totalChars = 0;

  const pushName = (label) => {
    const clean = String(label || '').replace(/[\r\n\t]+/g, ' ').trim();
    if (!clean) return false;
    const key = clean.toLowerCase();
    if (seen.has(key)) return true;
    const nextLen = totalChars + (names.length > 0 ? 1 : 0) + clean.length;
    if (names.length >= TSL_SEARCH_MAX_ARTIFACT_ITEMS || nextLen > TSL_SEARCH_MAX_ARTIFACTS_CHARS) return false;
    seen.add(key);
    names.push(clean);
    totalChars = nextLen;
    return true;
  };

  for (const brainRoot of dirs) {
    if (!brainRoot) continue;
    const candidates = cid === lowerCid ? [join(brainRoot, cid)] : [join(brainRoot, cid), join(brainRoot, lowerCid)];
    for (const cidDir of candidates) {
      if (!existsSync(cidDir)) continue;
      let entries;
      try {
        entries = readdirSync(cidDir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const name = typeof entry === 'string' ? entry : String(entry?.name || '');
        if (!name) continue;
        const isDir = typeof entry === 'object' && typeof entry?.isDirectory === 'function' && entry.isDirectory();
        if (isDir) {
          if (name.startsWith('.') || TSL_SEARCH_SKIP_BRAIN_DIRS.has(name.toLowerCase())) continue;
          let subEntries;
          try {
            subEntries = readdirSync(join(cidDir, name), { withFileTypes: true });
          } catch {
            continue;
          }
          if (!Array.isArray(subEntries)) continue;
          for (const sub of subEntries) {
            const subName = typeof sub === 'string' ? sub : String(sub?.name || '');
            const subIsDir = typeof sub === 'object' && typeof sub?.isDirectory === 'function' && sub.isDirectory();
            if (subIsDir || tslSearchIsIgnoredArtifactName(subName)) continue;
            if (!pushName(`${name}/${subName}`)) return names.join('\n');
          }
        } else if (!tslSearchIsIgnoredArtifactName(name)) {
          if (!pushName(name)) return names.join('\n');
        }
      }
    }
  }
  return names.join('\n');
}

export function invalidateConversationArtifactCache(cascadeId = null) {
  if (cascadeId === null || cascadeId === undefined) {
    tslSearchArtifactCache.clear();
    return;
  }
  const lower = String(cascadeId || '').trim().toLowerCase();
  if (!lower) return;
  const prefix = `${lower}\0`;
  for (const key of tslSearchArtifactCache.keys()) {
    if (key.startsWith(prefix)) tslSearchArtifactCache.delete(key);
  }
}

export function collectConversationArtifactNamesCached(cascadeId, brainDirs = null, geminiDir = '') {
  const cid = String(cascadeId || '').trim();
  if (!cid) return '';
  const dirs = tslSearchResolveBrainDirs({ brainDirs, geminiDir });
  if (dirs.length === 0) return '';
  const cacheKey = `${cid.toLowerCase()}\0${dirs.join('|')}`;
  const now = Date.now();
  const cached = tslSearchArtifactCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    tslSearchArtifactCache.delete(cacheKey);
    tslSearchArtifactCache.set(cacheKey, cached);
    return cached.value;
  }
  const value = collectConversationArtifactNames(cid, dirs);
  if (cached) tslSearchArtifactCache.delete(cacheKey);
  tslSearchArtifactCache.set(cacheKey, { value, expiresAt: now + TSL_SEARCH_ARTIFACT_CACHE_TTL_MS });
  while (tslSearchArtifactCache.size > TSL_SEARCH_ARTIFACT_CACHE_MAX) {
    const oldestKey = tslSearchArtifactCache.keys().next().value;
    if (oldestKey === undefined) break;
    tslSearchArtifactCache.delete(oldestKey);
  }
  return value;
}

function tslSearchNormalizeWorkspacePath(rawWorkspaceUri) {
  const raw = String(rawWorkspaceUri || '').trim();
  if (!raw) return '';
  const bucket = normalizeWorkspaceBucket(raw);
  const candidate = bucket?.workspacePath || decodeWorkspaceFileUriToPath(raw) || raw;
  return String(candidate || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, TSL_SEARCH_MAX_WORKSPACE_CHARS);
}

function tslSearchExtractStepPrompt(step) {
  if (!step || typeof step !== 'object') return '';
  let text = '';
  if (typeof step.turnPromptClean === 'string' && step.turnPromptClean.trim()) {
    text = step.turnPromptClean;
  } else {
    const raw =
      (typeof step.turnPrompt === 'string' && step.turnPrompt.trim() ? step.turnPrompt : '') ||
      (typeof step.userPrompt === 'string' && step.userPrompt.trim() ? step.userPrompt : '');
    if (raw) text = extractCleanUserRequestBody(raw);
  }
  return String(text || '').replace(/\0/g, '').replace(/\s+/g, ' ').trim();
}

function tslSearchCreateBoundedPromptAccumulator() {
  const seen = new Set();
  const segments = [];
  const turns = [];
  let offset = 0;

  const appendTurn = (rawText, stepIndex) => {
    const norm = String(rawText || '').replace(/\0/g, '').replace(/\s+/g, ' ').trim();
    if (!norm) return true;
    const dedupeKey = norm.toLowerCase();
    if (seen.has(dedupeKey)) return true;
    const capped =
      norm.length > TSL_SEARCH_MAX_SINGLE_PROMPT_CHARS
        ? norm.slice(0, TSL_SEARCH_MAX_SINGLE_PROMPT_CHARS)
        : norm;
    const sepLen = segments.length > 0 ? 1 : 0;
    const remaining = TSL_SEARCH_MAX_PROMPTS_CHARS - offset - sepLen;
    if (remaining <= 0) return false;
    const piece = capped.length <= remaining ? capped : capped.slice(0, remaining);
    if (!piece) return false;
    seen.add(dedupeKey);
    const start = offset + sepLen;
    const end = start + piece.length;
    segments.push(piece);
    turns.push([start, end, Number.isInteger(stepIndex) && stepIndex >= 0 ? stepIndex : null]);
    offset = end;
    return offset < TSL_SEARCH_MAX_PROMPTS_CHARS;
  };

  return {
    appendTurn,
    finish(meta) {
      if (offset < TSL_SEARCH_MAX_PROMPTS_CHARS && typeof meta?.subagentSpec?.initialPrompt === 'string') {
        const initPrompt = extractCleanUserRequestBody(meta.subagentSpec.initialPrompt);
        if (initPrompt) appendTurn(initPrompt, 1);
      }
      return { promptsText: segments.join('\n'), promptTurns: turns };
    },
  };
}

function tslSearchBuildBoundedPrompts(steps, meta) {
  const list = Array.isArray(steps) ? steps : [];
  const acc = tslSearchCreateBoundedPromptAccumulator();

  for (let i = 0; i < list.length; i += 1) {
    const st = list[i];
    if (!st || typeof st !== 'object') continue;
    const prompt = tslSearchExtractStepPrompt(st);
    if (!prompt) continue;
    const rawIdx = Number(st.stepIndex);
    const stepIndex =
      st.stepIndex !== null && st.stepIndex !== undefined && Number.isInteger(rawIdx) && rawIdx >= 0
        ? rawIdx
        : i + 1;
    if (!acc.appendTurn(prompt, stepIndex)) break;
  }

  return acc.finish(meta);
}

function tslSearchAssembleDoc({
  cascadeId, meta = {}, promptsText = '', promptTurns = [], maxStepMs = 0,
  updatedAtMs = 0, stepCount = 0, isArchived = false, writeSeq = 0,
  artifactNames = null, brainDirs = null, geminiDir = '', resolvedBrainDirs = null,
}) {
  const cid = String(cascadeId || '').trim();
  const lowerId = cid.toLowerCase();
  const m = isPlainObject(meta) ? meta : {};
  const rawTitle = String(m.title || m.swarmMeta?.title || '').replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, TSL_SEARCH_MAX_TITLE_CHARS);
  const archived = Boolean(isArchived || m.archived);
  const effectiveUpdatedAtMs = Math.max(parseIsoMs(m.lastModifiedTime), Number(m.lastModifiedMs || 0), maxStepMs, Number(updatedAtMs || 0));
  const effectiveStepCount = Math.max(0, Number.isFinite(Number(stepCount)) ? Math.floor(Number(stepCount)) : 0);
  const appSource = normalizeSearchAppSource(m.appSource);
  const safeWriteSeq = Math.max(0, Math.floor(Number(writeSeq) || 0));

  // Already-redacted archived rows must never expose plaintext or leftover artifact filenames.
  if (archived && (!rawTitle || rawTitle === DEFAULT_REDACTED_SESSION_TITLE) && !promptsText) {
    return {
      cascadeId: cid, lowerId, title: '', workspacePath: '', appSource,
      promptsText: '', promptTurnsJson: '[]', artifactNames: '',
      updatedAtMs: effectiveUpdatedAtMs, stepCount: effectiveStepCount,
      isArchived: 1, isRedacted: 1, sourceWriteSeq: safeWriteSeq,
    };
  }

  const dirs = resolvedBrainDirs || tslSearchResolveBrainDirs({ brainDirs, geminiDir });
  return {
    cascadeId: cid, lowerId, title: rawTitle,
    workspacePath: tslSearchNormalizeWorkspacePath(m.workspaceUri), appSource,
    promptsText, promptTurnsJson: JSON.stringify(promptTurns),
    artifactNames: typeof artifactNames === 'string' ? artifactNames : collectConversationArtifactNames(cid, dirs),
    updatedAtMs: effectiveUpdatedAtMs, stepCount: effectiveStepCount,
    isArchived: archived ? 1 : 0, isRedacted: 0, sourceWriteSeq: safeWriteSeq,
  };
}

export function extractConversationSearchDoc({
  cascadeId, meta = {}, steps = [], updatedAtMs = 0, stepCount = 0,
  isArchived = false, writeSeq = 0, brainDirs = null, geminiDir = '', artifactNames = null,
}) {
  const m = isPlainObject(meta) ? meta : {};
  const list = Array.isArray(steps) ? steps : [];
  const { promptsText, promptTurns } = tslSearchBuildBoundedPrompts(list, m);
  let maxStepMs = 0;
  for (let i = 0; i < list.length; i += 1) {
    const t = Number(list[i]?.createdAtMs || 0);
    if (t > maxStepMs) maxStepMs = t;
  }
  return tslSearchAssembleDoc({
    cascadeId, meta: m, promptsText, promptTurns, maxStepMs, updatedAtMs,
    stepCount: Math.max(Number.isFinite(Number(stepCount)) ? Math.floor(Number(stepCount)) : 0, list.length),
    isArchived, writeSeq, artifactNames, brainDirs, geminiDir,
  });
}

function tslSearchHasTable(db, tableName) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName));
  } catch {
    return false;
  }
}

export function tslEnsureSearchSchema(db) {
  let existingAuSql = '';
  try {
    const existing = db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE name IN ('session_search_docs', 'session_search_fts', 'session_search_docs_ai', 'session_search_docs_ad', 'session_search_docs_au')"
    ).all();
    existingAuSql = String(existing?.find((r) => r?.name === 'session_search_docs_au')?.sql || '');
    if (Array.isArray(existing) && existing.length === 5 && /WHEN\s+old\.title\s+IS\s+NOT\s+new\.title/i.test(existingAuSql)) {
      return { ftsAvailable: true, tokenizer: 'existing' };
    }
  } catch {
    // Fall through to full schema ensure
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_search_docs (
      doc_id INTEGER PRIMARY KEY, cascade_id TEXT NOT NULL, lower_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL DEFAULT '', workspace_path TEXT NOT NULL DEFAULT '', app_source TEXT NOT NULL DEFAULT 'app',
      prompts_text TEXT NOT NULL DEFAULT '', prompt_turns_json TEXT NOT NULL DEFAULT '[]', artifact_names TEXT NOT NULL DEFAULT '',
      updated_at_ms INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0,
      is_archived INTEGER NOT NULL DEFAULT 0, is_redacted INTEGER NOT NULL DEFAULT 0, source_write_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_search_docs_updated ON session_search_docs(updated_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_search_docs_source ON session_search_docs(app_source, updated_at_ms DESC);
  `);

  let ftsAvailable = tslSearchHasTable(db, 'session_search_fts');
  let tokenizer = 'trigram';
  if (!ftsAvailable) {
    for (const tok of ['trigram', 'unicode61']) {
      try {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(
            title, prompts_text, artifact_names, workspace_path,
            content='session_search_docs', content_rowid='doc_id', tokenize='${tok}'
          );
        `);
        ftsAvailable = true;
        tokenizer = tok;
        break;
      } catch {
        ftsAvailable = false;
        tokenizer = 'none';
      }
    }
  }

  if (ftsAvailable) {
    if (existingAuSql && !/WHEN\s+old\.title\s+IS\s+NOT\s+new\.title/i.test(existingAuSql)) {
      db.exec('DROP TRIGGER IF EXISTS session_search_docs_au;');
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS session_search_docs_ai AFTER INSERT ON session_search_docs BEGIN
        INSERT INTO session_search_fts(rowid, title, prompts_text, artifact_names, workspace_path)
        VALUES (new.doc_id, new.title, new.prompts_text, new.artifact_names, new.workspace_path);
      END;
      CREATE TRIGGER IF NOT EXISTS session_search_docs_ad AFTER DELETE ON session_search_docs BEGIN
        INSERT INTO session_search_fts(session_search_fts, rowid, title, prompts_text, artifact_names, workspace_path)
        VALUES ('delete', old.doc_id, old.title, old.prompts_text, old.artifact_names, old.workspace_path);
      END;
      CREATE TRIGGER IF NOT EXISTS session_search_docs_au AFTER UPDATE ON session_search_docs
      WHEN old.title IS NOT new.title OR old.prompts_text IS NOT new.prompts_text
        OR old.artifact_names IS NOT new.artifact_names OR old.workspace_path IS NOT new.workspace_path
        OR old.doc_id IS NOT new.doc_id
      BEGIN
        INSERT INTO session_search_fts(session_search_fts, rowid, title, prompts_text, artifact_names, workspace_path)
        VALUES ('delete', old.doc_id, old.title, old.prompts_text, old.artifact_names, old.workspace_path);
        INSERT INTO session_search_fts(rowid, title, prompts_text, artifact_names, workspace_path)
        VALUES (new.doc_id, new.title, new.prompts_text, new.artifact_names, new.workspace_path);
      END;
    `);
  }
  return { ftsAvailable, tokenizer };
}

export function tslPrepareSearchUpsertStmt(db) {
  return db.prepare(TSL_SEARCH_UPSERT_SQL);
}

export function tslPrepareSearchSeqBumpStmt(db) {
  return db.prepare(TSL_SEARCH_BUMP_SEQ_SQL);
}

export function tslComputeSearchDocSig(doc) {
  if (!doc || typeof doc !== 'object') return '';
  const hash = createHash('sha256');
  for (const raw of [
    doc.cascadeId || '', doc.title || '', doc.workspacePath || '', doc.appSource || '',
    doc.promptsText || '', doc.promptTurnsJson || '', doc.artifactNames || '',
    Number(doc.stepCount || 0), doc.isArchived ? 1 : 0, doc.isRedacted ? 1 : 0,
  ]) {
    const value = String(raw);
    hash.update(String(value.length)).update(':').update(value).update('\0');
  }
  return hash.digest('hex');
}

/**
 * 同步热路径会话的搜索索引行：若索引内容签名未变且目标行存在，仅轻量推进 `source_write_seq`
 * 保持与 `conversations.write_seq` 对齐（免触发 `updated_at_ms` 二级索引写盘、免触发 FTS5 更新且免后续 backfill）；
 * 若签名变化或索引行已外部缺失则自动回退完整 upsert 自愈。
 */
export function tslSyncSearchDocInDb(db, doc, prevSearchDocSig, { upsertStmt = null, bumpSeqStmt = null } = {}) {
  const computedSig = tslComputeSearchDocSig(doc);
  if (prevSearchDocSig && prevSearchDocSig === computedSig && doc?.lowerId) {
    const bumpStmt = bumpSeqStmt || db.prepare(TSL_SEARCH_BUMP_SEQ_SQL);
    const res = bumpStmt.run(doc.sourceWriteSeq, doc.lowerId);
    if (Number(res?.changes || 0) > 0) return computedSig;
  }
  tslUpsertSearchDocInDb(db, doc, upsertStmt);
  return computedSig;
}

export function tslUpsertSearchDocInDb(db, doc, preparedStmt = null) {
  if (!db || !doc || !doc.lowerId) return;
  const stmt = preparedStmt || db.prepare(TSL_SEARCH_UPSERT_SQL);
  stmt.run(
    doc.cascadeId, doc.lowerId, doc.title, doc.workspacePath, doc.appSource,
    doc.promptsText, doc.promptTurnsJson, doc.artifactNames,
    doc.updatedAtMs, doc.stepCount, doc.isArchived, doc.isRedacted, doc.sourceWriteSeq
  );
}

export function tslUpdateColdSearchMetaInDb(
  db,
  { cascadeId, meta = {}, updatedAtMs = 0, stepCount = 0, isArchived = false, writeSeq = 0 }
) {
  const cid = String(cascadeId || '').trim();
  const lowerId = cid.toLowerCase();
  if (!lowerId) return;
  const existing = db.prepare('SELECT doc_id, is_redacted, updated_at_ms FROM session_search_docs WHERE lower_id = ?').get(lowerId);
  if (!existing || existing.is_redacted) return;
  const m = isPlainObject(meta) ? meta : {};
  const title = String(m.title || m.swarmMeta?.title || '').replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, TSL_SEARCH_MAX_TITLE_CHARS);
  const nextUpdatedAtMs = Math.max(parseIsoMs(m.lastModifiedTime), Number(m.lastModifiedMs || 0), Number(updatedAtMs || 0), Number(existing.updated_at_ms || 0));
  db.prepare(`
    UPDATE session_search_docs
    SET cascade_id = ?, title = ?, workspace_path = ?, app_source = ?,
        updated_at_ms = ?, step_count = ?, is_archived = ?, source_write_seq = ?
    WHERE lower_id = ?
  `).run(
    cid, title, tslSearchNormalizeWorkspacePath(m.workspaceUri), normalizeSearchAppSource(m.appSource),
    nextUpdatedAtMs, Math.max(0, Math.floor(Number(stepCount) || 0)),
    isArchived ? 1 : 0, Math.max(0, Math.floor(Number(writeSeq) || 0)), lowerId
  );
}

export function tslDeleteSearchDocsInDb(db, { lowerIds = [], truncateUnarchivedOnly = false, truncateAll = false } = {}) {
  if (!db || !tslSearchHasTable(db, 'session_search_docs')) return;
  if (truncateAll) {
    db.exec(
      truncateUnarchivedOnly
        ? 'DELETE FROM session_search_docs WHERE lower_id NOT IN (SELECT lower_id FROM conversations WHERE is_archived = 1);'
        : 'DELETE FROM session_search_docs;'
    );
    return;
  }
  const list = Array.from(lowerIds || []).filter(Boolean);
  for (let off = 0; off < list.length; off += SQLITE_IN_CHUNK_SIZE) {
    const chunk = list.slice(off, off + SQLITE_IN_CHUNK_SIZE);
    db.prepare(`DELETE FROM session_search_docs WHERE lower_id IN (${chunk.map(() => '?').join(',')})`).run(...chunk);
  }
}

export function tslScrubRedactedSearchDocsInDb(db, entries = []) {
  if (!db || !tslSearchHasTable(db, 'session_search_docs')) return 0;
  let scrubbed = 0;
  const upsertScrubbed = db.prepare(`
    INSERT INTO session_search_docs (
      cascade_id, lower_id, title, workspace_path, app_source,
      prompts_text, prompt_turns_json, artifact_names,
      updated_at_ms, step_count, is_archived, is_redacted, source_write_seq
    ) VALUES (?, ?, '', '', ?, '', '[]', '', ?, 0, 1, 1, ?)
    ON CONFLICT(lower_id) DO UPDATE SET
      cascade_id = excluded.cascade_id, title = '', workspace_path = '',
      prompts_text = '', prompt_turns_json = '[]', artifact_names = '',
      is_archived = 1, is_redacted = 1,
      source_write_seq = MAX(session_search_docs.source_write_seq, excluded.source_write_seq)
  `);
  for (const item of entries || []) {
    const cid = String(item?.cascadeId || '').trim();
    const lowerId = String(item?.lowerId || cid).trim().toLowerCase();
    if (!lowerId) continue;
    upsertScrubbed.run(cid || lowerId, lowerId, normalizeSearchAppSource(item?.appSource), Number(item?.updatedAtMs || 0), Math.max(0, Math.floor(Number(item?.writeSeq) || 0)));
    scrubbed += 1;
  }
  if (scrubbed > 0 && tslSearchHasTable(db, 'session_search_fts')) {
    try {
      db.exec("INSERT INTO session_search_fts(session_search_fts) VALUES('optimize');");
    } catch {
      // Ignore optimize failure when FTS5 segment is empty
    }
  }
  return scrubbed;
}

export function tslRekeySearchDocInDb(db, { fromLower, toCascadeId, toLower, nextMeta = null, writeSeq = 0, deleteSourceOnly = false }) {
  if (!db || !tslSearchHasTable(db, 'session_search_docs') || !fromLower) return;
  if (deleteSourceOnly) {
    db.prepare('DELETE FROM session_search_docs WHERE lower_id = ?').run(fromLower);
    return;
  }
  const src = db.prepare('SELECT * FROM session_search_docs WHERE lower_id = ?').get(fromLower);
  if (!src) return;
  db.prepare('DELETE FROM session_search_docs WHERE lower_id = ?').run(fromLower);
  const m = isPlainObject(nextMeta) ? nextMeta : null;
  const nextTitle = m ? String(m.title || m.swarmMeta?.title || src.title || '').trim().slice(0, TSL_SEARCH_MAX_TITLE_CHARS) : src.title;
  const nextWorkspace = m && m.workspaceUri ? tslSearchNormalizeWorkspacePath(m.workspaceUri) : src.workspace_path;
  const nextSource = m && m.appSource ? normalizeSearchAppSource(m.appSource) : src.app_source;
  const nextArchived = m && Object.prototype.hasOwnProperty.call(m, 'archived') ? (m.archived ? 1 : 0) : src.is_archived;
  tslUpsertSearchDocInDb(db, {
    cascadeId: toCascadeId, lowerId: toLower,
    title: src.is_redacted ? '' : nextTitle, workspacePath: src.is_redacted ? '' : nextWorkspace,
    appSource: nextSource, promptsText: src.is_redacted ? '' : src.prompts_text,
    promptTurnsJson: src.is_redacted ? '[]' : src.prompt_turns_json,
    artifactNames: src.is_redacted ? '' : src.artifact_names,
    updatedAtMs: Number(src.updated_at_ms || 0), stepCount: Number(src.step_count || 0),
    isArchived: nextArchived, isRedacted: src.is_redacted ? 1 : 0,
    sourceWriteSeq: Math.max(Number(src.source_write_seq || 0), Number(writeSeq || 0)),
  });
}

function tslSearchParseStepAccounting(accountingJson, fallbackPos) {
  let createdAtMs = 0;
  let stepIndex = Number(fallbackPos) + 1;
  if (typeof accountingJson !== 'string' || !accountingJson) {
    return { stepIndex, createdAtMs };
  }
  try {
    const acc = JSON.parse(accountingJson);
    if (Array.isArray(acc)) {
      if (acc[0] !== null && acc[0] !== undefined && Number.isInteger(Number(acc[0])) && Number(acc[0]) >= 0) {
        stepIndex = Number(acc[0]);
      }
      createdAtMs = Number(acc[1] || 0);
    } else if (acc && typeof acc === 'object') {
      if (acc.stepIndex !== null && acc.stepIndex !== undefined && Number.isInteger(Number(acc.stepIndex)) && Number(acc.stepIndex) >= 0) {
        stepIndex = Number(acc.stepIndex);
      }
      createdAtMs = Number(acc.createdAtMs || 0);
    }
  } catch {
    // Ignore malformed accounting tuple
  }
  return { stepIndex, createdAtMs };
}

function tslSearchPrepareLedgerLoadStmts(db) {
  return {
    stepsWithDetail: db.prepare(
      'SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ? AND detail_json IS NOT NULL ORDER BY pos ASC'
    ),
    lastStepAcc: db.prepare(
      'SELECT pos, accounting_json FROM steps WHERE cascade_id = ? ORDER BY pos DESC LIMIT 1'
    ),
  };
}

function tslSearchLoadDocFromLedgerRows(
  db,
  convRow,
  { brainDirs = null, geminiDir = '', resolvedBrainDirs = null, stmts = null, parsedMeta = null } = {}
) {
  let meta = parsedMeta;
  if (!meta) {
    try {
      meta = JSON.parse(convRow.meta_json) || {};
    } catch {
      meta = {};
    }
  }
  const m = isPlainObject(meta) ? meta : {};
  const loadStmts = stmts || tslSearchPrepareLedgerLoadStmts(db);
  const acc = tslSearchCreateBoundedPromptAccumulator();
  let maxStepMs = 0;

  for (const sr of loadStmts.stepsWithDetail.iterate(convRow.cascade_id)) {
    const rawDetail = sr?.detail_json;
    // Fast pre-filter: match only prompt keys (`"turnPromptClean"`, `"turnPrompt"`, `"userPrompt"`),
    // avoiding false positives from `contextChannels.systemPrompt` present on every tool step.
    if (
      typeof rawDetail !== 'string' ||
      (!rawDetail.includes('"turnPrompt') && !rawDetail.includes('"userPrompt'))
    ) {
      continue;
    }
    let detail = null;
    try {
      detail = JSON.parse(rawDetail);
    } catch {
      continue;
    }
    const prompt = tslSearchExtractStepPrompt(detail);
    if (!prompt) continue;
    const { stepIndex, createdAtMs } = tslSearchParseStepAccounting(sr.accounting_json, sr.pos);
    if (createdAtMs > maxStepMs) maxStepMs = createdAtMs;
    if (!acc.appendTurn(prompt, stepIndex)) break;
  }

  const lastRow = loadStmts.lastStepAcc.get(convRow.cascade_id);
  if (lastRow) {
    const { createdAtMs } = tslSearchParseStepAccounting(lastRow.accounting_json, lastRow.pos);
    if (createdAtMs > maxStepMs) maxStepMs = createdAtMs;
  }

  const { promptsText, promptTurns } = acc.finish(m);
  return tslSearchAssembleDoc({
    cascadeId: convRow.cascade_id,
    meta: m,
    promptsText,
    promptTurns,
    maxStepMs,
    updatedAtMs: Number(convRow.updated_at_ms || 0),
    stepCount: Number(convRow.step_count || 0),
    isArchived: Boolean(convRow.is_archived),
    writeSeq: Number(convRow.write_seq || 0),
    brainDirs,
    geminiDir,
    resolvedBrainDirs,
  });
}

export function tslBackfillSearchIndexInDb(db, { maxBatch = TSL_SEARCH_DEFAULT_BACKFILL_BATCH, brainDirs = null, geminiDir = '' } = {}) {
  tslEnsureSearchSchema(db);
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(maxBatch) || TSL_SEARCH_DEFAULT_BACKFILL_BATCH)));
  const pendingRows = db.prepare(TSL_SEARCH_PENDING_SQL).all(limit + 1);
  if (!pendingRows || pendingRows.length === 0) return { indexed: 0, remaining: 0 };

  const hasMore = pendingRows.length > limit;
  const batch = hasMore ? pendingRows.slice(0, limit) : pendingRows;

  // Build search docs (streaming step reads + artifact directory scans) BEFORE acquiring
  // the exclusive SQLite write lock so `BEGIN IMMEDIATE` only executes tight upserts.
  const resolvedBrainDirs = tslSearchResolveBrainDirs({ brainDirs, geminiDir });
  const loadStmts = tslSearchPrepareLedgerLoadStmts(db);
  const docs = [];
  for (const row of batch) {
    docs.push(tslSearchLoadDocFromLedgerRows(db, row, { resolvedBrainDirs, stmts: loadStmts }));
  }

  const backfillUpsertStmt = db.prepare(TSL_SEARCH_BACKFILL_UPSERT_SQL);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const doc of docs) {
      tslUpsertSearchDocInDb(db, doc, backfillUpsertStmt);
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }

  let remaining = 0;
  if (hasMore) {
    const cntRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM conversations c
      LEFT JOIN session_search_docs d ON d.lower_id = c.lower_id
      WHERE d.lower_id IS NULL OR d.source_write_seq < c.write_seq
    `).get();
    remaining = Number(cntRow?.cnt || 0);
  }
  return { indexed: batch.length, remaining };
}

function tslSearchFindMatchRanges(text, lowerTerms) {
  const str = String(text || '');
  if (!str || !Array.isArray(lowerTerms) || lowerTerms.length === 0) return [];
  const lower = str.toLowerCase();
  const rawRanges = [];
  for (const term of lowerTerms) {
    if (!term) continue;
    let pos = 0;
    let hits = 0;
    while (pos < lower.length && hits < 16) {
      const idx = lower.indexOf(term, pos);
      if (idx < 0) break;
      rawRanges.push({ start: idx, end: idx + term.length });
      pos = idx + term.length;
      hits += 1;
    }
  }
  if (rawRanges.length === 0) return [];
  rawRanges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [rawRanges[0]];
  for (let i = 1; i < rawRanges.length; i += 1) {
    const cur = rawRanges[i];
    const last = merged[merged.length - 1];
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

function tslSearchBuildSnippet(sourceText, lowerTerms, { boundStart = 0, boundEnd = -1 } = {}) {
  const full = String(sourceText || '');
  const segStart = Math.max(0, boundStart);
  const segEnd = boundEnd >= segStart && boundEnd <= full.length ? boundEnd : full.length;
  const segment = full.slice(segStart, segEnd).replace(/[\r\n]+/g, ' ').trim();
  if (!segment) return { snippet: '', matchRanges: [] };

  const allRanges = tslSearchFindMatchRanges(segment, lowerTerms);
  if (segment.length <= TSL_SEARCH_SNIPPET_MAX_CHARS) {
    return { snippet: segment, matchRanges: allRanges };
  }
  const firstHit = allRanges[0]?.start ?? 0;
  let winStart = Math.max(0, firstHit - TSL_SEARCH_SNIPPET_LEAD_CHARS);
  let winEnd = Math.min(segment.length, winStart + TSL_SEARCH_SNIPPET_MAX_CHARS);
  if (winEnd - winStart < TSL_SEARCH_SNIPPET_MAX_CHARS && winStart > 0) {
    winStart = Math.max(0, winEnd - TSL_SEARCH_SNIPPET_MAX_CHARS);
  }
  const excerpt = `${winStart > 0 ? '…' : ''}${segment.slice(winStart, winEnd).trim()}${winEnd < segment.length ? '…' : ''}`;
  return { snippet: excerpt, matchRanges: tslSearchFindMatchRanges(excerpt, lowerTerms) };
}

function tslSearchParsePromptTurns(rawJson) {
  if (Array.isArray(rawJson)) return rawJson;
  if (typeof rawJson !== 'string' || !rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function tslSearchScoreCandidate(doc, parsedQuery, bm25Rank = null) {
  const lowerTerms = parsedQuery.lowerTerms;
  const fullLowerQuery = parsedQuery.query.toLowerCase();
  const fields = [
    { key: 'title', text: String(doc.title || ''), weight: 40 },
    { key: 'artifact', text: String(doc.artifact_names ?? doc.artifactNames ?? ''), weight: 32 },
    { key: 'prompt', text: String(doc.prompts_text ?? doc.promptsText ?? ''), weight: 26 },
    { key: 'workspace', text: String(doc.workspace_path ?? doc.workspacePath ?? ''), weight: 16 },
  ];
  const lowerCascadeId = String(doc.lower_id || doc.lowerId || doc.cascade_id || doc.cascadeId || '').toLowerCase();

  const fieldHits = fields.map((f) => {
    const lowerText = f.text.toLowerCase();
    let count = 0;
    for (const term of lowerTerms) {
      if (lowerText.includes(term)) count += 1;
    }
    return { ...f, lowerText, count, exactPhrase: fullLowerQuery.length > 0 && lowerText.includes(fullLowerQuery) };
  });

  for (const term of lowerTerms) {
    if (!fieldHits.some((f) => f.lowerText.includes(term)) && !lowerCascadeId.includes(term)) return null;
  }

  let bestField = null;
  let bestFieldScore = -1;
  for (const fh of fieldHits) {
    if (fh.count === 0) continue;
    const fScore = fh.weight + fh.count * 12 + (fh.count === lowerTerms.length ? 15 : 0) + (fh.exactPhrase ? 18 : 0);
    if (fScore > bestFieldScore) {
      bestFieldScore = fScore;
      bestField = fh;
    }
  }

  const matchedIn = bestField ? bestField.key : 'title';
  let snippet = '';
  let matchRanges = [];
  let matchedStepIndex = null;

  if (matchedIn === 'prompt') {
    const promptsText = bestField.text;
    const turns = tslSearchParsePromptTurns(doc.prompt_turns_json ?? doc.promptTurns);
    let chosenTurn = null;
    let bestTurnHits = -1;
    for (const turn of turns) {
      if (!Array.isArray(turn) || turn.length < 2) continue;
      const [tStart, tEnd, tStepIdx] = turn;
      const sliceLow = promptsText.slice(tStart, tEnd).toLowerCase();
      let hits = 0;
      for (const term of lowerTerms) if (sliceLow.includes(term)) hits += 1;
      if (hits > bestTurnHits) {
        bestTurnHits = hits;
        chosenTurn = { start: tStart, end: tEnd, stepIndex: tStepIdx };
      }
    }
    if (chosenTurn && bestTurnHits > 0) {
      matchedStepIndex =
        chosenTurn.stepIndex !== null && chosenTurn.stepIndex !== undefined &&
        Number.isInteger(Number(chosenTurn.stepIndex)) && Number(chosenTurn.stepIndex) >= 0
          ? Number(chosenTurn.stepIndex)
          : null;
      const built = tslSearchBuildSnippet(promptsText, lowerTerms, { boundStart: chosenTurn.start, boundEnd: chosenTurn.end });
      snippet = built.snippet;
      matchRanges = built.matchRanges;
    } else {
      const built = tslSearchBuildSnippet(promptsText, lowerTerms);
      snippet = built.snippet;
      matchRanges = built.matchRanges;
    }
  } else if (matchedIn === 'artifact') {
    const lines = bestField.text.split('\n').filter(Boolean);
    const matchedLines = lines.filter((line) => lowerTerms.some((term) => line.toLowerCase().includes(term)));
    const built = tslSearchBuildSnippet((matchedLines.length > 0 ? matchedLines : lines).join(' · '), lowerTerms);
    snippet = built.snippet;
    matchRanges = built.matchRanges;
  } else {
    const text = bestField ? bestField.text : String(doc.title || doc.cascade_id || doc.cascadeId || '');
    const built = tslSearchBuildSnippet(text, lowerTerms);
    snippet = built.snippet;
    matchRanges = built.matchRanges;
  }

  const bm25Bonus = typeof bm25Rank === 'number' && Number.isFinite(bm25Rank) ? Math.min(30, Math.max(0, -bm25Rank * 2)) : 0;
  return {
    cascadeId: String(doc.cascade_id || doc.cascadeId || ''),
    title: String(doc.title || ''),
    appSource: normalizeSearchAppSource(doc.app_source ?? doc.appSource),
    workspacePath: String(doc.workspace_path ?? doc.workspacePath ?? ''),
    updatedAtMs: Number(doc.updated_at_ms ?? doc.updatedAtMs ?? 0),
    stepCount: Number(doc.step_count ?? doc.stepCount ?? 0),
    archived: Boolean(doc.is_archived ?? doc.archived),
    matchedIn,
    snippet,
    matchRanges,
    matchedStepIndex,
    _score: Math.max(1, bestFieldScore) + bm25Bonus,
  };
}

function tslSearchEmptyResponse(query, source, engine, backfill = { indexed: 0, remaining: 0 }) {
  return { ok: true, query, source, engine, total: 0, results: [], backfill };
}

function tslSearchFinalizeResults(scoredItems, limit) {
  scoredItems.sort((a, b) => b._score - a._score || b.updatedAtMs - a.updatedAtMs || a.cascadeId.localeCompare(b.cascadeId));
  return scoredItems.slice(0, limit).map(({ _score, ...pub }) => pub);
}

export function searchLedgerDb(
  db,
  {
    query = '',
    limit = 20,
    source = 'all',
    includeArchived = true,
    readOnly = false,
    maxFallbackScan = TSL_SEARCH_DEFAULT_BACKFILL_BATCH,
    brainDirs = null,
    geminiDir = '',
  } = {}
) {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  const sourceFilter = normalizeSearchAppSource(source, { allowAll: true });
  const parsedQuery = sanitizeFtsSearchQuery(query);
  if (!parsedQuery.query) {
    return { ok: true, query: '', source: sourceFilter, engine: 'none', total: 0, results: [] };
  }

  const hasDocsTable = tslSearchHasTable(db, 'session_search_docs');
  const hasFtsTable = hasDocsTable && tslSearchHasTable(db, 'session_search_fts');
  const candidateLimit = Math.min(250, Math.max(safeLimit * 4, 40));
  const candidatesByLower = new Map();
  let engine = 'scan';

  if (hasDocsTable) {
    const whereClauses = ['d.is_redacted = 0'];
    const baseParams = [];
    if (sourceFilter !== 'all') {
      whereClauses.push('d.app_source = ?');
      baseParams.push(sourceFilter);
    }
    if (!includeArchived) whereClauses.push('d.is_archived = 0');

    let usedFts = false;
    if (hasFtsTable && parsedQuery.ftsTerms.length > 0) {
      const ftsClauses = [...whereClauses];
      const ftsParams = [parsedQuery.ftsMatchExpr, ...baseParams];
      for (const st of parsedQuery.shortTerms) {
        ftsClauses.push(tslSearchBuildSubstringClause(st));
        ftsParams.push(st, st, st, st);
      }
      ftsParams.push(candidateLimit);
      try {
        const rows = db.prepare(`
          SELECT d.*, bm25(session_search_fts, 4.0, 2.0, 3.0, 1.0) AS _bm25_rank
          FROM session_search_fts
          JOIN session_search_docs d ON d.doc_id = session_search_fts.rowid
          WHERE session_search_fts MATCH ? AND ${ftsClauses.join(' AND ')}
          ORDER BY _bm25_rank ASC, d.updated_at_ms DESC
          LIMIT ?
        `).all(...ftsParams);
        for (const row of rows || []) {
          candidatesByLower.set(row.lower_id, { row, bm25Rank: Number(row._bm25_rank) });
        }
        usedFts = true;
        engine = parsedQuery.shortTerms.length > 0 ? 'fts5+hybrid' : 'fts5';
      } catch {
        usedFts = false;
      }
    }

    if (!usedFts) {
      const subClauses = [...whereClauses];
      const subParams = [...baseParams];
      for (const low of parsedQuery.lowerTerms) {
        subClauses.push(tslSearchBuildSubstringClause(low, { includeLowerId: true }));
        subParams.push(low, low, low, low, low);
      }
      subParams.push(candidateLimit);
      const rows = db.prepare(`
        SELECT d.* FROM session_search_docs d
        WHERE ${subClauses.join(' AND ')}
        ORDER BY d.updated_at_ms DESC LIMIT ?
      `).all(...subParams);
      for (const row of rows || []) candidatesByLower.set(row.lower_id, { row, bm25Rank: null });
      engine = hasFtsTable ? 'fts5-short-fallback' : 'docs-substring';
    } else if (parsedQuery.terms.length === 1 && TSL_SEARCH_HEX_PREFIX_RE.test(parsedQuery.terms[0])) {
      const idRows = db.prepare(`
        SELECT d.* FROM session_search_docs d
        WHERE d.lower_id LIKE ? AND ${whereClauses.join(' AND ')}
        ORDER BY d.updated_at_ms DESC LIMIT ?
      `).all(`${parsedQuery.lowerTerms[0]}%`, ...baseParams, safeLimit);
      for (const row of idRows || []) {
        if (!candidatesByLower.has(row.lower_id)) candidatesByLower.set(row.lower_id, { row, bm25Rank: null });
      }
    }
  }

  // In read-only mode (e.g. CLI on an unbackfilled DB), seamlessly scan bounded unindexed rows.
  if (readOnly && tslSearchHasTable(db, 'conversations')) {
    const scanCap = Math.max(0, Math.min(500, Math.floor(Number(maxFallbackScan) || TSL_SEARCH_DEFAULT_BACKFILL_BATCH)));
    if (scanCap > 0) {
      const unindexedRows = hasDocsTable
        ? db.prepare(TSL_SEARCH_PENDING_SQL).all(scanCap)
        : db.prepare('SELECT cascade_id, lower_id, is_archived, step_count, write_seq, updated_at_ms, meta_json FROM conversations ORDER BY updated_at_ms DESC LIMIT ?').all(scanCap);
      if (unindexedRows && unindexedRows.length > 0) {
        const resolvedBrainDirs = tslSearchResolveBrainDirs({ brainDirs, geminiDir });
        const loadStmts = tslSearchPrepareLedgerLoadStmts(db);
        for (const convRow of unindexedRows) {
          let parsedMeta = {};
          try {
            parsedMeta = JSON.parse(convRow.meta_json) || {};
          } catch {
            parsedMeta = {};
          }
          if (sourceFilter !== 'all' && normalizeSearchAppSource(parsedMeta.appSource) !== sourceFilter) {
            continue;
          }
          if (!includeArchived && Boolean(convRow.is_archived || parsedMeta.archived)) {
            continue;
          }
          const doc = tslSearchLoadDocFromLedgerRows(db, convRow, {
            resolvedBrainDirs,
            stmts: loadStmts,
            parsedMeta,
          });
          if (doc.isRedacted) continue;
          candidatesByLower.set(doc.lowerId, { row: doc, bm25Rank: null });
        }
      }
    }
  }

  const scored = [];
  for (const { row, bm25Rank } of candidatesByLower.values()) {
    const hit = tslSearchScoreCandidate(row, parsedQuery, bm25Rank);
    if (hit) scored.push(hit);
  }
  return {
    ok: true,
    query: parsedQuery.query,
    source: sourceFilter,
    engine,
    total: scored.length,
    results: tslSearchFinalizeResults(scored, safeLimit),
  };
}

export function searchLedgerSqliteFile(
  sqliteFilePath,
  {
    query = '',
    limit = 20,
    source = 'all',
    includeArchived = true,
    readOnly = false,
    allowWriteBackfill = !readOnly,
    maxBackfill = TSL_SEARCH_DEFAULT_BACKFILL_BATCH,
    brainDirs = null,
    geminiDir = '',
  } = {}
) {
  const sourceFilter = normalizeSearchAppSource(source, { allowAll: true });
  const parsedQuery = sanitizeFtsSearchQuery(query);
  if (!parsedQuery.query) return tslSearchEmptyResponse('', sourceFilter, 'none');
  if (!sqliteFilePath || !hasBuiltinNodeSqlite() || !existsSync(sqliteFilePath)) {
    return tslSearchEmptyResponse(parsedQuery.query, sourceFilter, 'none');
  }

  let backfill = { indexed: 0, remaining: 0 };
  let shouldWriteBackfill = !readOnly && allowWriteBackfill;
  if (isSqliteDbReadyForRead(sqliteFilePath)) {
    let needsBackfill = false;
    let fastResult = null;
    try {
      withReadOnlySqliteDb(sqliteFilePath, (db) => {
        const hasDocs = tslSearchHasTable(db, 'session_search_docs');
        const hasFts = hasDocs && tslSearchHasTable(db, 'session_search_fts');
        if (hasDocs && hasFts) {
          const pending = db.prepare(`
            SELECT 1 FROM conversations c
            LEFT JOIN session_search_docs d ON d.lower_id = c.lower_id
            WHERE d.lower_id IS NULL OR d.source_write_seq < c.write_seq
            LIMIT 1
          `).get();
          needsBackfill = Boolean(pending);
        } else {
          needsBackfill = true;
        }
        if (!needsBackfill || readOnly || !allowWriteBackfill) {
          fastResult = searchLedgerDb(db, {
            query: parsedQuery.query, limit, source: sourceFilter, includeArchived,
            readOnly: true, maxFallbackScan: maxBackfill, brainDirs, geminiDir,
          });
        }
      });
    } catch {
      needsBackfill = shouldWriteBackfill;
    }
    if (fastResult) return { ...fastResult, backfill };
    shouldWriteBackfill = needsBackfill && shouldWriteBackfill;
  }

  if (shouldWriteBackfill) {
    let out = null;
    tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      backfill = tslBackfillSearchIndexInDb(db, { maxBatch: maxBackfill, brainDirs, geminiDir });
      out = searchLedgerDb(db, {
        query: parsedQuery.query, limit, source: sourceFilter, includeArchived,
        readOnly: false, maxFallbackScan: 0, brainDirs, geminiDir,
      });
    });
    return out ? { ...out, backfill } : tslSearchEmptyResponse(parsedQuery.query, sourceFilter, 'none', backfill);
  }

  const out = withReadOnlySqliteDb(sqliteFilePath, (db) =>
    searchLedgerDb(db, {
      query: parsedQuery.query, limit, source: sourceFilter, includeArchived,
      readOnly: true, maxFallbackScan: 0, brainDirs, geminiDir,
    })
  );
  return out ? { ...out, backfill } : tslSearchEmptyResponse(parsedQuery.query, sourceFilter, 'none', backfill);
}

export function searchInMemoryTrajectoryEntries(
  entries = [],
  { query = '', limit = 20, source = 'all', includeArchived = true, brainDirs = null, geminiDir = '' } = {}
) {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  const sourceFilter = normalizeSearchAppSource(source, { allowAll: true });
  const parsedQuery = sanitizeFtsSearchQuery(query);
  if (!parsedQuery.query) return tslSearchEmptyResponse('', sourceFilter, 'memory');

  const scored = [];
  for (const [cascadeId, entry] of entries || []) {
    if (!cascadeId || !entry || typeof entry !== 'object') continue;
    const doc = extractConversationSearchDoc({
      cascadeId, meta: entry, steps: Array.isArray(entry.steps) ? entry.steps : [],
      updatedAtMs: Number(entry.lastModifiedMs || 0),
      stepCount: Array.isArray(entry.steps) ? entry.steps.length : 0,
      isArchived: Boolean(entry.archived), brainDirs, geminiDir,
    });
    if (doc.isRedacted) continue;
    if (sourceFilter !== 'all' && doc.appSource !== sourceFilter) continue;
    if (!includeArchived && doc.isArchived) continue;
    const hit = tslSearchScoreCandidate(doc, parsedQuery, null);
    if (hit) scored.push(hit);
  }
  return {
    ok: true,
    query: parsedQuery.query,
    source: sourceFilter,
    engine: 'memory',
    total: scored.length,
    results: tslSearchFinalizeResults(scored, safeLimit),
    backfill: { indexed: 0, remaining: 0 },
  };
}
