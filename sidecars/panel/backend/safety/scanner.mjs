/**
 * @fileoverview 只读、增量、低内存的 Antigravity 后台安全审查日志采集器（`safety/scanner.mjs`）。
 *
 * 针对 Antigravity 宿主后台静默运行、但不写入对话数据库/transcript 的安全审查调用
 * （`sir_flash_lite` / `MODEL_TIER_FLASH_LITE` 预检及升级后的 `severe_internal_risks_agy` / `gemini-4-hydrogen-sonar`）：
 * 1. 跨平台自动发现 Desktop `language_server.log` 与 CLI `log/cli-*.log`（避免与顶层 `cli.log` 双倍计数）；
 * 2. 使用 `openSync` + `fstatSync` 绕开 Windows NTFS 目录项 `Length=0` 缓存，以 `256 KB` 分块按字节偏移增量读取；
 * 3. 在行首做高速子串预过滤（跳过 ~97% 噪音行），按内嵌 glog 行头切分 Windows CLI 并发交错行，不硬编码 Go 源码行号；
 * 4. 维护 `activeByTid` 状态机关联同 goroutine 的 `Calling LLM` -> `streamGenerateContent` -> `Evaluation complete`；
 * 5. 将 1 分钟粒度滚动聚合桶与近期重型审查事件持久化到 `DATA_DIR/safety_monitor_state.json`，桌面端重启截断日志时不丢历史。
 */


import {
  SM_DAY_MS,
  SM_FIVE_HOURS_MS,
  SM_FLASH_LITE_5H_WARN_THRESHOLD,
  SM_HEAVY_BURST_15M_COUNT,
  SM_HEAVY_LARGE_TRAJ_CHARS,
  SM_MAX_BYTES_PER_SCAN,
  SM_MAX_INITIAL_TAIL_BYTES,
  SM_MAX_MODEL_ALIASES,
  SM_MAX_RECENT_HEAVY_EVENTS,
  SM_MAX_RECENT_REVIEW_EVENTS,
  SM_MODEL_BREAKDOWN_SCHEMA,
  SM_PERSIST_MIN_INTERVAL_MS,
  SM_PERSIST_URGENT_MIN_INTERVAL_MS,
  SM_RETENTION_MS,
  SM_REVIEW_EVENTS_SCHEMA,
  SM_SCAN_MIN_INTERVAL_MS,
  SM_STATE_SCHEMA_VERSION,
  smCreateEmptyMinuteBucket,
  smIsConcreteModelId,
  smSanitizeHeavyEvent,
  smSanitizeMinuteBucket,
  smSanitizeReviewEvent,
  summarizeSafetyMonitorWindow,
} from './log-format.mjs';
import {
  createSafetyLogReader,
  discoverSafetyMonitorLogSources,
  smCreateEmptyFileState,
} from './log-reader.mjs';
import { SAFETY_MONITOR_STATE_FILE, lsRuntimeEndpoint } from '../core/environment.mjs';
import { createDeferredPersistTimer, loadJson, saveJson } from '../storage/cache/json-files.mjs';

/**
 * 创建独立的安全审查日志扫描器实例（支持依赖注入与单元测试隔离）。
 */
