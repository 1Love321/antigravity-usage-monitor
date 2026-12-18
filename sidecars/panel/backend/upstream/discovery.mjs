/**
 * @fileoverview Antigravity Hub / Language Server 本地守护文件与进程自动发现器。
 *
 * 兼容 Antigravity 2.0、Antigravity IDE、无头 `agy` CLI 与 `agy remote-control serve`：
 * 1. 优先读取 `~/.gemini/<product>/daemon/hub_*.json`（跨平台零外部命令依赖，毫秒级命中 `httpPort` + `csrfToken`）；
 * 2. 回退枚举当前用户的 `agy` / `antigravity-cli` / `language_server` 进程；
 * 3. 在精简版无头 Linux 环境优先通过 `/proc/<pid>/fd` + `/proc/net/tcp{,6}` 与 `ss -H -lntp` 解析监听端口，不强依赖 `lsof`；
 * 4. 经 `GetUserStatus` 实测握手验证后写入 `lsRuntimeEndpoint`。
 */


import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, posix as posixPath, win32 as winPath } from 'node:path';
import { CSRF_TOKEN, DAEMON_DIRS, LS_ADDR, lsRuntimeEndpoint, setLsRuntimeEndpoint } from '../core/environment.mjs';
import { resolveSharedGeminiBaseDir } from '../core/paths.mjs';

const LS_DISC_COOLDOWN_MS = 4000;

const lsDiscoveryState = {
  inFlight: null,
  lastAttemptMs: 0,
};

function defaultIsLsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (typeof process?.kill !== 'function') return true;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 从 `agy`（`--hub` / `remote-control` / CLI）或 `language_server` 命令行字符串中提取端口号与 CSRF 令牌。
 *
 * @param {string} commandLine
 * @returns {{ hubPort: number|null, csrfToken: string, isHub: boolean, isLanguageServer: boolean }}
 */
