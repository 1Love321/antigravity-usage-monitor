/** @fileoverview 窗口/iframe/Swarm/VS Code 目标识别、元数据探测与发现。 */

import { homedir } from 'node:os';
import { getAntigravityDevToolsPortPaths } from '../core/paths.mjs';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LOCAL_ENDPOINT_ID, detectVsCodeVariantFromUrl, isVsCodeHostUrl } from '../../shared/window-bridge-protocol.mjs';
import { parseIdeRemoteAuthority, parseIdeWslAuthority } from '../../shared/workspace-uri.mjs';
import { normalizeEnableRemoteSshTelemetry } from '../settings/schema.mjs';
import { resolveVsCodeDevToolsPortCandidates } from '../host/vscode-support.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { fetchLocalCdpJsonList, rememberAllowedDynamicOrigin } from './transports.mjs';

const CASCADE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function sanitizeRouteCascadeId(raw) {
  const id = String(raw || '').trim();
  return CASCADE_UUID_RE.test(id) ? id : '';
}

/**
 * 解析各操作系统下 Antigravity 2.0 与 Antigravity IDE 写入 `DevToolsActivePort` 的候选路径列表。
 * Linux 额外兼容全小写目录名、自定义 `XDG_CONFIG_HOME` 回退以及 Flatpak / Snap 一级容器配置目录。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [platform=process.platform]
 * @param {string} [homeDir=homedir()]
 * @param {{ readdirFn?: typeof readdirSync }|null} [fsOps=null]
 * @returns {string[]}
 */
export function resolveDevToolsPortCandidates(
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  fsOps = null
) {
  const explicitFile = String(env?.ANTIGRAVITY_DEVTOOLS_PORT_FILE || '').trim();
  if (explicitFile) {
    return [explicitFile];
  }
  const out = [];
  const seen = new Set();
  const pushUnique = (p) => {
    const clean = String(p || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  for (const candidate of getAntigravityDevToolsPortPaths({ env, platform, homeDir })) {
    pushUnique(candidate);
  }
  if (platform === 'win32' || platform === 'darwin') {
    return out;
  }

  const readdirFn = fsOps?.readdirFn || readdirSync;
  const flatpakRoot = join(homeDir, '.var', 'app');
  try {
    for (const rawEntry of readdirFn(flatpakRoot) || []) {
      const appId = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.name || '');
      if (!appId || !/antigravity/i.test(appId)) continue;
      pushUnique(join(flatpakRoot, appId, 'config', 'Antigravity', 'DevToolsActivePort'));
      pushUnique(join(flatpakRoot, appId, 'config', 'antigravity', 'DevToolsActivePort'));
      pushUnique(join(flatpakRoot, appId, 'config', 'Antigravity IDE', 'DevToolsActivePort'));
    }
  } catch {
    // 宿主机未安装 Flatpak 或目录不可读时静默忽略
  }

  const snapRoot = join(homeDir, 'snap');
  try {
    for (const rawEntry of readdirFn(snapRoot) || []) {
      const snapName = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.name || '');
      if (!snapName || !/antigravity/i.test(snapName)) continue;
      pushUnique(join(snapRoot, snapName, 'current', '.config', 'Antigravity', 'DevToolsActivePort'));
      pushUnique(join(snapRoot, snapName, 'current', '.config', 'antigravity', 'DevToolsActivePort'));
      pushUnique(
        join(snapRoot, snapName, 'current', '.config', 'Antigravity IDE', 'DevToolsActivePort')
      );
    }
  } catch {
    // 宿主机未安装 Snap 或目录不可读时静默忽略
  }

  return out;
}

/**
 * 从 `DevToolsActivePort` 文件文本首行提取合法的本地调试端口号。
 *
 * @param {string} rawText
 * @returns {number|null}
 */
