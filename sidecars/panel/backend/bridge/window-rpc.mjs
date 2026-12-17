/** @fileoverview 窗口同源 RPC 回退、端点路由、多目标尝试与分块重组。 */

import { CONTEXT_WINDOWS_GLOBAL_KEY, LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { getRemoteEndpointTargetWsUrls, registerRemoteEndpoint } from '../upstream/endpoints.mjs';
import { LOOPBACK_HUB_ORIGIN_RE } from './targets.mjs';

/**
 * 构建无状态、按需执行的窗口内同源 LS RPC 表达式（Tier-2 传输，不常驻修改 `window.fetch`）。
 * 优先使用同源 `window.fetch` (`credentials: 'same-origin'`)；若被鉴权或协议阻断，防御性回退至同源 `/connect-websocket`。
 *
 * @param {string} method
 * @param {object} [body={}]
 * @param {number} [timeoutMs=5000]
 * @returns {string}
 */
export function buildWindowRemoteRpcExpression(method, body = {}, timeoutMs = 5000, expectedOrigin = '') {
  const safeTimeout = Math.max(1000, Math.min(30000, Number(timeoutMs) || 5000));
  return `(async () => {
    const methodName = ${JSON.stringify(String(method || ''))};
    const payloadObj = ${JSON.stringify(body && typeof body === 'object' ? body : {})};
    const timeoutMs = ${JSON.stringify(safeTimeout)};
    const servicePath = '/exa.language_server_pb.LanguageServerService/';
    const procedure = servicePath + methodName;
    const origin = String(window.location?.origin || '').replace(/\\/+$/, '');
    if (!origin || !/^https?:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\]):\\d+$/i.test(origin)) {
      return { ok: false, status: 0, error: 'Non-loopback window origin' };
    }
    const expectedOrigin = ${JSON.stringify(expectedOrigin)};
    if (expectedOrigin && origin !== expectedOrigin) {
      return { ok: false, status: 0, error: 'Window hub origin changed' };
    }
    const csrfToken = String(
      window.__APP_CONFIG__?.csrfToken ||
      window[${JSON.stringify(CONTEXT_WINDOWS_GLOBAL_KEY)}]?.observedCsrfToken ||
      ''
    ).trim();
    const deadlineMs = Date.now() + timeoutMs;

    const finalizeRemoteRpcData = (transport, status, rawData) => {
      let data = rawData;
      const isTrajMethod =
        methodName === 'GetCascadeTrajectory' ||
        methodName === 'GetCascadeTrajectorySteps' ||
        methodName === 'GetCascadeTrajectoryGeneratorMetadata';
      if (isTrajMethod && data && typeof data === 'object') {
        try {
          const KEEP_TOOL_RE = /^(?:default_api:)?(?:swarm|swarm_wait|invoke_subagent|update_steps|update_focus|task_boundary|manage_task)$/i;
          const DETAIL_PROMPT_TITLE_RE = /(?:skills|user[_-]?rules|mcp[_-]?(?:servers|tools)|subagents|featured[_-]?plugins)/i;
          const DETAIL_PROMPT_TAG_RE = /<(?:skills|user_rules|RULE\\[|mcp_servers|subagents|featured_plugins)\\b/i;
          const slimPlannerConfig = (pc) => {
            if (!pc || typeof pc !== 'object') return undefined;
            const out = {};
            if (pc.modelName !== undefined) out.modelName = pc.modelName;
            if (pc.planModel !== undefined) out.planModel = pc.planModel;
            if (pc.planExecuteConfig !== undefined) out.planExecuteConfig = pc.planExecuteConfig;
            if (pc.requestedModel && typeof pc.requestedModel === 'object') {
              const rm = {};
              if (pc.requestedModel.model !== undefined) rm.model = pc.requestedModel.model;
              if (pc.requestedModel.alias !== undefined) rm.alias = pc.requestedModel.alias;
              if (Object.keys(rm).length > 0) out.requestedModel = rm;
            } else if (typeof pc.requestedModel === 'string' && pc.requestedModel) {
              out.requestedModel = pc.requestedModel;
            }
            return Object.keys(out).length > 0 ? out : undefined;
          };
          const slimToolsList = (tools) => {
            if (!Array.isArray(tools) || tools.length === 0) return undefined;
            const out = [];
            for (const tool of tools) {
              if (!tool || typeof tool !== 'object') continue;
              const st = {};
              if (tool.name !== undefined) st.name = tool.name;
              if (tool.serverName !== undefined) st.serverName = tool.serverName;
              if (tool.mcpServerName !== undefined) st.mcpServerName = tool.mcpServerName;
              if (tool.function && typeof tool.function === 'object' && tool.function.name !== undefined) {
                st.function = { name: tool.function.name };
              }
              if (Object.keys(st).length > 0) out.push(st);
            }
            return out.length > 0 ? out : undefined;
          };
          const slimToolCall = (tc) => {
            if (!tc || typeof tc !== 'object') return undefined;
            const name = String(tc.name || tc.toolName || tc.function?.name || '').trim();
            const out = {};
            if (tc.id !== undefined) out.id = tc.id;
            if (tc.toolCallId !== undefined) out.toolCallId = tc.toolCallId;
            if (tc.name !== undefined) out.name = tc.name;
            if (tc.toolName !== undefined) out.toolName = tc.toolName;
            if (tc.status !== undefined) out.status = tc.status;
            if (tc.function && typeof tc.function === 'object') {
              out.function = { name: tc.function.name };
              if (KEEP_TOOL_RE.test(name) && tc.function.arguments !== undefined) {
                out.function.arguments = tc.function.arguments;
              }
            }
            if (KEEP_TOOL_RE.test(name)) {
              if (tc.argumentsJson !== undefined) out.argumentsJson = tc.argumentsJson;
              if (tc.args !== undefined) out.args = tc.args;
              if (tc.arguments !== undefined) out.arguments = tc.arguments;
            }
            return out;
          };
          const slimRetryInfo = (ri) => {
            if (!ri || typeof ri !== 'object') return ri;
            const out = {};
            for (const k of ['delay', 'retryDelay', 'backoffDelay', 'reason', 'status', 'code', 'httpStatus', 'usage']) {
              if (ri[k] !== undefined) out[k] = ri[k];
            }
            for (const ek of ['error', 'errorMessage', 'message']) {
              const v = ri[ek];
              if (typeof v === 'string') out[ek] = v.length > 300 ? v.slice(0, 300) : v;
              else if (v && typeof v === 'object') {
                const msg = String(v.message || v.error || v.reason || '');
                out[ek] = msg ? { ...(v.code !== undefined ? { code: v.code } : {}), message: msg.slice(0, 300) } : v;
              }
            }
            return out;
          };
          const slimGenMetaList = (gmList, keepPromptStepSet) => {
            if (!Array.isArray(gmList)) return [];
            const tailStart = Math.max(0, gmList.length - 8);
            const detailIdxSet = new Set();
            for (let i = gmList.length - 1; i >= 0 && detailIdxSet.size < 2; i -= 1) {
              const cm = gmList[i]?.chatModel;
              if (!cm || typeof cm !== 'object') continue;
              const hasDetailSource = Boolean(
                cm.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown ||
                  (Array.isArray(cm.promptSections) && cm.promptSections.length > 0) ||
                  (Array.isArray(cm.tools) && cm.tools.length > 0)
              );
              if (hasDetailSource) detailIdxSet.add(i);
            }
            return gmList.map((g, idx) => {
              if (!g || typeof g !== 'object') return g;
              const out = {};
              if (Array.isArray(g.stepIndices)) out.stepIndices = g.stepIndices;
              if (g.executionId !== undefined) out.executionId = g.executionId;
              if (g.lastStepIndex !== undefined) out.lastStepIndex = g.lastStepIndex;
              if (g.last_step_index !== undefined) out.last_step_index = g.last_step_index;
              if (g.error !== undefined) {
                if (typeof g.error === 'string') {
                  out.error = g.error.length > 300 ? g.error.slice(0, 300) : g.error;
                } else if (g.error && typeof g.error === 'object') {
                  out.error = {
                    ...(g.error.code !== undefined ? { code: g.error.code } : {}),
                    ...(g.error.message !== undefined ? { message: String(g.error.message).slice(0, 300) } : {}),
                  };
                } else {
                  out.error = g.error;
                }
              }
              const slimPc = slimPlannerConfig(g.plannerConfig);
              if (slimPc) out.plannerConfig = slimPc;
              if (g.chatModel && typeof g.chatModel === 'object') {
                const cm = g.chatModel;
                const scm = {};
                for (const k of ['model', 'responseModel', 'modelDisplayName', 'timeToFirstToken', 'streamingDuration', 'usage']) {
                  if (cm[k] !== undefined) scm[k] = cm[k];
                }
                const customMeta = cm.customMetadata || cm.extraMeta;
                if (customMeta && typeof customMeta === 'object' && customMeta.model_enum !== undefined) {
                  scm.customMetadata = { model_enum: customMeta.model_enum };
                }
                if (Array.isArray(cm.retryInfos) && cm.retryInfos.length) {
                  scm.retryInfos = cm.retryInfos.map(slimRetryInfo);
                }
                const cwm = cm.chatStartMetadata?.contextWindowMetadata;
                if (cwm && typeof cwm === 'object') {
                  scm.chatStartMetadata = { contextWindowMetadata: cwm };
                }
                const isDetailEntry = detailIdxSet.has(idx);
                const nearCheckpoint =
                  keepPromptStepSet &&
                  Array.isArray(g.stepIndices) &&
                  g.stepIndices.some((si) => keepPromptStepSet.has(Number(si)));
                if (isDetailEntry && Array.isArray(cm.tools) && cm.tools.length) {
                  const st = slimToolsList(cm.tools);
                  if (st) scm.tools = st;
                }
                if (isDetailEntry || idx >= tailStart || nearCheckpoint) {
                  if (Array.isArray(cm.promptSections) && cm.promptSections.length) {
                    scm.promptSections = cm.promptSections.map((ps) => {
                      if (!ps || typeof ps !== 'object') return ps;
                      const sps = { ...ps };
                      if (typeof sps.content === 'string') {
                        const keepFullDetail =
                          isDetailEntry &&
                          (DETAIL_PROMPT_TITLE_RE.test(String(sps.title || sps.name || sps.tokenType || '')) ||
                            DETAIL_PROMPT_TAG_RE.test(sps.content.slice(0, 400)));
                        if (keepFullDetail) {
                          if (sps.content.length > 48000) {
                            sps.byteLength = sps.byteLength || sps.content.length;
                            sps.content = sps.content.slice(0, 48000);
                          }
                        } else if (sps.content.length > 120) {
                          sps.byteLength = sps.byteLength || sps.content.length;
                          sps.content = sps.content.slice(0, 120);
                        }
                      }
                      return sps;
                    });
                  }
                  if (Array.isArray(cm.messagePrompts) && cm.messagePrompts.length) {
                    scm.messagePrompts = cm.messagePrompts.map((mp) => {
                      if (!mp || typeof mp !== 'object') return mp;
                      const smp = {};
                      for (const k of ['source', 'role', 'tokenCount', 'tokens', 'estimatedTokens', 'byteLength', 'type']) {
                        if (mp[k] !== undefined) smp[k] = mp[k];
                      }
                      if (typeof mp.prompt === 'string') {
                        smp.byteLength = smp.byteLength || mp.prompt.length;
                        smp.prompt = mp.prompt.slice(0, 120);
                      }
                      if (typeof mp.content === 'string') {
                        smp.byteLength = smp.byteLength || mp.content.length;
                        smp.content = mp.content.slice(0, 120);
                      }
                      return smp;
                    });
                  }
                }
                out.chatModel = scm;
              }
              return out;
            });
          };
          const slimExecutorMetadatas = (execList) => {
            if (!Array.isArray(execList) || execList.length === 0) return undefined;
            const out = [];
            for (const em of execList) {
              if (!em || typeof em !== 'object') continue;
              const eid = typeof em.executionId === 'string' ? em.executionId.trim() : '';
              const ccPc = slimPlannerConfig(em.cascadeConfig?.plannerConfig);
              const directPc = slimPlannerConfig(em.plannerConfig);
              if (!eid || (!ccPc && !directPc)) continue;
              out.push({
                executionId: eid,
                ...(ccPc ? { cascadeConfig: { plannerConfig: ccPc } } : {}),
                ...(directPc ? { plannerConfig: directPc } : {}),
              });
            }
            return out.length > 0 ? out : undefined;
          };
          const slimStepsList = (rawSteps) => {
            if (!Array.isArray(rawSteps)) return [];
            const tailFloor = Math.max(0, rawSteps.length - 20);
            return rawSteps.map((s, i) => {
              if (!s || typeof s !== 'object') return s;
              const stStatus = String(s.status || '');
              const hasIncompleteTask = Boolean(
                s.taskDetails &&
                typeof s.taskDetails === 'object' &&
                !/DONE|COMPLETED|CLEARED|ERROR|CANCELED|CANCELLED|INTERRUPTED|FAILED/i.test(stStatus)
              );
              const isTail = i >= tailFloor || hasIncompleteTask;
              const m = s.metadata && typeof s.metadata === 'object' ? s.metadata : null;
              const tUpper = String(s.type || '').trim().toUpperCase();
              const hasUsage = Boolean(m?.modelUsage || m?.retryInfos?.[0]?.usage || s.generateImage);
              const isBoundary =
                tUpper.includes('USER_INPUT') ||
                tUpper.includes('SYSTEM_MESSAGE') ||
                tUpper.includes('ERROR_MESSAGE') ||
                tUpper.includes('CHECKPOINT') ||
                tUpper.includes('UPDATE_STEPS') ||
                Boolean(s.userInput || s.systemMessage || s.errorMessage || s.error || s.checkpoint || s.invokeSubagent || s.updateSteps);
              const tcName = String(m?.toolCall?.name || m?.toolCall?.toolName || m?.toolCall?.function?.name || '').trim();
              const hasKeepTool = Boolean(tcName && KEEP_TOOL_RE.test(tcName));
              if (!isTail && !hasUsage && !isBoundary && !hasKeepTool) {
                return {};
              }
              const out = {};
              if (s.type !== undefined) out.type = s.type;
              if (s.status !== undefined) out.status = s.status;
              if (s.created_at !== undefined) out.created_at = s.created_at;
              if (s.error !== undefined) out.error = s.error;
              if (s.errorMessage !== undefined) out.errorMessage = s.errorMessage;
              if (s.generateImage !== undefined) out.generateImage = s.generateImage;
              if (s.invokeSubagent !== undefined) out.invokeSubagent = s.invokeSubagent;
              if (s.updateSteps !== undefined) out.updateSteps = s.updateSteps;
              if (s.checkpoint !== undefined) out.checkpoint = {};
              if (isTail) {
                if (s.taskDetails !== undefined) out.taskDetails = s.taskDetails;
                if (s.viewFile && typeof s.viewFile === 'object') {
                  out.viewFile = { absolutePathUri: s.viewFile.absolutePathUri, path: s.viewFile.path };
                }
                if (s.codeAction && typeof s.codeAction === 'object') {
                  out.codeAction = s.codeAction.actionSpec ? { actionSpec: { command: s.codeAction.actionSpec.command } } : {};
                }
                if (s.runCommand && typeof s.runCommand === 'object') {
                  out.runCommand = {
                    commandLine: s.runCommand.commandLine,
                    cwd: s.runCommand.cwd,
                    blocking: s.runCommand.blocking,
                    ...(s.runCommand.isDaemon !== undefined ? { isDaemon: s.runCommand.isDaemon } : {}),
                  };
                }
                if (s.schedule && typeof s.schedule === 'object' && s.schedule.isDaemon !== undefined) {
                  out.schedule = { isDaemon: s.schedule.isDaemon };
                }
                if (s.grepSearch && typeof s.grepSearch === 'object') {
                  out.grepSearch = {
                    ...(typeof s.grepSearch.query === 'string' ? { query: s.grepSearch.query.slice(0, 300) } : {}),
                    ...(typeof s.grepSearch.searchPath === 'string' ? { searchPath: s.grepSearch.searchPath.slice(0, 300) } : {}),
                  };
                }
                if (s.findByName && typeof s.findByName === 'object') {
                  out.findByName = {
                    ...(typeof s.findByName.pattern === 'string' ? { pattern: s.findByName.pattern.slice(0, 300) } : {}),
                    ...(typeof s.findByName.searchDirectory === 'string' ? { searchDirectory: s.findByName.searchDirectory.slice(0, 300) } : {}),
                  };
                }
                if (s.searchWeb && typeof s.searchWeb === 'object') {
                  out.searchWeb = {
                    ...(typeof s.searchWeb.query === 'string' ? { query: s.searchWeb.query.slice(0, 300) } : {}),
                  };
                }
                if (s.readUrlContent && typeof s.readUrlContent === 'object') {
                  out.readUrlContent = {
                    ...(typeof s.readUrlContent.url === 'string' ? { url: s.readUrlContent.url.slice(0, 300) } : {}),
                  };
                }
                if (s.commandStatus && typeof s.commandStatus === 'object' && s.commandStatus.commandId !== undefined) {
                  out.commandStatus = { commandId: s.commandStatus.commandId };
                }
              }
              if (s.userInput && typeof s.userInput === 'object') {
                const ui = s.userInput;
                const sui = {};
                if (typeof ui.userResponse === 'string') sui.userResponse = ui.userResponse.slice(0, 400);
                else if (Array.isArray(ui.items)) {
                  sui.items = ui.items.slice(0, 4).map((it) => ({
                    text: typeof it?.text === 'string' ? it.text.slice(0, 400) : '',
                  }));
                }
                if (Array.isArray(ui.media) && ui.media.length) sui.media = [{}];
                const uiUserPc = slimPlannerConfig(ui.userConfig?.plannerConfig);
                if (uiUserPc) sui.userConfig = { plannerConfig: uiUserPc };
                const uiCascadePc = slimPlannerConfig(ui.cascadeConfig?.plannerConfig);
                if (uiCascadePc) sui.cascadeConfig = { plannerConfig: uiCascadePc };
                out.userInput = sui;
              }
              if (s.systemMessage && typeof s.systemMessage === 'object') {
                out.systemMessage = { message: String(s.systemMessage.message || '').slice(0, 600) };
              }
              if (typeof s.content === 'string' && (isTail || isBoundary)) {
                out.content = s.content.slice(0, 600);
              }
              if (s.plannerResponse && typeof s.plannerResponse === 'object') {
                const pr = s.plannerResponse;
                out.plannerResponse = {
                  ...(pr.thinkingTokens !== undefined ? { thinkingTokens: pr.thinkingTokens } : {}),
                  ...(pr.responseTokens !== undefined ? { responseTokens: pr.responseTokens } : {}),
                  ...(pr.thinkingDuration !== undefined ? { thinkingDuration: pr.thinkingDuration } : {}),
                  ...(String(pr.modifiedResponse || pr.response || '').trim() ? { response: '1' } : {}),
                  ...(Array.isArray(pr.toolCalls) ? { toolCalls: pr.toolCalls.map(slimToolCall) } : {}),
                };
              }
              if (m) {
                const sm = {};
                for (const k of ['createdAt', 'startedAt', 'completedAt', 'finishedGeneratingAt', 'viewableAt', 'generatorModel', 'responseModel', 'source', 'modelUsage', 'sourceTrajectoryStepInfo', 'executionId']) {
                  if (m[k] !== undefined) sm[k] = m[k];
                }
                if (Array.isArray(m.retryInfos) && m.retryInfos.length) {
                  sm.retryInfos = m.retryInfos.map(slimRetryInfo);
                }
                if (Array.isArray(m.generatorMetadata) && m.generatorMetadata.length) {
                  sm.generatorMetadata = slimGenMetaList(m.generatorMetadata, null);
                }
                if (m.toolCall && typeof m.toolCall === 'object' && (isTail || hasKeepTool)) {
                  const stc = slimToolCall(m.toolCall);
                  if (stc) sm.toolCall = stc;
                }
                out.metadata = sm;
              }
              return out;
            });
          };

          if (methodName === 'GetCascadeTrajectory' && data.trajectory && typeof data.trajectory === 'object') {
            const traj = data.trajectory;
            const rawSteps = Array.isArray(traj.steps) ? traj.steps : [];
            const cpSteps = new Set();
            for (let i = 0; i < rawSteps.length; i++) {
              const st = rawSteps[i];
              if (st && (String(st.type || '').toUpperCase().includes('CHECKPOINT') || st.checkpoint)) {
                const si = Number(st.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? i);
                if (Number.isFinite(si)) {
                  cpSteps.add(si);
                  cpSteps.add(si - 1);
                  cpSteps.add(si - 2);
                }
              }
            }
            const slimExec = slimExecutorMetadatas(data.executorMetadatas || traj.executorMetadatas);
            const nextTop = { ...data };
            if (Object.prototype.hasOwnProperty.call(nextTop, 'executorMetadatas')) {
              if (slimExec) nextTop.executorMetadatas = slimExec;
              else delete nextTop.executorMetadatas;
            }
            data = {
              ...nextTop,
              ...(slimExec && !nextTop.executorMetadatas ? { executorMetadatas: slimExec } : {}),
              trajectory: {
                trajectoryId: traj.trajectoryId,
                cascadeId: traj.cascadeId,
                trajectoryType: traj.trajectoryType,
                source: traj.source,
                metadata: traj.metadata,
                trajectoryMetadata: traj.trajectoryMetadata,
                steps: slimStepsList(rawSteps),
                generatorMetadata: slimGenMetaList(traj.generatorMetadata, cpSteps),
              },
            };
          } else if (methodName === 'GetCascadeTrajectorySteps' && Array.isArray(data.steps)) {
            data = { ...data, steps: slimStepsList(data.steps) };
          } else if (methodName === 'GetCascadeTrajectoryGeneratorMetadata' && Array.isArray(data.generatorMetadata)) {
            data = { ...data, generatorMetadata: slimGenMetaList(data.generatorMetadata, null) };
          }
          // 释放原始大对象引用，避免在 JSON.stringify 期间同时持有未裁剪的百 MB 轨迹与投影副本
          rawData = null;
        } catch {
          // 投影异常时回退原始对象
        }
      }
      if (isTrajMethod || methodName === 'GetAllCascadeTrajectories') {
        try {
          const jsonStr = JSON.stringify(data);
          if (jsonStr && jsonStr.length > 1000000) {
            const chunkId = 'umc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
            if (!window.__agUmCdpReadBuf || typeof window.__agUmCdpReadBuf !== 'object') {
              window.__agUmCdpReadBuf = Object.create(null);
            }
            window.__agUmCdpReadBuf[chunkId] = jsonStr;
            const chunkCleanTimer = setTimeout(() => {
              try {
                if (window.__agUmCdpReadBuf) {
                  delete window.__agUmCdpReadBuf[chunkId];
                  if (Object.keys(window.__agUmCdpReadBuf).length === 0) delete window.__agUmCdpReadBuf;
                }
              } catch {}
            }, 30000);
            chunkCleanTimer?.unref?.();
            return { ok: true, status, transport, __chunked: true, chunkId, totalLength: jsonStr.length };
          }
        } catch {
          // 忽略序列化检测异常，走直接返回
        }
      }
      return { ok: true, status, transport, data };
    };

    let fetchErrMsg = '';
    let fetchStatus = 0;
    if (typeof window.fetch === 'function') {
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (csrfToken) headers['x-codeium-csrf-token'] = csrfToken;
        const fetchBudgetMs = Math.max(200, deadlineMs - Date.now());
        const init = {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify(payloadObj),
        };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          init.signal = AbortSignal.timeout(fetchBudgetMs);
        }
        const res = await window.fetch(origin + procedure, init);
        fetchStatus = Number(res?.status || 0);
        if (res?.ok) {
          return finalizeRemoteRpcData('fetch', fetchStatus, await res.json());
        }
        fetchErrMsg = (await res?.text?.().catch(() => '')) || ('HTTP ' + fetchStatus);
      } catch (err) {
        fetchErrMsg = err?.message || 'fetch failed';
      }
    }

    const wsRemainingMs = deadlineMs - Date.now();
    if (wsRemainingMs >= 300 && typeof window.WebSocket === 'function' && window.location?.host) {
      try {
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = wsProto + '//' + window.location.host + '/connect-websocket';
        const streamId = 'um_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        const wsResult = await new Promise((resolve, reject) => {
          let ws = null;
          let timer = null;
          let done = false;
          const finish = (ok, val) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            try { ws?.close?.(); } catch {}
            if (ok) resolve(val);
            else reject(val instanceof Error ? val : new Error(String(val || 'ws failed')));
          };
          timer = setTimeout(() => finish(false, new Error('connect-websocket timeout')), wsRemainingMs);
          try {
            ws = new window.WebSocket(wsUrl);
          } catch (err) {
            finish(false, err);
            return;
          }
          ws.addEventListener('open', () => {
            try {
              ws.send(JSON.stringify({
                type: 'start',
                stream: false,
                procedure,
                streamId,
                payload: payloadObj,
              }));
            } catch (err) {
              finish(false, err);
            }
          }, { once: true });
          ws.addEventListener('message', (ev) => {
            try {
              const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
              const frame = JSON.parse(raw);
              if (!frame || typeof frame !== 'object') return;
              if (frame.streamId && frame.streamId !== streamId) return;
              if (frame.type === 'error' || frame.error) {
                const msg = typeof frame.error === 'string'
                  ? frame.error
                  : frame.error?.message || frame.message || 'connect-websocket error';
                finish(false, new Error(msg));
                return;
              }
              if (frame.payload !== undefined) {
                finish(true, frame.payload);
                return;
              }
              if (frame.response !== undefined) {
                finish(true, frame.response);
                return;
              }
              if (frame.data !== undefined && frame.type !== 'ping' && frame.type !== 'pong') {
                finish(true, frame.data);
                return;
              }
              if (frame.type === 'end') {
                finish(true, {});
              }
            } catch {
              // 忽略非 JSON 或无关帧
            }
          });
          ws.addEventListener('error', () => finish(false, new Error('connect-websocket error')), { once: true });
          ws.addEventListener('close', () => finish(false, new Error('connect-websocket closed')), { once: true });
        });
        return finalizeRemoteRpcData('ws', 200, wsResult);
      } catch (wsErr) {
        return {
          ok: false,
          status: fetchStatus,
          error: fetchErrMsg || wsErr?.message || 'Remote window RPC failed',
        };
      }
    }

    return { ok: false, status: fetchStatus, error: fetchErrMsg || 'Remote window RPC failed' };
  })()`;
}

export function createWindowRpcInvoker({
  cdpTimeoutMs,
  evaluateOnTarget,
  evaluateSequentialOnTarget,
}) {
  const CDP_CHUNK_SIZE = 512 * 1024;

  async function readChunkedCdpResult(wsUrl, chunkId, totalLength, timeoutMs = 15000) {
    const idJson = JSON.stringify(String(chunkId || ''));
    const safeLen = Math.max(0, Number(totalLength) || 0);
    const exprs = [];
    for (let off = 0; off < safeLen; off += CDP_CHUNK_SIZE) {
      const end = Math.min(safeLen, off + CDP_CHUNK_SIZE);
      const isLast = end >= safeLen;
      if (isLast) {
        exprs.push(
          `(() => { const s = window.__agUmCdpReadBuf?.[${idJson}] || ''; if (window.__agUmCdpReadBuf) { delete window.__agUmCdpReadBuf[${idJson}]; if (Object.keys(window.__agUmCdpReadBuf).length === 0) delete window.__agUmCdpReadBuf; } return s.slice(${off}, ${end}); })()`
        );
      } else {
        exprs.push(`(window.__agUmCdpReadBuf?.[${idJson}] || '').slice(${off}, ${end})`);
      }
    }
    if (exprs.length === 0) return {};
    const chunkTimeoutMs = Math.max(timeoutMs, Math.min(30000, 6000 + exprs.length * 400));
    try {
      const resList = await evaluateSequentialOnTarget(wsUrl, exprs, chunkTimeoutMs);
      const parts = [];
      for (const r of resList) {
        if (r?.error || r?.result?.exceptionDetails) {
          throw new Error(r?.error?.message || r?.result?.exceptionDetails?.text || 'CDP chunk read exception');
        }
        parts.push(String(r?.result?.result?.value || ''));
      }
      return JSON.parse(parts.join(''));
    } catch (err) {
      await evaluateOnTarget(
        wsUrl,
        `(() => { if (window.__agUmCdpReadBuf) delete window.__agUmCdpReadBuf[${idJson}]; })()`,
        1500
      ).catch(() => {});
      throw err;
    }
  }

  async function invokeRemoteWindowRpc(endpoint, method, body, timeoutMs = 5000) {
    const wsUrls = getRemoteEndpointTargetWsUrls(endpoint);
    if (wsUrls.length === 0) {
      throw new Error(`No live CDP target for remote endpoint ${endpoint?.id || ''}`);
    }
    const expr = buildWindowRemoteRpcExpression(
      method, body, timeoutMs, endpoint.isLocalVsCode ? endpoint.origin : ''
    );
    const evalTimeoutMs = Math.max(cdpTimeoutMs, (Number(timeoutMs) || 5000) + 1500);
    let lastError = null;
    for (const wsUrl of wsUrls) {
      try {
        const res = await evaluateOnTarget(wsUrl, expr, evalTimeoutMs);
        if (res?.error || res?.result?.exceptionDetails) {
          lastError = new Error(
            res?.error?.message ||
              res?.result?.exceptionDetails?.text ||
              'CDP remote RPC evaluation exception'
          );
          continue;
        }
        const val = res?.result?.result?.value;
        if (val && val.ok === true) {
          if (val.__chunked === true && val.chunkId) {
            return await readChunkedCdpResult(wsUrl, val.chunkId, val.totalLength, evalTimeoutMs);
          }
          return val.data ?? {};
        }
        lastError = new Error(val?.error || `Remote window RPC ${method} failed (${val?.status || 0})`);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error(`Remote window RPC ${method} failed`);
  }

  return { readChunkedCdpResult, invokeRemoteWindowRpc };
}
export function registerClassifiedEndpoints({
  attachmentState,
  ideSshGroupsByHostKey,
  ideSshCoordinator,
  classifiedTargets,
  localVsCodeSupport,
  defaultHubPort,
  localHubInfo,
  probedByWsUrl,
  activeRemoteWsUrls,
}) {
    attachmentState.activeIdeSshHostKeys = new Set(
      Array.from(ideSshGroupsByHostKey.keys(), (k) => String(k || '').trim().toLowerCase()).filter(
        Boolean
      )
    );
    const createIdeSshDisposeCallback = (stableHostKey) => {
      const normKey = String(stableHostKey || '').trim().toLowerCase();
      return () => {
        if (!attachmentState.activeIdeSshHostKeys.has(normKey)) {
          ideSshCoordinator.disposeHost(normKey);
        }
      };
    };

    // Resolve collisions before registration so neither window inherits a shared ledger.
    const desktopOrigins = new Map();
    for (const { cls, wsUrl } of classifiedTargets) {
      if (!wsUrl || !cls.isRemote || cls.isIdeRemoteSsh || !cls.stableHostKey) continue;
      const key = cls.stableHostKey.toLowerCase();
      if (!desktopOrigins.has(key)) desktopOrigins.set(key, new Set());
      desktopOrigins.get(key).add(cls.origin);
    }
    for (const { target, wsUrl, cls, disabledSshRemote } of classifiedTargets) {
      target.forceTopbarMode = false;
      target.skipOverlayInjection = false;
      target.isNonSshRemote = Boolean(cls.isNonSshRemote);
      if (cls.ideFolderUri) {
        target.ideFolderUri = cls.ideFolderUri;
      }
      const chatList = Array.isArray(target.ideChatTargets) ? target.ideChatTargets : [];
      if (cls.isRemote && wsUrl) {
        let ep = null;
        if (cls.isIdeRemoteSsh && cls.parsedIdeAuthority) {
          const group = ideSshGroupsByHostKey.get(cls.stableHostKey);
          const allForwarded = group ? Array.from(group.forwardedOrigins) : [];
          const sshConn = group?.resolvedConn || {
            ok: false,
            baseUrl: '',
            csrfToken: '',
            mode: 'none',
            capabilities: { known: false, hasCli: false, hasCliPlugin: false, hasVsCodeExt: false },
          };
          const caps = sshConn.capabilities || {
            known: false,
            hasCli: false,
            hasCliPlugin: false,
            hasVsCodeExt: false,
          };

          if (target.isVsCodeHost && chatList.length === 0) {
            if (caps.hasVsCodeExt) {
              const bestBaseUrl = String(sshConn.baseUrl || allForwarded[0] || '').trim();
              ep = registerRemoteEndpoint({
                origin: allForwarded[0] || bestBaseUrl,
                baseUrl: bestBaseUrl,
                csrfToken: sshConn.csrfToken || '',
                wsUrl,
                canInvokeRpc: false,
                rpcWsUrls: [],
                clearRpcTargets: true,
                tier1Verified: Boolean(sshConn.ok),
                onDisposeKey: 'ide-ssh',
                onDispose: createIdeSshDisposeCallback(cls.stableHostKey),
                label: cls.hostLabel,
                stableHostKey: cls.stableHostKey,
              });
            } else if (caps.hasCli && caps.hasCliPlugin) {
              target.forceTopbarMode = true;
              const tunBaseUrl = sshConn.ok ? String(sshConn.baseUrl || '').trim() : '';
              ep = registerRemoteEndpoint({
                origin: tunBaseUrl,
                baseUrl: tunBaseUrl,
                csrfToken: sshConn.ok ? String(sshConn.csrfToken || '').trim() : '',
                wsUrl,
                canInvokeRpc: false,
                rpcWsUrls: [],
                clearRpcTargets: true,
                tier1Verified: Boolean(sshConn.ok),
                tier1Only: true,
                clearConnection: !sshConn.ok,
                onDisposeKey: 'ide-ssh',
                onDispose: createIdeSshDisposeCallback(cls.stableHostKey),
                label: `${cls.hostLabel} (CLI)`,
                stableHostKey: `${cls.isIdeRemoteWsl ? 'wsl-cli' : 'ssh-cli'}:${cls.stableHostKey}`,
              });
            } else {
              target.skipOverlayInjection = true;
              target.endpointId = LOCAL_ENDPOINT_ID;
              target.isRemoteEndpoint = false;
              target.endpointLabel = '';
            }
          } else {
            const useTunnel = Boolean(sshConn.ok && sshConn.mode === 'tunnel');
            const effectiveRpcWsUrls = useTunnel
              ? []
              : group
                ? Array.from(group.rpcWsUrls)
                : [];
            const bestBaseUrl = String(
              sshConn.baseUrl || group?.directChatAuth?.origin || allForwarded[0] || ''
            ).trim();
            const bestCsrf = String(
              sshConn.csrfToken || group?.directChatAuth?.csrfToken || ''
            ).trim();
            ep = registerRemoteEndpoint({
              origin: allForwarded[0] || bestBaseUrl,
              baseUrl: bestBaseUrl,
              csrfToken: bestCsrf,
              wsUrl,
              canInvokeRpc: false,
              rpcWsUrls: effectiveRpcWsUrls,
              clearRpcTargets: useTunnel,
              tier1Verified: Boolean(sshConn.ok || group?.directChatAuth),
              onDisposeKey: 'ide-ssh',
              onDispose: createIdeSshDisposeCallback(cls.stableHostKey),
              label: cls.hostLabel,
              stableHostKey: cls.stableHostKey,
            });
            for (const rpcWs of effectiveRpcWsUrls) {
              activeRemoteWsUrls.add(rpcWs);
            }
          }
        } else {
          ep = registerRemoteEndpoint({
            origin: cls.origin,
            baseUrl: cls.origin,
            csrfToken: cls.csrfToken,
            wsUrl,
            label: cls.hostLabel,
            isDesktopSsh: true,
            stableHostKey: desktopOrigins.get(cls.stableHostKey?.toLowerCase())?.size > 1
              ? '' : cls.stableHostKey,
          });
        }
        if (ep) {
          target.endpointId = ep.id;
          target.isRemoteEndpoint = true;
          target.endpointLabel = ep.label;
          activeRemoteWsUrls.add(wsUrl);
        }
        for (const ct of chatList) {
          ct.endpointId = target.endpointId;
          ct.isRemoteEndpoint = target.isRemoteEndpoint;
          ct.endpointLabel = target.endpointLabel;
        }
      } else if (target.isVsCodeHost) {
        if (disabledSshRemote || cls.isNonSshRemote) {
          target.skipOverlayInjection = true;
          target.forceTopbarMode = false;
        } else {
          const variantExt =
            target.vsCodeVariant === 'insiders'
              ? localVsCodeSupport.hasLocalExtByVariant?.insiders
              : target.vsCodeVariant === 'stable'
                ? localVsCodeSupport.hasLocalExtByVariant?.stable
                : localVsCodeSupport.hasLocalExt;
          const hasLocalExt = chatList.length > 0 || Boolean(variantExt);
          if (hasLocalExt) {
            target.skipOverlayInjection = false;
            target.forceTopbarMode = false;
          } else if (localVsCodeSupport.hasLocalCliPlugin) {
            target.skipOverlayInjection = false;
            target.forceTopbarMode = true;
          } else {
            target.skipOverlayInjection = true;
            target.forceTopbarMode = false;
          }
        }
        target.endpointId = LOCAL_ENDPOINT_ID;
        target.isRemoteEndpoint = false;
        target.endpointLabel = '';
        for (const ct of chatList) {
          ct.endpointId = LOCAL_ENDPOINT_ID;
          ct.isRemoteEndpoint = false;
          ct.endpointLabel = '';
          if (target.skipOverlayInjection || !ct.webSocketDebuggerUrl) continue;
          const origin = ct.origin;
          const hubPort = Number(LOOPBACK_HUB_ORIGIN_RE.exec(origin)?.[1]);
          if (!hubPort || hubPort === defaultHubPort) continue;
          const isKnownHub = Boolean(localHubInfo?.allPorts?.has(hubPort));
          if (!isKnownHub && !ct.hasOfficialVsCodeAncestor) continue;

          const probe = probedByWsUrl.get(ct.webSocketDebuggerUrl);
          const csrfToken = isKnownHub && probe?.origin === origin
            ? String(probe.csrfToken || probe.observedCsrfToken || '').trim()
            : '';
          // 不同本机 Hub 与 SSH 共用隔离缓存和只读 RPC 路径。没有本机守护记录时只走聊天同源 RPC。
          const ep = registerRemoteEndpoint({
            id: 'remote:vscode-local-' + origin.split(':')[0] + '-' + hubPort,
            origin,
            csrfToken,
            wsUrl: ct.webSocketDebuggerUrl,
            label: 'VS Code',
            isLocalVsCode: true,
          });
          ct.endpointId = ep.id;
          activeRemoteWsUrls.add(ct.webSocketDebuggerUrl);
        }
      } else {
        target.endpointId = LOCAL_ENDPOINT_ID;
        target.isRemoteEndpoint = false;
        target.endpointLabel = '';
        for (const ct of chatList) {
          ct.endpointId = LOCAL_ENDPOINT_ID;
          ct.isRemoteEndpoint = false;
          ct.endpointLabel = '';
        }
      }
    }



}
