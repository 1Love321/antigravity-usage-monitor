/**
 * @fileoverview 云端价格表同步与插件双通道更新器（Git Fast-Forward / Release ZIP 覆盖）。
 *
 * 核心能力与多重防御不变量：
 * 1. `syncCloudCatalog`：定期或手动从 GitHub 主干拉取最新 `pricing-catalog.json`，
 *    经 Schema 与可信域名白名单清洗后落盘至 `DATA_DIR/remote_pricing_cache.json` 并热更新内存价格字典；
 * 2. `performPluginUpdate` 严格执行以下防降级与防损坏门禁：
 *    - 开发仓库自动更新隔离：非 `.gemini/config/plugins/` 目录一律禁止后台自动更新（`dev_repo_auto_disabled`），
 *      且若手动更新撞上正在进行的后台自动检查，等待自动检查结束后再执行手动更新；
 *    - 全量工作区干净度门禁（含未跟踪文件）：执行 `git status --porcelain`（不带 `--untracked-files=no`），
 *      只要存在任何已修改或未跟踪文件（`??`），立即终止（`dirty_worktree`），绝不执行 `git stash`；
 *    - 分支门禁：仅允许 `main` 或 `release/*` 发布分支执行快进更新（`not_on_main_branch`），防止污染特性分支或游离 HEAD；
 *    - 强制远端版本门禁（Git 通道）：必须且只能从 `git show origin/<branch>:plugin.json` 解析出合法 SemVer，
 *      严禁回退使用缓存的 `cloudSyncState.latestPluginVersion`；仅当 `remoteVersion > previousVersion` 时才继续；
 *    - 提交拓扑与核心文件门禁：通过 `git merge-base --is-ancestor HEAD origin/<branch>` 确认本地无分叉提交（`diverged_worktree`）；
 *    - Git 通道防截断分阶段快进：先在独立 `GIT_INDEX_FILE` 临时目录检出目标提交并校验核心文件非空与 JS 语法，
 *      按 `git diff-tree` 增量更新非触发文件（不触碰 `.gitignore` 忽略文件），在落盘触发文件前原子推进 `HEAD` 与 `.git/index`，
 *      最后按序同步写入 `DEFERRED_UPDATE_TRIGGER_FILES`（`plugin.json` 压轴），防止宿主热重载强杀子进程导致 `styles.css` 0 字节与 `.git/index.lock` 残留；
 *    - ZIP 通道安全覆盖与多余旧文件裁剪：覆盖前备份关键文件，覆盖后清理新版已删除的旧源码文件，异常回滚时同步删除残留新文件。
 */

import {
  CLOUD_CATALOG_URLS, CLOUD_SYNC_RETRY_COOLDOWN_MS, CLOUD_SYNC_TTL_MS,
  DEFAULT_ARCHIVE_FALLBACK_URL, DEFAULT_DOWNLOAD_URL, LEGACY_GITHUB_REPOS, OFFICIAL_GITHUB_REPO,
  cloudSyncState, compareSemver, getCloudStatus, isValidSemver,
  pluginUpdateState, readInstalledPluginVersion, rebuildActiveCatalog, sanitizeCatalogPayload,
  isGitUpdateClaimActiveOnDisk, resolvePluginGitDir,
} from '../pricing/catalog.mjs';
import { DATA_DIR, LS_ADDR, REMOTE_CATALOG_CACHE_FILE, lsRuntimeEndpoint } from '../core/environment.mjs';
import { PLUGIN_ROOT } from '../core/paths.mjs';
import { basename, dirname, join } from 'node:path';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { removePathQuietly, removePathSafely } from '../core/fs-atomic.mjs';
import { normalizeNetworkProxyMode, normalizeNetworkProxyUrl } from '../../shared/settings-normalization.mjs';
import { loadSettings } from '../settings/store.mjs';
import { PLUGIN_PROXY_ENV_KEYS, resolveEffectivePluginProxyUrl } from '../proxy/system-proxy.mjs';
import { fetchHttpsViaExplicitProxy } from '../proxy/tunnel.mjs';
import {
  DEFERRED_UPDATE_TRIGGER_FILES, STALE_UPDATE_STAGING_MAX_AGE_MS,
  applyStagedGitFastForwardUpdate, formatCorruptedCoreFilesError, inspectGitPorcelainWorktree,
  inspectRequiredPluginFiles, isPluginUpdateBusy, normalizeUpdatePathKey,
  recoverStagedGitFastForwardUpdate, runUpdaterExecFile, sweepStaleUpdateTempFiles, verifyPluginJsSyntax,
} from './staged-apply.mjs';

function extractGitRemoteHostname(rawRemoteUrl) {
  const raw = String(rawRemoteUrl || '').trim();
  if (!raw) return 'github.com';
  const scpLike = /^(?:[^@\s]+@)?([A-Za-z0-9.-]+):/.exec(raw);
  if (scpLike && !raw.includes('://')) {
    return scpLike[1];
  }
  try {
    const parsed = new URL(raw);
    return parsed.hostname || 'github.com';
  } catch {
    return 'github.com';
  }
}

async function fetchPluginRemoteViaProxy(url, { headers = {}, timeoutMs = 15000, signal } = {}) {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (activeAddr !== 'test.invalid' && String(url || '').startsWith('https://')) {
    const settings = loadSettings();
    const isExplicitManualProxy =
      normalizeNetworkProxyMode(settings?.networkProxyMode) === 'manual' &&
      Boolean(normalizeNetworkProxyUrl(settings?.networkProxyUrl));
    let proxyUrl = '';
    try {
      const host = new URL(url).hostname;
      proxyUrl = await resolveEffectivePluginProxyUrl(host, { settings }).catch(() => '');
    } catch {
      proxyUrl = '';
    }
    if (proxyUrl) {
      try {
        return await fetchHttpsViaExplicitProxy(url, {
          proxyUrl,
          headers,
          timeoutMs,
          signal,
        });
      } catch (proxyErr) {
        if (isExplicitManualProxy) {
          throw proxyErr;
        }
        try {
          return await fetch(url, { method: 'GET', headers, signal });
        } catch {
          throw proxyErr;
        }
      }
    }
  }
  return fetch(url, { method: 'GET', headers, signal });
}

