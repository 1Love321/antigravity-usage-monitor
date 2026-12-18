/** @fileoverview Ledger short connections and paged row readers. */

import {
  getNodeSqliteDatabaseSync,
  isSqliteBusyError,
  openReadOnlySqliteDb,
  shouldFallbackFromImmutableRead,
} from '../sqlite/client.mjs';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { TSL_SIG_WORDS, buildSlimStepFromAccounting, mergeStepFromStorage, tslCreateInternPool, tslStoreStepSignature } from './codec.mjs';

const TSL_BUSY_TIMEOUT_WRITE_MS = 3000;

const TSL_BUSY_TIMEOUT_READ_MS = 1500;

const TSL_MAX_BUSY_ATTEMPTS = 3;
const TSL_DEFAULT_WRITE_CONN_IDLE_MS = 120_000;
const TSL_DEFAULT_WAL_AUTOCHECKPOINT_PAGES = 2000;
const HYDRATE_STEP_CHUNK_SIZE = 1024;

export function tslWithSqliteConnection(dbPath, { readOnly = false }, fn) {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync unavailable');
  }
  if (!readOnly) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  let allowImmutable = true;
  for (let attempt = 0; attempt < TSL_MAX_BUSY_ATTEMPTS; attempt += 1) {
    let db = null;
    let usedImmutable = false;
    try {
      if (readOnly) {
        const opened = openReadOnlySqliteDb(DatabaseSync, dbPath, { allowImmutable });
        db = opened.db;
        usedImmutable = opened.usedImmutable;
        db.exec(`PRAGMA busy_timeout = ${TSL_BUSY_TIMEOUT_READ_MS};`);
      } else {
        db = new DatabaseSync(dbPath);
        db.exec(
          `PRAGMA busy_timeout = ${TSL_BUSY_TIMEOUT_WRITE_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`
        );
      }
      return fn(db);
    } catch (err) {
      if (usedImmutable && shouldFallbackFromImmutableRead(err, dbPath)) {
        allowImmutable = false;
        attempt -= 1;
        continue;
      }
      if (attempt + 1 < TSL_MAX_BUSY_ATTEMPTS && isSqliteBusyError(err)) {
        continue;
      }
      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
      }
    }
  }
  return null;
}

/**
 * 为常驻 sidecar 账本提供按需复用的 SQLite WAL 写连接管理器：
 * - 避免每次 30s 刷盘都 `db.close()` 触发全量 WAL checkpoint（消除 2x 物理写盘放大）；
 * - 提高 `wal_autocheckpoint` 页阈值使同一活跃会话的高频覆写在 WAL 内合并；
 * - 每次写后刷新 `.unref()` 空闲关闭定时器（`idleCloseMs === 0` 时仅靠显式 `close()` 释放），
 *   并通过 `BigInt` 级 `dev:ino` 校验防止外部删库或换文件后写到旧句柄。
 *
 * @param {string} dbPath
 * @param {{ idleCloseMs?: number, walAutocheckpointPages?: number, onOpen?: ((db: any) => void) | null }} [options={}]
 */
