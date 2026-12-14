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
import { extractActiveBackgroundTasks } from '../../metrics/activity.mjs';

export const ACTIVE_TASK_STEP_STATUS_NUMS = new Set([1, 2, 8, 9, 11]);

const ACTIVE_TASK_STATUS_SQL = '1, 2, 8, 9, 11';

const SQLITE_MANAGE_TASK_NEEDLE_LOWER = Buffer.from('manage_task');
const SQLITE_MANAGE_TASK_NEEDLE_UPPER = Buffer.from('MANAGE_TASK');
const SQLITE_RESTART_NEEDLE_LOWER = Buffer.from('server restart');
const SQLITE_RESTART_NEEDLE_TITLE = Buffer.from('Server Restart');
const SQLITE_RESTART_NEEDLE_UPPER = Buffer.from('SERVER RESTART');

export function hasSqliteRestartPayloadHint(rawPayload) {
  const bytes = toUint8Array(rawPayload);
  if (!bytes || bytes.byteLength === 0) return false;
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return (
    buf.includes(SQLITE_RESTART_NEEDLE_LOWER) ||
    buf.includes(SQLITE_RESTART_NEEDLE_TITLE) ||
    buf.includes(SQLITE_RESTART_NEEDLE_UPPER)
  );
}

export function fetchSqliteRestartSystemPayloads(db, candidateIndices) {
  const out = new Map();
  if (!db || !Array.isArray(candidateIndices) || candidateIndices.length === 0) {
    return out;
  }
  try {
    const chunkSize = Math.min(128, SQLITE_IN_CHUNK_SIZE);
    for (let off = 0; off < candidateIndices.length; off += chunkSize) {
      const batch = candidateIndices.slice(off, off + chunkSize);
      const placeholders = batch.map(() => '?').join(',');
      for (const row of db
        .prepare(
          `SELECT idx, step_payload
           FROM steps
           WHERE idx IN (${placeholders})
             AND step_payload IS NOT NULL
             AND length(step_payload) > 0
             AND (
               instr(step_payload, ?) > 0
               OR instr(step_payload, ?) > 0
               OR instr(step_payload, ?) > 0
             )`
        )
        .iterate(
          ...batch,
          SQLITE_RESTART_NEEDLE_LOWER,
          SQLITE_RESTART_NEEDLE_TITLE,
          SQLITE_RESTART_NEEDLE_UPPER
        )) {
        if (!row?.step_payload || row.step_payload.byteLength <= 0) continue;
        try {
          const decoded = decodeProtoSelectiveStepPayload(row.step_payload, {
            stepTypeNum: 101,
            includeSystemMessage: true,
          });
          if (decoded?.systemMessage?.message) {
            out.set(Number(row.idx), decoded);
          }
        } catch {
          // 忽略单步载荷解析异常
        }
      }
    }
  } catch {
    // 兼容不含 step_payload 列或旧版 SQLite 表结构
  }
  return out;
}

function collectSqliteBgTerminationSteps(db, normCid) {
  const signals = [];

  try {
    for (const row of db
      .prepare(
        `SELECT idx, metadata
         FROM steps
         WHERE step_type = 132
           AND status = 3
           AND metadata IS NOT NULL
           AND (instr(metadata, ?) > 0 OR instr(metadata, ?) > 0)
         ORDER BY idx ASC`
      )
      .iterate(SQLITE_MANAGE_TASK_NEEDLE_LOWER, SQLITE_MANAGE_TASK_NEEDLE_UPPER)) {
      const idx = Number(row?.idx);
      if (!Number.isFinite(idx)) continue;
      const metaBytes = toUint8Array(row?.metadata);
      if (!metaBytes || metaBytes.byteLength === 0) continue;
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
      signals.push({
        idx,
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata,
      });
    }
  } catch {
    // 兼容精简或旧版 SQLite 表结构
  }

  try {
    for (const row of db
      .prepare(
        `SELECT idx, metadata, step_payload
         FROM steps
         WHERE step_type = 101
           AND step_payload IS NOT NULL
           AND length(step_payload) > 0
           AND (
             instr(step_payload, ?) > 0
             OR instr(step_payload, ?) > 0
             OR instr(step_payload, ?) > 0
           )
         ORDER BY idx ASC`
      )
      .iterate(
        SQLITE_RESTART_NEEDLE_LOWER,
        SQLITE_RESTART_NEEDLE_TITLE,
        SQLITE_RESTART_NEEDLE_UPPER
      )) {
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
      if (!decodedPayload?.systemMessage?.message) continue;
      let metadata = { sourceTrajectoryStepInfo: { stepIndex: idx } };
      if (row?.metadata && row.metadata.byteLength > 0) {
        try {
          metadata = decodeProtoStepMeta(row.metadata, idx);
        } catch {
          metadata = { sourceTrajectoryStepInfo: { stepIndex: idx } };
        }
      }
      const originCid = String(metadata?.sourceTrajectoryStepInfo?.cascadeId || '')
        .trim()
        .toLowerCase();
      if (originCid && normCid && originCid !== normCid) continue;
      signals.push({
        idx,
        type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata,
        systemMessage: decodedPayload.systemMessage,
      });
    }
  } catch {
    // 兼容不含 step_payload 列的旧版 SQLite 表结构
  }

  return signals;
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
              includeSystemMessage:
                hasRunningTaskCandidates &&
                rec.stepTypeNum === 101 &&
                hasSqliteRestartPayloadHint(rawPayload),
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

      const activeCandidateSteps = [];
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
        activeCandidateSteps.push({ idx, type, status, metadata, taskDetails });
      }
      if (activeCandidateSteps.length === 0) return [];

      const terminationSteps = collectSqliteBgTerminationSteps(db, normCid);
      if (terminationSteps.length === 0) {
        return activeCandidateSteps;
      }

      const reconcileSteps = [...activeCandidateSteps, ...terminationSteps].sort(
        (a, b) => a.idx - b.idx
      );
      return extractActiveBackgroundTasks(reconcileSteps).map((task) => task.step);
    });
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}