export function parseDevToolsPortFile(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const firstLine = rawText.split(/\r?\n/)[0]?.trim() || '';
  if (!/^\d+$/.test(firstLine)) return null;
  const port = Number(firstLine);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

const IDE_WORKBENCH_URL_RE =
  /^vscode-file:\/\/vscode-app\/.+\/workbench(?:\.esm|-jetski-agent)?\.html(?:[?#]|$)/i;

/**
 * 判断 CDP `/json/list` 返回的目标是否为 Antigravity 2.0 或 Antigravity IDE 主窗口页面，
 * 严格排除 `vscode-webview://` 子视图、`sharedProcess.html`、DevTools 面板、非本机回环地址，
 * 还有未命中本机 Hub 端口且标题无 Antigravity/SSH 标识的普通明文 HTTP 页面（如内置预览视图）。
 *
 * @param {object} target
 * @param {{ localHubPorts?: Set<number>|null }} [options]
 * @returns {boolean}
 */
const LOOPBACK_WS_URL_RE = /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i;
const LOOPBACK_HTTPS_APP_URL_RE = /^https:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i;
const LOOPBACK_HTTP_APP_URL_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d+)(?:\/|$)/i;
const ANTIGRAVITY_HTTP_TITLE_RE = /(?:\bantigravity\b|\[SSH:\s*[^\]\r\n]+\])/i;
const SWARM_BOARD_TARGET_URL_RE = /^plugin:\/\/swarm--swarm_board-/i;

export function isAntigravityMainPageTarget(target, options = undefined) {
  if (!target || typeof target !== 'object' || target.type !== 'page') return false;
  const url = String(target.url || '').trim();
  const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
  if (!LOOPBACK_WS_URL_RE.test(wsUrl)) return false;
  if (IDE_WORKBENCH_URL_RE.test(url)) return true;
  if (String(target.parentId || '').trim() || /[?&]extension(?:View|Variant)=/i.test(url)) return false;
  if (LOOPBACK_HTTPS_APP_URL_RE.test(url)) return true;
  const httpMatch = LOOPBACK_HTTP_APP_URL_RE.exec(url);
  if (!httpMatch) return false;
  const urlPort = Number(httpMatch[2] || 0);
  const localHubPorts = options?.localHubPorts instanceof Set ? options.localHubPorts : null;
  return Boolean(
    (urlPort > 0 && localHubPorts?.has(urlPort)) ||
      ANTIGRAVITY_HTTP_TITLE_RE.test(String(target.title || '').trim())
  );
}

/**
 * 从 Antigravity IDE 内嵌扩展聊天 iframe 地址（如 `http://127.0.0.1:41362/c/<uuid>?extensionView=true`）
 * 中提取当前正在查看的会话 UUID。
 *
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function extractIdeExtensionCascadeId(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return '';
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(url)) {
    return '';
  }
  if (!/[?&]extension(?:View|Variant)=/i.test(url)) {
    return '';
  }
  const m = url.match(
    /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i
  );
  return m ? m[1] : '';
}

const ALLOWED_IDE_CHAT_EXTENSION_ID_RE = /(?:antigravity|codeium|jetski|gemini)/i;
export const LOOPBACK_HUB_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i;

function hasStrongIdeChatSignal(rawUrl, lsAddr = '') {
  const url = String(rawUrl || '').trim();
  if (!url) return false;
  if (/[?&]extension(?:View|Variant)=/i.test(url)) {
    return true;
  }
  const cleanLsAddr = String(lsAddr || '').trim().toLowerCase();
  if (cleanLsAddr) {
    try {
      const parsed = new URL(url);
      if (parsed.host.toLowerCase() === cleanLsAddr) {
        return true;
      }
    } catch {
      // 忽略非法 URL
    }
  }
  return false;
}

/**
 * 判断 CDP 目标是否为 Antigravity IDE 内嵌扩展聊天视图（OOPIF `iframe` / `webview`），
 * 严格限定本机回环地址并排除顶层 `page` 目标，校验 `extensionView`/`extensionVariant` 参数、`/c/<uuid>` 路由或已发现的 LS Hub 端口。
 *
 * @param {object} target
 * @param {string} [lsAddr='']
 * @returns {boolean}
 */
export function isIdeExtensionChatTarget(target, lsAddr = '') {
  if (!target || typeof target !== 'object') return false;
  if (isAntigravityMainPageTarget(target)) return false;
  const type = String(target.type || '').trim().toLowerCase();
  if (type !== 'iframe' && type !== 'webview') return false;
  const url = String(target.url || '').trim();
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i.test(url)) {
    return false;
  }
  if (hasStrongIdeChatSignal(url, lsAddr)) {
    return true;
  }
  if (
    /\/c\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[/?#]|$)/i.test(url)
  ) {
    return true;
  }
  return false;
}

/**
 * 判断 CDP 目标是否为 Antigravity 内置 Swarm 协作面板子页面（`plugin://swarm--swarm_board-*`）。
 * 该目标仅参与宿主 UI 汉化与未翻译词条采集，绝不挂载悬浮胶囊或上下文窗口 Hook。
 *
 * @param {object} target
 * @returns {boolean}
 */
export function isSwarmBoardTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (isAntigravityMainPageTarget(target)) return false;
  const type = String(target.type || '').trim().toLowerCase();
  if (type !== 'iframe' && type !== 'webview') return false;
  const url = String(target.url || '').trim();
  return SWARM_BOARD_TARGET_URL_RE.test(url);
}

/**
 * 从某调试端口 `/json/list` 原始目标中提取内置 Swarm 协作面板的本机回环 CDP WebSocket 地址列表。
 *
 * @param {Array<object>} rawTargets
 * @param {number} [cdpPort=0]
 * @returns {Array<string>}
 */
export function collectSwarmBoardDebuggerUrls(rawTargets, cdpPort = 0) {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) return [];
  const port = Number(cdpPort || 0);
  const urls = [];
  const seen = new Set();
  for (const t of rawTargets) {
    if (!isSwarmBoardTarget(t)) continue;
    const rawWs = String(t.webSocketDebuggerUrl || '').trim();
    let wsUrl = '';
    if (LOOPBACK_WS_URL_RE.test(rawWs)) {
      wsUrl = rawWs;
    } else if (port > 0 && t.id) {
      wsUrl = `ws://127.0.0.1:${port}/devtools/page/${encodeURIComponent(String(t.id))}`;
    }
    if (wsUrl && !seen.has(wsUrl)) {
      seen.add(wsUrl);
      urls.push(wsUrl);
    }
  }
  return urls;
}

/**
 * 将同一调试端口下的扩展聊天子 iframe 会话路由与可注入聊天目标（按 `parentId` 树隔离 + 扩展 Webview 白名单校验）
 * 关联到对应的 Antigravity IDE `workbench.html` 主窗口目标上。
 *
 * @param {Array<object>} rawTargets
 * @param {Array<object>} mainTargets
 * @param {{ lsAddr?: string, cdpPort?: number }} [options]
 * @returns {Array<object>}
 */
