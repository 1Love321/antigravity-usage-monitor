/** @fileoverview SQLite/远端增量游标、后台任务与实时动作摘要。 */

import {
  collectOrchestratorExecModelsFromRaw,
  extractSubagentRefsFromSteps,
  findLastExplicitDonorStep,
  isUserInputRawStep,
  resolveTurnTaskStepsFromRaw,
} from './trajectory-steps.mjs';
import { extractLiveActivity, getMaxMeaningfulStepIndex } from '../metrics/activity.mjs';
import { readLocalSqliteActiveTasks } from '../storage/sqlite/native-live.mjs';
import { readTranscriptTailSteps } from './transcript-recovery.mjs';

export const liveActivityMemo = new Map();
export const sqliteIncrementalCursorMap = new Map();
const MAX_SQLITE_INCREMENTAL_CURSORS = 32;
export const remoteIncrementalCursorMap = new Map();
const MAX_REMOTE_INCREMENTAL_CURSORS = 32;
export const activeTasksMemo = new Map();
const MAX_ACTIVE_TASKS_MEMO = 32;
export const sqliteReconciledInputSigMap = new Map();
const MAX_SQLITE_RECONCILED_SIGS = 512;

export function recordSqliteReconciledInputSig(cidLower, dbPath, inputSig, finalSig) {
  if (!cidLower || !dbPath || !inputSig || !finalSig) return;
  if (inputSig === finalSig) {
    sqliteReconciledInputSigMap.delete(cidLower);
    return;
  }
  sqliteReconciledInputSigMap.delete(cidLower);
  if (sqliteReconciledInputSigMap.size >= MAX_SQLITE_RECONCILED_SIGS) {
    const oldestKey = sqliteReconciledInputSigMap.keys().next().value;
    if (oldestKey !== undefined) sqliteReconciledInputSigMap.delete(oldestKey);
  }
  sqliteReconciledInputSigMap.set(cidLower, { dbPath, inputSig, finalSig });
}

export function matchesSqliteReconciledInputSig(cidLower, dbPath, inputSig, cachedSig) {
  if (!cidLower || !dbPath || !inputSig || !cachedSig) return false;
  const rec = sqliteReconciledInputSigMap.get(cidLower);
  return Boolean(rec && rec.dbPath === dbPath && rec.inputSig === inputSig && rec.finalSig === cachedSig);
}
export function setSqliteIncrementalCursor(cidLower, cursor) {
  if (!cidLower) return;
  sqliteIncrementalCursorMap.delete(cidLower);
  if (!cursor) return;
  if (sqliteIncrementalCursorMap.size >= MAX_SQLITE_INCREMENTAL_CURSORS) {
    const oldestKey = sqliteIncrementalCursorMap.keys().next().value;
    if (oldestKey !== undefined) sqliteIncrementalCursorMap.delete(oldestKey);
  }
  sqliteIncrementalCursorMap.set(cidLower, cursor);
}

export function setRemoteIncrementalCursor(cursorKey, cursor) {
  if (!cursorKey) return;
  remoteIncrementalCursorMap.delete(cursorKey);
  if (!cursor) return;
  if (remoteIncrementalCursorMap.size >= MAX_REMOTE_INCREMENTAL_CURSORS) {
    const oldestKey = remoteIncrementalCursorMap.keys().next().value;
    if (oldestKey !== undefined) remoteIncrementalCursorMap.delete(oldestKey);
  }
  remoteIncrementalCursorMap.set(cursorKey, cursor);
}

export function readCachedActiveBackgroundTasks(cidLower, dbPath, diskFileSig) {
  if (!cidLower || !dbPath) return [];
  const sig = String(diskFileSig || '');
  const cached = activeTasksMemo.get(cidLower);
  if (cached && cached.dbPath === dbPath && sig && cached.diskFileSig === sig) {
    return cached.tasks;
  }
  const tasks = readLocalSqliteActiveTasks(dbPath);
  if (activeTasksMemo.size >= MAX_ACTIVE_TASKS_MEMO && !activeTasksMemo.has(cidLower)) {
    const oldestKey = activeTasksMemo.keys().next().value;
    if (oldestKey !== undefined) activeTasksMemo.delete(oldestKey);
  }
  activeTasksMemo.set(cidLower, { dbPath, diskFileSig: sig, tasks });
  return tasks;
}

/**
 * 为已完整解析的本地 SQLite 会话构建无损增量尾读游标：
 * 切点落在倒数第 3 条已完成且非压缩的模型步（`M_cut`），保证 `M_cut` 及之前的所有步骤均已闭合
 * （不会再挂接尾部错误、不会触发末尾 `contextBreakdown` 回填、也不等待后向压缩捐赠者）。
 */
