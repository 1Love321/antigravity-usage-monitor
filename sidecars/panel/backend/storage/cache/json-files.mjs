/** @fileoverview Trajectory JSON hydration, writes and backup handling. */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { computePrecomputedStepFlags, redactLedgerMetaObject, redactLedgerStepDetailObject } from '../ledger/codec.mjs';
import { isPlainObject } from '../../core/http-helpers.mjs';
import { normalizeCachedStep } from '../../metrics/measurement.mjs';
import { inferCompactionStepModels } from '../../metrics/model-evidence.mjs';
import { dirname } from 'node:path';
import { writeTrajectoryCacheFile } from './file-writer.mjs';
import { writeJsonAtomicSync } from '../../core/fs-atomic.mjs';
import { CACHE_FILE } from '../../core/environment.mjs';

export function tslArchiveLegacyJsonToBak(legacyJsonPath) {
  if (!legacyJsonPath || !existsSync(legacyJsonPath)) return;
  const bakPath = `${legacyJsonPath}.bak`;
  try {
    if (existsSync(bakPath)) {
      rmSync(bakPath, { force: true });
    }
    renameSync(legacyJsonPath, bakPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
  }
}

export function tcsDefineHiddenProp(obj, key, value) {
  if (!obj || typeof obj !== 'object') return;
  Object.defineProperty(obj, key, {
    value,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

export function tcsAttachEntryStepFlags(entry, flags) {
  if (!entry || typeof entry !== 'object') return;
  const resolved = flags || entry._stepFlags || computePrecomputedStepFlags(entry.steps);
  tcsDefineHiddenProp(entry, '_stepFlags', resolved);
}

export function tcsIsVirtualSandboxPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  return norm.startsWith('/test/') || norm.startsWith('/test-home/');
}

/**
 * Normalizes and repairs raw trajectory cache JSON into an unprototyped map.
 *
 * @param {unknown} rawLoaded
 * @returns {{ cacheObj: Record<string, any>, migrated: boolean }}
 */
export function hydrateTrajectoryCacheObject(rawLoaded) {
  const cacheObj = Object.create(null);
  let migrated = rawLoaded !== null && rawLoaded !== undefined && !isPlainObject(rawLoaded);
  if (isPlainObject(rawLoaded)) {
    for (const [id, entry] of Object.entries(rawLoaded)) {
      if (!id || !isPlainObject(entry)) {
        migrated = true;
        continue;
      }
      const rawSteps = Array.isArray(entry.steps) ? entry.steps : [];
      if (!Array.isArray(entry.steps)) migrated = true;
      const objectSteps = rawSteps.filter((s) => isPlainObject(s));
      if (objectSteps.length !== rawSteps.length) migrated = true;
      const normalizedSteps = objectSteps.map((s) => {
        const norm = normalizeCachedStep(s);
        if (norm !== s) migrated = true;
        return norm;
      });
      const finalSteps = inferCompactionStepModels(normalizedSteps);
      for (let i = 0; i < finalSteps.length; i += 1) {
        if (finalSteps[i] !== normalizedSteps[i]) {
          migrated = true;
          break;
        }
      }
      const nextEntry = { ...entry, steps: finalSteps };
      tcsAttachEntryStepFlags(nextEntry, computePrecomputedStepFlags(finalSteps));
      cacheObj[id] = nextEntry;
    }
  }
  return { cacheObj, migrated };
}

export function tcsDefaultWriteCache(targetPath, dataObj) {
  if (!targetPath) return true;
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeTrajectoryCacheFile(targetPath, dataObj);
    return true;
  } catch (err) {
    console.error(`Failed writing trajectory cache ${targetPath}: ${err.message}`);
    return false;
  }
}

export function tcsRedactBackup(cacheFilePath, targetLowerSet, placeholderTitle) {
  // 同步脱敏历史迁移残留的 trajectory_usage_cache.json.bak（若存在）
  let redactedBakConversations = 0;
  const bakPath = cacheFilePath ? `${cacheFilePath}.bak` : '';
  if (bakPath && !tcsIsVirtualSandboxPath(bakPath) && existsSync(bakPath)) {
    try {
      const parsedBak = JSON.parse(readFileSync(bakPath, 'utf8'));
      if (isPlainObject(parsedBak)) {
        let bakDirty = false;
        const nextBak = { ...parsedBak };
        for (const [rawKey, rawEntry] of Object.entries(parsedBak)) {
          const lower = String(rawKey || '').trim().toLowerCase();
          if (!targetLowerSet.has(lower) || !isPlainObject(rawEntry)) continue;
          const { meta: nextMeta, changed: mChanged } = redactLedgerMetaObject(rawEntry, {
            placeholderTitle,
          });
          let sChangedCount = 0;
          const origSteps = Array.isArray(rawEntry.steps) ? rawEntry.steps : [];
          const nextSteps = origSteps.map((st) => {
            if (!isPlainObject(st)) return st;
            const { detail: cleaned, changed: sc } = redactLedgerStepDetailObject(st);
            if (sc && cleaned) {
              sChangedCount += 1;
              return cleaned;
            }
            return st;
          });
          if (mChanged || sChangedCount > 0) {
            nextBak[rawKey] = { ...nextMeta, steps: nextSteps };
            redactedBakConversations += 1;
            bakDirty = true;
          }
        }
        if (bakDirty) {
          writeJsonAtomicSync(bakPath, nextBak);
        }
      }
    } catch {
      // 忽略损坏的旧 .bak 文件
    }
  }
  return redactedBakConversations;
}

export function tcsRekeyBackup(cacheFilePath, validSpecs) {
  const bakPath = cacheFilePath ? `${cacheFilePath}.bak` : '';
  if (bakPath && !tcsIsVirtualSandboxPath(bakPath) && existsSync(bakPath)) {
    try {
      const parsedBak = JSON.parse(readFileSync(bakPath, 'utf8'));
      if (isPlainObject(parsedBak)) {
        const specByFromLower = new Map(validSpecs.map((s) => [s.fromLower, s]));
        let bakDirty = false;
        const nextBak = { ...parsedBak };
        for (const [rawKey, rawEntry] of Object.entries(parsedBak)) {
          const lower = String(rawKey || '').trim().toLowerCase();
          const spec = specByFromLower.get(lower);
          if (!spec || !isPlainObject(rawEntry)) continue;
          delete nextBak[rawKey];
          if (!nextBak[spec.toCascadeId]) {
            const nextEntry = spec.patchMeta ? { ...rawEntry, ...spec.patchMeta } : { ...rawEntry };
            delete nextEntry.signature;
            if (spec.patchMeta?.archived === false) delete nextEntry.archived;
            nextBak[spec.toCascadeId] = nextEntry;
          }
          bakDirty = true;
        }
        if (bakDirty) {
          writeJsonAtomicSync(bakPath, nextBak);
        }
      }
    } catch {
      // 忽略损坏的旧 .bak 文件
    }
  }
}

/**
 * 安全读取并解析本地 JSON 文件；文件不存在或解析失败时返回 `fallback`。
 *
 * @param {string} filePath 目标文件绝对路径
 * @param {*} fallback 失败时的回退值
 * @returns {*}
 */
export function loadJson(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 将数据序列化为 JSON 并原子写入 `DATA_DIR` 下的指定文件（默认 `indent = 2`，高频状态文件可传 `{ indent: 0 }`）。
 *
 * @param {string} filePath 目标文件绝对路径
 * @param {*} data 待写入的数据对象
 * @param {Parameters<typeof writeJsonAtomicSync>[2]} [options] 可选序列化/写入参数
 * @returns {boolean} 是否写入成功
 */
export function saveJson(filePath, data, options = undefined) {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    if (filePath === CACHE_FILE) {
      writeTrajectoryCacheFile(filePath, data);
    } else {
      writeJsonAtomicSync(filePath, data, options);
    }
    return true;
  } catch (err) {
    console.error(`Failed writing ${filePath}: ${err.message}`);
    return false;
  }
}

const CLI_SNAPSHOT_PERSIST_CACHE_LIMIT = 16;
const CLI_SNAPSHOT_STAT_SAME_TICK_GUARD_MS = 50;
const cliSnapshotPersistCache = new Map();

function readCliSnapshotStatSig(filePath) {
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
  } catch {
    return '';
  }
}

function setCliSnapshotPersistCache(filePath, entry) {
  if (cliSnapshotPersistCache.has(filePath)) {
    cliSnapshotPersistCache.delete(filePath);
  } else if (cliSnapshotPersistCache.size >= CLI_SNAPSHOT_PERSIST_CACHE_LIMIT) {
    const oldestKey = cliSnapshotPersistCache.keys().next().value;
    if (oldestKey !== undefined) cliSnapshotPersistCache.delete(oldestKey);
  }
  cliSnapshotPersistCache.set(filePath, entry);
}

function normalizeSnapshotQuotasForSig(quotas) {
  if (!isPlainObject(quotas)) return quotas ?? null;
  if (!isPlainObject(quotas.meta) || !Object.prototype.hasOwnProperty.call(quotas.meta, 'fetchedAtMs')) {
    return quotas;
  }
  const { fetchedAtMs: _ignoredFetchedAtMs, ...stableMeta } = quotas.meta;
  return {
    ...quotas,
    meta: stableMeta,
  };
}

function buildCliSnapshotSignatures(snapshot) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const ac = s.activeConversation && typeof s.activeConversation === 'object' ? s.activeConversation : {};
  const stableQuotas = normalizeSnapshotQuotasForSig(s.quotas);
  return {
    quotasSig: JSON.stringify(stableQuotas),
    structuralSig: JSON.stringify({
      runningCount: Number(s.runningCount) || 0,
      runningSubCount: Number(s.runningSubCount) || 0,
      hasWaiting: Boolean(s.hasWaiting),
      waitingCascadeIds: Array.isArray(s.waitingCascadeIds) ? s.waitingCascadeIds : [],
      quotas: stableQuotas,
      cascadeId: ac.cascadeId || '',
      isRunning: Boolean(ac.isRunning),
      latestAnomaly: ac.latestAnomaly || null,
      sessionAnomalyCount: Number(ac.sessionAnomalyCount) || 0,
    }),
    fullBodySig: JSON.stringify({ ...s, quotas: stableQuotas, updatedAtMs: 0 }),
  };
}