export function associateIdeIframeRoutes(rawTargets, mainTargets, options = undefined) {
  if (!Array.isArray(mainTargets) || mainTargets.length === 0) return [];
  const lsAddr = String(options?.lsAddr || '').trim();
  const cdpPort = Number(options?.cdpPort || 0);
  const allList = Array.isArray(rawTargets) ? rawTargets : mainTargets;
  const byId = new Map();
  for (const t of allList) {
    if (t && typeof t === 'object' && t.id) {
      byId.set(String(t.id), t);
    }
  }

  const ideTargets = mainTargets.filter((t) =>
    IDE_WORKBENCH_URL_RE.test(String(t?.url || '').trim())
  );
  const mainIdeIds = new Set(ideTargets.map((t) => String(t?.id || '')).filter(Boolean));
  const routeByMainId = new Map();
  const unanchoredRoutes = [];
  const chatTargetsByMainId = new Map();
  const unanchoredChatTargets = [];

  for (const t of allList) {
    if (!t || typeof t !== 'object') continue;
    if (t.type !== 'iframe' && isAntigravityMainPageTarget(t)) continue;

    const isChatFrame = isIdeExtensionChatTarget(t, lsAddr);
    const cascadeId = extractIdeExtensionCascadeId(t.url);
    if (!cascadeId && !isChatFrame) continue;

    let matchedMainId = '';
    let ancestorRemoteAuthority = '';
    let hasOfficialVsCodeAncestor = false;
    let isRejectedExtensionSubframe = false;
    let curId = String(t.parentId || '').trim();
    const visited = new Set();
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      if (mainIdeIds.has(curId)) {
        matchedMainId = curId;
        break;
      }
      const parentTarget = byId.get(curId);
      const parentUrl = String(parentTarget?.url || '');
      const extIdMatch = parentUrl.match(/[?&]extensionId=([^&#?\s]+)/i);
      if (extIdMatch) {
        let extId = extIdMatch[1];
        try {
          extId = decodeURIComponent(extId);
        } catch {
          // 保留原始片段继续白名单校验
        }
        if (!ALLOWED_IDE_CHAT_EXTENSION_ID_RE.test(extId)) {
          isRejectedExtensionSubframe = true;
          break;
        }
        if (parentUrl.startsWith('vscode-webview://') && extId.toLowerCase() === 'google.google-antigravity') {
          hasOfficialVsCodeAncestor = true;
        }
      }
      if (!ancestorRemoteAuthority && parentUrl) {
        try {
          const parsedParentUrl = new URL(parentUrl);
          const auth = String(parsedParentUrl.searchParams.get('remoteAuthority') || '').trim();
          if (auth) ancestorRemoteAuthority = auth;
        } catch {
          // 忽略非标准父级 URL
        }
      }
      curId = parentTarget ? String(parentTarget.parentId || '').trim() : '';
    }
    if (isRejectedExtensionSubframe) continue;

    if (cascadeId) {
      if (matchedMainId) {
        if (!routeByMainId.has(matchedMainId)) {
          routeByMainId.set(matchedMainId, cascadeId);
        }
      } else {
        unanchoredRoutes.push(cascadeId);
      }
    }

    if (isChatFrame) {
      const rawUrl = String(t.url || '').trim();
      const rawWs = String(t.webSocketDebuggerUrl || '').trim();
      let wsUrl = '';
      if (/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(rawWs)) {
        wsUrl = rawWs;
      } else if (cdpPort > 0 && t.id) {
        wsUrl = `ws://127.0.0.1:${cdpPort}/devtools/page/${encodeURIComponent(String(t.id))}`;
      }
      let origin = '';
      let remoteKind = '';
      try {
        const parsedChatUrl = new URL(rawUrl);
        origin = parsedChatUrl.origin;
        remoteKind = String(parsedChatUrl.searchParams.get('remoteKind') || '').trim().toLowerCase();
      } catch {
        // 忽略非法 URL
      }
      const fallbackUuidMatch = rawUrl.match(
        /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i
      );
      const chatEntry = {
        id: String(t.id || ''),
        url: rawUrl,
        origin,
        remoteKind,
        remoteAuthority: ancestorRemoteAuthority,
        hasOfficialVsCodeAncestor,
        cascadeId: cascadeId || (fallbackUuidMatch ? fallbackUuidMatch[1] : ''),
        webSocketDebuggerUrl: wsUrl,
        isIdeChatFrame: true,
      };
      if (matchedMainId) {
        if (!chatTargetsByMainId.has(matchedMainId)) {
          chatTargetsByMainId.set(matchedMainId, []);
        }
        chatTargetsByMainId.get(matchedMainId).push(chatEntry);
      } else if (hasStrongIdeChatSignal(rawUrl, lsAddr)) {
        unanchoredChatTargets.push(chatEntry);
      }
    }
  }

  return mainTargets.map((t) => {
    const isIde = IDE_WORKBENCH_URL_RE.test(String(t?.url || '').trim());
    if (!isIde) {
      return {
        ...t,
        isIdeWorkbench: false,
        ideRouteCascadeId: '',
        ideChatTargets: [],
      };
    }
    const tid = String(t?.id || '');
    let routeId = (tid && routeByMainId.get(tid)) || '';
    if (!routeId && ideTargets.length === 1 && unanchoredRoutes.length > 0) {
      routeId = unanchoredRoutes[0];
    }
    let chatTargets = tid && chatTargetsByMainId.has(tid) ? [...chatTargetsByMainId.get(tid)] : [];
    if (chatTargets.length === 0 && ideTargets.length === 1 && unanchoredChatTargets.length > 0) {
      chatTargets = [...unanchoredChatTargets];
    }
    return {
      ...t,
      isIdeWorkbench: true,
      ideRouteCascadeId: routeId,
      ideChatTargets: chatTargets,
    };
  });
}

/**
 * 从窗口内的 `window.__APP_CONFIG__` 与标题提取远端 / SSH 主机标识元数据。
 *
 * @param {object|null|undefined} appConfig
 * @param {string} [title='']
 * @returns {{ hasExplicitRemoteFlag: boolean, stableHostKey: string, hostLabel: string }}
 */
export function extractRemoteHostMetadata(appConfig, title = '') {
  const cfg = appConfig && typeof appConfig === 'object' ? appConfig : {};
  const rawHost = String(
    cfg.sshHost ||
      cfg.sshHostName ||
      cfg.sshAlias ||
      cfg.sshTarget ||
      cfg.remoteHost ||
      cfg.remoteAuthority ||
      cfg.remoteName ||
      ''
  ).trim();
  const cleanHost = rawHost.replace(/^ssh(?:-remote)?\+/i, '').trim();
  const hasExplicitRemoteFlag = Boolean(
    cfg.isRemoteControl === true ||
      cfg.isRemote === true ||
      cfg.isSsh === true ||
      /^ssh/i.test(String(cfg.connectionType || cfg.windowMode || '').trim()) ||
      cleanHost
  );

  let bracketedTitleHost = '';
  const titleText = String(title || '').trim();
  if (titleText) {
    const m = titleText.match(/\[SSH:\s*([^\]\r\n]+)\]/i);
    if (m && m[1]) {
      bracketedTitleHost = String(m[1]).trim();
    }
  }

  const stableHostKey = cleanHost || bracketedTitleHost || '';
  const hostLabel = cleanHost || bracketedTitleHost || '';
  return { hasExplicitRemoteFlag, stableHostKey, hostLabel, bracketedTitleHost };
}

const NON_SSH_IDE_REMOTE_PREFIX_RE =
  /^(?:vscode-remote:\/\/)?(?:dev-container|attached-container|codespaces|tunnel|k8s-container)\+/i;
const NON_SSH_IDE_TITLE_BADGE_RE =
  /\[(?:Dev Container|Container|Codespaces|Tunnel):\s*[^\]\r\n]+\]/i;

