/** @fileoverview 实时活动、后台任务与Swarm身份；纯计算，不持有业务状态。 */

import {
  LIVE_TERMINAL_STATUSES,
  getRawStepEndMs,
  getRawStepFinishMs,
  getRawStepStartMs,
  getStepPlannerToolCalls,
  getStepResponseText,
  getStepStableId,
  getStepThinkingText,
  isAuxiliaryMetaStep,
  isCheckpointStep,
  isPlannerStep,
  isRawStepComplete,
  isWaitingStepStatus,
  parseIsoMs,
} from './measurement.mjs';
import {
  cleanLiteralSnippet,
  cleanSingleLineSnippet,
  cleanTaskStepTitle,
  extractLatestTaskSteps,
  summarizeToolCall,
} from './tool-summary.mjs';

/**
 * 从当前正在运行的会话原始步骤数组 (`rawSteps`，兼容 `GetCascadeTrajectory` 与 `transcript.jsonl`) 中提取模型实时动作摘要。
 *
 * 状态判定覆盖完整 Agent 循环：
 * 1. 轨迹为空或刚创建：显示“准备推理”；
 * 2. 末尾步骤未完成 (`!isRawStepComplete(lastStep)`)：
 *    - 若为 `CHECKPOINT`：显示“上下文压缩”；
 *    - 若为 `PLANNER_RESPONSE`：按 `toolCalls -> response -> thinking -> 首字等待` 优先级提取当前流式动作；
 *    - 若为工具执行步骤：结合 `status` 判定是否处于“等待确认”，并回溯最近一次 `PLANNER_RESPONSE` 匹配对应的工具名与 `[m/n]` 批次进度；
 * 3. 末尾步骤已完成 (`DONE`) 但会话仍处于 `RUNNING`：
 *    - 若最近一次 `PLANNER_RESPONSE` 声明了 `N` 个工具调用，而其后仅有 `M < N` 个完成步骤，则判定第 `M + 1` 个工具正在执行中；
 *    - 若 `M >= N`（全部工具已返回结果）或末尾为 `USER_INPUT`，则判定模型正在汇总工具结果并准备下一轮推理。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @param {boolean} [isRunning=false]
 * @param {number} [fallbackStartMs=0]
 * @returns {{
 *   phase: 'thinking' | 'responding' | 'tool' | 'waiting' | 'compacting',
 *   label: string,
 *   detail: string,
 *   stepProgress: string,
 *   startedAtMs: number,
 *   signature: string
 * } | null}
 */
export function getMaxMeaningfulStepIndex(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return -1;
  let idx = rawSteps.length - 1;
  while (idx > 0 && isAuxiliaryMetaStep(rawSteps[idx]) && isRawStepComplete(rawSteps[idx])) {
    idx--;
  }
  const numId = Number(getStepStableId(rawSteps[idx], idx));
  return Number.isFinite(numId) ? numId : idx;
}

/**
 * 判断后台任务步骤是否显式声明为长期常驻守护进程（`IsDaemon: true`），
 * 避免如 dev server / 独立长期 cron 等守护任务令已完成会话永久卡在「运行中」。
 *
 * @param {object|null|undefined} step
 * @returns {boolean}
 */
export function isDaemonBackgroundTaskStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.runCommand?.isDaemon === true || step.schedule?.isDaemon === true) return true;
  const rawArgs = String(step?.metadata?.toolCall?.argumentsJson || '').trim();
  if (!rawArgs || !/isdaemon/i.test(rawArgs)) return false;
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed?.IsDaemon === true || parsed?.isDaemon === true;
  } catch {
    return /["']?isDaemon["']?\s*:\s*true\b/i.test(rawArgs);
  }
}

const ACTIVITY_NON_SUCCESS_STEP_STATUS_RE =
  /(?:ERROR|INVALID|CLEARED|CANCELED|CANCELLED|INTERRUPTED|FAILED)/i;
const ACTIVITY_TOOL_CALL_FAILED_OR_PENDING_RE =
  /(?:ERROR|CANCEL|FAIL|INTERRUPT|INVALID|WAIT|PEND|RUN|GENERAT|IN_PROGRESS|STREAM)/i;
const ACTIVITY_SERVER_RESTART_ENVELOPE_RE =
  /^\[Message\](?:(?!\bcontent=)[^\r\n])*\bsender=system\b(?:(?!\bcontent=)[^\r\n])*\bcontent=\[Notice\]\s*All your (?:subagents and )?background tasks have been stopped due to server restart\b/i;
const ACTIVITY_SERVER_RESTART_BARE_NOTICE_RE =
  /^\[Notice\]\s*All your (?:subagents and )?background tasks have been stopped due to server restart\b/i;

function isActivityServerRestartNotice(msg) {
  const trimmed = String(msg || '').trim();
  if (!trimmed) return false;
  return (
    ACTIVITY_SERVER_RESTART_ENVELOPE_RE.test(trimmed) ||
    ACTIVITY_SERVER_RESTART_BARE_NOTICE_RE.test(trimmed)
  );
}

function hasActivityToolCallFailedOrPending(toolCall) {
  const tcSt = typeof toolCall?.status === 'string' ? toolCall.status.trim().toUpperCase() : '';
  return Boolean(tcSt && ACTIVITY_TOOL_CALL_FAILED_OR_PENDING_RE.test(tcSt));
}

function parseActivityBgStepIsoMs(value) {
  return parseIsoMs(value) || 0;
}

