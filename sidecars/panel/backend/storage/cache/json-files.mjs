/** @fileoverview Trajectory JSON hydration, writes and backup handling. */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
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

// ---------------------------------------------------------------------------
// 跨模块共享运行时状态容器（首次访问时惰性加载历史轨迹缓存，避免 CLI 状态栏等无缓存消费者付出 13MB 解析开销）
// ---------------------------------------------------------------------------