/**
 * 从 Antigravity IDE `workbench.html?config=...` 静态 URL 中提取远端权威域标识（无需等待 CDP 执行）。
 *
 * @param {unknown} rawUrl
 * @returns {{ rawAuthority: string, folderUri: string }}
 */
export function extractIdeWorkbenchUrlConfig(rawUrl) {
  const urlStr = String(rawUrl || '').trim();
  if (!urlStr) return { rawAuthority: '', folderUri: '' };
  try {
    const parsed = new URL(urlStr);
    const rawConfig = parsed.searchParams.get('config');
    if (!rawConfig) return { rawAuthority: '', folderUri: '' };
    const cfg = JSON.parse(rawConfig);
    if (!cfg || typeof cfg !== 'object') return { rawAuthority: '', folderUri: '' };
    const rawAuthority = String(cfg.remoteAuthority || '').trim();
    const folderUri = String(
      cfg.folderUri ||
        cfg.workspaceUri ||
        (typeof cfg.workspace === 'object' && cfg.workspace
          ? cfg.workspace.configPath || cfg.workspace.uri || ''
          : '') ||
        ''
    ).trim();
    return { rawAuthority, folderUri };
  } catch {
    return { rawAuthority: '', folderUri: '' };
  }
}

/**
 * 依据三级优先级严格区分本地窗口与 SSH / 远端窗口（同时覆盖 Desktop SSH 与 IDE Remote-SSH），
 * 避免 2.33.0+ 无 `csrfToken` 或无 `hub_*.json` 时误判本地窗口，并严格排除 WSL / Dev Container。
 *
 * @param {{
 *   target: object,
 *   probedInfo?: { origin?: string, csrfToken?: string, observedCsrfToken?: string, appConfig?: object, title?: string, ideRemoteAuthority?: string, ideFolderUri?: string }|null,
 *   localHubInfo?: { allPorts?: Set<number>, httpPorts?: Set<number>, httpsPorts?: Set<number>, csrfTokens?: Set<string> }|null,
 *   confirmedLocalPorts?: Set<number>|null,
 *   enableRemoteSsh?: boolean,
 * }} params
 */
export function pickPrimaryIdeChatTarget(target) {
  const list = Array.isArray(target?.ideChatTargets) ? target.ideChatTargets : [];
  if (list.length === 0) return null;
  const remoteChat = list.find(
    (c) =>
      (c?.remoteKind && c.remoteKind !== 'none') ||
      Boolean(String(c?.remoteAuthority || '').trim())
  );
  if (remoteChat) return remoteChat;
  return list.find((c) => c?.webSocketDebuggerUrl || c?.origin) || list[0];
}

const desktopSshWindowsCache = new Map();
const MAX_DESKTOP_SSH_WINDOWS_CACHE = 32;

export function resolveDesktopSshHostFromWindows(sshWindows, windowBounds = null) {
  if (!Array.isArray(sshWindows) || sshWindows.length === 0) return '';
  const validEntries = [];
  const uniqueHosts = new Set();
  for (const item of sshWindows) {
    const host = String(item?.host || '').trim();
    if (!host) continue;
    validEntries.push({
      host,
      unreliableBounds: item.isMaximized || item.isFullScreen,
      bounds: item.bounds && typeof item.bounds === 'object' ? item.bounds : null,
    });
    uniqueHosts.add(host.toLowerCase());
  }
  if (validEntries.length === 0) return '';
  if (uniqueHosts.size === 1) {
    return validEntries[0].host;
  }
  const wx = Number(windowBounds?.x);
  const wy = Number(windowBounds?.y);
  const ww = Number(windowBounds?.width);
  const wh = Number(windowBounds?.height);
  if (!Number.isFinite(ww) || !Number.isFinite(wh) || ww <= 0 || wh <= 0) {
    return '';
  }
  let bestHost = '';
  if (![wx, wy].every(Number.isFinite)) return '';
  for (const entry of validEntries) {
    const b = entry.bounds;
    if (!b || entry.unreliableBounds || b.isMaximized || b.isFullScreen) return '';
    const bx = Number(b.x);
    const by = Number(b.y);
    const bw = Number(b.width);
    const bh = Number(b.height);
    if (![bx, by, bw, bh].every(Number.isFinite) || bw <= 0 || bh <= 0) return '';
    const dist = Math.abs(wx - bx) + Math.abs(wy - by) + Math.abs(ww - bw) + Math.abs(wh - bh);
    if (dist > 120) continue;
    if (bestHost && bestHost.toLowerCase() !== entry.host.toLowerCase()) return '';
    bestHost = entry.host;
  }
  return bestHost;
}