async function resolveGitNetworkExecOpts(remoteUrl = '') {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (activeAddr === 'test.invalid') return {};
  try {
    const settings = loadSettings();
    const mode = normalizeNetworkProxyMode(settings?.networkProxyMode);
    const remoteHost = extractGitRemoteHostname(remoteUrl);
    const proxyUrl = await resolveEffectivePluginProxyUrl(remoteHost, { settings }).catch(() => '');
    if (!proxyUrl) {
      if (mode !== 'off') return {};
      const cleanedEnv = { ...process.env };
      let stripped = false;
      for (const key of PLUGIN_PROXY_ENV_KEYS) {
        if (cleanedEnv[key] !== undefined) {
          delete cleanedEnv[key];
          stripped = true;
        }
      }
      return stripped ? { env: cleanedEnv } : {};
    }
    const envCopy = { ...process.env };
    const bypass = settings?.networkProxyBypass || 'localhost,127.0.0.1,::1';
    for (const key of PLUGIN_PROXY_ENV_KEYS) {
      envCopy[key] = key.toLowerCase() === 'no_proxy' ? bypass : proxyUrl;
    }
    return { env: envCopy };
  } catch {
    return {};
  }
}

let customSidecarRestartHandler = null;

/**
 * 注册自定义运行时热重载回调（例如 `main.mjs` 的 `Worker` 热替换或 `bridge-daemon.mjs` 的平滑退出），
 * 避免直接调用 `process.exit(0)` 导致宿主 `SidecarApp` 固定端口失联。
 *
 * @param {(() => void)|null} handler
 */
export function setSidecarRestartHandler(handler) {
  customSidecarRestartHandler = typeof handler === 'function' ? handler : null;
}

/**
 * 更新完成后调度 Sidecar 运行时热重载（若未注册自定义处理器，则回退平滑退出供父监督器拉起）。
 * 在单元测试环境（`!LS_ADDR || LS_ADDR === 'test.invalid'`）下自动跳过。
 *
 * @param {number} [delayMs=350] 延迟毫秒数，确保当前 HTTP 响应先发回前端
 */
export function scheduleSidecarRestart(delayMs = 350) {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (!activeAddr || activeAddr === 'test.invalid') return;
  if (typeof customSidecarRestartHandler === 'function') {
    const fn = customSidecarRestartHandler;
    setTimeout(() => {
      try {
        fn();
      } catch {
        // 忽略自定义热重载回调异常
      }
    }, delayMs);
    return;
  }
  if (typeof process?.exit !== 'function') return;
  setTimeout(() => {
    try {
      process.exit(0);
    } catch {
      // 忽略退出异常
    }
  }, delayMs);
}

/**
 * 在解压后的临时目录中定位包含 `plugin.json` 的插件根目录（兼容顶层平铺或单层子目录包装）。
 *
 * @param {string} extractDir 解压目标目录
 * @returns {string|null}
 */
function locateExtractedPluginRoot(extractDir) {
  if (existsSync(join(extractDir, 'plugin.json'))) return extractDir;
  try {
    for (const name of readdirSync(extractDir)) {
      const sub = join(extractDir, name);
      if (existsSync(join(sub, 'plugin.json'))) {
        return sub;
      }
    }
  } catch {
    // 忽略目录读取错误
  }
  return null;
}

/**
 * `cpSync` 安全过滤函数：严格禁止覆盖 `.git`、`.data`、`node_modules`、`plan` 或临时更新目录。
 *
 * @param {string} srcPath
 * @returns {boolean}
 */
function isSafeCopyPath(srcPath) {
  const name = basename(String(srcPath || '')).toLowerCase();
  if (
    name === '.git' ||
    name === '.data' ||
    name === 'node_modules' ||
    name === 'plan' ||
    name.startsWith('.update-staging-')
  ) {
    return false;
  }
  return true;
}

/**
 * 递归清理 `targetDir` 中在 `referenceDir` 已不存在的多余文件/目录（保护 `.git`/`.data`/`node_modules`/`plan`）。
 * 用于 ZIP 升级后清理旧版废弃源码文件，以及在覆盖中途异常回滚时清除半途写入的新增文件。
 *
 * @param {string} targetDir
 * @param {string} referenceDir
 */
function pruneExtraneousFiles(targetDir, referenceDir) {
  if (!existsSync(targetDir) || !existsSync(referenceDir)) return;
  let names = [];
  try {
    names = readdirSync(targetDir);
  } catch {
    return;
  }
  for (const name of names) {
    const targetChild = join(targetDir, name);
    if (!isSafeCopyPath(targetChild)) continue;
    const refChild = join(referenceDir, name);
    if (!existsSync(refChild)) {
      try { rmSync(targetChild, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }); } catch {}
    } else {
      pruneExtraneousFiles(targetChild, refChild);
    }
  }
}

/**
 * 安全应用解压后的 ZIP 更新包到 `pluginRoot`：
 * 1. 先全量备份 `pluginRoot` 至 `backupDir`；
 * 2. 先复制除宿主热重载触发文件外的全部文件并执行 `pruneExtraneousFiles` 裁剪废弃旧文件；
 * 3. 在写入触发文件前先移除体积最大的 `bundle.zip` 与 `extracted/`，保留 `backupDir` 保障完整回滚；
 * 4. 最后按序写入触发文件（`plugin.json` 压轴），再清理剩余 `stagingDir`；任意阶段异常自动完整回滚。
 *
 * @param {{
 *   extractedRoot: string,
 *   pluginRoot: string,
 *   backupDir: string,
 *   stagingDir?: string,
 *   zipFile?: string,
 *   extractDir?: string,
 *   onBeforeWriteFile?: (relPath: string) => void,
 * }} opts
 */
