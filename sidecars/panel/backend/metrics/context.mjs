/** @fileoverview 上下文构成与来源明细；纯计算，不持有业务状态。 */

import {
  estimateUtf8Tokens,
} from './measurement.mjs';

/**
 * 根据系统提示词分块（Prompt Section）的名称或标题将其归类到具体的上下文子桶。
 *
 * @param {unknown} name 分块名称或标题
 * @returns {'skills' | 'userRules' | 'mcpTools' | 'systemPrompt'} 归属的上下文分类键名
 */
function classifyPromptSection(name, type = '') {
  const key = String(name || type || '')
    .trim()
    .toLowerCase()
    .replace(/^token_type_/, '')
    .replace(/[\s-]+/g, '_');
  if (key === 'skills' || key === 'skill') {
    return 'skills';
  }
  if (
    key === 'user_rules' ||
    key === 'user_rule' ||
    key === 'rules' ||
    key === 'rule'
  ) {
    return 'userRules';
  }
  if (
    key === 'mcp_servers' ||
    key === 'mcp_tools' ||
    key === 'mcp' ||
    key.startsWith('mcp_')
  ) {
    return 'mcpTools';
  }
  return 'systemPrompt';
}

/**
 * 判断某个工具项是否属于 MCP（Model Context Protocol）扩展工具或资源调用工具。
 *
 * @param {unknown} name 工具名称
 * @param {unknown} [source=''] 工具来源标识
 * @param {unknown} [type=''] 工具类型标识
 * @returns {boolean} 是否归属于 MCP 工具分类
 */
export function isMcpToolItem(name, source = '', type = '') {
  const n = String(name || '').trim().toLowerCase();
  const src = String(source || '').toUpperCase();
  const t = String(type || '').toUpperCase();
  return (
    src.includes('MCP') ||
    t.includes('MCP') ||
    n.startsWith('mcp_') ||
    n.startsWith('mcp-') ||
    n === 'call_mcp_tool' ||
    n === 'list_mcp_resources' ||
    n === 'read_mcp_resource'
  );
}

/**
 * 识别 `TOKEN_TYPE_CHAT_MESSAGES` 子项（如 `"391: CHECKPOINT"`、`"404: GENERIC"`）所属的对话细分类型。
 *
 * @param {object} child
 * @returns {'checkpoint'|'assistant'|'subagent'|'userInput'|'toolResults'}
 */
function classifyChatMessageChild(child) {
  const rawName = String(child?.name || child?.type || '').trim().toUpperCase();
  const stepType = rawName.replace(/^\d+:\s*/, '');
  if (stepType.includes('CHECKPOINT') || stepType.includes('SUMMARY')) {
    return 'checkpoint';
  }
  if (
    stepType.includes('PLANNER_RESPONSE') ||
    stepType.includes('ASSISTANT') ||
    stepType.includes('MODEL')
  ) {
    return 'assistant';
  }
  if (stepType.includes('SYSTEM_MESSAGE') || stepType.includes('SUBAGENT')) {
    return 'subagent';
  }
  if (stepType.includes('USER_INPUT') || stepType === 'USER') {
    return 'userInput';
  }
  // GENERIC, VIEW_FILE, RUN_COMMAND, CODE_ACTION 等均为工具调用返回结果
  return 'toolResults';
}

/**
 * 根据 `messagePrompts` 条目的来源与内容特征将其归类到对话上下文的 5 个细分通道。
 *
 * @param {object} m
 * @returns {'toolResults'|'checkpoint'|'subagent'|'assistant'|'userInput'}
 */
function classifyMessagePrompt(m) {
  const text = String(m?.prompt ?? m?.content ?? '');
  const src = String(m?.source || '').toUpperCase();
  if (src.includes('TOOL')) {
    return 'toolResults';
  }
  if (text.startsWith('<CONTEXT_SUMMARY>')) {
    return 'checkpoint';
  }
  if (text.includes('<SYSTEM_MESSAGE>')) {
    return 'subagent';
  }
  if (src.includes('SYSTEM') || src.includes('ASSISTANT') || src.includes('MODEL')) {
    return 'assistant';
  }
  return 'userInput';
}

const CTX_DETAIL_MAX_ITEMS = 64;

const CTX_DETAIL_MAX_NAME_LEN = 72;

const CTX_DETAIL_MAX_SUBITEMS = 12;

function normalizeCtxDetailName(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > CTX_DETAIL_MAX_NAME_LEN ? `${s.slice(0, CTX_DETAIL_MAX_NAME_LEN - 1)}…` : s;
}