export function readDesktopSshWindowsMetadata(
  portFileCandidates = [],
  { existsFn = existsSync, readFileFn = readFileSync, statFn = statSync } = {}
) {
  const useFsCache = existsFn === existsSync && readFileFn === readFileSync && statFn === statSync;
  const seenDirs = new Set();
  const windows = [];
  for (const rawPortFile of Array.isArray(portFileCandidates) ? portFileCandidates : []) {
    const clean = String(rawPortFile || '').trim();
    if (!clean) continue;
    const dir = dirname(clean);
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    const sshWinPath = join(dir, 'ssh_windows.json');
    try {
      if (!existsFn(sshWinPath)) {
        if (useFsCache) desktopSshWindowsCache.delete(sshWinPath);
        continue;
      }
      let fileSig = '';
      if (typeof statFn === 'function') {
        const st = statFn(sshWinPath);
        if (!st || !st.size || st.size > 256 * 1024) {
          if (useFsCache) desktopSshWindowsCache.delete(sshWinPath);
          continue;
        }
        fileSig = `${Math.floor(Number(st.mtimeMs || 0))}:${st.size}`;
        if (useFsCache) {
          const cached = desktopSshWindowsCache.get(sshWinPath);
          if (cached && cached.sig === fileSig) {
            for (const item of cached.windows) windows.push(item);
            continue;
          }
        }
      }
      const parsed = JSON.parse(readFileFn(sshWinPath, 'utf8'));
      const fileWindows = [];
      if (Array.isArray(parsed?.windows)) {
        for (const w of parsed.windows) {
          if (w && typeof w === 'object' && String(w.host || '').trim()) {
            fileWindows.push({
              host: String(w.host).trim(),
              ...(w.isMaximized ? { isMaximized: true } : {}),
              ...(w.isFullScreen ? { isFullScreen: true } : {}),
              bounds: w.bounds && typeof w.bounds === 'object' ? w.bounds : null,
            });
          }
        }
      }
      if (useFsCache && fileSig) {
        if (desktopSshWindowsCache.size >= MAX_DESKTOP_SSH_WINDOWS_CACHE) {
          const oldestKey = desktopSshWindowsCache.keys().next().value;
          if (oldestKey !== undefined) desktopSshWindowsCache.delete(oldestKey);
        }
        desktopSshWindowsCache.set(sshWinPath, { sig: fileSig, windows: fileWindows });
      }
      for (const item of fileWindows) windows.push(item);
    } catch {
      // 忽略损坏或不可读的 ssh_windows.json
    }
  }
  return windows;
}

