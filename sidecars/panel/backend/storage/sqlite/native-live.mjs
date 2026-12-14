/** @fileoverview SQLite 活动尾步、父链与后台任务读取。 */

import { SQLITE_IN_CHUNK_SIZE, getNodeSqliteDatabaseSync, withReadOnlySqliteDb } from './client.mjs';
import { basename, join } from 'node:path';
import {
  decodeProtoSelectiveStepPayload,
  decodeProtoStepMeta,
  decodeProtoStepStatusEnum,
  decodeProtoStepTypeEnum,
  decodeProtoTaskDetails,
  isInvokeSubagentToolName,
  mapRunningGenericToolStepType,
} from './native-step.mjs';
import { existsSync } from 'node:fs';
import { UUID_FILE_RE, pickReadOnlySqliteOpts } from './native-summary.mjs';
import { toUint8Array } from '../proto-wire.mjs';
import { decodeProtoGeneratorMeta, decodeProtoTrajectoryMetadataSlice } from './native-metadata.mjs';

export const ACTIVE_TASK_STEP_STATUS_NUMS = new Set([1, 2, 8, 9, 11]);

const ACTIVE_TASK_STATUS_SQL = '1, 2, 8, 9, 11';

const SQLITE_SERVER_RESTART_NOTICE_RE =
  /\bAll your background tasks have been stopped due to server restart\b/i;

function parseSqliteBgIsoMs(value) {
  if (typeof value !== 'string' || !value) return 0;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return 0;
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i);
  if (!fraction) return ms;
  return Math.floor(ms / 1000) * 1000 + Number(`0.${fraction[1]}`) * 1000;
}

function extractSqliteBgSystemNoticeMs(meta, msg) {
  const metaMs = parseSqliteBgIsoMs(
    meta?.createdAt || meta?.viewableAt || meta?.completedAt || meta?.finishedGeneratingAt
  );
  if (metaMs > 0) return metaMs;
  const tsMatch = String(msg || '').match(/\btimestamp=([0-9T:.+-]+Z?)\b/i);
  return tsMatch ? parseSqliteBgIsoMs(tsMatch[1]) : 0;
}

function parseSqliteBgManageTaskKill(toolCall) {
  const rawName = String(toolCall?.name || '')
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
  if (rawName !== 'manage_task') return null;
  const rawArgs = String(toolCall?.argumentsJson || '').trim();
  if (!rawArgs) return null;
  try {
    const parsed = JSON.parse(rawArgs);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const action = String(parsed.Action ?? parsed.action ?? '').trim().toLowerCase();
    if (action !== 'kill' && action !== 'cancel') return null;
    const taskId = String(parsed.TaskId ?? parsed.taskId ?? parsed.id ?? '').trim().toLowerCase();
    return taskId ? { taskId } : null;
  } catch {
    return null;
  }
}

function isSqliteBgSignalAfterCandidate(signal, cand, allowSameMs) {
  if (signal.timestampMs > 0 && cand.startedAtMs > 0) {
    if (signal.timestampMs > cand.startedAtMs) return true;
    if (signal.timestampMs < cand.startedAtMs) return false;
    return allowSameMs ? signal.idx >= cand.idx : signal.idx > cand.idx;
  }
  return signal.idx > cand.idx;
}

