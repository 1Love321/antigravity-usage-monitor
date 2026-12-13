/**
 * @fileoverview Pure O(N) turn-rollup grouping, metric aggregation, and search/sort helpers
 * for StepsDetailView's collapsible turn review mode (`stepTurnRollup.js`).
 */

import { filterStepsBySearchAndChip } from '../../core/stepInspector.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import { t } from '../../i18n/index.js';

function isCompactionStep(st) {
  if (!st || typeof st !== 'object') return false;
  if (st.isCompactionStep) return true;
  const raw = `${st.activeModelShort ?? st.modelShort ?? ''} ${st.activeModelLabel ?? st.modelLabel ?? ''} ${st.activeModelUpstream ?? st.modelUpstream ?? ''}`;
  return /·(?:压缩|compact)(?=\s|$)|\[自动压缩\]/iu.test(raw);
}

function getValidPositiveInt(val) {
  const num = Number(val);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function getStepContextTokens(st) {
  if (!st || st.isFailedAttemptStep) return 0;
  const rawCtx = Number(st.contextTokens);
  if (Number.isFinite(rawCtx) && rawCtx > 0) return rawCtx;
  const inTok = Math.max(0, Number(st.inputTokens || 0));
  const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
  const outTok = Math.max(0, Number(st.outputTokens || 0));
  return inTok + cacheTok + outTok;
}

function compareChronoSteps(a, b) {
  const ta = Number(a?.createdAtMs || 0);
  const tb = Number(b?.createdAtMs || 0);
  if (ta > 0 && tb > 0 && ta !== tb) return ta - tb;

  const sa = Number(a?.stepIndex);
  const sb = Number(b?.stepIndex);
  const sameAgent = (a?.agentId || 'main') === (b?.agentId || 'main');
  if (sameAgent && Number.isFinite(sa) && Number.isFinite(sb) && sa !== sb) {
    return sa - sb;
  }

  const turnA = getValidPositiveInt(a?.rootTurnIndex ?? a?.turnIndex);
  const turnB = getValidPositiveInt(b?.rootTurnIndex ?? b?.turnIndex);
  if (turnA !== null && turnB !== null && turnA !== turnB) {
    return turnA - turnB;
  }

  if (Number.isFinite(sa) && Number.isFinite(sb) && sa !== sb) {
    return sa - sb;
  }
  return 0;
}

function normalizePromptLine(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatRollupPromptText(cleanText, { hasMedia = false, mediaOnly = false } = {}) {
  const text = normalizePromptLine(cleanText);
  if (mediaOnly || (!text && hasMedia)) {
    return t('steps.turnMediaOnly');
  }
  if (!text) return '';
  if (!hasMedia) return text;
  const suffix = t('steps.turnMediaSuffix');
  if (text.endsWith(suffix) || text.endsWith('[附图]')) {
    return text;
  }
  return `${text} ${suffix}`;
}

function resolveStepTurnFields(st, useRootTurn) {
  const turnIndex = useRootTurn
    ? getValidPositiveInt(st?.rootTurnIndex ?? st?.turnIndex)
    : getValidPositiveInt(st?.turnIndex);
  const hasRootStartFlag = useRootTurn && st?.isRootTurnStart !== undefined;
  const isStart = hasRootStartFlag
    ? Boolean(st.isRootTurnStart)
    : useRootTurn && st?.rootTurnIndex != null
      ? false
      : Boolean(st?.isTurnStart);
  const isLatest = Boolean(
    useRootTurn ? (st?.isRootLatestTurn ?? st?.isLatestTurn) : st?.isLatestTurn
  );
  const hasMedia = Boolean(
    useRootTurn ? (st?.rootTurnHasMedia ?? st?.turnHasMedia) : st?.turnHasMedia
  );
  const mediaOnly = Boolean(
    useRootTurn ? (st?.rootTurnMediaOnly ?? st?.turnMediaOnly) : st?.turnMediaOnly
  );
  const rawClean = useRootTurn
    ? (st?.rootTurnPromptClean ?? st?.turnPromptClean ?? '')
    : (st?.turnPromptClean ?? '');
  const rawLegacy = useRootTurn
    ? (st?.rootTurnPrompt ?? st?.turnPrompt ?? '')
    : (st?.turnPrompt ?? '');
  const cleanCandidate = normalizePromptLine(rawClean);
  const legacyCandidate = normalizePromptLine(rawLegacy);
  const promptClean = cleanCandidate || (mediaOnly ? '' : legacyCandidate);
  const promptRaw = legacyCandidate || cleanCandidate;
  return {
    turnIndex,
    isStart,
    isLatest,
    hasMedia,
    mediaOnly,
    promptClean,
    promptRaw,
  };
}

function partitionChronologicalGroups(filteredSteps, useRootTurn) {
  const n = filteredSteps.length;
  let ascVotes = 0;
  let descVotes = 0;
  let hasRootTurnInfo = false;
  let firstAgentId = '';
  let hasMultipleAgents = false;

  for (let i = 0; i < n; i += 1) {
    const st = filteredSteps[i];
    if (!st || typeof st !== 'object') continue;
    if (st.rootTurnIndex != null) hasRootTurnInfo = true;
    const aid = String(st.agentId || 'main');
    if (!firstAgentId) firstAgentId = aid;
    else if (aid !== firstAgentId) hasMultipleAgents = true;
    if (i > 0) {
      const prev = filteredSteps[i - 1];
      if (prev && typeof prev === 'object') {
        const cmp = compareChronoSteps(prev, st);
        if (cmp < 0) ascVotes += 1;
        else if (cmp > 0) descVotes += 1;
      }
    }
  }

  const effectiveUseRootTurn =
    typeof useRootTurn === 'boolean' ? useRootTurn : Boolean(hasRootTurnInfo && hasMultipleAgents);
  const inputIsDescending = descVotes > ascVotes;

  const rawGroups = [];
  let current = null;
  let realTurnSeq = 0;

  for (let k = 0; k < n; k += 1) {
    const idx = inputIsDescending ? n - 1 - k : k;
    const st = filteredSteps[idx];
    if (!st || typeof st !== 'object') continue;

    const meta = resolveStepTurnFields(st, effectiveUseRootTurn);
    const isReverted = Boolean(st.isReverted);
    const scopeKey = effectiveUseRootTurn ? 'root' : String(st.agentId || 'main');
    const groupKey =
      meta.turnIndex !== null ? `${isReverted ? 'rev:' : ''}${scopeKey}:${meta.turnIndex}` : null;

    const shouldStartNew =
      !current ||
      meta.isStart ||
      (groupKey !== null && current.groupKey !== groupKey) ||
      current.isReverted !== isReverted;

    if (shouldStartNew) {
      const isOrphan = !meta.isStart && meta.turnIndex === null;
      let turnNumber = 0;
      if (!isOrphan) {
        if (!isReverted && meta.turnIndex !== null && meta.turnIndex > realTurnSeq) {
          turnNumber = meta.turnIndex;
          realTurnSeq = meta.turnIndex;
        } else {
          realTurnSeq += 1;
          turnNumber = realTurnSeq;
        }
      }
      current = {
        groupKey,
        turnIndex: meta.turnIndex,
        turnNumber,
        isOrphan,
        isReverted,
        isLatest: meta.isLatest,
        hasMedia: meta.hasMedia,
        mediaOnly: meta.mediaOnly,
        promptClean: meta.promptClean,
        promptRaw: meta.promptRaw,
        steps: [st],
      };
      rawGroups.push(current);
    } else {
      current.steps.push(st);
      if (meta.isLatest) current.isLatest = true;
      if (meta.hasMedia) current.hasMedia = true;
      if (!current.promptClean && meta.promptClean) {
        current.promptClean = meta.promptClean;
        current.mediaOnly = false;
      }
      if (!current.promptRaw && meta.promptRaw) {
        current.promptRaw = meta.promptRaw;
      }
    }
  }

  return { rawGroups, effectiveUseRootTurn };
}

function finalizeTurnGroup(
  rawGroup,
  groupOrdinal,
  { effectiveUseRootTurn, displaySettings, reverseOrder, prevEndCtxByAgent, usedTurnIds }
) {
  const chronoSteps = rawGroup.steps;
  const firstStep = rawGroup.anchorStep || chronoSteps[0] || {};
  const firstAgentKey = String(
    firstStep.agentCascadeId || firstStep.agentId || firstStep.cascadeId || 'main'
  );
  const firstStepIdx = firstStep.stepIndex ?? groupOrdinal;
  const revSuffix = rawGroup.isReverted ? ':rev' : '';
  const baseTurnId = rawGroup.isOrphan
    ? `orphan:${firstAgentKey}:${firstStepIdx}${revSuffix}`
    : `${effectiveUseRootTurn ? 'root' : firstAgentKey}:${firstStepIdx}${revSuffix}`;
  let turnId = baseTurnId;
  if (usedTurnIds.has(turnId)) {
    turnId = `${baseTurnId}:${groupOrdinal}`;
  }
  usedTurnIds.add(turnId);

  let startTimeMs = 0;
  let endTimeMs = 0;
  let sumDurationSec = 0;
  let hasDurationSum = false;
  let totalCost = 0;
  let pricedStepCount = 0;
  let unpricedStepCount = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let responseTokens = 0;
  let totalTokens = 0;
  let compactionCount = 0;
  let anomalyCount = 0;
  let anomalyStepCount = 0;
  let maxAnomalySeverity = '';

  const modelsSeen = new Set();
  const modelsUsed = [];
  const agentsSeen = new Set();
  const agentIds = [];

  // Track context window stream (prefer main agent in merged multi-agent view so subagent windows never skew delta)
  let mainFirstNonCompactCtx = 0;
  let mainLastNonCompactCtx = 0;
  let mainFirstAnyCtx = 0;
  let mainLastAnyCtx = 0;
  let anyFirstNonCompactCtx = 0;
  let anyLastNonCompactCtx = 0;
  let anyFirstCtx = 0;
  let anyLastCtx = 0;
  let firstValidCtxAgent = '';

  for (let i = 0; i < chronoSteps.length; i += 1) {
    const st = chronoSteps[i];
    if (!st || typeof st !== 'object') continue;

    const agentId = String(st.agentId || 'main');
    if (!agentsSeen.has(agentId)) {
      agentsSeen.add(agentId);
      agentIds.push(agentId);
    }

    const createdMs = Number(st.createdAtMs || 0);
    const durVal = Number(st.totalDurationSec ?? st.streamDurationSec ?? st.durationSec);
    const hasDur = Number.isFinite(durVal) && durVal >= 0;
    if (hasDur) {
      sumDurationSec += durVal;
      hasDurationSum = true;
    }
    if (Number.isFinite(createdMs) && createdMs > 0) {
      if (startTimeMs === 0 || createdMs < startTimeMs) startTimeMs = createdMs;
      let stepEndMs = hasDur && durVal > 0 ? createdMs + Math.round(durVal * 1000) : createdMs;
      const completedMs = Number(st.completedAtMs || 0);
      if (Number.isFinite(completedMs) && completedMs > stepEndMs) {
        stepEndMs = completedMs;
      }
      if (stepEndMs > endTimeMs) endTimeMs = stepEndMs;
    }

    const isCompact = isCompactionStep(st);
    if (isCompact) compactionCount += 1;

    if (st.anomaly && Number(st.anomaly.count) > 0) {
      anomalyCount += Number(st.anomaly.count);
      anomalyStepCount += 1;
      if (st.anomaly.severity === 'danger') {
        maxAnomalySeverity = 'danger';
      } else if (!maxAnomalySeverity) {
        maxAnomalySeverity = 'warn';
      }
    }

    const disp = resolveModelDisplayInfo(st, displaySettings, { fallback: '' });
    const modelLabel = disp.baseText || disp.text || st.modelLabel || st.modelShort || '';
    if (modelLabel && !modelsSeen.has(modelLabel)) {
      modelsSeen.add(modelLabel);
      modelsUsed.push(modelLabel);
    }

    if (!st.isFailedAttemptStep) {
      if (st.costUsd != null && Number.isFinite(Number(st.costUsd))) {
        totalCost += Math.max(0, Number(st.costUsd));
        pricedStepCount += 1;
      } else {
        unpricedStepCount += 1;
      }

      const inTok = Math.max(0, Number(st.inputTokens || 0));
      const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(st.outputTokens || 0));
      const thinkTok = Math.max(0, Number(st.thinkingTokens || 0));
      const respTok =
        st.responseTokens != null
          ? Math.max(0, Number(st.responseTokens))
          : Math.max(0, outTok - thinkTok);
      const stepTotal =
        st.totalTokens != null && Number.isFinite(Number(st.totalTokens))
          ? Math.max(0, Number(st.totalTokens))
          : inTok + cacheTok + outTok;

      inputTokens += inTok;
      cacheReadTokens += cacheTok;
      outputTokens += outTok;
      thinkingTokens += thinkTok;
      responseTokens += respTok;
      totalTokens += stepTotal;

      const ctxTok = getStepContextTokens(st);
      if (ctxTok > 0) {
        if (!firstValidCtxAgent) firstValidCtxAgent = agentId;
        if (anyFirstCtx === 0) anyFirstCtx = ctxTok;
        anyLastCtx = ctxTok;
        if (!isCompact) {
          if (anyFirstNonCompactCtx === 0) anyFirstNonCompactCtx = ctxTok;
          anyLastNonCompactCtx = ctxTok;
        }
        if (!st.isSubagent) {
          if (mainFirstAnyCtx === 0) mainFirstAnyCtx = ctxTok;
          mainLastAnyCtx = ctxTok;
          if (!isCompact) {
            if (mainFirstNonCompactCtx === 0) mainFirstNonCompactCtx = ctxTok;
            mainLastNonCompactCtx = ctxTok;
          }
        }
      }
    }
  }

  let wallClockSec = null;
  if (startTimeMs > 0 && endTimeMs > startTimeMs) {
    wallClockSec = +((endTimeMs - startTimeMs) / 1000).toFixed(1);
  } else if (hasDurationSum) {
    wallClockSec = +sumDurationSec.toFixed(1);
  } else if (startTimeMs > 0) {
    wallClockSec = 0;
  }

  let ctxStreamAgent = firstValidCtxAgent || 'main';
  let firstStepCtx = 0;
  let lastStepCtx = 0;
  if (effectiveUseRootTurn && (mainFirstNonCompactCtx > 0 || mainFirstAnyCtx > 0)) {
    ctxStreamAgent = 'main';
    firstStepCtx = mainFirstNonCompactCtx > 0 ? mainFirstNonCompactCtx : mainFirstAnyCtx;
    lastStepCtx = mainLastNonCompactCtx > 0 ? mainLastNonCompactCtx : mainLastAnyCtx;
  } else {
    firstStepCtx = anyFirstNonCompactCtx > 0 ? anyFirstNonCompactCtx : anyFirstCtx;
    lastStepCtx = anyLastNonCompactCtx > 0 ? anyLastNonCompactCtx : anyLastCtx;
  }

  const hasValidCtx = firstStepCtx > 0 && lastStepCtx > 0;
  let startContextTokens = hasValidCtx ? firstStepCtx : 0;
  const endContextTokens = hasValidCtx ? lastStepCtx : 0;
  if (hasValidCtx && !rawGroup.isReverted) {
    const prevRec = prevEndCtxByAgent.get(ctxStreamAgent);
    const isContiguousFromPrev =
      prevRec &&
      prevRec.endContextTokens > 0 &&
      (prevRec.isOrphan || prevRec.turnNumber + 1 === rawGroup.turnNumber);
    if (isContiguousFromPrev) {
      startContextTokens = prevRec.endContextTokens;
    }
    prevEndCtxByAgent.set(ctxStreamAgent, {
      endContextTokens,
      turnNumber: rawGroup.turnNumber,
      isOrphan: rawGroup.isOrphan,
    });
  }
  const contextDeltaTokens = hasValidCtx ? endContextTokens - startContextTokens : null;

  const totalPromptTokens = inputTokens + cacheReadTokens;
  const avgCacheHitPct =
    totalPromptTokens > 0 ? +((cacheReadTokens / totalPromptTokens) * 100).toFixed(1) : null;

  const allStepsUnpriced = pricedStepCount === 0 && unpricedStepCount > 0;
  const totalCostUsd = allStepsUnpriced ? null : +totalCost.toFixed(6);

  const promptText = formatRollupPromptText(rawGroup.promptClean, {
    hasMedia: rawGroup.hasMedia,
    mediaOnly: rawGroup.mediaOnly,
  });

  const childSteps = reverseOrder ? [...chronoSteps].reverse() : [...chronoSteps];

  return {
    turnId,
    turnNumber: rawGroup.turnNumber,
    isOrphan: rawGroup.isOrphan,
    isReverted: rawGroup.isReverted,
    isLatest: rawGroup.isLatest,
    promptText,
    promptClean: rawGroup.promptClean,
    promptRaw: rawGroup.promptRaw,
    hasMedia: rawGroup.hasMedia,
    mediaOnly: rawGroup.mediaOnly,
    stepCount: chronoSteps.length,
    startTimeMs,
    endTimeMs,
    wallClockSec,
    totalCostUsd,
    hasUnpricedSteps: unpricedStepCount > 0,
    unpricedStepCount,
    allStepsUnpriced,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    totalTokens,
    totalPromptTokens,
    startContextTokens,
    endContextTokens,
    contextDeltaTokens,
    avgCacheHitPct,
    compactionCount,
    anomalyCount,
    anomalyStepCount,
    maxAnomalySeverity,
    modelsUsed,
    agentIds,
    steps: childSteps,
  };
}

/**
 * Lightweight O(N) turn counter without allocating rolled-up metric summaries.
 *
 * @param {Array<object>} steps
 * @param {{ useRootTurn?: boolean }} [options]
 * @returns {number}
 */
export function countStepTurns(steps, { useRootTurn = undefined } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) return 0;
  return partitionChronologicalGroups(steps, useRootTurn).rawGroups.length;
}

