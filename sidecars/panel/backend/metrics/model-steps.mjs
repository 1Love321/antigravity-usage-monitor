/** @fileoverview 单次模型步骤提取与阶段编排；纯计算，不持有业务状态。 */

import {
  extractContextBreakdown,
  hasContextBreakdownInput,
} from './context.mjs';
import {
  MEASUREMENT_VERSION,
  MIN_MEAN_OUTPUT_TOKENS,
  MIN_SPEED_DURATION_SECONDS,
  MODEL_IDENTITY_VERSION,
  duration,
  elapsed,
  isCheckpointStep,
  parseIsoMs,
  requestDuration,
  safeTokenCount,
  validCount,
} from './measurement.mjs';
import {
  ANOMALY_SEVERITY_PRIORITY,
  buildStepAnomalyRecord,
  estimateImageGenStepUsage,
  inferCompactionStepModels,
  isGenerateImageStep,
  isValidModelValue,
  resolvePreErrorModelIdentity,
} from './model-evidence.mjs';
import { extractCleanUserRequestBody } from '../../shared/prompt-clean.mjs';
import { isReliableApiContextPrompt } from '../../shared/telemetry-display-rules.mjs';

export function extractModelSteps(rawSteps = [], generatorMetadata = [], initialState = null) {
  const genByStep = new Map();
  const genByExecutionId = new Map();
  const genByLastStepIndex = new Map();
  const execByExecutionId = new Map();
  const orchestratorExecModels = new Set(
    Array.isArray(initialState?.orchestratorExecModels) ? initialState.orchestratorExecModels : []
  );
  const collectOrchestratorExecModel = (pc) => {
    const execModel = pc?.planExecuteConfig?.executionModel;
    if (typeof execModel !== 'string' || !execModel.trim()) {
      return;
    }
    const cleanExec = execModel.trim();
    const cleanPlan = String(pc?.planModel || '').trim();
    if (
      /orchestrator|MODEL_PLACEHOLDER_M(?:667|681|537)\b/i.test(
        `${pc?.modelName || ''} ${cleanPlan}`
      ) ||
      (cleanPlan && cleanExec !== cleanPlan)
    ) {
      orchestratorExecModels.add(cleanExec);
    }
  };
  let latestBreakdownChat = null;
  let latestBreakdownStepIdx = -1;
  let latestBreakdownUnindexed = false;
  let lastKnownGmStepIdx = Number.isFinite(Number(initialState?.lastKnownGmStepIdx))
    ? Number(initialState.lastKnownGmStepIdx)
    : -1;

  function indexGeneratorEvidence() {
    for (const gm of generatorMetadata || []) {
      collectOrchestratorExecModel(gm?.plannerConfig);
      const gmExecId = typeof gm?.executionId === 'string' ? gm.executionId.trim() : '';
      if (gmExecId) {
        let list = genByExecutionId.get(gmExecId);
        if (!list) genByExecutionId.set(gmExecId, (list = []));
        list.push(gm);
      }
      const rawLastStepIdx =
        gm?.lastStepIndex ??
        gm?.chatModel?.customMetadata?.last_step_index ??
        gm?.chatModel?.extraMeta?.last_step_index;
      const parsedLastStepIdx =
        rawLastStepIdx !== undefined && rawLastStepIdx !== null && /^\d+$/.test(String(rawLastStepIdx).trim())
          ? Number(String(rawLastStepIdx).trim())
          : -1;
      if (parsedLastStepIdx >= 0) {
        let list = genByLastStepIndex.get(parsedLastStepIdx);
        if (!list) genByLastStepIndex.set(parsedLastStepIdx, (list = []));
        list.push(gm);
      }
      if (!gm?.chatModel) {
        continue;
      }
      let gmMaxIdx = -1;
      for (const index of gm?.stepIndices || []) {
        const numIdx = Number(index);
        genByStep.set(numIdx, gm);
        if (Number.isFinite(numIdx) && numIdx > gmMaxIdx) {
          gmMaxIdx = numIdx;
        }
      }
      if (gmMaxIdx >= 0) {
        lastKnownGmStepIdx = Math.max(lastKnownGmStepIdx, gmMaxIdx);
      }
      if (!(gm.error && gmMaxIdx < 0) && hasContextBreakdownInput(gm.chatModel)) {
        latestBreakdownChat = gm.chatModel;
        latestBreakdownStepIdx = gmMaxIdx >= 0 ? gmMaxIdx : lastKnownGmStepIdx;
        latestBreakdownUnindexed = gmMaxIdx < 0;
      }
    }

    for (const ex of initialState?.executorMetadatas || []) {
      const eid = typeof ex?.executionId === 'string' ? ex.executionId.trim() : '';
      if (eid && !execByExecutionId.has(eid)) {
        execByExecutionId.set(eid, ex);
      }
    }
  }
  indexGeneratorEvidence();

  const result = [];
  let lastCompactionStepIdx = Number.isFinite(Number(initialState?.lastCompactionStepIdx))
    ? Number(initialState.lastCompactionStepIdx)
    : -1;
  let turnCounter = Number.isFinite(Number(initialState?.turnCounter))
    ? Number(initialState.turnCounter)
    : 0;
  let activeTurnIndex =
    initialState && initialState.activeTurnIndex !== undefined
      ? initialState.activeTurnIndex
      : null;
  let pendingTurnPrompts = [];
  let pendingTurnHasMedia = false;
  let hasUnconsumedTurn = false;

  const isUserTurnBoundary = (step) => {
    if (!step || typeof step !== 'object') return false;
    const t = String(step.type || '').trim().toUpperCase();
    if (t === 'CORTEX_STEP_TYPE_USER_INPUT' || t === 'USER_INPUT') {
      return true;
    }
    return Boolean(step.userInput && typeof step.userInput === 'object');
  };

  const hasHumanUserTurn =
    Boolean(initialState?.hasHumanUserTurn) || rawSteps.some(isUserTurnBoundary);

  const isSystemWakeupBoundary = (step) => {
    if (hasHumanUserTurn || !step || typeof step !== 'object') return false;
    if (isCheckpointStep(step)) return false;
    const t = String(step.type || '').trim().toUpperCase();
    if (t !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && t !== 'SYSTEM_MESSAGE') {
      return false;
    }
    const rawMsg = String(step?.systemMessage?.message || step?.content || '').trim();
    const withoutSummary = rawMsg
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
      .trim();
    if (!withoutSummary || /BROWSER_HOST_FACTS/i.test(withoutSummary)) return false;
    return true;
  };

  const extractSystemWakeupInfo = (step) => {
    let raw = String(step?.systemMessage?.message || step?.content || '').trim();
    const sysMatches = [...raw.matchAll(/<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/gi)];
    if (sysMatches.length > 0) {
      raw = sysMatches[sysMatches.length - 1][1].trim();
    } else {
      raw = raw.replace(/^The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>/i, '').replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
    }
    raw = raw.replace(/^\[Message\]\s+timestamp=\S+\s+sender=\S+\s+priority=\S+\s+content=/i, '').trim();

    const doorbellMatch = raw.match(/^\[swarm\]\s+new board message\s+#(\d+)\s*$/i);
    if (doorbellMatch) {
      const tag = `[swarm] #${doorbellMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: true };
    }

    const assignMatch = raw.match(
      /^You have just started\.\s*Your assignment\s*\(recorded on the board as #(\d+)\s+for\s+@?([^\s):]+)\)\s*:\s*([\s\S]*)$/i
    );
    if (assignMatch) {
      const seq = assignMatch[1];
      const member = assignMatch[2];
      const bodyLines = String(assignMatch[3] || '')
        .split(/\r?\n/)
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const bodyPreview = bodyLines.join(' ');
      const full = bodyPreview ? `#${seq} @${member} · ${bodyPreview}` : `#${seq} @${member}`;
      const cleanText = full.length > 180 ? `${full.slice(0, 179)}…` : full;
      return { cleanText, legacyPrompt: cleanText, hasMedia: false, isDoorbellOnly: false };
    }

    const boardDeltaMatch = raw.match(
      /^\[board\]\s+the latest message is #(\d+)\s*\(you have read up to #(\d+)\)/i
    );
    if (boardDeltaMatch) {
      const tag = `[board] #${boardDeltaMatch[2]} -> #${boardDeltaMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: true };
    }

    const monitorTickMatch = raw.match(/^\[monitor\]\s+tick:[^(]*\(iteration\s+(\d+)\)\s*$/i);
    if (monitorTickMatch) {
      const tag = `[monitor] tick #${monitorTickMatch[1]}`;
      return { cleanText: tag, legacyPrompt: tag, hasMedia: false, isDoorbellOnly: false };
    }

    const cleaned = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    const cleanText = cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
    return { cleanText, legacyPrompt: cleanText, hasMedia: false, isDoorbellOnly: false };
  };

  const extractUserTurnInfo = (step) => {
    const ui = step?.userInput;
    let raw = '';
    if (typeof ui?.userResponse === 'string' && ui.userResponse.trim()) {
      raw = ui.userResponse;
    } else if (Array.isArray(ui?.items)) {
      raw = ui.items
        .map((it) => (typeof it?.text === 'string' ? it.text : ''))
        .filter(Boolean)
        .join('\n');
    } else if (typeof step?.content === 'string' && step.content.trim()) {
      raw = extractCleanUserRequestBody(step.content);
    }
    const cleaned = String(raw || '')
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
    const mediaArr = Array.isArray(ui?.media)
      ? ui.media
      : Array.isArray(step?.media)
        ? step.media
        : [];
    const hasMedia = mediaArr.length > 0;
    const cleanText = cleaned.length > 180 ? `${cleaned.slice(0, 179)}…` : cleaned;
    const legacyRaw = !cleaned ? (hasMedia ? '[图片/附件提问]' : '') : hasMedia ? `${cleaned} [附图]` : cleaned;
    const legacyPrompt = legacyRaw.length > 180 ? `${legacyRaw.slice(0, 179)}…` : legacyRaw;
    return { cleanText, legacyPrompt, hasMedia };
  };

  let pendingTurnCleanPrompts = [];
  let pendingTurnDoorbellOnly = false;
  let pendingTurnStartSteps = [];
  let pendingErrorSteps = [];

  const isErrorMessageStep = (step) => {
    if (!step || typeof step !== 'object') return false;
    const t = String(step.type || '').trim().toUpperCase();
    return (
      t === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' ||
      t === 'ERROR_MESSAGE' ||
      Boolean(step.errorMessage && typeof step.errorMessage === 'object')
    );
  };

  const consumePendingTurnMeta = () => {
    let stepIsTurnStart = false;
    let stepTurnPrompt = '';
    let stepTurnPromptClean = '';
    let stepTurnHasMedia = false;
    let stepTurnMediaOnly = false;
    if (hasUnconsumedTurn) {
      turnCounter += 1;
      activeTurnIndex = turnCounter;
      stepIsTurnStart = true;
      const joinedPrompt = pendingTurnPrompts.join('\n').trim();
      const joinedClean = pendingTurnCleanPrompts.join('\n').trim();
      stepTurnPrompt =
        joinedPrompt.length > 180 ? `${joinedPrompt.slice(0, 179)}…` : joinedPrompt;
      stepTurnPromptClean =
        joinedClean.length > 180 ? `${joinedClean.slice(0, 179)}…` : joinedClean;
      stepTurnHasMedia = pendingTurnHasMedia;
      stepTurnMediaOnly = Boolean(pendingTurnHasMedia && !stepTurnPromptClean);
      hasUnconsumedTurn = false;
      pendingTurnPrompts = [];
      pendingTurnCleanPrompts = [];
      pendingTurnHasMedia = false;
      pendingTurnDoorbellOnly = false;
    }
    return {
      stepIsTurnStart,
      stepTurnPrompt,
      stepTurnPromptClean,
      stepTurnHasMedia,
      stepTurnMediaOnly,
    };
  };

  const flushPendingErrors = () => {
    if (pendingErrorSteps.length === 0) return;
    const errEntries = pendingErrorSteps;
    pendingErrorSteps = [];
    const errSteps = errEntries.map((entry) => entry.step);

    if (hasUnconsumedTurn || result.length === 0) {
      const anomalyRec = buildStepAnomalyRecord(null, null, null, errSteps);
      const startStepsSnapshot = pendingTurnStartSteps;
      pendingTurnStartSteps = [];
      if (!anomalyRec) return;

      const {
        stepIsTurnStart,
        stepTurnPrompt,
        stepTurnPromptClean,
        stepTurnHasMedia,
        stepTurnMediaOnly,
      } = consumePendingTurnMeta();
      const modelId = resolvePreErrorModelIdentity({
        turnStartSteps: startStepsSnapshot,
        errorSteps: errSteps,
        genByExecutionId,
        genByLastStepIndex,
        execByExecutionId,
      });
      const firstErr = errEntries[0];
      const lastErr = errEntries[errEntries.length - 1];
      const errStepIndex =
        lastErr.step?.metadata?.sourceTrajectoryStepInfo?.stepIndex ??
        lastErr.step?.idx ??
        lastErr.rawIndex;
      const createdAt =
        firstErr.step?.metadata?.createdAt ||
        lastErr.step?.metadata?.createdAt ||
        startStepsSnapshot[startStepsSnapshot.length - 1]?.step?.metadata?.createdAt ||
        null;
      const createdAtMs = Math.floor(parseIsoMs(createdAt));
      const primaryKind = anomalyRec.anomaly.primaryKind || 'error';

      result.push({
        stepIndex: errStepIndex,
        isCompactionStep: false,
        isFailedAttemptStep: true,
        modelKey: modelId.modelKey,
        modelSource: modelId.modelSource,
        responseModel: modelId.responseModel,
        modelIdentityVersion: MODEL_IDENTITY_VERSION,
        modelDisplayName: modelId.modelDisplayName,
        apiProvider: modelId.apiProvider,
        createdAt,
        createdAtMs,
        hasVisibleText: false,
        hasToolCalls: false,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        estimatedContextTokens: 0,
        maxContextBudgetTokens: 0,
        contextBreakdown: null,
        measurementVersion: MEASUREMENT_VERSION,
        isComplete: false,
        nativeTtftSec: null,
        nativeStreamSec: null,
        viewableDelaySec: null,
        ttftSec: null,
        ttftSource: 'unavailable',
        thinkingDurationSec: null,
        totalDurationSec: null,
        totalTokPerSec: null,
        speedBasis: 'unavailable',
        speedSampleEligible: false,
        speedReason: primaryKind === 'canceled' ? 'canceled' : 'error',
        anomaly: anomalyRec.anomaly,
        anomalySig: anomalyRec.anomalySig,
        turnIndex: activeTurnIndex,
        isTurnStart: stepIsTurnStart,
        ...(stepIsTurnStart && stepTurnPrompt ? { turnPrompt: stepTurnPrompt } : {}),
        ...(stepIsTurnStart && stepTurnPromptClean ? { turnPromptClean: stepTurnPromptClean } : {}),
        ...(stepIsTurnStart ? { turnHasMedia: stepTurnHasMedia, turnMediaOnly: stepTurnMediaOnly } : {}),
      });
      return;
    }

    const lastPrev = result[result.length - 1];
    if (lastPrev && lastPrev.turnIndex === activeTurnIndex) {
      mergeTrailingErrorsIntoStep(lastPrev, errSteps);
    }
  };

  const mergeTrailingErrorsIntoStep = (targetStep, errSteps) => {
    if (!targetStep || !Array.isArray(errSteps) || errSteps.length === 0) return;
    const prevEvents = Array.isArray(targetStep.anomaly?.events) ? targetStep.anomaly.events : [];
    const trailingRec = buildStepAnomalyRecord(null, null, null, errSteps);
    if (!trailingRec) return;
    const isStatusOnlyPlaceholder =
      prevEvents.length === 1 &&
      Number(targetStep.anomaly?.count || 0) === 1 &&
      !prevEvents[0].message &&
      !(Number(prevEvents[0].delaySec) > 0) &&
      (prevEvents[0].kind === 'error' || prevEvents[0].kind === 'disconnect');
    if (prevEvents.length === 0 || isStatusOnlyPlaceholder) {
      const nextAnomaly =
        isStatusOnlyPlaceholder &&
        targetStep.anomaly?.severity === 'danger' &&
        trailingRec.anomaly.severity !== 'danger'
          ? { ...trailingRec.anomaly, severity: 'danger' }
          : trailingRec.anomaly;
      targetStep.anomaly = nextAnomaly;
      targetStep.anomalySig =
        nextAnomaly === trailingRec.anomaly
          ? trailingRec.anomalySig
          : trailingRec.anomalySig.replace(':warn:', ':danger:');
      return;
    }
    const mergedKinds = { ...(targetStep.anomaly.kinds || {}) };
    for (const [k, c] of Object.entries(trailingRec.anomaly.kinds || {})) {
      mergedKinds[k] = (mergedKinds[k] || 0) + c;
    }
    const mergedCount = Number(targetStep.anomaly.count || 0) + Number(trailingRec.anomaly.count || 0);
    const mergedDelay = +(
      Number(targetStep.anomaly.totalDelaySec || 0) + Number(trailingRec.anomaly.totalDelaySec || 0)
    ).toFixed(1);
    const mergedSeverity =
      targetStep.anomaly.severity === 'danger' || trailingRec.anomaly.severity === 'danger'
        ? 'danger'
        : 'warn';
    let primaryKind = targetStep.anomaly.primaryKind || trailingRec.anomaly.primaryKind;
    let bestCount = -1;
    let bestPrio = -1;
    for (const [k, c] of Object.entries(mergedKinds)) {
      const prio = ANOMALY_SEVERITY_PRIORITY[k] ?? 1;
      if (c > bestCount || (c === bestCount && prio > bestPrio)) {
        primaryKind = k;
        bestCount = c;
        bestPrio = prio;
      }
    }
    const combinedEvents = [...prevEvents, ...(trailingRec.anomaly.events || [])]
      .slice(0, 6)
      .map((ev, i) => ({ ...ev, attempt: i + 1 }));
    const kindSig = Object.entries(mergedKinds)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    targetStep.anomaly = {
      count: mergedCount,
      primaryKind,
      severity: mergedSeverity,
      totalDelaySec: mergedDelay,
      kinds: mergedKinds,
      events: combinedEvents,
    };
    targetStep.anomalySig = `${primaryKind}:${mergedCount}:${mergedSeverity}:${mergedDelay}:${kindSig}`;
  };

  function collectTurnBoundary(s, index) {
    const isHumanBoundary = isUserTurnBoundary(s);
    const isWakeupBoundary = !isHumanBoundary && isSystemWakeupBoundary(s);
    if (isHumanBoundary || isWakeupBoundary) {
      flushPendingErrors();
      const boundaryStepIndex =
        s?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? s?.idx ?? index;
      const { cleanText, legacyPrompt, hasMedia, isDoorbellOnly = false } = isHumanBoundary
        ? extractUserTurnInfo(s)
        : extractSystemWakeupInfo(s);
      if (!hasUnconsumedTurn) {
        hasUnconsumedTurn = true;
        pendingTurnPrompts = legacyPrompt ? [legacyPrompt] : [];
        pendingTurnCleanPrompts = cleanText ? [cleanText] : [];
        pendingTurnHasMedia = hasMedia;
        pendingTurnDoorbellOnly = Boolean(isWakeupBoundary && isDoorbellOnly);
        pendingTurnStartSteps = [{ step: s, stepIndex: boundaryStepIndex }];
      } else if (isWakeupBoundary && pendingTurnDoorbellOnly && !isDoorbellOnly && cleanText) {
        // 合并连续唤醒步时，用紧随其后的真实简报/任务正文覆盖前置的纯 #seq 门铃提示
        pendingTurnPrompts = legacyPrompt ? [legacyPrompt] : [];
        pendingTurnCleanPrompts = [cleanText];
        pendingTurnDoorbellOnly = false;
        pendingTurnStartSteps.push({ step: s, stepIndex: boundaryStepIndex });
      } else if (!(isWakeupBoundary && isDoorbellOnly && !pendingTurnDoorbellOnly)) {
        if (
          legacyPrompt &&
          pendingTurnPrompts[pendingTurnPrompts.length - 1] !== legacyPrompt
        ) {
          pendingTurnPrompts.push(legacyPrompt);
        }
        if (
          cleanText &&
          pendingTurnCleanPrompts[pendingTurnCleanPrompts.length - 1] !== cleanText
        ) {
          pendingTurnCleanPrompts.push(cleanText);
        }
        if (hasMedia) pendingTurnHasMedia = true;
        pendingTurnStartSteps.push({ step: s, stepIndex: boundaryStepIndex });
      }
    }

  }

  function appendImageGenerationRecord(s, m, stepPendingErrors, stepIndex, turnMeta) {
    const {
      stepIsTurnStart,
      stepTurnPrompt,
      stepTurnPromptClean,
      stepTurnHasMedia,
      stepTurnMediaOnly,
    } = turnMeta;
    const isClearedImg = s.status === 'CORTEX_STEP_STATUS_CLEARED';
    const explicitlyIncompleteImg = Boolean(
      s.status && s.status !== 'CORTEX_STEP_STATUS_DONE' && !isClearedImg
    );
    const startIsoImg = m.startedAt || m.createdAt || null;
    const startMsImg = parseIsoMs(m.createdAt || m.startedAt);
    const measuredImgDuration = requestDuration(
      startIsoImg,
      isClearedImg ? null : m.completedAt
    );
    const completeImg = !explicitlyIncompleteImg && measuredImgDuration !== null;
    const hasGeneratedMedia = Boolean(
      s?.generateImage?.generatedMedia?.uri ||
        (completeImg &&
          s.status !== 'CORTEX_STEP_STATUS_ERROR' &&
          s.status !== 'CORTEX_STEP_STATUS_CANCELED')
    );
    const imgUsage = estimateImageGenStepUsage(s, hasGeneratedMedia);
    const totalDurationSecImg = completeImg ? measuredImgDuration : null;

    let imgTimingReason = null;
    if (s.status === 'CORTEX_STEP_STATUS_CANCELED') {
      imgTimingReason = 'canceled';
    } else if (s.status === 'CORTEX_STEP_STATUS_ERROR') {
      imgTimingReason = 'error';
    } else if (s.status === 'CORTEX_STEP_STATUS_INTERRUPTED') {
      imgTimingReason = 'interrupted';
    } else if (!completeImg || !(totalDurationSecImg > 0)) {
      imgTimingReason = 'incomplete_or_invalid_timing';
    } else if (!(imgUsage.outputTokens > 0)) {
      imgTimingReason = 'invalid_output_tokens';
    } else if (totalDurationSecImg < MIN_SPEED_DURATION_SECONDS) {
      imgTimingReason = 'short_timing';
    }

    const imgTokPerSec =
      imgTimingReason === null ? imgUsage.outputTokens / totalDurationSecImg : null;
    const anomalyRecImg = buildStepAnomalyRecord(s, m, null, stepPendingErrors);

    result.push({
      stepIndex,
      isCompactionStep: false,
      isImageGenStep: true,
      modelKey: imgUsage.modelName,
      modelSource: 'generateImage.modelName',
      responseModel: imgUsage.modelName,
      modelIdentityVersion: MODEL_IDENTITY_VERSION,
      modelDisplayName: '',
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      createdAt: m.createdAt || m.startedAt || null,
      createdAtMs: Math.floor(startMsImg),
      hasVisibleText: false,
      hasToolCalls: false,
      inputTokens: imgUsage.inputTokens,
      cacheReadTokens: 0,
      outputTokens: imgUsage.outputTokens,
      thinkingTokens: 0,
      responseTokens: imgUsage.outputTokens,
      estimatedContextTokens: 0,
      maxContextBudgetTokens: 0,
      contextBreakdown: null,
      measurementVersion: MEASUREMENT_VERSION,
      isComplete: completeImg,
      nativeTtftSec: null,
      nativeStreamSec: null,
      viewableDelaySec: elapsed(startMsImg, parseIsoMs(m.viewableAt)),
      ttftSec: null,
      ttftSource: 'unavailable',
      thinkingDurationSec: null,
      totalDurationSec: totalDurationSecImg,
      totalTokPerSec: imgTokPerSec,
      speedBasis: imgTokPerSec === null ? 'unavailable' : 'request_total',
      speedSampleEligible: false,
      speedReason: imgTimingReason || 'image_gen',
      ...(anomalyRecImg
        ? { anomaly: anomalyRecImg.anomaly, anomalySig: anomalyRecImg.anomalySig }
        : {}),
      turnIndex: activeTurnIndex,
      isTurnStart: stepIsTurnStart,
      ...(stepIsTurnStart && stepTurnPrompt ? { turnPrompt: stepTurnPrompt } : {}),
      ...(stepIsTurnStart && stepTurnPromptClean ? { turnPromptClean: stepTurnPromptClean } : {}),
      ...(stepIsTurnStart ? { turnHasMedia: stepTurnHasMedia, turnMediaOnly: stepTurnMediaOnly } : {}),
    });
  }

  function appendModelUsageRecord(s, m, u, stepPendingErrors, stepIndex, turnMeta) {
    const {
      stepIsTurnStart,
      stepTurnPrompt,
      stepTurnPromptClean,
      stepTurnHasMedia,
      stepTurnMediaOnly,
    } = turnMeta;
    if (Array.isArray(m.generatorMetadata)) {
      for (const g of m.generatorMetadata) {
        collectOrchestratorExecModel(g?.plannerConfig);
      }
    }
    const inlineChat = Array.isArray(m.generatorMetadata)
      ? m.generatorMetadata.find((g) => g?.chatModel)
      : null;
    const gm = inlineChat || genByStep.get(Number(stepIndex));
    const chat = gm?.chatModel;
    const p = s.plannerResponse || {};
    const isCompactionStep = isCheckpointStep(s);
    if (isCompactionStep && Number.isFinite(Number(stepIndex))) {
      lastCompactionStepIdx = Math.max(lastCompactionStepIdx, Number(stepIndex));
    }

    const inputTokens = safeTokenCount(u.inputTokens);
    const cacheReadTokens = safeTokenCount(u.cacheReadTokens);
    const outputTokens = safeTokenCount(u.outputTokens);
    const rawThinkingTok = safeTokenCount(
      p.thinkingTokens ??
        u.thinkingOutputTokens ??
        chat?.usage?.thinkingOutputTokens ??
        0
    );
    const rawResponseTok =
      p.responseTokens ??
      u.responseOutputTokens ??
      chat?.usage?.responseOutputTokens;
    const thinkingTokens =
      rawResponseTok !== undefined && rawResponseTok !== null
        ? rawThinkingTok
        : Math.min(outputTokens, rawThinkingTok);
    const responseTokens =
      rawResponseTok !== undefined && rawResponseTok !== null
        ? safeTokenCount(rawResponseTok)
        : Math.max(0, outputTokens - thinkingTokens);

    const start = parseIsoMs(m.createdAt);
    // 轨迹清理可把已生成的步骤改为 CLEARED；仍需原始生成结束时间，避免将清理时间计入测速。
    const isCleared = s.status === 'CORTEX_STEP_STATUS_CLEARED';
    const measuredDuration = requestDuration(
      m.createdAt,
      m.finishedGeneratingAt || (isCleared ? null : m.completedAt)
    );
    const explicitlyIncomplete = Boolean(
      s.status && s.status !== 'CORTEX_STEP_STATUS_DONE' && !isCleared
    );
    const complete = !explicitlyIncomplete && measuredDuration !== null;
    const totalDurationSec = complete ? measuredDuration : null;
    const nativeTtftSec = duration(chat?.timeToFirstToken);

    // 阶段计时器（streamingDuration / thinkingDuration）仅作诊断展示：
    // 缓冲式工具调用会导致 streamingDuration 极小，因此绝不能将其作为速度分母或从总耗时中扣除
    const nativeStreamSec = duration(chat?.streamingDuration);
    const thinkingDurationSec = duration(p.thinkingDuration);

    // 先校验状态、耗时与 Token 合法性，再判定压缩步与短样本。
    let timingReason = null;
    if (s.status === 'CORTEX_STEP_STATUS_CANCELED') {
      timingReason = 'canceled';
    } else if (s.status === 'CORTEX_STEP_STATUS_ERROR') {
      timingReason = 'error';
    } else if (s.status === 'CORTEX_STEP_STATUS_INTERRUPTED') {
      timingReason = 'interrupted';
    } else if (!complete || !(totalDurationSec > 0)) {
      timingReason = 'incomplete_or_invalid_timing';
    } else if (!validCount(u.outputTokens)) {
      timingReason = 'invalid_output_tokens';
    } else if (totalDurationSec < MIN_SPEED_DURATION_SECONDS) {
      timingReason = 'short_timing';
    } else if (
      nativeTtftSec !== null &&
      nativeTtftSec > totalDurationSec + 0.01
    ) {
      timingReason = 'inconsistent_timing';
    }

    const totalTokPerSec =
      timingReason === null ? outputTokens / totalDurationSec : null;
    const shortOutputSample =
      totalTokPerSec !== null && outputTokens < MIN_MEAN_OUTPUT_TOKENS;
    const speedReason =
      timingReason ||
      (isCompactionStep
        ? 'compaction'
        : shortOutputSample
          ? 'short_sample'
          : null);

    const context = chat?.chatStartMetadata?.contextWindowMetadata;
    const contextBreakdown = extractContextBreakdown(chat);

    // 模型身份 5 级证据链优先级：仅采信当前请求自身的显式字段；
    // 若 Checkpoint 压缩步骤缺失模型字段，稍后由 inferCompactionStepModels 从同轨迹邻居步骤回退推断
    const modelCandidates = [
      ['usage.model', u.model],
      ['chat.usage.model', chat?.usage?.model],
      ['chat.model', chat?.model],
      ['metadata.generatorModel', m.generatorModel],
      ['chat.responseModel', chat?.responseModel],
    ];
    const identity = modelCandidates.find(([, value]) =>
      isValidModelValue(value)
    );
    const rawResponseModel = [
      chat?.responseModel,
      u?.responseModel,
      m?.responseModel,
    ].find(isValidModelValue);

    const resolvedModelKey = identity ? identity[1].trim() : 'unknown';
    const rawDisplayName = String(chat?.modelDisplayName || '').trim();
    const isExplicitNamedWorker = /\bOrchestrator\s+Worker\s*\([^)]+\)/i.test(rawDisplayName);
    const isLeakedPlannerOrchDisplay =
      Boolean(rawDisplayName) &&
      /\borchestrator\b/i.test(rawDisplayName) &&
      !isExplicitNamedWorker;
    const isGenericWorkerDisplay =
      !rawDisplayName ||
      isLeakedPlannerOrchDisplay ||
      /^gemini\s+(?:flash|pro)(?:\s+worker)?$/i.test(rawDisplayName);
    const isHydrogenWorkerStep =
      resolvedModelKey === 'MODEL_PLACEHOLDER_M669' ||
      /^gemini-flash-worker-agy$/i.test(rawResponseModel || '');
    const isNeonWorkerStep = /^gemini-(?:4-)?neon-worker-agy$/i.test(rawResponseModel || '');
    const isExecWorkerStep = orchestratorExecModels.has(resolvedModelKey);

    let resolvedDisplayName = rawDisplayName;
    if (isHydrogenWorkerStep && isGenericWorkerDisplay) {
      resolvedDisplayName = 'Orchestrator Worker (Hydrogen)';
    } else if (isNeonWorkerStep && isGenericWorkerDisplay) {
      resolvedDisplayName = 'Orchestrator Worker (Neon)';
    } else if (isExecWorkerStep && isLeakedPlannerOrchDisplay) {
      // 非 Hydrogen 执行模型（如 Neon / Claude Worker）若继承了主编排器展示名，清空以交由自身模型身份解析
      resolvedDisplayName = '';
    }

    const anomalyRec = buildStepAnomalyRecord(s, m, chat, stepPendingErrors);

    result.push({
      stepIndex,
      isCompactionStep,
      modelKey: resolvedModelKey,
      modelSource: identity?.[0] || 'unavailable',
      responseModel: rawResponseModel ? rawResponseModel.trim() : '',
      modelIdentityVersion: MODEL_IDENTITY_VERSION,
      modelDisplayName: resolvedDisplayName,
      apiProvider: u.apiProvider || chat?.usage?.apiProvider || '',
      createdAt: m.createdAt || null,
      createdAtMs: Math.floor(start),
      hasVisibleText:
        String(p.modifiedResponse || p.response || '').trim().length > 0,
      hasToolCalls: Array.isArray(p.toolCalls) && p.toolCalls.length > 0,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      estimatedContextTokens: Number(
        context?.estimatedTokensUsed || contextBreakdown?.totalTokens || 0
      ),
      maxContextBudgetTokens: Number(context?.maxContextTokens || 256000),
      ...(context?.maxContextTokens > 0 ? { reportedContextLimitTokens: Number(context.maxContextTokens) } : {}),
      contextBreakdown,
      measurementVersion: MEASUREMENT_VERSION,
      isComplete: complete,
      nativeTtftSec,
      nativeStreamSec,
      viewableDelaySec: elapsed(start, parseIsoMs(m.viewableAt)),
      ttftSec: nativeTtftSec,
      ttftSource: nativeTtftSec === null ? 'unavailable' : 'native',
      thinkingDurationSec,
      totalDurationSec,
      totalTokPerSec,
      speedBasis: totalTokPerSec === null ? 'unavailable' : 'request_total',
      speedSampleEligible:
        totalTokPerSec !== null && !shortOutputSample && !isCompactionStep,
      speedReason,
      ...(anomalyRec ? { anomaly: anomalyRec.anomaly, anomalySig: anomalyRec.anomalySig } : {}),
      turnIndex: activeTurnIndex,
      isTurnStart: stepIsTurnStart,
      ...(stepIsTurnStart && stepTurnPrompt ? { turnPrompt: stepTurnPrompt } : {}),
      ...(stepIsTurnStart && stepTurnPromptClean ? { turnPromptClean: stepTurnPromptClean } : {}),
      ...(stepIsTurnStart ? { turnHasMedia: stepTurnHasMedia, turnMediaOnly: stepTurnMediaOnly } : {}),
    });
  }

  rawSteps.forEach((s, index) => {
    collectTurnBoundary(s, index);

    if (isErrorMessageStep(s)) {
      pendingErrorSteps.push({ step: s, rawIndex: index });
      return;
    }

    const m = s?.metadata || {};
    const u = m?.modelUsage || m?.retryInfos?.[0]?.usage;
    const isImageGen = !u && isGenerateImageStep(s);
    if (!u && !isImageGen) {
      return;
    }
    const stepPendingErrors = pendingErrorSteps.map((entry) => entry.step);
    pendingErrorSteps = [];
    pendingTurnStartSteps = [];

    const turnMeta = consumePendingTurnMeta();

    const stepIndex = m.sourceTrajectoryStepInfo?.stepIndex ?? index;
    if (isImageGen) {
      appendImageGenerationRecord(s, m, stepPendingErrors, stepIndex, turnMeta);
      return;
    }
    appendModelUsageRecord(s, m, u, stepPendingErrors, stepIndex, turnMeta);
  });

  flushPendingErrors();

  function fillTrailingContext() {
    // 末尾步骤上下文回填：
    // 1. 末尾为普通步骤且缺少 contextBreakdown 时，只要最近有效 generatorMetadata 未跨过压缩边界即可补齐
    //    （含回退/中断后末尾 `stepIndices: []` 沿前序位置继承的拆解；若未索引拆解规模显著高于当前步则跳过，避免放大已回退水位）；
    // 2. 末尾为压缩步骤且其前序压缩前锚点步骤缺少 contextBreakdown（常见于末尾 `stepIndices: []`）时，回填到该压缩前步骤，
    //    确保压缩后仍可继承 5 个静态上下文通道（绝不直接写到压缩步自身）。
    let lastNonFailedPos = result.length - 1;
    while (lastNonFailedPos >= 0 && result[lastNonFailedPos]?.isFailedAttemptStep) {
      lastNonFailedPos -= 1;
    }
    if (lastNonFailedPos >= 0 && latestBreakdownChat) {
      const applyFallbackBreakdown = (targetStep, targetPos) => {
        const fallbackBreakdown = extractContextBreakdown(latestBreakdownChat);
        if (!fallbackBreakdown) return;
        const targetPrompt =
          Number(targetStep?.inputTokens || 0) + Number(targetStep?.cacheReadTokens || 0);
        const bdTotal = Number(fallbackBreakdown.totalTokens || 0);
        if (latestBreakdownUnindexed && targetPrompt > 0 && bdTotal > 0) {
          const targetStepIdx = Number(targetStep?.stepIndex ?? -1);
          const hasNewerIndexedGm =
            latestBreakdownStepIdx >= 0 &&
            targetStepIdx >= 0 &&
            latestBreakdownStepIdx > targetStepIdx;
          const nonEvictRaw =
            Math.max(0, Number(fallbackBreakdown.systemPromptTokens || 0)) +
            Math.max(0, Number(fallbackBreakdown.systemToolsTokens || 0)) +
            Math.max(0, Number(fallbackBreakdown.mcpToolsTokens || 0)) +
            Math.max(0, Number(fallbackBreakdown.skillsTokens || 0)) +
            Math.max(0, Number(fallbackBreakdown.userRulesTokens || 0)) +
            Math.max(0, Number(fallbackBreakdown.checkpointTokens || 0));
          let prevPrompt = 0;
          for (let p = targetPos - 1; p >= 0; p -= 1) {
            const prevSt = result[p];
            if (!prevSt || prevSt.isCompactionStep) break;
            if (prevSt.isImageGenStep || prevSt.isFailedAttemptStep) continue;
            const cand = Number(prevSt.inputTokens || 0) + Number(prevSt.cacheReadTokens || 0);
            if (cand > 0) {
              prevPrompt = cand;
              break;
            }
          }
          if (
            hasNewerIndexedGm ||
            !isReliableApiContextPrompt({
              promptTokens: targetPrompt,
              cacheReadTokens: targetStep?.cacheReadTokens,
              rawBreakdownTotal: bdTotal,
              nonEvictableRawTotal: nonEvictRaw,
              prevPromptTokens: prevPrompt,
            })
          ) {
            return;
          }
        }
        const fallbackCtx =
          latestBreakdownChat?.chatStartMetadata?.contextWindowMetadata;
        targetStep.contextBreakdown = fallbackBreakdown;
        if (!targetStep.estimatedContextTokens) {
          targetStep.estimatedContextTokens = Number(
            fallbackCtx?.estimatedTokensUsed || fallbackBreakdown?.totalTokens || 0
          );
        }
        if (fallbackCtx?.maxContextTokens) {
          targetStep.maxContextBudgetTokens = Number(fallbackCtx.maxContextTokens);
          if (!targetStep.reportedContextLimitTokens) {
            targetStep.reportedContextLimitTokens = Number(fallbackCtx.maxContextTokens);
          }
        }
      };

      const lastStep = result[lastNonFailedPos];
      if (
        !lastStep.isCompactionStep &&
        !lastStep.contextBreakdown &&
        (lastCompactionStepIdx < 0 || latestBreakdownStepIdx > lastCompactionStepIdx)
      ) {
        applyFallbackBreakdown(lastStep, lastNonFailedPos);
      } else if (
        lastStep.isCompactionStep &&
        (latestBreakdownStepIdx < 0 || latestBreakdownStepIdx <= lastCompactionStepIdx)
      ) {
        for (let i = lastNonFailedPos - 1; i >= 0; i -= 1) {
          const preStep = result[i];
          if (!preStep || preStep.isCompactionStep) break;
          if (preStep.isFailedAttemptStep) continue;
          if (!preStep.contextBreakdown) {
            applyFallbackBreakdown(preStep, i);
          }
          break;
        }
      }
    }

  }
  fillTrailingContext();

  if (initialState?.lastExplicitDonorStep && result.length > 0) {
    return inferCompactionStepModels([initialState.lastExplicitDonorStep, ...result]).slice(1);
  }
  return inferCompactionStepModels(result);
}
