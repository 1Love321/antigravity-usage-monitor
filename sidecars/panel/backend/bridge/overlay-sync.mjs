/** @fileoverview 单轮 IDE 路由仲裁、目标挂载/重绑/卸载和失败退避。 */

import { join } from 'node:path';
import {
  buildDomRouteCascadeIdSnippet,
  buildIdeChatRouteProbeExpression,
  buildOverlayHostRouteExpression,
  buildOverlayInjectionExpression,
  buildOverlayMountModeExpression,
  buildOverlayProbeExpression,
  buildOverlayRebindExpression,
} from './page-scripts.mjs';
import { collectAllChatDebuggerUrls, pickPrimaryIdeChatTarget, sanitizeRouteCascadeId } from './targets.mjs';
import { resolveSharedGeminiBaseDir } from '../core/paths.mjs';
import { findConversationIdByWorkspaceInRoot } from '../storage/sqlite/native-summary.mjs';
import { LOCAL_ENDPOINT_ID, WINDOW_BRIDGE_ENDPOINT_KEY, WINDOW_BRIDGE_ROUTE_KEY } from '../../shared/window-bridge-protocol.mjs';

const IDE_ROUTE_PROBE_MAX_TIMEOUT_MS = 1000;
const LOCAL_CLI_WORKSPACE_SQLITE_OPTS = Object.freeze({ busyTimeoutMs: 150, maxAttempts: 1 });

export function createWindowOverlayDisposer(
  injectedChatFrameWsUrls,
  evaluateOnTarget,
  disposeExpr,
  activeOverlayWsUrls = null
) {
  async function disposeSingleTarget(wsUrl) {
      if (!wsUrl) return false;
      injectedChatFrameWsUrls.delete(wsUrl);
      activeOverlayWsUrls?.delete(wsUrl);
      try {
        const res = await evaluateOnTarget(wsUrl, disposeExpr);
        return res?.result?.result?.value === true;
      } catch {
        return false;
      }
    }
  return disposeSingleTarget;
}

