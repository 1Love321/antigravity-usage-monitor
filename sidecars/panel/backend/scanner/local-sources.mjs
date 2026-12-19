/** @fileoverview 本地会话文件、摘要索引、标题与 Swarm 清单来源。 */

import {
  ANNOTATION_DIRS,
  BRAIN_DIR,
  BRAIN_DIRS,
  CONVERSATIONS_DIR,
  CONVERSATION_DIRS,
} from '../core/environment.mjs';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { computeSqliteWalSig, hasBuiltinNodeSqlite } from '../storage/sqlite/client.mjs';
import { createLocalConversationFileSnapshot } from '../sources/conversation-file-snapshot.mjs';
import { extractShortPromptTitle } from '../../shared/prompt-clean.mjs';
import { join } from 'node:path';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { readAnnotationTitleForCascade, readLocalSummaryIndex } from '../storage/sqlite/native-summary.mjs';
import { resolveTranscriptPathInLogsDir } from '../sources/transcript-fallback.mjs';

const CONV_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(db|pb|db-wal)$/i;
const TRANSCRIPT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const brainDirListingMemo = new Map();
export const knownExistingTranscriptPaths = new Set();
export const localConversationFileSnapshot = createLocalConversationFileSnapshot();
const localSummaryIndexes = new WeakMap();

/**
 * 联合扫描本地多端（Desktop / CLI / IDE）的 `conversations` 与 `brain/<id>/.system_generated/logs/transcript.jsonl`，
 * 按小写 `cascadeId` 归并关联磁盘文件路径，并汇报目录可读性与扫描完整性。
 *
 * @returns {{ map: Map<string, string[]>, complete: boolean, readableDirs: Set<string>, readableConversationDirs: Set<string>, brainCascadeIdsByDir: Map<string, Set<string> | null> }}
 */
export function scanLocalConversationFiles() {
  const map = new Map();
  const readableDirs = new Set();
  const readableConversationDirs = new Set();
  let complete = true;
  const convDirs =
    Array.isArray(CONVERSATION_DIRS) && CONVERSATION_DIRS.length > 0
      ? CONVERSATION_DIRS
      : [CONVERSATIONS_DIR];
  for (const dir of convDirs) {
    if (!dir || !existsSync(dir)) continue;
    try {
      const names = readdirSync(dir);
      readableDirs.add(dir);
      readableConversationDirs.add(dir);
      for (const rawName of names) {
        const name = String(rawName || '');
        const m = name.match(CONV_FILE_RE);
        if (!m) continue;
        const cascadeId = m[1].toLowerCase();
        if (!map.has(cascadeId)) map.set(cascadeId, []);
        map.get(cascadeId).push(join(dir, name));
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        complete = false;
      }
    }
  }

  const brainDirs =
    Array.isArray(BRAIN_DIRS) && BRAIN_DIRS.length > 0 ? BRAIN_DIRS : [BRAIN_DIR];
  const brainCascadeIdsByDir = new Map();
  for (const dir of brainDirs) {
    if (!dir) continue;
    try {
      const dirSt = statSync(dir, { throwIfNoEntry: false });
      if (!dirSt) {
        brainCascadeIdsByDir.set(dir, null);
        brainDirListingMemo.delete(dir);
        continue;
      }
      const dirMtimeMs = dirSt.mtimeMs || 0;
      let cachedListing = dirMtimeMs > 0 ? brainDirListingMemo.get(dir) : null;
      if (!cachedListing || cachedListing.mtimeMs !== dirMtimeMs) {
        const uuidItems = [];
        const cascadeIds = new Set();
        for (const rawName of readdirSync(dir)) {
          const name = String(rawName || '').trim();
          const cascadeId = name.toLowerCase();
          if (!TRANSCRIPT_UUID_RE.test(cascadeId)) continue;
          uuidItems.push({ name, cascadeId });
          cascadeIds.add(cascadeId);
        }
        cachedListing = { mtimeMs: dirMtimeMs, uuidItems, cascadeIds };
        if (dirMtimeMs > 0) {
          brainDirListingMemo.set(dir, cachedListing);
        }
      }
      brainCascadeIdsByDir.set(dir, cachedListing.cascadeIds);
      readableDirs.add(dir);
      for (const { name, cascadeId } of cachedListing.uuidItems) {
        const transcriptPath = join(dir, name, '.system_generated', 'logs', 'transcript.jsonl');
        if (!knownExistingTranscriptPaths.has(transcriptPath)) {
          if (!existsSync(transcriptPath)) continue;
          if (dirMtimeMs > 0) {
            knownExistingTranscriptPaths.add(transcriptPath);
          }
        }
        if (!map.has(cascadeId)) map.set(cascadeId, []);
        map.get(cascadeId).push(transcriptPath);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        complete = false;
      }
    }
  }

  const annotationDirs = Array.isArray(ANNOTATION_DIRS) ? ANNOTATION_DIRS : [];
  if (annotationDirs.length > 0 && map.size > 0) {
    for (const annDir of annotationDirs) {
      if (!annDir || !existsSync(annDir)) continue;
      try {
        for (const rawName of readdirSync(annDir)) {
          const name = String(rawName || '');
          if (!name.toLowerCase().endsWith('.pbtxt')) continue;
          const cascadeId = name.slice(0, -6).toLowerCase();
          const fileList = map.get(cascadeId);
          if (fileList) {
            fileList.push(join(annDir, name));
          }
        }
      } catch {
        // 忽略注释目录读取异常
      }
    }
  }
  return { map, complete, readableDirs, readableConversationDirs, brainCascadeIdsByDir };
}