export function createTslWriteConnectionManager(
  dbPath,
  {
    idleCloseMs = TSL_DEFAULT_WRITE_CONN_IDLE_MS,
    walAutocheckpointPages = TSL_DEFAULT_WAL_AUTOCHECKPOINT_PAGES,
    onOpen = null,
  } = {}
) {
  const parseOptionInt = (raw, minVal, fallback) => {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(minVal, Math.floor(n)) : fallback;
  };
  const idleMs = parseOptionInt(idleCloseMs, 0, TSL_DEFAULT_WRITE_CONN_IDLE_MS);
  const autoCheckpoint = parseOptionInt(
    walAutocheckpointPages,
    100,
    TSL_DEFAULT_WAL_AUTOCHECKPOINT_PAGES
  );
  let db = null;
  let openCtor = null;
  let openIdentity = null;
  let idleTimer = null;

  function clearIdleTimer() {
    if (idleTimer) {
      try {
        clearTimeout(idleTimer);
      } catch {
        // Ignore timer errors in minimal sandboxes
      }
      idleTimer = null;
    }
  }

  function close() {
    clearIdleTimer();
    const cur = db;
    db = null;
    openCtor = null;
    openIdentity = null;
    if (cur) {
      try {
        cur.close();
      } catch {
        // Ignore close error
      }
    }
  }

  function scheduleIdleClose() {
    clearIdleTimer();
    if (!db || idleMs <= 0 || typeof setTimeout !== 'function') return;
    const t = setTimeout(() => {
      idleTimer = null;
      close();
    }, idleMs);
    if (t && typeof t.unref === 'function') {
      t.unref();
    }
    idleTimer = t;
  }

  function readDbIdentity() {
    if (typeof statSync !== 'function') return null;
    try {
      const st = statSync(dbPath, { bigint: true, throwIfNoEntry: false });
      if (!st) return null;
      return `${st.dev ?? ''}:${st.ino ?? ''}`;
    } catch {
      return null;
    }
  }

  function withWriteConnection(fn) {
    const DatabaseSync = getNodeSqliteDatabaseSync();
    if (!DatabaseSync) {
      throw new Error('node:sqlite DatabaseSync unavailable');
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    for (let attempt = 0; attempt < TSL_MAX_BUSY_ATTEMPTS; attempt += 1) {
      clearIdleTimer();
      try {
        if (db) {
          const curId = readDbIdentity();
          if (
            openCtor !== DatabaseSync ||
            curId === null ||
            (openIdentity !== null && curId !== openIdentity)
          ) {
            close();
          }
        }
        if (!db) {
          db = new DatabaseSync(dbPath);
          openCtor = DatabaseSync;
          db.exec(
            `PRAGMA busy_timeout = ${TSL_BUSY_TIMEOUT_WRITE_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = ${autoCheckpoint};`
          );
          if (typeof onOpen === 'function') {
            onOpen(db);
          }
          openIdentity = readDbIdentity();
        }
        const out = fn(db);
        scheduleIdleClose();
        return out;
      } catch (err) {
        close();
        if (attempt + 1 < TSL_MAX_BUSY_ATTEMPTS && isSqliteBusyError(err)) {
          continue;
        }
        throw err;
      }
    }
    return null;
  }

  return {
    withWriteConnection,
    close,
    isOpen: () => Boolean(db),
  };
}

export function tslReadMetaInt(db, key, fallback = 0) {
  const row = db.prepare('SELECT value FROM ledger_meta WHERE key = ?').get(key);
  const num = Number(row?.value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
}

export function tslReadAllSlimRows(db, cacheObj, persistedByLower, internString) {
  const convRows = db
    .prepare('SELECT cascade_id, lower_id, is_archived, meta_json FROM conversations')
    .all();

  for (const row of convRows) {
    let meta = {};
    try {
      meta = JSON.parse(row.meta_json) || {};
    } catch {
      meta = {};
    }
    const entry = {
      ...meta,
      ...(row.is_archived ? { archived: true } : {}),
      _coldSteps: true,
      steps: [],
    };
    if (!row.is_archived && entry.archived) {
      delete entry.archived;
    }
    cacheObj[row.cascade_id] = entry;
    if (!persistedByLower.has(row.lower_id)) {
      persistedByLower.set(row.lower_id, {
        cascadeId: row.cascade_id,
        metaJson: row.meta_json,
        archivedInt: row.is_archived ? 1 : 0,
        stepSigs: null,
      });
    }
  }

  const firstChunkStmt = db.prepare(
    `SELECT cascade_id, pos, accounting_json
     FROM steps
     ORDER BY cascade_id ASC, pos ASC
     LIMIT ?`
  );
  const nextChunkStmt = db.prepare(
    `SELECT cascade_id, pos, accounting_json
     FROM steps
     WHERE (cascade_id, pos) > (?, ?)
     ORDER BY cascade_id ASC, pos ASC
     LIMIT ?`
  );
  const arrayRows = typeof firstChunkStmt.setReturnArrays === 'function';
  if (arrayRows) {
    firstChunkStmt.setReturnArrays(true);
    nextChunkStmt.setReturnArrays(true);
  }
  let lastCascadeId;
  let target;
  let chunk = firstChunkStmt.all(HYDRATE_STEP_CHUNK_SIZE);
  while (chunk.length > 0) {
    for (let i = 0; i < chunk.length; i += 1) {
      const sRow = chunk[i];
      const cascadeId = arrayRows ? sRow[0] : sRow.cascade_id;
      if (cascadeId !== lastCascadeId) {
        lastCascadeId = cascadeId;
        target = cacheObj[cascadeId];
      }
      if (!target) continue;
      let parsedAcc = null;
      try {
        parsedAcc = JSON.parse(arrayRows ? sRow[2] : sRow.accounting_json);
      } catch {
        continue;
      }
      target.steps.push(buildSlimStepFromAccounting(parsedAcc, internString));
    }
    if (chunk.length < HYDRATE_STEP_CHUNK_SIZE) break;
    const lastRow = chunk[chunk.length - 1];
    chunk = nextChunkStmt.all(
      arrayRows ? lastRow[0] : lastRow.cascade_id,
      arrayRows ? lastRow[1] : lastRow.pos,
      HYDRATE_STEP_CHUNK_SIZE
    );
  }
}

export function tslReadHydratedSteps(db, cascadeId, slimSteps, persistedByLower, internString) {
  const pageSize = 256;
  const paged = slimSteps.length > pageSize;
  // Read every page from the same snapshot even if another process updates the ledger.
  if (paged) db.exec('BEGIN');
  const lower = String(cascadeId).toLowerCase();
  const convRow = db
    .prepare('SELECT cascade_id FROM conversations WHERE lower_id = ?')
    .get(lower);
  const dbCid = convRow?.cascade_id || cascadeId;
  const first = db.prepare(
    `SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ? ORDER BY pos ASC${paged ? ' LIMIT ?' : ''}`
  );
  const arrayRows = paged && typeof first.setReturnArrays === 'function';
  if (arrayRows) first.setReturnArrays(true);
  let detailRows = paged ? first.all(dbCid, pageSize) : first.all(dbCid);
  const hydrated = [];
  const prevDigest = persistedByLower.get(lower);
  const hydratedStepSigs =
    prevDigest?.cascadeId === dbCid && !prevDigest.stepSigs
      ? new Uint32Array(slimSteps.length * TSL_SIG_WORDS)
      : null;
  let posAligned = true;
  let nextPage = null;
  while (detailRows.length > 0) {
    for (const row of detailRows) {
      const pos = arrayRows ? row[0] : row.pos;
      const accounting = arrayRows ? row[1] : row.accounting_json;
      const detail = arrayRows ? row[2] : row.detail_json;
      if (Number(pos) !== hydrated.length) posAligned = false;
      let acc = null;
      let det = null;
      try {
        acc = JSON.parse(accounting);
      } catch {
        acc = slimSteps[hydrated.length] || {};
      }
      if (detail) {
        try {
          det = JSON.parse(detail);
        } catch {
          det = null;
        }
      }
      if (hydratedStepSigs && posAligned && hydrated.length < slimSteps.length) {
        tslStoreStepSignature(hydratedStepSigs, hydrated.length, accounting, detail);
      }
      hydrated.push(mergeStepFromStorage(acc, det, internString));
    }
    if (!paged || detailRows.length < pageSize) break;
    const last = detailRows[detailRows.length - 1];
    if (!nextPage) {
      nextPage = db.prepare(
        'SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ? AND pos > ? ORDER BY pos ASC LIMIT ?'
      );
      if (arrayRows) nextPage.setReturnArrays(true);
    }
    detailRows = nextPage.all(dbCid, arrayRows ? last[0] : last.pos, pageSize);
  }
  if (paged) db.exec('COMMIT');
  if (hydrated.length === 0) return slimSteps.map((s) => ({ ...s }));
  if (hydratedStepSigs && posAligned && hydrated.length === slimSteps.length) {
    prevDigest.stepSigs = hydratedStepSigs;
  }
  return hydrated;
}

export function tslReadChangedEntries(db, localWriteSeq, persistedByLower, internString, updatedEntries) {
  const changedConvs = db
    .prepare(
      `SELECT cascade_id, lower_id, is_archived, step_count, write_seq, meta_json
       FROM conversations
       WHERE write_seq > ?
       ORDER BY write_seq ASC`
    )
    .all(localWriteSeq);
  const selSteps = db.prepare(
    'SELECT pos, accounting_json FROM steps WHERE cascade_id = ? ORDER BY pos ASC'
  );
  for (const row of changedConvs) {
    let meta = {};
    try {
      meta = JSON.parse(row.meta_json) || {};
    } catch {
      meta = {};
    }
    const sRows = selSteps.all(row.cascade_id);
    const slimSteps = [];
    for (const sr of sRows) {
      try {
        slimSteps.push(buildSlimStepFromAccounting(JSON.parse(sr.accounting_json), internString));
      } catch {
        // Skip malformed step JSON
      }
    }
    const entry = {
      ...meta,
      ...(row.is_archived ? { archived: true } : {}),
      _coldSteps: true,
      steps: slimSteps,
    };
    if (!row.is_archived && entry.archived) {
      delete entry.archived;
    }
    persistedByLower.set(row.lower_id, {
      cascadeId: row.cascade_id,
      metaJson: row.meta_json,
      archivedInt: row.is_archived ? 1 : 0,
      stepSigs: null,
    });
    updatedEntries.push({
      cascadeId: row.cascade_id,
      lowerId: row.lower_id,
      entry,
    });
  }
}

/**
 * 轻量读取 SQLite 账本当前的 `(epoch, writeSeq)` 版本号（单次 2 行查询），供主线程判断热缓存是否与磁盘同步。
 *
 * @param {string} sqliteFilePath
 * @returns {{ epoch: number, writeSeq: number } | null}
 */
export function tslReadLedgerVersionMeta(sqliteFilePath) {
  if (!sqliteFilePath || !existsSync(sqliteFilePath)) return null;
  try {
    return tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      const hasMeta = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ledger_meta'")
        .get();
      if (!hasMeta) return null;
      const rows = db
        .prepare("SELECT key, value FROM ledger_meta WHERE key IN ('ledger_epoch', 'last_write_seq')")
        .all();
      let epoch = 1;
      let writeSeq = 0;
      for (const r of rows || []) {
        if (r?.key === 'ledger_epoch') epoch = Number(r.value) || 1;
        else if (r?.key === 'last_write_seq') writeSeq = Number(r.value) || 0;
      }
      return { epoch, writeSeq };
    });
  } catch {
    return null;
  }
}