export function buildSqliteIncrementalCursor({
  trajRes,
  rawSteps,
  generatorMeta,
  extractedSteps,
  mergedSteps,
  subagentRefs,
  rpcSwarmMeta,
  prevCursor = null,
}) {
  if (!trajRes || trajRes.hasForeignOriginSteps || rpcSwarmMeta) {
    return null;
  }
  if (!Array.isArray(extractedSteps) || extractedSteps.length < 8) {
    return null;
  }
  if (!Array.isArray(mergedSteps) || mergedSteps.some((st) => Boolean(st?.isReverted))) {
    return null;
  }

  // 仅当存在至少 2 条后续模型步保护切点且切点与下一模型步之间无悬挂错误步时才切分，保证前缀 100% 不可变
  const errorRawIdxSet = new Set();
  for (const s of rawSteps || []) {
    const t = String(s?.type || '').trim().toUpperCase();
    if (
      t === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' ||
      t === 'ERROR_MESSAGE' ||
      Boolean(s?.errorMessage && typeof s.errorMessage === 'object')
    ) {
      const eIdx = Number(s?.idx ?? s?.metadata?.sourceTrajectoryStepInfo?.stepIndex);
      if (Number.isFinite(eIdx)) errorRawIdxSet.add(eIdx);
    }
  }
  const hasErrorBetween = (afterIdx, beforeIdx) => {
    if (errorRawIdxSet.size === 0) return false;
    for (const eIdx of errorRawIdxSet) {
      if (eIdx > afterIdx && eIdx < beforeIdx) return true;
    }
    return false;
  };
  let cutModelPos = -1;
  indexSqliteIncrementalPrefix();
  if (cutModelPos < 4) return null;

  const cutStep = extractedSteps[cutModelPos];
  const stableRawIdx = Math.floor(Number(cutStep.stepIndex));

  // 统计 rawSteps 中 idx <= stableRawIdx 的精确行数及切点前的原始信息
  let stableRawRowCount = 0;
  let prefixSubagentRefs = [];
  let hasHumanUserTurn = Boolean(prevCursor?.hasHumanUserTurn);
  let lastCompactionStepIdx = Number.isFinite(Number(prevCursor?.lastCompactionStepIdx))
    ? Number(prevCursor.lastCompactionStepIdx)
    : -1;
  if (prevCursor && trajRes.incremental) {
    let addedPrefixRows = 0;
    const newlyFrozenRaw = [];
    for (const s of rawSteps || []) {
      const idx = Number(s?.idx ?? s?.metadata?.sourceTrajectoryStepInfo?.stepIndex);
      if (!Number.isFinite(idx) || idx > stableRawIdx) break;
      addedPrefixRows += 1;
      newlyFrozenRaw.push(s);
      if (
        !hasHumanUserTurn &&
        (s?.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
          s?.type === 'USER_INPUT' ||
          (s?.userInput && typeof s.userInput === 'object'))
      ) {
        hasHumanUserTurn = true;
      }
    }
    if (addedPrefixRows === 0) {
      // 切点尚未前移，直接沿用原切点仅刷新 stepsRef 与最新任务步骤清单
      const nextTaskSteps = resolveTurnTaskStepsFromRaw(rawSteps, prevCursor.lastTaskSteps || null);
      return {
        ...prevCursor,
        stepsRef: new WeakRef(mergedSteps),
        ...(nextTaskSteps ? { lastTaskSteps: nextTaskSteps } : { lastTaskSteps: null }),
      };
    }
    stableRawRowCount = prevCursor.stableRawRowCount + addedPrefixRows;
    const mergedRefs = Array.isArray(prevCursor.prefixSubagentRefs)
      ? prevCursor.prefixSubagentRefs.slice()
      : [];
    const seen = new Set(mergedRefs.map((r) => r.cascadeId));
    for (const r of extractSubagentRefsFromSteps(newlyFrozenRaw)) {
      if (!seen.has(r.cascadeId)) {
        seen.add(r.cascadeId);
        mergedRefs.push(r);
      }
    }
    prefixSubagentRefs = mergedRefs;
  } else {
    if (!Array.isArray(rawSteps) || rawSteps.length < 64) {
      return null;
    }
    const prefixRaw = [];
    for (const s of rawSteps) {
      const idx = Number(s?.idx ?? s?.metadata?.sourceTrajectoryStepInfo?.stepIndex);
      if (!Number.isFinite(idx) || idx > stableRawIdx) break;
      prefixRaw.push(s);
      if (
        !hasHumanUserTurn &&
        (s?.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
          s?.type === 'USER_INPUT' ||
          (s?.userInput && typeof s.userInput === 'object'))
      ) {
        hasHumanUserTurn = true;
      }
    }
    if (prefixRaw.length === 0) return null;
    stableRawRowCount = prefixRaw.length;
    prefixSubagentRefs = extractSubagentRefsFromSteps(prefixRaw);
  }

  for (let i = 0; i <= cutModelPos; i += 1) {
    const st = extractedSteps[i];
    if (st?.isCompactionStep && Number.isFinite(Number(st.stepIndex))) {
      lastCompactionStepIdx = Math.max(lastCompactionStepIdx, Number(st.stepIndex));
    }
  }

  const stableModelStepsCount = cutModelPos + 1;
  const turnCounter = Number.isFinite(Number(cutStep.turnIndex)) ? Number(cutStep.turnIndex) : 0;
  const activeTurnIndex = cutStep.turnIndex ?? null;
  const orchSet = new Set([
    ...(Array.isArray(prevCursor?.orchestratorExecModels) ? prevCursor.orchestratorExecModels : []),
    ...collectOrchestratorExecModelsFromRaw(rawSteps, generatorMeta),
  ]);

  // 保留最近 4 条 gen_metadata 留给下次增量查询重读，确保边界步总能命中对应 gen_metadata
  const stableMaxGenIdx = Math.max(-1, Number(trajRes.maxGenIdx ?? -1) - 4);
  const lastTaskSteps = resolveTurnTaskStepsFromRaw(
    rawSteps,
    prevCursor?.lastTaskSteps || null
  );

  return {
    stepsRef: new WeakRef(mergedSteps),
    stableRawIdx,
    stableRawRowCount,
    stableModelStepsCount,
    stableMaxGenIdx,
    turnCounter,
    activeTurnIndex,
    hasHumanUserTurn,
    lastCompactionStepIdx,
    lastKnownGmStepIdx: stableRawIdx,
    orchestratorExecModels: Array.from(orchSet),
    lastExplicitDonorStep: findLastExplicitDonorStep(extractedSteps, stableModelStepsCount),
    lastTaskSteps,
    prefixSubagentRefs,
    isChildTrajectory: Boolean(trajRes.isChildTrajectory),
    isSideQuestion: Boolean(trajRes.isSideQuestion),
    trajectoryType: Number(trajRes.trajectoryType || 0),
    forkParentConversationId: trajRes.forkParentConversationId || '',
    firstOwnUserPrompt: trajRes.firstOwnUserPrompt || '',
    rootConversationId: trajRes.rootConversationId || '',
    parentConversationId: trajRes.parentConversationId || '',
    trajectoryMetadata: trajRes.trajectory?.metadata || null,
  };

  function indexSqliteIncrementalPrefix() {
    for (let i = extractedSteps.length - 3; i >= 0; i -= 1) {
      const cand = extractedSteps[i];
      const nextModel = extractedSteps[i + 1];
      if (
        cand &&
        cand.isComplete === true &&
        !cand.isCompactionStep &&
        !cand.isFailedAttemptStep &&
        Number.isFinite(Number(cand.stepIndex)) &&
        Number.isFinite(Number(nextModel?.stepIndex)) &&
        !hasErrorBetween(Number(cand.stepIndex), Number(nextModel.stepIndex))
      ) {
        cutModelPos = i;
        break;
      }
    }
  }
}

