/** @fileoverview 默认轨迹缓存实例与原公开访问函数。 */

import { createTrajectoryCacheStore } from './store.mjs';
import { CACHE_FILE, TRAJECTORY_DB_FILE, lsRuntimeEndpoint } from '../../core/environment.mjs';
import { loadJson, saveJson } from './json-files.mjs';

/** 历史轨迹缓存 Schema 版本号，升级时触发旧缓存字段迁移校验。 */
export const CACHE_SCHEMA_VERSION = 'v10-model-identity';

/**
 * 本机内存态轨迹步骤缓存容器（委托 `createTrajectoryCacheStore`，首次读取时惰性加载历史缓存）。
 */
const isUnscopedHostTestRunner = Boolean(
  typeof process !== 'undefined' &&
    process?.env?.NODE_TEST_CONTEXT &&
    !process?.env?.USAGE_MONITOR_APP_DATA_DIR &&
    !process?.env?.ANTIGRAVITY_APP_DATA_DIR &&
    !process?.env?.ANTIGRAVITY_GEMINI_DIR
);

const localTrajectoryCacheStore = createTrajectoryCacheStore({
  cacheFilePath: isUnscopedHostTestRunner ? '' : CACHE_FILE,
  sqliteFilePath: isUnscopedHostTestRunner ? '' : TRAJECTORY_DB_FILE,
  loadJsonFn: loadJson,
  writeCacheFn: (targetPath, dataObj) => saveJson(targetPath, dataObj),
  shouldBypassThrottleFn: (allowThrottleInTest) =>
    lsRuntimeEndpoint.addr === 'test.invalid' && !allowThrottleInTest,
  // 独立会话扫描 Worker 仅只读账本，待落盘的旧 JSON 刷写由主服务持有。
  registerExitHook:
    !isUnscopedHostTestRunner && process?.env?.USAGE_MONITOR_SESSION_SCAN_WORKER !== '1',
  reuseWriteConnection:
    !isUnscopedHostTestRunner &&
    !process?.env?.NODE_TEST_CONTEXT &&
    process?.env?.USAGE_MONITOR_SESSION_SCAN_WORKER !== '1',
});

export function getLocalTrajectoryCacheStore() {
  return localTrajectoryCacheStore;
}

export function getCachedTrajectory(cascadeId) {
  return localTrajectoryCacheStore.getCachedTrajectory(cascadeId);
}

export function getCachedTrajectoryEntryByLower(cascadeId) {
  return localTrajectoryCacheStore.getCachedTrajectoryEntryByLower(cascadeId);
}

export function getHydratedTrajectory(cascadeId) {
  return localTrajectoryCacheStore.getHydratedTrajectory(cascadeId);
}

export function getHydratedTrajectoryEntryByLower(cascadeId) {
  return localTrajectoryCacheStore.getHydratedTrajectoryEntryByLower(cascadeId);
}

export function listCachedTrajectoryEntries(options) {
  return localTrajectoryCacheStore.listCachedTrajectoryEntries(options);
}

export function setCachedTrajectory(cascadeId, entry) {
  localTrajectoryCacheStore.setCachedTrajectory(cascadeId, entry);
}

export function removeCachedTrajectory(cascadeId) {
  localTrajectoryCacheStore.removeCachedTrajectory(cascadeId);
}

export function hasPendingTrajectoryCacheSave() {
  return localTrajectoryCacheStore.hasPendingTrajectoryCacheSave();
}

export function flushTrajectoryCacheNow() {
  return localTrajectoryCacheStore.flushTrajectoryCacheNow();
}

export function persistTrajectoryCacheIfNeeded(options = {}) {
  localTrajectoryCacheStore.persistTrajectoryCacheIfNeeded(options);
}

export function searchCachedTrajectories(options = {}) {
  return localTrajectoryCacheStore.searchSessions(options);
}

export function closeTrajectoryCacheConnection() {
  localTrajectoryCacheStore.closeSqliteConnection();
}
