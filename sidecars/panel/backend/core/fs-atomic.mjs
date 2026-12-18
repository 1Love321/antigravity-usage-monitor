/**
 * @fileoverview Shared synchronous atomic text & JSON file writer (`.tmp-${pid}` + `renameSync` with safe cleanup/fallback).
 */

import { execFile, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';

/**
 * Atomically writes UTF-8 text to `filePath` via a sibling `.tmp-${pid}` file and `renameSync`,
 * falling back to direct overwrite if cross-device or Windows lock contention blocks rename.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {{
 *   mkdirFn?: typeof mkdirSync,
 *   writeFn?: typeof writeFileSync,
 *   renameFn?: typeof renameSync,
 *   unlinkFn?: typeof unlinkSync,
 * }|null} [fsOps=null]
 */
export function writeTextFileAtomicSync(filePath, content, fsOps = null) {
  const mkdirFn = fsOps?.mkdirFn || mkdirSync;
  const writeFn = fsOps?.writeFn || writeFileSync;
  const renameFn = fsOps?.renameFn || renameSync;
  const unlinkFn = fsOps?.unlinkFn || unlinkSync;
  mkdirFn(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  let renamed = false;
  try {
    writeFn(tmpPath, content, 'utf8');
    renameFn(tmpPath, filePath);
    renamed = true;
  } catch {
    if (!renamed) {
      try {
        unlinkFn(tmpPath);
      } catch {
        // Ignore missing or locked temporary file cleanup error
      }
    }
    writeFn(filePath, content, 'utf8');
  }
}

/**
 * Atomically serializes and writes a JSON value to `filePath`.
 *
 * @param {string} filePath
 * @param {unknown} data
 * @param {{
 *   indent?: number,
 *   eol?: string,
 *   trailingNewline?: boolean,
 *   fsOps?: Parameters<typeof writeTextFileAtomicSync>[2],
 * }} [options={}]
 */
export function writeJsonAtomicSync(
  filePath,
  data,
  { indent = 2, eol = '\n', trailingNewline = false, fsOps = null } = {}
) {
  let serialized = JSON.stringify(data, null, indent);
  if (eol !== '\n') {
    serialized = serialized.replace(/\n/g, eol);
  }
  if (trailingNewline) {
    serialized += eol;
  }
  writeTextFileAtomicSync(filePath, serialized, fsOps);
}

export function isTransientWindowsFsLockError(err) {
  return (
    process.platform === 'win32' &&
    (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES')
  );
}

export function removePathSafely(targetPath, { recursive = true } = {}) {
  rmSync(targetPath, { recursive, force: true, maxRetries: 6, retryDelay: 80 });
}

export function removePathQuietly(targetPath, { recursive = true } = {}) {
  try {
    removePathSafely(targetPath, { recursive });
  } catch {
    // 忽略瞬态清理失败（如宿主瞬时强杀期句柄竞争）
  }
}

export async function replaceFileAtomicallyWithRetry(tmpPath, destPath, { maxAttempts = 5 } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(tmpPath, destPath);
      return;
    } catch (err) {
      if (!isTransientWindowsFsLockError(err) || attempt + 1 >= maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

export function canonicalizeFsPath(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw) return '';
  let resolved = raw;
  try {
    resolved =
      typeof realpathSync?.native === 'function' ? realpathSync.native(raw) : realpathSync(raw);
  } catch {
    resolved = raw;
  }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function syncPosixDirectory(dirPath) {
  if (process.platform === 'win32') return;
  let fd;
  try {
    fd = openSync(dirPath, 'r');
  } catch {
    return;
  }
  try {
    fsyncSync(fd);
  } catch (err) {
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EBADF', 'EROFS'].includes(err?.code)) {
      throw err;
    }
  } finally {
    closeSync(fd);
  }
}

export function pruneEmptyParentDirs(
  startDir,
  stopDir,
  normalizeKeyFn = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
) {
  const stopKey = normalizeKeyFn(stopDir);
  if (!stopKey) return;
  let current = startDir;
  while (current) {
    const curKey = normalizeKeyFn(current);
    if (!curKey || curKey === stopKey || !curKey.startsWith(`${stopKey}/`)) break;
    const base = basename(current).toLowerCase();
    if (base === '.git' || base === '.data' || base === 'node_modules' || base === 'plan') break;
    try {
      if (readdirSync(current).length > 0) break;
      rmSync(current, { recursive: false, force: true });
    } catch {
      break;
    }
    const parent = dirname(current);
    if (!parent || normalizeKeyFn(parent) === curKey) break;
    current = parent;
  }
}

function terminateChildProcessTree(child, execFileFn) {
  const pid = Number(child?.pid || 0);
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((done) => {
      try {
        execFileFn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, () => {
          try { child.kill?.('SIGKILL'); } catch {}
          done();
        });
      } catch {
        try { child.kill?.('SIGKILL'); } catch {}
        done();
      }
    });
  }
  return new Promise((done) => {
    try { process.kill(-pid, 'SIGTERM'); } catch {}
    try { child.kill?.('SIGTERM'); } catch {}
    const killTimer = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
      try { child.kill?.('SIGKILL'); } catch {}
      done();
    }, 150);
    killTimer.unref?.();
    if (typeof child?.once === 'function') {
      child.once('close', () => {
        clearTimeout(killTimer);
        done();
      });
    }
  });
}