export function applyExtractedPluginUpdate({
  extractedRoot,
  pluginRoot,
  backupDir,
  stagingDir = '',
  zipFile = '',
  extractDir = '',
  onBeforeWriteFile = null,
}) {
  const deferredFiles = [];
  for (const rel of DEFERRED_UPDATE_TRIGGER_FILES) {
    const srcPath = join(extractedRoot, rel);
    if (!existsSync(srcPath)) continue;
    deferredFiles.push({
      rel: rel.replace(/\\/g, '/'),
      srcPath,
      srcKey: normalizeUpdatePathKey(srcPath),
      targetPath: join(pluginRoot, rel),
      content: readFileSync(srcPath),
    });
  }
  const deferredSrcKeys = new Set(deferredFiles.map((item) => item.srcKey));

  mkdirSync(backupDir, { recursive: true });
  cpSync(pluginRoot, backupDir, { recursive: true, force: true, filter: isSafeCopyPath });
  try {
    cpSync(extractedRoot, pluginRoot, {
      recursive: true,
      force: true,
      filter: (srcPath) =>
        isSafeCopyPath(srcPath) && !deferredSrcKeys.has(normalizeUpdatePathKey(srcPath)),
    });
    pruneExtraneousFiles(pluginRoot, extractedRoot);

    // 保留 backupDir 支撑触发文件写入期回滚，提前清理大体积压缩包和解压目录以缩短收尾清理耗时
    for (const tempPath of [zipFile, extractDir]) {
      if (tempPath) removePathQuietly(tempPath);
    }

    for (const item of deferredFiles) {
      if (typeof onBeforeWriteFile === 'function') {
        onBeforeWriteFile(item.rel);
      }
      mkdirSync(dirname(item.targetPath), { recursive: true });
      writeFileSync(item.targetPath, item.content);
    }
  } catch (copyErr) {
    try {
      cpSync(backupDir, pluginRoot, {
        recursive: true,
        force: true,
        filter: isSafeCopyPath,
      });
      pruneExtraneousFiles(pluginRoot, backupDir);
    } catch {
      // 忽略回滚二级异常
    }
    throw copyErr;
  }

  if (stagingDir) {
    removePathQuietly(stagingDir);
  }
}

/**
 * 清理 `DATA_DIR` 中因跨版本热更新被宿主提前重启而遗留的过期 `.update-staging-*` 目录。
 * 仅清理超过安全宽限期且当前无在途更新的目录，避免误删并发更新进程正在使用的临时目录。
 *
 * @param {{ dataDir?: string, maxAgeMs?: number, nowMs?: number, scheduleFollowUp?: boolean }} [options]
 * @returns {{ removed: string[], deferredDelayMs: number }}
 */
export function cleanupStaleUpdateStagingDirs({
  dataDir = DATA_DIR,
  maxAgeMs = STALE_UPDATE_STAGING_MAX_AGE_MS,
  nowMs = Date.now(),
  scheduleFollowUp = false,
} = {}) {
  const removed = [];
  let minRemainingMs = 0;
  if (isPluginUpdateBusy() || !dataDir || !existsSync(dataDir)) {
    return { removed, deferredDelayMs: 0 };
  }
  let names = [];
  try {
    names = readdirSync(dataDir);
  } catch {
    return { removed, deferredDelayMs: 0 };
  }
  for (const name of names) {
    if (!String(name).toLowerCase().startsWith('.update-staging-')) continue;
    const fullPath = join(dataDir, name);
    const tsMatch = /^\.update-staging-(\d+)(?:-[a-z0-9]+)?$/i.exec(name);
    const parsedTs = tsMatch ? Number(tsMatch[1]) : 0;
    let mtimeMs = 0;
    try {
      mtimeMs = Number(statSync(fullPath)?.mtimeMs || 0);
    } catch {
      continue;
    }
    const refMs = Math.max(Number.isFinite(parsedTs) ? parsedTs : 0, mtimeMs);
    const ageMs = nowMs - refMs;
    if (refMs > 0 && ageMs < maxAgeMs) {
      const remaining = Math.max(1000, maxAgeMs - ageMs + 1000);
      minRemainingMs = minRemainingMs > 0 ? Math.min(minRemainingMs, remaining) : remaining;
      continue;
    }
    try {
      removePathSafely(fullPath);
      removed.push(name);
    } catch {
      // 忽略清理异常
    }
  }
  if (scheduleFollowUp && minRemainingMs > 0) {
    const timer = setTimeout(() => {
      cleanupStaleUpdateStagingDirs({ dataDir, maxAgeMs, scheduleFollowUp: false });
    }, minRemainingMs);
    timer.unref?.();
  }
  return { removed, deferredDelayMs: minRemainingMs };
}