/**
 * Pure O(N) grouping helper that chronologically partitions contiguous steps into user turns
 * and rolls up cost, tokens, net context delta, weighted cache hit rate, anomalies, and compactions.
 *
 * @param {Array<object>} filteredSteps
 * @param {{ reverseOrder?: boolean, useRootTurn?: boolean, displaySettings?: object }} [options]
 * @returns {Array<object>}
 */
export function groupStepsByTurn(
  filteredSteps,
  { reverseOrder = true, useRootTurn = undefined, displaySettings = {} } = {}
) {
  if (!Array.isArray(filteredSteps) || filteredSteps.length === 0) return [];

  const { rawGroups, effectiveUseRootTurn } = partitionChronologicalGroups(
    filteredSteps,
    useRootTurn
  );

  const prevEndCtxByAgent = new Map();
  const usedTurnIds = new Set();
  const turns = new Array(rawGroups.length);
  for (let i = 0; i < rawGroups.length; i += 1) {
    turns[i] = finalizeTurnGroup(rawGroups[i], i, {
      effectiveUseRootTurn,
      displaySettings,
      reverseOrder,
      prevEndCtxByAgent,
      usedTurnIds,
    });
  }

  return reverseOrder ? turns.reverse() : turns;
}

/**
 * Filters steps by quick diagnostic chips and search query in turn-aware fashion:
 * a search query matches if it hits either the turn's prompt text or any step inside the turn,
 * while preserving exact rolled-up metrics for the matched subset of steps.
 *
 * @param {Array<object>} steps
 * @param {{ query?: string, quickChip?: string, anomalyKindFilter?: string, displaySettings?: object, reverseOrder?: boolean, useRootTurn?: boolean }} [options]
 * @returns {{ turns: Array<object>, matchedSteps: Array<object> }}
 */
