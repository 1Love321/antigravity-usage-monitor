/** @fileoverview 同连接内完整及增量轨迹读取。 */

import { extractShortPromptTitle } from '../../../shared/prompt-clean.mjs';
import { existsSync } from 'node:fs';
import { SQLITE_IN_CHUNK_SIZE, getNodeSqliteDatabaseSync, withReadOnlySqliteDb } from './client.mjs';
import { basename, join } from 'node:path';
import { UUID_FILE_RE, pickReadOnlySqliteOpts } from './native-summary.mjs';
import { readProtoString, readProtoUint32, skipProtoField, toUint8Array } from '../proto-wire.mjs';
import { decodeProtoGeneratorMeta, decodeProtoTrajectoryMetadataSlice, readExecutorMetadatasForErrorSteps } from './native-metadata.mjs';
import {
  decodeProtoSelectiveStepPayload,
  decodeProtoStepMeta,
  decodeProtoStepStatusEnum,
  decodeProtoStepTypeEnum,
  isGenerateImageToolName,
  isInvokeSubagentToolName,
  mapRunningGenericToolStepType,
} from './native-step.mjs';
import {
  ACTIVE_TASK_STEP_STATUS_NUMS,
  fetchRunningTaskDetailsMap,
  fetchSqliteRestartSystemPayloads,
} from './native-live.mjs';

function cleanShortPromptTitle(rawText, maxChars = 80) {
  return extractShortPromptTitle(rawText, maxChars);
}

function hasContextBreakdownPayload(chat) {
  if (!chat || typeof chat !== 'object') return false;
  return Boolean(
    chat.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown?.groups?.length ||
      chat.promptSections?.length ||
      chat.tools?.length ||
      chat.messagePrompts?.length
  );
}

/**
 * 从单个会话的本地 SQLite 数据库（`<product>/conversations/<cascadeId>.db`）提取步骤元数据、按需载荷与生成器元数据。
 * 自动过滤分叉/旁路提问克隆自父会话的步骤（`originCid !== cascadeId`），并按需解码末尾上下文拆解。
 *
 * @param {string} dbFilePath
 * @param {{ cascadeId?: string, isRunning?: boolean }} [options={}]
 */