export function classifyWindowTargetEndpoint({
  target,
  probedInfo = null,
  localHubInfo = null,
  confirmedLocalPorts = null,
  enableRemoteSsh = true,
  desktopSshWindows = null,
  platform = process.platform,
}) {
  if (!target) {
    return { isRemote: false, endpointId: LOCAL_ENDPOINT_ID, label: '', origin: '', csrfToken: '' };
  }

  if (target.isIdeWorkbench) {
    const primaryChat = pickPrimaryIdeChatTarget(target);
    const urlCfg = extractIdeWorkbenchUrlConfig(target.url);
    const ideFolderUri = String(probedInfo?.ideFolderUri || urlCfg.folderUri || '').trim();
    const candidates = [
      String(probedInfo?.ideRemoteAuthority || '').trim(),
      ideFolderUri,
      String(probedInfo?.appConfig?.remoteAuthority || '').trim(),
      urlCfg.rawAuthority,
      urlCfg.folderUri,
      String(primaryChat?.remoteAuthority || '').trim(),
    ].filter(Boolean);
    const ideTitle = String(probedInfo?.title || target.title || '').trim();

    for (const cand of candidates) {
      if (NON_SSH_IDE_REMOTE_PREFIX_RE.test(cand)) {
        return {
          isRemote: false,
          isNonSshRemote: true,
          endpointId: LOCAL_ENDPOINT_ID,
          label: '',
          origin: '',
          csrfToken: '',
        };
      }
      const parsedWsl = parseIdeWslAuthority(cand);
      if (parsedWsl.isWslRemote) {
        if (platform !== 'win32' || !enableRemoteSsh) {
          return {
            isRemote: false,
            isNonSshRemote: true,
            endpointId: LOCAL_ENDPOINT_ID,
            label: '',
            origin: '',
            csrfToken: '',
          };
        }
        return {
          isRemote: true,
          isIdeRemoteSsh: true,
          isIdeRemoteWsl: true,
          parsedIdeAuthority: parsedWsl,
          origin: '',
          originPort: 0,
          csrfToken: '',
          stableHostKey: parsedWsl.stableHostKey,
          hostLabel: parsedWsl.displayLabel,
        };
      }
      if (!enableRemoteSsh) continue;
      const parsedAuth = parseIdeRemoteAuthority(cand);
      if (parsedAuth.isSshRemote) {
        return {
          isRemote: true,
          isIdeRemoteSsh: true,
          parsedIdeAuthority: parsedAuth,
          origin: '',
          originPort: 0,
          csrfToken: '',
          stableHostKey: parsedAuth.stableHostKey,
          hostLabel: parsedAuth.displayLabel,
        };
      }
    }

    if (NON_SSH_IDE_TITLE_BADGE_RE.test(ideTitle)) {
      return {
        isRemote: false,
        isNonSshRemote: true,
        endpointId: LOCAL_ENDPOINT_ID,
        label: '',
        origin: '',
        csrfToken: '',
      };
    }

    const wslTitleMatch = ideTitle.match(/\[WSL:\s*([^\]\r\n]+)\]/i);
    if (wslTitleMatch && wslTitleMatch[1]) {
      const parsedWslFromTitle = parseIdeWslAuthority(`wsl+${wslTitleMatch[1].trim()}`);
      if (parsedWslFromTitle.isWslRemote) {
        if (platform !== 'win32' || !enableRemoteSsh) {
          return {
            isRemote: false,
            isNonSshRemote: true,
            endpointId: LOCAL_ENDPOINT_ID,
            label: '',
            origin: '',
            csrfToken: '',
          };
        }
        return {
          isRemote: true,
          isIdeRemoteSsh: true,
          isIdeRemoteWsl: true,
          parsedIdeAuthority: parsedWslFromTitle,
          origin: '',
          originPort: 0,
          csrfToken: '',
          stableHostKey: parsedWslFromTitle.stableHostKey,
          hostLabel: parsedWslFromTitle.displayLabel,
        };
      }
    }

    if (primaryChat?.remoteKind === 'wsl') {
      return {
        isRemote: false,
        isNonSshRemote: true,
        endpointId: LOCAL_ENDPOINT_ID,
        label: '',
        origin: '',
        csrfToken: '',
      };
    }

    if (!enableRemoteSsh) {
      return {
        isRemote: false,
        endpointId: LOCAL_ENDPOINT_ID,
        label: '',
        origin: '',
        csrfToken: '',
        ...(ideFolderUri ? { ideFolderUri } : {}),
      };
    }

    const sshTitleMatch = ideTitle.match(/\[SSH:\s*([^\]\r\n]+)\]/i);
    if (sshTitleMatch && sshTitleMatch[1]) {
      const parsedFromTitle = parseIdeRemoteAuthority(`ssh-remote+${sshTitleMatch[1].trim()}`);
      if (parsedFromTitle.isSshRemote) {
        return {
          isRemote: true,
          isIdeRemoteSsh: true,
          parsedIdeAuthority: parsedFromTitle,
          origin: '',
          originPort: 0,
          csrfToken: '',
          stableHostKey: parsedFromTitle.stableHostKey,
          hostLabel: parsedFromTitle.displayLabel,
        };
      }
    }

    return {
      isRemote: false,
      endpointId: LOCAL_ENDPOINT_ID,
      label: '',
      origin: '',
      csrfToken: '',
      ...(ideFolderUri ? { ideFolderUri } : {}),
    };
  }

  let origin = String(probedInfo?.origin || '').trim();
  if (!origin) {
    try {
      const parsed = new URL(String(target.url || ''));
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        origin = parsed.origin;
      }
    } catch {
      origin = '';
    }
  }

  let originPort = 0;
  if (origin) {
    try {
      originPort = Number(new URL(origin).port || 0);
    } catch {
      originPort = 0;
    }
  }

  const allLocalPorts = localHubInfo?.allPorts instanceof Set ? localHubInfo.allPorts : new Set();
  const localHttpPorts = localHubInfo?.httpPorts instanceof Set ? localHubInfo.httpPorts : new Set();
  const localHttpsPorts = localHubInfo?.httpsPorts instanceof Set ? localHubInfo.httpsPorts : new Set();
  const localCsrfTokens = localHubInfo?.csrfTokens instanceof Set ? localHubInfo.csrfTokens : new Set();
  const knownLocalPorts = confirmedLocalPorts instanceof Set ? confirmedLocalPorts : new Set();

  const csrfToken = String(probedInfo?.csrfToken || probedInfo?.observedCsrfToken || '').trim();
  const remoteMeta = extractRemoteHostMetadata(probedInfo?.appConfig, probedInfo?.title || target.title || '');

  // 1. 明确命中本机特征（端口或 CSRF 令牌匹配本机 Hub）且无显式远程标记 -> 本地窗口
  const matchesLocalPort = originPort > 0 && (allLocalPorts.has(originPort) || knownLocalPorts.has(originPort));
  const matchesLocalCsrf = Boolean(csrfToken && localCsrfTokens.has(csrfToken));
  if ((matchesLocalPort || matchesLocalCsrf) && !remoteMeta.hasExplicitRemoteFlag) {
    return {
      isRemote: false,
      endpointId: LOCAL_ENDPOINT_ID,
      label: '',
      origin,
      originPort,
      csrfToken,
    };
  }

  // 2. 明确命中远端 / SSH 特征（显式 SSH/Remote 标记，或携带与本机不同的非空 CSRF 令牌）
  const resolvedDesktopSshHost =
    remoteMeta.stableHostKey ||
    resolveDesktopSshHostFromWindows(desktopSshWindows, probedInfo?.windowBounds || null);
  // Bounds may help label a window but cannot identify a ledger after windows swap positions.
  const stableDesktopHost = remoteMeta.stableHostKey ||
    (Array.isArray(desktopSshWindows) && desktopSshWindows.every(
      w => String(w?.host || '').trim().toLowerCase() === resolvedDesktopSshHost.toLowerCase()
    ) ? resolvedDesktopSshHost : '');
  const hasDifferentCsrf = Boolean(csrfToken && localCsrfTokens.size > 0 && !localCsrfTokens.has(csrfToken));
  if (remoteMeta.hasExplicitRemoteFlag || hasDifferentCsrf) {
    return {
      isRemote: true,
      origin,
      originPort,
      csrfToken,
      stableHostKey: stableDesktopHost,
      hostLabel:
        remoteMeta.hostLabel ||
        resolvedDesktopSshHost ||
        (originPort > 0 ? `SSH:${originPort}` : 'SSH'),
    };
  }

  // 3. 2.33.0+ 省略 csrfToken 时的端口不匹配兜底：按窗口协议匹配对应的本机 Hub 端口集合（http / https）或已确认本地窗口端口
  const isHttpOrigin = /^http:\/\//i.test(origin);
  const hasConfirmedLocalDesktopPort =
    (isHttpOrigin ? localHttpPorts.size > 0 : localHttpsPorts.size > 0) ||
    knownLocalPorts.size > 0;
  if (originPort > 0 && hasConfirmedLocalDesktopPort && !matchesLocalPort) {
    return {
      isRemote: true,
      origin,
      originPort,
      csrfToken,
      stableHostKey: stableDesktopHost,
      hostLabel: remoteMeta.hostLabel || resolvedDesktopSshHost || `SSH:${originPort}`,
    };
  }

  return {
    isRemote: false,
    endpointId: LOCAL_ENDPOINT_ID,
    label: '',
    origin,
    originPort,
    csrfToken,
  };
}