function collectSqliteBgTerminations(db, normCid) {
  const kills = [];
  const restarts = [];

  try {
    const doneToolRows = db
      .prepare(
        `SELECT idx, metadata
         FROM steps
         WHERE step_type = 132
           AND status = 3
           AND metadata IS NOT NULL
         ORDER BY idx ASC`
      )
      .all();
    for (const row of doneToolRows || []) {
      const idx = Number(row?.idx);
      if (!Number.isFinite(idx)) continue;
      const metaBytes = toUint8Array(row?.metadata);
      if (!metaBytes || metaBytes.byteLength === 0) continue;
      const metaBuf = Buffer.isBuffer(metaBytes)
        ? metaBytes
        : Buffer.from(metaBytes.buffer, metaBytes.byteOffset, metaBytes.byteLength);
      if (!metaBuf.includes('manage_task') && !metaBuf.includes('MANAGE_TASK')) continue;
      let metadata = null;
      try {
        metadata = decodeProtoStepMeta(metaBytes, idx);
      } catch {
        continue;
      }
      const originCid = String(metadata?.sourceTrajectoryStepInfo?.cascadeId || '')
        .trim()
        .toLowerCase();
      if (originCid && normCid && originCid !== normCid) continue;
      const killArgs = parseSqliteBgManageTaskKill(metadata?.toolCall);
      if (!killArgs) continue;
      const timestampMs = parseSqliteBgIsoMs(
        metadata?.completedAt ||
          metadata?.finishedGeneratingAt ||
          metadata?.createdAt ||
          metadata?.viewableAt
      );
      kills.push({
        taskId: killArgs.taskId,
        idx,
        timestampMs,
        originCid: originCid || normCid,
      });
    }
  } catch {
    // 兼容精简或旧版 SQLite 表结构
  }

  try {
    const sysRows = db
      .prepare(
        `SELECT idx, metadata, step_payload
         FROM steps
         WHERE step_type = 101
           AND step_payload IS NOT NULL
           AND length(step_payload) > 0
         ORDER BY idx ASC`
      )
      .all();
    for (const row of sysRows || []) {
      const idx = Number(row?.idx);
      if (!Number.isFinite(idx)) continue;
      let decodedPayload = null;
      try {
        decodedPayload = decodeProtoSelectiveStepPayload(row.step_payload, {
          stepTypeNum: 101,
          includeSystemMessage: true,
        });
      } catch {
        continue;
      }
      const msg = String(decodedPayload?.systemMessage?.message || '');
      if (!msg || !SQLITE_SERVER_RESTART_NOTICE_RE.test(msg)) continue;
      let metadata = null;
      if (row?.metadata && row.metadata.byteLength > 0) {
        try {
          metadata = decodeProtoStepMeta(row.metadata, idx);
        } catch {
          metadata = null;
        }
      }
      const originCid = String(metadata?.sourceTrajectoryStepInfo?.cascadeId || '')
        .trim()
        .toLowerCase();
      if (originCid && normCid && originCid !== normCid) continue;
      restarts.push({
        idx,
        timestampMs: extractSqliteBgSystemNoticeMs(metadata, msg),
        originCid: originCid || normCid,
      });
    }
  } catch {
    // 兼容不含 step_payload 列的旧版 SQLite 表结构
  }

  return { kills, restarts };
}

function isSqliteBgCandidateTerminated(cand, kills, restarts) {
  const normId = String(cand.taskId || '').trim().toLowerCase();
  for (let i = 0; i < kills.length; i += 1) {
    const kill = kills[i];
    const sameOrigin = !cand.originCid || !kill.originCid || cand.originCid === kill.originCid;
    const exactMatch = Boolean(normId && kill.taskId === normId && (normId.includes('/') || sameOrigin));
    let shortMatch = false;
    if (!exactMatch && !kill.taskId.includes('/') && sameOrigin) {
      shortMatch =
        (Boolean(normId) && normId.endsWith(`/${kill.taskId}`)) ||
        (!normId && kill.taskId === `task-${cand.idx}`);
    }
    if (!exactMatch && !shortMatch) continue;
    if (isSqliteBgSignalAfterCandidate(kill, cand, true)) {
      return true;
    }
  }
  for (let i = 0; i < restarts.length; i += 1) {
    const rst = restarts[i];
    if (cand.originCid && rst.originCid && cand.originCid !== rst.originCid) continue;
    if (isSqliteBgSignalAfterCandidate(rst, cand, false)) {
      return true;
    }
  }
  return false;
}

function isDaemonBackgroundTaskCall(toolCall) {
  const rawArgs = String(toolCall?.argumentsJson || '').trim();
  if (!rawArgs || !/isdaemon/i.test(rawArgs)) return false;
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed?.IsDaemon === true || parsed?.isDaemon === true;
  } catch {
    return /["']?isDaemon["']?\s*:\s*true\b/i.test(rawArgs);
  }
}

export function fetchRunningTaskDetailsMap(db, runningIndices) {
  const out = new Map();
  if (!db || !Array.isArray(runningIndices) || runningIndices.length === 0) {
    return out;
  }
  try {
    for (let off = 0; off < runningIndices.length; off += SQLITE_IN_CHUNK_SIZE) {
      const batch = runningIndices.slice(off, off + SQLITE_IN_CHUNK_SIZE);
      const placeholders = batch.map(() => '?').join(',');
      for (const row of db
        .prepare(
          `SELECT idx, task_details FROM steps WHERE idx IN (${placeholders}) AND task_details IS NOT NULL AND length(task_details) > 0`
        )
        .iterate(...batch)) {
        if (!row?.task_details || row.task_details.byteLength <= 0) continue;
        try {
          const decoded = decodeProtoTaskDetails(row.task_details);
          if (decoded) out.set(Number(row.idx), decoded);
        } catch {
          // 忽略单步 task_details 解码异常
        }
      }
    }
  } catch {
    // 兼容不含 task_details 列的旧版 SQLite 表结构
  }
  return out;
}