export function discoverLocalConversationFiles() {
  return scanLocalConversationFiles().map;
}

export function readConversationMtime(files = [], statSyncFn = statSync) {
  let mtimeMs = 0;
  for (const nameOrPath of files) {
    try {
      const fullPath = /[\\/]|^[a-zA-Z]:/.test(nameOrPath)
        ? nameOrPath
        : join(CONVERSATIONS_DIR, nameOrPath);
      const st = statSyncFn(fullPath, { throwIfNoEntry: false });
      if (/\.db-wal$/i.test(fullPath) && Number(st?.size || 0) <= 0) continue;
      mtimeMs = Math.max(mtimeMs, Number(st?.mtimeMs || 0));
    } catch {
      // 轨迹文件可能在目录枚举后被宿主删除。
    }
  }
  return mtimeMs;
}

export const MAX_TRANSCRIPT_MEMO_ENTRIES = 64;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const stepTitleProbeMemo = new Map();
export const MAX_STEP_TITLE_PROBE_MEMO = 2048;
export const swarmManifestMemo = new Map();
export let lastKnownLocalLiveCascadeIds = null;

function findSwarmMembersPath(normId, brainCascadeIdsByDir) {
  const dirs = Array.isArray(BRAIN_DIRS) && BRAIN_DIRS.length > 0 ? BRAIN_DIRS : [BRAIN_DIR];
  let bestPath = '';
  let bestMtime = -1;
  for (const dir of dirs) {
    if (!dir) continue;
    // 根目录不可读时仍尝试直接读取，只有确认缺失时才跳过。
    const knownIds = brainCascadeIdsByDir?.get(dir);
    if (knownIds === null || (knownIds && !knownIds.has(normId))) continue;
    const candidate = join(dir, normId, '.system_generated', 'swarm', 'members.json');
    if (!existsSync(candidate)) continue;
    if (dirs.length === 1) return candidate;
    try {
      const mtime = Number(statSync(candidate)?.mtimeMs || 0);
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestPath = candidate;
      }
    } catch {
      if (!bestPath) bestPath = candidate;
    }
  }
  return bestPath;
}