/**
 * 若本地 Git 仓库的 `origin` 仍指向已迁移的旧官方仓库地址，返回同协议的新官方仓库地址；
 * 对于非旧官方仓库（如已是新地址或用户自建 Fork）返回空字符串，不做改动。
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function resolveMigratedGitRemoteUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  for (const legacyRepo of LEGACY_GITHUB_REPOS) {
    const escaped = legacyRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`^https://github\\.com/${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `https://github.com/${OFFICIAL_GITHUB_REPO}.git`;
    }
    if (new RegExp(`^git@github\\.com:${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `git@github.com:${OFFICIAL_GITHUB_REPO}.git`;
    }
    if (new RegExp(`^ssh://git@github\\.com/${escaped}(?:\\.git)?/?$`, 'i').test(trimmed)) {
      return `ssh://git@github.com/${OFFICIAL_GITHUB_REPO}.git`;
    }
  }
  return '';
}

const MAX_UPDATE_ARCHIVE_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_UPDATE_ARCHIVE_ENTRIES = 2000;

let zipCrc32Table = null;
function computeZipCrc32(buf) {
  if (!zipCrc32Table) {
    zipCrc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      zipCrc32Table[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = zipCrc32Table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZipIntegrityError(message) {
  const err = new Error(message);
  err.zipSecurityOrIntegrity = true;
  return err;
}

/** 零子进程解析并校验 ZIP Central Directory，拒绝路径穿越、NUL、加密条目、符号链接及解压炸弹。 */
function parseAndValidateZipEntries(buf, { maxEntries = MAX_UPDATE_ARCHIVE_ENTRIES, maxUncompressedBytes = MAX_UPDATE_ARCHIVE_UNCOMPRESSED_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw makeZipIntegrityError('下载的更新包目录结构无效');
  let eocdOffset = -1;
  for (let i = buf.length - 22, min = Math.max(0, buf.length - 65557); i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50 && buf.readUInt16LE(i + 20) === buf.length - (i + 22)) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw makeZipIntegrityError('下载的更新包目录结构无效');
  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (diskNum !== 0 || cdStartDisk !== 0 || entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || entryCount > maxEntries || cdOffset + cdSize > buf.length) {
    throw makeZipIntegrityError('下载的更新包超出安全限制');
  }
  const cdEnd = cdOffset + cdSize;
  const entries = [];
  for (let idx = 0, offset = cdOffset, totalUncompressed = 0; idx < entryCount; idx += 1) {
    if (offset + 46 > cdEnd) throw makeZipIntegrityError('下载的更新包条目截断');
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw makeZipIntegrityError('下载的更新包目录校验失败');
    const versionMadeBy = buf.readUInt16LE(offset + 4);
    const flags = buf.readUInt16LE(offset + 8);
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const crc32 = buf.readUInt32LE(offset + 16);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const extAttrs = buf.readUInt32LE(offset + 38);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const nextOffset = offset + 46 + nameLen + extraLen + commentLen;
    if (nextOffset > cdEnd) throw makeZipIntegrityError('下载的更新包条目截断');
    if ((flags & 0x0001) !== 0) throw makeZipIntegrityError('更新包包含加密条目，无法解压');
    const entryName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    const normalized = entryName.replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || entryName.includes('\0') || normalized.split('/').some((seg) => seg === '..')) {
      throw makeZipIntegrityError(`更新包包含不安全路径: ${entryName}`);
    }
    // Unix / macOS external attributes high 16 bits: S_IFLNK (0o120000) / S_IFDIR (0o040000)
    const hostOs = versionMadeBy >> 8;
    const unixType = (extAttrs >>> 16) & 0o170000;
    if ((hostOs === 3 || hostOs === 19) && unixType === 0o120000) {
      throw makeZipIntegrityError(`更新包包含不允许的符号链接: ${entryName}`);
    }
    const isDir = normalized.endsWith('/') || ((hostOs === 3 || hostOs === 19) && unixType === 0o040000);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxUncompressedBytes) throw makeZipIntegrityError('下载的更新包解压体积超出限制');
    entries.push({ entryName, normalizedName: normalized, hostOs, compressionMethod, crc32, compressedSize, uncompressedSize, extAttrs, localHeaderOffset, isDir });
    offset = nextOffset;
  }
  return { cdOffset, entries };
}

function validateZipEntriesSafe(buf) {
  parseAndValidateZipEntries(buf);
}

/** 纯 Node 内置 ZIP 解压器（支持 STORE(0) / DEFLATE(8)，校验 LFH、体积上限、CRC32 与 POSIX 可执行位）。 */
export function extractZipWithNodeBuiltin(
  zipFile,
  extractDir,
  { zipBuffer = null, platform = process.platform, maxEntries = MAX_UPDATE_ARCHIVE_ENTRIES, maxUncompressedBytes = MAX_UPDATE_ARCHIVE_UNCOMPRESSED_BYTES, chmodFn = chmodSync } = {}
) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : readFileSync(zipFile);
  const { cdOffset, entries } = parseAndValidateZipEntries(buf, { maxEntries, maxUncompressedBytes });
  mkdirSync(extractDir, { recursive: true });
  const extractDirKey = normalizeUpdatePathKey(extractDir);
  let actualTotalBytes = 0;
  let extractedFiles = 0;
  let extractedDirs = 0;

  for (const entry of entries) {
    const relSegments = entry.normalizedName.split('/').filter((seg) => seg && seg !== '.');
    if (relSegments.length === 0) continue;
    const targetPath = join(extractDir, ...relSegments);
    if (!normalizeUpdatePathKey(targetPath).startsWith(`${extractDirKey}/`)) {
      throw makeZipIntegrityError(`更新包包含不安全路径: ${entry.entryName}`);
    }
    if (entry.isDir) {
      mkdirSync(targetPath, { recursive: true });
      extractedDirs += 1;
      continue;
    }
    const lfh = entry.localHeaderOffset;
    if (lfh + 30 > cdOffset || buf.readUInt32LE(lfh) !== 0x04034b50) {
      throw makeZipIntegrityError(`更新包本地文件头校验失败: ${entry.entryName}`);
    }
    const dataStart = lfh + 30 + buf.readUInt16LE(lfh + 26) + buf.readUInt16LE(lfh + 28);
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset) throw makeZipIntegrityError(`更新包条目数据截断: ${entry.entryName}`);
    const compressed = buf.subarray(dataStart, dataEnd);
    const remainingBudget = maxUncompressedBytes - actualTotalBytes;
    let content;
    if (entry.compressionMethod === 0) {
      if (entry.compressedSize !== entry.uncompressedSize) throw makeZipIntegrityError(`更新包 STORE 条目长度不一致: ${entry.entryName}`);
      content = compressed;
    } else if (entry.compressionMethod === 8) {
      if (entry.uncompressedSize > remainingBudget) throw makeZipIntegrityError('下载的更新包解压体积超出限制');
      try {
        content = inflateRawSync(compressed, { maxOutputLength: Math.max(1, remainingBudget) });
      } catch (inflateErr) {
        if (inflateErr?.code === 'ERR_BUFFER_TOO_LARGE') throw makeZipIntegrityError('下载的更新包解压体积超出限制');
        throw makeZipIntegrityError(`更新包解压数据损坏 (${entry.entryName}): ${inflateErr?.message || 'inflate failed'}`);
      }
    } else {
      const unsupportedErr = new Error(`内置解压器不支持 ZIP 压缩方式 (${entry.compressionMethod}): ${entry.entryName}`);
      unsupportedErr.code = 'ZIP_UNSUPPORTED_METHOD';
      throw unsupportedErr;
    }
    if (content.length !== entry.uncompressedSize) throw makeZipIntegrityError(`更新包解压长度校验失败: ${entry.entryName}`);
    actualTotalBytes += content.length;
    if (actualTotalBytes > maxUncompressedBytes) throw makeZipIntegrityError('下载的更新包解压体积超出限制');
    if (computeZipCrc32(content) !== entry.crc32) throw makeZipIntegrityError(`更新包 CRC32 校验失败: ${entry.entryName}`);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content);
    if (platform !== 'win32' && (entry.hostOs === 3 || entry.hostOs === 19)) {
      const unixMode = (entry.extAttrs >>> 16) & 0o777;
      if (unixMode && (unixMode & 0o111) !== 0) {
        try { chmodFn(targetPath, unixMode | 0o600); } catch { /* 忽略不支持 chmod 的挂载文件系统 */ }
      }
    }
    extractedFiles += 1;
  }
  return { extractedFiles, extractedDirs, totalBytes: actualTotalBytes };
}