export function filterAndGroupStepsByTurn(
  steps,
  {
    query = '',
    quickChip = '',
    anomalyKindFilter = '',
    displaySettings = {},
    reverseOrder = true,
    useRootTurn = undefined,
  } = {}
) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { turns: [], matchedSteps: [] };
  }

  const rawTerms = String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const hasChipFilter = Boolean(String(quickChip || '').trim() || String(anomalyKindFilter || '').trim());

  if (rawTerms.length === 0 && !hasChipFilter) {
    const turns = groupStepsByTurn(steps, {
      reverseOrder,
      useRootTurn,
      displaySettings,
    });
    const matchedSteps = [];
    for (let i = 0; i < turns.length; i += 1) {
      const childList = turns[i].steps;
      for (let j = 0; j < childList.length; j += 1) {
        matchedSteps.push(childList[j]);
      }
    }
    return { turns, matchedSteps };
  }

  const { rawGroups, effectiveUseRootTurn } = partitionChronologicalGroups(steps, useRootTurn);
  const prevEndCtxByAgent = new Map();
  const usedTurnIds = new Set();
  const keptTurns = [];
  const matchedSteps = [];

  for (let i = 0; i < rawGroups.length; i += 1) {
    const raw = rawGroups[i];
    const chipPassing = hasChipFilter
      ? filterStepsBySearchAndChip(raw.steps, {
          query: '',
          quickChip,
          anomalyKindFilter,
          displaySettings,
        })
      : raw.steps;
    if (chipPassing.length === 0) continue;

    let keptSteps = chipPassing;
    if (rawTerms.length > 0) {
      const promptText = formatRollupPromptText(raw.promptClean, {
        hasMedia: raw.hasMedia,
        mediaOnly: raw.mediaOnly,
      });
      const turnHaystack = [
        raw.isOrphan ? '' : `t#${raw.turnNumber}`,
        promptText,
        raw.promptClean,
        raw.promptRaw,
      ]
        .join(' ')
        .toLowerCase();

      let promptMatchedAll = true;
      for (let tIdx = 0; tIdx < rawTerms.length; tIdx += 1) {
        if (!turnHaystack.includes(rawTerms[tIdx])) {
          promptMatchedAll = false;
          break;
        }
      }

      keptSteps = promptMatchedAll
        ? chipPassing
        : filterStepsBySearchAndChip(chipPassing, {
            query,
            quickChip: '',
            anomalyKindFilter: '',
            displaySettings,
          });
      if (keptSteps.length === 0) continue;
    }

    const finalized = finalizeTurnGroup(
      {
        ...raw,
        anchorStep: raw.steps[0],
        steps: keptSteps,
      },
      i,
      {
        effectiveUseRootTurn,
        displaySettings,
        reverseOrder,
        prevEndCtxByAgent,
        usedTurnIds,
      }
    );
    keptTurns.push(finalized);
  }

  if (reverseOrder) {
    keptTurns.reverse();
  }
  for (let i = 0; i < keptTurns.length; i += 1) {
    const childList = keptTurns[i].steps;
    for (let j = 0; j < childList.length; j += 1) {
      matchedSteps.push(childList[j]);
    }
  }
  return { turns: keptTurns, matchedSteps };
}