export function parseLsArgsFromCommandLine(commandLine) {
  const cmd = String(commandLine || '').trim();
  if (!cmd) {
    return { hubPort: null, csrfToken: '', isHub: false, isLanguageServer: false };
  }
  const isAgyBinary = /(?:^|[\s/\\"'])(?:agy|antigravity-cli)(?:\.exe)?(?:["'\s]|$)/i.test(cmd);
  const isHub = isAgyBinary && /(?:--hub\b|\bremote-control\b|--csrf[-_]token\b)/i.test(cmd);
  const isLanguageServer = /language_server/i.test(cmd);

  let hubPort = null;
  const portMatch = cmd.match(
    /--(?:hub[-_]port|http[-_]port|https[-_]server[-_]port|server[-_]port)(?:=|\s+)["']?(\d{1,5})["']?(?=\s|$)/i
  );
  if (portMatch) {
    const num = Number(portMatch[1]);
    if (Number.isInteger(num) && num > 0 && num <= 65535) {
      hubPort = num;
    }
  }

  let csrfToken = '';
  const csrfMatch = cmd.match(/--csrf[-_]token(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i);
  if (csrfMatch) {
    csrfToken = String(csrfMatch[1] || csrfMatch[2] || csrfMatch[3] || '').trim();
  }

  return {
    hubPort,
    csrfToken,
    isHub,
    isLanguageServer,
  };
}

/**
 * 解析 Linux `/proc/net/tcp` 或 `/proc/net/tcp6` 内容，提取指定 socket inode 集合中处于 `0A` (LISTEN) 状态的本地端口。
 *
 * @param {string} tcpTableText
 * @param {Set<string>} socketInodes
 * @returns {number[]}
 */
export function parseLinuxProcNetTcpPorts(tcpTableText, socketInodes) {
  if (!tcpTableText || !(socketInodes instanceof Set) || socketInodes.size === 0) {
    return [];
  }
  const ports = new Set();
  for (const rawLine of String(tcpTableText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^sl\b/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 10) continue;
    const localAddr = cols[1] || '';
    const stateHex = (cols[3] || '').toUpperCase();
    const inode = cols[9] || '';
    if (stateHex !== '0A' || !socketInodes.has(inode)) continue;
    const colonIdx = localAddr.lastIndexOf(':');
    if (colonIdx < 0) continue;
    const port = Number.parseInt(localAddr.slice(colonIdx + 1), 16);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      ports.add(port);
    }
  }
  return Array.from(ports);
}

/**
 * 解析 Linux `ss -H -lntp` 输出，提取归属于目标 `pid` 的监听端口。
 *
 * @param {string} ssOutput
 * @param {number} pid
 * @returns {number[]}
 */
export function parseSsListeningPorts(ssOutput, pid) {
  if (!ssOutput || !Number.isInteger(pid) || pid <= 0) return [];
  const pidTokenRe = new RegExp(`\\bpid=${pid}\\b`);
  const ports = new Set();
  for (const rawLine of String(ssOutput).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !pidTokenRe.test(line)) continue;
    const cols = line.split(/\s+/);
    const localCol = cols[3] || '';
    const m = localCol.match(/:(\d{1,5})$/);
    if (m) {
      const p = Number(m[1]);
      if (Number.isInteger(p) && p > 0 && p <= 65535) ports.add(p);
    }
  }
  return Array.from(ports);
}

async function readLinuxProcListeningPorts(pid, customProcFs = null) {
  try {
    const fsMod = customProcFs || (await import('node:fs'));
    const readlinkFn = fsMod.readlinkSync || fsMod.default?.readlinkSync;
    const readdirFn = fsMod.readdirSync || fsMod.default?.readdirSync || readdirSync;
    const readFileFn = fsMod.readFileSync || fsMod.default?.readFileSync || readFileSync;
    const existsFn = fsMod.existsSync || fsMod.default?.existsSync || existsSync;
    if (typeof readlinkFn !== 'function') return [];

    const fdDir = `/proc/${pid}/fd`;
    if (!existsFn(fdDir)) return [];
    const socketInodes = new Set();
    for (const fdName of readdirFn(fdDir)) {
      try {
        const target = String(readlinkFn(`${fdDir}/${fdName}`) || '');
        const m = target.match(/^socket:\[(\d+)\]$/);
        if (m) socketInodes.add(m[1]);
      } catch {
        // 忽略瞬态关闭的 fd
      }
    }
    if (socketInodes.size === 0) return [];

    const ports = new Set();
    for (const netFile of [`/proc/${pid}/net/tcp`, `/proc/${pid}/net/tcp6`, '/proc/net/tcp', '/proc/net/tcp6']) {
      if (!existsFn(netFile)) continue;
      try {
        const raw = String(readFileFn(netFile, 'utf8') || '');
        for (const p of parseLinuxProcNetTcpPorts(raw, socketInodes)) {
          ports.add(p);
        }
      } catch {
        // 忽略不可读的 proc 网络表
      }
    }
    return Array.from(ports);
  } catch {
    return [];
  }
}

function parsePreferredEndpointTarget(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rawAddr = String(entry.addr || '').trim();
  const csrfToken = String(entry.csrfToken || '').trim();
  if (!rawAddr || !csrfToken || rawAddr === 'test.invalid') return null;
  const isHttps = /^https:\/\//i.test(rawAddr);
  const cleanAddr = rawAddr.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const match = cleanAddr.match(/:(\d{1,5})$/);
  const port = match ? Number(match[1]) : 0;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return {
    port,
    csrfToken,
    protos: isHttps ? ['https', 'http'] : ['http', 'https'],
  };
}

export function readHubDaemonCandidates(
  daemonDirs,
  preferredPids = new Set(),
  isPidAliveFn = defaultIsLsPidAlive,
  preferredEndpoints = null
) {
  const preferredTargets = Array.isArray(preferredEndpoints)
    ? preferredEndpoints.map(parsePreferredEndpointTarget).filter(Boolean)
    : [];
  const candidates = [];
  const seenKeys = new Set();
  for (const dir of Array.isArray(daemonDirs) ? daemonDirs : []) {
    if (!dir || !existsSync(dir)) continue;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^hub_.*\.json$/i.test(name)) continue;
      const fullPath = join(dir, name);
      try {
        const st = statSync(fullPath);
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
        const csrfToken = String(parsed?.csrfToken || parsed?.csrf_token || '').trim();
        if (!csrfToken) continue;
        const pid = Number(parsed?.pid) || 0;
        if (pid > 0 && !isPidAliveFn(pid)) continue;
        const httpPort = Number(parsed?.httpPort || parsed?.port) || 0;
        const httpsPort = Number(parsed?.httpsPort) || 0;
        const targets = [];
        if (Number.isInteger(httpPort) && httpPort > 0 && httpPort <= 65535) {
          targets.push({ port: httpPort, protos: ['http', 'https'] });
        }
        if (
          Number.isInteger(httpsPort) &&
          httpsPort > 0 &&
          httpsPort <= 65535 &&
          httpsPort !== httpPort
        ) {
          targets.push({ port: httpsPort, protos: ['https', 'http'] });
        }
        if (targets.length === 0) continue;
        const dedupKey = `${pid}:${httpPort}:${httpsPort}:${csrfToken}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        const matchesPreferredEndpoint = preferredTargets.some(
          (pref) =>
            pref.csrfToken === csrfToken &&
            (pref.port === httpPort || pref.port === httpsPort)
        );
        const priority = matchesPreferredEndpoint ? 125 : preferredPids.has(pid) ? 115 : 95;
        candidates.push({
          pid,
          priority,
          mtimeMs: Number(st?.mtimeMs || 0),
          csrfToken,
          targets,
        });
      } catch {
        // 忽略损坏或正在替换的 daemon 文件
      }
    }
  }
  candidates.sort((a, b) => b.priority - a.priority || b.mtimeMs - a.mtimeMs || b.pid - a.pid);
  return candidates;
}

async function execLsDiscoveryCmd(file, args, timeoutMs = 5000) {
  const cpMod = await import('node:child_process');
  const execFileFn = cpMod.execFile || cpMod.default?.execFile;
  if (typeof execFileFn !== 'function') {
    throw new Error('child_process.execFile unavailable');
  }
  return new Promise((resolve, reject) => {
    execFileFn(
      file,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

function readLinuxProcCandidates() {
  if (!existsSync('/proc')) return [];
  const results = [];
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const rawCmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (!rawCmd) continue;
        const commandLine = rawCmd.replace(/\0+/g, ' ').trim();
        if (!/agy|antigravity-cli|language_server/i.test(commandLine)) continue;
        let ppid = 0;
        try {
          const statRaw = readFileSync(`/proc/${pid}/stat`, 'utf8');
          const afterComm = statRaw.slice(statRaw.lastIndexOf(')') + 1).trim();
          const parts = afterComm.split(/\s+/);
          ppid = Number(parts[1]) || 0;
        } catch {
          // 忽略单进程 stat 读取失败
        }
        results.push({ pid, ppid, commandLine });
      } catch {
        // 忽略退出中的瞬态进程
      }
    }
  } catch {
    return [];
  }
  return results;
}

async function listCandidateOsProcesses(platform, execCmdFn) {
  if (platform === 'win32') {
    const psScript =
      "Get-CimInstance Win32_Process -Filter \"Name LIKE 'agy%' OR Name LIKE 'antigravity-cli%' OR Name LIKE 'language_server%'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress";
    const out = await execCmdFn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      psScript,
    ]);
    const trimmed = out.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items
      .filter((it) => it && typeof it === 'object')
      .map((it) => ({
        pid: Number(it.ProcessId) || 0,
        ppid: Number(it.ParentProcessId) || 0,
        commandLine: String(it.CommandLine || ''),
      }));
  }

  if (platform === 'linux') {
    const procList = readLinuxProcCandidates();
    if (procList.length > 0) return procList;
  }

  const psArgs =
    platform === 'darwin' ? ['-ax', '-o', 'pid=,ppid=,command='] : ['-ax', '-o', 'pid=,ppid=,args='];
  const out = await execCmdFn('ps', psArgs);
  const results = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const cmdLine = m[3];
    if (!/agy|antigravity-cli|language_server/i.test(cmdLine)) continue;
    results.push({
      pid: Number(m[1]) || 0,
      ppid: Number(m[2]) || 0,
      commandLine: cmdLine,
    });
  }
  return results;
}

async function findListeningPortsForPid(pid, platform, execCmdFn, procFs = null) {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  if (platform === 'win32') {
    try {
      const out = await execCmdFn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-NetTCPConnection -OwningProcess ${pid} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort | ConvertTo-Json -Compress`,
      ]);
      const trimmed = out.trim();
      if (!trimmed) return [];
      const parsed = JSON.parse(trimmed);
      const rawPorts = Array.isArray(parsed) ? parsed : [parsed];
      return Array.from(
        new Set(
          rawPorts
            .map(Number)
            .filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
        )
      );
    } catch {
      return [];
    }
  }

  if (platform === 'linux') {
    const procPorts = await readLinuxProcListeningPorts(pid, procFs);
    if (procPorts.length > 0) return procPorts;
    try {
      const ssOut = await execCmdFn('ss', ['-H', '-lntp']);
      const ssPorts = parseSsListeningPorts(ssOut, pid);
      if (ssPorts.length > 0) return ssPorts;
    } catch {
      // 无 ss 或权限受限时继续回退至 lsof
    }
  }

  try {
    const out = await execCmdFn('lsof', ['-Pan', '-p', String(pid), '-iTCP', '-sTCP:LISTEN']);
    const ports = new Set();
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/:(\d{1,5})\s+\(LISTEN\)/i);
      if (m) {
        const p = Number(m[1]);
        if (p > 0 && p <= 65535) ports.add(p);
      }
    }
    return Array.from(ports);
  } catch {
    return [];
  }
}

