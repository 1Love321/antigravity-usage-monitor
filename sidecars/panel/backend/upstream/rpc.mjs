/**
 * @fileoverview Antigravity Language Server Connect RPC 客户端与官方配额摘要缓存。
 *
 * 负责：
 * 1. 向本地或 SSH 远端窗口对应的 Language Server 发起带 CSRF 鉴权与超时保护的 Connect RPC 调用 (`callLsRpc`)；
 * 2. 对远端 SSH 端点采用双层传输：
 *    - Tier-1：严格限定回环地址 (`127.0.0.1`/`localhost`/`::1`) 的 HTTP/HTTPS 直连（HTTPS 仅对回环允许宿主自签证书）；
 *    - Tier-2：Tier-1 不可用或鉴权依赖 Electron Partition Cookie / 2.33.0+ 省略 `csrfToken` 时，
 *      自动熔断并回退至窗口内同源 `window.fetch` / `/connect-websocket`（通过 CDP 按需执行）；
 * 3. 拉取并按端点隔离缓存 `RetrieveUserQuotaSummary` 官方实时配额摘要与 `GetAvailableModels` 模型目录。
 */


import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLI_QUOTA_FALLBACK_CACHE_FILE, lsRuntimeEndpoint } from '../core/environment.mjs';
import { resolveSharedGeminiBaseDir } from '../core/paths.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import {
  getEndpointQuotaCache,
  getRemoteEndpointTargetWsUrls,
  getRemoteWindowRpcInvoker,
  markRemoteEndpointPreferTier2,
  shouldRemoteEndpointPreferTier2,
} from './endpoints.mjs';
import { ensureLsEndpointDiscovered, probeCliUsageQuotaSummary } from './discovery.mjs';

const QUOTA_CACHE_TTL_MS = 10_000;

const QUOTA_RETRY_COOLDOWN_MS = 5_000;

const REMOTE_HTTPS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

const REMOTE_ALLOWED_LS_METHODS = new Set([
  'GetUserStatus',
  'GetAvailableModels',
  'GetAllCascadeTrajectories',
  'GetCascadeTrajectory',
  'GetCascadeTrajectorySteps',
  'GetCascadeTrajectoryGeneratorMetadata',
  'RetrieveUserQuotaSummary',
]);

let contextModelCatalog = null;

let loopbackHttpsModulePromise = null;

let customLoopbackHttpsRequester = null;

export function setLoopbackHttpsRequester(requester) {
  customLoopbackHttpsRequester = typeof requester === 'function' ? requester : null;
}

export function isStrictLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

async function getLoopbackHttpsRequestFn() {
  if (customLoopbackHttpsRequester) return customLoopbackHttpsRequester;
  if (typeof globalThis !== 'undefined' && typeof globalThis.__agLoopbackHttpsRequest === 'function') {
    return globalThis.__agLoopbackHttpsRequest;
  }
  if (!loopbackHttpsModulePromise) {
    loopbackHttpsModulePromise = import('node:https')
      .then((mod) => (mod.default || mod)?.request || null)
      .catch(() => null);
  }
  return loopbackHttpsModulePromise;
}

export async function postLoopbackHttpsJson(
  urlStr,
  csrfToken,
  bodyText,
  timeoutMs,
  extraHeaders = null
) {
  const parsed = new URL(urlStr);
  if (!isStrictLoopbackUrl(urlStr) || parsed.protocol !== 'https:') {
    throw new Error('Refusing non-loopback HTTPS request');
  }
  const baseHeaders = {
    'Content-Type': 'application/json',
    ...(csrfToken ? { 'x-codeium-csrf-token': csrfToken } : {}),
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
  };
  const requestFn = await getLoopbackHttpsRequestFn();
  if (typeof requestFn !== 'function') {
    return fetch(urlStr, {
      method: 'POST',
      headers: baseHeaders,
      body: bodyText,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let wallTimer = null;
    const clearWallTimer = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearWallTimer();
      reject(err);
    };
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    const req = requestFn(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: Number(parsed.port || 443),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        rejectUnauthorized: false,
        headers: {
          ...baseHeaders,
          'Content-Length': bodyBuf.length,
        },
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > REMOTE_HTTPS_MAX_RESPONSE_BYTES) {
            const sizeErr = new Error('Remote LS response exceeded size limit');
            finishErr(sizeErr);
            req.destroy(sizeErr);
            return;
          }
          chunks.push(chunk);
        });
        res.on('aborted', () => {
          finishErr(new Error('Remote LS HTTPS response aborted'));
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearWallTimer();
          const status = Number(res.statusCode || 0);
          const rawText = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => JSON.parse(rawText || '{}'),
            text: async () => rawText,
          });
        });
        res.on('error', finishErr);
      }
    );

    wallTimer = setTimeout(() => {
      const timeoutErr = new Error(`Remote LS HTTPS timeout (${timeoutMs}ms)`);
      finishErr(timeoutErr);
      req.destroy(timeoutErr);
    }, timeoutMs);
    wallTimer?.unref?.();

    req.setTimeout(timeoutMs, () => {
      const timeoutErr = new Error(`Remote LS HTTPS timeout (${timeoutMs}ms)`);
      finishErr(timeoutErr);
      req.destroy(timeoutErr);
    });
    req.on('error', finishErr);
    req.write(bodyBuf);
    req.end();
  });
}