/**
 * 按会话 ID 精确读取本地 `brain/<cascadeId>/.system_generated/swarm/members.json` 蜂群花名册（O(1) 定点读取 + `mtimeMs + size` 缓存）。
 *
 * @param {string} cascadeId
 * @param {Map<string, Set<string> | null>} [brainCascadeIdsByDir]
 * @returns {{
 *   title: string,
 *   coordinator: object|null,
 *   membersByCid: Map<string, object>,
 *   membersByName: Map<string, object>,
 *   workerRefs: Array<object>
 * } | null}
 */
export function readSwarmManifestForCascade(cascadeId, brainCascadeIdsByDir) {
  if (!cascadeId) return null;
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return null;
  const membersPath = findSwarmMembersPath(normId, brainCascadeIdsByDir);
  if (!membersPath) {
    swarmManifestMemo.delete(normId);
    return null;
  }
  try {
    const st = statSync(membersPath);
    const mtimeMs = Number(st?.mtimeMs || 0);
    const size = Number(st?.size || 0);
    const cached = swarmManifestMemo.get(normId);
    if (
      cached &&
      cached.path === membersPath &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size &&
      size > 0
    ) {
      return cached.manifest;
    }
    const raw = readFileSync(membersPath, 'utf8');
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return null;

    const title = String(parsed.title || '').trim();
    const rawMembers = parsed.members && typeof parsed.members === 'object' ? parsed.members : {};
    const membersByCid = new Map();
    const membersByName = new Map();
    const workerRefs = [];
    let coordinator = null;

    for (const [rawKey, m] of Object.entries(rawMembers)) {
      if (!m || typeof m !== 'object') continue;
      const memberName = String(m.name || rawKey || '').replace(/^@+/, '').trim();
      const cid = String(m.conversation_id || m.conversationId || '').trim().toLowerCase();
      if (!cid || !UUID_RE.test(cid)) continue;
      const role = String(m.role || '').trim().toLowerCase();
      const wakeMode = String(m.wake_mode || m.wakeMode || '').trim().toLowerCase();
      const killed = Boolean(m.killed);
      const workspaceMode = String(m.workspace_mode || m.workspaceMode || 'inherit').trim();
      const model = String(m.applied_model || m.model || m.desired_model || '').trim();
      const entry = {
        memberName,
        conversationId: cid,
        role,
        wakeMode,
        killed,
        workspaceMode,
        model,
      };
      membersByCid.set(cid, entry);
      if (memberName) {
        membersByName.set(memberName.toLowerCase(), entry);
      }
      if (role === 'coordinator' || cid === normId) {
        coordinator = entry;
      } else {
        workerRefs.push({
          cascadeId: cid,
          role: memberName ? `Swarm Worker (${memberName})` : 'Swarm Worker',
          typeName: 'worker',
          memberName,
          createdTimeMs: 0,
          spawnOrder: null,
        });
      }
    }

    const manifest = { title, coordinator, membersByCid, membersByName, workerRefs };
    if (swarmManifestMemo.size >= MAX_TRANSCRIPT_MEMO_ENTRIES && !swarmManifestMemo.has(normId)) {
      const oldestKey = swarmManifestMemo.keys().next().value;
      if (oldestKey !== undefined) swarmManifestMemo.delete(oldestKey);
    }
    swarmManifestMemo.set(normId, { path: membersPath, mtimeMs, size, manifest });
    return manifest;
  } catch {
    return null;
  }
}

export function findTranscriptPath(cascadeId) {
  if (!cascadeId) return '';
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return '';
  const dirs = Array.isArray(BRAIN_DIRS) && BRAIN_DIRS.length > 0 ? BRAIN_DIRS : [BRAIN_DIR];
  let bestPath = '';
  let bestMtime = -1;
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = resolveTranscriptPathInLogsDir(
      join(dir, normId, '.system_generated', 'logs')
    );
    if (!candidate) continue;
    if (dirs.length === 1) return candidate;
    try {
      const mtime = Number(statSync(candidate)?.mtimeMs || 0);
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestPath = candidate;
      }
    } catch {
      if (!bestPath) bestPath = candidate;
    }
  }
  return bestPath;
}