function classifyCtxPathScope(rawPath) {
  const norm = String(rawPath || '').replace(/\\/g, '/').trim();
  if (!norm) return { scope: '', pluginName: '', fileName: '' };
  const lower = norm.toLowerCase();
  const segments = norm.split('/').filter(Boolean);
  const fileName = segments.length > 0 ? segments[segments.length - 1] : norm;
  if (lower.includes('/builtin/skills/') || lower.includes('/antigravity/builtin/')) {
    return { scope: 'builtin', pluginName: '', fileName };
  }
  const pluginMatch = norm.match(/\/plugins\/([^/]+)\//i);
  if (pluginMatch && pluginMatch[1]) {
    return { scope: 'plugin', pluginName: pluginMatch[1].trim(), fileName };
  }
  if (
    lower.includes('/.gemini/config/skills/') ||
    lower.includes('/.gemini/config/rules/') ||
    lower.includes('/.gemini/antigravity/skills/') ||
    lower.includes('/.gemini/antigravity/rules/')
  ) {
    return { scope: 'global', pluginName: '', fileName };
  }
  if (
    lower.includes('/.agents/') ||
    lower.includes('/.claude/') ||
    lower.includes('/.cursor/') ||
    lower.includes('/.windsurf/') ||
    lower.includes('/.gemini/rules/')
  ) {
    return { scope: 'workspace', pluginName: '', fileName };
  }
  return { scope: 'custom', pluginName: '', fileName };
}

function finalizeCtxDetailList(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const list = rawItems
    .filter((item) => item && item.name)
    .sort((a, b) => (Number(b.tokens) || 0) - (Number(a.tokens) || 0) || a.name.localeCompare(b.name))
    .slice(0, CTX_DETAIL_MAX_ITEMS);
  return list;
}

function parseSkillsPromptDetails(promptSections, skillsTokens) {
  const skillSections = promptSections.filter(
    (s) => classifyPromptSection(s?.title ?? s?.name, s?.tokenType) === 'skills'
  );
  if (skillSections.length === 0) return [];
  const fullText = skillSections.map((s) => String(s?.content ?? s?.text ?? '')).join('\n');
  if (!fullText.trim()) return [];

  const totalBytes = Math.max(1, Buffer.byteLength(fullText, 'utf8'));
  const lines = fullText.split(/\r?\n/);
  const byName = new Map();
  let curEntry = null;
  let inList = !/available skills\s*:/i.test(fullText);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^<\/?skills>$/i.test(trimmed)) {
      curEntry = null;
      continue;
    }
    if (/^available skills\s*:/i.test(trimmed)) {
      inList = true;
      curEntry = null;
      continue;
    }
    if (!inList) continue;

    const mWithPath = /^\s*-\s+([^\s(:][^(:]*?)\s*\(([^)]+)\)\s*:(.*)$/.exec(rawLine);
    const mPlain = !mWithPath ? /^\s*-\s+([^:\r\n]{1,72})\s*:(.*)$/.exec(rawLine) : null;
    if (mWithPath || mPlain) {
      const name = normalizeCtxDetailName((mWithPath || mPlain)[1]);
      if (!name) {
        curEntry = null;
        continue;
      }
      const pathStr = mWithPath ? mWithPath[2].trim() : '';
      const info = classifyCtxPathScope(pathStr);
      const lineBytes = Buffer.byteLength(rawLine, 'utf8') + 1;
      const existing = byName.get(name);
      if (existing) {
        existing.bytes += lineBytes;
        curEntry = existing;
      } else {
        curEntry = {
          name,
          bytes: lineBytes,
          scope: info.scope,
          ...(info.pluginName ? { pluginName: normalizeCtxDetailName(info.pluginName) } : {}),
        };
        byName.set(name, curEntry);
      }
    } else if (curEntry && !/^\s*-\s+/.test(rawLine)) {
      curEntry.bytes += Buffer.byteLength(rawLine, 'utf8') + 1;
    }
  }

  if (byName.size === 0) return [];
  const entries = Array.from(byName.values());
  const weightSum = entries.reduce((sum, item) => sum + item.bytes, 0);
  const denom = Math.max(totalBytes, weightSum, 1);
  return finalizeCtxDetailList(
    entries.map((item) => {
      const tokens =
        skillsTokens > 0
          ? Math.max(1, Math.round((item.bytes / denom) * skillsTokens))
          : Math.max(1, Math.ceil(item.bytes / 3));
      return {
        name: item.name,
        tokens,
        ...(item.scope ? { scope: item.scope } : {}),
        ...(item.pluginName ? { pluginName: item.pluginName } : {}),
      };
    })
  );
}