export function buildRemoteIncrementalCursor({
  trajRes,
  rawSteps,
  rawStepsUnfilteredLen,
  generatorMeta,
  extractedSteps,
  mergedSteps,
  rpcSwarmMeta,
  prevCursor = null,
}) {
  if (!trajRes || rpcSwarmMeta) return null;
  if (!Array.isArray(extractedSteps) || extractedSteps.length < 4) return null;
  if (!Array.isArray(mergedSteps) || mergedSteps.some((st) => Boolean(st?.isReverted))) {
    return null;
  }
  if (!trajRes.incremental && rawSteps.length !== rawStepsUnfilteredLen) {
    return null;
  }
  if (!prevCursor && (!Array.isArray(rawSteps) || rawSteps.length < 16)) {
    return null;
  }

  const baseOffset = prevCursor && trajRes.incremental ? Number(prevCursor.stableRawStepOffset || 0) : 0;
  const errorRawIdxSet = new Set();
  for (let i = 0; i < (rawSteps || []).length; i += 1) {
    const s = rawSteps[i];
    const t = String(s?.type || '').trim().toUpperCase();
    if (
      t === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' ||
      t === 'ERROR_MESSAGE' ||
      Boolean(s?.errorMessage && typeof s.errorMessage === 'object')
    ) {
      const eIdx = Number(s?.idx ?? s?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? baseOffset + i);
      if (Number.isFinite(eIdx)) errorRawIdxSet.add(eIdx);
    }
  }
  const hasErrorBetween = (afterIdx, beforeIdx) => {
    if (errorRawIdxSet.size === 0) return false;
    for (const eIdx of errorRawIdxSet) {
      if (eIdx > afterIdx && eIdx < beforeIdx) return true;
    }
    return false;
  };
  let cutModelPos = -1;
  indexRemoteIncrementalPrefix();
  if (cutModelPos < 2) return null;

  const cutStep = extractedSteps[cutModelPos];
  const stableRawIdx = Math.floor(Number(cutStep.stepIndex));
  const stableRawStepOffset = stableRawIdx + 1;

  const computeNextGenMetaOffset = () => {
    const gmList = Array.isArray(generatorMeta) ? generatorMeta : [];
    const prevOff = Math.max(0, Math.floor(Number(prevCursor?.stableGenMetaOffset || 0)));
    if (!prevCursor || !trajRes.incremental) {
      return Math.max(0, gmList.length - 8);
    }
    if (gmList.length === 0) {
      return prevOff;
    }
    const firstIndices = Array.isArray(gmList[0]?.stepIndices)
      ? gmList[0].stepIndices.map(Number).filter(Number.isFinite)
      : [];
    const firstGmStepIdx = firstIndices.length > 0 ? Math.max(...firstIndices) : NaN;
    const serverIgnoredGmOffset =
      prevOff >= 16 &&
      Number.isFinite(firstGmStepIdx) &&
      firstGmStepIdx >= 0 &&
      firstGmStepIdx < Math.max(0, stableRawIdx - 500) &&
      gmList.length >= prevOff;
    const totalGenMetaCount = serverIgnoredGmOffset ? gmList.length : prevOff + gmList.length;
    return Math.max(0, totalGenMetaCount - 8);
  };

  let prefixSubagentRefs = [];
  let hasHumanUserTurn = Boolean(prevCursor?.hasHumanUserTurn);
  let lastCompactionStepIdx = Number.isFinite(Number(prevCursor?.lastCompactionStepIdx))
    ? Number(prevCursor.lastCompactionStepIdx)
    : -1;
  if (prevCursor && trajRes.incremental) {
    const newlyFrozenRaw = [];
    for (let i = 0; i < (rawSteps || []).length; i += 1) {
      const s = rawSteps[i];
      const idx = Number(s?.idx ?? s?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? baseOffset + i);
      if (!Number.isFinite(idx) || idx > stableRawIdx) break;
      newlyFrozenRaw.push(s);
      if (
        !hasHumanUserTurn &&
        (s?.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
          s?.type === 'USER_INPUT' ||
          (s?.userInput && typeof s.userInput === 'object'))
      ) {
        hasHumanUserTurn = true;
      }
    }
    const nextTaskSteps = resolveTurnTaskStepsFromRaw(rawSteps, prevCursor.lastTaskSteps || null);
    if (newlyFrozenRaw.length === 0) {
      const refreshedGenMetaOffset = computeNextGenMetaOffset();
      return {
        ...prevCursor,
        stepsRef: new WeakRef(mergedSteps),
        stableGenMetaOffset: Math.max(
          Math.max(0, Math.floor(Number(prevCursor.stableGenMetaOffset || 0))),
          refreshedGenMetaOffset
        ),
        lastTaskSteps: nextTaskSteps || null,
      };
    }
    const mergedRefs = Array.isArray(prevCursor.prefixSubagentRefs)
      ? prevCursor.prefixSubagentRefs.slice()
      : [];
    const seen = new Set(mergedRefs.map((r) => r.cascadeId));
    for (const r of extractSubagentRefsFromSteps(newlyFrozenRaw)) {
      if (!seen.has(r.cascadeId)) {
        seen.add(r.cascadeId);
        mergedRefs.push(r);
      }
    }
    prefixSubagentRefs = mergedRefs;
  } else {
    const prefixRaw = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const s = rawSteps[i];
      const idx = Number(s?.idx ?? s?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? i);
      if (!Number.isFinite(idx) || idx > stableRawIdx) break;
      prefixRaw.push(s);
      if (
        !hasHumanUserTurn &&
        (s?.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
          s?.type === 'USER_INPUT' ||
          (s?.userInput && typeof s.userInput === 'object'))
      ) {
        hasHumanUserTurn = true;
      }
    }
    if (prefixRaw.length === 0) return null;
    prefixSubagentRefs = extractSubagentRefsFromSteps(prefixRaw);
  }

  for (let i = 0; i <= cutModelPos; i += 1) {
    const st = extractedSteps[i];
    if (st?.isCompactionStep && st.stepIndex != null && Number.isFinite(Number(st.stepIndex))) {
      lastCompactionStepIdx = Math.max(lastCompactionStepIdx, Number(st.stepIndex));
    }
  }

  const stableModelStepsCount = cutModelPos + 1;
  const turnCounter = Number.isFinite(Number(cutStep.turnIndex)) ? Number(cutStep.turnIndex) : 0;
  const activeTurnIndex = cutStep.turnIndex ?? null;
  const orchSet = new Set([
    ...(Array.isArray(prevCursor?.orchestratorExecModels) ? prevCursor.orchestratorExecModels : []),
    ...collectOrchestratorExecModelsFromRaw(rawSteps, generatorMeta),
  ]);
  const stableGenMetaOffset = computeNextGenMetaOffset();
  const lastTaskSteps = resolveTurnTaskStepsFromRaw(
    rawSteps,
    prevCursor?.lastTaskSteps || null
  );

  return {
    stepsRef: new WeakRef(mergedSteps),
    stableRawIdx,
    stableRawStepOffset,
    stableModelStepsCount,
    stableGenMetaOffset,
    turnCounter,
    activeTurnIndex,
    hasHumanUserTurn,
    lastCompactionStepIdx,
    lastKnownGmStepIdx: stableRawIdx,
    orchestratorExecModels: Array.from(orchSet),
    lastExplicitDonorStep: findLastExplicitDonorStep(extractedSteps, stableModelStepsCount),
    lastTaskSteps,
    prefixSubagentRefs,
    isSideQuestion: Boolean(trajRes.isSideQuestion),
    trajectoryType: Number(trajRes.trajectoryType || trajRes.trajectory?.trajectoryType || 0),
    forkParentConversationId: trajRes.forkParentConversationId || '',
    firstOwnUserPrompt: trajRes.firstOwnUserPrompt || '',
    trajectoryMetadata: trajRes.trajectory?.metadata || null,
  };

  function indexRemoteIncrementalPrefix() {
    for (let i = extractedSteps.length - 3; i >= 0; i -= 1) {
      const cand = extractedSteps[i];
      const nextModel = extractedSteps[i + 1];
      if (
        cand &&
        cand.isComplete === true &&
        !cand.isCompactionStep &&
        !cand.isFailedAttemptStep &&
        cand.stepIndex != null &&
        Number.isFinite(Number(cand.stepIndex)) &&
        nextModel?.stepIndex != null &&
        Number.isFinite(Number(nextModel.stepIndex)) &&
        Number(cand.stepIndex) < Number(nextModel.stepIndex) &&
        !hasErrorBetween(Number(cand.stepIndex), Number(nextModel.stepIndex))
      ) {
        cutModelPos = i;
        break;
      }
    }
  }
}