export function inferConversationAppSource(diskFiles = [], extMatch = null) {
  if (extMatch?.appSource && extMatch.appSource !== 'standalone') {
    return extMatch.appSource;
  }
  for (const filePath of Array.isArray(diskFiles) ? diskFiles : []) {
    const s = String(filePath || '');
    if (/[\\/]antigravity-cli(?:[\\/]|$)/i.test(s)) return 'cli';
    if (/[\\/]antigravity-ide(?:[\\/]|$)/i.test(s)) return 'ide';
  }
  return '';
}

export function extractOfflineUserTitle(rawContent) {
  return extractShortPromptTitle(rawContent, 48, { firstLineOnly: true });
}

const MAX_TITLE_PROBE_CACHE = 2000;
const titleProbeCache = new Map();

export function isMeaningfulTitle(rawTitle, cidLower = '') {
  const clean = String(rawTitle || '').trim();
  if (!clean) return false;
  const low = clean.toLowerCase();
  if (cidLower && (low === cidLower || low === cidLower.slice(0, 8))) return false;
  if (UUID_RE.test(clean)) return false;
  return true;
}

export function pickFirstMeaningfulTitle(cidLower, candidates = []) {
  for (const cand of candidates) {
    if (isMeaningfulTitle(cand, cidLower)) {
      return String(cand).trim();
    }
  }
  return '';
}

export function extractFirstStepTurnTitle(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!st) continue;
    const raw = st.turnPromptClean || st.turnPrompt || '';
    if (!raw) continue;
    const title = extractOfflineUserTitle(raw);
    if (title) return title;
  }
  return '';
}

function readLocalTranscriptHeadTitle(cidLower) {
  if (!cidLower || !UUID_RE.test(cidLower)) return '';
  const transcriptPath = findTranscriptPath(cidLower);
  if (!transcriptPath || !existsSync(transcriptPath)) return '';
  try {
    const fd = openSync(transcriptPath, 'r');
    let chunk = '';
    try {
      const buf = Buffer.allocUnsafe(32768);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead > 0) chunk = buf.toString('utf8', 0, bytesRead);
    } finally {
      closeSync(fd);
    }
    if (!chunk) return '';
    for (const rawLine of chunk.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || !trimmed.startsWith('{')) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const upperType = String(parsed?.type || '').toUpperCase();
      if (
        upperType === 'USER_INPUT' ||
        upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        (parsed?.userInput && typeof parsed.userInput === 'object')
      ) {
        const title = extractOfflineUserTitle(
          typeof parsed.content === 'string'
            ? parsed.content
            : parsed.userInput?.userResponse || ''
        );
        if (title) return title;
      }
    }
  } catch {
    // 忽略单文件头部读取异常
  }
  return '';
}

export function probeLocalFallbackTitle(cidLower, mtimeSig = 0) {
  if (!cidLower) return '';
  const sig = Number(mtimeSig) || 0;
  const cached = titleProbeCache.get(cidLower);
  if (cached && cached.sig === sig) {
    return cached.title;
  }
  const annTitle = readAnnotationTitleForCascade(cidLower);
  const resolved = isMeaningfulTitle(annTitle, cidLower)
    ? String(annTitle).trim()
    : readLocalTranscriptHeadTitle(cidLower);
  const finalTitle = isMeaningfulTitle(resolved, cidLower) ? String(resolved).trim() : '';
  if (titleProbeCache.size >= MAX_TITLE_PROBE_CACHE && !titleProbeCache.has(cidLower)) {
    const oldestKey = titleProbeCache.keys().next().value;
    if (oldestKey !== undefined) titleProbeCache.delete(oldestKey);
  }
  titleProbeCache.set(cidLower, { sig, title: finalTitle });
  return finalTitle;
}

export function hasLocalSqliteDb(diskFiles = []) {
  return Array.isArray(diskFiles) && diskFiles.some((f) => /\.db$/i.test(String(f || '')));
}

export function hasLocalPbFile(diskFiles = []) {
  return Array.isArray(diskFiles) && diskFiles.some((f) => /\.pb$/i.test(String(f || '')));
}