function getTurnSortMetric(turn, sortKey) {
  switch (sortKey) {
    case 'step':
      return turn.isOrphan ? 0 : turn.turnNumber;
    case 'time':
      return turn.startTimeMs > 0 ? turn.startTimeMs : null;
    case 'cost':
      return turn.totalCostUsd;
    case 'duration':
      return turn.wallClockSec;
    case 'cache':
      return turn.avgCacheHitPct;
    case 'tokens_combo':
      return turn.endContextTokens > 0 ? turn.endContextTokens : null;
    case 'tokens_io_cache':
    case 'tokens_custom':
      return turn.totalTokens > 0 ? turn.totalTokens : null;
    case 'input_tokens':
      return turn.inputTokens;
    case 'cache_tokens':
      return turn.cacheReadTokens;
    case 'output_tokens':
      return turn.outputTokens;
    case 'model':
      return turn.modelsUsed[0] ? turn.modelsUsed[0].toLowerCase() : null;
    default:
      return null;
  }
}

/**
 * Sorts turn groups by a step-table column key when the user applies an explicit column sort.
 * Null metrics always sink to the bottom, preserving original turn order on ties.
 *
 * @param {Array<object>} turns
 * @param {string} sortKey
 * @param {'asc'|'desc'|''} sortDir
 * @param {{ sortChildSteps?: (steps: Array<object>) => Array<object> }} [options]
 * @returns {Array<object>}
 */
