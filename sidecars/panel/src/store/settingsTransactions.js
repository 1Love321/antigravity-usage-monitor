/**
 * @fileoverview Settings revisions, pending optimistic values and per-key rollback bookkeeping.
 */

let settingsRevision = 0;
const pendingSettingsMutations = new Map();
const recentCommittedSettings = new Map();

export function areSettingValuesEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!areSettingValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!areSettingValuesEqual(a[k], b[k])) return false;
  }
  return true;
}

export function getSettingsRevision() { return settingsRevision; }
export function advanceSettingsRevision() { return ++settingsRevision; }
export function beginSettingsMutation(patch, previous) {
  const revision = ++settingsRevision;
  const keys = Object.keys(patch);
  const previousValues = new Map();
  for (const key of keys) {
    const pending = pendingSettingsMutations.get(key);
    const previousValue = pending ? pending.previousValues.get(key) : previous?.[key];
    previousValues.set(key, previousValue);
    pendingSettingsMutations.set(key, { rev: revision, value: patch[key], previousValues });
  }
  return { revision, keys, previousValues, patch };
}
export function rollbackSettingsMutation(transaction) {
  const keys = [];
  for (const key of transaction.keys) {
    if (pendingSettingsMutations.get(key)?.rev === transaction.revision) {
      pendingSettingsMutations.delete(key);
      keys.push(key);
    }
  }
  return keys;
}
export function commitSettingsMutation(transaction, settings) {
  const revision = ++settingsRevision;
  for (const key of transaction.keys) {
    const value = settings && Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : transaction.patch[key];
    recentCommittedSettings.set(key, { rev: revision, value });
    const pending = pendingSettingsMutations.get(key);
    if (pending?.rev === transaction.revision) {
      pendingSettingsMutations.delete(key);
    } else if (pending) {
      pending.previousValues.set(key, value);
    }
  }
  return revision;
}
export function mergeSettingsTransactionResult(current, returned, revision) {
  const settings = { ...current, ...returned };
  for (const [key, entry] of recentCommittedSettings) if (entry.rev > revision) settings[key] = entry.value;
  for (const [key, entry] of pendingSettingsMutations) settings[key] = entry.value;
  return settings;
}
export function commitContextWindow(revision, value) {
  const committedRevision = ++settingsRevision;
  if (value) recentCommittedSettings.set('modelContextWindows', { rev: Math.max(revision, committedRevision), value });
}
export function commitSettingsReset(revision, settings) {
  const committedRevision = ++settingsRevision;
  if (!settings) return null;
  for (const [key, value] of Object.entries(settings)) {
    const pending = pendingSettingsMutations.get(key);
    if (!pending || pending.rev <= revision) {
      pendingSettingsMutations.delete(key);
      recentCommittedSettings.set(key, { rev: committedRevision, value });
    } else {
      pending.previousValues.set(key, value);
    }
  }
  const merged = { ...settings };
  for (const [key, entry] of pendingSettingsMutations) merged[key] = entry.value;
  return merged;
}

/**
 * 接收来自桥接层主动推送的最新设置快照（跨窗口/侧栏实时同步）：
 * - 推进本地设置版本号并将推送键记入 `recentCommittedSettings`，防止在途旧 `/api/telemetry` 响应回退新配置；
 * - 若当前窗口存在尚未落盘的本地乐观修改，保留本地待提交值并同步更新其回滚基线。
 */
export function applyExternalSettingsPush(currentSettings, pushedSettings) {
  if (!pushedSettings || typeof pushedSettings !== 'object') {
    return currentSettings || null;
  }
  const committedRevision = ++settingsRevision;
  const merged = { ...(currentSettings || {}), ...pushedSettings };
  for (const [key, value] of Object.entries(pushedSettings)) {
    const pending = pendingSettingsMutations.get(key);
    if (pending) {
      pending.previousValues.set(key, value);
      merged[key] = pending.value;
    } else {
      recentCommittedSettings.set(key, { rev: committedRevision, value });
    }
  }
  return merged;
}

export function reconcileIncomingTelemetrySettings(payload, reqSettingsRev) {
  if (!payload?.settings || typeof payload.settings !== 'object') {
    return payload;
  }
  for (const [k, entry] of [...recentCommittedSettings.entries()]) {
    if (reqSettingsRev >= entry.rev) {
      recentCommittedSettings.delete(k);
    }
  }
  if (pendingSettingsMutations.size === 0 && recentCommittedSettings.size === 0) {
    return payload;
  }
  let merged = null;
  for (const [k, entry] of recentCommittedSettings.entries()) {
    if (reqSettingsRev < entry.rev) {
      merged ??= { ...payload.settings };
      merged[k] = entry.value;
    }
  }
  for (const [k, entry] of pendingSettingsMutations.entries()) {
    merged ??= { ...payload.settings };
    merged[k] = entry.value;
  }
  return merged ? { ...payload, settings: merged } : payload;
}