/**
 * 计算本地 `.pb` 与 `transcript.jsonl` 辅助轨迹文件的复合签名（`mtimeMs + size`）。
 * 仅在会话不存在有效 SQLite 主库、或同时存在 `.pb` / 处于 `offlineTranscriptFallback` 模式时按需调用，
 * 确保主 `.db` 因 `database is locked` 沦为空壳而实际数据写入 `.pb` + `transcript.jsonl` 时仍能实时感知变更。
 *
 * @param {string[]} [diskFiles=[]]
 * @param {typeof statSync} [statSyncFn]
 * @returns {{ mtimeMs: number, sig: string }}
 */
export function computeFallbackDiskInfo(diskFiles = [], statSyncFn = statSync) {
  if (!Array.isArray(diskFiles) || diskFiles.length === 0) {
    return { mtimeMs: 0, sig: '' };
  }
  let mtimeMs = 0;
  const parts = [];
  for (const rawPath of diskFiles) {
    const p = String(rawPath || '').trim();
    const isPb = /\.pb$/i.test(p);
    const isTranscript = /\.jsonl$/i.test(p);
    if (!isPb && !isTranscript) continue;
    try {
      const fullPath = /[\\/]|^[a-zA-Z]:/.test(p) ? p : join(CONVERSATIONS_DIR, p);
      const st = statSyncFn(fullPath, { throwIfNoEntry: false });
      if (!st) continue;
      const m = Number(st.mtimeMs || 0);
      const sz = Number(st.size || 0);
      if (m > mtimeMs) mtimeMs = m;
      parts.push(`${isPb ? 'p' : 't'}:${Math.floor(m)}:${sz}`);
    } catch {
      // 忽略单文件瞬时 stat 异常
    }
  }
  if (parts.length > 1) parts.sort();
  return { mtimeMs, sig: parts.join(',') };
}

export function resolveBestSqliteDbInfo(diskFiles = [], {
  skipMissingWalFromListing = false,
  statSyncFn = statSync,
} = {}) {
  if (!Array.isArray(diskFiles) || diskFiles.length === 0) return null;
  let walPathsLower = null;
  if (skipMissingWalFromListing) {
    for (const rawPath of diskFiles) {
      const s = String(rawPath || '').trim();
      if (/\.db-wal$/i.test(s)) {
        if (!walPathsLower) walPathsLower = new Set();
        const fullWal = /[\\/]|^[a-zA-Z]:/.test(s) ? s : join(CONVERSATIONS_DIR, s);
        walPathsLower.add(fullWal.toLowerCase());
      }
    }
  }
  let best = null;
  for (const rawPath of diskFiles) {
    const p = String(rawPath || '').trim();
    if (!/\.db$/i.test(p)) continue;
    const fullPath = /[\\/]|^[a-zA-Z]:/.test(p) ? p : join(CONVERSATIONS_DIR, p);
    const skipWalCheck =
      skipMissingWalFromListing &&
      (!walPathsLower || !walPathsLower.has(`${fullPath.toLowerCase()}-wal`));
    const walInfo = computeSqliteWalSig(fullPath, { skipWalCheck, statSyncFn });
    if (!walInfo.exists) continue;
    if (!best || walInfo.mtimeMs > best.mtimeMs) {
      best = {
        dbPath: fullPath,
        mtimeMs: walInfo.mtimeMs,
        sig: walInfo.sig,
      };
    }
  }
  return best;
}

export function findBestSqliteDbPath(diskFiles = []) {
  return resolveBestSqliteDbInfo(diskFiles)?.dbPath || '';
}

export function inferAppSourceFromSummary(sourceEnum = '', diskFiles = [], fallback = '') {
  const fromDisk = inferConversationAppSource(diskFiles, null);
  if (fromDisk) return fromDisk;
  const src = String(sourceEnum || '').toUpperCase();
  if (src.includes('CLI')) return 'cli';
  if (src.includes('VSCODE') || src.includes('JETBOX') || src.includes('VISUAL_STUDIO')) {
    return 'ide';
  }
  return fallback || 'standalone';
}