function extractActivityBgRawStartMs(step, td) {
  const m = step?.metadata || {};
  return (
    parseActivityBgStepIsoMs(m.createdAt || m.viewableAt || step?.created_at || step?.createdAt) ||
    parseActivityBgStepIsoMs(td?.movedToBackgroundAt) ||
    0
  );
}

function extractActivityBgRawEndOrStartMs(step) {
  const m = step?.metadata || {};
  const endMs = parseActivityBgStepIsoMs(
    m.completedAt || m.finishedGeneratingAt || step?.completed_at || step?.completedAt
  );
  if (endMs > 0) return endMs;
  if (typeof step?.content === 'string') {
    const mCompleted = step.content.match(/^Completed At:\s*(\S+)/m);
    if (mCompleted && mCompleted[1]) {
      const parsed = parseActivityBgStepIsoMs(mCompleted[1]);
      if (parsed > 0) return parsed;
    }
  }
  return parseActivityBgStepIsoMs(
    m.createdAt || m.viewableAt || step?.created_at || step?.createdAt
  );
}

function parseActivityBgToolArgs(toolCall) {
  const rawArgs =
    toolCall?.args ??
    toolCall?.arguments ??
    toolCall?.argumentsJson ??
    toolCall?.function?.arguments;
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs;
  }
  const rawStr = String(rawArgs || '').trim();
  if (!rawStr) return null;
  try {
    const parsed = JSON.parse(rawStr);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractActivityBgNumericIdx(step) {
  const raw =
    step?.idx ??
    step?.step_index ??
    step?.stepIndex ??
    step?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
  if (raw === null || raw === undefined || raw === '') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function extractActivityBgOriginCid(step) {
  return String(step?.metadata?.sourceTrajectoryStepInfo?.cascadeId || '')
    .trim()
    .toLowerCase();
}

function extractActivityBgSystemRestartMs(step, msg) {
  const m = step?.metadata || {};
  const metaMs =
    parseActivityBgStepIsoMs(
      m.createdAt ||
        m.viewableAt ||
        step?.created_at ||
        step?.createdAt ||
        m.completedAt ||
        m.finishedGeneratingAt ||
        step?.completed_at ||
        step?.completedAt
    ) || 0;
  if (metaMs > 0) return metaMs;
  const tsMatch = String(msg || '').match(/\btimestamp=([0-9T:.+-]+Z?)\b/i);
  return tsMatch ? parseIsoMs(tsMatch[1]) || 0 : 0;
}

function isActivityBgSignalAfterCandidate(signal, cand, allowSameMs) {
  const hasBothTimestamps = signal.timestampMs > 0 && cand.orderMs > 0;
  if (hasBothTimestamps) {
    if (signal.timestampMs > cand.orderMs) return true;
    if (signal.timestampMs < cand.orderMs) return false;
  }
  if (Number.isFinite(signal.stepIdx) && Number.isFinite(cand.stepIdx) && signal.stepIdx !== cand.stepIdx) {
    return signal.stepIdx > cand.stepIdx;
  }
  return hasBothTimestamps && allowSameMs ? signal.order >= cand.order : signal.order > cand.order;
}

function collectActivityBgTerminations(rawSteps) {
  const kills = [];
  const restarts = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    const stepTypeUpper = String(st.type || '').toUpperCase();
    const originCid = extractActivityBgOriginCid(st);
    const stepIdx = extractActivityBgNumericIdx(st);

    if (stepTypeUpper.includes('SYSTEM_MESSAGE') || (st.systemMessage && typeof st.systemMessage === 'object')) {
      const msg = String(
        st.systemMessage?.message || (typeof st.content === 'string' ? st.content : '') || ''
      );
      if (msg && isActivityServerRestartNotice(msg)) {
        restarts.push({
          order: i,
          stepIdx,
          timestampMs: extractActivityBgSystemRestartMs(st, msg),
          originCid,
        });
      }
      continue;
    }

    const tc = st.metadata?.toolCall;
    const rawName = String(tc?.name || tc?.toolName || tc?.function?.name || '')
      .trim()
      .toLowerCase()
      .replace(/^default_api:/, '');
    if (rawName !== 'manage_task' && !(!rawName && stepTypeUpper.includes('MANAGE_TASK'))) {
      continue;
    }
    if (!isRawStepComplete(st) || st.error || st.errorMessage) continue;
    const statusStr = String(st.status || '').trim();
    if (statusStr && ACTIVITY_NON_SUCCESS_STEP_STATUS_RE.test(statusStr)) continue;
    if (hasActivityToolCallFailedOrPending(tc)) continue;

    const args = parseActivityBgToolArgs(tc);
    if (!args) continue;
    const action = String(args.Action ?? args.action ?? '').trim().toLowerCase();
    if (action !== 'kill' && action !== 'cancel') continue;
    const taskId = String(args.TaskId ?? args.taskId ?? args.id ?? '').trim().toLowerCase();
    if (!taskId) continue;

    const timestampMs = extractActivityBgRawEndOrStartMs(st);
    kills.push({
      taskId,
      order: i,
      stepIdx,
      timestampMs,
      originCid,
    });
  }
  return { kills, restarts };
}

function isActivityBgCandidateTerminated(cand, kills, restarts) {
  const normId = cand.id.toLowerCase();
  for (let i = 0; i < kills.length; i += 1) {
    const kill = kills[i];
    const sameOrigin = !cand.originCid || !kill.originCid || cand.originCid === kill.originCid;
    const exactMatch = Boolean(normId && kill.taskId === normId && (normId.includes('/') || sameOrigin));
    let shortMatch = false;
    if (!exactMatch && sameOrigin) {
      if (!kill.taskId.includes('/')) {
        shortMatch =
          (Boolean(normId) && normId.endsWith(`/${kill.taskId}`)) ||
          (!normId && Number.isFinite(cand.stepIdx) && kill.taskId === `task-${cand.stepIdx}`);
      } else if (normId && !normId.includes('/')) {
        shortMatch = cand.originCid
          ? kill.taskId === `${cand.originCid}/${normId}`
          : kill.taskId.endsWith(`/${normId}`);
      } else if (!normId && Number.isFinite(cand.stepIdx) && cand.originCid) {
        shortMatch = kill.taskId === `${cand.originCid}/task-${cand.stepIdx}`;
      }
    }
    if (!exactMatch && !shortMatch) continue;
    if (isActivityBgSignalAfterCandidate(kill, cand, true)) {
      return true;
    }
  }
  for (let i = 0; i < restarts.length; i += 1) {
    const rst = restarts[i];
    if (cand.originCid && rst.originCid && cand.originCid !== rst.originCid) continue;
    if (isActivityBgSignalAfterCandidate(rst, cand, false)) {
      return true;
    }
  }
  return false;
}

/**
 * 从原始步骤数组（SQLite 或 Connect RPC 轨迹）中提取所有仍在运行的非守护后台任务。
 *
 * 仅采信携带结构化 `taskDetails` 且 `status` 尚未进入终态的步骤，天然免疫 append-only
 * `transcript.jsonl` 中历史后台任务永久停留在 `"status":"RUNNING"` 的误判；
 * 同时结合同轨迹中后发的 `manage_task(kill/cancel)` 完结调用与服务重启系统通知剔除已失效任务。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @returns {Array<{ step: object, stepId: string|number, id: string, toolName: string, title: string, startedAtMs: number }>}
 */
export function extractActiveBackgroundTasks(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return [];
  const candidates = [];
  const seen = new Set();
  for (let i = 0; i < rawSteps.length; i += 1) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    const td = st.taskDetails;
    if (!td || typeof td !== 'object') continue;
    if (isRawStepComplete(st)) continue;
    if (isDaemonBackgroundTaskStep(st)) continue;

    const stepId = getStepStableId(st, i);
    const id = String(td.id || '').trim();
    const dedupeKey = id || `step:${stepId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const info = summarizeToolCall(null, st);
    const tdTitle = cleanTaskStepTitle(td.title, 60);
    const tdDesc = cleanTaskStepTitle(td.description, 52);
    const title = tdTitle || info.detail || tdDesc || '';
    const startedAtMs =
      getRawStepStartMs(st) || Math.floor(parseIsoMs(td.movedToBackgroundAt)) || 0;
    const orderMs = extractActivityBgRawStartMs(st, td);
    candidates.push({
      step: st,
      stepId,
      id,
      toolName: info.toolName || 'run_command',
      title,
      startedAtMs,
      orderMs,
      order: i,
      stepIdx: extractActivityBgNumericIdx(st),
      originCid: extractActivityBgOriginCid(st),
    });
  }
  if (candidates.length === 0) return [];

  const { kills, restarts } = collectActivityBgTerminations(rawSteps);
  if (kills.length === 0 && restarts.length === 0) {
    return candidates.map(({ step, stepId, id, toolName, title, startedAtMs }) => ({
      step,
      stepId,
      id,
      toolName,
      title,
      startedAtMs,
    }));
  }

  const tasks = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (isActivityBgCandidateTerminated(cand, kills, restarts)) continue;
    tasks.push({
      step: cand.step,
      stepId: cand.stepId,
      id: cand.id,
      toolName: cand.toolName,
      title: cand.title,
      startedAtMs: cand.startedAtMs,
    });
  }
  return tasks;
}

function buildBackgroundTasksActivity(activeBgTasks, fallbackStartMs = 0) {
  const primary = activeBgTasks[activeBgTasks.length - 1];
  const isTimer = primary.toolName === 'schedule';
  const actionKey = isTimer ? 'schedule' : 'background_task';
  const label = isTimer ? '定时任务' : '后台任务';
  const detail =
    activeBgTasks.length > 1
      ? primary.title
        ? `${primary.title} (+${activeBgTasks.length - 1})`
        : `+${activeBgTasks.length}`
      : primary.title || '';
  const startedAtMs = primary.startedAtMs || Math.floor(fallbackStartMs || 0);
  const idSig = activeBgTasks.map((t) => t.id || t.stepId).join(',');
  return {
    phase: 'tool',
    toolName: primary.toolName || 'run_command',
    actionKey,
    waitingApproval: false,
    detailKey: '',
    label,
    detail,
    stepProgress: activeBgTasks.length > 1 ? String(activeBgTasks.length) : '',
    startedAtMs,
    signature: `bg-task:${idSig}:${detail}`,
  };
}

export function extractLiveActivity(rawSteps = [], isRunning = false, fallbackStartMs = 0) {
  if (!isRunning) return null;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    const startMs = Math.floor(fallbackStartMs || 0);
    return {
      phase: 'thinking',
      actionKey: 'thinking',
      waitingApproval: false,
      detailKey: '',
      label: '推理中',
      detail: '',
      stepProgress: '',
      startedAtMs: startMs,
      signature: `init:0`,
    };
  }

  const hasBracketPrefix = (text) => /^\[\d+\s*\/\s*\d+\]/.test(String(text || '').trim());

  let lastPlannerIdx = -1;
  let lastUserIdx = -1;
  let lastCheckpointIdx = -1;
  for (let i = rawSteps.length - 1; i >= 0; i--) {
    const st = rawSteps[i];
    const t = String(st?.type || '').toUpperCase();
    if (lastCheckpointIdx === -1 && isCheckpointStep(st)) {
      lastCheckpointIdx = i;
    }
    if (lastPlannerIdx === -1 && isPlannerStep(st)) {
      lastPlannerIdx = i;
    }
    if (lastUserIdx === -1 && t.includes('USER_INPUT')) {
      lastUserIdx = i;
    }
    if (lastPlannerIdx !== -1 && lastUserIdx !== -1 && lastCheckpointIdx !== -1) break;
  }

  // 忽略末尾已完成的辅助元数据步骤（如 MEMENTO / EPHEMERAL_MESSAGE），避免掩盖正在运行或刚完成的压缩/工具步骤
  let lastIdx = rawSteps.length - 1;
  while (lastIdx > 0 && isAuxiliaryMetaStep(rawSteps[lastIdx]) && isRawStepComplete(rawSteps[lastIdx])) {
    lastIdx--;
  }
  const lastStep = rawSteps[lastIdx];
  const lastStepId = getStepStableId(lastStep, lastIdx);
  const lastComplete = isRawStepComplete(lastStep);
  const taskSteps = extractLatestTaskSteps(rawSteps, lastUserIdx >= 0 ? lastUserIdx + 1 : 0);
  const activeBgTasks = extractActiveBackgroundTasks(rawSteps);

  function describeStreamingPlannerActivity(startMs) {
    const tools = getStepPlannerToolCalls(lastStep);
    const respText = getStepResponseText(lastStep);
    const thinkText = getStepThinkingText(lastStep);

    if (tools.length > 0) {
      const activeTool = tools[tools.length - 1];
      const info = summarizeToolCall(activeTool, lastStep);
      const stepProgress =
        tools.length > 1 && !hasBracketPrefix(info.detail) ? `${tools.length}/${tools.length}` : '';
      const phase = info.isAskUser || info.isSwarmWait ? 'waiting' : 'tool';
      return {
        phase,
        toolName: info.toolName,
        actionKey: info.actionKey,
        waitingApproval: false,
        detailKey: '',
        label: info.label,
        detail: info.detail,
        stepProgress,
        startedAtMs: startMs,
        signature: `planner-tool:${lastStepId}:${tools.length}:${info.actionKey}:${info.detail}`,
      };
    }

    if (respText.length > 0) {
      const snippet = cleanSingleLineSnippet(respText, 52, true);
      return {
        phase: 'responding',
        actionKey: 'responding',
        waitingApproval: false,
        detailKey: '',
        label: '正在输出回复',
        detail: snippet,
        stepProgress: '',
        startedAtMs: startMs,
        signature: `responding:${lastStepId}:${snippet}`,
      };
    }

    if (thinkText.length > 0) {
      const snippet = cleanSingleLineSnippet(thinkText, 52, true);
      return {
        phase: 'thinking',
        actionKey: 'thinking',
        waitingApproval: false,
        detailKey: '',
        label: '推理中',
        detail: snippet,
        stepProgress: '',
        startedAtMs: startMs,
        signature: `thinking:${lastStepId}:${snippet}`,
      };
    }

    return {
      phase: 'thinking',
      actionKey: 'thinking',
      waitingApproval: false,
      detailKey: '',
      label: '推理中',
      detail: '',
      stepProgress: '',
      startedAtMs: startMs,
      signature: `waiting-ttft:${lastStepId}`,
    };
  }

  function describeRunningToolActivity(startMs, prevStepEndMs) {
    // 末尾是未完成的工具执行步骤（仅关联压缩边界之后的最近一轮 PLANNER_RESPONSE）
    let matchedPlannerTool = null;
    let stepProgress = '';
    if (lastPlannerIdx >= 0 && lastPlannerIdx > lastUserIdx && lastPlannerIdx > lastCheckpointIdx) {
      const pTools = getStepPlannerToolCalls(rawSteps[lastPlannerIdx]);
      const toolStepsAfterPlanner = [];
      for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
        const kt = String(rawSteps[k]?.type || '').toUpperCase();
        if (!kt.includes('CHECKPOINT') && !kt.includes('MEMENTO') && !kt.includes('EPHEMERAL')) {
          toolStepsAfterPlanner.push(rawSteps[k]);
        }
      }
      const toolIdx = toolStepsAfterPlanner.length - 1;
      if (toolIdx >= 0 && toolIdx < pTools.length) {
        matchedPlannerTool = pTools[toolIdx];
        if (pTools.length > 1) {
          stepProgress = `${toolIdx + 1}/${pTools.length}`;
        }
      }
    }

    const info = summarizeToolCall(matchedPlannerTool, lastStep);
    if (hasBracketPrefix(info.detail)) {
      stepProgress = '';
    }
    const waiting = isWaitingStepStatus(lastStep?.status) || info.isAskUser || Boolean(info.isSwarmWait);
    const waitingApproval = Boolean(waiting && !info.isAskUser && !info.isSwarmWait);
    const resolvedStartMs = startMs || prevStepEndMs || 0;
    const label = waitingApproval ? `等待确认 · ${info.label}` : info.label;

    return {
      phase: waiting ? 'waiting' : 'tool',
      toolName: info.toolName,
      actionKey: info.actionKey,
      waitingApproval,
      detailKey: '',
      label,
      detail: info.detail,
      stepProgress,
      startedAtMs: resolvedStartMs,
      signature: `step-run:${lastStepId}:${waiting}:${info.actionKey}:${stepProgress}:${info.detail}`,
    };
  }

  function describeCheckpointResumeActivity() {
    const cpStep = rawSteps[lastCheckpointIdx];
    const cpStepId = getStepStableId(cpStep, lastCheckpointIdx);
    const prevBeforeCpMs =
      lastCheckpointIdx > 0
        ? getRawStepFinishMs(rawSteps[lastCheckpointIdx - 1]) ||
          getRawStepEndMs(rawSteps[lastCheckpointIdx - 1])
        : 0;
    const cpFinishMs = getRawStepFinishMs(cpStep);
    const cpStartMs =
      cpFinishMs ||
      getRawStepStartMs(cpStep) ||
      prevBeforeCpMs ||
      Math.floor(fallbackStartMs || 0);
    return {
      phase: 'compacting',
      actionKey: 'compacting',
      waitingApproval: false,
      detailKey: cpFinishMs > 0 ? 'compaction_resuming' : '',
      label: '上下文压缩',
      detail: cpFinishMs > 0 ? '已完成压缩，正在恢复推理' : '',
      stepProgress: '',
      startedAtMs: cpStartMs,
      signature: cpFinishMs > 0 ? `compacting-done:${cpStepId}` : `compacting:${cpStepId}`,
    };
  }

  function describePendingPlannerToolActivity(plannerStep, plannerStepId, pTools, completedAfterPlanner) {
    const currentTool = pTools[completedAfterPlanner];
    const info = summarizeToolCall(currentTool, null);
    const stepProgress =
      pTools.length > 1 && !hasBracketPrefix(info.detail)
        ? `${completedAfterPlanner + 1}/${pTools.length}`
        : '';
    // 优先采用上一已完成步骤的真实完成时刻，若为 transcript.jsonl 无完成时间戳则回退至步骤创建时刻
    const startMs =
      getRawStepFinishMs(lastStep) ||
      getRawStepFinishMs(plannerStep) ||
      getRawStepEndMs(lastStep) ||
      getRawStepEndMs(plannerStep) ||
      0;
    const phase = info.isAskUser || info.isSwarmWait ? 'waiting' : 'tool';

    return {
      phase,
      toolName: info.toolName,
      actionKey: info.actionKey,
      waitingApproval: false,
      detailKey: '',
      label: info.label,
      detail: info.detail,
      stepProgress,
      startedAtMs: startMs,
      signature: `pending-tool:${plannerStepId}:${completedAfterPlanner}:${info.actionKey}:${stepProgress}:${info.detail}`,
    };
  }

  function describeCompletedToolBatchActivity(pTools, toolStepsAfterPlanner) {
    const infos = pTools.map((t, idx) =>
      summarizeToolCall(t, toolStepsAfterPlanner[idx] || lastStep)
    );
    const swarmWaitInfo = infos.find((x) => x.isSwarmWait);
    if (swarmWaitInfo) {
      const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
      return {
        phase: 'waiting',
        toolName: swarmWaitInfo.toolName,
        actionKey: swarmWaitInfo.actionKey,
        waitingApproval: false,
        detailKey: '',
        label: swarmWaitInfo.label,
        detail: swarmWaitInfo.detail,
        stepProgress: '',
        startedAtMs: startMs,
        signature: `swarm-wait:${lastStepId}:${swarmWaitInfo.detail}`,
      };
    }
    const lastToolInfo = infos[infos.length - 1];
    const allSameLabel = infos.every((x) => x.actionKey === lastToolInfo.actionKey);
    const detailsList = infos.map((x) => x.detail).filter(Boolean);
    const combinedDetail =
      infos.length > 1 && allSameLabel
        ? cleanLiteralSnippet(detailsList.join(', '), 64)
        : lastToolInfo.detail || cleanLiteralSnippet(detailsList.join(', '), 64);
    const stepProgress =
      pTools.length > 1 && !hasBracketPrefix(combinedDetail)
        ? `${pTools.length}/${pTools.length}`
        : '';
    const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
    return {
      phase: 'thinking',
      toolName: lastToolInfo.toolName,
      actionKey: lastToolInfo.actionKey,
      waitingApproval: false,
      detailKey: '',
      label: lastToolInfo.label,
      detail: combinedDetail,
      stepProgress,
      startedAtMs: startMs,
      signature: `post-tool-think:${lastStepId}:${lastToolInfo.actionKey}:${combinedDetail}`,
    };
  }

  const resolveActivity = () => {
  // 情况 A：最后一个有效步骤本身尚未完成（正在流式生成、正在上下文压缩或正在执行工具）
  if (!lastComplete) {
    if (
      lastStep?.taskDetails &&
      typeof lastStep.taskDetails === 'object' &&
      !isDaemonBackgroundTaskStep(lastStep) &&
      activeBgTasks.length > 0
    ) {
      return buildBackgroundTasksActivity(activeBgTasks, fallbackStartMs);
    }
    const prevStepEndMs =
      lastIdx > 0
        ? getRawStepFinishMs(rawSteps[lastIdx - 1]) || getRawStepEndMs(rawSteps[lastIdx - 1])
        : 0;
    const startMs =
      getRawStepStartMs(lastStep) || prevStepEndMs || Math.floor(fallbackStartMs || 0);

    if (isCheckpointStep(lastStep)) {
      return {
        phase: 'compacting',
        actionKey: 'compacting',
        waitingApproval: false,
        detailKey: '',
        label: '上下文压缩',
        detail: '',
        stepProgress: '',
        startedAtMs: startMs,
        signature: `compacting:${lastStepId}`,
      };
    }

    if (isPlannerStep(lastStep)) {
      return describeStreamingPlannerActivity(startMs);
    }

    return describeRunningToolActivity(startMs, prevStepEndMs);
  }

  // 情况 A2：最新关键里程碑是已完成态 (DONE) 的上下文压缩步骤（如 transcript.jsonl 写入的 CHECKPOINT
  // 或 RPC 压缩刚完成正组装压缩后上下文准备下一轮推理），严禁穿透回溯到压缩前的旧工具操作
  if (lastCheckpointIdx >= 0 && lastCheckpointIdx > lastPlannerIdx && lastCheckpointIdx > lastUserIdx) {
    let hasPostCheckpointToolStep = false;
    for (let k = lastCheckpointIdx + 1; k <= lastIdx; k++) {
      const kt = String(rawSteps[k]?.type || '').toUpperCase();
      if (
        !isCheckpointStep(rawSteps[k]) &&
        !isAuxiliaryMetaStep(rawSteps[k]) &&
        !kt.includes('GENERIC') &&
        !kt.includes('SYSTEM')
      ) {
        hasPostCheckpointToolStep = true;
        break;
      }
    }
    if (!hasPostCheckpointToolStep) {
      return describeCheckpointResumeActivity();
    }
  }

  // 情况 B：末尾步骤已是完成态 (DONE)，但整个会话仍处于 RUNNING 状态（仅在压缩边界之后匹配上一轮 PLANNER_RESPONSE）
  if (lastPlannerIdx >= 0 && lastPlannerIdx > lastUserIdx && lastPlannerIdx > lastCheckpointIdx) {
    const plannerStep = rawSteps[lastPlannerIdx];
    const plannerStepId = getStepStableId(plannerStep, lastPlannerIdx);
    const pTools = getStepPlannerToolCalls(plannerStep);
    const toolStepsAfterPlanner = [];
    for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
      const kt = String(rawSteps[k]?.type || '').toUpperCase();
      if (!kt.includes('CHECKPOINT') && !kt.includes('MEMENTO') && !kt.includes('EPHEMERAL')) {
        toolStepsAfterPlanner.push(rawSteps[k]);
      }
    }
    const completedAfterPlanner = toolStepsAfterPlanner.length;

    // B1：上一轮 PLANNER_RESPONSE 发出的 N 个工具调用尚有未落盘完成的项 (completedAfterPlanner < N)
    if (pTools.length > 0 && completedAfterPlanner < pTools.length) {
      return describePendingPlannerToolActivity(plannerStep, plannerStepId, pTools, completedAfterPlanner);
    }

    // B1.5：若存在尚未完成的后台任务（如模型已结束本轮回复等待 run_command / schedule 完成），优先展示后台任务状态
    if (activeBgTasks.length > 0) {
      return buildBackgroundTasksActivity(activeBgTasks, fallbackStartMs);
    }

    // B2：上一轮发出的工具已全部执行完毕，按各自对应的工具完成步骤提取目标文件/命令
    if (pTools.length > 0 && completedAfterPlanner >= pTools.length) {
      return describeCompletedToolBatchActivity(pTools, toolStepsAfterPlanner);
    }

    // B2.5：Connect RPC / SQLite 轨迹中工具作为独立步骤存在（plannerResponse.toolCalls 为空）时，直接提取最后一个工具步骤的目标文件/命令
    if (lastIdx > lastPlannerIdx) {
      const stepTypeUpper = String(lastStep?.type || '').toUpperCase();
      const hasStepToolMeta = Boolean(lastStep?.metadata?.toolCall?.name);
      if (!stepTypeUpper.includes('USER_INPUT') && (!stepTypeUpper.includes('GENERIC') || hasStepToolMeta)) {
        const lastInfo = summarizeToolCall(null, lastStep);
        if (lastInfo.toolName !== 'tool' || lastInfo.detail) {
          const startMs = getRawStepFinishMs(lastStep) || getRawStepEndMs(lastStep) || 0;
          if (lastInfo.isSwarmWait) {
            return {
              phase: 'waiting',
              toolName: lastInfo.toolName,
              actionKey: lastInfo.actionKey,
              waitingApproval: false,
              detailKey: '',
              label: lastInfo.label,
              detail: lastInfo.detail,
              stepProgress: '',
              startedAtMs: startMs,
              signature: `swarm-wait:${lastStepId}:${lastInfo.detail}`,
            };
          }
          return {
            phase: 'thinking',
            toolName: lastInfo.toolName,
            actionKey: lastInfo.actionKey,
            waitingApproval: false,
            detailKey: '',
            label: lastInfo.label,
            detail: lastInfo.detail,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `post-step-tool:${lastStepId}:${lastInfo.actionKey}:${lastInfo.detail}`,
          };
        }
      }
    }

    // B3：末尾即为无工具调用的 PLANNER_RESPONSE（但会话仍处于 RUNNING），展示最新回复或思考摘要
    if (lastPlannerIdx === lastIdx) {
      const respText = getStepResponseText(plannerStep);
      const thinkText = getStepThinkingText(plannerStep);
      const startMs = getRawStepFinishMs(plannerStep) || getRawStepStartMs(plannerStep) || 0;
      if (respText.length > 0) {
        const snippet = cleanSingleLineSnippet(respText, 52, true);
        if (snippet) {
          return {
            phase: 'responding',
            actionKey: 'responding',
            waitingApproval: false,
            detailKey: '',
            label: '正在输出回复',
            detail: snippet,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `responding-done:${lastStepId}:${snippet}`,
          };
        }
      }
      if (thinkText.length > 0) {
        const snippet = cleanSingleLineSnippet(thinkText, 52, true);
        if (snippet) {
          return {
            phase: 'thinking',
            actionKey: 'thinking',
            waitingApproval: false,
            detailKey: '',
            label: '推理中',
            detail: snippet,
            stepProgress: '',
            startedAtMs: startMs,
            signature: `thinking-done:${lastStepId}:${snippet}`,
          };
        }
      }
    }
  }

  // B4：末尾是 USER_INPUT 或普通完成步骤（若仍有未完成后台任务，优先保留后台任务跟踪）
  if (activeBgTasks.length > 0) {
    return buildBackgroundTasksActivity(activeBgTasks, fallbackStartMs);
  }
  const startMs = getRawStepFinishMs(lastStep) || getRawStepStartMs(lastStep) || 0;
  return {
    phase: 'thinking',
    actionKey: 'thinking',
    waitingApproval: false,
    detailKey: '',
    label: '推理中',
    detail: '',
    stepProgress: '',
    startedAtMs: startMs,
    signature: `post-step-think:${lastStepId}`,
  };
  };

  const activity = resolveActivity();
  return taskSteps ? { ...activity, taskSteps } : activity;
}

/**
 * 识别并规范化蜂群（Native Swarm）工蜂节点的身份信息，剥离冗余的 `Swarm Worker (<name>)` 包裹。
 *
 * @param {{ role?: string, typeName?: string, agentScriptName?: string, memberName?: string }} [input={}]
 * @returns {{ isSwarmWorker: boolean, memberName: string, isMonitor: boolean, isNarrator: boolean, isAuxiliary: boolean }}
 */
export function parseSwarmWorkerRole(input = {}) {
  const rawRole = String(input?.role || '').trim();
  const rawType = String(input?.typeName || '').trim().toLowerCase();
  const rawScript = String(input?.agentScriptName || '').trim();
  const explicitMember = String(input?.memberName || '').trim();

  const wrapperMatch = rawRole.match(/^Swarm\s+Worker\s*\(([^)]+)\)\s*$/i);
  const isSwarmWorker = Boolean(
    explicitMember || wrapperMatch || rawType === 'worker' || rawType === 'swarm_worker'
  );
  if (!isSwarmWorker) {
    return {
      isSwarmWorker: false,
      memberName: '',
      isMonitor: false,
      isNarrator: false,
      isAuxiliary: false,
    };
  }

  const candidate =
    explicitMember ||
    (wrapperMatch ? wrapperMatch[1] : '') ||
    rawScript ||
    (rawRole.toLowerCase() !== 'worker' && rawRole.toLowerCase() !== 'swarm worker' ? rawRole : '');
  const memberName = String(candidate || '').replace(/^@+/, '').trim();
  const isMonitor = /^monitor(?:-\d+)?$/i.test(memberName);
  const isNarrator = /^narrator(?:-\d+)?$/i.test(memberName);
  return {
    isSwarmWorker: true,
    memberName,
    isMonitor,
    isNarrator,
    isAuxiliary: isMonitor || isNarrator,
  };
}

/**
 * 判断原始轨迹步骤是否已调用 `swarm_wait` 进入留言板待命状态（且后续尚未收到新的用户提问或系统唤醒消息）。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @returns {boolean}
 */
export function isParkedOnSwarmWait(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return false;
  let lastIdx = rawSteps.length - 1;
  while (lastIdx > 0 && isAuxiliaryMetaStep(rawSteps[lastIdx]) && isRawStepComplete(rawSteps[lastIdx])) {
    lastIdx--;
  }
  let lastPlannerIdx = -1;
  for (let i = lastIdx; i >= 0; i--) {
    const st = rawSteps[i];
    const t = String(st?.type || '').trim().toUpperCase();
    if (t.includes('USER_INPUT') || t.includes('SYSTEM_MESSAGE') || isCheckpointStep(st)) {
      return false;
    }
    if (isPlannerStep(st)) {
      lastPlannerIdx = i;
      break;
    }
  }
  if (lastPlannerIdx < 0) return false;

  const pTools = getStepPlannerToolCalls(rawSteps[lastPlannerIdx]);
  if (
    pTools.some((tc) => {
      const n = String(tc?.name || tc?.toolName || tc?.function?.name || '')
        .trim()
        .toLowerCase()
        .replace(/^default_api:/, '');
      return n === 'swarm_wait';
    })
  ) {
    return true;
  }

  for (let k = lastPlannerIdx + 1; k <= lastIdx; k++) {
    const st = rawSteps[k];
    const toolName = String(st?.metadata?.toolCall?.name || '')
      .trim()
      .toLowerCase()
      .replace(/^default_api:/, '');
    if (toolName === 'swarm_wait') return true;
    const rawContent = String(st?.content || '').trim();
    if (/Waiting for a message that calls on you|Waiting for any message posted after/i.test(rawContent)) {
      return true;
    }
  }
  return false;
}

function parseSwarmToolArgs(rawToolCall) {
  if (!rawToolCall || typeof rawToolCall !== 'object') return null;
  const direct = rawToolCall.args || rawToolCall.arguments;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return direct;
  }
  const rawJson =
    typeof rawToolCall.argumentsJson === 'string'
      ? rawToolCall.argumentsJson
      : typeof direct === 'string'
        ? direct
        : typeof rawToolCall.function?.arguments === 'string'
          ? rawToolCall.function.arguments
          : '';
  if (!rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeSwarmToolName(rawToolCall) {
  return String(
    rawToolCall?.name || rawToolCall?.toolName || rawToolCall?.function?.name || ''
  )
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
}

function isSwarmStepCompletedSuccess(step) {
  const st = typeof step?.status === 'string' ? step.status.trim().toUpperCase() : '';
  if (st) {
    if (!LIVE_TERMINAL_STATUSES.has(st)) {
      return false;
    }
    if (
      st.includes('ERROR') ||
      st.includes('CANCEL') ||
      st.includes('FAIL') ||
      st.includes('INTERRUPT') ||
      st.includes('INVALID')
    ) {
      return false;
    }
  }
  if (hasActivityToolCallFailedOrPending(step?.metadata?.toolCall)) {
    return false;
  }
  return true;
}

function extractSwarmCallIntent(rawToolCall) {
  const args = parseSwarmToolArgs(rawToolCall);
  if (!args || typeof args.action !== 'string') return null;
  const action = args.action.trim().toLowerCase();
  if (action === 'title') {
    if (typeof args.title !== 'string') return null;
    const nextTitle = args.title.trim();
    if (!nextTitle) return null;
    return { action: 'title', value: nextTitle, sig: `title:${nextTitle}` };
  }
  if (action === 'kill') {
    if (typeof args.name !== 'string') return null;
    const member = args.name.trim().replace(/^@+/, '').toLowerCase();
    if (!member) return null;
    return { action: 'kill', value: member, sig: `kill:${member}` };
  }
  return null;
}

/**
 * 从原始轨迹 RPC 步骤中提取 Native Swarm 元数据（纯 RPC 解析，无需读取远端磁盘 `members.json`）：
 * - `title`：最后一次成功调用 `swarm(action: "title")` 设置的蜂群标题；
 * - `killedMembers`：被 `swarm(action: "kill")` 终止的工蜂成员名（小写去 `@`）及其终止时间戳映射。
 *
 * @param {Array<object>} [rawSteps=[]]
 * @returns {{ title?: string, killedMembers?: Record<string, number> } | null}
 */
export function extractSwarmMetaFromSteps(rawSteps = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;

  const executedToolCallIds = new Set();
  for (const st of rawSteps) {
    const tc = st?.metadata?.toolCall;
    if (!tc || normalizeSwarmToolName(tc) !== 'swarm') continue;
    const tcId = String(tc.id || tc.toolCallId || '').trim();
    if (tcId) {
      executedToolCallIds.add(tcId);
    }
  }

  let title = '';
  const killedMap = new Map();

  const applyIntent = (intent, stepMs) => {
    if (!intent) return;
    if (intent.action === 'title') {
      title = intent.value;
    } else if (intent.action === 'kill') {
      const prevMs = killedMap.get(intent.value);
      killedMap.set(intent.value, prevMs === undefined ? stepMs : Math.max(prevMs, stepMs));
    }
  };

  for (let i = 0; i < rawSteps.length; i++) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    const stepMs =
      parseIsoMs(st?.metadata?.completedAt || st?.metadata?.createdAt || st?.created_at) || 0;

    const execTc = st?.metadata?.toolCall;
    if (execTc && normalizeSwarmToolName(execTc) === 'swarm') {
      if (isSwarmStepCompletedSuccess(st)) {
        applyIntent(extractSwarmCallIntent(execTc), stepMs);
      }
      continue;
    }

    if (!isSwarmStepCompletedSuccess(st)) continue;
    const plannerCalls = getStepPlannerToolCalls(st);
    if (plannerCalls.length === 0) continue;

    // 收集同一轮次内无 toolCall.id 的执行步骤签名，防止失败或进行中的无 ID 执行步骤回落误触发 planner 提案
    let turnIdlessExecCounts = null;
    for (const tc of plannerCalls) {
      if (normalizeSwarmToolName(tc) !== 'swarm') continue;
      const tcId = String(tc?.id || tc?.toolCallId || '').trim();
      if (tcId && executedToolCallIds.has(tcId)) {
        continue;
      }
      const intent = extractSwarmCallIntent(tc);
      if (!intent) continue;
      if (!tcId) {
        if (!turnIdlessExecCounts) {
          turnIdlessExecCounts = new Map();
          for (let j = i + 1; j < rawSteps.length; j++) {
            const nextSt = rawSteps[j];
            if (!nextSt || typeof nextSt !== 'object') continue;
            const nt = String(nextSt.type || '').trim().toUpperCase();
            if (
              isPlannerStep(nextSt) ||
              nt.includes('USER_INPUT') ||
              nt.includes('SYSTEM_MESSAGE') ||
              isCheckpointStep(nextSt)
            ) {
              break;
            }
            const nextExecTc = nextSt?.metadata?.toolCall;
            if (!nextExecTc || normalizeSwarmToolName(nextExecTc) !== 'swarm') continue;
            const nextExecId = String(nextExecTc.id || nextExecTc.toolCallId || '').trim();
            if (nextExecId) continue;
            const nextIntent = extractSwarmCallIntent(nextExecTc);
            if (!nextIntent) continue;
            turnIdlessExecCounts.set(
              nextIntent.sig,
              (turnIdlessExecCounts.get(nextIntent.sig) || 0) + 1
            );
          }
        }
        const matchedCount = turnIdlessExecCounts.get(intent.sig) || 0;
        if (matchedCount > 0) {
          turnIdlessExecCounts.set(intent.sig, matchedCount - 1);
          continue;
        }
      }
      applyIntent(intent, stepMs);
    }
  }

  if (!title && killedMap.size === 0) return null;
  let killedMembers = null;
  if (killedMap.size > 0) {
    killedMembers = {};
    for (const [member, killMs] of killedMap.entries()) {
      Object.defineProperty(killedMembers, member, {
        value: killMs,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return {
    ...(title ? { title } : {}),
    ...(killedMembers ? { killedMembers } : {}),
  };
}
