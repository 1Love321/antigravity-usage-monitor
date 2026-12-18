/** @fileoverview 受保护回环 HTTP 桥接、CDP 执行与双向分块传输。 */

import {
  BRIDGE_API_PATHS,
  BRIDGE_ROUTE_PING_PATH,
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
} from '../../shared/window-bridge-protocol.mjs';
import { loadJson } from '../storage/cache/json-files.mjs';
import { overlayMethods, windowOverlayRef } from './page-scripts.mjs';

const BRIDGE_MAX_BODY_BYTES = 64 * 1024;
// 8 MiB 原始导出文件经 Base64 (4/3x) 编码和 JSON 封装后约 10.7 MiB，预留 12 MiB 请求体上限
const BRIDGE_MAX_EXPORT_BODY_BYTES = 12 * 1024 * 1024;
const ALLOWED_BRIDGE_PATHS = new Set(BRIDGE_API_PATHS);
const MAX_ALLOWED_DYNAMIC_ORIGINS = 64;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i;

/**
 * 将已核验的回环窗口 `Origin` 有界写入动态白名单，防止长期端口轮换引发集合无限增长。
 *
 * @param {Set<string>|null|undefined} allowedDynamicOrigins
 * @param {unknown} rawOrigin
 * @returns {boolean}
 */
export function rememberAllowedDynamicOrigin(allowedDynamicOrigins, rawOrigin) {
  if (!(allowedDynamicOrigins instanceof Set)) return false;
  const origin = String(rawOrigin || '').trim();
  if (!origin || !LOOPBACK_ORIGIN_RE.test(origin)) return false;
  if (allowedDynamicOrigins.size >= MAX_ALLOWED_DYNAMIC_ORIGINS && !allowedDynamicOrigins.has(origin)) {
    const oldest = allowedDynamicOrigins.values().next().value;
    if (oldest !== undefined) allowedDynamicOrigins.delete(oldest);
  }
  allowedDynamicOrigins.add(origin);
  return true;
}

/**
 * 通过非长连接回环 HTTP 拉取指定 CDP 端口的 `/json/list` 原始文本，防范待机唤醒后的失效连接池复连。
 */
export function fetchLocalCdpJsonList(http, cdpPort, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: cdpPort,
        path: '/json/list',
        agent: false,
        headers: { Connection: 'close' },
      },
      (res) => {
        res.on('error', (err) => finish(err));
        res.on('aborted', () => finish(new Error('CDP list aborted')));
        if (res.statusCode !== 200) {
          res.resume();
          finish(new Error(`CDP HTTP ${res.statusCode}`));
          return;
        }
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          if (res.complete === false) {
            finish(new Error('CDP list incomplete'));
            return;
          }
          finish(null, text);
        });
        res.on('close', () => {
          if (!settled && res.complete === false) {
            finish(new Error('CDP list incomplete'));
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('CDP list timeout')));
    req.on('error', (err) => finish(err));
  });
}

/**
 * 针对 Antigravity 2.40.0+ 明文 HTTP 桌面窗口做运行时二次核验：
 * 非本机 Hub 端口且已探活确认缺失 `window.__APP_CONFIG__` 的页面按内置预览页剔除，
 * 其余已确认窗口同步登记其回环 `Origin` 供桥接 HTTP 直连。
 */