async function probeLsCandidate(port, csrfToken, fetchFn, protos = ['http', 'https']) {
  for (const proto of protos) {
    try {
      const addr = `127.0.0.1:${port}`;
      const baseUrl = `${proto}://${addr}`;
      const res = await fetchFn(
        `${baseUrl}/exa.language_server_pb.LanguageServerService/GetUserStatus`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': csrfToken,
          },
          body: '{}',
          signal: AbortSignal.timeout(1500),
        }
      );
      if (res?.ok) {
        return { addr: proto === 'https' ? `https://${addr}` : addr, baseUrl, csrfToken };
      }
    } catch {
      // 继续尝试下一候选协议或端口
    }
  }
  return null;
}

/**
 * 自动探测并握手验证本机正在运行的 Antigravity Hub / Language Server RPC 端点。
 *
 * @param {{
 *   ppid?: number,
 *   ancestorPids?: number[],
 *   platform?: string,
 *   daemonDirs?: string[],
 *   isPidAliveFn?: (pid: number) => boolean,
 *   procFs?: object|null,
 *   execCmdFn?: (file: string, args: string[]) => Promise<string>,
 *   fetchFn?: typeof fetch
 * }} [options]
 * @returns {Promise<{ addr: string, baseUrl: string, csrfToken: string, pid: number } | null>}
 */