export function createWindowOverlayPass({
  attachmentState,
  injectedChatFrameWsUrls,
  targetInjectBackoffMap,
  INJECT_BACKOFF_STEPS_MS,
  evaluateOnTarget,
  evaluateScriptOnTarget,
  invokeApiHandler,
  executeRpcBatch,
  deliverRpcResultsToTarget,
  readAssetFn,
  onVersionDrift,
  platform,
  cdpTimeoutMs,
  forceReinject,
  bundleVersion,
  port,
  token,
  mountMode,
  vsCodeMountMode,
  hasSplitComposerZones = false,
  enabled,
  disposeSingleTarget,
  cliDataRoot = '',
  resolveLocalCliWorkspaceRouteId = null,
}) {
    const domRouteExpr = buildDomRouteCascadeIdSnippet();
    const probeExpr = buildOverlayProbeExpression(domRouteExpr);
    const ideChatRouteProbeExpr = buildIdeChatRouteProbeExpression(port, token, domRouteExpr);
    const ideRouteProbeTimeoutMs = Math.max(
      500,
      Math.min(Number(cdpTimeoutMs) || IDE_ROUTE_PROBE_MAX_TIMEOUT_MS, IDE_ROUTE_PROBE_MAX_TIMEOUT_MS)
    );

    function resolveLocalCliWorkspaceRouteForTarget(targetObj) {
      if (
        !targetObj?.isVsCodeHost ||
        targetObj?.isRemoteEndpoint ||
        targetObj?.isNonSshRemote ||
        !targetObj?.ideFolderUri
      ) {
        return '';
      }
      const folderUri = String(targetObj.ideFolderUri || '').trim();
      if (!folderUri) return '';
      try {
        if (typeof resolveLocalCliWorkspaceRouteId === 'function') {
          return sanitizeRouteCascadeId(resolveLocalCliWorkspaceRouteId(folderUri, targetObj));
        }
        const effectiveCliRoot =
          String(cliDataRoot || '').trim() || join(resolveSharedGeminiBaseDir(), 'antigravity-cli');
        return sanitizeRouteCascadeId(
          findConversationIdByWorkspaceInRoot(effectiveCliRoot, folderUri, {
            sqliteOpts: LOCAL_CLI_WORKSPACE_SQLITE_OPTS,
            requireConversationFile: true,
          })
        );
      } catch {
        return '';
      }
    }

    function withLocalCliWorkspaceFallback(targetObj, baseState) {
      if (baseState?.routeId) return baseState;
      const fallbackCid = resolveLocalCliWorkspaceRouteForTarget(targetObj);
      if (fallbackCid) {
        return { resolved: true, routeId: fallbackCid, fromLocalCliWorkspace: true };
      }
      return baseState;
    }

    async function resolveIdeWorkbenchRouteState(targetObj) {
      const staticRouteId = sanitizeRouteCascadeId(targetObj?.ideRouteCascadeId);
      const chatList = Array.isArray(targetObj?.ideChatTargets) ? targetObj.ideChatTargets : [];
      const probeUrls = chatList
        .map((chatTarget) => String(chatTarget?.webSocketDebuggerUrl || '').trim())
        .filter(Boolean);
      if (probeUrls.length === 0) {
        return withLocalCliWorkspaceFallback(targetObj, { resolved: true, routeId: staticRouteId });
      }
      attachmentState.hadRouteWatchers = true;

      if (probeUrls.length === 1) {
        try {
          const res = await evaluateOnTarget(probeUrls[0], ideChatRouteProbeExpr, ideRouteProbeTimeoutMs);
          const val = res?.result?.result?.value;
          if (res && !res.error && !res.result?.exceptionDetails && val && typeof val === 'object') {
            const rawCid = typeof val.routeCascadeId === 'string' ? val.routeCascadeId.trim() : '';
            const cid = sanitizeRouteCascadeId(rawCid);
            if (cid) return { resolved: true, routeId: cid, chatWsUrl: probeUrls[0] };
            if (rawCid === '' && val.routeCascadeId === '') {
              return withLocalCliWorkspaceFallback(targetObj, { resolved: true, routeId: '' });
            }
          }
          return withLocalCliWorkspaceFallback(targetObj, { resolved: false, routeId: staticRouteId });
        } catch {
          return withLocalCliWorkspaceFallback(targetObj, { resolved: false, routeId: staticRouteId });
        }
      }

      const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      const results = new Array(probeUrls.length).fill(null);
      let settledCount = 0;
      let anyExplicitEmpty = false;
      let resolved = false;

      return new Promise((resolve) => {
        const pickBest = () => {
          let best = null;
          let bestRank = 0;
          for (const item of results) {
            if (!item || !item.cid) continue;
            if (item.rank > bestRank) {
              bestRank = item.rank;
              best = item;
              if (bestRank === 3) break;
            }
          }
          if (best) {
            return { resolved: true, routeId: best.cid, chatWsUrl: best.chatWsUrl };
          }
          return withLocalCliWorkspaceFallback(
            targetObj,
            anyExplicitEmpty
              ? { resolved: true, routeId: '' }
              : { resolved: false, routeId: staticRouteId }
          );
        };

        const finishEarly = (routeId, chatWsUrl) => {
          if (resolved) return;
          resolved = true;
          try {
            abortCtrl?.abort();
          } catch {
            // 忽略中止异常
          }
          resolve({ resolved: true, routeId, chatWsUrl });
        };

        probeUrls.forEach((chatWsUrl, idx) => {
          evaluateOnTarget(
            chatWsUrl,
            ideChatRouteProbeExpr,
            ideRouteProbeTimeoutMs,
            abortCtrl?.signal || null
          )
            .then((res) => {
              const val = res?.result?.result?.value;
              if (res && !res.error && !res.result?.exceptionDetails && val && typeof val === 'object') {
                const rawCid = typeof val.routeCascadeId === 'string' ? val.routeCascadeId.trim() : '';
                const cid = sanitizeRouteCascadeId(rawCid);
                if (cid) {
                  const rank = val.focused && val.visible ? 3 : val.visible ? 2 : 1;
                  results[idx] = { cid, rank, chatWsUrl };
                  if (rank === 3) {
                    finishEarly(cid, chatWsUrl);
                  }
                } else if (rawCid === '' && val.routeCascadeId === '') {
                  anyExplicitEmpty = true;
                }
              }
            })
            .catch(() => {
              // 单个聊天子视图探测异常、超时或提前中止均不阻断其他视图及静态路由兜底
            })
            .finally(() => {
              settledCount += 1;
              if (!resolved && settledCount === probeUrls.length) {
                resolved = true;
                resolve(pickBest());
              }
            });
        });
      });
    }

    let cachedAssets = null;
    let injected = 0;
    let aliveCount = 0;
    let relayedRpcCount = 0;
    let sawCdpTransport = false;
    let sawVisibleCdpTransport = false;
    const seenAliveWsUrls = new Set();
    const recordAliveOverlayWsUrl = (wsUrl) => {
      if (!wsUrl) return;
      seenAliveWsUrls.add(wsUrl);
      attachmentState.activeOverlayWsUrls?.add(wsUrl);
    };

    function recordTargetInjectFailure(wsUrl, scopeKey = '') {
      if (!wsUrl) return;
      const key = scopeKey ? `${wsUrl}::${scopeKey}` : wsUrl;
      const prev = targetInjectBackoffMap.get(key);
      const failures = Math.min(10, Number(prev?.failures || 0) + 1);
      const stepIdx = Math.min(failures - 1, INJECT_BACKOFF_STEPS_MS.length - 1);
      const waitMs = INJECT_BACKOFF_STEPS_MS[stepIdx];
      targetInjectBackoffMap.set(key, {
        wsUrl,
        failures,
        nextRetryAtMs: Date.now() + waitMs,
      });
    }

    function clearTargetInjectBackoff(wsUrl) {
      if (!wsUrl || targetInjectBackoffMap.size === 0) return;
      for (const [k, rec] of Array.from(targetInjectBackoffMap.entries())) {
        if (k === wsUrl || rec?.wsUrl === wsUrl) {
          targetInjectBackoffMap.delete(k);
        }
      }
    }

    async function syncSingleTarget(
      targetObj,
      {
        ideRouteOverride = '',
        ideRouteResolved = false,
        isIdeChatFrame = false,
        effectiveMountMode = mountMode,
      } = {}
    ) {
      const wsUrl = String(targetObj?.webSocketDebuggerUrl || '').trim();
      if (!wsUrl) return { alive: false, dockKind: '', visible: false };
      let probedRouteId = '';
      const ideRouteId = ideRouteResolved
        ? sanitizeRouteCascadeId(ideRouteOverride)
        : sanitizeRouteCascadeId(ideRouteOverride || targetObj.ideRouteCascadeId);
      const targetEndpointId = String(targetObj.endpointId || LOCAL_ENDPOINT_ID);
      const targetIsRemote = Boolean(targetObj.isRemoteEndpoint && targetEndpointId !== LOCAL_ENDPOINT_ID);
      const targetEndpointLabel = targetIsRemote ? String(targetObj.endpointLabel || 'SSH') : '';
      const targetMountMode = effectiveMountMode || mountMode;
      const targetIsVsCodeHost = Boolean(targetObj.isVsCodeHost);
      const targetForceTopbarMode = Boolean(targetObj.forceTopbarMode);
      const targetForceCdpTransport = Boolean(
        targetIsRemote && /^https:/i.test(String(targetObj.url || '').trim())
      );
      const injectBackoffScope = `${targetEndpointId}::${targetMountMode}`;
      const injectBackoffKey = `${wsUrl}::${injectBackoffScope}`;

      if (!forceReinject) {
        const probeRes = await evaluateOnTarget(wsUrl, probeExpr);
        if (probeRes?.error || probeRes?.result?.exceptionDetails) {
          recordTargetInjectFailure(wsUrl, injectBackoffScope);
          return { alive: false, dockKind: '', visible: false };
        }
        const snap = probeRes?.result?.result?.value;
        probedRouteId = sanitizeRouteCascadeId(snap?.routeCascadeId);
        if (snap && snap.alive === true) {
          clearTargetInjectBackoff(wsUrl);
          const snapVerNum = Number(snap.bundleVersion) || 0;
          const curVerNum = Number(bundleVersion) || 0;
          if (snapVerNum > 0 && curVerNum > 0 && snapVerNum > curVerNum) {
            onVersionDrift?.();
            aliveCount += 1;
            recordAliveOverlayWsUrl(wsUrl);
            return {
              alive: true,
              dockKind: String(snap.dockKind || ''),
              visible: snap.visible !== false,
            };
          }
          if (snap.bundleVersion === bundleVersion) {
            const snapEndpointId = String(snap.endpointId || LOCAL_ENDPOINT_ID);
            const snapEndpointLabel = String(snap.endpointLabel || '');
            if (
              snap.bridgePort !== port ||
              snap.hasToken !== true ||
              snapEndpointId !== targetEndpointId ||
              snapEndpointLabel !== targetEndpointLabel ||
              Boolean(snap.isVsCodeHost) !== targetIsVsCodeHost ||
              Boolean(snap.forceTopbarMode) !== targetForceTopbarMode
            ) {
              const rebindExpr = buildOverlayRebindExpression(port, token, targetIsVsCodeHost, targetForceTopbarMode, targetEndpointId, targetIsRemote, targetEndpointLabel);
              await evaluateOnTarget(wsUrl, rebindExpr);
            }
            let effectiveDockKind = String(snap.dockKind || '');
            if (snap.clientMountMode && snap.clientMountMode !== targetMountMode) {
              const modeSyncExpr = buildOverlayMountModeExpression(targetMountMode);
              const modeRes = await evaluateOnTarget(wsUrl, modeSyncExpr);
              if (typeof modeRes?.result?.result?.value === 'string') {
                effectiveDockKind = modeRes.result.result.value;
              }
            }
            if (
              (targetObj.isIdeWorkbench || isIdeChatFrame) &&
              (ideRouteResolved || ideRouteId) &&
              String(snap.hostRouteCascadeId || '') !== ideRouteId
            ) {
              const routeSyncExpr = buildOverlayHostRouteExpression(ideRouteId);
              await evaluateOnTarget(wsUrl, routeSyncExpr);
            }
            aliveCount += 1;
            recordAliveOverlayWsUrl(wsUrl);
            if (isIdeChatFrame) {
              injectedChatFrameWsUrls.add(wsUrl);
            } else {
              attachmentState.hadInjectedTargets = true;
            }
            if (snap.transportMode === 'cdp') {
              sawCdpTransport = true;
              if (snap.visible !== false) {
                sawVisibleCdpTransport = true;
              }
            }
            if (Array.isArray(snap.rpcBatch) && snap.rpcBatch.length > 0) {
              sawCdpTransport = true;
              if (snap.visible !== false) {
                sawVisibleCdpTransport = true;
              }
              const rpcResults = await executeRpcBatch(snap.rpcBatch, targetEndpointId, {
                onDeferredResult: (deferredItem) =>
                  deliverRpcResultsToTarget(wsUrl, [deferredItem]).catch(() => {}),
              });
              if (rpcResults.length > 0) {
                relayedRpcCount += rpcResults.length;
                await deliverRpcResultsToTarget(wsUrl, rpcResults);
              }
            }
            return {
              alive: true,
              dockKind: effectiveDockKind,
              visible: snap.visible !== false,
            };
          }
        }
        const backoff = targetInjectBackoffMap.get(injectBackoffKey);
        if (backoff && Date.now() < backoff.nextRetryAtMs) {
          return { alive: false, dockKind: '', visible: false };
        }
      } else {
        clearTargetInjectBackoff(wsUrl);
      }

      if (!cachedAssets) {
        const [stylesCss, appJs] = await Promise.all([
          readAssetFn('styles.css'),
          readAssetFn('app.js'),
        ]);
        cachedAssets = { stylesCss, appJs };
      }

      let initialTelemetry = null;
      try {
        const routeMatch = String(targetObj.url || '').match(/\/c\/([a-f0-9-]{36})(?:[/?#]|$)/i);
        const targetConvId = routeMatch ? routeMatch[1] : ideRouteId || probedRouteId;
        const initOut = await invokeApiHandler(
          '/api/telemetry',
          'GET',
          {
            conversationId: targetConvId,
            range: 'today',
            stepDetails: 'display',
            includeSteps: '0',
            stepRevision: '',
          },
          targetEndpointId
        );
        if (Number(initOut?.status || 200) === 200 && initOut?.body && initOut.body.length <= 512 * 1024) {
          initialTelemetry = JSON.parse(initOut.body);
        }
      } catch {
        // 预取首帧遥测异常不阻塞注入本身
      }

      const bridgeConfigJson = JSON.stringify({
        port,
        token,
        bundleVersion,
        platform: String(platform || ''),
        mountMode: targetMountMode,
        isVsCodeHost: targetIsVsCodeHost,
        forceTopbarMode: targetForceTopbarMode,
        ...(targetForceCdpTransport ? { transportMode: 'cdp' } : {}),
        [WINDOW_BRIDGE_ENDPOINT_KEY]: targetEndpointId,
        isRemoteEndpoint: targetIsRemote,
        endpointLabel: targetEndpointLabel,
        [WINDOW_BRIDGE_ROUTE_KEY]: ideRouteId || '',
        isIdeChatFrame: Boolean(isIdeChatFrame),
        stylesCss: cachedAssets.stylesCss,
        initialTelemetry,
      });
      const injectionScript = buildOverlayInjectionExpression(isIdeChatFrame, bridgeConfigJson, cachedAssets);
      let evalRes;
      try {
        evalRes = await evaluateScriptOnTarget(wsUrl, injectionScript, Math.max(cdpTimeoutMs, 10000));
      } catch (err) {
        recordTargetInjectFailure(wsUrl, injectBackoffScope);
        throw err;
      }
      const evalVal = evalRes?.result?.result?.value;
      const isInjectedAlive =
        Boolean(evalRes && !evalRes.error && !evalRes.result?.exceptionDetails) &&
        (evalVal === true || evalVal?.alive === true);
      if (isInjectedAlive) {
        clearTargetInjectBackoff(wsUrl);
        injected += 1;
        aliveCount += 1;
        recordAliveOverlayWsUrl(wsUrl);
        if (targetForceCdpTransport) {
          sawCdpTransport = true;
          if (!(typeof evalVal === 'object' && evalVal && evalVal.visible === false)) {
            sawVisibleCdpTransport = true;
          }
        }
        if (isIdeChatFrame) {
          injectedChatFrameWsUrls.add(wsUrl);
        } else {
          attachmentState.hadInjectedTargets = true;
        }
        return {
          alive: true,
          dockKind: typeof evalVal === 'object' && evalVal ? String(evalVal.dockKind || '') : '',
          visible: typeof evalVal === 'object' && evalVal ? evalVal.visible !== false : true,
        };
      }
      recordTargetInjectFailure(wsUrl, injectBackoffScope);
      return { alive: false, dockKind: '', visible: false };
    }

    async function syncTargets(targets) {
    const resolveTargetMountMode = (t) => {
      if (t?.forceTopbarMode) return 'dual';
      if (t?.isVsCodeHost) return vsCodeMountMode;
      return mountMode;
    };

    if (injectedChatFrameWsUrls.size > 0 || attachmentState.hadRouteWatchers || forceReinject) {
      for (const t of targets) {
        const tMode = resolveTargetMountMode(t);
        const targetAllowed = !t.skipOverlayInjection && (enabled || t.isVsCodeHost);
        const keepIdeDualChatFrames =
          hasSplitComposerZones &&
          tMode === 'dual' &&
          t.isIdeWorkbench &&
          !t.isVsCodeHost &&
          targetAllowed &&
          !forceReinject;
        if ((tMode === 'composer' && targetAllowed) || keepIdeDualChatFrames) {
          continue;
        }
        if (Array.isArray(t.ideChatTargets)) {
          for (const ct of t.ideChatTargets) {
            const chatWs = String(ct?.webSocketDebuggerUrl || '').trim();
            if (!chatWs) continue;
            if (!targetAllowed || forceReinject || injectedChatFrameWsUrls.has(chatWs)) {
              await disposeSingleTarget(chatWs);
            }
          }
        }
      }
      const liveChatWsSet = new Set(collectAllChatDebuggerUrls(targets));
      for (const ws of Array.from(injectedChatFrameWsUrls)) {
        if (!liveChatWsSet.has(ws)) injectedChatFrameWsUrls.delete(ws);
      }
    }

    let keptAnyRouteWatcher = false;
    let hasActiveVsCodeAttachment = false;
    for (const target of targets) {
      try {
        if (target.skipOverlayInjection || (!enabled && !target.isVsCodeHost)) {
          await disposeSingleTarget(target.webSocketDebuggerUrl);
          continue;
        }

        const targetMountMode = resolveTargetMountMode(target);
        if (targetMountMode === 'composer' && target.isIdeWorkbench) {
          const chatList = Array.isArray(target.ideChatTargets) ? target.ideChatTargets : [];
          let chatComposerActive = false;
          for (const chatTarget of chatList) {
            if (!chatTarget.webSocketDebuggerUrl) continue;
            try {
              const chatState = await syncSingleTarget(chatTarget, {
                ideRouteOverride: chatTarget.cascadeId || target.ideRouteCascadeId,
                ideRouteResolved: true,
                isIdeChatFrame: true,
                effectiveMountMode: 'composer',
              });
              if (chatState.alive && chatState.visible && chatState.dockKind === 'composer') {
                chatComposerActive = true;
              }
            } catch {
              // 单个聊天子视图异常不阻断主窗口兜底
            }
          }
          if (chatComposerActive) {
            if (target.isVsCodeHost) {
              hasActiveVsCodeAttachment = true;
            }
            // 聊天输入框已挂载胶囊时，卸载顶栏避免重复
            await disposeSingleTarget(target.webSocketDebuggerUrl);
          } else if (target.isVsCodeHost) {
            // VS Code 处于输入框模式且扩展聊天未打开时：
            // 若当前本地工作区存在本机 `agy` CLI 会话，自动以顶栏模式挂载并锁定该 CLI 会话；
            // 未命中时保持顶栏卸载，不污染普通 VS Code 窗口。
            const cliFallbackCid = resolveLocalCliWorkspaceRouteForTarget(target);
            if (cliFallbackCid) {
              const syncedState = await syncSingleTarget(
                { ...target, forceTopbarMode: true, endpointId: LOCAL_ENDPOINT_ID },
                {
                  ideRouteOverride: cliFallbackCid,
                  ideRouteResolved: true,
                  effectiveMountMode: 'dual',
                }
              );
              if (syncedState?.alive) {
                hasActiveVsCodeAttachment = true;
              }
            } else {
              await disposeSingleTarget(target.webSocketDebuggerUrl);
            }
          } else {
            if (chatList.length > 0) keptAnyRouteWatcher = true;
            const routeState = await resolveIdeWorkbenchRouteState(target);
            await syncSingleTarget(target, {
              ideRouteOverride: routeState.routeId,
              ideRouteResolved: routeState.resolved,
              effectiveMountMode: targetMountMode,
            });
          }
          continue;
        }

        if (
          hasSplitComposerZones &&
          targetMountMode === 'dual' &&
          target.isIdeWorkbench &&
          !target.isVsCodeHost
        ) {
          const chatList = Array.isArray(target.ideChatTargets) ? target.ideChatTargets : [];
          for (const chatTarget of chatList) {
            if (!chatTarget.webSocketDebuggerUrl) continue;
            try {
              await syncSingleTarget(chatTarget, {
                ideRouteOverride: chatTarget.cascadeId || target.ideRouteCascadeId,
                ideRouteResolved: true,
                isIdeChatFrame: true,
                effectiveMountMode: 'composer',
              });
            } catch {
              // 单个聊天子视图异常不阻断主窗口顶栏同步
            }
          }
        }

        if (
          target.isIdeWorkbench &&
          Array.isArray(target.ideChatTargets) &&
          target.ideChatTargets.length > 0
        ) {
          keptAnyRouteWatcher = true;
        }
        const routeState = target.isIdeWorkbench
          ? await resolveIdeWorkbenchRouteState(target)
          : { resolved: false, routeId: '' };
        let overlayTarget = target;
        if (target.isVsCodeHost && !target.isRemoteEndpoint && !routeState.fromLocalCliWorkspace) {
          const chat = target.ideChatTargets?.find(
            (ct) => routeState.chatWsUrl && ct.webSocketDebuggerUrl === routeState.chatWsUrl
          ) || pickPrimaryIdeChatTarget(target);
          if (chat?.endpointId) overlayTarget = { ...target, endpointId: chat.endpointId };
        }
        const syncedState = await syncSingleTarget(overlayTarget, {
          ideRouteOverride: routeState.routeId,
          ideRouteResolved: routeState.resolved,
          effectiveMountMode: targetMountMode,
        });
        if (target.isVsCodeHost && syncedState?.alive) {
          hasActiveVsCodeAttachment = true;
        }
      } catch {
        // 单个窗口注入异常不阻断其他窗口
      }
    }
    if (!keptAnyRouteWatcher) {
      attachmentState.hadRouteWatchers = false;
    }
    if (attachmentState.activeOverlayWsUrls instanceof Set) {
      for (const ws of Array.from(attachmentState.activeOverlayWsUrls)) {
        if (!seenAliveWsUrls.has(ws)) attachmentState.activeOverlayWsUrls.delete(ws);
      }
    }


      return { injected, aliveCount, relayedRpcCount, sawCdpTransport, sawVisibleCdpTransport, hasActiveVsCodeAttachment };
    }
    return { syncTargets };

}
