/** @fileoverview API 遥测显示投影、首次加载版本、显示缓存和重建/配额日志动作。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { isPromptCacheAutoCompactActive } from '../../shared/settings-normalization.mjs';
import {
  evaluatePromptCacheAutoCompactStatus,
  evaluatePromptCacheStatus,
  formatPromptCacheContextSummary,
  formatPromptCacheCountdown,
} from '../../shared/telemetry-display-rules.mjs';
import { dispatchLocalPromptCacheCompactViaLsRpc } from '../upstream/rpc.mjs';
import { execFile } from 'node:child_process';
import {
  buildEndpointErrorResponse,
  clearRemoteEndpointCaches,
  clearRuntimeCaches,
  resolveActionEndpoint,
  trackEndpointRequestEnd,
  trackEndpointRequestStart,
} from '../upstream/endpoints.mjs';
import {
  buildTelemetryPayload,
  clearTelemetryBuilderMemo,
  inFlightRequests,
} from '../telemetry/service.mjs';
import { clearScannerRuntimeMemos, collectAuthoritativeLiveCascadeIds } from '../scanner/scan-conversations.mjs';
import { cloudSyncState } from '../pricing/catalog.mjs';
import { computeRuntimeCodeVersion } from '../core/runtime-version.mjs';
import { ensureLsEndpointDiscovered } from '../upstream/discovery.mjs';
import { getQuotaReservationLogSnapshot } from '../quota/reservation-tracker.mjs';
import { isDeepStrictEqual } from 'node:util';
import { isLocalBackgroundRebuildActive } from '../scanner/background-drain.mjs';
import { loadSettings } from '../settings/store.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { randomUUID } from 'node:crypto';
import { scheduleSidecarRestart, syncCloudCatalog } from '../updater/plugin-updater.mjs';
import { syncFxRates } from '../pricing/fx-rates.mjs';

export const bootBundleVersion = computeRuntimeCodeVersion();

const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;

function sanitizePositiveFiniteMs(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 && num <= MAX_SAFE_DATE_MS ? Math.floor(num) : 0;
}

function projectDisplayStep(st) {
  const {
    stepIndex, createdAtMs, isCompactionStep, isImageGenStep, isFailedAttemptStep, isReverted, modelKey, modelShort, modelLabel,
    modelUpstream, responseModel, modelSource, tokPerSec, streamTokPerSec, ttftSec, totalDurationSec,
    nativeStreamSec, thinkingDurationSec, hasToolCalls, selectedSpeedReason, streamSpeedReason,
    streamBufferedHint, anomaly, anomalySig,
    safetyReview, safetyReviewSig,
    cacheDiagnosis, cacheDiagnosisSig,
    contextTokens, inputTokens, cacheReadTokens,
    outputTokens, thinkingTokens, responseTokens, cacheHitPct, costUsd, inCostUsd,
    cacheCostUsd, outCostUsd, agentId, agentCascadeId, agentKind, agentOrdinal,
    agentCustomRole, agentLabel, agentBadge, agentRole, agentIndex, isSubagent,
    isSideQuestion, sideIndex, turnIndex, isTurnStart, isLatestTurn, turnPrompt,
    turnPromptClean, turnHasMedia, turnMediaOnly, rootTurnIndex, isRootTurnStart,
    isRootLatestTurn, rootTurnPrompt, rootTurnPromptClean, rootTurnHasMedia,
    rootTurnMediaOnly,
  } = st;
  return {
    stepIndex, createdAtMs, isCompactionStep, isImageGenStep,
    ...(isFailedAttemptStep ? { isFailedAttemptStep: true } : {}),
    ...(isReverted ? { isReverted: true } : {}),
    modelKey, modelShort, modelLabel,
    modelUpstream, responseModel, modelSource, tokPerSec, streamTokPerSec, ttftSec, totalDurationSec,
    nativeStreamSec, thinkingDurationSec, hasToolCalls, selectedSpeedReason, streamSpeedReason,
    ...(streamBufferedHint ? { streamBufferedHint: true } : {}),
    ...(anomaly ? { anomaly, anomalySig } : {}),
    ...(safetyReview ? { safetyReview, safetyReviewSig } : {}),
    ...(cacheDiagnosis ? { cacheDiagnosis, cacheDiagnosisSig } : {}),
    contextTokens, inputTokens, cacheReadTokens,
    outputTokens, thinkingTokens, responseTokens, cacheHitPct, costUsd, inCostUsd,
    cacheCostUsd, outCostUsd, agentId, agentCascadeId, agentKind, agentOrdinal,
    agentCustomRole, agentLabel, agentBadge, agentRole, agentIndex, isSubagent,
    isSideQuestion, sideIndex, turnIndex, isTurnStart, isLatestTurn, turnPrompt,
    turnPromptClean, turnHasMedia, turnMediaOnly, rootTurnIndex, isRootTurnStart,
    isRootLatestTurn, rootTurnPrompt, rootTurnPromptClean, rootTurnHasMedia,
    rootTurnMediaOnly,
  };
}

const MAX_DISPLAY_STEP_CACHE_ENTRIES = 8;
const MAX_DISPLAY_STEP_CACHE_TOTAL_STEPS = 6000;
const MAX_SLIM_SPARKLINE_STEPS = 64;
const displayStepsCache = new Map();
const displayConversationLists = new Map();

function projectSparklineStep(st) {
  if (!st || typeof st !== 'object') return null;
  const out = {};
  let hasMetric = false;
  const tokPerSec = Number(st.tokPerSec);
  if (Number.isFinite(tokPerSec) && tokPerSec > 0) {
    out.tokPerSec = tokPerSec;
    hasMetric = true;
  }
  const streamTokPerSec = Number(st.streamTokPerSec);
  if (Number.isFinite(streamTokPerSec) && streamTokPerSec > 0) {
    out.streamTokPerSec = streamTokPerSec;
    hasMetric = true;
  }
  if (st.ttftSec != null) {
    const ttftSec = Number(st.ttftSec);
    if (Number.isFinite(ttftSec) && ttftSec >= 0) {
      out.ttftSec = ttftSec;
      hasMetric = true;
    }
  }
  if (st.costUsd != null) {
    const costUsd = Number(st.costUsd);
    if (Number.isFinite(costUsd) && costUsd >= 0) {
      out.costUsd = costUsd;
      hasMetric = true;
    }
  }
  if (st.cacheHitPct != null) {
    const cacheHitPct = Number(st.cacheHitPct);
    if (Number.isFinite(cacheHitPct) && cacheHitPct >= 0) {
      out.cacheHitPct = cacheHitPct;
      hasMetric = true;
    }
  }
  const contextTokens = Number(st.contextTokens);
  if (Number.isFinite(contextTokens) && contextTokens > 0) {
    out.contextTokens = contextTokens;
    hasMetric = true;
  }
  const inputTokens = Number(st.inputTokens);
  if (Number.isFinite(inputTokens) && inputTokens > 0) {
    out.inputTokens = inputTokens;
    hasMetric = true;
  }
  const cacheReadTokens = Number(st.cacheReadTokens);
  if (Number.isFinite(cacheReadTokens) && cacheReadTokens > 0) {
    out.cacheReadTokens = cacheReadTokens;
    hasMetric = true;
  }
  const outputTokens = Number(st.outputTokens);
  if (Number.isFinite(outputTokens) && outputTokens > 0) {
    out.outputTokens = outputTokens;
    hasMetric = true;
  }
  return hasMetric ? out : null;
}

function isSparklineSourceStepNewer(a, b) {
  const aMs = Number(a?.createdAtMs || 0);
  const bMs = Number(b?.createdAtMs || 0);
  if (aMs !== bMs) return aMs > bMs;
  const aAg = Number(a?.agentIndex || 0);
  const bAg = Number(b?.agentIndex || 0);
  if (aAg !== bAg) return aAg > bAg;
  return Number(a?.stepIndex || 0) > Number(b?.stepIndex || 0);
}

function buildSlimSparklineSteps(active, maxSteps = MAX_SLIM_SPARKLINE_STEPS) {
  if (!active || typeof active !== 'object' || maxSteps <= 0) return [];
  const agents = Array.isArray(active.agents) ? active.agents : [];
  const hasSubagents = Boolean(active.hasSubagents && agents.length > 1);
  if (!hasSubagents) {
    const mainAgent = agents.find((ag) => ag?.isMain);
    const source = Array.isArray(active.recentSteps)
      ? active.recentSteps
      : Array.isArray(mainAgent?.recentSteps)
        ? mainAgent.recentSteps
        : [];
    const out = [];
    for (let i = 0; i < source.length && out.length < maxSteps; i += 1) {
      const projected = projectSparklineStep(source[i]);
      if (projected) out.push(projected);
    }
    return out;
  }

  const lists = [];
  const seenLists = new Set();
  for (const ag of agents) {
    const steps = ag?.isMain ? ag.recentSteps || active.recentSteps : ag?.recentSteps;
    if (Array.isArray(steps) && steps.length > 0 && !seenLists.has(steps)) {
      seenLists.add(steps);
      lists.push(steps);
    }
  }
  if (lists.length === 0) return [];
  if (lists.length === 1) {
    const out = [];
    const list = lists[0];
    for (let i = 0; i < list.length && out.length < maxSteps; i += 1) {
      const projected = projectSparklineStep(list[i]);
      if (projected) out.push(projected);
    }
    return out;
  }

  const cursors = new Array(lists.length).fill(0);
  const out = [];
  while (out.length < maxSteps) {
    let bestListIdx = -1;
    let bestStep = null;
    for (let i = 0; i < lists.length; i += 1) {
      const cursor = cursors[i];
      if (cursor >= lists[i].length) continue;
      const cand = lists[i][cursor];
      if (bestListIdx < 0 || isSparklineSourceStepNewer(cand, bestStep)) {
        bestListIdx = i;
        bestStep = cand;
      }
    }
    if (bestListIdx < 0) break;
    cursors[bestListIdx] += 1;
    const projected = projectSparklineStep(bestStep);
    if (projected) out.push(projected);
  }
  return out;
}

function countProjectedDisplaySteps(stepLists) {
  let total = 0;
  for (const list of stepLists || []) {
    if (Array.isArray(list)) total += list.length;
  }
  return total;
}

function pruneDisplayStepsCache() {
  const endpointPrefixOf = (k) => {
    const str = String(k || '');
    const sep = str.indexOf('::');
    return sep >= 0 ? str.slice(0, sep) : str;
  };
  let totalSteps = 0;
  const endpointEntryCounts = new Map();
  for (const [k, rec] of displayStepsCache.entries()) {
    totalSteps += Number(rec?.stepCount || 0);
    const ep = endpointPrefixOf(k);
    endpointEntryCounts.set(ep, (endpointEntryCounts.get(ep) || 0) + 1);
  }
  while (displayStepsCache.size > MAX_DISPLAY_STEP_CACHE_ENTRIES) {
    const oldestKey = displayStepsCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = displayStepsCache.get(oldestKey);
    displayStepsCache.delete(oldestKey);
    totalSteps -= Number(evicted?.stepCount || 0);
    const ep = endpointPrefixOf(oldestKey);
    endpointEntryCounts.set(ep, Math.max(0, (endpointEntryCounts.get(ep) || 1) - 1));
  }
  if (totalSteps > MAX_DISPLAY_STEP_CACHE_TOTAL_STEPS) {
    for (const key of Array.from(displayStepsCache.keys())) {
      if (totalSteps <= MAX_DISPLAY_STEP_CACHE_TOTAL_STEPS) break;
      const ep = endpointPrefixOf(key);
      if ((endpointEntryCounts.get(ep) || 0) <= 1) continue;
      const evicted = displayStepsCache.get(key);
      displayStepsCache.delete(key);
      totalSteps -= Number(evicted?.stepCount || 0);
      endpointEntryCounts.set(ep, Math.max(0, (endpointEntryCounts.get(ep) || 1) - 1));
    }
  }
}
const displayStepFields = Object.keys(
  projectDisplayStep({
    anomaly: true,
    anomalySig: '',
    safetyReview: true,
    safetyReviewSig: '',
    cacheDiagnosis: true,
    cacheDiagnosisSig: '',
    isReverted: true,
  })
).filter((k) => k !== 'anomaly' && k !== 'safetyReview' && k !== 'cacheDiagnosis');

function haveSameDisplaySteps(previous, current) {
  if (!previous || !current) return previous === current;
  if (previous.length !== current.length) return false;
  for (let i = 0; i < current.length; i++) {
    const before = previous[i];
    const after = current[i];
    for (const key of displayStepFields) {
      if (key === 'isReverted') {
        if (Boolean(before[key]) !== Boolean(after[key])) return false;
      } else if (key === 'anomalySig' || key === 'safetyReviewSig' || key === 'cacheDiagnosisSig') {
        if (String(before[key] || '') !== String(after[key] || '')) return false;
      } else if (before[key] !== after[key]) {
        return false;
      }
    }
  }
  return true;
}

function projectDisplayTelemetry(payload, requestedRevision, { omitSteps = false } = {}) {
  const active = payload?.activeConversation;
  if (!active || typeof active !== 'object') {
    return omitSteps ? { ...payload, stepsOmitted: true } : payload;
  }
  const agents = Array.isArray(active.agents) ? active.agents : [];
  if (omitSteps) {
    const sparklineSteps = buildSlimSparklineSteps(active);
    return {
      ...payload,
      stepsOmitted: true,
      activeConversation: {
        ...active,
        recentSteps: undefined,
        ...(sparklineSteps.length > 0 ? { sparklineSteps } : {}),
        agents: agents.map((agent) =>
          Object.prototype.hasOwnProperty.call(agent, 'recentSteps')
            ? { ...agent, recentSteps: undefined }
            : agent
        ),
      },
    };
  }
  const endpointKey = payload.endpoint?.id || LOCAL_ENDPOINT_ID;
  const sourceSteps = [active.recentSteps, ...agents.map((agent) => agent.recentSteps)];
  let projected;
  let revision;
  if (typeof requestedRevision === 'string') {
    const cacheKey = `${endpointKey}::${active.cascadeId || '__empty__'}`;
    const scope = [
      endpointKey,
      payload.account?.status,
      payload.account?.email || payload.account?.name || '',
      active.cascadeId,
      ...agents.map((agent) => agent.agentId),
    ];
    const previous = displayStepsCache.get(cacheKey);
    if (previous && isDeepStrictEqual(scope, previous.scope) &&
        sourceSteps.every((steps, index) => (steps && previous.sources[index]?.deref() === steps) ||
          haveSameDisplaySteps(previous.steps[index], steps))) {
      ({ revision, steps: projected } = previous);
      previous.sources = sourceSteps.map((steps) => steps ? new WeakRef(steps) : undefined);
      displayStepsCache.delete(cacheKey);
      displayStepsCache.set(cacheKey, previous);
    } else {
      revision = randomUUID();
      projected = sourceSteps.map((steps) => steps?.map(projectDisplayStep));
      displayStepsCache.delete(cacheKey);
      displayStepsCache.set(cacheKey, {
        scope,
        steps: projected,
        stepCount: countProjectedDisplaySteps(projected),
        revision,
        sources: sourceSteps.map((steps) => steps ? new WeakRef(steps) : undefined),
      });
      pruneDisplayStepsCache();
    }
  }
  projected ||= sourceSteps.map((steps) => steps?.map(projectDisplayStep));
  const stepsUnchanged = revision !== undefined && requestedRevision === revision;
  return {
    ...payload,
    ...(revision ? { stepRevision: revision, stepsUnchanged } : {}),
    activeConversation: {
      ...active,
      recentSteps: stepsUnchanged ? undefined : projected[0],
      agents: agents.map((agent, index) => projected[index + 1]
        ? { ...agent, recentSteps: stepsUnchanged ? undefined : projected[index + 1] }
        : agent),
    },
  };
}

const displayUsageHistories = new Map();

function resolveUsageDisplayHistoryCache(key, cons) {
  if (!cons || typeof cons !== 'object') return null;
  const trendSeries = Array.isArray(cons.trendSeries) ? cons.trendSeries : null;
  const monthlySeries = Array.isArray(cons.monthlySeries) ? cons.monthlySeries : null;
  const sourcesBreakdown = Array.isArray(cons.sourcesBreakdown) ? cons.sourcesBreakdown : null;
  const previous = displayUsageHistories.get(key);
  let entry = previous;
  const sameRefs = Boolean(
    previous &&
      previous.trendSeries === trendSeries &&
      previous.monthlySeries === monthlySeries &&
      previous.sourcesBreakdown === sourcesBreakdown
  );
  if (!sameRefs) {
    const json = JSON.stringify({
      trendSeries,
      monthlySeries,
      sourcesBreakdown,
    });
    if (previous?.json === json) {
      entry = {
        ...previous,
        trendSeries,
        monthlySeries,
        sourcesBreakdown,
      };
    } else {
      entry = {
        json,
        revision: randomUUID(),
        trendSeries,
        monthlySeries,
        sourcesBreakdown,
      };
    }
  }
  displayUsageHistories.delete(key);
  displayUsageHistories.set(key, entry);
  if (displayUsageHistories.size > MAX_DISPLAY_STEP_CACHE_ENTRIES) {
    displayUsageHistories.delete(displayUsageHistories.keys().next().value);
  }
  return entry;
}

function serializeDisplayTelemetry(payload, requestedListRevision, requestedUsageDisplayRevision) {
  const negotiateList =
    typeof requestedListRevision === 'string' && Array.isArray(payload.conversations);
  const negotiateUsage =
    typeof requestedUsageDisplayRevision === 'string' &&
    Boolean(payload.consumption && typeof payload.consumption === 'object');
  if (!negotiateList && !negotiateUsage) {
    return JSON.stringify(payload);
  }
  const key = payload.endpoint?.id || LOCAL_ENDPOINT_ID;
  let projectedPayload = payload;
  let list = null;
  let conversationsUnchanged = false;

  if (negotiateList) {
    const previous = displayConversationLists.get(key);
    list = previous;
    if (!previous || previous.conversationsRef !== payload.conversations) {
      const json = JSON.stringify(payload.conversations);
      if (previous && previous.json === json) {
        list = {
          ...previous,
          conversationsRef: payload.conversations,
        };
      } else {
        list = {
          json,
          revision: randomUUID(),
          conversationsRef: payload.conversations,
        };
      }
    }
    displayConversationLists.delete(key);
    displayConversationLists.set(key, list);
    if (displayConversationLists.size > MAX_DISPLAY_STEP_CACHE_ENTRIES) {
      displayConversationLists.delete(displayConversationLists.keys().next().value);
    }
    conversationsUnchanged = requestedListRevision === list.revision;
  }

  if (negotiateUsage) {
    const usageHist = resolveUsageDisplayHistoryCache(key, payload.consumption);
    if (usageHist) {
      const usageDisplayUnchanged = requestedUsageDisplayRevision === usageHist.revision;
      projectedPayload = {
        ...projectedPayload,
        usageDisplayRevision: usageHist.revision,
        usageDisplayUnchanged,
        ...(usageDisplayUnchanged
          ? {
              consumption: {
                ...payload.consumption,
                trendSeries: undefined,
                monthlySeries: undefined,
                sourcesBreakdown: undefined,
              },
            }
          : {}),
      };
    }
  }

  if (!negotiateList) {
    return JSON.stringify(projectedPayload);
  }
  const body = JSON.stringify({
    ...projectedPayload,
    conversations: undefined,
    conversationsRevision: list.revision,
    conversationsUnchanged,
  });
  // 列表有变化时复用上面已序列化的数组，避免再遍历整份列表。
  return conversationsUnchanged ? body : `${body.slice(0, -1)},"conversations":${list.json}}`;
}

const MAX_PROMPT_CACHE_DESKTOP_TIMERS = 8;
const MAX_NOTIFIED_PROMPT_CACHE_CYCLES = 64;
const promptCacheDesktopTimers = new Map();
const notifiedPromptCacheDesktopCycles = new Set();

function rememberBoundedSetEntry(set, key, maxSize) {
  if (!key) return;
  if (set.has(key)) set.delete(key);
  set.add(key);
  while (set.size > maxSize) set.delete(set.values().next().value);
}

function setBoundedMapEntry(map, key, val, maxSize) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) map.delete(map.keys().next().value);
}

function rememberNotifiedPromptCacheCycle(cycleKey) {
  rememberBoundedSetEntry(notifiedPromptCacheDesktopCycles, cycleKey, MAX_NOTIFIED_PROMPT_CACHE_CYCLES);
}

function clearPromptCacheDesktopTimerForKey(timerKey) {
  const existing = promptCacheDesktopTimers.get(timerKey);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }
  promptCacheDesktopTimers.delete(timerKey);
}

export function clearPromptCacheDesktopAlerts() {
  for (const rec of promptCacheDesktopTimers.values()) {
    if (rec?.timer) clearTimeout(rec.timer);
  }
  promptCacheDesktopTimers.clear();
}

export function resetPromptCacheDesktopAlertState() {
  clearPromptCacheDesktopAlerts();
  notifiedPromptCacheDesktopCycles.clear();
}

function formatPromptCacheDesktopNotificationCopy(evalRes, settings) {
  const lang = String(settings?.language || 'auto').toLowerCase();
  const isZh = lang.startsWith('zh') || lang === 'auto';
  const remText = formatPromptCacheCountdown(evalRes.remainingSec);
  const ctxText = formatPromptCacheContextSummary(evalRes.contextPct, evalRes.contextTokens);
  const modelText = evalRes.modelLabel || evalRes.modelFamily || 'Model';
  const sessionText = String(evalRes.title || '').trim();
  const shortSession = sessionText.length > 32 ? `${sessionText.slice(0, 31)}…` : sessionText;
  if (isZh) {
    return {
      title: `主会话缓存即将过期（约剩 ${remText}）`,
      body: `${shortSession ? `${shortSession} · ` : ''}${modelText} · 上下文 ${ctxText}，可尽快续聊或执行 /compact`,
    };
  }
  return {
    title: `Main session cache expiring (~${remText} left)`,
    body: `${shortSession ? `${shortSession} · ` : ''}${modelText} · Context ${ctxText}. Resume or run /compact while warm.`,
  };
}

function sendOsDesktopNotification(title, body, { platform = process.platform, execFileFn = execFile } = {}) {
  const cleanTitle = String(title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
  const cleanBody = String(body || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
  if (!cleanTitle || typeof execFileFn !== 'function') return;
  try {
    if (platform === 'darwin') {
      execFileFn(
        'osascript',
        [
          '-e',
          'on run argv',
          '-e',
          'display notification (item 2 of argv) with title (item 1 of argv)',
          '-e',
          'end run',
          '--',
          cleanTitle,
          cleanBody,
        ],
        { timeout: 5000 },
        () => {}
      );
      return;
    }
    if (platform === 'win32') {
      const psScript = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        '$t = [string]$env:AG_PC_TITLE',
        '$b = [string]$env:AG_PC_BODY',
        'try {',
        '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
        '  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
        '  $escT = [System.Security.SecurityElement]::Escape($t)',
        '  $escB = [System.Security.SecurityElement]::Escape($b)',
        '  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
        '  $xml.LoadXml("<toast><visual><binding template=`"ToastGeneric`"><text>$escT</text><text>$escB</text></binding></visual></toast>")',
        '  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
        '  $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
        '  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
        '} catch {}',
      ].join('; ');
      execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
        {
          timeout: 6000,
          windowsHide: true,
          env: {
            ...process.env,
            AG_PC_TITLE: cleanTitle,
            AG_PC_BODY: cleanBody,
          },
        },
        () => {}
      );
      return;
    }
    execFileFn(
      'notify-send',
      ['-a', 'Antigravity Usage Monitor', '-u', 'normal', '--', cleanTitle, cleanBody],
      { timeout: 5000 },
      () => {}
    );
  } catch {
    // 桌面通知属于旁路提醒，任何异常静默忽略
  }
}

const PROMPT_CACHE_TIMER_EARLY_FIRE_GRACE_MS = 35;

function resolvePromptCacheTimerFireNowMs(triggerAtMs, nowMs = Date.now()) {
  return nowMs < triggerAtMs && triggerAtMs - nowMs <= PROMPT_CACHE_TIMER_EARLY_FIRE_GRACE_MS
    ? triggerAtMs
    : nowMs;
}

export function syncPromptCacheDesktopAlertTimer(
  promptCache,
  settings,
  {
    endpointId = LOCAL_ENDPOINT_ID,
    nowMs = Date.now(),
    platform = process.platform,
    execFileFn = execFile,
    dispatchDesktopNotificationFn = null,
    getLatestSettingsFn = loadSettings,
  } = {}
) {
  const cascadeKey = String(promptCache?.cascadeId || '').trim().toLowerCase();
  const timerKey = `${String(endpointId || LOCAL_ENDPOINT_ID)}::${cascadeKey}`;

  if (
    !settings ||
    settings.promptCacheAlertEnabled !== true ||
    settings.promptCacheDesktopNotify !== true
  ) {
    clearPromptCacheDesktopAlerts();
    return { action: 'disabled' };
  }
  if (!cascadeKey) {
    return { action: 'noop' };
  }
  if (lsRuntimeEndpoint.addr === 'test.invalid' && typeof dispatchDesktopNotificationFn !== 'function') {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'skipped_test_env' };
  }

  const evalRes = evaluatePromptCacheStatus(promptCache, settings, nowMs);
  if (!evalRes.cycleKey || notifiedPromptCacheDesktopCycles.has(evalRes.cycleKey)) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'already_notified_or_empty' };
  }
  if (evalRes.hasRunningSubagents || evalRes.waitingApproval) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    return { action: 'paused_busy' };
  }

  const dispatchNow = (currentEval, currentSettings) => {
    if (!currentEval.cycleKey || notifiedPromptCacheDesktopCycles.has(currentEval.cycleKey)) return false;
    rememberNotifiedPromptCacheCycle(currentEval.cycleKey);
    const copy = formatPromptCacheDesktopNotificationCopy(currentEval, currentSettings);
    if (typeof dispatchDesktopNotificationFn === 'function') {
      dispatchDesktopNotificationFn(copy, currentEval);
    } else {
      sendOsDesktopNotification(copy.title, copy.body, { platform, execFileFn });
    }
    return true;
  };

  if (evalRes.shouldAlert) {
    clearPromptCacheDesktopTimerForKey(timerKey);
    dispatchNow(evalRes, settings);
    return { action: 'notified', cycleKey: evalRes.cycleKey };
  }

  if (evalRes.state === 'warm') {
    const triggerAtMs =
      evalRes.lastTouchMs + Math.max(0, evalRes.ttlSec - evalRes.warnBeforeSec) * 1000;
    const delayMs = Math.max(0, triggerAtMs - nowMs);
    const existing = promptCacheDesktopTimers.get(timerKey);
    if (
      existing &&
      existing.cycleKey === evalRes.cycleKey &&
      Math.abs(existing.triggerAtMs - triggerAtMs) <= 1000
    ) {
      return { action: 'kept_timer', cycleKey: evalRes.cycleKey, delayMs };
    }
    clearPromptCacheDesktopTimerForKey(timerKey);
    const timer = setTimeout(() => {
      promptCacheDesktopTimers.delete(timerKey);
      const latestSettings =
        typeof getLatestSettingsFn === 'function' ? getLatestSettingsFn() : settings;
      if (
        latestSettings?.promptCacheAlertEnabled !== true ||
        latestSettings?.promptCacheDesktopNotify !== true
      ) {
        return;
      }
      const firedEval = evaluatePromptCacheStatus(
        promptCache,
        latestSettings,
        resolvePromptCacheTimerFireNowMs(triggerAtMs)
      );
      if (firedEval.shouldAlert) {
        dispatchNow(firedEval, latestSettings);
      }
    }, delayMs);
    timer?.unref?.();
    promptCacheDesktopTimers.set(timerKey, {
      cycleKey: evalRes.cycleKey,
      triggerAtMs,
      timer,
    });
    while (promptCacheDesktopTimers.size > MAX_PROMPT_CACHE_DESKTOP_TIMERS) {
      const oldestKey = promptCacheDesktopTimers.keys().next().value;
      if (!oldestKey) break;
      clearPromptCacheDesktopTimerForKey(oldestKey);
    }
    return { action: 'scheduled', cycleKey: evalRes.cycleKey, delayMs };
  }

  clearPromptCacheDesktopTimerForKey(timerKey);
  return { action: 'cleared', state: evalRes.state };
}

const MAX_PROMPT_CACHE_AUTO_COMPACT_TIMERS = 16;
const MAX_AUTO_COMPACT_CYCLE_HISTORY = 64;
const MAX_AUTO_COMPACT_RESULTS = 32;
const promptCacheAutoCompactTimers = new Map();
const triggeredAutoCompactCycles = new Set();
const skippedAutoCompactCycles = new Set();
const inFlightAutoCompactCycles = new Set();
const autoCompactResultByCycle = new Map();
const lastAutoCompactResultByCascade = new Map();

function recordAutoCompactResult(cycleKey, cascadeId, result, nowMs = Date.now()) {
  const entry = {
    cycleKey: String(cycleKey || ''),
    cascadeId: String(cascadeId || ''),
    status: String(result?.status || 'failed'),
    reason: String(result?.reason || ''),
    atMs: Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now(),
  };
  setBoundedMapEntry(autoCompactResultByCycle, entry.cycleKey, entry, MAX_AUTO_COMPACT_RESULTS);
  setBoundedMapEntry(lastAutoCompactResultByCascade, entry.cascadeId.toLowerCase(), entry, MAX_AUTO_COMPACT_RESULTS);
  return entry;
}

function clearPromptCacheAutoCompactTimerForKey(timerKey) {
  const existing = promptCacheAutoCompactTimers.get(timerKey);
  if (existing?.timer) clearTimeout(existing.timer);
  promptCacheAutoCompactTimers.delete(timerKey);
}

export function clearPromptCacheAutoCompactTimers() {
  for (const rec of promptCacheAutoCompactTimers.values()) {
    if (rec?.timer) clearTimeout(rec.timer);
  }
  promptCacheAutoCompactTimers.clear();
}

export function resetPromptCacheAutoCompactState() {
  clearPromptCacheAutoCompactTimers();
  triggeredAutoCompactCycles.clear();
  skippedAutoCompactCycles.clear();
  inFlightAutoCompactCycles.clear();
  autoCompactResultByCycle.clear();
  lastAutoCompactResultByCascade.clear();
}

export function skipPromptCacheAutoCompactCycle({ cycleKey = '', cascadeId = '', endpointId = LOCAL_ENDPOINT_ID, nowMs = Date.now() } = {}) {
  const cleanCycleKey = String(cycleKey || '').trim().toLowerCase();
  const cleanCascadeId = String(cascadeId || cleanCycleKey.split(':')[0] || '').trim();
  const cascadeLower = cleanCascadeId.toLowerCase();
  rememberBoundedSetEntry(skippedAutoCompactCycles, cleanCycleKey, MAX_AUTO_COMPACT_CYCLE_HISTORY);
  if (cascadeLower) clearPromptCacheAutoCompactTimerForKey(`${String(endpointId || LOCAL_ENDPOINT_ID)}::${cascadeLower}`);
  const recorded = recordAutoCompactResult(cleanCycleKey, cleanCascadeId, { status: 'skipped', reason: 'user_skipped' }, nowMs);
  return { ok: true, skipped: true, cycleKey: cleanCycleKey, result: recorded };
}

export function getPromptCacheAutoCompactSnapshot(promptCache, settings, { endpointId = LOCAL_ENDPOINT_ID, isRemote = false, nowMs = Date.now() } = {}) {
  const evalRes = evaluatePromptCacheAutoCompactStatus(promptCache, settings, nowMs);
  const { cycleKey } = evalRes;
  const cascadeLower = String(evalRes.cascadeId || '').toLowerCase();
  const supportedEndpoint = !isRemote;
  const skipped = Boolean(cycleKey && skippedAutoCompactCycles.has(cycleKey));
  const triggered = Boolean(cycleKey && triggeredAutoCompactCycles.has(cycleKey));
  const inFlight = Boolean(cycleKey && inFlightAutoCompactCycles.has(cycleKey));
  const cycleResult = cycleKey ? autoCompactResultByCycle.get(cycleKey) || null : null;
  const lastResult = cycleResult || (cascadeLower ? lastAutoCompactResultByCascade.get(cascadeLower) || null : null);
  let effectiveState = evalRes.state;
  if (evalRes.active && !supportedEndpoint) effectiveState = 'unsupported';
  else if (skipped) effectiveState = 'skipped';
  else if (inFlight) effectiveState = 'triggering';
  else if (triggered && cycleResult) effectiveState = cycleResult.status;
  return {
    active: evalRes.active,
    state: effectiveState,
    minContextPct: evalRes.minContextPct,
    beforeSec: evalRes.beforeSec,
    triggerAtMs: evalRes.triggerAtMs,
    remainingToTriggerSec: evalRes.remainingToTriggerSec,
    cycleKey,
    supportedEndpoint,
    skipped,
    endpointId: String(endpointId || LOCAL_ENDPOINT_ID),
    lastResult,
  };
}

export function syncPromptCacheAutoCompactTimer(
  promptCache,
  settings,
  { endpointId = LOCAL_ENDPOINT_ID, isRemote = false, nowMs = Date.now(), getLatestSettingsFn = loadSettings, dispatchCompactFn = dispatchLocalPromptCacheCompactViaLsRpc } = {}
) {
  const cascadeKey = String(promptCache?.cascadeId || '').trim().toLowerCase();
  const timerKey = `${String(endpointId || LOCAL_ENDPOINT_ID)}::${cascadeKey}`;
  if (!isPromptCacheAutoCompactActive(settings)) {
    clearPromptCacheAutoCompactTimers();
    return { action: 'disabled' };
  }
  if (!cascadeKey) return { action: 'noop' };
  if (isRemote) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'unsupported_remote' };
  }
  if (lsRuntimeEndpoint.addr === 'test.invalid' && dispatchCompactFn === dispatchLocalPromptCacheCompactViaLsRpc) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'skipped_test_env' };
  }
  const evalRes = evaluatePromptCacheAutoCompactStatus(promptCache, settings, nowMs);
  if (!evalRes.cycleKey) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'empty' };
  }
  if (triggeredAutoCompactCycles.has(evalRes.cycleKey) || skippedAutoCompactCycles.has(evalRes.cycleKey) || inFlightAutoCompactCycles.has(evalRes.cycleKey)) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'already_handled', cycleKey: evalRes.cycleKey };
  }

  const runCompactNow = (currentEval) => {
    const cKey = currentEval.cycleKey;
    if (!cKey || triggeredAutoCompactCycles.has(cKey) || skippedAutoCompactCycles.has(cKey) || inFlightAutoCompactCycles.has(cKey)) {
      return Promise.resolve({ action: 'already_handled', cycleKey: cKey });
    }
    inFlightAutoCompactCycles.add(cKey);
    return Promise.resolve()
      .then(() => dispatchCompactFn({ cascadeId: currentEval.cascadeId, endpoint: null }))
      .then((res) => {
        const normalized = res && typeof res === 'object' ? res : { ok: false, status: 'failed', reason: 'invalid_result' };
        if (normalized.status === 'triggered' || normalized.status === 'unsupported' || normalized.status === 'failed') {
          rememberBoundedSetEntry(triggeredAutoCompactCycles, cKey, MAX_AUTO_COMPACT_CYCLE_HISTORY);
        }
        recordAutoCompactResult(cKey, currentEval.cascadeId, normalized, Date.now());
        if (normalized.ok) clearTelemetryBuilderMemo();
        return normalized;
      })
      .catch((err) => {
        rememberBoundedSetEntry(triggeredAutoCompactCycles, cKey, MAX_AUTO_COMPACT_CYCLE_HISTORY);
        return recordAutoCompactResult(cKey, currentEval.cascadeId, { status: 'failed', reason: String(err?.message || err || 'unknown').slice(0, 140) }, Date.now());
      })
      .finally(() => {
        inFlightAutoCompactCycles.delete(cKey);
      });
  };

  if (evalRes.shouldTriggerNow) {
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    return { action: 'triggered', cycleKey: evalRes.cycleKey, promise: runCompactNow(evalRes) };
  }
  if (evalRes.state === 'scheduled') {
    const delayMs = Math.max(0, evalRes.triggerAtMs - nowMs);
    const existing = promptCacheAutoCompactTimers.get(timerKey);
    if (existing && existing.cycleKey === evalRes.cycleKey && Math.abs(existing.triggerAtMs - evalRes.triggerAtMs) <= 1000) {
      return { action: 'kept_timer', cycleKey: evalRes.cycleKey, delayMs };
    }
    clearPromptCacheAutoCompactTimerForKey(timerKey);
    const timer = setTimeout(() => {
      promptCacheAutoCompactTimers.delete(timerKey);
      const latestSettings = typeof getLatestSettingsFn === 'function' ? getLatestSettingsFn() : settings;
      if (!isPromptCacheAutoCompactActive(latestSettings)) return;
      const firedEval = evaluatePromptCacheAutoCompactStatus(
        promptCache,
        latestSettings,
        resolvePromptCacheTimerFireNowMs(evalRes.triggerAtMs)
      );
      if (firedEval.shouldTriggerNow) void runCompactNow(firedEval);
    }, delayMs);
    timer?.unref?.();
    promptCacheAutoCompactTimers.set(timerKey, { cycleKey: evalRes.cycleKey, triggerAtMs: evalRes.triggerAtMs, timer });
    while (promptCacheAutoCompactTimers.size > MAX_PROMPT_CACHE_AUTO_COMPACT_TIMERS) {
      clearPromptCacheAutoCompactTimerForKey(promptCacheAutoCompactTimers.keys().next().value);
    }
    return { action: 'scheduled', cycleKey: evalRes.cycleKey, delayMs };
  }
  clearPromptCacheAutoCompactTimerForKey(timerKey);
  return { action: 'cleared', state: evalRes.state };
}

export function executePromptCacheAutoCompactAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) return buildEndpointErrorResponse(epCtx);
  const action = String(data?.action || '').trim().toLowerCase();
  if (action === 'skip_cycle') {
    const cycleKey = String(data?.cycleKey || '').trim();
    const cascadeId = String(data?.cascadeId || '').trim();
    if (!cycleKey && !cascadeId) {
      return { status: 400, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ ok: false, error: 'Missing cycleKey or cascadeId' }) };
    }
    const res = skipPromptCacheAutoCompactCycle({ cycleKey, cascadeId, endpointId: epCtx.id });
    return { status: 200, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(res) };
  }
  return { status: 400, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ ok: false, error: 'Unsupported promptCache auto-compact action' }) };
}

export async function executeTelemetryAction(data, opts = {}) {
  const { onRestart = null } = opts || {};
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const isRemote = epCtx.isRemote;
  const rawConvId = String(
    data?.conversationId || (isRemote ? '' : process.env.ANTIGRAVITY_CONVERSATION_ID || '')
  ).trim();
  const convId = rawConvId && !/[\\/]|\.\./.test(rawConvId) ? rawConvId : '';
  const force = data?.force === '1' || data?.force === true;
  if (lsRuntimeEndpoint.addr !== 'test.invalid') {
    if (!isRemote && !lsRuntimeEndpoint.baseUrl) {
      await ensureLsEndpointDiscovered({ force: false });
    }
    if (isRemote || lsRuntimeEndpoint.baseUrl) {
      if (force && Date.now() - cloudSyncState.lastAttemptMs > 15_000) {
        await Promise.race([
          syncCloudCatalog({ force: true }).catch(() => {}),
          new Promise((r) => setTimeout(r, 1200)),
        ]);
      } else {
        syncCloudCatalog({ force: false }).catch(() => {});
      }
      syncFxRates({ force: false }).catch(() => {});
    }
  }
  const rawScope = String(data?.scope || '').trim();
  const scope =
    rawScope === 'consumption' ||
    rawScope === 'consumption-presets' ||
    rawScope === 'conversation'
      ? rawScope
      : '';
  const rawPool = typeof data?.pool === 'string' ? data.pool.trim().slice(0, 48) : '';
  const filterOpts = {
    range: data?.range || 'all',
    ...(rawPool ? { pool: rawPool } : {}),
    startMs: sanitizePositiveFiniteMs(data?.startMs),
    endMs: sanitizePositiveFiniteMs(data?.endMs),
    ...(scope ? { scope } : {}),
    ...(!epCtx.isTrueRemote &&
    (scope === '' || scope === 'conversation' || isLocalBackgroundRebuildActive())
      ? { progressiveLocalSync: true }
      : {}),
    endpoint: epCtx.endpoint,
  };
  let payload;
  trackEndpointRequestStart(epCtx.endpoint);
  try {
    payload = await buildTelemetryPayload(convId, force, filterOpts);
  } catch (err) {
    if (
      lsRuntimeEndpoint.addr !== 'test.invalid' &&
      bootBundleVersion &&
      String(computeRuntimeCodeVersion()) !== String(bootBundleVersion)
    ) {
      if (typeof onRestart === 'function') {
        onRestart();
      } else {
        scheduleSidecarRestart(150);
      }
    }
    throw err;
  } finally {
    trackEndpointRequestEnd(epCtx.endpoint);
  }
  if (
    bootBundleVersion &&
    payload?.uiBundleVersion &&
    String(payload.uiBundleVersion) !== String(bootBundleVersion)
  ) {
    if (typeof onRestart === 'function') {
      onRestart();
    } else {
      scheduleSidecarRestart(150);
    }
  }
  const isScopedConsumptionPayload =
    payload?.scope === 'consumption' || payload?.scope === 'consumption-presets';
  if (!isScopedConsumptionPayload && payload?.activeConversation?.promptCache) {
    syncPromptCacheDesktopAlertTimer(payload.activeConversation.promptCache, payload.settings, {
      endpointId: epCtx.id,
    });
    syncPromptCacheAutoCompactTimer(payload.activeConversation.promptCache, payload.settings, {
      endpointId: epCtx.id,
      isRemote,
    });
    const autoCompactState = getPromptCacheAutoCompactSnapshot(
      payload.activeConversation.promptCache,
      payload.settings,
      { endpointId: epCtx.id, isRemote }
    );
    payload = {
      ...payload,
      activeConversation: {
        ...payload.activeConversation,
        promptCache: {
          ...payload.activeConversation.promptCache,
          autoCompact: autoCompactState,
        },
      },
    };
  }
  const displayMode = !isScopedConsumptionPayload && data?.stepDetails === 'display';
  const omitSteps =
    !isScopedConsumptionPayload &&
    (data?.includeSteps === '0' || data?.includeSteps === false);
  const responsePayload = displayMode
    ? projectDisplayTelemetry(payload, data.stepRevision, { omitSteps })
    : omitSteps
      ? projectDisplayTelemetry(payload, undefined, { omitSteps: true })
      : payload;
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: displayMode && !scope
      ? serializeDisplayTelemetry(
          responsePayload,
          data?.conversationsRevision,
          data?.usageDisplayRevision
        )
      : JSON.stringify(responsePayload),
  };
}

export function executeRebuildCacheAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const isTrueRemote = epCtx.isTrueRemote === true;
  const liveCascadeIds = collectAuthoritativeLiveCascadeIds(
    isTrueRemote ? epCtx.endpoint : null
  );
  const ok = isTrueRemote
    ? clearRemoteEndpointCaches(epCtx.id, { liveCascadeIds })
    : clearRuntimeCaches({ liveCascadeIds, preserveFreshSummaryMemo: true });
  if (!ok) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to clear trajectory cache' }),
    };
  }
  if (epCtx.isLocalVsCode) {
    clearRemoteEndpointCaches(epCtx.id, { liveCascadeIds });
  }
  inFlightRequests.clear();
  displayConversationLists.delete(epCtx.id);
  const cachePrefix = `${epCtx.id}::`;
  for (const key of Array.from(displayStepsCache.keys())) {
    if (key.startsWith(cachePrefix)) {
      displayStepsCache.delete(key);
    }
  }
  if (epCtx.isLocalVsCode) {
    displayConversationLists.delete(LOCAL_ENDPOINT_ID);
    const localPrefix = `${LOCAL_ENDPOINT_ID}::`;
    for (const key of Array.from(displayStepsCache.keys())) {
      if (key.startsWith(localPrefix)) {
        displayStepsCache.delete(key);
      }
    }
  }
  const liveCount = liveCascadeIds instanceof Set ? liveCascadeIds.size : 0;
  clearScannerRuntimeMemos(isTrueRemote ? epCtx.id : null, {
    totalHint: liveCount,
    armed: !isTrueRemote && liveCount > 0,
  });
  clearTelemetryBuilderMemo(epCtx.id);
  if (epCtx.isLocalVsCode) {
    clearTelemetryBuilderMemo(LOCAL_ENDPOINT_ID);
  }
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok: true,
      endpointId: epCtx.id,
      clearedAt: Date.now(),
      totalLive: liveCount,
    }),
  };
}

export function executeQuotaReservationLogAction() {
  const snapshot = getQuotaReservationLogSnapshot();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: true, ...snapshot }),
  };
}

export function invalidateLocalDisplayProjectionCaches() {
  displayConversationLists.delete(LOCAL_ENDPOINT_ID);
  displayUsageHistories.delete(LOCAL_ENDPOINT_ID);
  const localPrefix = `${LOCAL_ENDPOINT_ID}::`;
  for (const key of Array.from(displayStepsCache.keys())) {
    if (key.startsWith(localPrefix)) {
      displayStepsCache.delete(key);
    }
  }
}