export async function discoverAntigravityLsEndpoint(options = {}) {
  const {
    ppid = Number(process?.ppid || 0),
    ancestorPids = [],
    preferredEndpoints = [],
    platform = process?.platform || 'win32',
    daemonDirs = options.execCmdFn ? [] : DAEMON_DIRS,
    isPidAliveFn = defaultIsLsPidAlive,
    procFs = null,
    execCmdFn = execLsDiscoveryCmd,
    fetchFn = typeof fetch === 'function' ? fetch : null,
  } = options;

  if (typeof fetchFn !== 'function') return null;

  const preferredPids = new Set(
    [ppid, ...(Array.isArray(ancestorPids) ? ancestorPids : [])]
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
  );

  // 1. 优先探测 ~/.gemini/<product>/daemon/hub_*.json 守护端点描述文件（零外部进程开销）
  const daemonCandidates = readHubDaemonCandidates(
    daemonDirs,
    preferredPids,
    isPidAliveFn,
    preferredEndpoints
  );
  const probedDaemonKeys = new Set();
  const preferredTargets = Array.isArray(preferredEndpoints)
    ? preferredEndpoints.map(parsePreferredEndpointTarget).filter(Boolean)
    : [];
  const probeDaemonCand = async (cand) => {
    for (const target of cand.targets) {
      const targetKey = `${target.port}:${cand.csrfToken}`;
      if (probedDaemonKeys.has(targetKey)) continue;
      probedDaemonKeys.add(targetKey);
      const verified = await probeLsCandidate(target.port, cand.csrfToken, fetchFn, target.protos);
      if (verified) {
        return { ...verified, pid: cand.pid };
      }
    }
    return null;
  };
  for (const cand of daemonCandidates) {
    if (cand.priority < 125) break;
    const hit = await probeDaemonCand(cand);
    if (hit) return hit;
  }
  for (const pref of preferredTargets) {
    const prefKey = `${pref.port}:${pref.csrfToken}`;
    if (probedDaemonKeys.has(prefKey)) continue;
    probedDaemonKeys.add(prefKey);
    const verified = await probeLsCandidate(pref.port, pref.csrfToken, fetchFn, pref.protos);
    if (verified) {
      return { ...verified, pid: 0 };
    }
  }
  for (const cand of daemonCandidates) {
    const hit = await probeDaemonCand(cand);
    if (hit) return hit;
  }

  // 2. 回退枚举操作系统进程并解析监听端口
  let rawProcs = [];
  try {
    rawProcs = await listCandidateOsProcesses(platform, execCmdFn);
  } catch {
    return null;
  }
  if (!rawProcs.length) return null;

  const parsedCandidates = [];
  for (const proc of rawProcs) {
    const info = parseLsArgsFromCommandLine(proc.commandLine);
    if (!info.csrfToken || (!info.isHub && !info.isLanguageServer)) continue;
    let priority = 50;
    if (preferredPids.has(proc.pid)) {
      priority = 100;
    } else if (preferredPids.has(proc.ppid)) {
      priority = 90;
    } else if (info.isHub && info.hubPort) {
      priority = 80;
    }
    parsedCandidates.push({
      pid: proc.pid,
      priority,
      hubPort: info.hubPort,
      csrfToken: info.csrfToken,
    });
  }

  parsedCandidates.sort((a, b) => b.priority - a.priority || b.pid - a.pid);

  for (const cand of parsedCandidates) {
    const ports = cand.hubPort
      ? [cand.hubPort]
      : await findListeningPortsForPid(cand.pid, platform, execCmdFn, procFs);
    for (const port of ports) {
      if (probedDaemonKeys.has(`${port}:${cand.csrfToken}`)) continue;
      const verified = await probeLsCandidate(port, cand.csrfToken, fetchFn);
      if (verified) {
        return { ...verified, pid: cand.pid };
      }
    }
  }
  return null;
}

