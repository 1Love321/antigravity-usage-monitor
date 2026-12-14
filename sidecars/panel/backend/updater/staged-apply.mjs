/**
 * @fileoverview 插件安全分阶段落盘、核心产物完整性自检与 Git 防截断快进更新。
 *
 * 宿主进程（如 `language_server`）监听 `plugin.json` 等插件清单/入口文件变更并在毫秒内重启 Sidecar
 * 且终止其子进程树。本模块负责：
 * 1. 核心产物非空与过期 `.git/index.lock` 只读自检（`inspectPluginInstallHealth`）；
 * 2. Git 变更清单安全解析（`parseGitDiffTreeNameStatusZ`）；
 * 3. Git 通道离线暂存检出、语法/完整性预检、非触发文件增量落盘、提前原子推进 `HEAD`/`.git/index`
 *    与触发文件压轴写入及全量回滚（`applyStagedGitFastForwardUpdate`）。
 */

import {
  canonicalizeFsPath,
  pruneEmptyParentDirs,
  removePathQuietly,
  removePathSafely,
  replaceFileAtomicallyWithRetry,
  runExecFileWithTreeKill,
  syncPosixDirectory,
} from '../core/fs-atomic.mjs';
import {
  GIT_UPDATE_CLAIM_MAX_AGE_MS,
  GIT_UPDATE_CLAIM_PREFIX,
  GIT_UPDATE_CLAIM_STALE_MS,
  compareSemver,
  inspectGitUpdateClaims,
  isGitUpdateClaimActiveOnDisk,
  isValidSemver,
  pluginUpdateState,
  resolvePluginGitDir,
} from '../pricing/catalog.mjs';
import { LS_ADDR, lsRuntimeEndpoint } from '../core/environment.mjs';
import { PLUGIN_ROOT } from '../core/paths.mjs';
import { basename, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { parentPort, threadId } from 'node:worker_threads';
import { loadJson } from '../storage/cache/json-files.mjs';

/**
 * 宿主进程可能监听插件清单或入口文件变更并在毫秒内重启 Sidecar。
 * 将这些触发文件延后至全量非触发文件落盘、废弃文件清理及 Git 引用/索引推进之后再按序落盘
 * （`plugin.json` 置于最后），防止更新半途被宿主强杀导致文件截断为 0 字节或残留 `.git/index.lock`。
 */
export const DEFERRED_UPDATE_TRIGGER_FILES = Object.freeze([
  join('sidecars', 'panel', 'main.mjs'),
  join('sidecars', 'panel', 'sidecar.json'),
  'mcp_config.json',
  'plugin.json',
]);

export const REQUIRED_PLUGIN_CORE_FILES = Object.freeze([
  'plugin.json',
  join('sidecars', 'panel', 'main.mjs'),
  join('sidecars', 'panel', 'app.js'),
  join('sidecars', 'panel', 'styles.css'),
  join('sidecars', 'panel', 'index.html'),
]);

export const STALE_UPDATE_STAGING_MAX_AGE_MS = 2 * 60 * 1000;
const GIT_UPDATE_CLAIM_HEARTBEAT_MS = 5000;
const GIT_PARTIAL_PREFETCH_CHUNK = 150;
const GIT_UNMERGED_XY_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const STALE_UPDATE_TMP_RE = /^\.usage-monitor-(?:rb-)?[a-f0-9-]+-.+\.tmp$/i;

/**
 * 以 Promise 形式安全执行外部子进程命令（支持超时树级清理与 `stdin` 传递）。
 *
 * @param {string} cmd 可执行文件名
 * @param {string[]} args 参数列表
 * @param {object} [opts] `execFile` 附加选项
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export function runUpdaterExecFile(cmd, args, opts = {}) {
  return runExecFileWithTreeKill(cmd, args, opts);
}

/**
 * 在真实运行环境下对目标目录的核心 JS 文件执行 `node --check` 语法预检。
 *
 * @param {string} rootDir 插件根目录或暂存目录
 */
export async function verifyPluginJsSyntax(rootDir) {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (!activeAddr || activeAddr === 'test.invalid') return;
  const nodeBin = process?.execPath || 'node';
  const filesToCheck = [
    join(rootDir, 'sidecars', 'panel', 'main.mjs'),
    join(rootDir, 'sidecars', 'panel', 'bridge-daemon.mjs'),
    join(rootDir, 'sidecars', 'panel', 'mcp-entry.mjs'),
    join(rootDir, 'sidecars', 'panel', 'app.js'),
  ];
  for (const file of filesToCheck) {
    if (existsSync(file)) {
      await runUpdaterExecFile(nodeBin, ['--check', file]);
    }
  }
}

function toPosixRelPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export function normalizeUpdatePathKey(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function isSafeRepoRelPath(relPath) {
  const raw = String(relPath || '');
  if (!raw || raw.includes('\0')) return false;
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  if (segments.length === 0) return false;
  if (segments[0].toLowerCase() === '.git') return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

function resolveRelInDir(baseDir, relPosixPath) {
  return join(baseDir, ...toPosixRelPath(relPosixPath).split('/'));
}

export function inspectRequiredPluginFiles(rootDir, { excludeRelKeys = null } = {}) {
  const missingFiles = [];
  const emptyFiles = [];
  for (const rel of REQUIRED_PLUGIN_CORE_FILES) {
    const relPosix = toPosixRelPath(rel);
    if (excludeRelKeys && excludeRelKeys.has(relPosix.toLowerCase())) continue;
    const fullPath = join(rootDir, rel);
    if (!existsSync(fullPath)) {
      missingFiles.push(relPosix);
      continue;
    }
    try {
      const st = statSync(fullPath);
      if (!st || (typeof st.isFile === 'function' && !st.isFile())) {
        missingFiles.push(relPosix);
      } else if (!Number.isFinite(st.size) || st.size <= 0) {
        emptyFiles.push(relPosix);
      }
    } catch {
      missingFiles.push(relPosix);
    }
  }
  return { missingFiles, emptyFiles };
}

export function formatCorruptedCoreFilesError(prefix, { missingFiles, emptyFiles }) {
  const parts = [];
  if (missingFiles.length > 0) parts.push(`缺失: ${missingFiles.join(', ')}`);
  if (emptyFiles.length > 0) parts.push(`空文件(0 字节): ${emptyFiles.join(', ')}`);
  return `${prefix}（${parts.join('；')}）`;
}

/**
 * 解析 `git diff-tree -r --no-renames --name-status -z <oldSha> <targetSha>` 输出，
 * 返回经过路径穿越与 `.git` 防护校验的更新文件与删除文件清单。
 *
 * @param {string} stdout
 * @returns {{ updatedPaths: string[], deletedPaths: string[] }}
 */
export function parseGitDiffTreeNameStatusZ(stdout) {
  const updatedPaths = [];
  const deletedPaths = [];
  if (!stdout) return { updatedPaths, deletedPaths };
  const tokens = String(stdout).split('\0');
  while (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  if (tokens.length % 2 !== 0) {
    throw new Error('Git 变更清单格式异常，已中止更新');
  }
  for (let i = 0; i < tokens.length; i += 2) {
    const status = String(tokens[i] || '').trim();
    const relPath = String(tokens[i + 1] || '');
    if (!isSafeRepoRelPath(relPath)) {
      throw new Error(`Git 变更包含不安全路径: ${relPath}`);
    }
    const posixRel = toPosixRelPath(relPath);
    if (status === 'D') {
      deletedPaths.push(posixRel);
    } else if (status === 'A' || status === 'M' || status === 'T') {
      updatedPaths.push(posixRel);
    } else {
      throw new Error(`Git 变更包含不支持的状态 (${status}): ${relPath}`);
    }
  }
  return { updatedPaths, deletedPaths };
}

const GIT_UPDATE_STAGING_DIRNAME = 'usage-monitor-update';
const GIT_UPDATE_JOURNAL_FILENAME = 'pending.json';
const GIT_UPDATE_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const GIT_UPDATE_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const inThreadGitUpdateQueues = new Map();
let activeGitUpdateRecoveryCount = 0;

export function isGitUpdateRecoveryInFlight() {
  return activeGitUpdateRecoveryCount > 0;
}

export function isPluginUpdateBusy(pluginRoot = PLUGIN_ROOT) {
  return Boolean(
    pluginUpdateState.isUpdating ||
      activeGitUpdateRecoveryCount > 0 ||
      isGitUpdateClaimActiveOnDisk(pluginRoot)
  );
}

export function sweepStaleUpdateTempFiles(pluginRoot = PLUGIN_ROOT) {
  const removed = [];
  if (!pluginRoot) return removed;
  for (const dir of [pluginRoot, join(pluginRoot, 'sidecars', 'panel')]) {
    try {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (!STALE_UPDATE_TMP_RE.test(String(name || ''))) continue;
        removePathSafely(join(dir, name), { recursive: false });
        removed.push(name);
      }
    } catch {
      // 忽略单目录清扫异常
    }
  }
  return removed;
}

/**
 * 启动期插件安装完整性自检（零子进程、只读不改写用户工作区）：
 * 检测核心运行产物是否缺失或被截断为 0 字节（如 `sidecars/panel/styles.css`），
 * 以及是否存在未完成的 Git 更新恢复记录或超过宽限期的残留 `.git/index.lock`。
 *
 * @param {{
 *   pluginRoot?: string,
 *   nowMs?: number,
 *   staleLockAgeMs?: number,
 *   logWarning?: boolean,
 * }} [options]
 */
export function inspectPluginInstallHealth({
  pluginRoot = PLUGIN_ROOT,
  nowMs = Date.now(),
  staleLockAgeMs = STALE_UPDATE_STAGING_MAX_AGE_MS,
  logWarning = true,
} = {}) {
  const { missingFiles, emptyFiles } = inspectRequiredPluginFiles(pluginRoot);
  const gitDir = resolvePluginGitDir(pluginRoot);
  const updateBusy = isPluginUpdateBusy(pluginRoot);
  const journalPath = gitDir ? join(gitDir, GIT_UPDATE_STAGING_DIRNAME, GIT_UPDATE_JOURNAL_FILENAME) : '';
  const pendingGitUpdate =
    !updateBusy && journalPath && existsSync(journalPath) ? { path: journalPath } : null;
  let staleGitIndexLock = null;
  if (!updateBusy && gitDir) {
    const lockPath = join(gitDir, 'index.lock');
    if (existsSync(lockPath)) {
      try {
        const mtimeMs = Number(statSync(lockPath)?.mtimeMs || 0);
        const ageMs = mtimeMs > 0 ? Math.max(0, nowMs - mtimeMs) : 0;
        if (mtimeMs > 0 && ageMs >= staleLockAgeMs) {
          staleGitIndexLock = { path: lockPath, ageMs };
        }
      } catch {
        // 忽略锁文件读取竞争
      }
    }
  }
  const ok =
    missingFiles.length === 0 &&
    emptyFiles.length === 0 &&
    !staleGitIndexLock &&
    !pendingGitUpdate;
  const result = { ok, missingFiles, emptyFiles, staleGitIndexLock, pendingGitUpdate };
  pluginUpdateState.installHealth = result;
  if (!ok && logWarning) {
    const issues = [];
    if (emptyFiles.length > 0) issues.push(`空文件(0 字节): ${emptyFiles.join(', ')}`);
    if (missingFiles.length > 0) issues.push(`缺失文件: ${missingFiles.join(', ')}`);
    if (staleGitIndexLock) {
      issues.push(
        `检测到过期 Git 锁文件: ${staleGitIndexLock.path} (${Math.round(staleGitIndexLock.ageMs / 1000)}s)`
      );
    }
    let recoveryHint = gitDir
      ? '请删除残留的 .git/index.lock 后在插件目录执行 `git reset --hard origin/main` 恢复。'
      : '请重新下载完整 Release 压缩包覆盖安装。';
    if (pendingGitUpdate) {
      issues.push(`Git 更新待恢复: ${pendingGitUpdate.path}`);
      recoveryHint = '请检查更新恢复错误，保留本地修改后重试。';
    }
    console.error(
      `[usage-monitor] 插件安装完整性异常（可能因上次更新被中断）: ${issues.join('；')}。${recoveryHint}`
    );
  }
  return result;
}

function serializeInThreadGitUpdate(gitDir, fn) {
  const key = canonicalizeFsPath(gitDir) || String(gitDir || '');
  const prev = inThreadGitUpdateQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {
      if (inThreadGitUpdateQueues.get(key) === tail) {
        inThreadGitUpdateQueues.delete(key);
      }
    },
    () => {
      if (inThreadGitUpdateQueues.get(key) === tail) {
        inThreadGitUpdateQueues.delete(key);
      }
    }
  );
  inThreadGitUpdateQueues.set(key, tail);
  return next;
}

async function withGitUpdateClaim(
  gitDir,
  callback,
  {
    maxWaitMs = 4000,
    shouldContinue = null,
    staleMs = GIT_UPDATE_CLAIM_STALE_MS,
    maxAgeMs = GIT_UPDATE_CLAIM_MAX_AGE_MS,
  } = {}
) {
  return serializeInThreadGitUpdate(gitDir, async () => {
    const deadlineMs = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
    for (let attempt = 0; ; attempt += 1) {
      if (typeof shouldContinue === 'function' && !shouldContinue()) {
        return false;
      }
      const claimName = `${GIT_UPDATE_CLAIM_PREFIX}${process.pid}-${threadId}-${randomUUID()}`;
      const claimPath = join(gitDir, claimName);
      // 先向宿主登记声明路径，确保 Worker 异常退出时主线程能精确清理（同时主线程退出兜底按前缀清扫）。
      parentPort?.postMessage({ type: 'git_update_claim', path: claimPath, gitDir });
      let shouldRetryBusy = false;
      let heartbeatTimer = null;
      let released = false;
      const startedAtMs = Date.now();
      const writeClaimMeta = () => {
        if (released) return;
        try {
          writeFileSync(
            claimPath,
            JSON.stringify({
              pid: process.pid,
              threadId,
              startedAtMs,
              heartbeatMs: Date.now(),
            })
          );
        } catch {
          // 忽略心跳写入瞬态竞争
        }
      };
      try {
        writeFileSync(
          claimPath,
          JSON.stringify({ pid: process.pid, threadId, startedAtMs, heartbeatMs: startedAtMs }),
          { flag: 'wx' }
        );
        const nowMs = Date.now();
        const { activeClaims } = inspectGitUpdateClaims(gitDir, {
          nowMs,
          staleMs,
          maxAgeMs,
          excludeName: claimName,
          removeStale: true,
        });
        if (activeClaims.length > 0) {
          const busyErr = new Error(
            `另一个进程或 Worker 正在处理 Git 插件更新（${activeClaims[0].name}），请稍后重试`
          );
          busyErr.code = 'GIT_UPDATE_BUSY';
          throw busyErr;
        }
        heartbeatTimer =
          typeof setInterval === 'function'
            ? setInterval(writeClaimMeta, GIT_UPDATE_CLAIM_HEARTBEAT_MS)
            : null;
        heartbeatTimer?.unref?.();
        return await callback({ touchClaim: writeClaimMeta });
      } catch (err) {
        if (err?.code === 'GIT_UPDATE_BUSY' && Date.now() < deadlineMs) {
          shouldRetryBusy = true;
        } else {
          throw err;
        }
      } finally {
        released = true;
        if (heartbeatTimer && typeof clearInterval === 'function') {
          clearInterval(heartbeatTimer);
        }
        removePathSafely(claimPath, { recursive: false });
        parentPort?.postMessage({ type: 'git_update_claim_released', path: claimPath, gitDir });
      }
      if (shouldRetryBusy) {
        const remainingMs = Math.max(0, deadlineMs - Date.now());
        if (remainingMs <= 0) break;
        const baseDelay = Math.min(200, 35 + attempt * 25);
        const delayMs = Math.min(remainingMs, baseDelay + Math.random() * 55);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    const exhaustedErr = new Error('另一个进程或 Worker 正在处理 Git 插件更新，请稍后重试');
    exhaustedErr.code = 'GIT_UPDATE_BUSY';
    throw exhaustedErr;
  });
}

function createGitUpdateRunner(pluginRoot, execGit, baseEnv = null) {
  const env = { ...(baseEnv || process.env), GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete env[key];
  }
  return (...args) => execGit('git', ['-C', pluginRoot, ...args], { env });
}

export async function inspectGitPorcelainWorktree(git, gitDir = '', { checkDiffOnModifiedOnly = true } = {}) {
  let statusRes;
  try {
    statusRes = await git('status', '--porcelain');
  } catch (statusErr) {
    if (/index\.lock/i.test(String(statusErr?.message || ''))) {
      const lockErr = new Error(
        '检测到残留的 .git/index.lock（可能因上次更新被中断），请删除该锁文件并执行 git reset --hard origin/main 后重试'
      );
      lockErr.code = 'GIT_INDEX_LOCK';
      throw lockErr;
    }
    throw statusErr;
  }
  const lines = String(statusRes?.stdout || '')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return { dirty: false, conflicted: false, dirtyPaths: [], conflictPaths: [] };
  }
  const conflictPaths = [];
  const otherPaths = [];
  const modifiedOnlyPaths = [];
  for (const line of lines) {
    const xy = line.slice(0, 2);
    const rel = line.slice(3).trim();
    if (!rel) continue;
    if (GIT_UNMERGED_XY_CODES.has(xy)) {
      conflictPaths.push(rel);
    } else if (xy === ' M') {
      modifiedOnlyPaths.push(rel);
    } else {
      otherPaths.push(rel);
    }
  }
  if (conflictPaths.length > 0) {
    return {
      dirty: true,
      conflicted: true,
      dirtyPaths: [...conflictPaths, ...otherPaths, ...modifiedOnlyPaths],
      conflictPaths,
    };
  }
  let resolvedGitDir = gitDir;
  if (checkDiffOnModifiedOnly && modifiedOnlyPaths.length > 0 && !resolvedGitDir) {
    try {
      const gdRes = await git('rev-parse', '--absolute-git-dir');
      resolvedGitDir = String(gdRes?.stdout || '').trim();
    } catch {
      resolvedGitDir = '';
    }
  }
  let realModifiedPaths = modifiedOnlyPaths;
  if (checkDiffOnModifiedOnly && modifiedOnlyPaths.length > 0 && resolvedGitDir && existsSync(join(resolvedGitDir, 'index'))) {
    try {
      await git('update-index', '-q', '--refresh');
    } catch {
      // 忽略 stat 刷新退出码，交由 diff --quiet 验证语义差异
    }
    try {
      await git('diff', '--quiet');
      await git('diff', '--cached', '--quiet');
      realModifiedPaths = [];
    } catch {
      try {
        const diffNames = await git('diff', '--name-only');
        const parsed = String(diffNames?.stdout || '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (parsed.length > 0) {
          realModifiedPaths = parsed;
        }
      } catch {
        // 保留 status 提取的路径
      }
    }
  }
  const dirtyPaths = [...otherPaths, ...realModifiedPaths];
  return {
    dirty: dirtyPaths.length > 0,
    conflicted: false,
    dirtyPaths,
    conflictPaths: [],
  };
}

async function readGitUpdateHead(git, gitDir, branch) {
  const [metadata, head] = (await git('rev-parse', '--absolute-git-dir', 'HEAD'))
    .stdout.trimEnd()
    .split(/\r?\n/);
  const ref = (await git('symbolic-ref', 'HEAD')).stdout.trim();
  if (
    !metadata ||
    canonicalizeFsPath(metadata) !== canonicalizeFsPath(gitDir) ||
    ref !== `refs/heads/${branch}`
  ) {
    throw new Error('Git 工作树或分支与更新记录不匹配');
  }
  return head;
}

function gitTriggerFingerprint(root, rel) {
  let parent = root;
  for (const part of toPosixRelPath(rel).split('/').slice(0, -1)) {
    parent = join(parent, part);
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) {
      throw new Error(`触发文件上级路径不是普通目录: ${rel}`);
    }
  }
  const fullPath = resolveRelInDir(root, rel);
  const info = lstatSync(fullPath, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) {
    throw new Error(`触发路径不是普通文件: ${rel}`);
  }
  const digest = createHash('sha256').update(readFileSync(fullPath)).digest('hex');
  return process.platform === 'win32' ? digest : `${Number(info.mode || 0) & 0o777}:${digest}`;
}

function verifyGitTriggerContents(pluginRoot, entry) {
  const current = gitTriggerFingerprint(pluginRoot, entry.rel);
  if (current === entry.after) return false;
  if (current === entry.before) return true;
  throw new Error(`触发文件与记录中的更新前、更新后内容均不匹配: ${entry.rel}`);
}

async function writeTriggerFileAtomically({ srcPath, destPath, stagingDir, tmpName }) {
  const stagingTmpDir = join(stagingDir, 'tmp');
  const stagingTmpPath = join(stagingTmpDir, tmpName);
  const siblingTmpPath = join(dirname(destPath), `.${tmpName}`);
  mkdirSync(dirname(destPath), { recursive: true });
  try {
    mkdirSync(stagingTmpDir, { recursive: true });
    removePathSafely(stagingTmpPath, { recursive: false });
    cpSync(srcPath, stagingTmpPath);
    await replaceFileAtomicallyWithRetry(stagingTmpPath, destPath);
    return;
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
  } finally {
    removePathSafely(stagingTmpPath, { recursive: false });
  }
  try {
    removePathSafely(siblingTmpPath, { recursive: false });
    cpSync(srcPath, siblingTmpPath);
    await replaceFileAtomicallyWithRetry(siblingTmpPath, destPath);
  } finally {
    removePathSafely(siblingTmpPath, { recursive: false });
  }
}

async function finishGitUpdateTriggers(pluginRoot, stagingDir, record, onBeforeWriteFile) {
  const stagedTreeDir = join(stagingDir, 'tree');
  for (const entry of record.triggers) {
    verifyGitTriggerContents(pluginRoot, entry);
  }
  for (const entry of record.triggers) {
    const destPath = resolveRelInDir(pluginRoot, entry.rel);
    if (!verifyGitTriggerContents(pluginRoot, entry)) continue;
    if (typeof onBeforeWriteFile === 'function') {
      onBeforeWriteFile(entry.rel);
      if (!verifyGitTriggerContents(pluginRoot, entry)) continue;
    }
    if (entry.after === null) {
      removePathSafely(destPath, { recursive: false });
      pruneEmptyParentDirs(dirname(destPath), pluginRoot, normalizeUpdatePathKey);
      continue;
    }
    await writeTriggerFileAtomically({
      srcPath: resolveRelInDir(stagedTreeDir, entry.rel),
      destPath,
      stagingDir,
      tmpName: `usage-monitor-${record.token}-${basename(destPath)}.tmp`,
    });
  }
}

async function restoreStagedGitBackupFiles({
  pluginRoot,
  backupDir,
  createdPaths,
  backedUpPaths,
  deferredKeySet,
  token,
  includeTriggers = true,
}) {
  const nonTriggerCreated = [];
  const triggerCreated = [];
  for (const rel of createdPaths) {
    if (deferredKeySet.has(rel.toLowerCase())) {
      triggerCreated.push(rel);
    } else {
      nonTriggerCreated.push(rel);
    }
  }
  const nonTriggerBackedUp = [];
  const triggerBackedUp = [];
  for (const rel of backedUpPaths) {
    if (deferredKeySet.has(rel.toLowerCase())) {
      triggerBackedUp.push(rel);
    } else {
      nonTriggerBackedUp.push(rel);
    }
  }

  // 先恢复普通非触发文件，避免在宿主监听文件变动前残留不完整源码。
  for (const rel of nonTriggerCreated) {
    const targetPath = resolveRelInDir(pluginRoot, rel);
    if (existsSync(targetPath)) {
      rmSync(targetPath, { recursive: true, force: true });
      pruneEmptyParentDirs(dirname(targetPath), pluginRoot, normalizeUpdatePathKey);
    }
  }
  for (const rel of nonTriggerBackedUp) {
    const backupPath = resolveRelInDir(backupDir, rel);
    const targetPath = resolveRelInDir(pluginRoot, rel);
    if (existsSync(backupPath)) {
      if (existsSync(targetPath)) {
        rmSync(targetPath, { recursive: true, force: true });
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      cpSync(backupPath, targetPath, { recursive: true, force: true });
    }
  }

  if (!includeTriggers) return;

  // 触发文件最后按临时文件原子替换还原，防止回滚半途被宿主强杀导致入口文件缺失或 0 字节。
  for (const rel of triggerCreated) {
    const targetPath = resolveRelInDir(pluginRoot, rel);
    if (existsSync(targetPath)) {
      rmSync(targetPath, { force: true });
      pruneEmptyParentDirs(dirname(targetPath), pluginRoot, normalizeUpdatePathKey);
    }
  }
  for (const rel of triggerBackedUp) {
    const backupPath = resolveRelInDir(backupDir, rel);
    const targetPath = resolveRelInDir(pluginRoot, rel);
    if (!existsSync(backupPath)) continue;
    await writeTriggerFileAtomically({
      srcPath: backupPath,
      destPath: targetPath,
      stagingDir: dirname(backupDir),
      tmpName: `usage-monitor-rb-${token}-${basename(targetPath)}.tmp`,
    });
  }
}

async function publishGitUpdateJournal(journalPath, record) {
  const tmpPath = `${journalPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
    await replaceFileAtomicallyWithRetry(tmpPath, journalPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

function clearGitUpdateJournal(stagingDir, journalPath) {
  rmSync(journalPath, { force: true });
  syncPosixDirectory(stagingDir);
}

function gitUpdateRecoveryError(journalPath, err, cause = err) {
  return new Error(
    `Git 插件更新无法自动恢复（${journalPath}）: ${err.message}。请保留本地修改并检查后重试。`,
    { cause }
  );
}

/**
 * 重启后自动检测并补完被宿主中断的 Git 快进更新（仅根据 `<gitDir>/usage-monitor-update/pending.json` 恢复）。
 * 若检测到分支切换、索引锁残留、额外暂存改动或用户修改过触发文件，立即中止并保留现场。
 *
 * @param {{ pluginRoot?: string }} [options]
 * @returns {Promise<boolean>} 实际完成了中断更新恢复时返回 `true`，无待恢复任务时返回 `false`
 */
export async function recoverStagedGitFastForwardUpdate({ pluginRoot = PLUGIN_ROOT } = {}) {
  const gitDir = resolvePluginGitDir(pluginRoot);
  if (!gitDir) return false;
  const stagingDir = join(gitDir, GIT_UPDATE_STAGING_DIRNAME);
  const journalPath = join(stagingDir, GIT_UPDATE_JOURNAL_FILENAME);
  if (!lstatSync(journalPath, { throwIfNoEntry: false })) return false;

  activeGitUpdateRecoveryCount += 1;
  try {
    return await withGitUpdateClaim(
      gitDir,
      async () => {
      if (!lstatSync(journalPath, { throwIfNoEntry: false })) return false;
      const record = JSON.parse(readFileSync(journalPath, 'utf8'));
      const { oldHeadSha, targetSha, branch, triggers, token } = record || {};
      if (record?.rollingBack) {
        throw new Error('上一次更新的回滚被中断，请检查暂存备份与 Git 工作树');
      }
      if (
        record?.version !== 1 ||
        !GIT_UPDATE_SHA_RE.test(String(oldHeadSha || '')) ||
        !GIT_UPDATE_SHA_RE.test(String(targetSha || '')) ||
        oldHeadSha === targetSha ||
        typeof branch !== 'string' ||
        !branch.trim() ||
        !GIT_UPDATE_UUID_RE.test(String(token || '')) ||
        !Array.isArray(triggers) ||
        triggers.length === 0
      ) {
        throw new Error('恢复记录格式无效');
      }
      const allowed = new Set(DEFERRED_UPDATE_TRIGGER_FILES.map(normalizeUpdatePathKey));
      for (const entry of triggers) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          !isSafeRepoRelPath(entry.rel) ||
          !allowed.delete(normalizeUpdatePathKey(entry.rel)) ||
          gitTriggerFingerprint(join(stagingDir, 'backup'), entry.rel) !== entry.before ||
          gitTriggerFingerprint(join(stagingDir, 'tree'), entry.rel) !== entry.after
        ) {
          throw new Error(`触发文件恢复记录或暂存内容无效: ${entry?.rel || ''}`);
        }
        verifyGitTriggerContents(pluginRoot, entry);
      }

      const git = createGitUpdateRunner(pluginRoot, runUpdaterExecFile);
      await git('merge-base', '--is-ancestor', oldHeadSha, targetSha);
      const head = await readGitUpdateHead(git, gitDir, branch);
      if (head !== oldHeadSha && head !== targetSha) {
        throw new Error('HEAD 与恢复记录不匹配');
      }
      if (lstatSync(join(gitDir, 'index.lock'), { throwIfNoEntry: false })) {
        throw new Error('检测到 Git 索引锁，请确认 Git 已退出后检查 index.lock');
      }
      const hasTargetIndex =
        head === targetSha &&
        !(await git('diff-index', '--cached', '--name-only', targetSha, '--')).stdout.trim();
      if (
        !hasTargetIndex &&
        (await git('diff-index', '--cached', '--name-only', oldHeadSha, '--')).stdout.trim()
      ) {
        throw new Error('Git 索引与预期提交不匹配');
      }

      for (const entry of triggers) {
        verifyGitTriggerContents(pluginRoot, entry);
      }
      if (head === oldHeadSha) {
        await git('update-ref', '-m', 'plugin-updater: resume fast-forward', 'HEAD', targetSha, oldHeadSha);
      }
      if (!hasTargetIndex) {
        await git('read-tree', targetSha);
      }
      await finishGitUpdateTriggers(pluginRoot, stagingDir, record);
      clearGitUpdateJournal(stagingDir, journalPath);
      sweepStaleUpdateTempFiles(pluginRoot);
      removePathQuietly(stagingDir);
      return true;
    },
      {
        maxWaitMs: 15000,
        shouldContinue: () => Boolean(lstatSync(journalPath, { throwIfNoEntry: false })),
      }
    );
  } catch (err) {
    if (err?.code === 'GIT_UPDATE_BUSY') {
      return false;
    }
    throw gitUpdateRecoveryError(journalPath, err);
  } finally {
    activeGitUpdateRecoveryCount = Math.max(0, activeGitUpdateRecoveryCount - 1);
  }
}

/**
 * 安全执行 Git 快进更新（防宿主监听 `plugin.json` 等入口文件提前重启强杀 `git pull` 子进程导致文件截断与 `.git/index.lock` 残留）：
 * 1. 只读解析 `oldHeadSha -> targetSha` 精确变更清单（`git diff-tree --no-renames -z`），绝不触碰 `.gitignore` 忽略文件；
 * 2. 使用独立临时索引（`GIT_INDEX_FILE`）将 `targetSha` 离线检出到工作树所属 `.git/usage-monitor-update`，
 *    在修改工作区任何文件前完成核心产物非空校验、版本号复核与 `node --check` 语法预检；
 * 3. 精准备份受影响旧文件后，先删除废弃非触发文件并复制全部非触发新文件（`styles.css`/`app.js`/`backend/**` 等 100% 落盘）；
 * 4. 在推进 `HEAD`/`.git/index` 前原子发布恢复记录 `pending.json`，再推进 `HEAD`（CAS 校验 `oldHeadSha`）与主 `.git/index`；
 * 5. 最后按固定顺序原子替换触发文件（`plugin.json` 压轴）；若半途被宿主重启，重启后由 `recoverStagedGitFastForwardUpdate` 补完。
 */
export async function applyStagedGitFastForwardUpdate(options = {}) {
  const {
    pluginRoot = PLUGIN_ROOT,
    targetBranch = 'main',
    oldHeadSha,
    targetSha,
    gitDir,
    execGit = runUpdaterExecFile,
  } = options;
  if (!oldHeadSha || !targetSha || !gitDir) {
    throw new Error('缺少 Git 快进所需的提交或仓库元信息');
  }
  if (oldHeadSha === targetSha) {
    return { changedFiles: 0, deferredFiles: [], oldHeadSha, targetSha };
  }
  return withGitUpdateClaim(gitDir, async ({ touchClaim }) => {
    const stagingDir = join(gitDir, GIT_UPDATE_STAGING_DIRNAME);
    const journalPath = join(stagingDir, GIT_UPDATE_JOURNAL_FILENAME);
    if (lstatSync(journalPath, { throwIfNoEntry: false })) {
      throw new Error(`有待恢复的 Git 插件更新（${journalPath}），请重试恢复`);
    }
    const git = createGitUpdateRunner(pluginRoot, execGit, options.gitEnv || null);
    const wtState = await inspectGitPorcelainWorktree(git, gitDir);
    if ((await readGitUpdateHead(git, gitDir, targetBranch)) !== oldHeadSha || wtState.dirty) {
      const detail = wtState.dirtyPaths.length > 0 ? `（${wtState.dirtyPaths.slice(0, 4).join(', ')}）` : '';
      throw new Error(`Git 工作树、分支或 HEAD 在准备更新期间已变更${detail}`);
    }
    removePathSafely(stagingDir);
    return applyStagedGitUpdateInternal({
      ...options,
      pluginRoot,
      targetBranch,
      execGit,
      git,
      stagingDir,
      journalPath,
      touchClaim,
    });
  });
}

async function prefetchPartialCloneBlobsIfNeeded({ pluginRoot, git, execGit, targetSha, gitEnv, touchClaim }) {
  let isPartialClone = false;
  try {
    const filterRes = await git('config', '--get', 'remote.origin.partialclonefilter');
    isPartialClone = Boolean(filterRes.stdout.trim());
  } catch {
    isPartialClone = false;
  }
  if (!isPartialClone) {
    try {
      const promisorRes = await git('config', '--bool', '--get', 'remote.origin.promisor');
      isPartialClone = promisorRes.stdout.trim() === 'true';
    } catch {
      isPartialClone = false;
    }
  }
  if (!isPartialClone) return false;
  touchClaim?.();
  const missingRes = await execGit(
    'git',
    ['-C', pluginRoot, 'rev-list', '-n', '1', '--objects', '--missing=print', targetSha],
    { env: gitEnv || process.env, timeout: 60000 }
  );
  const seen = new Set();
  const oids = [];
  for (const line of String(missingRes?.stdout || '').split(/\r?\n/)) {
    if (!line.startsWith('?')) continue;
    const oid = line.slice(1).trim().split(/\s+/)[0];
    if (GIT_UPDATE_SHA_RE.test(oid) && !seen.has(oid)) {
      seen.add(oid);
      oids.push(oid);
    }
  }
  if (oids.length === 0) return true;
  touchClaim?.();
  const fetchEnv = gitEnv || process.env;
  let fetchedViaStdin = false;
  if (oids.length > GIT_PARTIAL_PREFETCH_CHUNK && execGit === runUpdaterExecFile) {
    try {
      await execGit(
        'git',
        ['-C', pluginRoot, 'fetch', '--no-tags', '--no-write-fetch-head', '--stdin', 'origin'],
        { env: fetchEnv, input: `${oids.join('\n')}\n`, timeout: 120000 }
      );
      fetchedViaStdin = true;
    } catch (stdinErr) {
      if (!/unknown option|usage:|stdin/i.test(String(stdinErr?.message || ''))) {
        throw stdinErr;
      }
    }
  }
  if (!fetchedViaStdin) {
    for (let i = 0; i < oids.length; i += GIT_PARTIAL_PREFETCH_CHUNK) {
      const chunk = oids.slice(i, i + GIT_PARTIAL_PREFETCH_CHUNK);
      await execGit(
        'git',
        ['-C', pluginRoot, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', ...chunk],
        { env: fetchEnv, timeout: 120000 }
      );
      touchClaim?.();
    }
  }
  touchClaim?.();
  return true;
}

function splitDeferredUpdatePaths(paths, deferredRank) {
  const regular = [];
  const deferred = [];
  for (const rel of paths) {
    (deferredRank.has(rel.toLowerCase()) ? deferred : regular).push(rel);
  }
  deferred.sort((a, b) => deferredRank.get(a.toLowerCase()) - deferredRank.get(b.toLowerCase()));
  return { regular, deferred };
}

async function applyStagedGitUpdateInternal({
  pluginRoot = PLUGIN_ROOT,
  targetBranch = 'main',
  oldHeadSha,
  targetSha,
  gitDir,
  previousVersion = '',
  gitEnv = null,
  execGit,
  git,
  stagingDir,
  journalPath,
  touchClaim = null,
  verifySyntax = verifyPluginJsSyntax,
  onBeforeUpdateRef = null,
  onBeforeWriteFile = null,
}) {
  const diffRes = await git('diff-tree', '-r', '--no-renames', '--name-status', '-z', oldHeadSha, targetSha);
  const { updatedPaths, deletedPaths } = parseGitDiffTreeNameStatusZ(diffRes.stdout);

  if (updatedPaths.length === 0 && deletedPaths.length === 0) {
    if (typeof onBeforeUpdateRef === 'function') {
      onBeforeUpdateRef();
    }
    await git('update-ref', '-m', `plugin-updater: fast-forward ${targetBranch} to ${targetSha.slice(0, 12)}`, 'HEAD', targetSha, oldHeadSha);
    await git('read-tree', targetSha);
    return { changedFiles: 0, deferredFiles: [], oldHeadSha, targetSha };
  }

  const stagedTreeDir = join(stagingDir, 'tree');
  const backupDir = join(stagingDir, 'backup');
  const tempIndexFile = join(stagingDir, 'git.index');

  const deferredRank = new Map(
    DEFERRED_UPDATE_TRIGGER_FILES.map((rel, idx) => [toPosixRelPath(rel).toLowerCase(), idx])
  );
  const { regular: nonTriggerUpdatedPaths, deferred: deferredWritePaths } = splitDeferredUpdatePaths(updatedPaths, deferredRank);
  const { regular: nonTriggerDeletedPaths, deferred: deferredDeletePaths } = splitDeferredUpdatePaths(deletedPaths, deferredRank);

  try {
    mkdirSync(stagedTreeDir, { recursive: true });
    const tempIndexEnv = { ...(gitEnv || process.env), GIT_INDEX_FILE: tempIndexFile };
    delete tempIndexEnv.GIT_DIR;
    delete tempIndexEnv.GIT_WORK_TREE;
    delete tempIndexEnv.GIT_COMMON_DIR;
    const isPartialClone = await prefetchPartialCloneBlobsIfNeeded({
      pluginRoot,
      git,
      execGit,
      targetSha,
      gitEnv,
      touchClaim,
    });
    await execGit('git', ['--git-dir', gitDir, 'read-tree', targetSha], { env: tempIndexEnv });
    await execGit(
      'git',
      ['--git-dir', gitDir, '--work-tree', stagedTreeDir, 'checkout-index', '-a', '-f'],
      { env: tempIndexEnv, timeout: isPartialClone ? 120000 : 60000 }
    );
    touchClaim?.();

    const stagedHealth = inspectRequiredPluginFiles(stagedTreeDir);
    if (stagedHealth.missingFiles.length > 0 || stagedHealth.emptyFiles.length > 0) {
      throw new Error(formatCorruptedCoreFilesError('目标提交缺少有效核心插件文件', stagedHealth));
    }
    if (previousVersion) {
      const stagedManifest = loadJson(join(stagedTreeDir, 'plugin.json'), null);
      const rawStagedVer =
        typeof stagedManifest?.version === 'string' ? stagedManifest.version.trim() : '';
      const stagedVer = isValidSemver(rawStagedVer) ? rawStagedVer.replace(/^v/i, '') : '';
      if (!stagedVer || compareSemver(stagedVer, previousVersion) <= 0) {
        throw new Error(
          `目标提交版本 (v${stagedVer || '未知'}) 不高于当前已安装版本 (v${previousVersion})，已中止更新`
        );
      }
    }
    await verifySyntax(stagedTreeDir);
    touchClaim?.();
    const midWtState = await inspectGitPorcelainWorktree(git, gitDir);
    if (midWtState.dirty) {
      throw new Error('Git 工作树在准备更新期间已变更');
    }

    for (const rel of deferredWritePaths) {
      const st = statSync(resolveRelInDir(stagedTreeDir, rel));
      if (!st || !Number.isFinite(st.size) || st.size <= 0) {
        throw new Error(`目标提交中的触发文件为空: ${rel}`);
      }
    }
  } catch (prepErr) {
    removePathQuietly(stagingDir);
    throw prepErr;
  }

  const affectedPaths = [...new Set([...deletedPaths, ...updatedPaths])];
  const backedUpPaths = [];
  const createdPaths = [];
  let record;
  try {
    mkdirSync(backupDir, { recursive: true });
    for (const rel of affectedPaths) {
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        const backupPath = resolveRelInDir(backupDir, rel);
        mkdirSync(dirname(backupPath), { recursive: true });
        cpSync(targetPath, backupPath, { recursive: true, force: true });
        backedUpPaths.push(rel);
      } else {
        createdPaths.push(rel);
      }
    }
    const triggers = [...deferredDeletePaths, ...deferredWritePaths].map((rel) => ({
      rel,
      before: gitTriggerFingerprint(backupDir, rel),
      after: gitTriggerFingerprint(stagedTreeDir, rel),
    }));
    for (const entry of triggers) {
      verifyGitTriggerContents(pluginRoot, entry);
    }
    record = {
      version: 1,
      token: randomUUID(),
      branch: targetBranch,
      oldHeadSha,
      targetSha,
      triggers,
    };
  } catch (backupErr) {
    removePathQuietly(stagingDir);
    throw backupErr;
  }

  const deferredRelKeys = new Set(
    [...deferredDeletePaths, ...deferredWritePaths].map((rel) => rel.toLowerCase())
  );
  let refUpdated = false;
  let indexUpdated = false;
  let journalPublished = false;
  try {
    for (const rel of nonTriggerDeletedPaths) {
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        rmSync(targetPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
        pruneEmptyParentDirs(dirname(targetPath), pluginRoot, normalizeUpdatePathKey);
      }
    }
    for (const rel of nonTriggerUpdatedPaths) {
      const srcPath = resolveRelInDir(stagedTreeDir, rel);
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        try {
          const st = statSync(targetPath);
          if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
            rmSync(targetPath, { recursive: true, force: true });
          }
        } catch {
          // 忽略类型探测错误，交由 cpSync 覆写
        }
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      cpSync(srcPath, targetPath, { force: true });
    }

    const deferredWriteRelKeys = new Set(deferredWritePaths.map((rel) => rel.toLowerCase()));
    const nonTriggerHealth = inspectRequiredPluginFiles(pluginRoot, {
      excludeRelKeys: deferredWriteRelKeys,
    });
    if (nonTriggerHealth.missingFiles.length > 0 || nonTriggerHealth.emptyFiles.length > 0) {
      throw new Error(formatCorruptedCoreFilesError('更新后核心插件文件校验失败', nonTriggerHealth));
    }

    if (typeof onBeforeUpdateRef === 'function') {
      onBeforeUpdateRef();
    }
    if (record.triggers.length > 0) {
      await publishGitUpdateJournal(journalPath, record);
      journalPublished = true;
      syncPosixDirectory(stagingDir);
      syncPosixDirectory(gitDir);
    }
    await git('update-ref', '-m', `plugin-updater: fast-forward ${targetBranch} to ${targetSha.slice(0, 12)}`, 'HEAD', targetSha, oldHeadSha);
    refUpdated = true;
    await git('read-tree', targetSha);
    indexUpdated = true;

    await finishGitUpdateTriggers(pluginRoot, stagingDir, record, onBeforeWriteFile);
  } catch (applyErr) {
    try {
      if (journalPublished) {
        for (const entry of record.triggers) {
          verifyGitTriggerContents(pluginRoot, entry);
        }
        await publishGitUpdateJournal(journalPath, { ...record, rollingBack: true });
        syncPosixDirectory(stagingDir);
      }
      if (refUpdated) {
        await git('update-ref', '-m', 'plugin-updater: rollback failed fast-forward', 'HEAD', oldHeadSha, targetSha);
      }
      if (indexUpdated) {
        await git('read-tree', oldHeadSha);
      }
      await restoreStagedGitBackupFiles({
        pluginRoot,
        backupDir,
        createdPaths,
        backedUpPaths,
        deferredKeySet: deferredRelKeys,
        token: record.token,
        includeTriggers: journalPublished,
      });
      if (journalPublished) {
        clearGitUpdateJournal(stagingDir, journalPath);
      }
    } catch (rollbackErr) {
      if (journalPublished) {
        throw gitUpdateRecoveryError(journalPath, rollbackErr, applyErr);
      }
      removePathQuietly(stagingDir);
      throw applyErr;
    }
    removePathQuietly(stagingDir);
    throw applyErr;
  }

  if (journalPublished) {
    clearGitUpdateJournal(stagingDir, journalPath);
  }
  sweepStaleUpdateTempFiles(pluginRoot);
  removePathQuietly(stagingDir);

  return {
    changedFiles: updatedPaths.length + deletedPaths.length,
    deferredFiles: deferredWritePaths,
    oldHeadSha,
    targetSha,
  };
}
