/**
 * @fileoverview 零业务依赖的本地 SQLite + WAL 读写短连接原语。
 *
 * 核心能力：
 * 1. 惰性加载 Node 22.5+ 内置 `node:sqlite`，自动静默实验特性告警，避免污染 CLI / MCP `stdio`；
 * 2. 组合主库 `.db` 与 `.db-wal` 的 `mtime + size` 生成复合签名（忽略易抖动的 `-shm` 共享内存头），精准感知未 checkpoint 的实时写入；
 * 3. 采用短连接 + `PRAGMA busy_timeout = 1000` + `SQLITE_BUSY` 瞬时锁重试并在 `finally` 中立即释放句柄，绝不阻塞宿主 WAL checkpoint。
 */

import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';

export const SQLITE_IN_CHUNK_SIZE = 400;
const SQLITE_MIN_READY_BYTES = 4096;
const SQLITE_HEADER_BYTES = 100;
const SQLITE_WAL_HEADER_BYTES = 32;
const SQLITE_MAGIC_PREFIX = 'SQLite format 3\0';
const MAX_SQLITE_READY_MEMO = 512;
const sqliteWalReadyMemo = new Map();

let sqliteResolved = false;
let sqliteDatabaseSyncCtor = null;

/**
 * 惰性获取 Node 内置 `node:sqlite` 的 `DatabaseSync` 构造器（兼容测试沙箱注入的 `globalThis.DatabaseSync`）。
 * 首次加载时静默过滤 Node 22 的实验特性告警；当前运行时不支持时返回 `null`。
 *
 * @returns {Function | null}
 */
export function getNodeSqliteDatabaseSync() {
  if (typeof globalThis.DatabaseSync === 'function') {
    return globalThis.DatabaseSync;
  }
  if (sqliteResolved) return sqliteDatabaseSyncCtor;
  sqliteResolved = true;
  if (typeof process === 'undefined' || typeof process.getBuiltinModule !== 'function') {
    return null;
  }
  const origEmitWarning = process.emitWarning;
  try {
    if (typeof origEmitWarning === 'function') {
      process.emitWarning = function filteredSqliteWarning(warning, ...rest) {
        const msg = typeof warning === 'string' ? warning : String(warning?.message || '');
        if (/SQLite is an experimental feature/i.test(msg)) return;
        return origEmitWarning.call(this, warning, ...rest);
      };
    }
    const mod = process.getBuiltinModule('node:sqlite');
    sqliteDatabaseSyncCtor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    sqliteDatabaseSyncCtor = null;
  } finally {
    if (typeof origEmitWarning === 'function') {
      process.emitWarning = origEmitWarning;
    }
  }
  return sqliteDatabaseSyncCtor;
}

/**
 * 当前运行时是否具备内置 `node:sqlite` 读取能力。
 *
 * @returns {boolean}
 */
export function hasBuiltinNodeSqlite() {
  return Boolean(getNodeSqliteDatabaseSync());
}

/**
 * 通过零 SQLite 锁的 100 字节文件头探测判断本地 `.db` 是否已完成表结构初始化（或已切入 WAL 且含有效提交帧）。
 *
 * Windows 下宿主（如 `agy` CLI）新建 `<cid>.db` 执行 `schema init` / `PRAGMA journal_mode = WAL` 的数毫秒内，
 * 若外部进程对 0 字节或仍处于回滚日志模式（`writeVersion !== 2`）的库发起 `sqlite3_open_v2` 查询并持有 `SHARED` 锁，
 * 会直接触发宿主 `trajectory db schema init: database is locked` 并迫使整场会话永久降级至加密 `.pb`。
 * 纯 `fs.openSync` / `fs.readSync` 不申请任何 SQLite 字节区间锁（`LockFileEx`），可安全跳过初始化途中的半成品库。
 *
 * @param {string} dbPath
 * @param {{ dbStat?: import('node:fs').Stats | null, walStat?: import('node:fs').Stats | null, skipWalStat?: boolean }} [opts={}]
 * @returns {boolean}
 */