export function runExecFileWithTreeKill(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const rawTimeout = Number(opts?.timeout) > 0 ? Number(opts.timeout) : Number(opts?.timeoutMs);
    const timeoutMs = rawTimeout > 0 ? rawTimeout : 25000;
    const maxBuffer = Number(opts?.maxBuffer) > 0 ? Number(opts.maxBuffer) : 8 * 1024 * 1024;
    const {
      input,
      timeout: _ignoredTimeout,
      timeoutMs: _ignoredTimeoutMs,
      maxBuffer: _ignoredMaxBuffer,
      ...restOpts
    } = opts || {};
    const hasInput = input !== undefined && input !== null;
    const execOpts = {
      windowsHide: true,
      maxBuffer,
      ...restOpts,
    };
    let settled = false;
    let timer = null;
    let child = null;

    const armTimeout = () => {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = null;
        void terminateChildProcessTree(child, execFile).finally(() => {
          reject(new Error(`命令执行超时 (${timeoutMs}ms): ${cmd}`));
        });
      }, timeoutMs);
      timer.unref?.();
    };

    if (process.platform !== 'win32' && typeof spawn === 'function') {
      child = spawn(cmd, args, {
        ...restOpts,
        windowsHide: true,
        detached: true,
        stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      const outChunks = [];
      const errChunks = [];
      let totalBytes = 0;
      const collect = (targetChunks, chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBuffer) {
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          void terminateChildProcessTree(child, execFile).finally(() => {
            reject(new Error(`${cmd} stdout/stderr maxBuffer length exceeded`));
          });
          return;
        }
        targetChunks.push(buf);
      };
      child.stdout?.on('data', (c) => collect(outChunks, c));
      child.stderr?.on('data', (c) => collect(errChunks, c));
      if (hasInput && child.stdin) {
        try {
          child.stdin.on?.('error', () => {});
          child.stdin.end?.(input);
        } catch {
          // 忽略子进程提前关闭 stdin
        }
      }
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        reject(new Error(String(err?.message || err), { cause: err }));
      });
      child.once('close', (code, signal) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        const stdout = Buffer.concat(outChunks).toString('utf8');
        const stderr = Buffer.concat(errChunks).toString('utf8');
        if (code !== 0) {
          const fallbackMsg = signal ? `Command killed with signal ${signal}` : `Command failed with exit code ${code}`;
          const detail = String(stderr || stdout || fallbackMsg).trim();
          const err = new Error(detail || fallbackMsg);
          err.code = code;
          err.signal = signal;
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      });
      if (!settled) armTimeout();
      return;
    }

    if (typeof execFile !== 'function') {
      reject(new Error('execFile unavailable in current environment'));
      return;
    }
    child = execFile(cmd, args, execOpts, (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (err) {
        const detail = String(stderr || stdout || err.message || '').trim();
        const wrapped = new Error(detail || err.message, { cause: err });
        if (err.code !== undefined) wrapped.code = err.code;
        if (err.signal !== undefined) wrapped.signal = err.signal;
        reject(wrapped);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    if (!settled && hasInput && child?.stdin) {
      try {
        child.stdin.on?.('error', () => {});
        child.stdin.end?.(input);
      } catch {
        // 忽略子进程提前关闭 stdin
      }
    }
    if (!settled) {
      armTimeout();
    }
  });
}