function isMissingBinaryError(err) {
  if (!err) return false;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  return code === 'ENOENT' || /\bENOENT\b/i.test(String(err.message || err));
}

function resetExtractDir(extractDir) {
  try { rmSync(extractDir, { recursive: true, force: true }); } catch { /* 忽略清理异常 */ }
  mkdirSync(extractDir, { recursive: true });
}

/** 跨平台 ZIP 解压入口：优先系统解压工具，失败或缺少 `unzip` 时自动回退至纯 Node 内置解压，特殊算法再尝试 `python3` / `bsdtar`。 */
export async function extractZipArchive(
  zipFile,
  extractDir,
  { platform = process.platform, execFileFn = runUpdaterExecFile, zipBuffer = null } = {}
) {
  let primaryErr = null;
  try {
    if (platform === 'win32') {
      await execFileFn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipFile.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
      ]);
      return { method: 'powershell' };
    }
    await execFileFn('unzip', ['-oq', zipFile, '-d', extractDir]);
    return { method: 'unzip' };
  } catch (err) {
    primaryErr = err;
  }

  resetExtractDir(extractDir);
  try {
    extractZipWithNodeBuiltin(zipFile, extractDir, { zipBuffer, platform });
    return { method: 'node-builtin' };
  } catch (builtinErr) {
    if (builtinErr?.zipSecurityOrIntegrity) throw builtinErr;
    if (platform !== 'win32' && builtinErr?.code === 'ZIP_UNSUPPORTED_METHOD') {
      for (const fb of [
        { method: 'python3', cmd: 'python3', args: ['-m', 'zipfile', '-e', zipFile, extractDir] },
        { method: 'bsdtar', cmd: 'bsdtar', args: ['-xf', zipFile, '-C', extractDir] },
      ]) {
        resetExtractDir(extractDir);
        try {
          await execFileFn(fb.cmd, fb.args);
          return { method: fb.method };
        } catch { /* 继续尝试下一兜底命令 */ }
      }
    }
    const detail = builtinErr?.message || primaryErr?.message || '未知错误';
    if (platform !== 'win32' && isMissingBinaryError(primaryErr)) {
      throw new Error(`更新包解压失败（系统未安装 unzip，且内置解压兜底失败：${detail}）。请安装 unzip 后重试，或改用 Git 方式安装插件`);
    }
    throw new Error(`更新包解压失败：${detail}`);
  }
}

function formatUpdaterPathPreview(paths, maxItems = 4) {
  const clean = (Array.isArray(paths) ? paths : []).map((p) => String(p || '').trim()).filter(Boolean);
  if (clean.length === 0) return '';
  if (clean.length <= maxItems) return clean.join(', ');
  return `${clean.slice(0, maxItems).join(', ')} 等 ${clean.length} 项`;
}

async function readRemoteManifestVersion(refName) {
  try {
    const showRes = await runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, 'show', `${refName}:plugin.json`]);
    const parsedManifest = JSON.parse(showRes.stdout || '{}');
    const rawVer = typeof parsedManifest?.version === 'string' ? parsedManifest.version.trim() : '';
    return isValidSemver(rawVer) ? rawVer.replace(/^v/i, '') : '';
  } catch {
    return '';
  }
}

/**
 * 执行插件本体更新（支持手动一键更新与后台静默更新）。
 *
 * @param {{ isAuto?: boolean }} [options]
 * @returns {Promise<object>} 更新结果对象
 */
