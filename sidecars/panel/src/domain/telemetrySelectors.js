/**
 * @fileoverview Pure conversation, agent, context and metric selection from explicit telemetry inputs.
 */

import { normalizeContextAgentMode } from "../../shared/settings-normalization.mjs";

export function getDefaultCtxInspectorAgentId(settings) {
  return normalizeContextAgentMode(settings?.contextAgentMode) === 'auto' ? 'auto' : 'main';
}

/**
 * 计算顶栏挂载胶囊及悬停速览浮窗应使用的上下文代理目标：
 * - 当 `contextAgentMode === 'main'`（默认）时始终锁定 `'main'`，不被后台子代理或面板临时点选带偏；
 * - 当 `contextAgentMode === 'auto'` 时跟随面板当前 `ctxInspectorAgentId`（含手动点选 `主`）。
 *
 * @param {Record<string, any>|null|undefined} telemetry
 * @param {string} [ctxInspectorAgentId='auto']
 * @returns {string}
 */
export function resolveOverlayCtxInspectorAgentId(telemetry, ctxInspectorAgentId = 'auto') {
  if (normalizeContextAgentMode(telemetry?.settings?.contextAgentMode) === 'main') {
    return 'main';
  }
  return ctxInspectorAgentId || 'auto';
}
/**
 * 在遥测快照中解析宿主当前路由会话 ID（兼容顶层主会话 ID 与子代理/蜂群工蜂 ID）。
 *
 * @param {object|null|undefined} telemetry
 * @param {string} rawRouteId
 * @returns {{ rootConv: object|null, childAgent: object|null, isChildRoute: boolean } | null}
 */
export function resolveHostRouteMatch(telemetry, rawRouteId) {
  const routeLower = String(rawRouteId || '').trim().toLowerCase();
  if (!routeLower || !telemetry) return null;
  const convs = Array.isArray(telemetry.conversations) ? telemetry.conversations : [];
  const actConv = telemetry.activeConversation || null;

  const directRoot =
    convs.find((c) => String(c?.cascadeId || '').toLowerCase() === routeLower) ||
    (String(actConv?.cascadeId || '').toLowerCase() === routeLower ? actConv : null);
  if (directRoot) {
    return { rootConv: directRoot, childAgent: null, isChildRoute: false };
  }

  const activeChild = (actConv?.agents || []).find(
    (a) =>
      !a?.isMain &&
      (String(a?.cascadeId || '').toLowerCase() === routeLower ||
        String(a?.agentId || '').toLowerCase() === routeLower)
  );
  if (activeChild) {
    const parentInList = convs.find(
      (c) => String(c?.cascadeId || '').toLowerCase() === String(actConv?.cascadeId || '').toLowerCase()
    );
    return {
      rootConv: parentInList || actConv,
      childAgent: activeChild,
      isChildRoute: true,
    };
  }

  const memberParent = convs.find(
    (c) =>
      Array.isArray(c?.memberCascadeIds) &&
      c.memberCascadeIds.some((id) => String(id || '').toLowerCase() === routeLower)
  );
  if (memberParent) {
    return { rootConv: memberParent, childAgent: null, isChildRoute: true };
  }
  return null;
}

/**
 * 解析当前选中的主/子代理作用域视图数据与独立上下文窗口检视目标。
 * 同时在客户端按需组装主代理与全部汇总的 `recentSteps`，避免后端 JSON 载荷重复序列化 2-3 倍步骤列表。
 *
 * @param {object|null} telemetry
 * @param {string} [selectedAgentScope='all']
 * @param {string} [ctxInspectorAgentId='auto']
 * @param {boolean} [includeSteps=false] 是否组装调用明细所需的步骤列表
 */
const scopedStepProjectionMemo = new WeakMap();
let lastMergedMultiAgentSteps = null;