/**
 * 轻量读取本地 SQLite 会话库的父/根会话关联（不扫描或解码 `steps` 全表），
 * 供 `cli-statusline.mjs` 在当前 ID 为子代理时快速跳转至根会话库。
 *
 * @param {string} dbFilePath
 * @param {{ busyTimeoutMs?: number, maxAttempts?: number }} [options={}]
 * @returns {{ parentConversationId: string, rootConversationId: string } | null}
 */
export function readLocalSqliteParentLink(dbFilePath, options = {}) {
  if (!dbFilePath || !existsSync(dbFilePath)) return null;
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) return null;

  const stem = basename(dbFilePath).replace(/\.db$/i, '').trim().toLowerCase();
  const normCid = UUID_FILE_RE.test(stem) ? stem : '';
  const sqliteOpts = pickReadOnlySqliteOpts(options);

  try {
    return withReadOnlySqliteDb(dbFilePath, (db) => {
      let parentConversationId = '';
      let rootConversationId = '';
      try {
        const blobRow = db
          .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1")
          .get();
        const blobBuf = toUint8Array(blobRow?.data);
        if (blobBuf && blobBuf.length > 0) {
          const tm = decodeProtoTrajectoryMetadataSlice(blobBuf, { off: 0 }, blobBuf.length);
          parentConversationId = tm.parentConversationId || '';
          rootConversationId = tm.rootConversationId || '';
        }
      } catch {
        // 兼容未包含 trajectory_metadata_blob 的精简库
      }

      if (!parentConversationId && !rootConversationId) {
        try {
          const genRow = db
            .prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1')
            .get();
          if (genRow?.data) {
            const decoded = decodeProtoGeneratorMeta(genRow.data, false);
            const gmCid = String(decoded?.extraMeta?.cascade_id || '').trim().toLowerCase();
            if (!gmCid || !normCid || gmCid === normCid) {
              if (decoded?.extraMeta?.root_cascade_id) {
                rootConversationId = String(decoded.extraMeta.root_cascade_id).trim().toLowerCase();
              }
              if (decoded?.extraMeta?.parent_cascade_id) {
                parentConversationId = String(decoded.extraMeta.parent_cascade_id).trim().toLowerCase();
              }
            }
          }
        } catch {
          // 忽略 gen_metadata 探测异常
        }
      }

      return { parentConversationId, rootConversationId };
    }, sqliteOpts);
  } catch {
    return null;
  }
}

/**
 * 仅读取本地 SQLite 会话库末尾 `tailLimit` 步（`ORDER BY idx DESC LIMIT ?`），
 * 供旁路运行会话活体检测（`extractLiveActivity`）使用，避免全表扫描与 `gen_metadata` 解码。
 *
 * @param {string} dbFilePath
 * @param {number} [tailLimit=16]
 * @param {{ busyTimeoutMs?: number, maxAttempts?: number }} [options={}]
 * @returns {{ cascadeId: string, steps: object[] } | null}
 */