function compactRemoteTrajectoryMetadata(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const out = {};
  if (meta.parentConversationId) out.parentConversationId = String(meta.parentConversationId);
  if (meta.rootConversationId) out.rootConversationId = String(meta.rootConversationId);
  if (meta.subagentSpec && typeof meta.subagentSpec === 'object') {
    const cleanSpec = { ...meta.subagentSpec };
    delete cleanSpec.initialPrompt;
    out.subagentSpec = cleanSpec;
  }
  if (meta.agentScript && typeof meta.agentScript === 'object' && meta.agentScript.name) {
    out.agentScript = { name: String(meta.agentScript.name) };
  }
  if (meta.createdAt) out.createdAt = meta.createdAt;
  if (meta.createdTime) out.createdTime = meta.createdTime;
  return Object.keys(out).length > 0 ? out : null;
}

export function serializeRemoteIncMeta(cursor) {
  if (!cursor || typeof cursor !== 'object') return null;
  if (!Number.isFinite(Number(cursor.stableRawIdx)) || !Number.isFinite(Number(cursor.stableRawStepOffset))) {
    return null;
  }
  const compactMeta = compactRemoteTrajectoryMetadata(cursor.trajectoryMetadata);
  return {
    v: 1,
    stableRawIdx: Math.floor(Number(cursor.stableRawIdx)),
    stableRawStepOffset: Math.floor(Number(cursor.stableRawStepOffset)),
    stableGenMetaOffset: Math.max(0, Math.floor(Number(cursor.stableGenMetaOffset || 0))),
    hasHumanUserTurn: Boolean(cursor.hasHumanUserTurn),
    lastCompactionStepIdx: Number.isFinite(Number(cursor.lastCompactionStepIdx))
      ? Number(cursor.lastCompactionStepIdx)
      : -1,
    orchestratorExecModels: Array.isArray(cursor.orchestratorExecModels)
      ? cursor.orchestratorExecModels.slice(0, 16)
      : [],
    isSideQuestion: Boolean(cursor.isSideQuestion),
    trajectoryType: Number(cursor.trajectoryType || 0),
    forkParentConversationId: String(cursor.forkParentConversationId || ''),
    ...(compactMeta ? { trajectoryMetadata: compactMeta } : {}),
  };
}