/**
 * 确保 `lsRuntimeEndpoint` 已就绪（具备并发去重、失败冷却与动态端点重连能力）。
 *
 * @param {{ force?: boolean, respectCooldown?: boolean, ancestorPids?: number[] }} [options]
 * @returns {Promise<boolean>}
 */
export async function ensureLsEndpointDiscovered({
  force = false,
  respectCooldown = false,
  ancestorPids = [],
} = {}) {
  if (lsRuntimeEndpoint.addr === 'test.invalid') {
    return false;
  }
  if (!force && lsRuntimeEndpoint.baseUrl && (lsRuntimeEndpoint.csrfToken || !lsRuntimeEndpoint.isDynamic)) {
    return true;
  }
  if (lsDiscoveryState.inFlight) {
    return lsDiscoveryState.inFlight;
  }
  const now = Date.now();
  if (
    (!force || respectCooldown) &&
    lsDiscoveryState.lastAttemptMs > 0 &&
    now - lsDiscoveryState.lastAttemptMs < LS_DISC_COOLDOWN_MS
  ) {
    return Boolean(lsRuntimeEndpoint.baseUrl);
  }

  const envHintPids = String(process?.env?.USAGE_MONITOR_HOST_PPID || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);

  const preferredEndpoints = [];
  if (LS_ADDR && CSRF_TOKEN) {
    preferredEndpoints.push({ addr: LS_ADDR, csrfToken: CSRF_TOKEN });
  }
  if (
    lsRuntimeEndpoint.addr &&
    lsRuntimeEndpoint.csrfToken &&
    (lsRuntimeEndpoint.addr !== LS_ADDR || lsRuntimeEndpoint.csrfToken !== CSRF_TOKEN)
  ) {
    preferredEndpoints.push({
      addr: lsRuntimeEndpoint.baseUrl || lsRuntimeEndpoint.addr,
      csrfToken: lsRuntimeEndpoint.csrfToken,
    });
  }

  lsDiscoveryState.lastAttemptMs = now;
  lsDiscoveryState.inFlight = (async () => {
    try {
      const found = await discoverAntigravityLsEndpoint({
        ancestorPids: [...envHintPids, ...ancestorPids],
        preferredEndpoints,
      });
      if (found && found.addr && found.csrfToken) {
        const keepStatic =
          Boolean(LS_ADDR && CSRF_TOKEN) &&
          found.addr.replace(/^https?:\/\//i, '') === LS_ADDR &&
          found.csrfToken === CSRF_TOKEN;
        setLsRuntimeEndpoint(found.addr, found.csrfToken, { isDynamic: !keepStatic });
        return true;
      }
      return Boolean(lsRuntimeEndpoint.baseUrl);
    } finally {
      lsDiscoveryState.inFlight = null;
    }
  })();

  return lsDiscoveryState.inFlight;
}

const LOCAL_HUB_PORTS_TTL_MS = 4000;

const localHubPortsCache = {
  ts: 0,
  key: '',
  value: null,
};

/**
 * 收集本机活跃 Hub / Language Server 占用的回环端口集合（含 `httpPort`、`httpsPort` 与当前 `lsRuntimeEndpoint`），
 * 不跳过缺少 `csrfToken` 的存活 `hub_*.json` 文件，供 `bridge/targets.mjs` 准确区分本地窗口与 SSH 远端窗口。
 *
 * @param {{ daemonDirs?: string[], isPidAliveFn?: (pid: number) => boolean, force?: boolean }} [options]
 * @returns {{ allPorts: Set<number>, httpPorts: Set<number>, httpsPorts: Set<number>, csrfTokens: Set<string> }}
 */
export function getLocalHubPorts({
  daemonDirs = DAEMON_DIRS,
  isPidAliveFn = defaultIsLsPidAlive,
  force = false,
} = {}) {
  const dirs = Array.isArray(daemonDirs) ? daemonDirs : [];
  const cacheKey = `${dirs.join('|')}::${lsRuntimeEndpoint.baseUrl || ''}::${lsRuntimeEndpoint.csrfToken || ''}`;
  const now = Date.now();
  if (
    !force &&
    localHubPortsCache.value &&
    localHubPortsCache.key === cacheKey &&
    now - localHubPortsCache.ts < LOCAL_HUB_PORTS_TTL_MS
  ) {
    return localHubPortsCache.value;
  }

  const allPorts = new Set();
  const httpPorts = new Set();
  const httpsPorts = new Set();
  const csrfTokens = new Set();

  if (lsRuntimeEndpoint.csrfToken) {
    csrfTokens.add(String(lsRuntimeEndpoint.csrfToken).trim());
  }
  if (lsRuntimeEndpoint.baseUrl) {
    try {
      const parsed = new URL(lsRuntimeEndpoint.baseUrl);
      const port = Number(parsed.port || 0);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        allPorts.add(port);
        if (parsed.protocol === 'https:') httpsPorts.add(port);
        else httpPorts.add(port);
      }
    } catch {
      // 忽略非法 URL
    }
  }

  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^hub_.*\.json$/i.test(name)) continue;
      const fullPath = join(dir, name);
      try {
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
        const pid = Number(parsed?.pid) || 0;
        if (pid > 0 && !isPidAliveFn(pid)) continue;
        const csrf = String(parsed?.csrfToken || parsed?.csrf_token || '').trim();
        if (csrf) csrfTokens.add(csrf);
        const hPort = Number(parsed?.httpPort || parsed?.port) || 0;
        const sPort = Number(parsed?.httpsPort) || 0;
        if (Number.isInteger(hPort) && hPort > 0 && hPort <= 65535) {
          allPorts.add(hPort);
          httpPorts.add(hPort);
        }
        if (Number.isInteger(sPort) && sPort > 0 && sPort <= 65535) {
          allPorts.add(sPort);
          httpsPorts.add(sPort);
        }
      } catch {
        // 忽略损坏或瞬态 daemon 文件
      }
    }
  }

  const snapshot = { allPorts, httpPorts, httpsPorts, csrfTokens };
  localHubPortsCache.ts = now;
  localHubPortsCache.key = cacheKey;
  localHubPortsCache.value = snapshot;
  return snapshot;
}