export function getContextModelCatalog(endpoint = null) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  if (isRemote) {
    const baseUrl = endpoint.baseUrl || endpoint.origin || '';
    const csrfToken = endpoint.csrfToken || '';
    const cached = endpoint.contextModelCatalog;
    if (
      !cached ||
      cached.baseUrl !== baseUrl ||
      cached.csrfToken !== csrfToken ||
      Date.now() >= cached.expiresAt
    ) {
      endpoint.contextModelCatalog = {
        baseUrl,
        csrfToken,
        expiresAt: Date.now() + 30000,
        promise: callLsRpc('GetAvailableModels', {}, 2500, endpoint)
          .then((data) => data?.response?.models)
          .catch(() => null),
      };
    }
    return endpoint.contextModelCatalog.promise;
  }

  const { baseUrl, csrfToken } = lsRuntimeEndpoint;
  if (
    !contextModelCatalog ||
    contextModelCatalog.baseUrl !== baseUrl ||
    contextModelCatalog.csrfToken !== csrfToken ||
    Date.now() >= contextModelCatalog.expiresAt
  ) {
    contextModelCatalog = {
      baseUrl,
      csrfToken,
      expiresAt: Date.now() + 30000,
      promise: callLsRpc('GetAvailableModels', {}, 1500)
        .then((data) => data?.response?.models)
        .catch(() => null),
    };
  }
  return contextModelCatalog.promise;
}