export function readLocalSqliteTrajectory(dbFilePath, options = {}) {
  if (!dbFilePath || !existsSync(dbFilePath)) return null;
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) return null;

  let normCid = String(options?.cascadeId || '')
    .trim()
    .toLowerCase();
  if (!normCid) {
    const stem = basename(dbFilePath).replace(/\.db$/i, '').trim().toLowerCase();
    if (UUID_FILE_RE.test(stem)) {
      normCid = stem;
    }
  }
  const isRunning = Boolean(options?.isRunning);
  const sqliteOpts = pickReadOnlySqliteOpts(options);

  try {
    return withReadOnlySqliteDb(dbFilePath, (db) => {
      let trajectoryType = 0;
      try {
        const metaRow = db
          .prepare(
            'SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta LIMIT 1'
          )
          .get();
        if (!normCid && metaRow?.cascade_id) {
          normCid = String(metaRow.cascade_id).trim().toLowerCase();
        }
        trajectoryType = Number(metaRow?.trajectory_type || 0);
      } catch {
        // 兼容未包含 trajectory_meta 表的精简库
      }
      const isSideQuestion = trajectoryType === 22;

      let trajectoryMetadata = {
        createdAt: '',
        parentConversationId: '',
        rootConversationId: '',
        nestingDepth: 0,
        subagentSpec: null,
        agentScript: null,
      };
      try {
        const blobRow = db
          .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1")
          .get();
        const blobBuf = toUint8Array(blobRow?.data);
        if (blobBuf && blobBuf.length > 0) {
          trajectoryMetadata = decodeProtoTrajectoryMetadataSlice(
            blobBuf,
            { off: 0 },
            blobBuf.length
          );
        }
      } catch {
        // 兼容未包含 trajectory_metadata_blob 表的库
      }

      let forkParentConversationId = '';
      try {
        const refRows = db.prepare('SELECT idx, data FROM parent_references ORDER BY idx ASC').all();
        for (const refRow of refRows || []) {
          const refBuf = toUint8Array(refRow?.data);
          if (!refBuf || refBuf.length === 0) continue;
          const st = { off: 0 };
          let refCid = '';
          while (st.off < refBuf.length) {
            const tag = readProtoUint32(refBuf, st, refBuf.length);
            if ((tag >>> 3) === 6 && (tag & 7) === 2) {
              refCid = readProtoString(refBuf, st, refBuf.length).trim().toLowerCase();
            } else {
              skipProtoField(refBuf, st, tag & 7, refBuf.length);
            }
          }
          if (refCid && (!normCid || refCid !== normCid)) {
            forkParentConversationId = refCid;
          }
        }
      } catch {
        // 兼容未包含 parent_references 表的库
      }

      const GEN_TAIL_RAW_WINDOW = 16;
      const ownGenRecords = [];
      const tailRawBuffers = new Map();
      let maxGenIdx = -1;
      let rootConversationId = trajectoryMetadata.rootConversationId || '';
      let parentConversationId = trajectoryMetadata.parentConversationId || '';

      for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').iterate()) {
        const gIdx = Number(row?.idx);
        if (Number.isFinite(gIdx) && gIdx > maxGenIdx) {
          maxGenIdx = gIdx;
        }
        if (!row?.data) continue;
        try {
          const decoded = decodeProtoGeneratorMeta(row.data, false);
          if (!decoded) continue;
          const gmCid = String(decoded.extraMeta?.cascade_id || '')
            .trim()
            .toLowerCase();
          if (gmCid && normCid && gmCid !== normCid) {
            // 过滤旁路提问或会话分叉从父会话克隆来的历史生成器记录
            continue;
          }
          if (!rootConversationId && decoded.extraMeta?.root_cascade_id) {
            rootConversationId = String(decoded.extraMeta.root_cascade_id).trim().toLowerCase();
          }
          if (!parentConversationId && decoded.extraMeta?.parent_cascade_id) {
            parentConversationId = String(decoded.extraMeta.parent_cascade_id).trim().toLowerCase();
          }
          const recIdx = ownGenRecords.length;
          ownGenRecords.push({
            dbIdx: Number.isFinite(gIdx) ? gIdx : recIdx,
            byteLength: Number(row.data?.byteLength || 0),
            gm: decoded,
          });
          tailRawBuffers.set(recIdx, row.data);
          if (tailRawBuffers.size > GEN_TAIL_RAW_WINDOW) {
            tailRawBuffers.delete(tailRawBuffers.keys().next().value);
          }
        } catch {
          // 忽略单条损坏的 generatorMetadata
        }
      }

      if (ownGenRecords.length > 0) {
        // 从末尾向前定位最近一条包含完整上下文拆解（tokenBreakdown / promptSections / tools / messagePrompts）的记录，
        // 避免末尾紧跟 CHECKPOINT 压缩步或多条纯 plannerConfig 记录时漏解压缩前的静态上下文构成；
        // 若末尾完整记录因回退/中断成为 `stepIndices: []`，继续跳过被宿主裁剪的轻量记录并尝试补解更早的完整带索引记录。
        let foundUnindexedBreakdown = false;
        let selSingleGenStmt = null;
        for (let i = ownGenRecords.length - 1; i >= 0; i--) {
          const rec = ownGenRecords[i];
          if (foundUnindexedBreakdown && rec.byteLength <= 2048) {
            continue;
          }
          let rawBuf = tailRawBuffers.get(i);
          if (!rawBuf) {
            if (!selSingleGenStmt) {
              selSingleGenStmt = db.prepare('SELECT data FROM gen_metadata WHERE idx = ? LIMIT 1');
            }
            rawBuf = selSingleGenStmt.get(rec.dbIdx)?.data || null;
          }
          if (!rawBuf) continue;
          try {
            const fullDecoded = decodeProtoGeneratorMeta(rawBuf, true);
            if (fullDecoded) {
              rec.gm = fullDecoded;
              if (hasContextBreakdownPayload(fullDecoded.chatModel)) {
                if (Array.isArray(fullDecoded.stepIndices) && fullDecoded.stepIndices.length > 0) {
                  break;
                }
                foundUnindexedBreakdown = true;
              }
            }
          } catch {
            // 保留轻量版本
          }
        }
        tailRawBuffers.clear();
      }

      const generatorMetadata = [];
      const genByStep = new Map();
      for (const { gm } of ownGenRecords) {
        const gmItem = {
          stepIndices: gm.stepIndices,
          ...(gm.chatModel ? { chatModel: gm.chatModel } : {}),
          ...(gm.plannerConfig ? { plannerConfig: gm.plannerConfig } : {}),
          ...(gm.executionId ? { executionId: gm.executionId } : {}),
          ...(gm.error ? { error: gm.error } : {}),
          ...(Number.isInteger(gm.lastStepIndex) && gm.lastStepIndex >= 0
            ? { lastStepIndex: gm.lastStepIndex }
            : {}),
        };
        generatorMetadata.push(gmItem);
        for (const sIdx of gm.stepIndices) {
          genByStep.set(Number(sIdx), gmItem);
        }
      }

      const ownStepRecords = [];
      let rawTableStepCount = 0;
      let maxRawStepIdx = -1;
      let foreignOriginStepCount = 0;
      let maxForeignOriginStepIndex = -1;
      for (const row of db
        .prepare('SELECT idx, step_type, status, metadata FROM steps ORDER BY idx ASC')
        .iterate()) {
        rawTableStepCount += 1;
        const idx = Number.isFinite(Number(row?.idx)) ? Number(row.idx) : ownStepRecords.length;
        if (idx > maxRawStepIdx) maxRawStepIdx = idx;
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
        if (originCid && normCid && originCid !== normCid) {
          // 过滤克隆自父会话的步骤，防止双倍重复计费，同时记录跨源克隆步序上界以拦截 transcript 回退
          foreignOriginStepCount += 1;
          const foreignIdx = Number(metadata.sourceTrajectoryStepInfo?.stepIndex ?? idx);
          if (Number.isFinite(foreignIdx) && foreignIdx > maxForeignOriginStepIndex) {
            maxForeignOriginStepIndex = foreignIdx;
          }
          continue;
        }
        ownStepRecords.push({ idx, stepTypeNum, statusNum, metadata });
      }

      const isChildTrajectory =
        !isSideQuestion &&
        Boolean(
          trajectoryMetadata.parentConversationId ||
            parentConversationId ||
            (trajectoryMetadata.rootConversationId &&
              trajectoryMetadata.rootConversationId !== normCid) ||
            (rootConversationId && rootConversationId !== normCid) ||
            trajectoryMetadata.subagentSpec
        );

      const runningTailStart = isRunning
        ? Math.max(0, ownStepRecords.length - 16)
        : ownStepRecords.length;

      const runningTaskIndices = isRunning
        ? ownStepRecords
            .filter((rec) => ACTIVE_TASK_STEP_STATUS_NUMS.has(rec.statusNum))
            .map((rec) => rec.idx)
        : [];
      const taskDetailsByIdx =
        runningTaskIndices.length > 0 ? fetchRunningTaskDetailsMap(db, runningTaskIndices) : null;
      const hasActiveTaskCandidates = Boolean(taskDetailsByIdx && taskDetailsByIdx.size > 0);

      const payloadSpecsByIdx = new Map();
      const payloadIndices = [];
      const rootRestartNoticeIndices = [];
      try {
        for (let i = 0; i < ownStepRecords.length; i++) {
          const rec = ownStepRecords[i];
          const inRunningTail = isRunning && i >= runningTailStart;
          const isInvSub =
            rec.stepTypeNum === 127 ||
            (rec.stepTypeNum === 132 && isInvokeSubagentToolName(rec.metadata?.toolCall?.name));
          const isGenImg =
            rec.stepTypeNum === 91 ||
            (rec.stepTypeNum === 132 && isGenerateImageToolName(rec.metadata?.toolCall?.name));
          if (!isChildTrajectory && rec.stepTypeNum === 101) {
            if (hasActiveTaskCandidates) {
              rootRestartNoticeIndices.push(rec.idx);
            }
            continue;
          }
          if (
            rec.stepTypeNum === 14 ||
            rec.stepTypeNum === 15 ||
            rec.stepTypeNum === 17 ||
            (isChildTrajectory && rec.stepTypeNum === 101) ||
            isInvSub ||
            isGenImg ||
            (inRunningTail && (rec.stepTypeNum !== 132 || !rec.metadata?.toolCall?.argumentsJson))
          ) {
            payloadIndices.push(rec.idx);
            payloadSpecsByIdx.set(rec.idx, {
              stepTypeNum: rec.stepTypeNum,
              isInvokeSubagent: isInvSub,
              isGenerateImage: isGenImg,
              includeSystemMessage: isChildTrajectory && rec.stepTypeNum === 101,
              keepFullText: inRunningTail,
            });
          }
        }
      } catch {
        // 忽略索引构建异常
      }

      const decodedPayloadByIdx = new Map();
      if (payloadIndices.length > 0) {
        const payloadChunkSize = Math.min(128, SQLITE_IN_CHUNK_SIZE);
        try {
          for (let off = 0; off < payloadIndices.length; off += payloadChunkSize) {
            const batch = payloadIndices.slice(off, off + payloadChunkSize);
            const placeholders = batch.map(() => '?').join(',');
            for (const pRow of db
              .prepare(`SELECT idx, step_payload FROM steps WHERE idx IN (${placeholders})`)
              .iterate(...batch)) {
              if (!pRow?.step_payload || pRow.step_payload.byteLength <= 0) continue;
              const pIdx = Number(pRow.idx);
              const spec = payloadSpecsByIdx.get(pIdx);
              if (!spec) continue;
              try {
                decodedPayloadByIdx.set(pIdx, decodeProtoSelectiveStepPayload(pRow.step_payload, spec));
              } catch {
                // 忽略单步载荷解析异常
              }
            }
          }
        } catch {
          // 兼容不含 step_payload 列的旧表
        }
      }
      payloadSpecsByIdx.clear();
      if (rootRestartNoticeIndices.length > 0) {
        const restartPayloads = fetchSqliteRestartSystemPayloads(db, rootRestartNoticeIndices);
        for (const [rIdx, rPayload] of restartPayloads) {
          decodedPayloadByIdx.set(rIdx, rPayload);
        }
      }

      let firstOwnUserPrompt = '';
      const steps = [];
      for (let i = 0; i < ownStepRecords.length; i++) {
        const rec = ownStepRecords[i];
        const inRunningTail = isRunning && i >= runningTailStart;
        const isInvSub =
          rec.stepTypeNum === 127 ||
          (rec.stepTypeNum === 132 && isInvokeSubagentToolName(rec.metadata?.toolCall?.name));
        const isGenImg =
          rec.stepTypeNum === 91 ||
          (rec.stepTypeNum === 132 && isGenerateImageToolName(rec.metadata?.toolCall?.name));

        let type = '';
        if (isInvSub) {
          type = 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT';
        } else if (isGenImg) {
          type = 'CORTEX_STEP_TYPE_GENERATE_IMAGE';
        } else if (
          rec.stepTypeNum === 132 &&
          (inRunningTail || ACTIVE_TASK_STEP_STATUS_NUMS.has(rec.statusNum))
        ) {
          type = mapRunningGenericToolStepType(rec.metadata?.toolCall?.name);
        } else {
          type = decodeProtoStepTypeEnum(rec.stepTypeNum);
        }
        const status = decodeProtoStepStatusEnum(rec.statusNum);
        const metadata = rec.metadata;
        const stepIdx = metadata.sourceTrajectoryStepInfo?.stepIndex ?? rec.idx;
        const gm = genByStep.get(Number(stepIdx));
        if (metadata.modelUsage && gm?.chatModel?.model && !metadata.modelUsage.model) {
          metadata.modelUsage.model = gm.chatModel.model;
        }

        const stepObj = { idx: rec.idx, type, status, metadata };
        const taskDetails = taskDetailsByIdx?.get(rec.idx);
        if (taskDetails) {
          stepObj.taskDetails = taskDetails;
        }
        const decodedPayload = decodedPayloadByIdx.get(rec.idx);
        if (decodedPayload) {
          if (decodedPayload.userInput) {
            stepObj.userInput = decodedPayload.userInput;
            if (!firstOwnUserPrompt && decodedPayload.userInput.userResponse) {
              firstOwnUserPrompt = cleanShortPromptTitle(
                decodedPayload.userInput.userResponse,
                80
              );
            }
          }
          if (decodedPayload.systemMessage) {
            stepObj.systemMessage = decodedPayload.systemMessage;
            stepObj.content = decodedPayload.systemMessage.message;
          }
          if (decodedPayload.plannerResponse) {
            stepObj.plannerResponse = decodedPayload.plannerResponse;
          }
          if (decodedPayload.errorMessage) {
            stepObj.errorMessage = decodedPayload.errorMessage;
          }
          if (decodedPayload.invokeSubagent) {
            stepObj.invokeSubagent = decodedPayload.invokeSubagent;
          }
          if (decodedPayload.generateImage) {
            stepObj.generateImage = decodedPayload.generateImage;
          }
        }
        steps.push(stepObj);
      }

      const mergedMetadata = {
        ...trajectoryMetadata,
        parentConversationId: trajectoryMetadata.parentConversationId || parentConversationId,
        rootConversationId: trajectoryMetadata.rootConversationId || rootConversationId,
      };

      if (steps.length === 0 && generatorMetadata.length === 0 && !isSideQuestion) {
        if (options?.includeForeignStepBounds && foreignOriginStepCount > 0) {
          return {
            cascadeId: normCid,
            numTotalSteps: 0,
            rawTableStepCount,
            maxGenIdx,
            maxRawStepIdx,
            isChildTrajectory,
            trajectoryType,
            isSideQuestion: false,
            forkParentConversationId,
            firstOwnUserPrompt: '',
            steps: [],
            generatorMetadata: [],
            rootConversationId: mergedMetadata.rootConversationId,
            parentConversationId: mergedMetadata.parentConversationId,
            hasForeignOriginSteps: true,
            maxForeignOriginStepIndex,
            trajectory: {
              metadata: mergedMetadata,
              steps: [],
              generatorMetadata: [],
            },
          };
        }
        return null;
      }

      const hasErrorMessageStep = ownStepRecords.some((rec) => rec.stepTypeNum === 17);
      const executorMetadatas = hasErrorMessageStep
        ? readExecutorMetadatasForErrorSteps(db)
        : [];

      return {
        cascadeId: normCid,
        numTotalSteps: steps.length,
        rawTableStepCount,
        maxGenIdx,
        maxRawStepIdx,
        isChildTrajectory,
        trajectoryType,
        isSideQuestion,
        forkParentConversationId,
        firstOwnUserPrompt,
        steps,
        generatorMetadata,
        ...(executorMetadatas.length > 0 ? { executorMetadatas } : {}),
        rootConversationId: mergedMetadata.rootConversationId,
        parentConversationId: mergedMetadata.parentConversationId,
        ...(foreignOriginStepCount > 0
          ? { hasForeignOriginSteps: true, maxForeignOriginStepIndex }
          : {}),
        trajectory: {
          metadata: mergedMetadata,
          steps,
          generatorMetadata,
          ...(executorMetadatas.length > 0 ? { executorMetadatas } : {}),
        },
      };
    }, sqliteOpts);
  } catch {
    return null;
  }
}