function parseUserRulesPromptDetails(promptSections, groups, userRulesTokens) {
  const ruleSections = promptSections.filter(
    (s) => classifyPromptSection(s?.title ?? s?.name, s?.tokenType) === 'userRules'
  );
  const byKey = new Map();
  let totalBytes = 0;

  for (const sec of ruleSections) {
    const content = String(sec?.content ?? sec?.text ?? '');
    if (!content.trim()) continue;
    totalBytes += Buffer.byteLength(content, 'utf8');
    let cursor = 0;
    let foundRuleTag = false;
    while (cursor < content.length) {
      const openStart = content.indexOf('<RULE[', cursor);
      if (openStart < 0) break;
      const openEnd = content.indexOf(']>', openStart + 6);
      if (openEnd < 0) break;
      const ruleId = content.slice(openStart + 6, openEnd).trim();
      const closeTag = `</RULE[${ruleId}]>`;
      const closeStart = content.indexOf(closeTag, openEnd + 2);
      const blockEnd = closeStart >= 0 ? closeStart + closeTag.length : content.length;
      cursor = blockEnd;
      if (!ruleId) continue;
      foundRuleTag = true;

      const blockBytes = Math.max(1, Buffer.byteLength(content.slice(openStart, blockEnd), 'utf8'));
      let name = '';
      let scope = '';
      let pluginName = '';
      if (ruleId.toLowerCase() === 'user_global') {
        name = 'user_global';
        scope = 'global';
      } else {
        const info = classifyCtxPathScope(ruleId);
        scope = info.scope;
        pluginName = info.pluginName;
        name = normalizeCtxDetailName(
          info.scope === 'plugin' && info.pluginName && info.fileName
            ? `${info.pluginName}/${info.fileName}`
            : info.fileName || ruleId
        );
      }
      const key = `${scope}:${name}`;
      const prev = byKey.get(key);
      if (prev) {
        prev.bytes += blockBytes;
      } else {
        byKey.set(key, {
          name,
          bytes: blockBytes,
          ...(scope ? { scope } : {}),
          ...(pluginName ? { pluginName: normalizeCtxDetailName(pluginName) } : {}),
        });
      }
    }
    if (!foundRuleTag) {
      const secTitle = normalizeCtxDetailName(sec?.title ?? sec?.name);
      const lowerTitle = secTitle.toLowerCase();
      if (secTitle && lowerTitle !== 'user_rules' && lowerTitle !== 'rules') {
        const bytes = Math.max(1, Buffer.byteLength(content, 'utf8'));
        const prev = byKey.get(secTitle);
        if (prev) prev.bytes += bytes;
        else byKey.set(secTitle, { name: secTitle, bytes });
      }
    }
  }

  if (byKey.size === 0 && Array.isArray(groups)) {
    const exactItems = [];
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      if (
        gType === 'TOKEN_TYPE_RULES' ||
        gType === 'TOKEN_TYPE_USER_RULES' ||
        gName === 'rules' ||
        gName === 'user rules' ||
        gName === 'user_rules'
      ) {
        const children = Array.isArray(g?.children) ? g.children : [];
        for (const c of children) {
          const cName = normalizeCtxDetailName(c?.name ?? c?.title);
          const lower = cName.toLowerCase();
          const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
          if (cName && tok > 0 && lower !== 'user_rules' && lower !== 'rules') {
            exactItems.push({ name: cName, tokens: tok, exact: true });
          }
        }
      }
    }
    return finalizeCtxDetailList(exactItems);
  }

  if (byKey.size === 0) return [];
  const entries = Array.from(byKey.values());
  const weightSum = entries.reduce((sum, item) => sum + item.bytes, 0);
  const denom = Math.max(totalBytes, weightSum, 1);
  return finalizeCtxDetailList(
    entries.map((item) => {
      const tokens =
        userRulesTokens > 0
          ? Math.max(1, Math.round((item.bytes / denom) * userRulesTokens))
          : Math.max(1, Math.ceil(item.bytes / 3));
      return {
        name: item.name,
        tokens,
        ...(item.scope ? { scope: item.scope } : {}),
        ...(item.pluginName ? { pluginName: item.pluginName } : {}),
      };
    })
  );
}