async function postLsRpcOnce(baseUrl, csrfToken, method, body, timeoutMs) {
  return fetch(`${baseUrl}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-codeium-csrf-token': csrfToken || '',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

const REMOTE_TIER2_MIN_REMAINING_MS = 1500;

async function callRemoteEndpointLsRpc(endpoint, method, body, timeoutMs) {
  if (!REMOTE_ALLOWED_LS_METHODS.has(method)) {
    throw new Error(`RPC method ${method} is not allowed on remote endpoints`);
  }
  const safeTimeoutMs = Math.max(1000, Number(timeoutMs) || 5000);
  const deadlineMs = Date.now() + safeTimeoutMs;
  const baseUrl = String(endpoint.baseUrl || endpoint.origin || '').trim().replace(/\/+$/, '');
  const csrfToken = String(endpoint.csrfToken || '').trim();
  const windowInvoker = getRemoteWindowRpcInvoker();
  const tier1Only = endpoint.tier1Only === true;
  const hasTier2Targets =
    !tier1Only &&
    typeof windowInvoker === 'function' &&
    (!(endpoint.targets instanceof Map) ||
      endpoint.targets.size === 0 ||
      getRemoteEndpointTargetWsUrls(endpoint).length > 0);
  const canTryTier1 =
    Boolean(baseUrl) &&
    isStrictLoopbackUrl(baseUrl) &&
    (Boolean(csrfToken) || endpoint.tier1Verified === true) &&
    (!shouldRemoteEndpointPreferTier2(endpoint) || !hasTier2Targets);

  let tier1Err = null;
  if (canTryTier1) {
    try {
      const urlStr = `${baseUrl}/exa.language_server_pb.LanguageServerService/${method}`;
      const bodyText = JSON.stringify(body || {});
      const res = urlStr.startsWith('https://')
        ? await postLoopbackHttpsJson(urlStr, csrfToken, bodyText, safeTimeoutMs)
        : await postLsRpcOnce(baseUrl, csrfToken, method, body || {}, safeTimeoutMs);
      if (res?.ok) {
        return await res.json();
      }
      const status = Number(res?.status || 0);
      const text = await res?.text?.().catch(() => '') || '';
      tier1Err = new Error(`Remote RPC ${method} failed (${status}): ${text}`);
      const isTransportAuthOrRouteMiss =
        status === 0 ||
        status === 401 ||
        status === 403 ||
        (status === 404 && method !== 'GetCascadeTrajectory');
      if (isTransportAuthOrRouteMiss && hasTier2Targets) {
        markRemoteEndpointPreferTier2(endpoint);
      } else {
        // 业务级 4xx 或当前无可用 Tier-2 窗口目标时直接上抛，避免在无 Tier-2 目标时进入 60s 静默黑洞
        throw tier1Err;
      }
    } catch (err) {
      if (err === tier1Err) {
        throw err;
      }
      tier1Err = err;
      if (hasTier2Targets) {
        markRemoteEndpointPreferTier2(endpoint);
      }
    }
  }

  if (hasTier2Targets) {
    const remainingMs = canTryTier1 ? deadlineMs - Date.now() : safeTimeoutMs;
    if (!canTryTier1 || remainingMs >= REMOTE_TIER2_MIN_REMAINING_MS) {
      return windowInvoker(
        endpoint,
        method,
        body || {},
        Math.max(1000, Math.min(safeTimeoutMs, remainingMs))
      );
    }
  }

  if (tier1Err) {
    throw tier1Err;
  }
  throw new Error(`Remote LS transport unavailable for endpoint ${endpoint.id}`);
}

function isRpcTimeoutError(err) {
  if (!err || typeof err !== 'object') return false;
  const name = String(err.name || '');
  const code = String(err.code || err.cause?.code || '');
  const msg = String(err.message || '');
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ABORT_ERR' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    /\b(?:timed?\s*out|timeout|aborted due to timeout)\b/i.test(msg)
  );
}

/**
 * 调用本地或远端 SSH `LanguageServerService` 的指定 RPC 方法（本地支持按需发现与宿主重启重连）。
 *
 * @param {string} method RPC 方法名（如 `'GetUserStatus'`、`'GetCascadeTrajectory'`）
 * @param {object} [body={}] 请求 JSON 载荷
 * @param {number} [timeoutMs=5000] 超时时间（毫秒）
 * @param {object|null} [endpoint=null] 可选远端端点对象；缺省调用本机 LS
 * @returns {Promise<object>}
 */
export async function callLsRpc(method, body = {}, timeoutMs = 5000, endpoint = null) {
  if (endpoint && endpoint.isRemote) {
    return callRemoteEndpointLsRpc(endpoint, method, body, timeoutMs);
  }

  if (!lsRuntimeEndpoint.baseUrl && lsRuntimeEndpoint.addr !== 'test.invalid') {
    await ensureLsEndpointDiscovered({ force: false });
  }
  if (!lsRuntimeEndpoint.baseUrl) {
    throw new Error('Language Server address (ANTIGRAVITY_LS_ADDRESS) is not configured');
  }

  const prevAddr = lsRuntimeEndpoint.addr;
  const prevToken = lsRuntimeEndpoint.csrfToken;
  let res;
  try {
    res = await postLsRpcOnce(
      lsRuntimeEndpoint.baseUrl,
      lsRuntimeEndpoint.csrfToken,
      method,
      body,
      timeoutMs
    );
  } catch (netErr) {
    if (lsRuntimeEndpoint.addr !== 'test.invalid' && !isRpcTimeoutError(netErr)) {
      const refreshed = await ensureLsEndpointDiscovered({ force: true });
      if (
        refreshed &&
        (lsRuntimeEndpoint.addr !== prevAddr || lsRuntimeEndpoint.csrfToken !== prevToken)
      ) {
        res = await postLsRpcOnce(
          lsRuntimeEndpoint.baseUrl,
          lsRuntimeEndpoint.csrfToken,
          method,
          body,
          timeoutMs
        );
      } else {
        throw netErr;
      }
    } else {
      throw netErr;
    }
  }

  if (!res.ok && (res.status === 401 || res.status === 403) && lsRuntimeEndpoint.addr !== 'test.invalid') {
    const refreshed = await ensureLsEndpointDiscovered({ force: true });
    if (
      refreshed &&
      (lsRuntimeEndpoint.addr !== prevAddr || lsRuntimeEndpoint.csrfToken !== prevToken)
    ) {
      res = await postLsRpcOnce(
        lsRuntimeEndpoint.baseUrl,
        lsRuntimeEndpoint.csrfToken,
        method,
        body,
        timeoutMs
      );
    }
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`RPC ${method} failed (${res.status}): ${text}`);
  }
  return res.json();
}

/**
 * 获取官方实时配额摘要（`RetrieveUserQuotaSummary`），按端点与账号隔离短期缓存。
 *
 * @param {boolean} [forceRefresh=false] 是否强制穿透本地缓存与失败冷却
 * @param {string} [accountName=''] 发起查询时宿主报告的账号，用于隔离配额缓存
 * @param {object|null} [endpoint=null] 可选远端端点对象
 * @returns {Promise<{data: object|null, fetchedAtMs: number, isStale: boolean, refreshFailed: boolean, error: string|null, fromCache: boolean}>}
 */
const RPC_CLI_BILLING_CACHE = {
  checkedAtMs: 0,
  filePath: '',
  mtimeMs: -1,
  providerMode: '',
};

/**
 * 读取 Antigravity CLI (`~/.gemini/antigravity-cli/settings.json`) 显式声明的计费提供商模式：
 * 仅认配置文件中的显式 `modelProvider`（绝不读取全局环境变量 `GEMINI_API_KEY` / `GOOGLE_GENAI_USE_VERTEXAI`，
 * 避免系统给其他工具配置的环境变量误触发桌面端外部通道提示）。
 * 返回 `'vertex_ai'` | `'gemini_api'` | `''`（带 5s mtime 轻量缓存，零阻塞轮询）。
 */
export function readCliBillingProviderMode(env = process.env) {
  const nowMs = Date.now();
  const baseDir = resolveSharedGeminiBaseDir(env, homedir());
  const cliSettingsPath = join(baseDir, 'antigravity-cli', 'settings.json');
  if (
    RPC_CLI_BILLING_CACHE.filePath === cliSettingsPath &&
    nowMs - RPC_CLI_BILLING_CACHE.checkedAtMs < 5000
  ) {
    return RPC_CLI_BILLING_CACHE.providerMode || '';
  }

  RPC_CLI_BILLING_CACHE.checkedAtMs = nowMs;
  RPC_CLI_BILLING_CACHE.filePath = cliSettingsPath;
  let mtimeMs = 0;
  try {
    mtimeMs = Number(statSync(cliSettingsPath).mtimeMs || 0);
  } catch {
    mtimeMs = 0;
  }
  if (mtimeMs <= 0) {
    RPC_CLI_BILLING_CACHE.mtimeMs = 0;
    RPC_CLI_BILLING_CACHE.providerMode = '';
    return '';
  }
  if (mtimeMs !== RPC_CLI_BILLING_CACHE.mtimeMs) {
    RPC_CLI_BILLING_CACHE.mtimeMs = mtimeMs;
    const raw = loadJson(cliSettingsPath, null);
    const mp = String(
      raw?.modelProvider || raw?.security?.auth?.selectedType || raw?.auth?.type || ''
    )
      .trim()
      .toLowerCase();
    RPC_CLI_BILLING_CACHE.providerMode =
      mp === 'vertex' || mp === 'vertex-ai' || mp === 'vertexai'
        ? 'vertex_ai'
        : mp === 'gemini' || mp === 'gemini-api-key' || mp === 'api-key'
          ? 'gemini_api'
          : '';
  }
  return RPC_CLI_BILLING_CACHE.providerMode || '';
}

export async function getOfficialQuotaSummary(forceRefresh = false, accountName = '', endpoint = null) {
  const qCache = getEndpointQuotaCache(endpoint);
  if (qCache.accountName !== accountName) {
    Object.assign(qCache, {
      accountName,
      accountGeneration: qCache.accountGeneration + 1,
      ts: 0,
      lastAttemptTs: 0,
      data: null,
      geminiApiKeyStatus: null,
      vertexAdcActive: false,
      error: null,
      inFlight: null,
    });
  }
  const generation = qCache.accountGeneration;
  const now = Date.now();
  if (!forceRefresh && qCache.data && now - qCache.ts < QUOTA_CACHE_TTL_MS) {
    return {
      data: qCache.data,
      geminiApiKeyStatus: qCache.geminiApiKeyStatus || null,
      vertexAdcActive: Boolean(qCache.vertexAdcActive),
      fetchedAtMs: qCache.ts,
      isStale: false,
      refreshFailed: false,
      error: null,
      fromCache: true,
    };
  }
  if (
    !forceRefresh &&
    qCache.lastAttemptTs > 0 &&
    now - qCache.lastAttemptTs < QUOTA_RETRY_COOLDOWN_MS &&
    qCache.error
  ) {
    return {
      data: qCache.data,
      geminiApiKeyStatus: qCache.geminiApiKeyStatus || null,
      vertexAdcActive: Boolean(qCache.vertexAdcActive),
      fetchedAtMs: qCache.ts || 0,
      isStale: Boolean(qCache.data),
      refreshFailed: true,
      error: qCache.error,
      fromCache: true,
    };
  }
  if (qCache.inFlight && qCache.inFlight.generation === generation) {
    return qCache.inFlight.promise;
  }

  qCache.lastAttemptTs = now;
  const isRemoteEp = Boolean(endpoint && endpoint.isRemote);
  const flight = { generation, promise: null };
  flight.promise = (async () => {
    try {
      const [res, statusWrap, keyRes] = await Promise.all([
        callLsRpc('RetrieveUserQuotaSummary', { forceRefresh: true }, 6000, endpoint),
        callLsRpc('GetUserStatus', {}, 2500, endpoint),
        isRemoteEp
          ? Promise.resolve(null)
          : callLsRpc('GetGeminiApiKeyStatus', {}, 1500, endpoint).catch(() => null),
      ]);
      const userStatus = statusWrap?.userStatus;
      if ((userStatus?.email || userStatus?.name || '') !== accountName) return {};
      if (generation !== qCache.accountGeneration) return {};
      const keyPayload = keyRes?.response !== undefined ? keyRes.response : keyRes;
      // 查询失败时保留未知状态，不能把超时当作用户停用了密钥。
      const geminiApiKeyStatus = keyPayload == null ? null : {
        active: Boolean(keyPayload?.active || userStatus?.isUsingLocalGeminiApiKey),
        hasSavedKey: Boolean(keyPayload?.hasSavedKey || userStatus?.isUsingLocalGeminiApiKey),
        savedKeySuffix: String(keyPayload?.savedKeySuffix || '').trim(),
        savedKeyLength: Math.max(0, Number(keyPayload?.savedKeyLength || 0)),
      };
      const vertexAdcActive = Boolean(userStatus?.isAdc);
      qCache.geminiApiKeyStatus = geminiApiKeyStatus;
      qCache.vertexAdcActive = vertexAdcActive;
      const payload = res?.response !== undefined ? res.response : res;
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const normalized =
          Array.isArray(payload.groups) || Array.isArray(payload.buckets)
            ? payload
            : { ...payload, groups: [] };
        qCache.ts = now;
        qCache.data = normalized;
        qCache.error = null;
        return {
          data: normalized,
          geminiApiKeyStatus,
          vertexAdcActive,
          fetchedAtMs: now,
          isStale: false,
          refreshFailed: false,
          error: null,
          fromCache: false,
        };
      }
      qCache.error = 'Quota summary empty';
    } catch (err) {
      if (generation !== qCache.accountGeneration) return {};
      console.error(`RetrieveUserQuotaSummary failed: ${err.message}`);
      qCache.error = err.message;
    }
    return {
      data: qCache.data,
      geminiApiKeyStatus: qCache.geminiApiKeyStatus || null,
      vertexAdcActive: Boolean(qCache.vertexAdcActive),
      fetchedAtMs: qCache.ts || 0,
      isStale: Boolean(qCache.data),
      refreshFailed: true,
      error: qCache.error || 'Quota RPC unavailable',
      fromCache: false,
    };
  })().finally(() => {
    if (qCache.inFlight === flight) qCache.inFlight = null;
  });
  qCache.inFlight = flight;
  return flight.promise;
}

const CLI_QUOTA_FALLBACK_TTL_MS = 5 * 60 * 1000;
const CLI_QUOTA_FALLBACK_DISK_MAX_AGE_MS = 24 * 3600 * 1000;
const CLI_QUOTA_FALLBACK_FAIL_COOLDOWN_MS = 2 * 60 * 1000;
const CLI_QUOTA_FALLBACK_MISSING_COOLDOWN_MS = 5 * 60 * 1000;
const CLI_QUOTA_FALLBACK_FORCE_MIN_INTERVAL_MS = 15 * 1000;

const cliFallbackQuotaCache = {
  loadedFromDisk: false,
  ts: 0,
  lastAttemptTs: 0,
  lastErrorCooldownMs: CLI_QUOTA_FALLBACK_FAIL_COOLDOWN_MS,
  data: null,
  error: null,
  inFlight: null,
  notInstalled: false,
};

function isValidCliQuotaPayload(payload) {
  return Boolean(
    payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      Array.isArray(payload.groups) &&
      payload.groups.length > 0
  );
}

function hydrateCliFallbackQuotaFromDisk(cacheFilePath, nowMs) {
  if (cliFallbackQuotaCache.loadedFromDisk) return;
  cliFallbackQuotaCache.loadedFromDisk = true;
  if (!cacheFilePath) return;
  try {
    const saved = loadJson(cacheFilePath, null);
    const fetchedAtMs = Number(saved?.fetchedAtMs || 0);
    if (
      saved &&
      Number.isFinite(fetchedAtMs) &&
      fetchedAtMs > 0 &&
      nowMs - fetchedAtMs <= CLI_QUOTA_FALLBACK_DISK_MAX_AGE_MS &&
      isValidCliQuotaPayload(saved.data)
    ) {
      cliFallbackQuotaCache.ts = fetchedAtMs;
      cliFallbackQuotaCache.data = saved.data;
    }
  } catch {
    // 忽略损坏的磁盘配额缓存
  }
}

export function resetCliFallbackQuotaCache() {
  cliFallbackQuotaCache.loadedFromDisk = false;
  cliFallbackQuotaCache.ts = 0;
  cliFallbackQuotaCache.lastAttemptTs = 0;
  cliFallbackQuotaCache.lastErrorCooldownMs = CLI_QUOTA_FALLBACK_FAIL_COOLDOWN_MS;
  cliFallbackQuotaCache.data = null;
  cliFallbackQuotaCache.error = null;
  cliFallbackQuotaCache.inFlight = null;
  cliFallbackQuotaCache.notInstalled = false;
}

/**
 * 无头/WSL 纯 CLI 环境的非阻塞 SWR 官方配额回退器。
 * - 优先秒返内存或磁盘持久化缓存（300s TTL），绝不阻塞 `/api/telemetry` 轮询；
 * - 缓存缺失、过期或手动强制刷新时在后台单飞触发 `agy -p "/usage" --output-format json`；
 * - 刷新完成后落盘并回调 `onUpdate` 失效遥测快路径缓存，下一次轮询立即呈现最新配额。
 *
 * @param {boolean} [forceRefresh=false]
 * @param {{
 *   onUpdate?: (() => void) | null,
 *   probeFn?: (opts?: object) => Promise<{ ok: boolean, data?: object, notInstalled?: boolean, error?: string }>,
 *   cacheFilePath?: string,
 *   nowMs?: number,
 *   waitForRefresh?: boolean,
 * }} [options]
 * @returns {Promise<{data: object|null, fetchedAtMs: number, isStale: boolean, refreshFailed: boolean, error: string|null, fromCache: boolean, source: string}|null>}
 */
export async function getCliFallbackQuotaSummary(forceRefresh = false, options = {}) {
  const hasFixedNow = Number.isFinite(Number(options?.nowMs));
  const readNowMs = () => (hasFixedNow ? Number(options.nowMs) : Date.now());
  const nowMs = readNowMs();
  const isCustomCachePath = typeof options?.cacheFilePath === 'string';
  const cacheFilePath = isCustomCachePath
    ? options.cacheFilePath
    : lsRuntimeEndpoint.addr === 'test.invalid'
      ? ''
      : CLI_QUOTA_FALLBACK_CACHE_FILE;
  const probeFn = typeof options?.probeFn === 'function' ? options.probeFn : probeCliUsageQuotaSummary;
  const onUpdate = typeof options?.onUpdate === 'function' ? options.onUpdate : null;

  hydrateCliFallbackQuotaFromDisk(cacheFilePath, nowMs);

  const hasData = isValidCliQuotaPayload(cliFallbackQuotaCache.data);
  const ageMs = hasData ? Math.max(0, nowMs - cliFallbackQuotaCache.ts) : Infinity;
  const isFresh = hasData && ageMs < CLI_QUOTA_FALLBACK_TTL_MS;

  if (!forceRefresh && isFresh) {
    return {
      data: cliFallbackQuotaCache.data,
      fetchedAtMs: cliFallbackQuotaCache.ts,
      isStale: false,
      refreshFailed: false,
      error: null,
      fromCache: true,
      source: 'cli-usage',
    };
  }

  const sinceLastAttemptMs =
    cliFallbackQuotaCache.lastAttemptTs > 0
      ? Math.max(0, nowMs - cliFallbackQuotaCache.lastAttemptTs)
      : Infinity;
  const inErrorCooldown =
    !forceRefresh &&
    Boolean(cliFallbackQuotaCache.error) &&
    sinceLastAttemptMs < cliFallbackQuotaCache.lastErrorCooldownMs;
  const inForceThrottle =
    forceRefresh && sinceLastAttemptMs < CLI_QUOTA_FALLBACK_FORCE_MIN_INTERVAL_MS;

  if (!cliFallbackQuotaCache.inFlight && !inErrorCooldown && !inForceThrottle) {
    cliFallbackQuotaCache.lastAttemptTs = nowMs;
    const flight = Promise.resolve()
      .then(() => probeFn())
      .then((res) => {
        if (res?.ok && isValidCliQuotaPayload(res.data)) {
          const completedAtMs = readNowMs();
          cliFallbackQuotaCache.ts = completedAtMs;
          cliFallbackQuotaCache.data = res.data;
          cliFallbackQuotaCache.error = null;
          cliFallbackQuotaCache.notInstalled = false;
          cliFallbackQuotaCache.lastErrorCooldownMs = CLI_QUOTA_FALLBACK_FAIL_COOLDOWN_MS;
          if (cacheFilePath) {
            try {
              saveJson(cacheFilePath, {
                version: 1,
                fetchedAtMs: completedAtMs,
                data: res.data,
              });
            } catch {
              // 磁盘缓存落盘失败不影响内存态
            }
          }
          if (onUpdate) {
            try {
              onUpdate();
            } catch {
              // 忽略外部缓存失效回调异常
            }
          }
          return;
        }
        cliFallbackQuotaCache.notInstalled = Boolean(res?.notInstalled);
        cliFallbackQuotaCache.error = res?.error || 'agy /usage probe failed';
        cliFallbackQuotaCache.lastErrorCooldownMs = res?.notInstalled
          ? CLI_QUOTA_FALLBACK_MISSING_COOLDOWN_MS
          : CLI_QUOTA_FALLBACK_FAIL_COOLDOWN_MS;
      })
      .catch((err) => {
        cliFallbackQuotaCache.error = err?.message || 'agy /usage probe failed';
        cliFallbackQuotaCache.lastErrorCooldownMs = CLI_QUOTA_FALLBACK_FAIL_COOLDOWN_MS;
      })
      .finally(() => {
        if (cliFallbackQuotaCache.inFlight === flight) {
          cliFallbackQuotaCache.inFlight = null;
        }
      });
    cliFallbackQuotaCache.inFlight = flight;
  }

  if (options?.waitForRefresh === true && cliFallbackQuotaCache.inFlight) {
    await cliFallbackQuotaCache.inFlight;
  }

  if (isValidCliQuotaPayload(cliFallbackQuotaCache.data)) {
    const refreshedAgeMs = Math.max(0, readNowMs() - cliFallbackQuotaCache.ts);
    const stillStale = refreshedAgeMs >= CLI_QUOTA_FALLBACK_TTL_MS;
    return {
      data: cliFallbackQuotaCache.data,
      fetchedAtMs: cliFallbackQuotaCache.ts,
      isStale: stillStale,
      refreshFailed: Boolean(cliFallbackQuotaCache.error && !cliFallbackQuotaCache.inFlight),
      error: cliFallbackQuotaCache.inFlight ? null : cliFallbackQuotaCache.error,
      fromCache: true,
      source: 'cli-usage',
    };
  }

  if (cliFallbackQuotaCache.notInstalled) {
    return null;
  }

  return {
    data: null,
    fetchedAtMs: 0,
    isStale: false,
    refreshFailed: Boolean(cliFallbackQuotaCache.error && !cliFallbackQuotaCache.inFlight),
    error: cliFallbackQuotaCache.inFlight ? null : cliFallbackQuotaCache.error,
    fromCache: false,
    source: 'cli-usage',
  };
}

/**
 * 独立 WebUI 启动预热：无头/WSL 环境下若启动时未探测到 LS 端点，立即后台触发一次单飞 `/usage` 预热。
 */
export function warmCliFallbackQuotaSummary(options = {}) {
  if (lsRuntimeEndpoint.addr === 'test.invalid' && !options?.probeFn) {
    return null;
  }
  return getCliFallbackQuotaSummary(false, options).catch(() => null);
}

function isLsRunStatusBusy(rawStatus) {
  const s = String(rawStatus || '').trim().toUpperCase();
  return s === 'CASCADE_RUN_STATUS_RUNNING' || s === 'CASCADE_RUN_STATUS_CANCELING' || s === 'RUN_STATE_RUNNING' || s === 'RUN_STATE_CANCELLING';
}

function isStepWaitingOrRunning(step) {
  const st = String(step?.status || '').trim().toUpperCase();
  return st.includes('RUNNING') || st.includes('WAITING') || st.includes('PENDING');
}

function isCompactUserInputStep(step) {
  const ui = step?.userInput;
  if (!ui || typeof ui !== 'object') return false;
  const items = Array.isArray(ui.items) ? ui.items : [];
  for (const entry of items) {
    const sc = entry?.item?.slashCommand?.info || entry?.slashCommand?.info;
    if (String(sc?.name || '').trim().toLowerCase() === 'compact') return true;
    if (/^\s*\/compact\b/i.test(String(entry?.text || ''))) return true;
  }
  return /^\s*\/compact\b/i.test(String(ui.userResponse || ''));
}

function findSummaryParentId(summary) {
  return String(
    summary?.rootConversationId ||
      summary?.parentConversationId ||
      summary?.trajectoryMetadata?.rootConversationId ||
      summary?.trajectoryMetadata?.parentConversationId ||
      ''
  ).trim();
}

/**
 * 面向本机直连 Language Server 执行主会话原生 `/compact` 压缩（高风险扩展、不修改 `app.asar`）。
 *
 * 在下发 `SendUserCascadeMessage` 前执行实时原子复核：
 * 1. 严格拒绝远端端点（不放开 `REMOTE_ALLOWED_LS_METHODS`）；
 * 2. 经 `GetAllCascadeTrajectories` 确认目标为主会话、空闲且无运行中子代理；
 * 3. 经 `GetCascadeTrajectorySteps(stepOffset)` 确认末步非压缩/非等待审批，并原样提取末轮 `userConfig` 和 `userAgentSpec` 保持 Prompt Cache 前缀一致；
 * 4. 经 `GetSlashCommands` 确认宿主启用系统 `compact` 命令后再下发，避免退化为普通聊天文本。
 */
export async function dispatchLocalPromptCacheCompactViaLsRpc({
  cascadeId,
  endpoint = null,
  callLsRpcFn = callLsRpc,
  timeoutMs = 8000,
} = {}) {
  if (endpoint && endpoint.isRemote) {
    return { ok: false, status: 'unsupported', reason: 'remote_endpoint_readonly' };
  }
  const cleanId = String(cascadeId || '').trim();
  if (!cleanId) {
    return { ok: false, status: 'skipped', reason: 'missing_cascade_id' };
  }
  const isDefaultRpc = callLsRpcFn === callLsRpc;
  if (isDefaultRpc) {
    if (!lsRuntimeEndpoint.baseUrl && lsRuntimeEndpoint.addr !== 'test.invalid') {
      await ensureLsEndpointDiscovered({ force: false }).catch(() => false);
    }
    if (!lsRuntimeEndpoint.baseUrl) {
      return { ok: false, status: 'unsupported', reason: 'ls_unavailable' };
    }
  }

  let allTraj;
  try {
    allTraj = await callLsRpcFn('GetAllCascadeTrajectories', {}, 4000, null);
  } catch (err) {
    return { ok: false, status: 'failed', reason: `list_failed:${String(err?.message || err).slice(0, 100)}` };
  }
  const summaries =
    allTraj?.trajectorySummaries && typeof allTraj.trajectorySummaries === 'object'
      ? allTraj.trajectorySummaries
      : {};
  const targetLower = cleanId.toLowerCase();
  let matchedId = '';
  let targetSummary = null;
  for (const [id, sum] of Object.entries(summaries)) {
    if (String(id).toLowerCase() === targetLower) {
      matchedId = id;
      targetSummary = sum;
      break;
    }
  }
  if (!matchedId || !targetSummary) {
    return { ok: false, status: 'skipped', reason: 'conversation_not_found' };
  }
  const ownParent = findSummaryParentId(targetSummary).toLowerCase();
  if (ownParent && ownParent !== targetLower) {
    return { ok: false, status: 'skipped', reason: 'not_main_conversation' };
  }
  if (isLsRunStatusBusy(targetSummary.status)) {
    return { ok: false, status: 'skipped', reason: 'main_running' };
  }
  for (const [id, sum] of Object.entries(summaries)) {
    if (String(id).toLowerCase() === targetLower) continue;
    const pId = findSummaryParentId(sum).toLowerCase();
    if (pId === targetLower && isLsRunStatusBusy(sum?.status)) {
      return { ok: false, status: 'skipped', reason: 'subagent_running' };
    }
  }

  let cascadeConfig = null;
  let customAgentSpec = null;
  const stepCount = Math.max(0, Number(targetSummary.stepCount || 0));
  const rawLastUiIdx = Number(targetSummary.lastUserInputStepIndex);
  const stepOffset = Number.isFinite(rawLastUiIdx) && rawLastUiIdx >= 0
    ? Math.floor(rawLastUiIdx)
    : Math.max(0, stepCount - 30);
  if (stepCount > 0) {
    try {
      const stepsRes = await callLsRpcFn(
        'GetCascadeTrajectorySteps',
        {
          cascadeId: matchedId,
          stepOffset,
          verbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
        },
        5000,
        null
      );
      const steps = Array.isArray(stepsRes?.steps) ? stepsRes.steps : [];
      let lastLiveStep = null;
      let lastUserInputStep = null;
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        const st = steps[i];
        if (!st || String(st.status || '').toUpperCase().includes('REVERTED')) continue;
        if (isStepWaitingOrRunning(st)) {
          return { ok: false, status: 'skipped', reason: 'step_busy_or_waiting' };
        }
        if (!lastLiveStep) lastLiveStep = st;
        if (!lastUserInputStep && st.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
          lastUserInputStep = st;
        }
      }
      if (lastLiveStep?.type === 'CORTEX_STEP_TYPE_CHECKPOINT') {
        return { ok: false, status: 'skipped', reason: 'already_compacted' };
      }
      if (lastUserInputStep) {
        if (isCompactUserInputStep(lastUserInputStep) && lastLiveStep === lastUserInputStep) {
          return { ok: false, status: 'skipped', reason: 'compact_already_queued' };
        }
        cascadeConfig =
          lastUserInputStep.userInput?.userConfig ||
          lastUserInputStep.userInput?.lastUserConfig ||
          null;
        customAgentSpec = lastUserInputStep.userInput?.userAgentSpec || null;
      }
    } catch (err) {
      return { ok: false, status: 'failed', reason: `steps_failed:${String(err?.message || err).slice(0, 100)}` };
    }
  }

  let compactCmd = null;
  try {
    const slashRes = await callLsRpcFn('GetSlashCommands', { cascadeId: matchedId }, 4000, null);
    const commands = Array.isArray(slashRes?.commands) ? slashRes.commands : [];
    compactCmd = commands.find((cmd) => {
      const info = cmd?.info || cmd;
      const name = String(info?.name || '').trim().toLowerCase();
      const type = info?.type;
      const isSystem =
        type === undefined ||
        type === null ||
        type === 1 ||
        String(type).toUpperCase() === 'SLASH_COMMAND_TYPE_SYSTEM';
      return name === 'compact' && isSystem;
    }) || null;
  } catch {
    return { ok: false, status: 'unsupported', reason: 'slash_commands_unavailable' };
  }
  if (!compactCmd) {
    return { ok: false, status: 'unsupported', reason: 'compact_command_unavailable' };
  }

  const slashInfo = compactCmd.info && typeof compactCmd.info === 'object'
    ? compactCmd.info
    : { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' };
  const sendBody = {
    cascadeId: matchedId,
    items: [
      {
        item: {
          slashCommand: {
            info: slashInfo,
          },
        },
      },
    ],
    ...(cascadeConfig ? { cascadeConfig } : {}),
    ...(customAgentSpec ? { customAgentSpec } : {}),
  };
  try {
    await callLsRpcFn('SendUserCascadeMessage', sendBody, Math.max(2000, Number(timeoutMs) || 8000), null);
    return {
      ok: true,
      status: 'triggered',
      reason: 'dispatched',
      cascadeId: matchedId,
      hasPreservedConfig: Boolean(cascadeConfig),
    };
  } catch (err) {
    return { ok: false, status: 'failed', reason: String(err?.message || err || 'rpc_failed').slice(0, 160) };
  }
}