export async function performPluginUpdate({ isAuto = false } = {}) {
  if (pluginUpdateState.inFlight) {
    if (isAuto || !pluginUpdateState.inFlightIsAuto) {
      return pluginUpdateState.inFlight;
    }
    // 若用户点击手动更新时恰好有一轮后台自动更新检查正在运行，等待其收尾后再按手动模式继续执行
    await pluginUpdateState.inFlight.catch(() => {});
    if (pluginUpdateState.inFlight) {
      return pluginUpdateState.inFlight;
    }
  }

  pluginUpdateState.inFlightIsAuto = Boolean(isAuto);
  pluginUpdateState.inFlight = (async () => {
    pluginUpdateState.isUpdating = true;
    pluginUpdateState.lastError = null;
    const previousVersion = readInstalledPluginVersion();
    const hasGit = existsSync(join(PLUGIN_ROOT, '.git'));
    const normalizedRoot = PLUGIN_ROOT.replace(/\\/g, '/').toLowerCase();
    const isInstalledPluginDir = normalizedRoot.includes('/.gemini/config/plugins/');

    try {
      if (hasGit) {
        // 0. 开发仓库（非 ~/.gemini/config/plugins/）一律禁止后台自动更新
        if (isAuto && !isInstalledPluginDir) {
          const result = {
            ok: false, skipped: true, mode: 'git', reason: 'dev_repo_auto_disabled',
            previousVersion, currentVersion: previousVersion,
            message: '当前处于本地开发仓库，已自动禁用后台静默更新', updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          return result;
        }
        if (isGitUpdateClaimActiveOnDisk(PLUGIN_ROOT)) {
          return {
            ok: false, skipped: true, inProgress: true, mode: 'git', reason: 'update_in_progress',
            previousVersion, currentVersion: previousVersion,
            message: '另一个窗口或后台进程正在更新插件，请稍候…', updatedAtMs: Date.now(),
          };
        }
        if (await recoverStagedGitFastForwardUpdate()) {
          rebuildActiveCatalog();
          const currentVersion = readInstalledPluginVersion();
          const result = {
            ok: true, mode: 'git', recovered: true, previousVersion, currentVersion, restarting: true,
            message: `已完成 Git 插件更新恢复 (v${currentVersion})，正在重启面板…`, updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          scheduleSidecarRestart();
          return result;
        }

        sweepStaleUpdateTempFiles(PLUGIN_ROOT);
        const preGitDir = resolvePluginGitDir(PLUGIN_ROOT);
        if (preGitDir) {
          if (existsSync(join(preGitDir, 'index.lock'))) {
            throw new Error(
              '检测到残留的 .git/index.lock（可能因上次更新被中断），请删除该锁文件并执行 git reset --hard origin/main 后重试'
            );
          }
          const inProgressMarker = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']
            .find((name) => existsSync(join(preGitDir, name)));
          if (inProgressMarker) {
            const msg = `检测到未完成的 Git 操作 (${inProgressMarker})，请先完成或中止该操作后重试`;
            pluginUpdateState.lastError = isAuto ? null : msg;
            pluginUpdateState.lastResult = {
              ok: false, skipped: true, mode: 'git', reason: 'merge_or_rebase_in_progress',
              previousVersion, currentVersion: previousVersion, message: msg, updatedAtMs: Date.now(),
            };
            return pluginUpdateState.lastResult;
          }
        }

        // 1. 全量工作区检查（包含未跟踪文件 ??、冲突码与 Windows CRLF stat 漂移核验）
        const gitRunner = (...args) => runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, ...args]);
        const wtState = await inspectGitPorcelainWorktree(gitRunner, preGitDir);
        if (wtState.conflicted) {
          const detail = formatUpdaterPathPreview(wtState.conflictPaths);
          const msg = `检测到未解决的 Git 冲突，已跳过更新${detail ? `（${detail}）` : ''}`;
          pluginUpdateState.lastError = isAuto ? null : msg;
          pluginUpdateState.lastResult = {
            ok: false, skipped: true, mode: 'git', reason: 'merge_conflict',
            previousVersion, currentVersion: previousVersion, message: msg, updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }
        if (wtState.dirty) {
          const detail = formatUpdaterPathPreview(wtState.dirtyPaths);
          const baseMsg = isInstalledPluginDir ? '本地文件有改动，已跳过覆盖更新' : '开发目录有未提交修改，已跳过更新';
          const msg = detail ? `${baseMsg}（${detail}）` : baseMsg;
          pluginUpdateState.lastError = isAuto ? null : msg;
          pluginUpdateState.lastResult = {
            ok: false, skipped: true, mode: 'git', reason: 'dirty_worktree',
            previousVersion, currentVersion: previousVersion, message: msg, updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        // 2. 分支检查：仅当处于 main 或 release/* 发布分支时才允许快进拉取，防止污染特性分支或游离 HEAD
        const branchRes = await runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, 'rev-parse', '--abbrev-ref', 'HEAD']);
        const currentBranch = branchRes.stdout.trim();
        const isAllowedBranch =
          !currentBranch || currentBranch === 'main' || /^release\/[0-9A-Za-z._-]+$/.test(currentBranch);
        if (!isAllowedBranch) {
          const msg = `当前分支为 ${currentBranch}，已跳过更新`;
          pluginUpdateState.lastError = isAuto ? null : msg;
          pluginUpdateState.lastResult = {
            ok: false, skipped: true, mode: 'git', reason: 'not_on_main_branch',
            branch: currentBranch, previousVersion, currentVersion: previousVersion,
            message: msg, updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        const targetBranch = currentBranch || 'main';
        // 3. 存量旧仓库远程地址平滑迁移：若 origin 仍指向已更换的旧官方仓库，自动切换至新仓库地址
        let activeOriginUrl = '';
        try {
          const remoteUrlRes = await runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, 'remote', 'get-url', 'origin']);
          activeOriginUrl = String(remoteUrlRes.stdout || '').trim();
          const migratedRemoteUrl = resolveMigratedGitRemoteUrl(remoteUrlRes.stdout);
          if (migratedRemoteUrl) {
            await runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, 'remote', 'set-url', 'origin', migratedRemoteUrl]);
            activeOriginUrl = migratedRemoteUrl;
          }
        } catch {
          // 忽略非标准 remote 配置异常，不阻断常规拉取
        }

        // 4. 显式 refspec 拉取（兼容 --single-branch 克隆与 release/* 分支升级至 main）
        const gitNetOpts = await resolveGitNetworkExecOpts(activeOriginUrl);
        let mainFetchErr = null;
        try {
          await runUpdaterExecFile(
            'git',
            ['-C', PLUGIN_ROOT, 'fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main', '--tags'],
            { ...gitNetOpts, timeout: 60000 }
          );
        } catch (err) {
          if (targetBranch === 'main') throw err;
          mainFetchErr = err;
        }
        if (targetBranch !== 'main') {
          try {
            await runUpdaterExecFile(
              'git',
              ['-C', PLUGIN_ROOT, 'fetch', 'origin', `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`, '--tags'],
              { ...gitNetOpts, timeout: 60000 }
            );
          } catch (branchErr) {
            if (mainFetchErr) throw branchErr;
          }
        }

        let remoteRef = 'origin/main';
        let remoteVersion = await readRemoteManifestVersion('origin/main');
        if (targetBranch !== 'main') {
          const branchRemoteRef = `origin/${targetBranch}`;
          const branchVersion = await readRemoteManifestVersion(branchRemoteRef);
          if (branchVersion && (!remoteVersion || compareSemver(branchVersion, remoteVersion) >= 0)) {
            remoteRef = branchRemoteRef;
            remoteVersion = branchVersion;
          }
        }

        // 5. 强制版本门禁：远端版本无法确认或不高于当前版本时，严禁执行降级/覆盖
        if (!remoteVersion || compareSemver(remoteVersion, previousVersion) <= 0) {
          const result = {
            ok: false, skipped: true, upToDate: true, mode: 'git', reason: 'already_up_to_date',
            previousVersion, currentVersion: previousVersion, remoteVersion: remoteVersion || previousVersion,
            message: `当前已是最新版本 (v${previousVersion})`, updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          return result;
        }

        // 6. 提交拓扑预检：确保当前 HEAD 是远端目标分支的祖先提交（无本地超前或分叉提交）
        try {
          await runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, 'merge-base', '--is-ancestor', 'HEAD', remoteRef]);
        } catch {
          const msg = '本地分支存在未推送提交，已跳过更新';
          pluginUpdateState.lastError = isAuto ? null : msg;
          pluginUpdateState.lastResult = {
            ok: false, skipped: true, mode: 'git', reason: 'diverged_worktree',
            previousVersion, currentVersion: previousVersion, message: msg, updatedAtMs: Date.now(),
          };
          return pluginUpdateState.lastResult;
        }

        // 7. 执行安全分阶段快进更新
        const [oldHeadRes, targetShaRes, gitDirRes] = await Promise.all([
          runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, 'rev-parse', '--verify', 'HEAD']),
          runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, 'rev-parse', '--verify', `${remoteRef}^{commit}`]),
          runUpdaterExecFile('git', ['-C', PLUGIN_ROOT, 'rev-parse', '--absolute-git-dir']),
        ]);
        const oldHeadSha = oldHeadRes.stdout.trim();
        const targetSha = targetShaRes.stdout.trim();
        const gitDir = gitDirRes.stdout.trim();
        if (!oldHeadSha || !targetSha || !gitDir) {
          throw new Error('未能解析 Git 提交或仓库元信息，已中止更新');
        }
        await applyStagedGitFastForwardUpdate({
          pluginRoot: PLUGIN_ROOT, targetBranch, oldHeadSha, targetSha, gitDir, previousVersion,
          gitEnv: gitNetOpts?.env || null,
        });
        rebuildActiveCatalog();
        const currentVersion = readInstalledPluginVersion();
        const result = {
          ok: true, mode: 'git', previousVersion, currentVersion, restarting: true,
          message: `已升级至 v${currentVersion}，正在重启面板…`, updatedAtMs: Date.now(),
        };
        pluginUpdateState.lastResult = result;
        scheduleSidecarRestart();
        return result;
      }

      // Release ZIP 归档更新通道（适用于无 .git 的压缩包安装目录）
      const targetVersion = cloudSyncState.latestPluginVersion || '';
      if (!isValidSemver(targetVersion) || compareSemver(targetVersion, previousVersion) <= 0) {
        const msg = `当前已是最新版本 (v${previousVersion})`;
        const result = {
          ok: false,
          skipped: true,
          upToDate: true,
          mode: 'zip',
          reason: 'already_up_to_date',
          previousVersion,
          currentVersion: previousVersion,
          remoteVersion: targetVersion || previousVersion,
          message: msg,
          updatedAtMs: Date.now(),
        };
        pluginUpdateState.lastResult = result;
        return result;
      }

      const candidateUrls = [
        cloudSyncState.downloadUrl || DEFAULT_DOWNLOAD_URL,
        cloudSyncState.archiveFallbackUrl || DEFAULT_ARCHIVE_FALLBACK_URL,
      ].filter(Boolean);

      let lastZipErr = null;
      for (const zipUrl of candidateUrls) {
        const stagingDir = join(DATA_DIR, `.update-staging-${Date.now()}`);
        const zipFile = join(stagingDir, 'bundle.zip');
        const extractDir = join(stagingDir, 'extracted');
        const backupDir = join(stagingDir, 'backup');
        try {
          mkdirSync(extractDir, { recursive: true });
          const res = await fetchPluginRemoteViaProxy(zipUrl, {
            timeoutMs: 25000,
            signal: AbortSignal.timeout(25000),
          });
          if (!res.ok) {
            throw new Error(`下载更新包失败 (HTTP ${res.status})`);
          }
          const buf = Buffer.from(await res.arrayBuffer());
          // 校验 ZIP 文件头魔数 ('PK') 与最小合理体积，并预扫目录条目防 ZIP-slip / 符号链接 / 解压炸弹
          if (buf.length < 1024 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
            throw new Error('下载的更新包格式校验未通过');
          }
          validateZipEntriesSafe(buf);
          writeFileSync(zipFile, buf);

          await extractZipArchive(zipFile, extractDir, { zipBuffer: buf });

          const extractedRoot = locateExtractedPluginRoot(extractDir);
          const extractedHealth = extractedRoot
            ? inspectRequiredPluginFiles(extractedRoot)
            : { missingFiles: ['plugin.json'], emptyFiles: [] };
          if (
            !extractedRoot ||
            extractedHealth.missingFiles.length > 0 ||
            extractedHealth.emptyFiles.length > 0
          ) {
            throw new Error(formatCorruptedCoreFilesError('更新包缺少有效核心插件文件', extractedHealth));
          }

          const extractedManifest = loadJson(join(extractedRoot, 'plugin.json'), null);
          const rawExtractedVer =
            typeof extractedManifest?.version === 'string'
              ? extractedManifest.version.trim()
              : '';
          const extractedVer = isValidSemver(rawExtractedVer)
            ? rawExtractedVer.replace(/^v/i, '')
            : '';
          if (!extractedVer || compareSemver(extractedVer, previousVersion) <= 0) {
            throw new Error(
              `下载包版本 (v${extractedVer || '未知'}) 不高于当前已安装版本 (v${previousVersion})，已拒绝降级覆盖`
            );
          }
          if (
            zipUrl !== candidateUrls[candidateUrls.length - 1] &&
            compareSemver(targetVersion, extractedVer) > 0
          ) {
            throw new Error(
              `Release 压缩包版本 (v${extractedVer}) 尚未同步至 v${targetVersion}，切换至主干归档源`
            );
          }

          // 覆盖前先对解压目录执行 JS 语法预检，防止损坏代码覆盖现有安装
          await verifyPluginJsSyntax(extractedRoot);

          // 备份当前插件根目录关键文件，先覆盖非触发文件并裁剪已废弃旧文件，最后落盘 plugin.json；异常自动完整回滚
          applyExtractedPluginUpdate({
            extractedRoot,
            pluginRoot: PLUGIN_ROOT,
            backupDir,
            stagingDir,
            zipFile,
            extractDir,
          });

          rebuildActiveCatalog();
          const currentVersion = readInstalledPluginVersion();
          const result = {
            ok: true,
            mode: 'zip',
            previousVersion,
            currentVersion,
            restarting: true,
            message: `已下载并更新至 v${currentVersion}，正在重载面板…`,
            updatedAtMs: Date.now(),
          };
          pluginUpdateState.lastResult = result;
          scheduleSidecarRestart();
          return result;
        } catch (err) {
          lastZipErr = err;
          removePathQuietly(stagingDir);
        }
      }
      throw lastZipErr || new Error('未能下载可用的插件更新包');
    } catch (err) {
      if (err?.code === 'GIT_UPDATE_BUSY') {
        return {
          ok: false, skipped: true, inProgress: true, mode: hasGit ? 'git' : 'zip',
          reason: 'update_in_progress', previousVersion, currentVersion: readInstalledPluginVersion(),
          message: '另一个进程或 Worker 正在处理插件更新，请稍候重试', updatedAtMs: Date.now(),
        };
      }
      const errMsg = err?.message || '插件更新失败';
      pluginUpdateState.lastError = errMsg;
      const result = {
        ok: false,
        mode: hasGit ? 'git' : 'zip',
        previousVersion,
        currentVersion: readInstalledPluginVersion(),
        message: errMsg,
        updatedAtMs: Date.now(),
      };
      pluginUpdateState.lastResult = result;
      return result;
    } finally {
      pluginUpdateState.isUpdating = false;
      pluginUpdateState.inFlightIsAuto = false;
      pluginUpdateState.inFlight = null;
    }
  })();
  return pluginUpdateState.inFlight;
}