const CLI_QUOTA_PROBE_ENV_FLAG = 'USAGE_MONITOR_INTERNAL_CLI_QUOTA_PROBE';
const CLI_QUOTA_PROBE_TIMEOUT_MS = 45_000;

/**
 * 定位本机已安装的官方 `agy` CLI 可执行文件（不触发任何子进程）。
 * 仅在显式配置 `USAGE_MONITOR_AGY_BIN` 或检测到 `~/.gemini/antigravity-cli` 数据目录存在时启用，
 * 避免纯桌面端未初始化 CLI 的机器在 LS 瞬态重连时误拉起 `agy`。
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   existsSyncFn?: (p: string) => boolean,
 * }} [options]
 * @returns {string}
 */
export function resolveLocalAgyCliExecutable({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsSyncFn = existsSync,
} = {}) {
  const explicitBin = String(env?.USAGE_MONITOR_AGY_BIN || '').trim();
  if (explicitBin) {
    try {
      return existsSyncFn(explicitBin) ? explicitBin : '';
    } catch {
      return '';
    }
  }

  const joinForPlatform = platform === 'win32' ? winPath.join : posixPath.join;
  const envGemini = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  const geminiBase = envGemini || (homeDir ? joinForPlatform(homeDir, '.gemini') : resolveSharedGeminiBaseDir(env, homeDir));
  const cliDataDir = geminiBase ? joinForPlatform(geminiBase, 'antigravity-cli') : '';
  let hasCliDataDir = false;
  if (cliDataDir) {
    try {
      hasCliDataDir = existsSyncFn(cliDataDir);
    } catch {
      hasCliDataDir = false;
    }
  }
  if (!hasCliDataDir) {
    return '';
  }

  const binNames = platform === 'win32' ? ['agy.exe', 'agy'] : ['agy'];
  const searchDirs = [];
  const seenDirs = new Set();
  const pushDir = (rawDir) => {
    const clean = String(rawDir || '').trim().replace(/^"+|"+$/g, '');
    if (!clean) return;
    const key = platform === 'win32' ? clean.replace(/\//g, '\\').toLowerCase() : clean;
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    searchDirs.push(clean);
  };

  if (cliDataDir) pushDir(joinForPlatform(cliDataDir, 'bin'));
  const rawPath = String(env?.PATH || env?.Path || env?.path || '').trim();
  if (rawPath) {
    const sep = platform === 'win32' ? ';' : ':';
    for (const dir of rawPath.split(sep)) {
      pushDir(dir);
    }
  }
  if (platform !== 'win32') {
    if (homeDir) pushDir(joinForPlatform(homeDir, '.local', 'bin'));
    pushDir('/usr/local/bin');
    if (platform === 'darwin') pushDir('/opt/homebrew/bin');
  }

  for (const dir of searchDirs) {
    for (const bin of binNames) {
      const candidate = joinForPlatform(dir, bin);
      try {
        if (existsSyncFn(candidate)) return candidate;
      } catch {
        // 忽略无权限目录
      }
    }
  }
  return '';
}

function normalizeCliUsageResetTime(rawReset) {
  const text = String(rawReset || '').trim();
  if (!text) return null;
  const ms = Date.parse(text);
  // agy 对未启动的 100% 滑动窗口会返回 Unix 零点 1970-01-01T00:00:00Z，归一化为 null 避免错显 1970 年
  return Number.isFinite(ms) && ms > 0 ? text : null;
}

/**
 * 将 `agy -p "/usage" --output-format json` 的标准输出解析并归一化为
 * `RetrieveUserQuotaSummary` 兼容的 camelCase `{ groups, description }` 结构。
 *
 * @param {string} rawStdout
 * @returns {{ description: string, groups: Array<object> } | null}
 */
export function parseCliUsageQuotaJson(rawStdout) {
  const raw = String(rawStdout || '').trim();
  if (!raw) return null;

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const cand = JSON.parse(line);
        if (cand && typeof cand === 'object' && !Array.isArray(cand)) {
          parsed = cand;
          break;
        }
      } catch {
        // 继续向上扫描有效 JSON 行
      }
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (
    typeof parsed.status === 'string' &&
    parsed.status.trim() &&
    parsed.status.trim().toUpperCase() !== 'SUCCESS'
  ) {
    return null;
  }

  const cmdData =
    parsed.command && typeof parsed.command === 'object' && parsed.command.data
      ? parsed.command.data
      : parsed.data && typeof parsed.data === 'object'
        ? parsed.data
        : parsed;
  const rawGroups = Array.isArray(cmdData?.groups) ? cmdData.groups : [];
  if (rawGroups.length === 0) return null;

  const groups = [];
  let totalBuckets = 0;
  for (const grp of rawGroups) {
    if (!grp || typeof grp !== 'object') continue;
    const rawBuckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    const buckets = [];
    for (const b of rawBuckets) {
      if (!b || typeof b !== 'object') continue;
      const rawFrac =
        b.remainingFraction !== undefined ? b.remainingFraction : b.remaining_fraction;
      const hasFiniteFrac =
        rawFrac !== undefined && rawFrac !== null && rawFrac !== '' && Number.isFinite(Number(rawFrac));
      const resetTime = normalizeCliUsageResetTime(
        b.resetTime !== undefined ? b.resetTime : b.reset_time
      );
      const disabled = b.disabled === true;
      if (!hasFiniteFrac && !disabled && !resetTime) continue;

      const normalizedBucket = {
        bucketId: String(b.bucketId || b.id || '').trim(),
        displayName: String(b.displayName || b.name || '').trim(),
        window: String(b.window || '').trim(),
        description: String(b.description || '').trim(),
        ...(hasFiniteFrac
          ? { remainingFraction: Math.max(0, Math.min(1, Number(rawFrac))) }
          : {}),
        ...(resetTime ? { resetTime } : {}),
        ...(disabled ? { disabled: true } : {}),
      };
      buckets.push(normalizedBucket);
      totalBuckets += 1;
    }
    if (buckets.length > 0) {
      groups.push({
        displayName: String(grp.displayName || grp.name || '').trim(),
        description: String(grp.description || '').trim(),
        buckets,
      });
    }
  }

  if (groups.length === 0 || totalBuckets === 0) {
    return null;
  }
  return {
    description: String(cmdData?.description || '').trim(),
    groups,
  };
}