/**
 * 双轨节流持久化 `cli-status-snapshot.json`：
 * - `enableCliStatusLine === false`（或未安装 CLI）：仅在配额变化或超低频配额心跳到期时落盘，保留 `#usage` 离线查配额且消除桌面流式写盘；
 * - `enableCliStatusLine === true`：结构状态跃迁（运行态/等待态/异常/配额/会话切换）立即落盘，纯流式指标抖动按 `liveMinIntervalMs` 合并，稳态按 `heartbeatMs` 续期。
 *
 * @param {string} filePath
 * @param {object} snapshot
 * @param {number} updatedAtMs
 * @param {{
 *   enableCliStatusLine?: boolean,
 *   heartbeatMs?: number,
 *   liveMinIntervalMs?: number,
 *   quotaOnlyHeartbeatMs?: number,
 * }} [options]
 * @returns {boolean} 是否执行了实际写盘
 */
export function saveCliStatusSnapshotWithPolicy(filePath, snapshot, updatedAtMs, options = {}) {
  const enableCliStatusLine = options?.enableCliStatusLine !== false;
  const heartbeatMs = Math.max(0, Number(options?.heartbeatMs ?? 8000) || 0);
  const liveMinIntervalMs = Math.max(0, Number(options?.liveMinIntervalMs ?? 3000) || 0);
  const quotaOnlyHeartbeatMs = Math.max(0, Number(options?.quotaOnlyHeartbeatMs ?? 5 * 60_000) || 0);
  const nextSigs = buildCliSnapshotSignatures(snapshot);
  const wallNowMs = Date.now();
  const statSig = readCliSnapshotStatSig(filePath);

  let prevUpdatedAtMs = Number.NaN;
  let prevSigs = null;
  if (statSig) {
    const cached = cliSnapshotPersistCache.get(filePath);
    if (
      cached &&
      cached.statSig === statSig &&
      wallNowMs - cached.checkedWallMs >= CLI_SNAPSHOT_STAT_SAME_TICK_GUARD_MS
    ) {
      prevUpdatedAtMs = cached.updatedAtMs;
      prevSigs = cached.sigs;
    } else {
      const previous = loadJson(filePath, null);
      if (previous && typeof previous === 'object') {
        prevUpdatedAtMs = Number(previous.updatedAtMs);
        prevSigs = buildCliSnapshotSignatures(previous);
        setCliSnapshotPersistCache(filePath, {
          statSig,
          checkedWallMs: wallNowMs,
          updatedAtMs: prevUpdatedAtMs,
          sigs: prevSigs,
        });
      }
    }
  }

  if (prevSigs && Number.isFinite(prevUpdatedAtMs)) {
    const ageMs = updatedAtMs - prevUpdatedAtMs;
    if (ageMs >= 0) {
      if (!enableCliStatusLine) {
        if (ageMs < quotaOnlyHeartbeatMs && prevSigs.quotasSig === nextSigs.quotasSig) {
          return false;
        }
      } else if (prevSigs.structuralSig === nextSigs.structuralSig) {
        if (prevSigs.fullBodySig === nextSigs.fullBodySig) {
          if (ageMs < heartbeatMs) return false;
        } else if (ageMs < liveMinIntervalMs) {
          return false;
        }
      }
    }
  }

  const ok = saveJson(filePath, snapshot, { indent: 0 });
  if (ok) {
    const writtenStatSig = readCliSnapshotStatSig(filePath);
    if (writtenStatSig) {
      setCliSnapshotPersistCache(filePath, {
        statSig: writtenStatSig,
        checkedWallMs: Date.now(),
        updatedAtMs,
        sigs: nextSigs,
      });
    } else {
      cliSnapshotPersistCache.delete(filePath);
    }
  }
  return ok;
}