function parseMcpPromptDetails(promptSections, tools, groups, mcpToolsTokens) {
  const servers = new Map();
  const ensureServer = (rawName) => {
    const name = normalizeCtxDetailName(rawName);
    if (!name || /^<[^>]+>$/.test(name)) return null;
    let entry = servers.get(name);
    if (!entry) {
      entry = { name, bytes: 0, exactTokens: 0, toolNames: new Set() };
      servers.set(name, entry);
    }
    return entry;
  };

  let promptTotalBytes = 0;
  const mcpSections = promptSections.filter(
    (s) => classifyPromptSection(s?.title ?? s?.name, s?.tokenType) === 'mcpTools'
  );
  for (const sec of mcpSections) {
    const rawContent = String(sec?.content ?? sec?.text ?? '');
    if (!rawContent.trim()) continue;
    promptTotalBytes += Buffer.byteLength(rawContent, 'utf8');
    // 剔除格式示例代码块（如 ```\n# <serverName>\nEager:\n<toolName>\n```），避免误识别示例占位符
    const stripped = rawContent.replace(/```[\s\S]*?```/g, '');
    const lines = stripped.split(/\r?\n/);
    let curServer = null;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || /^<\/?mcp_servers>$/i.test(trimmed)) continue;
      const headMatch = /^#\s+(.+?)\s*$/.exec(trimmed);
      if (headMatch) {
        curServer = ensureServer(headMatch[1]);
        if (curServer) curServer.bytes += Buffer.byteLength(rawLine, 'utf8') + 1;
        continue;
      }
      if (!curServer) continue;
      if (/^(?:eager|lazy)\s*:$/i.test(trimmed)) {
        curServer.bytes += Buffer.byteLength(rawLine, 'utf8') + 1;
        continue;
      }
      const toolName = normalizeCtxDetailName(trimmed.replace(/^-\s+/, ''));
      if (toolName && !/^<[^>]+>$/.test(toolName)) {
        curServer.toolNames.add(toolName);
        curServer.bytes += Buffer.byteLength(rawLine, 'utf8') + 1;
      }
    }
  }

  const exactToolTokens = new Map();
  if (Array.isArray(groups)) {
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      const isToolsOrMcp =
        gType === 'TOKEN_TYPE_TOOLS' ||
        gType === 'TOKEN_TYPE_MCP_TOOLS' ||
        gName === 'tools' ||
        gType.includes('MCP');
      if (!isToolsOrMcp) continue;
      const children = Array.isArray(g?.children) ? g.children : [];
      for (const c of children) {
        const cName = String(c?.name || '').trim();
        const cLower = cName.toLowerCase();
        if (!cName || cLower === 'mcp_servers' || cLower === 'mcp_tools') continue;
        if (isMcpToolItem(cName, c?.source || g?.source, c?.type || g?.type)) {
          const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
          if (tok > 0) exactToolTokens.set(cName, (exactToolTokens.get(cName) || 0) + tok);
        }
      }
    }
  }

  const matchedToolNames = new Set();
  for (const t of tools) {
    const tName = String(t?.name || '').trim();
    const srvName = String(t?.serverName || '').trim();
    const isMcp = Boolean(srvName) || isMcpToolItem(tName, t?.source, t?.type);
    if (!isMcp || !tName) continue;
    const entry = ensureServer(srvName || tName);
    if (!entry) continue;
    entry.toolNames.add(normalizeCtxDetailName(tName));
    matchedToolNames.add(tName);
    const exactTok = exactToolTokens.get(tName) || 0;
    if (exactTok > 0) {
      entry.exactTokens += exactTok;
    } else {
      const rawText = `${tName}${t?.description || ''}${t?.jsonSchemaString || ''}`;
      entry.bytes += Buffer.byteLength(rawText, 'utf8');
    }
  }

  for (const [toolName, tok] of exactToolTokens.entries()) {
    if (matchedToolNames.has(toolName)) continue;
    const entry = ensureServer(toolName);
    if (entry) entry.exactTokens += tok;
  }

  if (servers.size === 0) return [];
  const list = Array.from(servers.values());
  const totalExact = list.reduce((sum, s) => sum + s.exactTokens, 0);
  const remainingTokens = Math.max(0, mcpToolsTokens - totalExact);
  const byteSum = list.reduce((sum, s) => sum + s.bytes, 0);
  const byteDenom = Math.max(promptTotalBytes, byteSum, 1);

  return finalizeCtxDetailList(
    list.map((s) => {
      const estFromBytes =
        remainingTokens > 0 && s.bytes > 0
          ? Math.max(1, Math.round((s.bytes / byteDenom) * remainingTokens))
          : 0;
      const tokens = s.exactTokens > 0 ? s.exactTokens + estFromBytes : estFromBytes;
      const toolList = Array.from(s.toolNames);
      return {
        name: s.name,
        tokens,
        ...(s.exactTokens > 0 && estFromBytes === 0 ? { exact: true } : {}),
        ...(toolList.length > 0
          ? {
              toolCount: toolList.length,
              subItems: toolList.slice(0, CTX_DETAIL_MAX_SUBITEMS),
            }
          : {}),
      };
    })
  );
}