export function resolveScopedConversation(
  telemetry,
  selectedAgentScope = 'all',
  ctxInspectorAgentId = 'auto',
  includeSteps = false
) {
  const rawActive = telemetry?.activeConversation;
  const active = rawActive || {};
  const agents = Array.isArray(active.agents) && active.agents.length > 0 ? active.agents : [];
  const hasSubagents = Boolean(active.hasSubagents && agents.length > 1);
  const subagents = agents.filter((a) => !a.isMain);
  let mainAgent = agents.find((a) => a.isMain) || active;
  let aggregated = active.aggregated || active;
  let resolvedAgents = agents;

  if (includeSteps) {
    let cached = rawActive && typeof rawActive === 'object' ? scopedStepProjectionMemo.get(rawActive) : null;
    if (!cached) {
      let nextMain = mainAgent;
      let nextAgents = agents;
      if (!Array.isArray(mainAgent.recentSteps) && Array.isArray(active.recentSteps)) {
        nextMain = { ...mainAgent, recentSteps: active.recentSteps };
        if (agents.includes(mainAgent)) {
          nextAgents = agents.map((ag) => (ag === mainAgent ? nextMain : ag));
        }
      }
      let nextAgg = aggregated;
      if (hasSubagents && !Array.isArray(aggregated.recentSteps)) {
        const hasAnyRecentSteps =
          Array.isArray(active.recentSteps) ||
          nextAgents.some((ag) => Array.isArray(ag?.recentSteps));
        if (hasAnyRecentSteps) {
          const stepRefs = [];
          for (const ag of nextAgents) {
            stepRefs.push(ag.isMain ? ag.recentSteps || active.recentSteps || null : ag.recentSteps || null);
          }
          let combined = null;
          if (
            lastMergedMultiAgentSteps &&
            lastMergedMultiAgentSteps.refs.length === stepRefs.length &&
            lastMergedMultiAgentSteps.refs.every((r, i) => r === stepRefs[i] && (r ? r.length : 0) === lastMergedMultiAgentSteps.lens[i])
          ) {
            combined = lastMergedMultiAgentSteps.combined;
          } else {
            combined = [];
            for (let i = 0; i < stepRefs.length; i += 1) {
              const steps = stepRefs[i];
              if (!steps) continue;
              for (let j = 0; j < steps.length; j += 1) combined.push(steps[j]);
            }
            combined.sort(
              (a, b) =>
                (b.createdAtMs || 0) - (a.createdAtMs || 0) ||
                (b.agentIndex || 0) - (a.agentIndex || 0) ||
                (b.stepIndex || 0) - (a.stepIndex || 0)
            );
            lastMergedMultiAgentSteps = {
              refs: stepRefs,
              lens: stepRefs.map((r) => (r ? r.length : 0)),
              combined,
            };
          }
          nextAgg = { ...aggregated, recentSteps: combined };
        } else if (Array.isArray(active.sparklineSteps) && !Array.isArray(aggregated.sparklineSteps)) {
          nextAgg = { ...aggregated, sparklineSteps: active.sparklineSteps };
        }
      }
      cached = { mainAgent: nextMain, aggregated: nextAgg, agents: nextAgents };
      if (rawActive && typeof rawActive === 'object') {
        scopedStepProjectionMemo.set(rawActive, cached);
      }
    }
    mainAgent = cached.mainAgent;
    aggregated = cached.aggregated;
    resolvedAgents = cached.agents;
  }

  if (!hasSubagents) {
    const singleScoped =
      includeSteps && !Array.isArray(active.recentSteps) && Array.isArray(mainAgent.recentSteps)
        ? { ...active, recentSteps: mainAgent.recentSteps }
        : active;
    return {
      hasSubagents: false,
      effectiveScope: 'main',
      effectiveCtxScope: 'main',
      agents: resolvedAgents,
      subagents: [],
      mainAgent,
      aggregated,
      scopedConv: singleScoped,
      ctxAgent: mainAgent,
    };
  }

  const isValidSub = subagents.some((s) => s.agentId === selectedAgentScope);
  const effectiveScope =
    selectedAgentScope === 'main'
      ? 'main'
      : isValidSub
        ? selectedAgentScope
        : 'all';

  const scopedConv =
    effectiveScope === 'all'
      ? aggregated
      : resolvedAgents.find((a) => a.agentId === effectiveScope) || mainAgent;

  let ctxAgent = scopedConv;
  let effectiveCtxScope = effectiveScope;
  if (effectiveScope === 'all') {
    if (ctxInspectorAgentId && ctxInspectorAgentId !== 'auto') {
      const matched = resolvedAgents.find((a) => a.agentId === ctxInspectorAgentId);
      if (matched) {
        ctxAgent = matched;
        effectiveCtxScope = matched.agentId;
      } else {
        effectiveCtxScope = 'auto';
      }
    } else {
      effectiveCtxScope = 'auto';
    }
    if (effectiveCtxScope === 'auto') {
      ctxAgent =
        resolvedAgents.find((a) => !a.isSideQuestion && a.agentId === aggregated.activeAgentId) ||
        resolvedAgents.find((a) => !a.isSideQuestion && a.isRunning) ||
        mainAgent;
    }
  }

  return {
    hasSubagents: true,
    effectiveScope,
    effectiveCtxScope,
    agents: resolvedAgents,
    subagents,
    mainAgent,
    aggregated,
    scopedConv,
    ctxAgent,
  };
}