export function resetCliStatusSnapshotPersistCache() {
  cliSnapshotPersistCache.clear();
}

/**
 * 创建一个轻量尾部刷盘定时器控制器：
 * - 仅在 `enabled === true` 时安排 `.unref()` 定时器，避免阻塞进程退出或污染同步单测；
 * - 若已有更早到期的定时器排队则保留更早的，若新请求更紧急则缩短等待窗口。
 *
 * @param {() => void} onFlush
 * @param {boolean} [enabled=false]
 * @returns {{ schedule: (delayMs: number) => void, clear: () => void }}
 */
export function createDeferredPersistTimer(onFlush, enabled = false) {
  let timer = null;
  let dueAtWallMs = 0;

  function clear() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    dueAtWallMs = 0;
  }

  function schedule(delayMs) {
    if (!enabled || typeof onFlush !== 'function') return;
    const waitMs = Math.max(10, Math.ceil(Number(delayMs) || 0));
    const targetDue = Date.now() + waitMs;
    if (timer !== null && dueAtWallMs > 0 && dueAtWallMs <= targetDue) {
      return;
    }
    clear();
    dueAtWallMs = targetDue;
    timer = setTimeout(() => {
      timer = null;
      dueAtWallMs = 0;
      try {
        onFlush();
      } catch {
        // Best-effort deferred persistence
      }
    }, waitMs);
    timer.unref?.();
  }

  return { schedule, clear };
}

// ---------------------------------------------------------------------------
// 跨模块共享运行时状态容器（首次访问时惰性加载历史轨迹缓存，避免 CLI 状态栏等无缓存消费者付出 13MB 解析开销）
// ---------------------------------------------------------------------------