export function buildSeedRemoteIncrementalCursorFromCachedEntry(prev, conv = null) {
  if (!prev || typeof prev !== 'object') return null;
  if (prev._coldSteps) return null;
  if (prev.offlineTranscriptFallback || prev.swarmMeta) return null;
  if (!Array.isArray(prev.steps) || prev.steps.length < 4) return null;
  if (!Array.isArray(prev.subagentRefs)) return null;
  if (
    !prev.contextLimitTelemetry ||
    !prev.speedClearedTelemetry ||
    !prev.turnRailTelemetry ||
    Number(prev.contextGroupsTelemetry || 0) < 3 ||
    Number(prev.anomalyTelemetry || 0) < 2 ||
    Number(prev.contextDetailsTelemetry || 0) < 1 ||
    !prev.imageGenTelemetry
  ) {
    return null;
  }
  const lastStepIdx = prev.steps[prev.steps.length - 1]?.stepIndex;
  const rawCount = Math.max(
    Number(prev.rawStepCount || 0),
    Number(conv?.rawStepCount || 0),
    lastStepIdx != null && Number.isFinite(Number(lastStepIdx)) ? Number(lastStepIdx) + 1 : 0
  );
  if (rawCount < 16) return null;
  if (prev.steps.some((st) => Boolean(st?.isReverted))) return null;

  let cutModelPos = -1;
  for (let i = prev.steps.length - 3; i >= 0; i -= 1) {
    const cand = prev.steps[i];
    const nextModel = prev.steps[i + 1];
    if (
      cand &&
      cand.isComplete === true &&
      !cand.isCompactionStep &&
      !cand.isFailedAttemptStep &&
      cand.stepIndex != null &&
      Number.isFinite(Number(cand.stepIndex)) &&
      nextModel?.stepIndex != null &&
      Number.isFinite(Number(nextModel.stepIndex)) &&
      Number(cand.stepIndex) < Number(nextModel.stepIndex) &&
      !nextModel?.anomaly
    ) {
      cutModelPos = i;
      break;
    }
  }
  if (cutModelPos < 2) return null;

  const cutStep = prev.steps[cutModelPos];
  const stableRawIdx = Math.floor(Number(cutStep.stepIndex));
  const stableRawStepOffset = stableRawIdx + 1;
  const stableModelStepsCount = cutModelPos + 1;

  const savedMeta =
    prev.remoteIncMeta && typeof prev.remoteIncMeta === 'object' ? prev.remoteIncMeta : null;
  const savedGenMetaOffset = Number(savedMeta?.stableGenMetaOffset);
  const savedRawOffset = Number(savedMeta?.stableRawStepOffset);
  const stableGenMetaOffset =
    Number.isFinite(savedGenMetaOffset) &&
    savedGenMetaOffset >= 0 &&
    Number.isFinite(savedRawOffset) &&
    savedRawOffset <= stableRawStepOffset
      ? Math.floor(savedGenMetaOffset)
      : 0;

  let lastCompactionStepIdx = Number.isFinite(Number(savedMeta?.lastCompactionStepIdx))
    ? Number(savedMeta.lastCompactionStepIdx)
    : -1;
  let hasHumanUserTurn = Boolean(savedMeta?.hasHumanUserTurn);
  for (let i = 0; i <= cutModelPos; i += 1) {
    const st = prev.steps[i];
    if (st?.isCompactionStep && st.stepIndex != null && Number.isFinite(Number(st.stepIndex))) {
      lastCompactionStepIdx = Math.max(lastCompactionStepIdx, Number(st.stepIndex));
    }
    if (
      !hasHumanUserTurn &&
      (Number(st?.turnIndex) > 0 || Boolean(st?.turnPrompt || st?.turnPromptClean))
    ) {
      hasHumanUserTurn = true;
    }
  }

  const fallbackTrajectoryMeta = compactRemoteTrajectoryMetadata({
    parentConversationId: prev.parentConversationId || conv?.parentConversationId || '',
    rootConversationId: prev.rootConversationId || conv?.rootConversationId || '',
    subagentSpec: prev.subagentSpec || conv?.subagentSpec || null,
    agentScript: prev.agentScriptName
      ? { name: prev.agentScriptName }
      : conv?.agentScriptName
        ? { name: conv.agentScriptName }
        : null,
    createdAt: prev.createdTimeMs ? new Date(prev.createdTimeMs).toISOString() : '',
  });

  return {
    stepsRef: new WeakRef(prev.steps),
    stableRawIdx,
    stableRawStepOffset,
    stableModelStepsCount,
    stableGenMetaOffset,
    turnCounter: Number.isFinite(Number(cutStep.turnIndex)) ? Number(cutStep.turnIndex) : 0,
    activeTurnIndex: cutStep.turnIndex ?? null,
    hasHumanUserTurn,
    lastCompactionStepIdx,
    lastKnownGmStepIdx: stableRawIdx,
    orchestratorExecModels: Array.isArray(savedMeta?.orchestratorExecModels)
      ? savedMeta.orchestratorExecModels.slice()
      : [],
    lastExplicitDonorStep: findLastExplicitDonorStep(prev.steps, stableModelStepsCount),
    lastTaskSteps: null,
    prefixSubagentRefs: prev.subagentRefs.slice(),
    isSideQuestion: Boolean(savedMeta?.isSideQuestion ?? prev.isSideQuestion ?? conv?.isSideQuestion),
    trajectoryType: Number(savedMeta?.trajectoryType || 0),
    forkParentConversationId: String(savedMeta?.forkParentConversationId || ''),
    firstOwnUserPrompt: '',
    trajectoryMetadata: savedMeta?.trajectoryMetadata || fallbackTrajectoryMeta,
  };
}