function parseSystemToolsDetails(groups, tools) {
  const byName = new Map();
  let usedOfficial = false;
  if (Array.isArray(groups)) {
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      if (gType !== 'TOKEN_TYPE_TOOLS' && gName !== 'tools') continue;
      const children = Array.isArray(g?.children) ? g.children : [];
      for (const c of children) {
        const name = normalizeCtxDetailName(c?.name ?? c?.title);
        if (!name || isMcpToolItem(name, c?.source || g?.source, c?.type || g?.type)) continue;
        const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
        if (tok <= 0) continue;
        usedOfficial = true;
        byName.set(name, (byName.get(name) || 0) + tok);
      }
    }
  }
  if (!usedOfficial && Array.isArray(tools) && tools.length > 0) {
    for (const t of tools) {
      const name = normalizeCtxDetailName(t?.name);
      if (!name || t?.serverName || isMcpToolItem(name, t?.source, t?.type)) continue;
      const rawText = `${t?.name || ''}${t?.description || ''}${t?.jsonSchemaString || ''}`;
      const tok =
        Number.isFinite(Number(t?.numTokens)) && Number(t?.numTokens) > 0
          ? Math.round(Number(t.numTokens))
          : estimateUtf8Tokens(rawText);
      if (tok <= 0) continue;
      byName.set(name, (byName.get(name) || 0) + tok);
    }
  }
  if (byName.size === 0) return [];
  return finalizeCtxDetailList(
    Array.from(byName.entries()).map(([name, tokens]) => ({
      name,
      tokens,
      ...(usedOfficial ? { exact: true } : {}),
    }))
  );
}

function parseSystemPromptDetails(groups, promptSections) {
  const byName = new Map();
  let usedOfficial = false;
  if (Array.isArray(groups)) {
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      const gTokens = Math.max(0, Math.round(Number(g?.numTokens || 0)));
      const children = Array.isArray(g?.children) ? g.children : [];
      if (gType === 'TOKEN_TYPE_SYSTEM_PROMPT' || gName === 'system prompt') {
        for (const c of children) {
          const name = normalizeCtxDetailName(c?.name ?? c?.title);
          if (!name || classifyPromptSection(name, c?.type) !== 'systemPrompt') continue;
          const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
          if (tok <= 0) continue;
          usedOfficial = true;
          byName.set(name, (byName.get(name) || 0) + tok);
        }
      } else if (
        gType === 'TOKEN_TYPE_SUBAGENTS' ||
        gType === 'TOKEN_TYPE_PLUGINS' ||
        gName === 'subagents' ||
        gName === 'plugins' ||
        gName === 'featured plugins' ||
        gName === 'featured_plugins'
      ) {
        if (children.length > 0) {
          for (const c of children) {
            const name = normalizeCtxDetailName(c?.name ?? c?.title);
            const tok = Math.max(0, Math.round(Number(c?.numTokens || 0)));
            if (!name || tok <= 0) continue;
            usedOfficial = true;
            byName.set(name, (byName.get(name) || 0) + tok);
          }
        } else if (gTokens > 0) {
          const name = normalizeCtxDetailName(g?.name || gType.replace(/^TOKEN_TYPE_/i, '').toLowerCase());
          if (name) {
            usedOfficial = true;
            byName.set(name, (byName.get(name) || 0) + gTokens);
          }
        }
      }
    }
  }
  if (!usedOfficial && Array.isArray(promptSections) && promptSections.length > 0) {
    for (const s of promptSections) {
      if (classifyPromptSection(s?.title ?? s?.name, s?.tokenType) !== 'systemPrompt') continue;
      const name = normalizeCtxDetailName(s?.title ?? s?.name);
      const tok =
        Number.isFinite(Number(s?.numTokens)) && Number(s?.numTokens) > 0
          ? Math.round(Number(s.numTokens))
          : estimateUtf8Tokens(s?.content ?? s?.text ?? '');
      if (!name || tok <= 0) continue;
      byName.set(name, (byName.get(name) || 0) + tok);
    }
  }
  if (byName.size === 0) return [];
  return finalizeCtxDetailList(
    Array.from(byName.entries()).map(([name, tokens]) => ({
      name,
      tokens,
      ...(usedOfficial ? { exact: true } : {}),
    }))
  );
}