export function createWindowTargetDiscovery({
  env,
  platform,
  homeDir,
  getSettingsFn,
  rememberedVsCodePortFiles,
  allowedDynamicOrigins,
  loadNodeDeps,
  getExtraLivePortsFn = null,
  getLocalHubPortsFn = null,
}) {
  function findActiveDevToolsPorts({ includeVsCode = true } = {}) {
    const curSettings = getSettingsFn() || {};
    const remoteSshEnabled = normalizeEnableRemoteSshTelemetry(
      curSettings.enableRemoteSshTelemetry
    );
    const primaryCandidates = resolveDevToolsPortCandidates(env, platform, homeDir);
    const vsCodeCandidates = includeVsCode
      ? Array.from(
          new Set([
            ...resolveVsCodeDevToolsPortCandidates(env, platform, homeDir, null, {
              enableRemoteSsh: remoteSshEnabled,
            }),
            ...rememberedVsCodePortFiles,
          ])
        )
      : [];
    const ports = [];
    const seen = new Set();
    for (const filePath of [...primaryCandidates, ...vsCodeCandidates]) {
      try {
        if (!existsSync(filePath)) continue;
        const port = parseDevToolsPortFile(readFileSync(filePath, 'utf8'));
        if (port && !seen.has(port)) {
          seen.add(port);
          ports.push(port);
        }
      } catch {
        // 忽略不可读候选文件
      }
    }
    if (typeof getExtraLivePortsFn === 'function') {
      try {
        for (const extraPort of getExtraLivePortsFn({ includeVsCode }) || []) {
          const p = Number(extraPort);
          if (Number.isInteger(p) && p > 0 && p <= 65535 && !seen.has(p)) {
            seen.add(p);
            ports.push(p);
          }
        }
      } catch {
        // 忽略恢复端口读取异常
      }
    }
    const rawExplicitPorts = String(env?.ANTIGRAVITY_DEVTOOLS_PORT || '').trim();
    if (rawExplicitPorts) {
      for (const token of rawExplicitPorts.split(/[\s,]+/)) {
        if (!/^\d+$/.test(token)) continue;
        const p = Number(token);
        if (Number.isInteger(p) && p > 0 && p <= 65535 && !seen.has(p)) {
          seen.add(p);
          ports.push(p);
        }
      }
    }
    return ports;
  }

  async function listMainWindowTargets(cdpPort, { isVsCodeHost = false } = {}) {
    const { http } = await loadNodeDeps();
    const rawBody = await fetchLocalCdpJsonList(http, cdpPort, 1500);
    const parsed = JSON.parse(rawBody);
    if (!Array.isArray(parsed)) {
      return { mainTargets: [], hostI18nExtraWsUrls: [] };
    }
    const localHubPorts =
      typeof getLocalHubPortsFn === 'function' ? getLocalHubPortsFn()?.allPorts : null;
    const mainCandidates = parsed.filter((t) =>
      isVsCodeHost
        ? isAntigravityMainPageTarget(t, { localHubPorts }) &&
          IDE_WORKBENCH_URL_RE.test(String(t?.url || '').trim())
        : isAntigravityMainPageTarget(t, { localHubPorts })
    );
    const associated = associateIdeIframeRoutes(
      parsed,
      mainCandidates,
      { lsAddr: lsRuntimeEndpoint.addr, cdpPort }
    );
    const hostI18nExtraWsUrls = collectSwarmBoardDebuggerUrls(parsed, cdpPort);
    for (const mainT of associated) {
      mainT.isVsCodeHost = Boolean(isVsCodeHost || isVsCodeHostUrl(mainT?.url));
      mainT.vsCodeVariant = mainT.isVsCodeHost ? detectVsCodeVariantFromUrl(mainT?.url) : '';
      if (!mainT.isIdeWorkbench && mainT.url && localHubPorts instanceof Set) {
        const httpMatch = LOOPBACK_HTTP_APP_URL_RE.exec(String(mainT.url).trim());
        const mainPort = httpMatch ? Number(httpMatch[2] || 0) : 0;
        if (mainPort > 0 && localHubPorts.has(mainPort)) {
          try {
            rememberAllowedDynamicOrigin(allowedDynamicOrigins, new URL(String(mainT.url)).origin);
          } catch {
            // 忽略非法 URL
          }
        }
      }
      if (Array.isArray(mainT.ideChatTargets)) {
        for (const ct of mainT.ideChatTargets) {
          ct.isVsCodeHost = mainT.isVsCodeHost;
          ct.vsCodeVariant = mainT.vsCodeVariant;
          rememberAllowedDynamicOrigin(allowedDynamicOrigins, ct.origin);
        }
      }
    }
    return { mainTargets: associated, hostI18nExtraWsUrls };
  }

  async function collectAllMainWindowTargets(cdpPorts, vsCodePortsSet = null) {
    const vsSet = vsCodePortsSet instanceof Set ? vsCodePortsSet : new Set();
    const settled = await Promise.allSettled(
      cdpPorts.map((p) => listMainWindowTargets(p, { isVsCodeHost: vsSet.has(p) }))
    );
    let reachableCount = 0;
    const merged = [];
    const seenWs = new Set();
    const mergedHostI18nExtraWs = [];
    const seenHostI18nExtraWs = new Set();
    for (const item of settled) {
      if (item.status === 'fulfilled') {
        reachableCount += 1;
        const mainTargets = Array.isArray(item.value?.mainTargets) ? item.value.mainTargets : [];
        for (const target of mainTargets) {
          const wsKey = String(target.webSocketDebuggerUrl || '');
          if (wsKey && !seenWs.has(wsKey)) {
            seenWs.add(wsKey);
            merged.push(target);
          }
        }
        const extraUrls = Array.isArray(item.value?.hostI18nExtraWsUrls)
          ? item.value.hostI18nExtraWsUrls
          : [];
        for (const extraWs of extraUrls) {
          if (extraWs && !seenHostI18nExtraWs.has(extraWs)) {
            seenHostI18nExtraWs.add(extraWs);
            mergedHostI18nExtraWs.push(extraWs);
          }
        }
      }
    }
    return { reachableCount, targets: merged, hostI18nExtraWsUrls: mergedHostI18nExtraWs };
  }

  return { findActiveDevToolsPorts, collectAllMainWindowTargets };
}
export function collectAllChatDebuggerUrls(mainTargets) {
    const urls = [];
    const seen = new Set();
    for (const t of mainTargets) {
      if (!Array.isArray(t?.ideChatTargets)) continue;
      for (const ct of t.ideChatTargets) {
        const wsUrl = String(ct?.webSocketDebuggerUrl || '').trim();
        if (wsUrl && !seen.has(wsUrl)) {
          seen.add(wsUrl);
          urls.push(wsUrl);
        }
      }
    }
    return urls;
  }