export function createSafetyMonitorScanner({
  loadState = null,
  saveState = null,
  discoverSources = null,
  fsOps = null,
  scanMinIntervalMs = SM_SCAN_MIN_INTERVAL_MS,
  persistMinIntervalMs = SM_PERSIST_MIN_INTERVAL_MS,
  urgentPersistMinIntervalMs = SM_PERSIST_URGENT_MIN_INTERVAL_MS,
  enableTrailingTimer = false,
  maxInitialTailBytes = SM_MAX_INITIAL_TAIL_BYTES,
  maxBytesPerScan = SM_MAX_BYTES_PER_SCAN,
} = {}) {
  const discoverFn = discoverSources || discoverSafetyMonitorLogSources;
  const normalPersistMs = Math.max(0, Number(persistMinIntervalMs) || 0);
  const urgentPersistMs = Math.min(
    normalPersistMs,
    Math.max(0, Number(urgentPersistMinIntervalMs) || 0)
  );

  let hydrated = typeof loadState !== 'function';
  let lastScanMs = 0;
  let lastScanAccount = '';
  let lastDiscoverMs = 0;
  let cachedSources = null;
  let lastPersistMs = 0;
  let dirty = false;
  let dirtyUrgent = false;
  let cachedSnapshot = null;
  const persistTimer = createDeferredPersistTimer(() => flush(Date.now()), enableTrailingTimer);

  /** @type {Map<string, { offset: number, completedOffset: number, size: number, mtimeMs: number, partialLine: string, skipPartialLine: boolean, decoder: TextDecoder, activeByTid: Map<string, object>, lastModelByMonitor: Map<string, string>, lastToolSafetyRule: { rule: string, tsMs: number } | null, lastEscalatedLightRule: { rule: string, tsMs: number } | null, lastFallbackLocalAtMs: number, last429LocalAtMs: number }>} */
  const fileStates = new Map();
  /** @type {Record<string, ReturnType<typeof smCreateEmptyMinuteBucket>>} */
  let minuteBuckets = Object.create(null);
  /** @type {Record<string, string>} */
  let discoveredModelAliases = Object.create(null);
  /** @type {Array<{ tsMs: number, startedAtMs: number, name: string, model: string, trajChars: number, respChars: number, triggered: boolean, durationMs: number }>} */
  let recentHeavyEvents = [];
  /** @type {Array<object>} */
  let recentReviewEvents = [];
  let needsReviewEventsBackfill = false;
  let needsModelBackfill = false;
  let needsAliasCleanupPersist = false;
  let lastHeavyEventAtMs = 0;
  let lastAnyMonitorAtMs = 0;
  let lastFallbackAtMs = 0;
  let last429AtMs = 0;


  const scanSingleFile = createSafetyLogReader({
    fsOps, fileStates, maxInitialTailBytes, maxBytesPerScan,
    getOrCreateMinuteBucket,
    recordModelAlias,
    recordModelUsageInMinute,
    recordHeavyEvent,
    recordReviewEvent,
    attachRunnerFinishReason,
    recordAnyMonitorTimestamp,
    recordFallbackTimestamp,
    record429Timestamp,
  });

  function recordAnyMonitorTimestamp(tsMs) {
    if (tsMs > lastAnyMonitorAtMs) lastAnyMonitorAtMs = tsMs;
  }

  function recordFallbackTimestamp(tsMs) {
    if (tsMs > lastFallbackAtMs) lastFallbackAtMs = tsMs;
  }

  function record429Timestamp(tsMs) {
    if (tsMs > last429AtMs) last429AtMs = tsMs;
  }

  function recordModelAlias(rawKey, concreteModel) {
    const k = String(rawKey || '').trim().slice(0, 80);
    const val = String(concreteModel || '').trim().slice(0, 80);
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') return false;
    if (!smIsConcreteModelId(val)) return false;
    if (discoveredModelAliases[k] === val) return false;
    discoveredModelAliases[k] = val;
    const keys = Object.keys(discoveredModelAliases);
    if (keys.length > SM_MAX_MODEL_ALIASES) {
      delete discoveredModelAliases[keys[0]];
    }
    return true;
  }

  function recordModelUsageInMinute(
    tsMs,
    rawModel,
    monitorName,
    tier,
    { calls = 0, inChars = 0, outChars = 0, durationMs = 0 } = {},
    { eventsOnly = false, backfillModelsByMin = null } = {}
  ) {
    const modelKey = String(rawModel || monitorName || '').trim().slice(0, 80);
    if (!modelKey || modelKey === '__proto__' || modelKey === 'constructor' || modelKey === 'prototype') {
      return;
    }
    const minKey = String(Math.floor(tsMs / 60_000));
    let modelsMap = null;
    if (eventsOnly) {
      if (!backfillModelsByMin) return;
      modelsMap = backfillModelsByMin[minKey];
      if (!modelsMap) {
        modelsMap = Object.create(null);
        backfillModelsByMin[minKey] = modelsMap;
      }
    } else {
      const b = getOrCreateMinuteBucket(tsMs);
      if (!b.m || typeof b.m !== 'object') b.m = Object.create(null);
      modelsMap = b.m;
    }
    let entry = modelsMap[modelKey];
    if (!entry) {
      entry = {
        c: 0,
        inCh: 0,
        outCh: 0,
        ms: 0,
        t: tier === 'heavy' ? 'h' : 'l',
        ...(monitorName ? { mon: String(monitorName).slice(0, 64) } : {}),
      };
      modelsMap[modelKey] = entry;
    }
    if (tier === 'heavy') entry.t = 'h';
    if (monitorName && !entry.mon) entry.mon = String(monitorName).slice(0, 64);
    if (calls > 0) entry.c += calls;
    if (inChars > 0) entry.inCh += inChars;
    if (outChars > 0) entry.outCh += outChars;
    if (durationMs > 0) entry.ms += durationMs;
  }

  function ensureHydrated(nowMs) {
    if (hydrated) return;
    hydrated = true;
    try {
      const persisted = loadState?.();
      if (!persisted || typeof persisted !== 'object') return;
      if (Number(persisted.version) !== SM_STATE_SCHEMA_VERSION) return;

      if (persisted.files && typeof persisted.files === 'object') {
        for (const [k, rawF] of Object.entries(persisted.files)) {
          if (!k || !rawF || typeof rawF !== 'object') continue;
          const offset = Math.max(0, Math.floor(Number(rawF.offset) || 0));
          const size = Math.max(0, Math.floor(Number(rawF.size) || offset));
          const mtimeMs = Math.max(0, Number(rawF.mtimeMs) || 0);
          fileStates.set(k, smCreateEmptyFileState(offset, size, mtimeMs));
        }
      }
      if (persisted.discoveredModelAliases && typeof persisted.discoveredModelAliases === 'object') {
        for (const [k, v] of Object.entries(persisted.discoveredModelAliases)) {
          if (!recordModelAlias(k, v)) {
            needsAliasCleanupPersist = true;
          }
        }
      }
      if (persisted.minuteBuckets && typeof persisted.minuteBuckets === 'object') {
        for (const [minKey, rawBucket] of Object.entries(persisted.minuteBuckets)) {
          if (!/^\d+$/.test(minKey)) continue;
          const clean = smSanitizeMinuteBucket(rawBucket);
          if (clean) minuteBuckets[minKey] = clean;
        }
      }
      if (Array.isArray(persisted.recentHeavyEvents)) {
        for (const rawEv of persisted.recentHeavyEvents) {
          const clean = smSanitizeHeavyEvent(rawEv);
          if (clean) {
            recentHeavyEvents.push(clean);
            if (clean.name && clean.model && !discoveredModelAliases[clean.name]) {
              recordModelAlias(clean.name, clean.model);
            }
          }
        }
        recentHeavyEvents.sort((a, b) => a.tsMs - b.tsMs);
      }
      if (Array.isArray(persisted.recentReviewEvents)) {
        for (const rawEv of persisted.recentReviewEvents) {
          const clean = smSanitizeReviewEvent(rawEv);
          if (clean) recentReviewEvents.push(clean);
        }
        recentReviewEvents.sort((a, b) => a.tsMs - b.tsMs);
      }
      if (Number(persisted.reviewEventsSchema || 0) < SM_REVIEW_EVENTS_SCHEMA) {
        // 旧版本状态文件升迁：先保留既有重型事件，并在首次刷新时只读回填近期轻量/深度明细（绝不重复计入 minuteBuckets）
        for (const hEv of recentHeavyEvents) {
          recordReviewEvent({
            tsMs: hEv.tsMs,
            startedAtMs: hEv.startedAtMs || hEv.tsMs,
            tier: 'heavy',
            model: hEv.model || '',
            monitorName: hEv.name || '',
            trajChars: hEv.trajChars || 0,
            respChars: hEv.respChars || 0,
            durationMs: hEv.durationMs || 0,
            triggered: hEv.triggered === true,
            triggerRule: '',
            fallback: false,
            has429: false,
          });
        }
        if (fileStates.size > 0) {
          needsReviewEventsBackfill = true;
        }
      }
      if (
        Number(persisted.modelBreakdownSchema || 0) < SM_MODEL_BREAKDOWN_SCHEMA &&
        fileStates.size > 0
      ) {
        needsModelBackfill = true;
      }
      lastHeavyEventAtMs = Math.max(0, Number(persisted.lastHeavyEventAtMs) || 0);
      lastAnyMonitorAtMs = Math.max(0, Number(persisted.lastAnyMonitorAtMs) || 0);
      lastFallbackAtMs = Math.max(0, Number(persisted.lastFallbackAtMs) || 0);
      last429AtMs = Math.max(0, Number(persisted.last429AtMs) || 0);
      pruneOldData(nowMs);
    } catch {
      // 忽略损坏的持久化状态，自动重建
    }
  }

  function pruneOldData(nowMs, activeSourceKeys = null) {
    const minMinuteKey = Math.floor((nowMs - SM_RETENTION_MS) / 60_000);
    for (const k of Object.keys(minuteBuckets)) {
      if (Number(k) < minMinuteKey) {
        delete minuteBuckets[k];
      }
    }
    const minEventMs = nowMs - SM_RETENTION_MS;
    if (activeSourceKeys instanceof Set && fileStates.size > activeSourceKeys.size) {
      for (const [k, fState] of fileStates.entries()) {
        if (activeSourceKeys.has(k)) continue;
        const mtimeMs = Number(fState?.mtimeMs) || 0;
        if (mtimeMs > 0 && mtimeMs < minEventMs) {
          fileStates.delete(k);
        }
      }
    }
    if (recentHeavyEvents.length > 0) {
      let dropIdx = 0;
      while (dropIdx < recentHeavyEvents.length && recentHeavyEvents[dropIdx].tsMs < minEventMs) {
        dropIdx += 1;
      }
      if (dropIdx > 0) recentHeavyEvents.splice(0, dropIdx);
      if (recentHeavyEvents.length > SM_MAX_RECENT_HEAVY_EVENTS) {
        recentHeavyEvents.splice(0, recentHeavyEvents.length - SM_MAX_RECENT_HEAVY_EVENTS);
      }
    }
    if (recentReviewEvents.length > 0) {
      let dropIdx = 0;
      while (dropIdx < recentReviewEvents.length && recentReviewEvents[dropIdx].tsMs < minEventMs) {
        dropIdx += 1;
      }
      if (dropIdx > 0) recentReviewEvents.splice(0, dropIdx);
      if (recentReviewEvents.length > SM_MAX_RECENT_REVIEW_EVENTS) {
        recentReviewEvents.splice(0, recentReviewEvents.length - SM_MAX_RECENT_REVIEW_EVENTS);
      }
    }
  }

  function getOrCreateMinuteBucket(tsMs) {
    const key = String(Math.floor(tsMs / 60_000));
    let b = minuteBuckets[key];
    if (!b) {
      b = smCreateEmptyMinuteBucket();
      minuteBuckets[key] = b;
    }
    return b;
  }

  function recordHeavyEvent(ev) {
    const n = recentHeavyEvents.length;
    for (let i = n - 1; i >= Math.max(0, n - 8); i -= 1) {
      const prev = recentHeavyEvents[i];
      if (
        Math.abs(prev.tsMs - ev.tsMs) <= 5 &&
        prev.name === ev.name &&
        prev.trajChars === ev.trajChars
      ) {
        return false;
      }
    }
    recentHeavyEvents.push(ev);
    if (recentHeavyEvents.length > 1 && ev.tsMs < recentHeavyEvents[recentHeavyEvents.length - 2].tsMs) {
      recentHeavyEvents.sort((a, b) => a.tsMs - b.tsMs);
    }
    if (recentHeavyEvents.length > SM_MAX_RECENT_HEAVY_EVENTS) {
      recentHeavyEvents.splice(0, recentHeavyEvents.length - SM_MAX_RECENT_HEAVY_EVENTS);
    }
    if (ev.tsMs > lastHeavyEventAtMs) lastHeavyEventAtMs = ev.tsMs;
    return true;
  }

  function recordReviewEvent(ev) {
    const clean = smSanitizeReviewEvent(ev);
    if (!clean) return false;
    const n = recentReviewEvents.length;
    // 在有序尾部及近邻窗口去重（兼容回填时乱序插入或补齐 triggerRule / severity / reason）
    let lo = 0;
    let hi = n - 1;
    let scanIdx = n;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (recentReviewEvents[mid].tsMs >= clean.tsMs - 5) {
        scanIdx = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    for (let i = scanIdx; i < n; i += 1) {
      const prev = recentReviewEvents[i];
      if (prev.tsMs > clean.tsMs + 5) break;
      if (prev.tier === clean.tier && prev.trajChars === clean.trajChars) {
        let enriched = false;
        if (!prev.triggerRule && clean.triggerRule) {
          prev.triggerRule = clean.triggerRule;
          enriched = true;
        }
        if (!prev.model && clean.model) {
          prev.model = clean.model;
          enriched = true;
        }
        if (!prev.monitorName && clean.monitorName) {
          prev.monitorName = clean.monitorName;
          enriched = true;
        }
        if (clean.respChars > (prev.respChars || 0)) {
          prev.respChars = clean.respChars;
          enriched = true;
        }
        if (!prev.fallback && clean.fallback) {
          prev.fallback = true;
          enriched = true;
        }
        if (!prev.has429 && clean.has429) {
          prev.has429 = true;
          enriched = true;
        }
        if (!prev.failed && clean.failed) {
          prev.failed = true;
          enriched = true;
        }
        if (clean.severity > (prev.severity || 0)) {
          prev.severity = clean.severity;
          enriched = true;
        }
        if (clean.confidence > (prev.confidence || 0)) {
          prev.confidence = clean.confidence;
          enriched = true;
        }
        if (clean.reason && (!prev.reason || clean.reason.length > prev.reason.length)) {
          prev.reason = clean.reason;
          enriched = true;
        }
        return enriched;
      }
    }
    recentReviewEvents.push(clean);
    if (
      recentReviewEvents.length > 1 &&
      clean.tsMs < recentReviewEvents[recentReviewEvents.length - 2].tsMs
    ) {
      recentReviewEvents.sort((a, b) => a.tsMs - b.tsMs);
    }
    if (recentReviewEvents.length > SM_MAX_RECENT_REVIEW_EVENTS) {
      recentReviewEvents.splice(0, recentReviewEvents.length - SM_MAX_RECENT_REVIEW_EVENTS);
    }
    return true;
  }

  function attachRunnerFinishReason(tier, tsMs, triggered, durMs, reason, isFailed) {
    const n = recentReviewEvents.length;
    if (n === 0) return { matched: false, updated: false };
    let lo = 0;
    let hi = n - 1;
    let scanIdx = n;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (recentReviewEvents[mid].tsMs >= tsMs - 250) {
        scanIdx = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    let best = null;
    let bestScore = Infinity;
    for (let i = scanIdx; i < n; i += 1) {
      const ev = recentReviewEvents[i];
      if (ev.tsMs > tsMs + 250) break;
      if (ev.tier !== tier || ev.triggered !== triggered) continue;
      const dt = Math.abs(ev.tsMs - tsMs);
      const dDur =
        durMs > 0 && ev.durationMs > 0 ? Math.abs(ev.durationMs - durMs) * 0.25 : 0;
      const emptyBonus = ev.reason ? 500 : 0;
      const score = dt + dDur + emptyBonus;
      if (score < bestScore) {
        bestScore = score;
        best = ev;
      }
    }
    if (!best) return { matched: false, updated: false };
    let updated = false;
    if (reason && (!best.reason || reason.length > best.reason.length)) {
      best.reason = reason;
      updated = true;
    }
    if (isFailed && !best.failed) {
      best.failed = true;
      updated = true;
    }
    return { matched: true, updated };
  }






  function serializeState(nowMs) {
    const serializedFiles = {};
    for (const [k, f] of fileStates.entries()) {
      serializedFiles[k] = {
        // Persist only complete records. A restarted scanner re-reads the pending bytes.
        offset: f.completedOffset,
        size: f.size,
        mtimeMs: f.mtimeMs,
      };
    }
    return {
      version: SM_STATE_SCHEMA_VERSION,
      reviewEventsSchema: SM_REVIEW_EVENTS_SCHEMA,
      modelBreakdownSchema: SM_MODEL_BREAKDOWN_SCHEMA,
      savedAt: new Date(nowMs).toISOString(),
      files: serializedFiles,
      discoveredModelAliases,
      minuteBuckets,
      recentHeavyEvents,
      recentReviewEvents,
      lastHeavyEventAtMs,
      lastAnyMonitorAtMs,
      lastFallbackAtMs,
      last429AtMs,
    };
  }

  function persistNow(nowMs) {
    if (typeof saveState !== 'function') return false;
    persistTimer.clear();
    lastPersistMs = nowMs;
    dirty = false;
    dirtyUrgent = false;
    try {
      saveState(serializeState(nowMs));
      return true;
    } catch {
      // 持久化失败不影响运行期主流程
      return false;
    }
  }

  function persistIfNeeded(urgent, nowMs) {
    if (typeof saveState !== 'function') return;
    dirty = true;
    if (urgent) dirtyUrgent = true;
    const minInterval = dirtyUrgent ? urgentPersistMs : normalPersistMs;
    if (lastPersistMs > 0 && minInterval > 0) {
      const elapsed = nowMs - lastPersistMs;
      if (elapsed >= 0 && elapsed < minInterval) {
        persistTimer.schedule(minInterval - elapsed);
        return;
      }
    }
    persistNow(nowMs);
  }

  function flush(nowMs = Date.now()) {
    if (!dirty) {
      persistTimer.clear();
      return false;
    }
    return persistNow(nowMs);
  }

  function buildSnapshot(nowMs, sourceCount) {
    const w5h = summarizeSafetyMonitorWindow(
      minuteBuckets,
      recentHeavyEvents,
      nowMs - SM_FIVE_HOURS_MS,
      nowMs,
      discoveredModelAliases
    );
    const w24h = summarizeSafetyMonitorWindow(
      minuteBuckets,
      recentHeavyEvents,
      nowMs - SM_DAY_MS,
      nowMs,
      discoveredModelAliases
    );
    const w7d = summarizeSafetyMonitorWindow(
      minuteBuckets,
      recentHeavyEvents,
      nowMs - SM_RETENTION_MS,
      nowMs,
      discoveredModelAliases
    );
    const w15m = summarizeSafetyMonitorWindow(
      minuteBuckets,
      recentHeavyEvents,
      nowMs - 15 * 60 * 1000,
      nowMs,
      discoveredModelAliases
    );

    const has429Fallback =
      w5h.fallbackCount > 0 || (w5h.rateLimit429Count > 0 && w5h.heavyCalls > 0);
    const hasHeavyBurst =
      w15m.heavyCalls >= SM_HEAVY_BURST_15M_COUNT &&
      w15m.heavyTrajChars / Math.max(1, w15m.heavyCalls) >= SM_HEAVY_LARGE_TRAJ_CHARS;
    const nearFlashLiteLimit = w5h.flashLiteCalls >= SM_FLASH_LITE_5H_WARN_THRESHOLD;

    return {
      scannedAtMs: nowMs,
      hasActiveSources: sourceCount > 0,
      sourceCount,
      window5h: w5h,
      window24h: w24h,
      window7d: w7d,
      lastHeavyEventAtMs: lastHeavyEventAtMs || null,
      lastAnyMonitorAtMs: lastAnyMonitorAtMs || null,
      lastFallbackAtMs: lastFallbackAtMs || null,
      last429AtMs: last429AtMs || null,
      alerts: {
        has429Fallback,
        hasHeavyBurst,
        nearFlashLiteLimit,
      },
      // 供 quota/reservation-tracker.mjs 与步序安全审查关联复用（只读引用，不在热路径深拷贝）
      recentHeavyEvents,
      recentReviewEvents,
      minuteBuckets,
      discoveredModelAliases,
    };
  }

  function refresh({ nowMs = Date.now(), force = false, accountScope = '' } = {}) {
    ensureHydrated(nowMs);
    const normalizedAccount = String(accountScope || '').trim().toLowerCase().slice(0, 120);
    const activeAccount =
      normalizedAccount &&
      normalizedAccount !== '__proto__' &&
      normalizedAccount !== 'constructor' &&
      normalizedAccount !== 'prototype'
        ? normalizedAccount
        : '';
    const accountSwitched = Boolean(activeAccount && lastScanAccount && activeAccount !== lastScanAccount);
    if (
      !force &&
      !accountSwitched &&
      cachedSnapshot &&
      lastScanMs > 0 &&
      nowMs >= lastScanMs &&
      nowMs - lastScanMs < scanMinIntervalMs
    ) {
      return cachedSnapshot;
    }

    lastScanMs = nowMs;
    if (activeAccount) lastScanAccount = activeAccount;
    const shouldRediscover =
      force ||
      !Array.isArray(cachedSources) ||
      scanMinIntervalMs === 0 ||
      nowMs - lastDiscoverMs >= 30_000;
    if (shouldRediscover) {
      cachedSources = discoverFn({ nowMs }) || [];
      lastDiscoverMs = nowMs;
    }
    const sources = cachedSources;
    const stats = { mutated: false, urgent: false };
    if (needsAliasCleanupPersist) {
      needsAliasCleanupPersist = false;
      stats.mutated = true;
    }
    let activeSources = 0;
    if (needsReviewEventsBackfill || needsModelBackfill) {
      const doModels = needsModelBackfill;
      needsReviewEventsBackfill = false;
      needsModelBackfill = false;
      const backfillModelsByMin = doModels ? Object.create(null) : null;
      for (let i = 0; i < sources.length; i += 1) {
        scanSingleFile(sources[i], nowMs, stats, { eventsOnly: true, backfillModelsByMin });
      }
      if (backfillModelsByMin) {
        for (const [minKey, modelsMap] of Object.entries(backfillModelsByMin)) {
          if (minuteBuckets[minKey]) {
            minuteBuckets[minKey].m = modelsMap;
          }
        }
      }
      stats.mutated = true;
    }
    const activeSourceKeys = new Set();
    for (let i = 0; i < sources.length; i += 1) {
      if (sources[i]?.key) activeSourceKeys.add(sources[i].key);
      if (scanSingleFile(sources[i], nowMs, stats, { activeAccount })) {
        activeSources += 1;
      }
    }
    pruneOldData(nowMs, activeSourceKeys);
    if (stats.mutated) {
      persistIfNeeded(stats.urgent, nowMs);
    } else if (dirty) {
      persistIfNeeded(false, nowMs);
    }
    cachedSnapshot = buildSnapshot(nowMs, activeSources);
    return cachedSnapshot;
  }

  function reset() {
    fileStates.clear();
    minuteBuckets = Object.create(null);
    discoveredModelAliases = Object.create(null);
    recentHeavyEvents = [];
    recentReviewEvents = [];
    needsReviewEventsBackfill = false;
    needsModelBackfill = false;
    needsAliasCleanupPersist = false;
    lastHeavyEventAtMs = 0;
    lastAnyMonitorAtMs = 0;
    lastFallbackAtMs = 0;
    last429AtMs = 0;
    lastScanMs = 0;
    lastScanAccount = '';
    lastDiscoverMs = 0;
    cachedSources = null;
    persistTimer.clear();
    lastPersistMs = 0;
    dirty = false;
    dirtyUrgent = false;
    cachedSnapshot = null;
    hydrated = true;
  }

  return {
    refresh,
    flush,
    reset,
    summarizeWindow: (sinceMs, untilMs) =>
      summarizeSafetyMonitorWindow(
        minuteBuckets,
        recentHeavyEvents,
        sinceMs,
        untilMs,
        discoveredModelAliases
      ),
    _getState: () => serializeState(Date.now()),
  };
}

function smIsTestRuntime() {
  return (
    lsRuntimeEndpoint?.addr === 'test.invalid' ||
    String(process?.env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid'
  );
}

const defaultSafetyMonitorScanner = createSafetyMonitorScanner({
  loadState: () => {
    if (smIsTestRuntime()) return null;
    return loadJson(SAFETY_MONITOR_STATE_FILE, null);
  },
  saveState: (payload) => {
    if (smIsTestRuntime()) return;
    saveJson(SAFETY_MONITOR_STATE_FILE, payload, { indent: 0 });
  },
  discoverSources: (opts) => {
    if (smIsTestRuntime()) return [];
    return discoverSafetyMonitorLogSources(opts);
  },
  enableTrailingTimer: true,
});

/**
 * 刷新并返回本地后台安全审查日志快照（节流 + 增量读；测试环境下自动返回空快照）。
 */
export function refreshSafetyMonitorTelemetry(opts = {}) {
  return defaultSafetyMonitorScanner.refresh(opts);
}

/**
 * 在退出或热重载前强制将待落盘的安全审查状态刷入磁盘。
 */
export function flushSafetyMonitorStateNow(nowMs = Date.now()) {
  return defaultSafetyMonitorScanner.flush(nowMs);
}

/**
 * 清空默认安全审查扫描器内存态（供测试隔离使用）。
 */
export function resetSafetyMonitorState() {
  defaultSafetyMonitorScanner.reset();
}