/**
 * 在单一一致只读快照内按键集分块流式聚合 SQLite 账本中每个会话的 Token / 费用 / 步数摘要，
 * 每条步骤统计后立即释放，不在 Worker 进程中常驻完整瘦步骤副本。
 *
 * @param {string} sqliteFilePath
 * @param {{ resolveStepModel?: Function | null, computeStepCost: Function, normalizeSessionUuid: Function }} helpers
 * @returns {Map<string, object> | null}
 */
export function tslStreamSessionAccountingSummaries(
  sqliteFilePath,
  { resolveStepModel = null, computeStepCost, normalizeSessionUuid } = {}
) {
  if (!sqliteFilePath || !existsSync(sqliteFilePath)) return null;
  return tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('conversations', 'steps')")
      .all();
    if (!Array.isArray(tables) || tables.length < 2) return null;

    const internString = tslCreateInternPool();
    const totalsByCid = new Map();
    const metaByRawCid = new Map();
    const seenCids = new Set();

    db.exec('BEGIN');
    try {
      const convRows = db.prepare('SELECT cascade_id, is_archived FROM conversations').all();
      for (const row of convRows || []) {
        if (!row?.cascade_id) continue;
        metaByRawCid.set(row.cascade_id, Boolean(row.is_archived));
      }

      const firstChunkStmt = db.prepare(
        `SELECT cascade_id, pos, accounting_json
         FROM steps
         ORDER BY cascade_id ASC, pos ASC
         LIMIT ?`
      );
      const nextChunkStmt = db.prepare(
        `SELECT cascade_id, pos, accounting_json
         FROM steps
         WHERE (cascade_id, pos) > (?, ?)
         ORDER BY cascade_id ASC, pos ASC
         LIMIT ?`
      );
      const arrayRows = typeof firstChunkStmt.setReturnArrays === 'function';
      if (arrayRows) {
        firstChunkStmt.setReturnArrays(true);
        nextChunkStmt.setReturnArrays(true);
      }

      let curRawCid = null;
      let curStepCount = 0;
      let curTotalTokens = 0;
      let curCostUsd = 0;

      const commitCurrent = () => {
        if (!curRawCid || !metaByRawCid.has(curRawCid)) return;
        seenCids.add(curRawCid);
        const cid = normalizeSessionUuid(curRawCid);
        if (!cid) return;
        const summary = {
          recorded: true,
          stepCount: curStepCount,
          totalTokens: curTotalTokens,
          costUsd: +curCostUsd.toFixed(4),
          archived: Boolean(metaByRawCid.get(curRawCid)),
          hasUsage: curStepCount > 0 || curTotalTokens > 0,
        };
        const prev = totalsByCid.get(cid);
        if (!prev || summary.stepCount > prev.stepCount) {
          totalsByCid.set(cid, summary);
        }
      };

      let chunk = firstChunkStmt.all(HYDRATE_STEP_CHUNK_SIZE);
      while (chunk.length > 0) {
        for (let i = 0; i < chunk.length; i += 1) {
          const sRow = chunk[i];
          const rawCid = arrayRows ? sRow[0] : sRow.cascade_id;
          if (rawCid !== curRawCid) {
            commitCurrent();
            curRawCid = rawCid;
            curStepCount = 0;
            curTotalTokens = 0;
            curCostUsd = 0;
          }
          if (!metaByRawCid.has(rawCid)) continue;
          let parsedAcc = null;
          try {
            parsedAcc = JSON.parse(arrayRows ? sRow[2] : sRow.accounting_json);
          } catch {
            continue;
          }
          const st = buildSlimStepFromAccounting(parsedAcc, internString);
          if (!st || typeof st !== 'object') continue;
          curStepCount += 1;
          const inTok = Math.max(0, Number(st.inputTokens || 0));
          const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
          const outTok = Math.max(0, Number(st.outputTokens || 0));
          curTotalTokens += inTok + cacheTok + outTok;
          if (resolveStepModel) {
            try {
              const mInfo = resolveStepModel(st);
              const c = computeStepCost(st, mInfo?.pricing);
              if (Number.isFinite(c) && c > 0) curCostUsd += c;
            } catch {
              // ignore pricing failure on single step
            }
          }
        }
        if (chunk.length < HYDRATE_STEP_CHUNK_SIZE) break;
        const lastRow = chunk[chunk.length - 1];
        chunk = nextChunkStmt.all(
          arrayRows ? lastRow[0] : lastRow.cascade_id,
          arrayRows ? lastRow[1] : lastRow.pos,
          HYDRATE_STEP_CHUNK_SIZE
        );
      }
      commitCurrent();

      for (const [rawCid, archived] of metaByRawCid.entries()) {
        if (seenCids.has(rawCid)) continue;
        const cid = normalizeSessionUuid(rawCid);
        if (!cid || totalsByCid.has(cid)) continue;
        totalsByCid.set(cid, {
          recorded: true,
          stepCount: 0,
          totalTokens: 0,
          costUsd: 0,
          archived,
          hasUsage: false,
        });
      }
    } finally {
      try {
        db.exec('COMMIT');
      } catch {
        // ignore read transaction close error
      }
    }
    return totalsByCid;
  });
}