function extractContextChannelDetails({
  groups,
  promptSections,
  tools,
  skillsTokens,
  userRulesTokens,
  mcpToolsTokens,
}) {
  const details = {};
  const skills = parseSkillsPromptDetails(promptSections, skillsTokens);
  if (skills.length > 0) details.skills = skills;
  const userRules = parseUserRulesPromptDetails(promptSections, groups, userRulesTokens);
  if (userRules.length > 0) details.userRules = userRules;
  const mcpTools = parseMcpPromptDetails(promptSections, tools, groups, mcpToolsTokens);
  if (mcpTools.length > 0) details.mcpTools = mcpTools;
  const systemTools = parseSystemToolsDetails(groups, tools);
  if (systemTools.length > 0) details.systemTools = systemTools;
  const systemPrompt = parseSystemPromptDetails(groups, promptSections);
  if (systemPrompt.length > 0) details.systemPrompt = systemPrompt;
  return Object.keys(details).length > 0 ? details : null;
}

/**
 * 从 `chatModel` 元数据中提取并拆解 10 大上下文 Token 构成分类：
 * - `systemPromptTokens`：核心系统提示词
 * - `userRulesTokens`：用户自定义全局/工作区规则
 * - `skillsTokens`：已注入的 Skills 指令说明
 * - `systemToolsTokens`：内置系统工具定义
 * - `mcpToolsTokens`：MCP 外部服务器工具与资源定义
 * - `checkpointTokens`：上下文压缩摘要（Checkpoint）
 * - `userInputTokens`：用户输入消息
 * - `assistantTokens`：主代理回复与思考
 * - `subagentTokens`：子代理汇报消息
 * - `toolResultsTokens`：工具执行返回结果
 *
 * @param {object} chat `generatorMetadata.chatModel` 对象
 * @returns {boolean} 是否包含可供上下文拆解消费的原始字段
 */
export function hasContextBreakdownInput(chat) {
  if (!chat || typeof chat !== 'object') {
    return false;
  }
  const tb = chat?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown;
  return Boolean(
    (Array.isArray(tb?.groups) && tb.groups.length > 0) ||
      (Array.isArray(chat?.promptSections) && chat.promptSections.length > 0) ||
      (Array.isArray(chat?.tools) && chat.tools.length > 0) ||
      (Array.isArray(chat?.messagePrompts) && chat.messagePrompts.length > 0)
  );
}

/**
 * @param {object} chat `generatorMetadata.chatModel` 对象
 * @returns {object | null} 上下文 Token 构成明细，无任何可用元数据时返回 null
 */