function indexScanSummaries(summariesObj, sideQuestionParents) {
  const mergedSideQuestionParents = { ...(sideQuestionParents || {}) };
  const canonicalIds = new Map();
  const summariesByLower = new Map();
  for (const [rawId, summary] of Object.entries(summariesObj || {})) {
    const lower = String(rawId || '').trim().toLowerCase();
    if (!lower) continue;
    canonicalIds.set(lower, rawId);
    summariesByLower.set(lower, summary);

    const sqIds = summary?.annotations?.sideQuestionCascadeIds;
    const sqTitles = summary?.annotations?.sideQuestionTitles;
    if (Array.isArray(sqIds)) {
      for (const sqId of sqIds) {
        const sqLower = String(sqId || '').trim().toLowerCase();
        if (!sqLower) continue;
        mergedSideQuestionParents[sqLower] = {
          parentConversationId: lower,
          title: String(sqTitles?.[sqLower] || mergedSideQuestionParents[sqLower]?.title || ''),
        };
      }
    }
    if (sqTitles && typeof sqTitles === 'object') {
      for (const [sqKey, sqTitle] of Object.entries(sqTitles)) {
        const sqLower = String(sqKey || '').trim().toLowerCase();
        if (!sqLower) continue;
        const prevSq = mergedSideQuestionParents[sqLower];
        mergedSideQuestionParents[sqLower] = {
          parentConversationId: prevSq?.parentConversationId || lower,
          title: String(sqTitle || prevSq?.title || ''),
        };
      }
    }
    const isSummarySideQ =
      Boolean(summary?.isSideQuestion) ||
      Number(summary?.trajectoryType) === 22 ||
      summary?.trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION';
    const forkParent = String(summary?.forkParentConversationId || '').trim().toLowerCase();
    if (isSummarySideQ && forkParent) {
      const prevSq = mergedSideQuestionParents[lower];
      mergedSideQuestionParents[lower] = {
        parentConversationId: prevSq?.parentConversationId || forkParent,
        title: String(prevSq?.title || summary?.annotations?.title || ''),
      };
    }
  }
  return { canonicalIds, summariesByLower, mergedSideQuestionParents, sideQuestionParents };
}


/**
 * 将独立本机 Hub（如 VS Code 官方扩展拉起的 `agy --hub`）内存中的实时摘要叠加到本地摘要库快照上：
 * - 当 Hub 内存摘要为空对象 `{}` 时直接原样返回 `localSummariesObj`，保持 `localSummaryIndexes` 零拷贝 WeakMap 命中；
 * - 存在实时运行态、更高步数或更新修改时间时优先采纳 Hub 实时字段，同时保留本地摘要库中的标题、工作区和父子关系元信息。
 *
 * @param {Record<string, object>|null|undefined} localSummariesObj
 * @param {Record<string, object>|null|undefined} hubSummariesObj
 * @param {string} [missingId] Desktop 路由先于摘要落盘时，只补入当前窗口缺失的会话（小写 ID）。
 * @returns {Record<string, object>}
 */