function scoreLiveActivitySpecificity(act) {
  if (!act || typeof act !== 'object') return 0;
  const sig = String(act.signature || '');
  if (sig.startsWith('compacting:') || sig.startsWith('compacting-done:')) {
    return 5;
  }
  if (
    sig.startsWith('planner-tool:') ||
    sig.startsWith('step-run:') ||
    sig.startsWith('pending-tool:') ||
    sig.startsWith('bg-task:')
  ) {
    return 4;
  }
  if (
    sig.startsWith('responding:') ||
    sig.startsWith('thinking:') ||
    sig.startsWith('responding-done:') ||
    sig.startsWith('thinking-done:')
  ) {
    return 3;
  }
  if (
    sig.startsWith('post-tool-think:') ||
    sig.startsWith('post-step-tool:')
  ) {
    return 2;
  }
  return 1;
}

export function resolveBestLiveActivity(
  cascadeId,
  rpcRawSteps,
  isRunning,
  fallbackMs,
  { isRemote = false, liveActivityMemoMap = liveActivityMemo, fallbackTaskSteps = null } = {}
) {
  if (!isRunning) return null;
  const hasRpcSteps = Array.isArray(rpcRawSteps) && rpcRawSteps.length > 0;
  const rpcAct = hasRpcSteps ? extractLiveActivity(rpcRawSteps, true, fallbackMs) : null;
  const transcriptSteps = isRemote ? [] : readTranscriptTailSteps(cascadeId);
  const transcriptAct =
    transcriptSteps.length > 0 ? extractLiveActivity(transcriptSteps, true, fallbackMs) : null;

  const hasUserTurnAfter = (steps, afterIdx) =>
    Array.isArray(steps) &&
    steps.some((st) => {
      const idx = Number(
        st?.step_index ?? st?.stepIndex ?? st?.idx ?? st?.metadata?.sourceTrajectoryStepInfo?.stepIndex
      );
      return isUserInputRawStep(st) && Number.isFinite(idx) && idx > afterIdx;
    });

  const attachTaskSteps = (winner, ...candidates) => {
    if (!winner || winner.taskSteps) return winner;
    for (const cand of candidates) {
      if (cand && Number(cand.total) > 0) {
        return { ...winner, taskSteps: cand };
      }
    }
    return winner;
  };

  if (rpcAct && transcriptAct) {
    const rpcIsBgTask = String(rpcAct.signature || '').startsWith('bg-task:');
    const rpcScore = scoreLiveActivitySpecificity(rpcAct);
    const transScore = scoreLiveActivitySpecificity(transcriptAct);
    const rpcStepIdx = getMaxMeaningfulStepIndex(rpcRawSteps);
    const transStepIdx = getMaxMeaningfulStepIndex(transcriptSteps);
    const transcriptHasNewUserTurn =
      rpcStepIdx >= 0 && hasUserTurnAfter(transcriptSteps, rpcStepIdx);
    const rpcHasNewUserTurn =
      transStepIdx >= 0 && hasUserTurnAfter(rpcRawSteps, transStepIdx);

    // 0. SQLite/RPC 确认后台任务运行中时，不因 transcript 尾部已写入本轮结束回复（responding-done）而覆盖后台任务状态
    if (rpcIsBgTask && transScore < 4 && !transcriptHasNewUserTurn) {
      return attachTaskSteps(rpcAct, transcriptAct.taskSteps, fallbackTaskSteps);
    }

    // 1. 先按真实 Cortex 步骤序号对齐比较：尚未刷入 transcript.jsonl 的新步骤（如正在进行的 CHECKPOINT 压缩或流式回复）优先采用 RPC
    if (rpcStepIdx >= 0 && transStepIdx >= 0 && rpcStepIdx !== transStepIdx) {
      if (rpcStepIdx > transStepIdx) {
        return rpcHasNewUserTurn
          ? rpcAct
          : attachTaskSteps(rpcAct, transcriptAct.taskSteps, fallbackTaskSteps);
      }
      return transcriptHasNewUserTurn
        ? transcriptAct
        : attachTaskSteps(transcriptAct, rpcAct.taskSteps, fallbackTaskSteps);
    }

    // 2. 同一步骤序号下优先采用语义更明确的状态（上下文压缩 > 工具/后台任务执行 > 流式生成 > 工具后置思考）
    if (rpcScore !== transScore) {
      return rpcScore > transScore
        ? attachTaskSteps(rpcAct, transcriptAct.taskSteps, fallbackTaskSteps)
        : attachTaskSteps(transcriptAct, rpcAct.taskSteps, fallbackTaskSteps);
    }

    // 3. 同一步骤且均为压缩态时，优先采用携带精确完成时刻的 RPC 状态；常规步骤则优先采用含完整参数的 transcript.jsonl
    const rpcMs = Number(rpcAct.startedAtMs || 0);
    const transMs = Number(transcriptAct.startedAtMs || 0);
    if (rpcAct.phase === 'compacting' && rpcMs !== transMs) {
      return rpcMs >= transMs
        ? attachTaskSteps(rpcAct, transcriptAct.taskSteps, fallbackTaskSteps)
        : attachTaskSteps(transcriptAct, rpcAct.taskSteps, fallbackTaskSteps);
    }
    return attachTaskSteps(transcriptAct, rpcAct.taskSteps, fallbackTaskSteps);
  }
  const chosen =
    transcriptAct ||
    rpcAct ||
    liveActivityMemoMap.get(String(cascadeId || '').toLowerCase()) ||
    extractLiveActivity([], true, fallbackMs);
  return attachTaskSteps(chosen, fallbackTaskSteps);
}