/**
 * 同步云端 `pricing-catalog.json` 目录并在满足条件时触发插件自动更新。
 *
 * @param {{ force?: boolean, urls?: string[] }} [options]
 * @returns {Promise<ReturnType<typeof getCloudStatus>>}
 */
export async function syncCloudCatalog({ force = false, urls = CLOUD_CATALOG_URLS } = {}) {
  if (cloudSyncState.inFlight) return cloudSyncState.inFlight;
  const now = Date.now();
  if (!force) {
    if (cloudSyncState.fetchedAtMs > 0 && now - cloudSyncState.fetchedAtMs < CLOUD_SYNC_TTL_MS) {
      return getCloudStatus();
    }
    if (
      cloudSyncState.lastAttemptMs > 0 &&
      now - cloudSyncState.lastAttemptMs < CLOUD_SYNC_RETRY_COOLDOWN_MS
    ) {
      return getCloudStatus();
    }
  }

  cloudSyncState.inFlight = (async () => {
    cloudSyncState.isSyncing = true;
    cloudSyncState.lastAttemptMs = Date.now();
    let lastErr = null;
    try {
      for (const url of urls) {
        try {
          const sep = url.includes('?') ? '&' : '?';
          const reqUrl = force ? `${url}${sep}_t=${Date.now()}` : url;
          const res = await fetchPluginRemoteViaProxy(reqUrl, {
            headers: {
              Accept: url.startsWith('https://api.github.com/')
                ? 'application/vnd.github.raw+json'
                : 'application/json',
              'Cache-Control': 'no-cache',
            },
            timeoutMs: 4500,
            signal: AbortSignal.timeout(4500),
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const raw = await res.json();
          const sanitized = sanitizeCatalogPayload(raw);
          if (!sanitized) {
            throw new Error('Invalid cloud catalog schema');
          }
          const persisted = {
            ...sanitized,
            fetchedAtMs: Date.now(),
            sourceUrl: url,
          };
          saveJson(REMOTE_CATALOG_CACHE_FILE, persisted);
          cloudSyncState.fetchedAtMs = persisted.fetchedAtMs;
          cloudSyncState.sourceUrl = url;
          cloudSyncState.lastError = null;
          rebuildActiveCatalog();

          const statusAfter = getCloudStatus();
          const settings = loadSettings();
          const allowAutoUpdate =
            settings.pluginUpdateMode !== undefined
              ? settings.pluginUpdateMode === 'auto'
              : Boolean(settings.autoUpdatePlugin);
          if (
            statusAfter.updateAvailable &&
            allowAutoUpdate &&
            !isPluginUpdateBusy() &&
            pluginUpdateState.lastAutoAttemptVersion !== statusAfter.latestPluginVersion
          ) {
            const attemptedVersion = statusAfter.latestPluginVersion;
            pluginUpdateState.lastAutoAttemptVersion = attemptedVersion;
            performPluginUpdate({ isAuto: true })
              .then((autoRes) => {
                const isTransient =
                  autoRes && !autoRes.ok && (!autoRes.skipped || autoRes.reason === 'update_in_progress');
                if (isTransient && pluginUpdateState.lastAutoAttemptVersion === attemptedVersion) {
                  pluginUpdateState.lastAutoAttemptVersion = '';
                }
              })
              .catch(() => {
                if (pluginUpdateState.lastAutoAttemptVersion === attemptedVersion) {
                  pluginUpdateState.lastAutoAttemptVersion = '';
                }
              });
          }
          return statusAfter;
        } catch (err) {
          lastErr = err;
        }
      }
      cloudSyncState.lastError = lastErr?.message || '云端价格表同步失败';
      return getCloudStatus();
    } finally {
      cloudSyncState.isSyncing = false;
      cloudSyncState.inFlight = null;
    }
  })();

  return cloudSyncState.inFlight;
}