export function mergeLocalAndHubSummaries(localSummariesObj, hubSummariesObj, missingId = '') {
  const baseObj = localSummariesObj && typeof localSummariesObj === 'object' ? localSummariesObj : {};
  if (missingId && hubSummariesObj) {
    const key = Object.keys(hubSummariesObj).find((id) => id.toLowerCase() === missingId);
    return key ? { ...baseObj, [key]: hubSummariesObj[key] } : baseObj;
  }
  const hubEntries =
    hubSummariesObj && typeof hubSummariesObj === 'object' ? Object.entries(hubSummariesObj) : [];
  if (hubEntries.length === 0) {
    return baseObj;
  }
  const merged = { ...baseObj };
  const keyByLower = new Map();
  for (const rawKey of Object.keys(merged)) {
    const lower = String(rawKey || '').trim().toLowerCase();
    if (lower) keyByLower.set(lower, rawKey);
  }
  for (const [hubRawId, hubSum] of hubEntries) {
    const lower = String(hubRawId || '').trim().toLowerCase();
    if (!lower || !hubSum || typeof hubSum !== 'object') continue;
    const existingKey = keyByLower.get(lower);
    const localSum = existingKey ? merged[existingKey] : null;
    if (!localSum || typeof localSum !== 'object') {
      merged[hubRawId] = hubSum;
      keyByLower.set(lower, hubRawId);
      continue;
    }
    const hubRunning = hubSum.status === 'CASCADE_RUN_STATUS_RUNNING' && !hubSum.killed;
    const localRunning = localSum.status === 'CASCADE_RUN_STATUS_RUNNING' && !localSum.killed;
    const hubSteps = Number(hubSum.stepCount || 0);
    const localSteps = Number(localSum.stepCount || 0);
    const hubModMs = parseIsoMs(hubSum.lastModifiedTime || hubSum.createdTime);
    const localModMs = parseIsoMs(localSum.lastModifiedTime || localSum.createdTime);
    const preferHub =
      (hubRunning && !localRunning) ||
      hubSteps > localSteps ||
      hubModMs > localModMs;
    if (!preferHub) continue;
    merged[existingKey] = {
      ...localSum,
      ...hubSum,
      ...(localSum.annotations && !hubSum.annotations ? { annotations: localSum.annotations } : {}),
      ...(Array.isArray(localSum.workspaces) &&
      localSum.workspaces.length > 0 &&
      (!Array.isArray(hubSum.workspaces) || hubSum.workspaces.length === 0)
        ? { workspaces: localSum.workspaces }
        : {}),
      ...(localSum.source && !hubSum.source ? { source: localSum.source } : {}),
      ...(localSum.summary && !hubSum.summary ? { summary: localSum.summary } : {}),
    };
  }
  return merged;
}

