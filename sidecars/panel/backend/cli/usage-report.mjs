/**
 * @fileoverview 纯函数多源 CLI 历史会话与用量统计聚合引擎 (`usage-report.mjs`)。
 *
 * 复用 `backend/pricing/model-pricing.mjs`、`backend/metrics/measurement.mjs`、
 * `backend/usage/calculation.mjs` 与 `shared/workspace-uri.mjs`，确保命令行、
 * Hook 与桌面面板在 Token、缓存、TPS、TTFT、分阶段定价与时间窗边界上保持 1:1 口径一致。
 */

import { normalizeWorkspaceBucket } from '../../shared/workspace-uri.mjs';

import {
  MEASUREMENT_VERSION,
  accumulateSpeed,
  createSpeedAccumulator,
  finishSpeed,
  parseIsoMs,
  speedMetric,
  summarizeSpeed,
  summarizeTtft,
} from '../metrics/measurement.mjs';
import {
  computeStepCost,
  createStepModelResolver,
  resolvePricingAt,
} from '../pricing/model-pricing.mjs';
import { normalizeFullSettings } from '../settings/schema.mjs';
import {
  getStartOfLocalDayMs,
  getStartOfLocalOffsetDaysMs,
  resolvePrimaryShortName,
  resolveTimeWindow,
} from '../usage/calculation.mjs';
import {
  computeSessionContextMetrics,
  resolveSnapshotQuotaTimestampMs,
} from './terminal.mjs';
import {
  loadCliUsageDataset,
  normalizeCliUsageAppSourceKey,
  normalizeCliUsageSourceFilter,
} from './usage-dataset.mjs';

const CLI_USAGE_SNAPSHOT_QUOTA_TTL_MS = 6 * 3600 * 1000;

function cliUsageSafeNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 计算本地日历日 00:00:00.000 毫秒时间戳（自然日边界，不受夏令时 23h/25h 偏移影响）。
 *
 * @param {number} nowMs
 * @returns {number}
 */
export function getLocalDayStartMs(nowMs) {
  return getStartOfLocalDayMs(nowMs);
}

/**
 * 计算本地日历日前推 `offsetDays` 天的 00:00:00.000 毫秒时间戳（与 `usage/calculation.mjs` 口径 1:1 一致）。
 *
 * @param {number} nowMs
 * @param {number} offsetDays
 * @returns {number}
 */
export function getLocalOffsetDayStartMs(nowMs, offsetDays) {
  return getStartOfLocalOffsetDaysMs(nowMs, offsetDays);
}

/**
 * 将时间戳格式化为本地日历日期键 `YYYY-MM-DD`。
 *
 * @param {number} tsMs
 * @returns {string}
 */