export function extractContextBreakdown(chat) {
  if (!chat || typeof chat !== 'object') {
    return null;
  }
  const tb = chat?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown;
  const groups = Array.isArray(tb?.groups) ? tb.groups : [];
  const promptSections = Array.isArray(chat?.promptSections)
    ? chat.promptSections
    : [];
  const tools = Array.isArray(chat?.tools) ? chat.tools : [];
  const messagePrompts = Array.isArray(chat?.messagePrompts)
    ? chat.messagePrompts
    : [];

  if (
    !groups.length &&
    !promptSections.length &&
    !tools.length &&
    !messagePrompts.length
  ) {
    return null;
  }

  let userInputTokens = 0;
  let assistantTokens = 0;
  let toolResultsTokens = 0;
  let subagentTokens = 0;
  let checkpointTokens = 0;
  let systemToolsTokens = 0;
  let mcpToolsTokens = 0;
  let skillsTokens = 0;
  let systemPromptTokens = 0;
  let userRulesTokens = 0;

  let hasPromptGroup = false;
  let hasToolsGroup = false;
  let hasMessagesGroup = false;

  function collectNativeContextGroups() {
    // 第一阶段：从原生 tokenBreakdown.groups 树状结构中提取并拆分 10 大上下文分类
    for (const g of groups) {
      const gType = String(g?.type || '').toUpperCase();
      const gName = String(g?.name || '').trim().toLowerCase();
      const gSource = String(g?.source || '').toUpperCase();
      const gTokens = Math.max(0, Number(g?.numTokens || 0));
      const children = Array.isArray(g?.children) ? g.children : [];

      if (gType === 'TOKEN_TYPE_SYSTEM_PROMPT' || gName === 'system prompt') {
        hasPromptGroup = true;
        if (children.length > 0) {
          let childSum = 0;
          for (const c of children) {
            const tok = Math.max(0, Number(c?.numTokens || 0));
            childSum += tok;
            const bucket = classifyPromptSection(c?.name ?? c?.title, c?.type);
            if (bucket === 'skills') {
              skillsTokens += tok;
            } else if (bucket === 'userRules') {
              userRulesTokens += tok;
            } else if (bucket === 'mcpTools') {
              mcpToolsTokens += tok;
            } else {
              systemPromptTokens += tok;
            }
          }
          if (gTokens > childSum) {
            systemPromptTokens += gTokens - childSum;
          }
        } else {
          systemPromptTokens += gTokens;
        }
      } else if (
        gType === 'TOKEN_TYPE_SKILLS' ||
        gName === 'skills' ||
        gName === 'skill'
      ) {
        hasPromptGroup = true;
        skillsTokens += gTokens;
      } else if (
        gType === 'TOKEN_TYPE_RULES' ||
        gType === 'TOKEN_TYPE_USER_RULES' ||
        gName === 'rules' ||
        gName === 'user rules' ||
        gName === 'user_rules'
      ) {
        hasPromptGroup = true;
        userRulesTokens += gTokens;
      } else if (
        gType === 'TOKEN_TYPE_SUBAGENTS' ||
        gType === 'TOKEN_TYPE_PLUGINS' ||
        gName === 'subagents' ||
        gName === 'plugins' ||
        gName === 'featured plugins' ||
        gName === 'featured_plugins'
      ) {
        hasPromptGroup = true;
        systemPromptTokens += gTokens;
      } else if (
        gType === 'TOKEN_TYPE_TOOLS' ||
        gName === 'tools' ||
        gType.includes('MCP') ||
        gSource.includes('MCP')
      ) {
        hasToolsGroup = true;
        if (children.length > 0) {
          let childSum = 0;
          for (const c of children) {
            const tok = Math.max(0, Number(c?.numTokens || 0));
            childSum += tok;
            if (
              isMcpToolItem(c?.name, c?.source || g?.source, c?.type || g?.type)
            ) {
              mcpToolsTokens += tok;
            } else {
              systemToolsTokens += tok;
            }
          }
          if (gTokens > childSum) {
            if (isMcpToolItem(g?.name, g?.source, g?.type)) {
              mcpToolsTokens += gTokens - childSum;
            } else {
              systemToolsTokens += gTokens - childSum;
            }
          }
        } else if (isMcpToolItem(g?.name, g?.source, g?.type)) {
          mcpToolsTokens += gTokens;
        } else {
          systemToolsTokens += gTokens;
        }
      } else if (
        gType === 'TOKEN_TYPE_CHAT_MESSAGES' ||
        gName === 'chat messages' ||
        gName === 'messages'
      ) {
        hasMessagesGroup = true;
        if (children.length > 0) {
          let childSum = 0;
          for (const c of children) {
            const tok = Math.max(0, Number(c?.numTokens || 0));
            childSum += tok;
            const msgBucket = classifyChatMessageChild(c);
            if (msgBucket === 'checkpoint') {
              checkpointTokens += tok;
            } else if (msgBucket === 'assistant') {
              assistantTokens += tok;
            } else if (msgBucket === 'subagent') {
              subagentTokens += tok;
            } else if (msgBucket === 'userInput') {
              userInputTokens += tok;
            } else {
              toolResultsTokens += tok;
            }
          }
          if (gTokens > childSum) {
            userInputTokens += gTokens - childSum;
          }
        } else if (messagePrompts.length > 0) {
          const mpBuckets = {
            userInput: 0,
            assistant: 0,
            toolResults: 0,
            subagent: 0,
            checkpoint: 0,
          };
          let mpSum = 0;
          for (const m of messagePrompts) {
            const text = String(m?.prompt ?? m?.content ?? '');
            const tok =
              Number.isFinite(Number(m?.numTokens)) && Number(m?.numTokens) >= 0
                ? Number(m.numTokens)
                : estimateUtf8Tokens(text);
            const bucketKey = classifyMessagePrompt(m);
            mpBuckets[bucketKey] += tok;
            mpSum += tok;
          }
          if (gTokens > 0 && mpSum > 0) {
            const keys = ['userInput', 'assistant', 'toolResults', 'subagent', 'checkpoint'];
            const scaled = {};
            let assigned = 0;
            let largestKey = 'userInput';
            for (const k of keys) {
              if (mpBuckets[k] > mpBuckets[largestKey]) largestKey = k;
              scaled[k] = mpBuckets[k] > 0 ? Math.floor((mpBuckets[k] * gTokens) / mpSum) : 0;
              assigned += scaled[k];
            }
            scaled[largestKey] += Math.max(0, gTokens - assigned);
            userInputTokens += scaled.userInput;
            assistantTokens += scaled.assistant;
            toolResultsTokens += scaled.toolResults;
            subagentTokens += scaled.subagent;
            checkpointTokens += scaled.checkpoint;
          } else if (mpSum > 0) {
            userInputTokens += mpBuckets.userInput;
            assistantTokens += mpBuckets.assistant;
            toolResultsTokens += mpBuckets.toolResults;
            subagentTokens += mpBuckets.subagent;
            checkpointTokens += mpBuckets.checkpoint;
          } else if (gTokens > 0) {
            userInputTokens += gTokens;
          }
        } else if (gTokens > 0) {
          userInputTokens += gTokens;
        }
      } else if (gTokens > 0) {
        // 兜底接收未来新增的顶层提示词分组，确保 tokenBreakdown.groups 不丢任何分组
        hasPromptGroup = true;
        const fallbackBucket = classifyPromptSection(g?.name, g?.type);
        if (fallbackBucket === 'skills') {
          skillsTokens += gTokens;
        } else if (fallbackBucket === 'userRules') {
          userRulesTokens += gTokens;
        } else if (fallbackBucket === 'mcpTools') {
          mcpToolsTokens += gTokens;
        } else {
          systemPromptTokens += gTokens;
        }
      }
    }
  }
  collectNativeContextGroups();

  function collectSupplementalContextSources() {
    // 第二阶段（A）：当 groups 缺失系统提示词分组时，回退到 promptSections 按显式 token 或 UTF-8 字节数（byteLength / 3）估算
    if (!hasPromptGroup && promptSections.length > 0) {
      for (const s of promptSections) {
        const tok =
          Number.isFinite(Number(s?.numTokens)) && Number(s?.numTokens) >= 0
            ? Number(s.numTokens)
            : estimateUtf8Tokens(s?.content ?? s?.text ?? '');
        const bucket = classifyPromptSection(s?.title ?? s?.name);
        if (bucket === 'skills') {
          skillsTokens += tok;
        } else if (bucket === 'userRules') {
          userRulesTokens += tok;
        } else if (bucket === 'mcpTools') {
          mcpToolsTokens += tok;
        } else {
          systemPromptTokens += tok;
        }
      }
    }

    // 第二阶段（B）：当 groups 缺失工具分组时，回退到 tools 列表拼接名称、描述与 JSON Schema 估算
    if (!hasToolsGroup && tools.length > 0) {
      for (const t of tools) {
        const rawText = `${t?.name || ''}${t?.description || ''}${t?.jsonSchemaString || ''}`;
        const tok =
          Number.isFinite(Number(t?.numTokens)) && Number(t?.numTokens) >= 0
            ? Number(t.numTokens)
            : estimateUtf8Tokens(rawText);
        if (isMcpToolItem(t?.name, t?.source, t?.type)) {
          mcpToolsTokens += tok;
        } else {
          systemToolsTokens += tok;
        }
      }
    }

    // 第二阶段（C）：当 groups 缺失对话消息分组时，回退到 messagePrompts 列表按来源与内容特征分类估算
    if (!hasMessagesGroup && messagePrompts.length > 0) {
      for (const m of messagePrompts) {
        const text = String(m?.prompt ?? m?.content ?? '');
        const tok =
          Number.isFinite(Number(m?.numTokens)) && Number(m?.numTokens) >= 0
            ? Number(m.numTokens)
            : estimateUtf8Tokens(text);
        const bucketKey = classifyMessagePrompt(m);
        if (bucketKey === 'toolResults') {
          toolResultsTokens += tok;
        } else if (bucketKey === 'checkpoint') {
          checkpointTokens += tok;
        } else if (bucketKey === 'subagent') {
          subagentTokens += tok;
        } else if (bucketKey === 'assistant') {
          assistantTokens += tok;
        } else {
          userInputTokens += tok;
        }
      }
    }
  }
  collectSupplementalContextSources();

  const messagesTokens =
    userInputTokens +
    assistantTokens +
    toolResultsTokens +
    subagentTokens +
    checkpointTokens;

  const totalTokens =
    messagesTokens +
    systemToolsTokens +
    mcpToolsTokens +
    skillsTokens +
    systemPromptTokens +
    userRulesTokens;

  const details = extractContextChannelDetails({
    groups,
    promptSections,
    tools,
    skillsTokens,
    userRulesTokens,
    mcpToolsTokens,
  });

  return {
    messagesTokens,
    userInputTokens,
    assistantTokens,
    toolResultsTokens,
    subagentTokens,
    checkpointTokens,
    systemToolsTokens,
    mcpToolsTokens,
    skillsTokens,
    systemPromptTokens,
    userRulesTokens,
    totalTokens,
    ...(details ? { details } : {}),
  };
}