/**
 * 仅增量读取本地 SQLite 会话库在 `cursor.stableRawIdx` 之后的尾部步骤与新增 `gen_metadata`：
 * 若前缀行数/最大索引发生回退、截断或出现跨源克隆步骤，则返回 `null` 交由调用方自动回退全表扫描，
 * 确保增量结果与全量 `readLocalSqliteTrajectory` 逐字段一致。
 *
 * @param {string} dbFilePath
 * @param {{
 *   stableRawIdx: number,
 *   stableRawRowCount: number,
 *   stableMaxGenIdx: number,
 *   isChildTrajectory?: boolean,
 *   isSideQuestion?: boolean,
 *   trajectoryType?: number,
 *   forkParentConversationId?: string,
 *   firstOwnUserPrompt?: string,
 *   rootConversationId?: string,
 *   parentConversationId?: string,
 *   trajectoryMetadata?: object,
 * }} cursor
 * @param {{ cascadeId?: string, isRunning?: boolean }} [options={}]
 */
export function readLocalSqliteTrajectoryIncremental(dbFilePath, cursor, options = {}) {
  if (
    !dbFilePath ||
    !existsSync(dbFilePath) ||
    !cursor ||
    !Number.isFinite(Number(cursor.stableRawIdx)) ||
    !(Number(cursor.stableRawRowCount) > 0)
  ) {
    return null;
  }
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) return null;

  let normCid = String(options?.cascadeId || '').trim().toLowerCase();
  if (!normCid) {
    const stem = basename(dbFilePath).replace(/\.db$/i, '').trim().toLowerCase();
    if (UUID_FILE_RE.test(stem)) normCid = stem;
  }
  const isRunning = Boolean(options?.isRunning);
  const stableRawIdx = Math.floor(Number(cursor.stableRawIdx));
  const stableRawRowCount = Math.floor(Number(cursor.stableRawRowCount));
  const stableMaxGenIdx = Number.isFinite(Number(cursor.stableMaxGenIdx))
    ? Math.floor(Number(cursor.stableMaxGenIdx))
    : -1;
  const isChildTrajectory = Boolean(cursor.isChildTrajectory);
  const sqliteOpts = pickReadOnlySqliteOpts(options);

  try {
    return withReadOnlySqliteDb(dbFilePath, (db) => {
      // 用较短一侧计算切点前行数，避免活跃长会话每次都扫描历史步骤页。
      const stats = db.prepare(`
        WITH boundary(cut, expectedCount) AS (VALUES (?, ?)),
             totals AS MATERIALIZED (
               SELECT (SELECT COUNT(*) FROM steps) AS cnt,
                      (SELECT MAX(idx) FROM steps) AS maxIdx
             )
        SELECT cnt, maxIdx,
               EXISTS(SELECT 1 FROM steps WHERE idx = cut) AS hasBoundary,
               CASE WHEN cnt - expectedCount < expectedCount THEN
                 cnt - (SELECT COUNT(*) FROM steps WHERE idx > cut)
                     - (SELECT COUNT(*) FROM steps WHERE idx IS NULL)
               ELSE (SELECT COUNT(*) FROM steps WHERE idx <= cut)
               END AS prefixCount
        FROM totals CROSS JOIN boundary
      `).get(stableRawIdx, stableRawRowCount);
      const rawTableStepCount = Number(stats?.cnt || 0);
      const maxRawStepIdx = Number(stats?.maxIdx ?? -1);
      if (
        !stats?.hasBoundary ||
        maxRawStepIdx < stableRawIdx ||
        Number(stats.prefixCount) !== stableRawRowCount
      ) {
        return null;
      }

      const ownGenRecords = [];
      const tailRawBuffers = new Map();
      let maxGenIdx = stableMaxGenIdx;
      for (const row of db
        .prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC')
        .iterate(stableMaxGenIdx)) {
        const gIdx = Number(row?.idx);
        if (Number.isFinite(gIdx) && gIdx > maxGenIdx) {
          maxGenIdx = gIdx;
        }
        if (!row?.data) continue;
        try {
          const decoded = decodeProtoGeneratorMeta(row.data, false);
          if (!decoded) continue;
          const gmCid = String(decoded.extraMeta?.cascade_id || '')
            .trim()
            .toLowerCase();
          if (gmCid && normCid && gmCid !== normCid) {
            return null;
          }
          const recIdx = ownGenRecords.length;
          ownGenRecords.push({
            dbIdx: Number.isFinite(gIdx) ? gIdx : recIdx,
            byteLength: Number(row.data?.byteLength || 0),
            gm: decoded,
          });
          tailRawBuffers.set(recIdx, row.data);
          if (tailRawBuffers.size > 16) {
            tailRawBuffers.delete(tailRawBuffers.keys().next().value);
          }
        } catch {
          // 忽略单条损坏的 generatorMetadata
        }
      }

      let foundIndexedBreakdown = false;
      let foundUnindexedBreakdown = false;
      let selSingleGenStmt = null;
      for (let i = ownGenRecords.length - 1; i >= 0; i--) {
        const rec = ownGenRecords[i];
        if (foundUnindexedBreakdown && rec.byteLength <= 2048) {
          continue;
        }
        let rawBuf = tailRawBuffers.get(i);
        if (!rawBuf) {
          if (!selSingleGenStmt) {
            selSingleGenStmt = db.prepare('SELECT data FROM gen_metadata WHERE idx = ? LIMIT 1');
          }
          rawBuf = selSingleGenStmt.get(rec.dbIdx)?.data || null;
        }
        if (!rawBuf) continue;
        try {
          const fullDecoded = decodeProtoGeneratorMeta(rawBuf, true);
          if (fullDecoded) {
            rec.gm = fullDecoded;
            if (hasContextBreakdownPayload(fullDecoded.chatModel)) {
              if (Array.isArray(fullDecoded.stepIndices) && fullDecoded.stepIndices.length > 0) {
                foundIndexedBreakdown = true;
                break;
              }
              foundUnindexedBreakdown = true;
            }
          }
        } catch {
          // 保留轻量版本
        }
      }
      tailRawBuffers.clear();

      // 若尾部增量中未包含完整上下文拆解，从 stableMaxGenIdx 向前按需补读最近一条完整拆解（最多回溯 12 条）
      let fallbackPrefixBreakdownGm = null;
      if (!foundIndexedBreakdown && stableMaxGenIdx >= 0) {
        for (const row of db
          .prepare('SELECT idx, data FROM gen_metadata WHERE idx <= ? ORDER BY idx DESC LIMIT 12')
          .iterate(stableMaxGenIdx)) {
          if (!row?.data) continue;
          if (foundUnindexedBreakdown && Number(row.data.byteLength || 0) <= 2048) {
            continue;
          }
          try {
            const fullDecoded = decodeProtoGeneratorMeta(row.data, true);
            if (!fullDecoded) continue;
            const gmCid = String(fullDecoded.extraMeta?.cascade_id || '')
              .trim()
              .toLowerCase();
            if (gmCid && normCid && gmCid !== normCid) continue;
            if (hasContextBreakdownPayload(fullDecoded.chatModel)) {
              fallbackPrefixBreakdownGm = {
                stepIndices: fullDecoded.stepIndices,
                ...(fullDecoded.chatModel ? { chatModel: fullDecoded.chatModel } : {}),
                ...(fullDecoded.plannerConfig ? { plannerConfig: fullDecoded.plannerConfig } : {}),
              };
              if (Array.isArray(fullDecoded.stepIndices) && fullDecoded.stepIndices.length > 0) {
                break;
              }
              foundUnindexedBreakdown = true;
            }
          } catch {
            // 忽略单条解码异常
          }
        }
      }

      const generatorMetadata = [];
      const genByStep = new Map();
      if (fallbackPrefixBreakdownGm) {
        generatorMetadata.push(fallbackPrefixBreakdownGm);
        for (const sIdx of fallbackPrefixBreakdownGm.stepIndices || []) {
          genByStep.set(Number(sIdx), fallbackPrefixBreakdownGm);
        }
      }
      for (const { gm } of ownGenRecords) {
        const gmItem = {
          stepIndices: gm.stepIndices,
          ...(gm.chatModel ? { chatModel: gm.chatModel } : {}),
          ...(gm.plannerConfig ? { plannerConfig: gm.plannerConfig } : {}),
          ...(gm.executionId ? { executionId: gm.executionId } : {}),
          ...(gm.error ? { error: gm.error } : {}),
          ...(Number.isInteger(gm.lastStepIndex) && gm.lastStepIndex >= 0
            ? { lastStepIndex: gm.lastStepIndex }
            : {}),
        };
        generatorMetadata.push(gmItem);
        for (const sIdx of gm.stepIndices) {
          genByStep.set(Number(sIdx), gmItem);
        }
      }

      const tailStepRecords = [];
      for (const row of db
        .prepare('SELECT idx, step_type, status, metadata FROM steps WHERE idx > ? ORDER BY idx ASC')
        .iterate(stableRawIdx)) {
        const idx = Number(row?.idx);
        if (!Number.isFinite(idx)) return null;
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
        if (originCid && normCid && originCid !== normCid) {
          return null;
        }
        tailStepRecords.push({ idx, stepTypeNum, statusNum, metadata });
      }

      const runningTailStartGlobal = isRunning
        ? Math.max(0, rawTableStepCount - 16)
        : rawTableStepCount;

      const runningTaskIndices = isRunning
        ? tailStepRecords
            .filter((rec) => ACTIVE_TASK_STEP_STATUS_NUMS.has(rec.statusNum))
            .map((rec) => rec.idx)
        : [];
      const taskDetailsByIdx =
        runningTaskIndices.length > 0 ? fetchRunningTaskDetailsMap(db, runningTaskIndices) : null;
      const hasActiveTaskCandidates = Boolean(taskDetailsByIdx && taskDetailsByIdx.size > 0);

      const payloadSpecsByIdx = new Map();
      const payloadIndices = [];
      const rootRestartNoticeIndices = [];
      for (let i = 0; i < tailStepRecords.length; i++) {
        const rec = tailStepRecords[i];
        const inRunningTail = isRunning && stableRawRowCount + i >= runningTailStartGlobal;
        const isInvSub =
          rec.stepTypeNum === 127 ||
          (rec.stepTypeNum === 132 && isInvokeSubagentToolName(rec.metadata?.toolCall?.name));
        const isGenImg =
          rec.stepTypeNum === 91 ||
          (rec.stepTypeNum === 132 && isGenerateImageToolName(rec.metadata?.toolCall?.name));
        if (!isChildTrajectory && rec.stepTypeNum === 101) {
          if (hasActiveTaskCandidates) {
            rootRestartNoticeIndices.push(rec.idx);
          }
          continue;
        }
        if (
          rec.stepTypeNum === 14 ||
          rec.stepTypeNum === 15 ||
          rec.stepTypeNum === 17 ||
          (isChildTrajectory && rec.stepTypeNum === 101) ||
          isInvSub ||
          isGenImg ||
          (inRunningTail && (rec.stepTypeNum !== 132 || !rec.metadata?.toolCall?.argumentsJson))
        ) {
          payloadIndices.push(rec.idx);
          payloadSpecsByIdx.set(rec.idx, {
            stepTypeNum: rec.stepTypeNum,
            isInvokeSubagent: isInvSub,
            isGenerateImage: isGenImg,
            includeSystemMessage: isChildTrajectory && rec.stepTypeNum === 101,
            keepFullText: inRunningTail,
          });
        }
      }

      const decodedPayloadByIdx = new Map();
      if (payloadIndices.length > 0) {
        const payloadChunkSize = Math.min(128, SQLITE_IN_CHUNK_SIZE);
        try {
          for (let off = 0; off < payloadIndices.length; off += payloadChunkSize) {
            const batch = payloadIndices.slice(off, off + payloadChunkSize);
            const placeholders = batch.map(() => '?').join(',');
            for (const pRow of db
              .prepare(`SELECT idx, step_payload FROM steps WHERE idx IN (${placeholders})`)
              .iterate(...batch)) {
              if (!pRow?.step_payload || pRow.step_payload.byteLength <= 0) continue;
              const pIdx = Number(pRow.idx);
              const spec = payloadSpecsByIdx.get(pIdx);
              if (!spec) continue;
              try {
                decodedPayloadByIdx.set(pIdx, decodeProtoSelectiveStepPayload(pRow.step_payload, spec));
              } catch {
                // 忽略单步载荷解析异常
              }
            }
          }
        } catch {
          // 兼容不含 step_payload 列的旧表
        }
      }
      payloadSpecsByIdx.clear();
      if (rootRestartNoticeIndices.length > 0) {
        const restartPayloads = fetchSqliteRestartSystemPayloads(db, rootRestartNoticeIndices);
        for (const [rIdx, rPayload] of restartPayloads) {
          decodedPayloadByIdx.set(rIdx, rPayload);
        }
      }

      let tailFirstOwnUserPrompt = '';
      const steps = [];
      for (let i = 0; i < tailStepRecords.length; i++) {
        const rec = tailStepRecords[i];
        const inRunningTail = isRunning && stableRawRowCount + i >= runningTailStartGlobal;
        const isInvSub =
          rec.stepTypeNum === 127 ||
          (rec.stepTypeNum === 132 && isInvokeSubagentToolName(rec.metadata?.toolCall?.name));
        const isGenImg =
          rec.stepTypeNum === 91 ||
          (rec.stepTypeNum === 132 && isGenerateImageToolName(rec.metadata?.toolCall?.name));

        let type = '';
        if (isInvSub) {
          type = 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT';
        } else if (isGenImg) {
          type = 'CORTEX_STEP_TYPE_GENERATE_IMAGE';
        } else if (
          rec.stepTypeNum === 132 &&
          (inRunningTail || ACTIVE_TASK_STEP_STATUS_NUMS.has(rec.statusNum))
        ) {
          type = mapRunningGenericToolStepType(rec.metadata?.toolCall?.name);
        } else {
          type = decodeProtoStepTypeEnum(rec.stepTypeNum);
        }
        const status = decodeProtoStepStatusEnum(rec.statusNum);
        const metadata = rec.metadata;
        const stepIdx = metadata.sourceTrajectoryStepInfo?.stepIndex ?? rec.idx;
        const gm = genByStep.get(Number(stepIdx));
        if (metadata.modelUsage && gm?.chatModel?.model && !metadata.modelUsage.model) {
          metadata.modelUsage.model = gm.chatModel.model;
        }

        const stepObj = { idx: rec.idx, type, status, metadata };
        const taskDetails = taskDetailsByIdx?.get(rec.idx);
        if (taskDetails) {
          stepObj.taskDetails = taskDetails;
        }
        const decodedPayload = decodedPayloadByIdx.get(rec.idx);
        if (decodedPayload) {
          if (decodedPayload.userInput) {
            stepObj.userInput = decodedPayload.userInput;
            if (!tailFirstOwnUserPrompt && decodedPayload.userInput.userResponse) {
              tailFirstOwnUserPrompt = cleanShortPromptTitle(
                decodedPayload.userInput.userResponse,
                80
              );
            }
          }
          if (decodedPayload.systemMessage) {
            stepObj.systemMessage = decodedPayload.systemMessage;
            stepObj.content = decodedPayload.systemMessage.message;
          }
          if (decodedPayload.plannerResponse) {
            stepObj.plannerResponse = decodedPayload.plannerResponse;
          }
          if (decodedPayload.errorMessage) {
            stepObj.errorMessage = decodedPayload.errorMessage;
          }
          if (decodedPayload.invokeSubagent) {
            stepObj.invokeSubagent = decodedPayload.invokeSubagent;
          }
          if (decodedPayload.generateImage) {
            stepObj.generateImage = decodedPayload.generateImage;
          }
        }
        steps.push(stepObj);
      }

      const hasTailErrorStep = tailStepRecords.some((rec) => rec.stepTypeNum === 17);
      const executorMetadatas = hasTailErrorStep
        ? readExecutorMetadatasForErrorSteps(db)
        : [];

      const mergedMetadata = cursor.trajectoryMetadata || {
        parentConversationId: cursor.parentConversationId || '',
        rootConversationId: cursor.rootConversationId || '',
      };

      return {
        incremental: true,
        cascadeId: normCid,
        numTotalSteps: rawTableStepCount,
        rawTableStepCount,
        maxGenIdx,
        maxRawStepIdx,
        isChildTrajectory,
        trajectoryType: Number(cursor.trajectoryType || 0),
        isSideQuestion: Boolean(cursor.isSideQuestion),
        forkParentConversationId: cursor.forkParentConversationId || '',
        firstOwnUserPrompt: cursor.firstOwnUserPrompt || tailFirstOwnUserPrompt,
        steps,
        generatorMetadata,
        ...(executorMetadatas.length > 0 ? { executorMetadatas } : {}),
        rootConversationId: cursor.rootConversationId || mergedMetadata.rootConversationId || '',
        parentConversationId:
          cursor.parentConversationId || mergedMetadata.parentConversationId || '',
        trajectory: {
          metadata: mergedMetadata,
          steps,
          generatorMetadata,
          ...(executorMetadatas.length > 0 ? { executorMetadatas } : {}),
        },
      };
    }, sqliteOpts);
  } catch {
    return null;
  }
}