export function prepareScannerSourceSnapshot({
  diskScan,
  isRemote,
  forceRefresh,
  summariesFromLocalDb,
  localSummaryIndex,
  summariesObj,
  sideQuestionParents,
  listEntries,
  getEntry,
  setEntry,
  cacheWriteState,
  summariesAvailable,
  endpoint,
  requestedConvId = '',
}) {
  const diskConvMap = diskScan.map;

  // 构建大小写不敏感索引，将同一会话的不同大小写键合并至唯一规范键（优先保留 summariesObj 中的原始键以兼容 RPC）
  // SQLite 摘要快照在来源更新时整体替换，同一快照可复用规范 ID 和旁路提问索引。
  const stableLocalSummary = !isRemote && summariesFromLocalDb && localSummaryIndex &&
    summariesObj && typeof summariesObj === 'object';
  let summaryIndex = stableLocalSummary ? localSummaryIndexes.get(summariesObj) : null;
  if (!summaryIndex || summaryIndex.sideQuestionParents !== sideQuestionParents) {
    summaryIndex = indexScanSummaries(summariesObj, sideQuestionParents);
    if (stableLocalSummary) localSummaryIndexes.set(summariesObj, summaryIndex);
  }
  const { canonicalIds, summariesByLower, mergedSideQuestionParents } = summaryIndex;
  const canonicalIdByLower = stableLocalSummary ? new Map(canonicalIds) : canonicalIds;

  for (const [rawCacheKey] of listEntries({ shared: true })) {
    const lower = String(rawCacheKey || '').trim().toLowerCase();
    if (!lower) continue;
    const existingCanon = canonicalIdByLower.get(lower);
    if (!existingCanon) {
      // 标准 UUID 统一收敛为小写键，避免大小写分裂产生双份条目
      const normalizedKey = UUID_RE.test(rawCacheKey) ? lower : rawCacheKey;
      if (normalizedKey !== rawCacheKey) {
        const prevVal = getEntry(rawCacheKey);
        if (prevVal) {
          setEntry(normalizedKey, prevVal);
          cacheWriteState.cacheDirty = true;
        }
      }
      canonicalIdByLower.set(lower, normalizedKey);
    } else if (existingCanon !== rawCacheKey) {
      const targetEntry = getEntry(existingCanon);
      const dupEntry = getEntry(rawCacheKey);
      const winner =
        !targetEntry || (dupEntry?.steps?.length || 0) > (targetEntry?.steps?.length || 0)
          ? dupEntry
          : targetEntry;
      if (winner) {
        setEntry(existingCanon, winner);
        cacheWriteState.cacheDirty = true;
      }
    }
  }

  for (const diskLowerId of diskConvMap.keys()) {
    if (!canonicalIdByLower.has(diskLowerId)) {
      canonicalIdByLower.set(diskLowerId, diskLowerId);
    }
  }

  // 从未归档的本地缓存会话收集 subagentRefs，确保跨账号切换时活跃历史会话与派生子代理均不丢失
  for (const [, entry] of listEntries({ shared: true })) {
    if (!isRemote && entry?.archived) continue;
    for (const ref of entry?.subagentRefs || []) {
      const refCid = String(ref?.cascadeId || '').trim().toLowerCase();
      if (refCid && !canonicalIdByLower.has(refCid)) {
        canonicalIdByLower.set(refCid, refCid);
      }
    }
  }

  const cleanReqId = String(requestedConvId || '').trim();
  const reqLower = cleanReqId.toLowerCase();
  let probedRequestedCidLower = '';
  if (isRemote && cleanReqId && UUID_RE.test(cleanReqId) && !canonicalIdByLower.has(reqLower)) {
    canonicalIdByLower.set(reqLower, cleanReqId);
    probedRequestedCidLower = reqLower;
  }

  const localSummaryByLower = isRemote ? new Map() : localSummaryIndex ?? readLocalSummaryIndex();
  const sqliteAvailable = isRemote ? false : hasBuiltinNodeSqlite();
  const observedLiveIds = new Set();
  for (const k of summariesByLower.keys()) observedLiveIds.add(k);
  for (const k of localSummaryByLower.keys()) observedLiveIds.add(k);
  for (const k of diskConvMap.keys()) observedLiveIds.add(k);
  for (const [rawKey, entry] of listEntries({ shared: true })) {
    const lower = String(rawKey || '').toLowerCase();
    if (!observedLiveIds.has(lower)) continue;
    for (const ref of entry?.subagentRefs || []) {
      const refCid = String(ref?.cascadeId || '').trim().toLowerCase();
      if (refCid) {
        const refEntry = getEntry(canonicalIdByLower.get(refCid) || refCid);
        if (!refEntry?.archived) {
          observedLiveIds.add(refCid);
        }
      }
    }
  }
  const hasAuthoritativeSourceSnapshot = isRemote
    ? summariesByLower.size > 0
    : summariesByLower.size > 0 || localSummaryByLower.size > 0 || diskConvMap.size > 0;
  const hasReadableLocalStore = !isRemote && diskScan.readableDirs.size > 0;
  const hasConfirmedLocalAuthority = Boolean(
    !isRemote &&
      diskScan.complete &&
      (hasReadableLocalStore
        ? summariesAvailable || hasAuthoritativeSourceSnapshot
        : hasAuthoritativeSourceSnapshot)
  );
  const hiddenArchivedIds = new Set();
  if (hasAuthoritativeSourceSnapshot) {
    if (isRemote && endpoint) {
      endpoint.lastKnownLiveCascadeIds = observedLiveIds;
    } else if (!isRemote) {
      lastKnownLocalLiveCascadeIds = observedLiveIds;
    }
  }
  return { diskConvMap, canonicalIdByLower, summariesByLower, mergedSideQuestionParents, localSummaryByLower, sqliteAvailable, observedLiveIds, hasConfirmedLocalAuthority, hiddenArchivedIds, hasAuthoritativeSourceSnapshot, probedRequestedCidLower };
}

export function clearScannerLiveCascadeIds() {
  lastKnownLocalLiveCascadeIds = null;
}