export function readLocalSqliteLiveTail(dbFilePath, tailLimit = 16, options = {}) {
  if (!dbFilePath || !existsSync(dbFilePath)) return null;
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) return null;

  const limit = Math.max(1, Math.min(64, Math.floor(Number(tailLimit) || 16)));
  let normCid = '';
  const stem = basename(dbFilePath).replace(/\.db$/i, '').trim().toLowerCase();
  if (UUID_FILE_RE.test(stem)) {
    normCid = stem;
  }
  const sqliteOpts = pickReadOnlySqliteOpts(options);

  try {
    return withReadOnlySqliteDb(dbFilePath, (db) => {
      if (!normCid) {
        try {
          const metaRow = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 1').get();
          if (metaRow?.cascade_id) {
            normCid = String(metaRow.cascade_id).trim().toLowerCase();
          }
        } catch {
          // 忽略无 trajectory_meta 的库
        }
      }

      const descRows = db
        .prepare('SELECT idx, step_type, status, metadata FROM steps ORDER BY idx DESC LIMIT ?')
        .all(limit);
      if (!descRows || descRows.length === 0) {
        return { cascadeId: normCid, steps: [] };
      }

      const ascRows = descRows.slice().reverse();
      const ownStepRecords = [];
      const payloadIndices = [];
      for (const row of ascRows) {
        const idx = Number.isFinite(Number(row?.idx)) ? Number(row.idx) : ownStepRecords.length;
        const stepTypeNum = Number(row?.step_type || 0);
        const statusNum = Number(row?.status || 0);
        let metadata = { sourceTrajectoryStepInfo: { stepIndex: idx } };
        if (row?.metadata && row.metadata.byteLength > 0) {
          try {
            metadata = decodeProtoStepMeta(row.metadata, idx);
          } catch {
            // 忽略单步元数据解码异常
          }
        }
        const originCid = String(metadata.sourceTrajectoryStepInfo?.cascadeId || '')
          .trim()
          .toLowerCase();
        if (originCid && normCid && originCid !== normCid) continue;
        ownStepRecords.push({ idx, stepTypeNum, statusNum, metadata });
        if (stepTypeNum !== 132 || !metadata?.toolCall?.argumentsJson) {
          payloadIndices.push(idx);
        }
      }

      const payloadByIdx = new Map();
      if (payloadIndices.length > 0) {
        try {
          const placeholders = payloadIndices.map(() => '?').join(',');
          const pRows = db
            .prepare(`SELECT idx, step_payload FROM steps WHERE idx IN (${placeholders})`)
            .all(...payloadIndices);
          for (const pRow of pRows || []) {
            if (pRow?.step_payload && pRow.step_payload.byteLength > 0) {
              payloadByIdx.set(Number(pRow.idx), pRow.step_payload);
            }
          }
        } catch {
          // 兼容不含 step_payload 列的旧表
        }
      }

      const runningTaskIndices = ownStepRecords
        .filter((rec) => ACTIVE_TASK_STEP_STATUS_NUMS.has(rec.statusNum))
        .map((rec) => rec.idx);
      const taskDetailsByIdx =
        runningTaskIndices.length > 0 ? fetchRunningTaskDetailsMap(db, runningTaskIndices) : null;
      const hasRunningTaskCandidates = Boolean(taskDetailsByIdx && taskDetailsByIdx.size > 0);

      const steps = [];
      for (const rec of ownStepRecords) {
        const isInvSub =
          rec.stepTypeNum === 127 ||
          (rec.stepTypeNum === 132 && isInvokeSubagentToolName(rec.metadata?.toolCall?.name));
        let type = '';
        if (isInvSub) {
          type = 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT';
        } else if (rec.stepTypeNum === 132) {
          type = mapRunningGenericToolStepType(rec.metadata?.toolCall?.name);
        } else {
          type = decodeProtoStepTypeEnum(rec.stepTypeNum);
        }
        const status = decodeProtoStepStatusEnum(rec.statusNum);
        const stepObj = { idx: rec.idx, type, status, metadata: rec.metadata };
        const taskDetails = taskDetailsByIdx?.get(rec.idx);
        if (taskDetails) {
          stepObj.taskDetails = taskDetails;
        }
        const rawPayload = payloadByIdx.get(rec.idx);
        if (rawPayload) {
          try {
            const decodedPayload = decodeProtoSelectiveStepPayload(rawPayload, {
              stepTypeNum: rec.stepTypeNum,
              isInvokeSubagent: isInvSub,
              includeSystemMessage: hasRunningTaskCandidates && rec.stepTypeNum === 101,
              keepFullText: true,
            });
            if (decodedPayload.userInput) stepObj.userInput = decodedPayload.userInput;
            if (decodedPayload.systemMessage) {
              stepObj.systemMessage = decodedPayload.systemMessage;
              stepObj.content = decodedPayload.systemMessage.message;
            }
            if (decodedPayload.plannerResponse) stepObj.plannerResponse = decodedPayload.plannerResponse;
            if (decodedPayload.errorMessage) stepObj.errorMessage = decodedPayload.errorMessage;
            if (decodedPayload.invokeSubagent) stepObj.invokeSubagent = decodedPayload.invokeSubagent;
          } catch {
            // 忽略单步载荷解析异常
          }
        }
        steps.push(stepObj);
      }

      return { cascadeId: normCid, steps };
    }, sqliteOpts);
  } catch {
    return null;
  }
}