export async function probeTargetMetadata({
  desktopTargets,
  ideTargets,
  ideChatProbeTargets,
  nowClassifyMs,
  targetClassifyCache,
  localHubInfo,
  probedByWsUrl,
  classifyExpr,
  classifyRemoteExpr,
  ideClassifyExpr,
  remoteChatClassifyExpr,
  evaluateOnTarget,
}) {
    await Promise.allSettled([
      ...desktopTargets.map(async (target) => {
        const wsUrl = String(target.webSocketDebuggerUrl || '');
        let targetOriginKey = '';
        try {
          targetOriginKey = new URL(String(target.url || '')).origin;
        } catch {
          targetOriginKey = String(target.url || '');
        }
        const cacheKey = `${wsUrl}::${targetOriginKey}`;
        const cached = targetClassifyCache.get(cacheKey);
        const cachedIsKnownRemote = Boolean(
          cached?.info?.appConfig?.isRemoteControl ||
            cached?.info?.appConfig?.isRemote ||
            cached?.info?.appConfig?.isSsh ||
            cached?.info?.appConfig?.sshHost ||
            cached?.info?.appConfig?.remoteHost ||
            (cached?.info?.origin &&
              !localHubInfo?.allPorts?.has(
                Number(LOOPBACK_HUB_ORIGIN_RE.exec(cached.info.origin)?.[1] || 0)
              ))
        );
        const classifyCacheTtlMs =
          cached?.info?.origin && cachedIsKnownRemote ? 20_000 : cached?.info?.origin ? 12_000 : 6000;
        if (cached && nowClassifyMs - cached.ts < classifyCacheTtlMs) {
          probedByWsUrl.set(wsUrl, cached.info);
          return;
        }
        try {
          const exprToUse = cachedIsKnownRemote ? classifyRemoteExpr : classifyExpr;
          const res = await evaluateOnTarget(wsUrl, exprToUse, 1800);
          const info = res?.result?.result?.value;
          if (info && typeof info === 'object') {
            probedByWsUrl.set(wsUrl, info);
            targetClassifyCache.set(cacheKey, { ts: nowClassifyMs, info });
          }
        } catch {
          if (cached?.info) probedByWsUrl.set(wsUrl, cached.info);
        }
      }),
      ...ideTargets.map(async (target) => {
        const wsUrl = String(target.webSocketDebuggerUrl || '');
        const cacheKey = `ide::${wsUrl}::${String(target.url || '')}`;
        const cached = targetClassifyCache.get(cacheKey);
        if (cached && nowClassifyMs - cached.ts < 6000) {
          probedByWsUrl.set(wsUrl, cached.info);
          return;
        }
        try {
          const res = await evaluateOnTarget(wsUrl, ideClassifyExpr, 1500);
          const info = res?.result?.result?.value;
          if (info && typeof info === 'object') {
            probedByWsUrl.set(wsUrl, info);
            targetClassifyCache.set(cacheKey, { ts: nowClassifyMs, info });
          }
        } catch {
          if (cached?.info) probedByWsUrl.set(wsUrl, cached.info);
        }
      }),
      ...Array.from(ideChatProbeTargets.values(), async (chatTarget) => {
        const wsUrl = String(chatTarget.webSocketDebuggerUrl || '');
        const cacheKey = `ide-chat::${wsUrl}::${chatTarget.url}`;
        const cached = targetClassifyCache.get(cacheKey);
        if (cached && nowClassifyMs - cached.ts < 6000) {
          probedByWsUrl.set(wsUrl, cached.info);
          return;
        }
        try {
          const res = await evaluateOnTarget(wsUrl, remoteChatClassifyExpr, 1500);
          const info = res?.result?.result?.value;
          if (info && typeof info === 'object') {
            probedByWsUrl.set(wsUrl, info);
            targetClassifyCache.set(cacheKey, { ts: nowClassifyMs, info });
          }
        } catch {
          if (cached?.info) probedByWsUrl.set(wsUrl, cached.info);
        }
      }),
    ]);
}

export function classifyDesktopPorts({
  desktopTargets,
  probedByWsUrl,
  localHubInfo,
  remoteSshEnabled,
  desktopSshWindows,
  confirmedLocalPorts,
  platform = process.platform,
}) {
    for (const target of desktopTargets) {
      const probedInfo = probedByWsUrl.get(String(target.webSocketDebuggerUrl || '')) || null;
      const firstPass = classifyWindowTargetEndpoint({
        target,
        probedInfo,
        localHubInfo,
        confirmedLocalPorts: null,
        enableRemoteSsh: remoteSshEnabled,
        desktopSshWindows,
        platform,
      });
      if (
        !firstPass.isRemote &&
        firstPass.originPort > 0 &&
        (localHubInfo?.allPorts?.has(firstPass.originPort) ||
          (firstPass.csrfToken && localHubInfo?.csrfTokens?.has(firstPass.csrfToken)))
      ) {
        confirmedLocalPorts.add(firstPass.originPort);
      }
    }
}