export function toLocalDayKey(tsMs) {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 解析时间窗起止毫秒边界（直接复用 `usage/calculation.mjs` 窗口规则）。
 *
 * @param {string} [rangeKey='7d']
 * @param {number} [nowMs=Date.now()]
 * @returns {{ key: string, startMs: number, endMs: number }}
 */
export function resolveCliTimeWindow(rangeKey = '7d', nowMs = Date.now()) {
  const key = String(rangeKey || '7d').trim().toLowerCase();
  const allowed =
    key === 'today' ||
    key === '5h' ||
    key === '24h' ||
    key === '7d' ||
    key === '14d' ||
    key === '30d'
      ? key
      : 'all';
  const win = resolveTimeWindow(allowed, 0, 0, nowMs);
  return { key: win.key, startMs: win.startMs, endMs: win.endMs };
}

function cliUsageResolveWorkspaceName(rawUri) {
  const norm = normalizeWorkspaceBucket(rawUri);
  if (!norm) return { workspaceKey: '', workspaceName: '', workspacePath: '' };
  return {
    workspaceKey: norm.workspaceKey,
    workspaceName: norm.label,
    workspacePath: norm.workspacePath,
  };
}

function cliUsageCreateWindowBucket() {
  return {
    calls: 0,
    sessionsSet: new Set(),
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    responseTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    savedCostUsd: 0,
    unpricedCalls: 0,
  };
}

function cliUsageAccumulateBucket(bucket, u, groupCid) {
  bucket.calls += 1;
  if (groupCid) bucket.sessionsSet.add(groupCid);
  bucket.inputTokens += u.inTok;
  bucket.cacheReadTokens += u.cacheTok;
  bucket.outputTokens += u.outTok;
  bucket.thinkingTokens += u.thinkTok;
  bucket.responseTokens += u.respTok;
  bucket.totalTokens += u.totalTok;
  bucket.costUsd += u.costUsd;
  bucket.savedCostUsd += u.savedCostUsd;
  bucket.unpricedCalls += u.unpriced;
}

function cliUsageFinalizeWindowBucket(bucket) {
  const promptTokens = bucket.inputTokens + bucket.cacheReadTokens;
  return {
    calls: bucket.calls,
    sessions: bucket.sessionsSet.size,
    inputTokens: bucket.inputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    outputTokens: bucket.outputTokens,
    thinkingTokens: bucket.thinkingTokens,
    responseTokens: bucket.responseTokens,
    totalTokens: bucket.totalTokens,
    cacheHitPct:
      promptTokens > 0 ? +((bucket.cacheReadTokens / promptTokens) * 100).toFixed(1) : null,
    costUsd: +bucket.costUsd.toFixed(4),
    savedCostUsd: +bucket.savedCostUsd.toFixed(4),
    unpricedCalls: bucket.unpricedCalls,
  };
}

function projectCliUsageReportSettings(settings) {
  const effectiveSettings = settings ? normalizeFullSettings(settings) : normalizeFullSettings({});
  return {
    language: effectiveSettings.language,
    displayCurrency: effectiveSettings.displayCurrency,
    tokenUnitMode: effectiveSettings.tokenUnitMode,
    quotaDisplayMode: effectiveSettings.quotaDisplayMode,
    enableCliUsageHook: effectiveSettings.enableCliUsageHook === true,
  };
}

function cliUsageNormalizeQuotaPools(snapshot, nowMs) {
  const rawQuotas = snapshot?.quotas;
  if (!rawQuotas || typeof rawQuotas !== 'object') return null;
  const rawPools = Array.isArray(rawQuotas.pools) ? rawQuotas.pools : [];
  const updatedAtMs = resolveSnapshotQuotaTimestampMs(snapshot);
  const ageMs = updatedAtMs === null ? null : Math.max(0, nowMs - updatedAtMs);
  const isStale =
    rawQuotas.meta?.isStale === true ||
    rawQuotas.meta?.refreshFailed === true ||
    (ageMs !== null && ageMs > CLI_USAGE_SNAPSHOT_QUOTA_TTL_MS);

  const pools = rawPools
    .filter((p) => p && typeof p === 'object')
    .map((p) => {
      const rem5h =
        p.remainingPct != null && Number.isFinite(Number(p.remainingPct))
          ? Math.max(0, Math.min(100, Math.round(Number(p.remainingPct))))
          : null;
      const rawWk = p.weeklyRemainingPct ?? p.remainingWeeklyPct;
      const remWk =
        rawWk != null && Number.isFinite(Number(rawWk))
          ? Math.max(0, Math.min(100, Math.round(Number(rawWk))))
          : null;
      const reset5hMs = parseIsoMs(p.resetTime || p.reset5h);
      const resetWkMs = parseIsoMs(p.weeklyResetTime || p.resetWeekly);
      return {
        poolKey: String(p.poolKey || p.poolLabel || p.family || '').trim(),
        family: String(p.family || p.poolKey || '').trim(),
        remaining5hPct: rem5h,
        remainingWeeklyPct: remWk,
        reset5hMs: reset5hMs > 0 ? reset5hMs : null,
        resetWeeklyMs: resetWkMs > 0 ? resetWkMs : null,
      };
    })
    .filter((p) => p.poolKey && (p.remaining5hPct !== null || p.remainingWeeklyPct !== null));

  if (pools.length === 0) return null;
  return {
    updatedAtMs,
    ageMs,
    isStale,
    pools,
  };
}

function cliUsageExtractValidStepTtftSec(st) {
  if (!st || st.isCompactionStep || st.isImageGenStep || st.isFailedAttemptStep || !st.isComplete) {
    return null;
  }
  if (st.measurementVersion !== MEASUREMENT_VERSION) return null;
  const raw = st.nativeTtftSec;
  if (raw === null || raw === undefined) return null;
  const val = Number(raw);
  if (!Number.isFinite(val) || val < 0) return null;
  const dur = Number(st.totalDurationSec);
  if (Number.isFinite(dur) && val > dur + 0.01) return null;
  return val;
}

/**
 * 纯函数聚合多源会话数据集，生成完整的结构化 CLI 报表对象（供终端渲染、Hook 输出与 `--json` 共用）。
 *
 * @param {{
 *   entries: object[],
 *   settings?: object,
 *   fxStatus?: object|null,
 *   snapshot?: object|null,
 *   targetConversationId?: string,
 *   sessionLabelMode?: 'current'|'selected'|'recent'|'',
 *   nowMs?: number,
 *   view?: string,
 *   range?: string,
 *   source?: string,
 *   search?: string,
 *   limit?: number|null,
 *   includeDeleted?: boolean,
 *   diagnostics?: object,
 * }} params
 */
export function buildCliUsageReport({
  entries = [],
  settings = null,
  fxStatus = null,
  snapshot = null,
  targetConversationId = '',
  sessionLabelMode = '',
  nowMs = Date.now(),
  view = 'overview',
  range = '7d',
  source = 'all',
  search = '',
  limit = null,
  includeDeleted = false,
  diagnostics = null,
} = {}) {
  const sourceFilter = normalizeCliUsageSourceFilter(source);
  const searchLower = String(search || '').trim().toLowerCase();
  const resolveStepModel = createStepModelResolver(new Map());

  const todayWin = resolveCliTimeWindow('today', nowMs);
  const week7Win = resolveCliTimeWindow('7d', nowMs);
  const month30Win = resolveCliTimeWindow('30d', nowMs);
  const selectedWin = resolveCliTimeWindow(range, nowMs);

  const windowBuckets = {
    today: cliUsageCreateWindowBucket(),
    '7d': cliUsageCreateWindowBucket(),
    '30d': cliUsageCreateWindowBucket(),
    all: cliUsageCreateWindowBucket(),
    selected: cliUsageCreateWindowBucket(),
  };

  // 构建严格本地日历对齐的 14 天桶（免疫夏令时偏移）
  const daily14 = [];
  const daily14ByKey = new Map();
  for (let offset = 13; offset >= 0; offset -= 1) {
    const startMs = getLocalOffsetDayStartMs(nowMs, offset);
    const key = toLocalDayKey(startMs);
    const item = { date: key, calls: 0, totalTokens: 0, costUsd: 0 };
    daily14.push(item);
    daily14ByKey.set(key, item);
  }
  const daily14StartMs = getLocalOffsetDayStartMs(nowMs, 13);

  const perModelMap = new Map();
  const perSourceMap = new Map();
  const perWorkspaceMap = new Map();
  const groupSessionsMap = new Map();

  // 先建立按根会话 ID 归并的元数据查找表，支持多级子代理 / 旁路提问安全追溯至根会话
  const entryByLower = new Map();
  for (const entry of entries) {
    const cid = String(entry?.cascadeId || '').trim().toLowerCase();
    if (cid) entryByLower.set(cid, entry);
  }
  const resolveRootGroupCid = (cidLower) => {
    let cur = cidLower;
    const visited = new Set([cur]);
    while (visited.size < 8) {
      const node = entryByLower.get(cur);
      const next = String(node?.rootConversationId || node?.parentConversationId || '')
        .trim()
        .toLowerCase();
      if (!next || visited.has(next)) break;
      visited.add(next);
      cur = next;
    }
    return cur;
  };

  for (const entry of entries) {
    const cidLower = String(entry?.cascadeId || '').trim().toLowerCase();
    if (!cidLower) continue;
    const groupCid = resolveRootGroupCid(cidLower);
    const isSubagent = groupCid !== cidLower;
    const rootMeta = entryByLower.get(groupCid) || entry;
    const appSource = normalizeCliUsageAppSourceKey(rootMeta?.appSource || entry.appSource);
    const workspaceInfo = cliUsageResolveWorkspaceName(
      rootMeta?.workspaceUri || entry.workspaceUri || ''
    );
    const title = String(rootMeta?.title || entry.title || '').trim();
    const isArchived = Boolean(rootMeta?.archived ?? entry.archived);

    let group = groupSessionsMap.get(groupCid);
    if (!group) {
      group = {
        cascadeId: groupCid,
        title,
        appSource,
        workspaceName: workspaceInfo.workspaceName,
        workspacePath: workspaceInfo.workspacePath,
        archived: isArchived,
        subagentIds: new Set(),
        lastModifiedMs: Math.max(
          Number(rootMeta?.lastModifiedMs || 0),
          Number(entry.lastModifiedMs || 0)
        ),
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        savedCostUsd: 0,
        unpricedCalls: 0,
        anomalyCount: 0,
        latestAnomaly: null,
        modelCounts: new Map(),
        allSteps: [],
        mainSteps: [],
        selectedWindowMatched: false,
      };
      groupSessionsMap.set(groupCid, group);
    }
    if (isSubagent) {
      group.subagentIds.add(cidLower);
    }
    if (!group.title && title) group.title = title;
    if (!group.workspaceName && workspaceInfo.workspaceName) {
      group.workspaceName = workspaceInfo.workspaceName;
      group.workspacePath = workspaceInfo.workspacePath;
    }
    if (!isArchived) group.archived = false;
    if (Number(entry.lastModifiedMs || 0) > group.lastModifiedMs) {
      group.lastModifiedMs = Number(entry.lastModifiedMs || 0);
    }

    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    const sourceMatches = sourceFilter === 'all' || appSource === sourceFilter;

    for (let i = 0; i < steps.length; i += 1) {
      const st = steps[i];
      if (!st || typeof st !== 'object') continue;
      if (st.anomaly && Number(st.anomaly.count) > 0) {
        group.anomalyCount += Number(st.anomaly.count);
      }
      if (st.isFailedAttemptStep) {
        continue;
      }

      const mInfo = resolveStepModel(st);
      const modelLabel = String(
        mInfo?.baseLabel || mInfo?.label || st.modelDisplayName || st.responseModel || 'Unknown'
      ).trim();
      const shortModel = String(mInfo?.shortName || modelLabel).trim();

      const inTok = cliUsageSafeNonNegInt(st.inputTokens);
      const cacheTok = cliUsageSafeNonNegInt(st.cacheReadTokens);
      const outTok = cliUsageSafeNonNegInt(st.outputTokens);
      const thinkTok = cliUsageSafeNonNegInt(st.thinkingTokens);
      const respTok =
        st.responseTokens !== undefined && st.responseTokens !== null
          ? cliUsageSafeNonNegInt(st.responseTokens)
          : Math.max(0, outTok - thinkTok);
      const totalTok = inTok + cacheTok + outTok;

      const rawStepCost = computeStepCost(st, mInfo?.pricing || null);
      const stepCostUsd = Number.isFinite(rawStepCost) ? rawStepCost : 0;
      const unpriced = rawStepCost === null ? 1 : 0;
      const effectivePricing =
        mInfo?.pricing &&
        Array.isArray(mInfo.pricing.phases) &&
        mInfo.pricing.phases.length > 0 &&
        Number(st.createdAtMs) > 0
          ? resolvePricingAt(mInfo.pricing, Number(st.createdAtMs))
          : mInfo?.pricing || null;
      const savedCostUsd = effectivePricing
        ? (cacheTok / 1_000_000) * Math.max(0, effectivePricing.input - effectivePricing.cache)
        : 0;
      const tMs = Number(st.createdAtMs || 0);

      const u = {
        inTok,
        cacheTok,
        outTok,
        thinkTok,
        respTok,
        totalTok,
        costUsd: stepCostUsd,
        savedCostUsd,
        unpriced,
      };

      // 会话级累加
      group.calls += 1;
      group.inputTokens += inTok;
      group.cacheReadTokens += cacheTok;
      group.outputTokens += outTok;
      group.thinkingTokens += thinkTok;
      group.responseTokens += respTok;
      group.totalTokens += totalTok;
      group.costUsd += stepCostUsd;
      group.savedCostUsd += savedCostUsd;
      group.unpricedCalls += unpriced;
      if (tMs > group.lastModifiedMs) group.lastModifiedMs = tMs;
      group.modelCounts.set(shortModel, (group.modelCounts.get(shortModel) || 0) + 1);

      const enrichedStep = {
        ...st,
        _resolvedModel: shortModel,
        _resolvedCostUsd: rawStepCost,
        _isSubagentStep: isSubagent,
      };
      group.allSteps.push(enrichedStep);
      if (!isSubagent) {
        group.mainSteps.push(enrichedStep);
      }

      if (!sourceMatches) continue;

      // 多时间窗全局累加（含 archived 历史账本记录，与桌面端消费统计口径 1:1 对齐）
      cliUsageAccumulateBucket(windowBuckets.all, u, groupCid);
      if (tMs >= todayWin.startMs && tMs <= todayWin.endMs) {
        cliUsageAccumulateBucket(windowBuckets.today, u, groupCid);
      }
      if (tMs >= week7Win.startMs && tMs <= week7Win.endMs) {
        cliUsageAccumulateBucket(windowBuckets['7d'], u, groupCid);
      }
      if (tMs >= month30Win.startMs && tMs <= month30Win.endMs) {
        cliUsageAccumulateBucket(windowBuckets['30d'], u, groupCid);
      }
      if (tMs >= daily14StartMs && tMs <= nowMs) {
        const dayBucket = daily14ByKey.get(toLocalDayKey(tMs));
        if (dayBucket) {
          dayBucket.calls += 1;
          dayBucket.totalTokens += totalTok;
          dayBucket.costUsd += stepCostUsd;
        }
      }

      const inSelectedWindow =
        selectedWin.key === 'all' || (tMs >= selectedWin.startMs && tMs <= selectedWin.endMs);
      if (inSelectedWindow) {
        group.selectedWindowMatched = true;
        cliUsageAccumulateBucket(windowBuckets.selected, u, groupCid);

        // 按模型聚合（选中时间窗内全部模型，与桌面端 calculation.mjs 保持主短名频次一致）
        let mAgg = perModelMap.get(modelLabel);
        if (!mAgg) {
          mAgg = {
            label: modelLabel,
            shortName: shortModel,
            shortNameCounts: new Map(),
            calls: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            responseTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            unpricedCalls: 0,
            speedAcc: createSpeedAccumulator(),
            ttftSumSec: 0,
            ttftCount: 0,
          };
          perModelMap.set(modelLabel, mAgg);
        }
        if (shortModel) {
          mAgg.shortNameCounts.set(shortModel, (mAgg.shortNameCounts.get(shortModel) || 0) + 1);
        }
        mAgg.calls += 1;
        mAgg.inputTokens += inTok;
        mAgg.cacheReadTokens += cacheTok;
        mAgg.outputTokens += outTok;
        mAgg.thinkingTokens += thinkTok;
        mAgg.responseTokens += respTok;
        mAgg.totalTokens += totalTok;
        mAgg.costUsd += stepCostUsd;
        mAgg.unpricedCalls += unpriced;
        accumulateSpeed(mAgg.speedAcc, st);
        const validTtftSec = cliUsageExtractValidStepTtftSec(st);
        if (validTtftSec !== null) {
          mAgg.ttftSumSec += validTtftSec;
          mAgg.ttftCount += 1;
        }

        // 按客户端来源聚合
        let srcAgg = perSourceMap.get(appSource);
        if (!srcAgg) {
          srcAgg = {
            source: appSource,
            calls: 0,
            unpricedCalls: 0,
            sessionsSet: new Set(),
            totalTokens: 0,
            costUsd: 0,
          };
          perSourceMap.set(appSource, srcAgg);
        }
        srcAgg.calls += 1;
        srcAgg.unpricedCalls += unpriced;
        srcAgg.sessionsSet.add(groupCid);
        srcAgg.totalTokens += totalTok;
        srcAgg.costUsd += stepCostUsd;

        // 按项目工作区聚合
        if (workspaceInfo.workspaceKey) {
          let wsAgg = perWorkspaceMap.get(workspaceInfo.workspaceKey);
          if (!wsAgg) {
            wsAgg = {
              workspaceName: workspaceInfo.workspaceName,
              workspacePath: workspaceInfo.workspacePath,
              calls: 0,
              unpricedCalls: 0,
              sessionsSet: new Set(),
              totalTokens: 0,
              costUsd: 0,
            };
            perWorkspaceMap.set(workspaceInfo.workspaceKey, wsAgg);
          }
          wsAgg.calls += 1;
          wsAgg.unpricedCalls += unpriced;
          wsAgg.sessionsSet.add(groupCid);
          wsAgg.totalTokens += totalTok;
          wsAgg.costUsd += stepCostUsd;
        }
      }
    }
  }

  for (const d of daily14) {
    d.costUsd = +d.costUsd.toFixed(4);
  }

  // 计算全部模型的真实分母（修复只按 Top 4 求和导致份额虚高凑 100% 的问题）
  let allModelsTotalTokens = 0;
  let allModelsTotalCost = 0;
  for (const m of perModelMap.values()) {
    allModelsTotalTokens += m.totalTokens;
    allModelsTotalCost += m.costUsd;
  }

  const models = Array.from(perModelMap.values())
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .map((m) => {
      const promptTokens = m.inputTokens + m.cacheReadTokens;
      const finishedSpd = finishSpeed(m.speedAcc);
      return {
        label: m.label,
        shortName: resolvePrimaryShortName(m.shortNameCounts, m.shortName),
        calls: m.calls,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        outputTokens: m.outputTokens,
        thinkingTokens: m.thinkingTokens,
        responseTokens: m.responseTokens,
        totalTokens: m.totalTokens,
        cacheHitPct:
          promptTokens > 0 ? +((m.cacheReadTokens / promptTokens) * 100).toFixed(1) : null,
        avgTps:
          finishedSpd?.avgTokPerSec != null ? +finishedSpd.avgTokPerSec.toFixed(1) : null,
        avgTtftSec: m.ttftCount > 0 ? +(m.ttftSumSec / m.ttftCount).toFixed(2) : null,
        costUsd: +m.costUsd.toFixed(4),
        unpricedCalls: m.unpricedCalls,
        tokenSharePct:
          allModelsTotalTokens > 0
            ? +((m.totalTokens / allModelsTotalTokens) * 100).toFixed(1)
            : 0,
        costSharePct:
          allModelsTotalCost > 0 ? +((m.costUsd / allModelsTotalCost) * 100).toFixed(1) : 0,
      };
    });

  const sources = Array.from(perSourceMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls)
    .map((s) => ({
      source: s.source,
      calls: s.calls,
      unpricedCalls: s.unpricedCalls,
      sessions: s.sessionsSet.size,
      totalTokens: s.totalTokens,
      costUsd: +s.costUsd.toFixed(4),
    }));

  const workspaces = Array.from(perWorkspaceMap.values())
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
    .slice(0, 8)
    .map((w) => ({
      workspaceName: w.workspaceName,
      workspacePath: w.workspacePath,
      calls: w.calls,
      unpricedCalls: w.unpricedCalls,
      sessions: w.sessionsSet.size,
      totalTokens: w.totalTokens,
      costUsd: +w.costUsd.toFixed(4),
    }));

  // 定位当前或最近会话并构建会话摘要与最近步骤明细
  const targetLower = String(targetConversationId || '').trim().toLowerCase();
  const allGroups = Array.from(groupSessionsMap.values()).sort(
    (a, b) => b.lastModifiedMs - a.lastModifiedMs
  );

  let selectedGroup = targetLower ? groupSessionsMap.get(targetLower) || null : null;
  const isCurrentSession = Boolean(targetLower && selectedGroup);
  const resolvedLabelMode =
    sessionLabelMode === 'current' || sessionLabelMode === 'selected' || sessionLabelMode === 'recent'
      ? sessionLabelMode
      : isCurrentSession
        ? 'current'
        : 'recent';
  if (!selectedGroup && !targetLower) {
    const filteredForRecent = allGroups.filter(
      (g) => (includeDeleted || !g.archived) && (sourceFilter === 'all' || g.appSource === sourceFilter)
    );
    selectedGroup = filteredForRecent.find((g) => g.calls > 0) || null;
  }

  let session = null;
  if (selectedGroup) {
    const orderedSteps = [...selectedGroup.allSteps].sort(
      (a, b) =>
        Number(a.createdAtMs || 0) - Number(b.createdAtMs || 0) ||
        Number(a.stepIndex || 0) - Number(b.stepIndex || 0)
    );
    const contextSourceSteps =
      selectedGroup.mainSteps.length > 0
        ? [...selectedGroup.mainSteps].sort(
            (a, b) =>
              Number(a.createdAtMs || 0) - Number(b.createdAtMs || 0) ||
              Number(a.stepIndex || 0) - Number(b.stepIndex || 0)
          )
        : orderedSteps;

    let latestTps = null;
    let latestTtftSec = null;
    let primaryModel = '';
    let topModelCount = -1;
    for (const [mName, cnt] of selectedGroup.modelCounts.entries()) {
      if (cnt > topModelCount) {
        topModelCount = cnt;
        primaryModel = mName;
      }
    }

    for (const st of orderedSteps) {
      if (!st.isCompactionStep) {
        const sm = speedMetric(st);
        if (sm.value !== null && Number.isFinite(sm.value)) {
          latestTps = +sm.value.toFixed(1);
        }
        const validTtft = cliUsageExtractValidStepTtftSec(st);
        if (validTtft !== null) {
          latestTtftSec = +validTtft.toFixed(2);
        }
      }
    }

    const ctxMetrics = computeSessionContextMetrics(contextSourceSteps);
    const latestContextTokens = ctxMetrics.contextTokens;
    const latestLimitTokens = ctxMetrics.limitTokens;
    const usedPct = ctxMetrics.usedPct;

    const speedSum = summarizeSpeed(orderedSteps);
    const ttftSum = summarizeTtft(orderedSteps);
    const lastStep = orderedSteps[orderedSteps.length - 1] || null;
    const latestAnomaly =
      lastStep?.anomaly && Number(lastStep.anomaly.count) > 0
        ? {
            primaryKind: String(lastStep.anomaly.primaryKind || 'error'),
            count: Number(lastStep.anomaly.count),
            severity: lastStep.anomaly.severity === 'danger' ? 'danger' : 'warn',
          }
        : null;

    const promptAll = selectedGroup.inputTokens + selectedGroup.cacheReadTokens;

    const stepLimit = Math.max(1, Math.min(100, Number(limit) || 12));
    const recentSteps = orderedSteps.slice(-stepLimit).map((st, idx) => {
      const inTok = cliUsageSafeNonNegInt(st.inputTokens);
      const cacheTok = cliUsageSafeNonNegInt(st.cacheReadTokens);
      const outTok = cliUsageSafeNonNegInt(st.outputTokens);
      const pTok = inTok + cacheTok;
      const sm = speedMetric(st);
      const validTtft = cliUsageExtractValidStepTtftSec(st);
      return {
        index:
          st.stepIndex != null
            ? Number(st.stepIndex)
            : orderedSteps.length - Math.min(stepLimit, orderedSteps.length) + idx + 1,
        createdAtMs: Number(st.createdAtMs || 0),
        model: st._resolvedModel || 'Unknown',
        isSubagent: Boolean(st._isSubagentStep),
        isCompaction: Boolean(st.isCompactionStep),
        isReverted: Boolean(st.isReverted),
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        outputTokens: outTok,
        thinkingTokens: cliUsageSafeNonNegInt(st.thinkingTokens),
        cacheHitPct: pTok > 0 ? +((cacheTok / pTok) * 100).toFixed(1) : null,
        tps: sm.value !== null && Number.isFinite(sm.value) ? +sm.value.toFixed(1) : null,
        ttftSec: validTtft !== null ? +validTtft.toFixed(2) : null,
        costUsd:
          st._resolvedCostUsd !== null && Number.isFinite(st._resolvedCostUsd)
            ? +st._resolvedCostUsd.toFixed(4)
            : null,
        anomalyKind: st.anomaly?.primaryKind ? String(st.anomaly.primaryKind) : null,
      };
    });

    session = {
      cascadeId: selectedGroup.cascadeId,
      title: selectedGroup.title,
      appSource: selectedGroup.appSource,
      workspaceName: selectedGroup.workspaceName,
      model: primaryModel || '--',
      stepCount: selectedGroup.calls,
      subagentCount: selectedGroup.subagentIds.size,
      lastModifiedMs: selectedGroup.lastModifiedMs,
      inputTokens: selectedGroup.inputTokens,
      cacheReadTokens: selectedGroup.cacheReadTokens,
      outputTokens: selectedGroup.outputTokens,
      thinkingTokens: selectedGroup.thinkingTokens,
      responseTokens: selectedGroup.responseTokens,
      totalTokens: selectedGroup.totalTokens,
      cacheHitPct:
        promptAll > 0 ? +((selectedGroup.cacheReadTokens / promptAll) * 100).toFixed(1) : null,
      latestTps,
      avgTps: speedSum?.avgTokPerSec != null ? +speedSum.avgTokPerSec.toFixed(1) : null,
      latestTtftSec,
      avgTtftSec: ttftSum?.avgSec != null ? +ttftSum.avgSec.toFixed(2) : null,
      costUsd: +selectedGroup.costUsd.toFixed(4),
      savedCostUsd: +selectedGroup.savedCostUsd.toFixed(4),
      unpricedCalls: selectedGroup.unpricedCalls,
      usedPct,
      contextTokens: latestContextTokens || null,
      limitTokens: latestLimitTokens || null,
      anomalyCount: selectedGroup.anomalyCount,
      latestAnomaly,
      recentSteps,
    };
  }

  // 构建历史会话列表（默认隐藏已删除归档会话，与面板历史选择器策略保持一致）
  const historyLimit = Math.max(1, Math.min(100, Number(limit) || 12));
  const filteredHistoryAll = allGroups
    .filter((g) => {
      if (g.calls <= 0) return false;
      if (!includeDeleted && g.archived) return false;
      if (sourceFilter !== 'all' && g.appSource !== sourceFilter) return false;
      if (selectedWin.key !== 'all' && !g.selectedWindowMatched) return false;
      if (searchLower) {
        const hay = `${g.cascadeId} ${g.title} ${g.workspaceName} ${Array.from(g.modelCounts.keys()).join(' ')}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    })
    .map((g) => {
      let topModel = '--';
      let topCnt = -1;
      for (const [m, cnt] of g.modelCounts.entries()) {
        if (cnt > topCnt) {
          topCnt = cnt;
          topModel = m;
        }
      }
      const promptAll = g.inputTokens + g.cacheReadTokens;
      return {
        cascadeId: g.cascadeId,
        shortId: g.cascadeId.slice(0, 8),
        title: g.title,
        appSource: g.appSource,
        workspaceName: g.workspaceName,
        archived: g.archived,
        primaryModel: topModel,
        stepCount: g.calls,
        subagentCount: g.subagentIds.size,
        totalTokens: g.totalTokens,
        cacheHitPct: promptAll > 0 ? +((g.cacheReadTokens / promptAll) * 100).toFixed(1) : null,
        costUsd: +g.costUsd.toFixed(4),
        unpricedCalls: g.unpricedCalls,
        lastModifiedMs: g.lastModifiedMs,
      };
    });

  const history = filteredHistoryAll.slice(0, historyLimit);
  const windows = {
    today: cliUsageFinalizeWindowBucket(windowBuckets.today),
    '7d': cliUsageFinalizeWindowBucket(windowBuckets['7d']),
    '30d': cliUsageFinalizeWindowBucket(windowBuckets['30d']),
    all: cliUsageFinalizeWindowBucket(windowBuckets.all),
    selected: cliUsageFinalizeWindowBucket(windowBuckets.selected),
  };

  return {
    nowMs,
    view,
    range: selectedWin.key,
    source: sourceFilter,
    limit:
      limit != null && Number.isFinite(Number(limit))
        ? Math.max(1, Math.min(100, Math.floor(Number(limit))))
        : null,
    hasData: windows.all.calls > 0 || Boolean(session),
    isCurrentSession,
    sessionLabelMode: resolvedLabelMode,
    requestedConversationId: targetLower || null,
    session,
    windows,
    daily14,
    models,
    sources,
    workspaces,
    history,
    historyTotalCount: filteredHistoryAll.length,
    quotas: cliUsageNormalizeQuotaPools(snapshot, nowMs),
    settings: projectCliUsageReportSettings(settings),
    fxStatus,
    diagnostics: diagnostics || null,
  };
}

/**
 * 一站式只读加载并聚合 CLI 历史与用量报表。
 */
export function generateCliUsageReport(options = {}) {
  const snapshotOnly = options.view === 'quota' && options.snapshotOnly === true;
  const dataset = loadCliUsageDataset({ ...options, snapshotOnly });
  if (snapshotOnly) {
    const { nowMs, settings, snapshot } = dataset;
    return {
      nowMs,
      view: 'quota',
      range: resolveCliTimeWindow(options.range, nowMs).key,
      source: normalizeCliUsageSourceFilter(options.source),
      settings: projectCliUsageReportSettings(settings),
      quotas: cliUsageNormalizeQuotaPools(snapshot, nowMs),
    };
  }
  return buildCliUsageReport({
    ...dataset,
    view: options.view || 'overview',
    range: options.range || (options.view === 'history' ? 'all' : '7d'),
    source: options.source || 'all',
    search: options.search || '',
    limit: options.limit ?? null,
    includeDeleted: Boolean(options.includeDeleted),
    sessionLabelMode: options.sessionLabelMode || '',
  });
}