/**
 * When GetCascadeTrajectory hits the Language Server's ~100 MB response ceiling,
 * steps are truncated (numTotalSteps > steps.length) even though the trajectory is
 * valid. Paginate the missing tail via GetCascadeTrajectorySteps (and any trailing
 * generatorMetadata) so we avoid discarding the 100 MB response in an infinite loop.
 */
export async function continueTruncatedTrajectory({
  trajRes,
  cascadeId,
  isRemote,
  endpoint,
  callRpc,
  shouldAbort,
  maxStepPages = 16,
  maxGenMetaPages = 8,
}) {
  const initialSteps = trajRes?.trajectory?.steps;
  const expectedTotalSteps = Number(trajRes?.numTotalSteps);
  if (
    !Array.isArray(initialSteps) ||
    !Number.isFinite(expectedTotalSteps) ||
    expectedTotalSteps <= initialSteps.length ||
    initialSteps.length === 0 ||
    (isRemote && endpoint?._remoteIncrementalUnsupported)
  ) {
    return { trajRes, aborted: false };
  }
  const combinedSteps = initialSteps.slice();
  const combinedGenMeta = Array.isArray(trajRes.trajectory.generatorMetadata)
    ? trajRes.trajectory.generatorMetadata.slice()
    : [];
  try {
    for (
      let page = 0;
      page < maxStepPages && combinedSteps.length < expectedTotalSteps;
      page += 1
    ) {
      if (shouldAbort?.()) return { trajRes, aborted: true };
      const stepOffset = combinedSteps.length;
      const stepsRes = await callRpc('GetCascadeTrajectorySteps', { cascadeId, stepOffset });
      if (shouldAbort?.()) return { trajRes, aborted: true };
      const pageSteps = Array.isArray(stepsRes?.steps) ? stepsRes.steps : [];
      if (pageSteps.length === 0) break;
      const firstIdx = pageSteps[0]?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
      const serverIgnoredOffset =
        (firstIdx !== undefined &&
          Number.isFinite(Number(firstIdx)) &&
          Number(firstIdx) < stepOffset - 1) ||
        (pageSteps.length >= expectedTotalSteps && stepOffset >= 8);
      if (serverIgnoredOffset) {
        if (isRemote && endpoint && !endpoint._remoteIncrementalUnsupported) {
          endpoint._remoteIncrementalUnsupported = true;
        }
        break;
      }
      let addedInPage = 0;
      for (let localIdx = 0; localIdx < pageSteps.length; localIdx += 1) {
        const step = pageSteps[localIdx];
        const explicitIdx = step?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
        if (
          explicitIdx !== undefined &&
          Number.isFinite(Number(explicitIdx)) &&
          Number(explicitIdx) < combinedSteps.length
        ) {
          continue;
        }
        combinedSteps.push(step);
        addedInPage += 1;
      }
      if (addedInPage === 0) break;
    }
    const expectedTotalGenMeta = Number(trajRes.numTotalGeneratorMetadata);
    if (
      combinedSteps.length >= expectedTotalSteps &&
      Number.isFinite(expectedTotalGenMeta) &&
      expectedTotalGenMeta > combinedGenMeta.length
    ) {
      for (
        let gmPage = 0;
        gmPage < maxGenMetaPages && combinedGenMeta.length < expectedTotalGenMeta;
        gmPage += 1
      ) {
        if (shouldAbort?.()) return { trajRes, aborted: true };
        const gmRes = await callRpc('GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId,
          generatorMetadataOffset: combinedGenMeta.length,
        }).catch(() => null);
        if (shouldAbort?.()) return { trajRes, aborted: true };
        const pageGm = Array.isArray(gmRes?.generatorMetadata) ? gmRes.generatorMetadata : [];
        if (pageGm.length === 0) break;
        combinedGenMeta.push(...pageGm);
      }
    }
  } catch (contErr) {
    const contMsg = String(contErr?.message || '');
    if (/\b(?:404|501)\b|unimplemented|not allowed|not found|unknown method/i.test(contMsg)) {
      if (isRemote && endpoint && !endpoint._remoteIncrementalUnsupported) {
        endpoint._remoteIncrementalUnsupported = true;
      }
    }
  }
  if (shouldAbort?.()) return { trajRes, aborted: true };
  if (combinedSteps.length > initialSteps.length) {
    return {
      aborted: false,
      trajRes: {
        ...trajRes,
        trajectory: {
          ...trajRes.trajectory,
          steps: combinedSteps,
          generatorMetadata: combinedGenMeta,
        },
      },
    };
  }
  return { trajRes, aborted: false };
}