export function isSqliteDbReadyForRead(
  dbPath,
  { dbStat: preDbStat = null, walStat: preWalStat = null, skipWalStat = false } = {}
) {
  if (!dbPath || typeof dbPath !== 'string') return false;
  if (
    typeof openSync !== 'function' ||
    typeof readSync !== 'function' ||
    typeof closeSync !== 'function'
  ) {
    return typeof globalThis.DatabaseSync === 'function';
  }

  let dbStat = preDbStat;
  if (!dbStat) {
    try {
      dbStat = statSync(dbPath, { throwIfNoEntry: false });
    } catch {
      return false;
    }
  }
  const dbSize = Number(dbStat?.size || 0);
  if (!dbStat || dbSize < SQLITE_MIN_READY_BYTES) {
    sqliteWalReadyMemo.delete(dbPath);
    return false;
  }

  const birthKey = `${Number(dbStat.birthtimeMs || 0)}:${Number(dbStat.ino || 0)}`;
  const cachedReady = sqliteWalReadyMemo.get(dbPath);
  if (cachedReady && cachedReady.birthKey === birthKey && dbSize >= cachedReady.minVerifiedSize) {
    return true;
  }

  try {
    const journalStat = statSync(`${dbPath}-journal`, { throwIfNoEntry: false });
    if (journalStat && Number(journalStat.size || 0) > 0) {
      return false;
    }
  } catch {
    // 忽略瞬时回滚日志探测异常
  }

  let fd = -1;
  try {
    fd = openSync(dbPath, 'r');
    const header = Buffer.allocUnsafe(SQLITE_HEADER_BYTES);
    const bytesRead = readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0);
    if (bytesRead < SQLITE_HEADER_BYTES) return false;
    if (header.toString('latin1', 0, 16) !== SQLITE_MAGIC_PREFIX) return false;

    const writeVersion = header[18];
    const readVersion = header[19];
    const pageCount = header.readUInt32BE(28);
    const schemaCookie = header.readUInt32BE(40);
    const isWalMode = writeVersion === 2 && readVersion === 2;

    if (isWalMode) {
      let hasCommittedSchema = pageCount >= 2 && schemaCookie > 0;
      if (!hasCommittedSchema) {
        let walStat = preWalStat;
        if (!walStat && !skipWalStat) {
          try {
            walStat = statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
          } catch {
            walStat = null;
          }
        }
        hasCommittedSchema = Number(walStat?.size || 0) > SQLITE_WAL_HEADER_BYTES;
      }
      if (!hasCommittedSchema) return false;

      if (sqliteWalReadyMemo.size >= MAX_SQLITE_READY_MEMO && !sqliteWalReadyMemo.has(dbPath)) {
        const oldestKey = sqliteWalReadyMemo.keys().next().value;
        if (oldestKey !== undefined) sqliteWalReadyMemo.delete(oldestKey);
      }
      sqliteWalReadyMemo.set(dbPath, {
        birthKey,
        minVerifiedSize: SQLITE_MIN_READY_BYTES,
      });
      return true;
    }

    return pageCount >= 2 && schemaCookie > 0;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 计算 SQLite 主库与 `.db-wal` 预写日志的复合签名（忽略易抖动的 `-shm` 共享内存头），精准感知未 checkpoint 的实时写入。
 * 实际打开前由 `withReadOnlySqliteDb` 经 `isSqliteDbReadyForRead` 拦截未完成 `schema init` 的空文件。
 *
 * @param {string} dbPath
 * @param {{ skipWalCheck?: boolean, statSyncFn?: typeof statSync }} [options]
 * @returns {{ exists: boolean, mtimeMs: number, sig: string }}
 */
export function computeSqliteWalSig(dbPath, { skipWalCheck = false, statSyncFn = statSync } = {}) {
  if (!dbPath || typeof dbPath !== 'string') {
    return { exists: false, mtimeMs: 0, sig: '' };
  }
  let dbStat = null;
  try {
    dbStat = statSyncFn(dbPath, { throwIfNoEntry: false });
  } catch {
    return { exists: false, mtimeMs: 0, sig: '' };
  }
  if (!dbStat) return { exists: false, mtimeMs: 0, sig: '' };

  let walStat = null;
  if (!skipWalCheck) {
    try {
      walStat = statSyncFn(`${dbPath}-wal`, { throwIfNoEntry: false });
    } catch {
      walStat = null;
    }
  }
  const dbMtimeMs = Number(dbStat.mtimeMs || 0);
  const dbSize = Number(dbStat.size || 0);
  const walSize = Number(walStat?.size || 0);
  // 0 字节的空 .db-wal 不含未 checkpoint 事务帧，忽略其 mtime 避免只读打开或宿主 LRU 驱逐触发死循环重扫
  const walMtimeMs = walSize > 0 ? Number(walStat?.mtimeMs || 0) : 0;
  return {
    exists: true,
    mtimeMs: Math.max(dbMtimeMs, walMtimeMs),
    sig: `${Math.floor(dbMtimeMs)}:${dbSize}|${Math.floor(walMtimeMs)}:${walSize}`,
  };
}

export function isSqliteBusyError(err) {
  const msg = String(err?.message || err?.code || '');
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

/**
 * 判断异常是否源自 SQLite 引擎（而非调用方回调中的纯 JS 逻辑错误），
 * 用于 `immutable=1` 只读回退路径避免重复执行抛出普通 JS 异常的查询回调。
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isSqliteError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 'ERR_SQLITE_ERROR' || Number.isInteger(err.errcode)) return true;
  const msg = String(err.message || err.errstr || err.code || '');
  return /SQLITE_|database is locked|database disk image is malformed|file is not a database|unable to open database|disk I\/O error/i.test(
    msg
  );
}

const SQLITE_IMMUTABLE_RACE_PRIMARY_CODES = new Set([
  5, // SQLITE_BUSY
  6, // SQLITE_LOCKED
  8, // SQLITE_READONLY
  10, // SQLITE_IOERR
  11, // SQLITE_CORRUPT
  14, // SQLITE_CANTOPEN
  15, // SQLITE_PROTOCOL
  17, // SQLITE_SCHEMA
  26, // SQLITE_NOTADB
]);

const SQLITE_IMMUTABLE_RACE_MSG_RE =
  /SQLITE_(?:BUSY|LOCKED|READONLY|IOERR|CORRUPT|CANTOPEN|PROTOCOL|SCHEMA|NOTADB)|database is locked|database disk image is malformed|file is not a database|unable to open database|disk I\/O error/i;

/**
 * 判断 `immutable=1` 只读模式下抛出的异常是否可能源自并发写/checkpoint 竞态，决定是否退回常规只读重试：
 * - 非 SQLite 异常（回调内纯 JS 错）绝不重试；
 * - 锁/I/O/损坏/Schema 变更类 SQLite 异常立即回退常规只读；
 * - 确定性 `SQLITE_ERROR`（如缺表 `no such table`、缺列）仅在磁盘已出现活跃辅助文件时回退，
 *   防止静态库上的缺表探测无谓退回常规只读并在磁盘遗留 `-wal`/`-shm`。
 *
 * @param {unknown} err
 * @param {string} dbPath
 * @returns {boolean}
 */
export function shouldFallbackFromImmutableRead(err, dbPath) {
  if (!isSqliteError(err)) return false;
  if (Number.isInteger(err.errcode)) {
    if (SQLITE_IMMUTABLE_RACE_PRIMARY_CODES.has(err.errcode & 0xff)) {
      return true;
    }
    return hasActiveSqliteSidecars(dbPath);
  }
  const msg = String(err.message || err.errstr || err.code || '');
  if (SQLITE_IMMUTABLE_RACE_MSG_RE.test(msg)) return true;
  return hasActiveSqliteSidecars(dbPath);
}

/**
 * 将本地绝对文件路径编码为 SQLite 只读不可变 URI（`file:///...?immutable=1`），
 * 零新增 `node:url` 依赖以兼容 VM 单测沙箱与 Windows/POSIX 路径。
 * 遇到 `:memory:`、已是 `file:` URI、Windows UNC/设备路径（`\\...` / `//host/...`）、非绝对路径或非法字符时返回空字符串。
 *
 * @param {string} dbPath
 * @returns {string}
 */
export function toSqliteImmutableFileUri(dbPath) {
  if (!dbPath || typeof dbPath !== 'string' || dbPath.includes('\0')) return '';
  if (dbPath === ':memory:' || dbPath.startsWith('file:')) return '';
  // 拒绝 Windows UNC 与设备前缀（标准 node:sqlite 未启用 SQLITE_ALLOW_URI_AUTHORITY，
  // 且 file://localhost/... 会被 SQLite 剥离 authority 误开本地路径）
  if (dbPath.startsWith('\\\\')) return '';
  const encodePathSegments = (rawPath) => {
    try {
      return rawPath
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
    } catch {
      return '';
    }
  };

  // POSIX 绝对路径：/Users/.../foo.db -> file:///Users/.../foo.db?immutable=1
  // 按 POSIX.1 规范，恰好两根前导斜杠 `//host/...` 属于实现定义/Windows 正斜杠 UNC，保守跳过；三根及以上等价于单 `/`
  if (dbPath.startsWith('/')) {
    if (/^\/\/[^/]/.test(dbPath)) return '';
    const normalized = dbPath.replace(/^\/+/, '/');
    if (normalized === '/') return '';
    const encoded = encodePathSegments(normalized);
    return encoded ? `file://${encoded}?immutable=1` : '';
  }
  // Windows 盘符绝对路径：C:\Users\...\foo.db -> file:///C:/Users/.../foo.db?immutable=1
  if (/^[A-Za-z]:[\\/]/.test(dbPath)) {
    const normalized = dbPath.replace(/\\/g, '/').replace(/^([A-Za-z]:)\/+/, '$1/');
    const drive = normalized.slice(0, 2);
    const rest = normalized.slice(2);
    if (rest === '/') return '';
    const encoded = encodePathSegments(rest);
    return encoded ? `file:///${drive}${encoded}?immutable=1` : '';
  }
  return '';
}

function hasActiveSqliteSidecars(dbPath, walStat = null) {
  if (walStat && Number(walStat.size || 0) > 0) return true;
  if (typeof statSync !== 'function') return true;
  try {
    const walSt = statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    if (walSt && Number(walSt.size || 0) > 0) return true;
    if (statSync(`${dbPath}-shm`, { throwIfNoEntry: false })) return true;
    const journalSt = statSync(`${dbPath}-journal`, { throwIfNoEntry: false });
    if (journalSt && Number(journalSt.size || 0) > 0) return true;
    return false;
  } catch {
    // 无法探测辅助文件状态时保守走常规只读打开
    return true;
  }
}

/**
 * 以零写盘副作用优先打开只读 SQLite 数据库：
 * - 当使用原生 `node:sqlite` 且无活跃辅助文件（`-wal` 不存在或为 0 字节、无 `-shm` 共享内存文件、无非空 `-journal`）时，
 *   使用 `file://...?immutable=1` 只读打开，避免 SQLite 为静态 WAL 库创建并遗留 `0B .db-wal` 与 `32 KiB .db-shm`；
 * - 当存在活跃 `-shm`、非空 `-wal` / `-journal` 或 URI 打开不受支持时，自动走常规 `{ readOnly: true }` 以保证锁安全与最新 WAL 可见性。
 *
 * @param {Function} DatabaseSync
 * @param {string} dbPath
 * @param {{ walStat?: import('node:fs').Stats | null, allowImmutable?: boolean }} [options={}]
 * @returns {{ db: any, usedImmutable: boolean }}
 */
export function openReadOnlySqliteDb(DatabaseSync, dbPath, { walStat = null, allowImmutable = true } = {}) {
  const isMockCtor =
    typeof globalThis.DatabaseSync === 'function' && DatabaseSync === globalThis.DatabaseSync;
  if (allowImmutable && !isMockCtor) {
    const immutableUri = toSqliteImmutableFileUri(dbPath);
    if (immutableUri && !hasActiveSqliteSidecars(dbPath, walStat)) {
      try {
        const db = new DatabaseSync(immutableUri, { readOnly: true });
        return { db, usedImmutable: true };
      } catch {
        // 若当前 SQLite 运行时拒绝 URI 参数则透明回退至常规只读路径
      }
    }
  }
  return { db: new DatabaseSync(dbPath, { readOnly: true }), usedImmutable: false };
}

/**
 * 以只读模式打开 SQLite 数据库执行查询并在 `finally` 中立即关闭连接，避免长连接阻塞宿主 WAL checkpoint。
 * 打开前先执行无锁头部就绪校验；遇到瞬时锁竞争（`SQLITE_BUSY`）时自动重试 1 次。
 *
 * @template T
 * @param {string} dbPath
 * @param {(db: any) => T} queryFn
 * @returns {T | null}
 */
export function withReadOnlySqliteDb(
  dbPath,
  queryFn,
  { busyTimeoutMs = 1000, maxAttempts = 2, dbStat = null, walStat = null, skipWalStat = false } = {}
) {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) return null;
  if (!isSqliteDbReadyForRead(dbPath, { dbStat, walStat, skipWalStat })) return null;
  const attempts = Math.max(1, Math.floor(Number(maxAttempts) || 2));
  const timeout = Math.max(50, Math.floor(Number(busyTimeoutMs) || 1000));
  let allowImmutable = true;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let db = null;
    let usedImmutable = false;
    try {
      const opened = openReadOnlySqliteDb(DatabaseSync, dbPath, { walStat, allowImmutable });
      db = opened.db;
      usedImmutable = opened.usedImmutable;
      try {
        db.exec(`PRAGMA busy_timeout = ${timeout};`);
      } catch {
        // 兼容最小测试桩
      }
      return queryFn(db);
    } catch (err) {
      if (usedImmutable && shouldFallbackFromImmutableRead(err, dbPath)) {
        // 极罕见竞态：打开瞬间宿主恰好触发并发写入/checkpoint，关闭旧句柄后退回常规只读重试（不消耗 busy 重试配额）
        allowImmutable = false;
        attempt -= 1;
        continue;
      }
      if (attempt + 1 < attempts && isSqliteBusyError(err)) {
        continue;
      }
      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }
  return null;
}

/**
 * 归一化 SQLite `TEXT` 时间列（如 `'2026-11-18 08:12:00+00:00'` -> ISO-8601），剔除零值哨兵时间。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSqliteIsoTime(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('0001-01-01') || raw.startsWith('1970-01-01 00:00:00')) return '';
  return raw.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T').replace(/\+00:00$/, 'Z');
}

/**
 * 以短连接重试模式打开可写 SQLite 数据库（每次执行完在 `finally` 中安全关闭，防 Windows 句柄滞留）。
 *
 * @template T
 * @param {string} dbPath
 * @param {(db: import('node:sqlite').DatabaseSync) => T} fn
 * @param {{ busyTimeoutMs?: number, maxAttempts?: number }} [options={}]
 * @returns {T}
 */
export function withWritableSqliteDb(dbPath, fn, { busyTimeoutMs = 3000, maxAttempts = 3 } = {}) {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) {
    throw new Error('Built-in node:sqlite is unavailable');
  }
  const attempts = Math.max(1, Math.floor(Number(maxAttempts) || 3));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath);
      db.exec(`PRAGMA busy_timeout = ${Math.max(200, Math.floor(Number(busyTimeoutMs) || 3000))};`);
      return fn(db);
    } catch (err) {
      if (attempt + 1 < attempts && isSqliteBusyError(err)) {
        continue;
      }
      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }
  return undefined;
}