export function sortTurnGroups(turns, sortKey, sortDir, { sortChildSteps = null } = {}) {
  if (!Array.isArray(turns) || turns.length === 0) return [];
  if (!sortKey || (sortDir !== 'asc' && sortDir !== 'desc')) return turns;

  const withSortedChildren =
    typeof sortChildSteps === 'function'
      ? turns.map((turn) => ({
          ...turn,
          steps: sortChildSteps(turn.steps),
        }))
      : [...turns];

  if (sortKey === 'step' || sortKey === 'time') {
    return withSortedChildren;
  }

  const mul = sortDir === 'asc' ? 1 : -1;
  const decorated = withSortedChildren.map((turn, origIdx) => ({
    turn,
    origIdx,
    val: getTurnSortMetric(turn, sortKey),
  }));

  decorated.sort((a, b) => {
    const aNull = a.val === null || a.val === undefined;
    const bNull = b.val === null || b.val === undefined;
    if (aNull && bNull) return a.origIdx - b.origIdx;
    if (aNull) return 1;
    if (bNull) return -1;
    let cmp = 0;
    if (typeof a.val === 'string' || typeof b.val === 'string') {
      cmp = String(a.val).localeCompare(String(b.val));
    } else {
      cmp = Number(a.val) - Number(b.val);
    }
    if (cmp !== 0) return cmp * mul;
    return a.origIdx - b.origIdx;
  });

  return decorated.map((d) => d.turn);
}