export function filterVerifiedDesktopHttpTargets({
  targets,
  desktopTargets,
  probedByWsUrl,
  localHubInfo,
  allowedDynamicOrigins,
}) {
  const rejectedHttpWsUrls = new Set();
  for (const target of desktopTargets) {
    const rawUrl = String(target?.url || '').trim();
    if (!/^http:\/\//i.test(rawUrl)) continue;
    const wsUrl = String(target.webSocketDebuggerUrl || '');
    const probedInfo = probedByWsUrl.get(wsUrl) || null;
    let origin = String(probedInfo?.origin || '').trim();
    if (!origin) {
      try {
        origin = new URL(rawUrl).origin;
      } catch {
        origin = '';
      }
    }
    const originPort = Number(LOOPBACK_ORIGIN_RE.exec(origin)?.[1] || 0);
    const isKnownLocalHub = Boolean(originPort > 0 && localHubInfo?.allPorts?.has(originPort));
    if (
      !isKnownLocalHub &&
      probedInfo &&
      typeof probedInfo === 'object' &&
      probedInfo.appConfig === null
    ) {
      rejectedHttpWsUrls.add(wsUrl);
      continue;
    }
    rememberAllowedDynamicOrigin(allowedDynamicOrigins, origin);
  }
  if (rejectedHttpWsUrls.size === 0) {
    return { targets, desktopTargets, rejectedCount: 0 };
  }
  return {
    targets: targets.filter((t) => !rejectedHttpWsUrls.has(String(t.webSocketDebuggerUrl || ''))),
    desktopTargets: desktopTargets.filter(
      (t) => !rejectedHttpWsUrls.has(String(t.webSocketDebuggerUrl || ''))
    ),
    rejectedCount: rejectedHttpWsUrls.size,
  };
}
/**
 * 校验桥接请求的 `Origin` 是否来自本机 Antigravity 2.0 HTTPS 回环源或 Antigravity IDE `vscode-file` 源。
 *
 * @param {unknown} origin
 * @returns {boolean}
 */
export function isAllowedBridgeOrigin(origin) {
  const text = String(origin || '').trim();
  return (
    /^https:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(text) ||
    /^vscode-file:\/\/vscode-app$/i.test(text)
  );
}

/**
 * 固定时间比较两个等长 ASCII 令牌字符串，避免时序侧信道泄露。
 *
 * @param {string} actual
 * @param {string} expected
 * @param {typeof import('node:crypto').timingSafeEqual|null} [timingSafeEqualFn=null]
 * @returns {boolean}
 */
function verifyBridgeToken(actual, expected, timingSafeEqualFn = null) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  if (actual.length !== expected.length) return false;
  if (typeof timingSafeEqualFn === 'function') {
    return timingSafeEqualFn(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'));
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export function createBridgeTransports({
  bridgeHttpState,
  handleApiRequest,
  leaseFilePath,
  getBundleVersionFn,
  hasActiveExternalLeaderLease,
  saveLeaseWithPeers,
  scheduleRoutePingSync,
  allowedDynamicOrigins,
  getLocalHubPortsFn = null,
  normalizeEndpointId,
  WebSocketImpl,
  cdpTimeoutMs,
}) {
  const CDP_CHUNK_SIZE = 512 * 1024;
  const CDP_CHUNK_THRESHOLD = 1000 * 1000;

  function isAllowedLocalHubHttpOrigin(origin) {
    const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/i.exec(origin);
    if (!match || typeof getLocalHubPortsFn !== 'function') return false;
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
    const hubInfo = getLocalHubPortsFn();
    return Boolean(hubInfo?.httpPorts?.has(port) || hubInfo?.allPorts?.has(port));
  }

  async function loadNodeDeps() {
    if (!bridgeHttpState.nodeDepsPromise) {
      bridgeHttpState.nodeDepsPromise = Promise.all([import('node:http'), import('node:crypto')]).then(
        ([httpMod, cryptoMod]) => ({
          http: httpMod.default || httpMod,
          crypto: cryptoMod.default || cryptoMod,
        })
      );
    }
    return bridgeHttpState.nodeDepsPromise;
  }

  function applyCorsHeaders(res, origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      `Content-Type, X-Usage-Monitor-Token, ${WINDOW_BRIDGE_ENDPOINT_HEADER}`
    );
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');
  }

  function invokeApiHandler(pathname, method, data, endpointId) {
    const authoritativeEndpointId = endpointId || LOCAL_ENDPOINT_ID;
    return handleApiRequest(pathname, method, data, { endpointId: authoritativeEndpointId });
  }

  async function executeRpcBatch(
    rpcBatch,
    authoritativeEndpointId = LOCAL_ENDPOINT_ID,
    { onDeferredResult = null, inlineWaitMs = 450 } = {}
  ) {
    if (!Array.isArray(rpcBatch) || rpcBatch.length === 0) return [];
    const runItem = async (item) => {
      const reqId = String(item?.id || '');
      if (!reqId) return null;
      try {
        const parsedUrl = new URL(String(item.path || '/'), 'http://127.0.0.1');
        if (!ALLOWED_BRIDGE_PATHS.has(parsedUrl.pathname)) {
          return { id: reqId, ok: false, status: 404, error: 'Not found' };
        }
        const method = String(item.method || 'GET').toUpperCase();
        const reqData =
          method === 'GET'
            ? Object.fromEntries(parsedUrl.searchParams.entries())
            : item.body && typeof item.body === 'object'
              ? item.body
              : {};
        const out = await invokeApiHandler(
          parsedUrl.pathname,
          method,
          reqData,
          authoritativeEndpointId
        );
        const status = Number(out?.status || 200);
        const rawBody = typeof out?.body === 'string' ? out.body.trim() : '';
        if (status >= 200 && status < 300) {
          if (rawBody && (rawBody[0] === '{' || rawBody[0] === '[')) {
            return { id: reqId, ok: true, status, __rawDataJson: rawBody };
          }
          const parsedBody = rawBody ? JSON.parse(rawBody) : {};
          return { id: reqId, ok: true, status, data: parsedBody };
        }
        const parsedBody = rawBody ? JSON.parse(rawBody) : {};
        return {
          id: reqId,
          ok: false,
          status,
          error: parsedBody?.error || `HTTP ${status}`,
          data: parsedBody,
        };
      } catch (err) {
        return {
          id: reqId,
          ok: false,
          status: 500,
          error: err?.message || 'Internal bridge error',
        };
      }
    };

    if (typeof onDeferredResult !== 'function') {
      const settled = await Promise.all(rpcBatch.map(runItem));
      return settled.filter(Boolean);
    }

    const inlineResults = [];
    let inlineWindowClosed = false;
    const tasks = rpcBatch.map((item) =>
      runItem(item).then((resItem) => {
        if (!resItem) return null;
        if (!inlineWindowClosed) {
          inlineResults.push(resItem);
          return resItem;
        }
        Promise.resolve(onDeferredResult(resItem)).catch(() => {});
        return null;
      })
    );
    let waitTimer = null;
    const allDone = Promise.all(tasks).then(() => true);
    const waitBudget = new Promise((resolve) => {
      waitTimer = setTimeout(() => resolve(false), Math.max(20, Number(inlineWaitMs) || 450));
      waitTimer.unref?.();
    });
    await Promise.race([allDone, waitBudget]);
    if (waitTimer) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
    inlineWindowClosed = true;
    return inlineResults;
  }

  async function ensureBridgeServer() {
    if (bridgeHttpState.server && bridgeHttpState.bridgePort > 0) {
      return { port: bridgeHttpState.bridgePort, token: bridgeHttpState.bridgeToken };
    }
    if (bridgeHttpState.serverStartPromise) {
      return bridgeHttpState.serverStartPromise;
    }
    bridgeHttpState.serverStartPromise = (async () => {
      const { http, crypto } = await loadNodeDeps();
      const persistedLease = leaseFilePath ? loadJson(leaseFilePath, null) : null;
      const persistedToken = String(persistedLease?.bridgeToken || '').trim();
      const persistedPort = Number(persistedLease?.bridgePort || 0);
      if (!bridgeHttpState.bridgeToken) {
        bridgeHttpState.bridgeToken = /^[0-9a-f]{64}$/i.test(persistedToken)
          ? persistedToken
          : crypto.randomBytes(32).toString('hex');
      }

      const srv = http.createServer((req, res) => {
        // 注意：主窗口为 https://127.0.0.1，桥接为 http://127.0.0.1，跨协议请求在 Chromium 中必然携带
        // Sec-Fetch-Site: cross-site；此处通过严格 Origin 白名单 + Host 校验 + 256-bit 随机令牌保障回环安全。
        const origin = String(req.headers.origin || '').trim();
        if (
          !isAllowedBridgeOrigin(origin) &&
          !allowedDynamicOrigins.has(origin) &&
          !isAllowedLocalHubHttpOrigin(origin)
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden origin' }));
          return;
        }

        const hostHeader = String(req.headers.host || '').trim().toLowerCase();
        if (
          hostHeader &&
          hostHeader !== `127.0.0.1:${bridgeHttpState.bridgePort}` &&
          hostHeader !== `localhost:${bridgeHttpState.bridgePort}` &&
          hostHeader !== `[::1]:${bridgeHttpState.bridgePort}`
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden host' }));
          return;
        }

        applyCorsHeaders(res, origin);

        const method = String(req.method || 'GET').toUpperCase();
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        let parsedUrl;
        try {
          parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${bridgeHttpState.bridgePort}`);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Malformed URL' }));
          return;
        }

        if (method === 'POST' && parsedUrl.pathname === BRIDGE_ROUTE_PING_PATH) {
          const pingToken = String(req.headers['x-usage-monitor-token'] || '');
          if (!verifyBridgeToken(pingToken, bridgeHttpState.bridgeToken, crypto.timingSafeEqual)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid bridge token' }));
            return;
          }
          bridgeHttpState.lastBridgeHttpActivityMs = Date.now();
          res.writeHead(204);
          res.end();
          scheduleRoutePingSync(80);
          return;
        }

        if (!ALLOWED_BRIDGE_PATHS.has(parsedUrl.pathname)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }

        const headerToken = String(req.headers['x-usage-monitor-token'] || '');
        if (!verifyBridgeToken(headerToken, bridgeHttpState.bridgeToken, crypto.timingSafeEqual)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid bridge token' }));
          return;
        }
        bridgeHttpState.lastBridgeHttpActivityMs = Date.now();

        const headerEndpointRaw = String(
          req.headers[WINDOW_BRIDGE_ENDPOINT_HEADER.toLowerCase()] || ''
        ).trim();
        const queryEndpointRaw = String(parsedUrl.searchParams.get('endpointId') || '').trim();
        const requestedEndpointRaw = headerEndpointRaw || queryEndpointRaw;
        const normalizedReqEndpoint = requestedEndpointRaw
          ? normalizeEndpointId(requestedEndpointRaw)
          : LOCAL_ENDPOINT_ID;
        if (normalizedReqEndpoint === null) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid endpointId' }));
          return;
        }

        if (method === 'GET') {
          const queryData = Object.fromEntries(parsedUrl.searchParams.entries());
          Promise.resolve(invokeApiHandler(parsedUrl.pathname, 'GET', queryData, normalizedReqEndpoint))
            .then((out) => {
              const hdrs = {
                'Content-Type': out.contentType || 'application/json',
                ...(out.headers || {}),
              };
              res.writeHead(out.status || 200, hdrs);
              res.end(out.body);
            })
            .catch((err) => {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
              }
              res.end(
                JSON.stringify({
                  error: 'Internal bridge error',
                  detail: String(err?.message || err || ''),
                })
              );
            });
          return;
        }

        if (method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }

        let maxBodyBytes =
          parsedUrl.pathname === '/api/export-file'
            ? BRIDGE_MAX_EXPORT_BODY_BYTES
            : BRIDGE_MAX_BODY_BYTES;
        const chunks = [];
        let totalBytes = 0;
        let aborted = false;
        let checkedSettingsExportPrefix = false;
        req.on('data', (chunk) => {
          const nextTotal = totalBytes + chunk.length;
          if (
            nextTotal > maxBodyBytes &&
            !checkedSettingsExportPrefix &&
            parsedUrl.pathname === '/api/settings' &&
            nextTotal <= BRIDGE_MAX_EXPORT_BODY_BYTES
          ) {
            checkedSettingsExportPrefix = true;
            const sampleParts = chunks.length > 0 ? [...chunks, chunk] : [chunk];
            const headBuf = Buffer.concat(sampleParts, Math.min(nextTotal, 512));
            const headStr = headBuf.toString('utf8').trimStart();
            if (/^\{\s*"__exportFileAction"\s*:\s*"(?:save|reveal)"/.test(headStr)) {
              maxBodyBytes = BRIDGE_MAX_EXPORT_BODY_BYTES;
            }
          }
          totalBytes = nextTotal;
          if (totalBytes > maxBodyBytes) {
            aborted = true;
            chunks.length = 0;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (aborted) return;
          let bodyObj = {};
          try {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            bodyObj = raw ? JSON.parse(raw) : {};
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON body' }));
            return;
          }
          if (
            totalBytes > BRIDGE_MAX_BODY_BYTES &&
            parsedUrl.pathname === '/api/settings' &&
            (!bodyObj ||
              typeof bodyObj !== 'object' ||
              Array.isArray(bodyObj) ||
              typeof bodyObj.__exportFileAction !== 'string')
          ) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            return;
          }
          Promise.resolve(invokeApiHandler(parsedUrl.pathname, 'POST', bodyObj, normalizedReqEndpoint))
            .then((out) => {
              const hdrs = {
                'Content-Type': out.contentType || 'application/json',
                ...(out.headers || {}),
              };
              res.writeHead(out.status || 200, hdrs);
              res.end(out.body);
            })
            .catch((err) => {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
              }
              res.end(
                JSON.stringify({
                  error: 'Internal bridge error',
                  detail: String(err?.message || err || ''),
                })
              );
            });
        });
      });

      const listenOnLoopback = (targetPort) =>
        new Promise((resolve, reject) => {
          const onErr = (err) => {
            srv.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            srv.removeListener('error', onErr);
            resolve();
          };
          srv.once('error', onErr);
          srv.once('listening', onListening);
          srv.listen(targetPort, '127.0.0.1');
        });

      const preferredPort =
        Number.isInteger(persistedPort) && persistedPort >= 1024 && persistedPort <= 65535
          ? persistedPort
          : 0;
      if (preferredPort > 0) {
        try {
          await listenOnLoopback(preferredPort);
        } catch {
          await listenOnLoopback(0);
        }
      } else {
        await listenOnLoopback(0);
      }
      srv.unref?.();
      const addr = srv.address();
      bridgeHttpState.bridgePort = typeof addr === 'object' && addr ? Number(addr.port || 0) : 0;
      bridgeHttpState.server = srv;
      if (leaseFilePath && bridgeHttpState.bridgePort > 0 && !hasActiveExternalLeaderLease()) {
        saveLeaseWithPeers({
          pid: process.pid,
          bundleVersion: String(getBundleVersionFn() || ''),
          bridgePort: bridgeHttpState.bridgePort,
          bridgeToken: bridgeHttpState.bridgeToken,
          updatedAtMs: Date.now(),
        });
      }
      return { port: bridgeHttpState.bridgePort, token: bridgeHttpState.bridgeToken };
    })().finally(() => {
      bridgeHttpState.serverStartPromise = null;
    });

    return bridgeHttpState.serverStartPromise;
  }

  async function evaluateOnTarget(wsUrl, expression, timeoutMsOverride = 0, signal = null) {
    const WS = WebSocketImpl || globalThis.WebSocket;
    if (typeof WS !== 'function') {
      throw new Error('WebSocket runtime unavailable');
    }
    if (signal?.aborted) {
      throw new Error('CDP Runtime.evaluate aborted');
    }
    const effectiveTimeoutMs = Math.max(500, Number(timeoutMsOverride) || cdpTimeoutMs);
    let ws = null;
    let timer = null;
    let onAbort = null;
    try {
      ws = new WS(wsUrl);
      const evalResult = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (ok, val) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (ok) resolve(val);
          else reject(val);
        };

        timer = setTimeout(() => {
          finish(false, new Error('CDP Runtime.evaluate timeout'));
        }, effectiveTimeoutMs);

        if (signal && typeof signal.addEventListener === 'function') {
          onAbort = () => finish(false, new Error('CDP Runtime.evaluate aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const onOpen = () => {
          if (settled) return;
          try {
            ws.send(
              JSON.stringify({
                id: 1,
                method: 'Runtime.evaluate',
                params: {
                  expression,
                  returnByValue: true,
                  awaitPromise: true,
                },
              })
            );
          } catch (err) {
            finish(false, err);
          }
        };

        const onMessage = (ev) => {
          if (settled) return;
          try {
            const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
            const msg = JSON.parse(raw);
            if (msg && msg.id === 1) {
              finish(true, msg);
            }
          } catch {
            // 忽略无关事件帧
          }
        };

        const onError = (err) => {
          finish(false, err instanceof Error ? err : new Error('CDP WebSocket error'));
        };

        const onClose = () => {
          finish(false, new Error('CDP WebSocket closed'));
        };

        ws.addEventListener('open', onOpen, { once: true });
        ws.addEventListener('message', onMessage);
        ws.addEventListener('error', onError, { once: true });
        ws.addEventListener('close', onClose, { once: true });
      });
      return evalResult;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }

  async function evaluateSequentialOnTarget(wsUrl, expressions, timeoutMsOverride = 15000) {
    const WS = WebSocketImpl || globalThis.WebSocket;
    if (typeof WS !== 'function') {
      throw new Error('WebSocket runtime unavailable');
    }
    const effectiveTimeoutMs = Math.max(2000, Number(timeoutMsOverride) || 15000);
    let ws = null;
    let timer = null;
    try {
      ws = new WS(wsUrl);
      return await new Promise((resolve, reject) => {
        const results = new Array(expressions.length);
        let idx = 0;
        let settled = false;
        const finish = (ok, val) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (ok) resolve(val);
          else reject(val);
        };
        timer = setTimeout(() => {
          finish(false, new Error('CDP Runtime.evaluate timeout'));
        }, effectiveTimeoutMs);

        const sendNext = () => {
          if (settled) return;
          if (idx >= expressions.length) {
            finish(true, results);
            return;
          }
          const msgId = idx + 1;
          try {
            ws.send(
              JSON.stringify({
                id: msgId,
                method: 'Runtime.evaluate',
                params: {
                  expression: expressions[idx],
                  returnByValue: true,
                  awaitPromise: true,
                },
              })
            );
          } catch (err) {
            finish(false, err);
          }
        };

        ws.addEventListener('open', sendNext, { once: true });
        ws.addEventListener('message', (ev) => {
          if (settled) return;
          try {
            const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
            const msg = JSON.parse(raw);
            if (msg && msg.id === idx + 1) {
              results[idx] = msg;
              const isIntermediate = idx < expressions.length - 1;
              if (isIntermediate && (msg.error || msg.result?.exceptionDetails)) {
                finish(
                  false,
                  new Error(
                    msg.error?.message ||
                      msg.result?.exceptionDetails?.exception?.description ||
                      msg.result?.exceptionDetails?.text ||
                      `CDP sequential chunk ${idx + 1} failed`
                  )
                );
                return;
              }
              idx += 1;
              sendNext();
            }
          } catch {
            // 忽略无关帧
          }
        });
        ws.addEventListener(
          'error',
          (err) => finish(false, err instanceof Error ? err : new Error('CDP WebSocket error')),
          { once: true }
        );
        ws.addEventListener(
          'close',
          () => {
            if (!settled) finish(false, new Error('CDP WebSocket closed'));
          },
          { once: true }
        );
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (ws) {
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }

  async function evaluateScriptOnTarget(wsUrl, script, timeoutMs = 10000) {
    const safeTimeoutMs = Math.max(cdpTimeoutMs, Number(timeoutMs) || 10000);
    if (typeof script !== 'string' || script.length <= CDP_CHUNK_THRESHOLD) {
      return evaluateOnTarget(wsUrl, script, safeTimeoutMs);
    }
    const injectId = `umi_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const idJson = JSON.stringify(injectId);
    const exprs = [
      `(() => {
        window.__agUmInjectBuf = window.__agUmInjectBuf || Object.create(null);
        window.__agUmInjectBuf[${idJson}] = [];
        const t = setTimeout(() => {
          try {
            if (window.__agUmInjectBuf) {
              delete window.__agUmInjectBuf[${idJson}];
              if (Object.keys(window.__agUmInjectBuf).length === 0) delete window.__agUmInjectBuf;
            }
          } catch {}
        }, 30000);
        t?.unref?.();
        return true;
      })()`,
    ];
    for (let off = 0; off < script.length; off += CDP_CHUNK_SIZE) {
      const slice = script.slice(off, off + CDP_CHUNK_SIZE);
      exprs.push(
        `(() => { window.__agUmInjectBuf?.[${idJson}]?.push(${JSON.stringify(slice)}); return true; })()`
      );
    }
    exprs.push(
      `(() => {
        const parts = window.__agUmInjectBuf?.[${idJson}];
        if (window.__agUmInjectBuf) {
          delete window.__agUmInjectBuf[${idJson}];
          if (Object.keys(window.__agUmInjectBuf).length === 0) delete window.__agUmInjectBuf;
        }
        if (!Array.isArray(parts)) return { alive: false, dockKind: '', visible: false };
        const code = parts.join('');
        return (0, eval)(code);
      })()`
    );
    const chunkTimeoutMs = Math.max(safeTimeoutMs, Math.min(30000, 10000 + exprs.length * 600));
    try {
      const resList = await evaluateSequentialOnTarget(wsUrl, exprs, chunkTimeoutMs);
      const lastRes = resList[resList.length - 1] || null;
      const excText = String(
        lastRes?.result?.exceptionDetails?.exception?.description ||
          lastRes?.result?.exceptionDetails?.text ||
          ''
      );
      if (lastRes?.result?.exceptionDetails && /EvalError|unsafe-eval|Content Security Policy/i.test(excText)) {
        return evaluateOnTarget(wsUrl, script, safeTimeoutMs);
      }
      return lastRes;
    } catch (err) {
      await evaluateOnTarget(
        wsUrl,
        `(() => { if (window.__agUmInjectBuf) delete window.__agUmInjectBuf[${idJson}]; })()`,
        1500
      ).catch(() => {});
      throw err;
    }
  }

  function serializeRpcResultsForCdp(rpcResults) {
    if (!Array.isArray(rpcResults) || rpcResults.length === 0) return '[]';
    const hasRaw = rpcResults.some((item) => item && typeof item.__rawDataJson === 'string');
    if (!hasRaw) return JSON.stringify(rpcResults);
    const items = [];
    for (const item of rpcResults) {
      if (item && typeof item.__rawDataJson === 'string') {
        items.push(
          `{"id":${JSON.stringify(String(item.id || ''))},"ok":true,"status":${Number(item.status || 200)},"data":${item.__rawDataJson}}`
        );
      } else {
        items.push(JSON.stringify(item));
      }
    }
    return `[${items.join(',')}]`;
  }

  async function deliverRpcResultsToTarget(wsUrl, rpcResults) {
    const payloadJson = serializeRpcResultsForCdp(rpcResults);
    if (payloadJson.length <= CDP_CHUNK_THRESHOLD) {
      const deliverExpr = `${windowOverlayRef}?.[${overlayMethods.deliverRpc}]?.(${payloadJson})`;
      await evaluateOnTarget(wsUrl, deliverExpr);
      return;
    }
    const deliveryId = `umd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const idJson = JSON.stringify(deliveryId);
    const exprs = [
      `(() => {
        window.__agUmDeliverBuf = window.__agUmDeliverBuf || Object.create(null);
        window.__agUmDeliverBuf[${idJson}] = [];
        const t = setTimeout(() => {
          try {
            if (window.__agUmDeliverBuf) {
              delete window.__agUmDeliverBuf[${idJson}];
              if (Object.keys(window.__agUmDeliverBuf).length === 0) delete window.__agUmDeliverBuf;
            }
          } catch {}
        }, 30000);
        t?.unref?.();
        return true;
      })()`,
    ];
    for (let off = 0; off < payloadJson.length; off += CDP_CHUNK_SIZE) {
      const slice = payloadJson.slice(off, off + CDP_CHUNK_SIZE);
      exprs.push(`(() => { window.__agUmDeliverBuf?.[${idJson}]?.push(${JSON.stringify(slice)}); return true; })()`);
    }
    exprs.push(
      `(() => {
        const b = window.__agUmDeliverBuf?.[${idJson}];
        if (window.__agUmDeliverBuf) {
          delete window.__agUmDeliverBuf[${idJson}];
          if (Object.keys(window.__agUmDeliverBuf).length === 0) delete window.__agUmDeliverBuf;
        }
        if (!Array.isArray(b)) return false;
        const parsed = JSON.parse(b.join(''));
        return ${windowOverlayRef}?.[${overlayMethods.deliverRpc}]?.(parsed);
      })()`
    );
    const chunkTimeoutMs = Math.max(cdpTimeoutMs, Math.min(30000, 8000 + exprs.length * 400));
    try {
      await evaluateSequentialOnTarget(wsUrl, exprs, chunkTimeoutMs);
    } catch (err) {
      await evaluateOnTarget(
        wsUrl,
        `(() => { if (window.__agUmDeliverBuf) delete window.__agUmDeliverBuf[${idJson}]; })()`,
        1500
      ).catch(() => {});
      throw err;
    }
  }

  return { loadNodeDeps, invokeApiHandler, executeRpcBatch, ensureBridgeServer, evaluateOnTarget, evaluateSequentialOnTarget, evaluateScriptOnTarget, deliverRpcResultsToTarget };
}