/**
 * 在无头/WSL 纯 CLI 环境下，通过官方 `agy -p "/usage" --output-format json` 低频回退拉取官方配额。
 * - 不直连 Google 端点，不创建会话记录，不消耗模型 Token；
 * - 固定 `cwd: tmpdir()` 避免 `agy` 扫描用户大型 Git 工作区；
 * - 注入 `USAGE_MONITOR_INTERNAL_CLI_QUOTA_PROBE=1` 彻底杜绝递归调用。
 *
 * @param {{
 *   agyBin?: string,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   cwd?: string,
 *   timeoutMs?: number,
 *   existsSyncFn?: (p: string) => boolean,
 *   execFileFn?: (file: string, args: string[], opts: object) => Promise<string>,
 * }} [options]
 * @returns {Promise<{ ok: boolean, data?: object, notInstalled?: boolean, error?: string }>}
 */
export async function probeCliUsageQuotaSummary(options = {}) {
  const {
    env = process.env,
    platform = process.platform,
    homeDir = homedir(),
    cwd = tmpdir(),
    timeoutMs = CLI_QUOTA_PROBE_TIMEOUT_MS,
    existsSyncFn = existsSync,
    execFileFn = null,
  } = options;

  if (String(env?.[CLI_QUOTA_PROBE_ENV_FLAG] || '').trim() === '1') {
    return { ok: false, error: 'Recursive CLI quota probe blocked' };
  }

  const agyBin =
    String(options.agyBin || '').trim() ||
    resolveLocalAgyCliExecutable({ env, platform, homeDir, existsSyncFn });
  if (!agyBin) {
    return { ok: false, notInstalled: true, error: 'agy CLI unavailable' };
  }

  const childEnv = {
    ...env,
    [CLI_QUOTA_PROBE_ENV_FLAG]: '1',
  };
  const args = ['-p', '/usage', '--output-format', 'json'];

  let stdout = '';
  try {
    if (typeof execFileFn === 'function') {
      stdout = String((await execFileFn(agyBin, args, { cwd, timeout: timeoutMs, env: childEnv })) || '');
    } else {
      const cpMod = await import('node:child_process');
      const nativeExecFile = cpMod.execFile || cpMod.default?.execFile;
      if (typeof nativeExecFile !== 'function') {
        return { ok: false, error: 'child_process.execFile unavailable' };
      }
      stdout = await new Promise((resolveDone, rejectDone) => {
        nativeExecFile(
          agyBin,
          args,
          {
            cwd,
            env: childEnv,
            windowsHide: true,
            timeout: timeoutMs,
            maxBuffer: 2 * 1024 * 1024,
          },
          (err, out) => {
            if (err) {
              rejectDone(err);
              return;
            }
            resolveDone(String(out || ''));
          }
        );
      });
    }
  } catch (err) {
    const isMissing = err?.code === 'ENOENT';
    return {
      ok: false,
      ...(isMissing ? { notInstalled: true } : {}),
      error: err?.message || 'agy /usage execution failed',
    };
  }

  const normalized = parseCliUsageQuotaJson(stdout);
  if (!normalized) {
    return { ok: false, error: 'agy /usage returned empty or unparseable quota summary' };
  }
  return { ok: true, data: normalized };
}