/**
 * 轻量查询本地 SQLite 会话库中所有仍处于活跃态（`PENDING`/`RUNNING`/`GENERATING`/`WAITING`/`QUEUED`）
 * 且携带 `task_details` 的非守护后台任务步骤（跳过 `IsDaemon: true` 常驻进程与克隆自父会话的步骤）。
 *
 * 仅在摘要标记 `not_fully_idle = 1` 时按需调用，用于捕获「模型回合已结束但后台仍有命令/定时任务运行」的会话状态。
 *
 * @param {string} dbFilePath
 * @returns {object[]}
 */
export function readLocalSqliteActiveTasks(dbFilePath) {
  if (!dbFilePath || !existsSync(dbFilePath)) return [];
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) return [];

  let normCid = '';
  const stem = basename(dbFilePath).replace(/\.db$/i, '').trim().toLowerCase();
  if (UUID_FILE_RE.test(stem)) {
    normCid = stem;
  }

  try {
    const res = withReadOnlySqliteDb(dbFilePath, (db) => {
      if (!normCid) {
        try {
          const metaRow = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 1').get();
          if (metaRow?.cascade_id) {
            normCid = String(metaRow.cascade_id).trim().toLowerCase();
          }
        } catch {
          // 忽略无 trajectory_meta 的库
        }
      }

      let rows = [];
      try {
        rows = db
          .prepare(
            `SELECT idx, step_type, status, metadata, task_details
             FROM steps
             WHERE status IN (${ACTIVE_TASK_STATUS_SQL})
               AND task_details IS NOT NULL
               AND length(task_details) > 0
             ORDER BY idx ASC`
          )
          .all();
      } catch {
        // 兼容不含 task_details 列的旧版 SQLite 表结构
        return [];
      }
      if (!Array.isArray(rows) || rows.length === 0) return [];

      const activeCandidates = [];
      for (const row of rows) {
        const idx = Number(row?.idx);
        if (!Number.isFinite(idx)) continue;
        const stepTypeNum = Number(row?.step_type || 0);
        const statusNum = Number(row?.status || 0);
        if (!ACTIVE_TASK_STEP_STATUS_NUMS.has(statusNum)) continue;

        let metadata = { sourceTrajectoryStepInfo: { stepIndex: idx } };
        if (row?.metadata && row.metadata.byteLength > 0) {
          try {
            metadata = decodeProtoStepMeta(row.metadata, idx);
          } catch {
            // 忽略单步元数据解码异常
          }
        }
        const originCid = String(metadata.sourceTrajectoryStepInfo?.cascadeId || '')
          .trim()
          .toLowerCase();
        if (originCid && normCid && originCid !== normCid) continue;
        if (isDaemonBackgroundTaskCall(metadata?.toolCall)) continue;

        let taskDetails = null;
        if (row?.task_details && row.task_details.byteLength > 0) {
          try {
            taskDetails = decodeProtoTaskDetails(row.task_details);
          } catch {
            taskDetails = null;
          }
        }
        if (!taskDetails) continue;

        const isInvSub =
          stepTypeNum === 127 ||
          (stepTypeNum === 132 && isInvokeSubagentToolName(metadata?.toolCall?.name));
        const type = isInvSub
          ? 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT'
          : stepTypeNum === 132
            ? mapRunningGenericToolStepType(metadata?.toolCall?.name)
            : decodeProtoStepTypeEnum(stepTypeNum);
        const status = decodeProtoStepStatusEnum(statusNum);
        const startedAtMs =
          parseSqliteBgIsoMs(metadata.createdAt || metadata.viewableAt) ||
          parseSqliteBgIsoMs(taskDetails.movedToBackgroundAt) ||
          0;
        activeCandidates.push({
          idx,
          originCid: originCid || normCid,
          taskId: String(taskDetails.id || '').trim().toLowerCase(),
          startedAtMs,
          step: { idx, type, status, metadata, taskDetails },
        });
      }
      if (activeCandidates.length === 0) return [];

      const { kills, restarts } = collectSqliteBgTerminations(db, normCid);
      if (kills.length === 0 && restarts.length === 0) {
        return activeCandidates.map((cand) => cand.step);
      }

      const activeTasks = [];
      for (const cand of activeCandidates) {
        if (isSqliteBgCandidateTerminated(cand, kills, restarts)) continue;
        activeTasks.push(cand.step);
      }
      return activeTasks;
    });
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}
