/** @fileoverview Ledger controller, transactions and per-instance persisted state. */

import { existsSync, renameSync, rmSync } from 'node:fs';
import {
  DEFAULT_REDACTED_SESSION_TITLE,
  LEDGER_SCHEMA_VERSION,
  TSL_SIG_WORDS,
  dehydrateStepForColdMemory,
  normalizeLegacyEntriesForMigration,
  redactLedgerMetaObject,
  redactLedgerStepDetailObject,
  splitStepForStorage,
  tslCreateInternPool,
  tslSerializeEntryHeader,
  tslStoreStepSignature,
} from './codec.mjs';
import { SQLITE_IN_CHUNK_SIZE, computeSqliteWalSig } from '../sqlite/client.mjs';
import {
  createTslWriteConnectionManager,
  tslReadAllSlimRows,
  tslReadChangedEntries,
  tslReadHydratedSteps,
  tslReadMetaInt,
  tslWithSqliteConnection,
} from './read.mjs';
import { isPlainObject } from '../../core/http-helpers.mjs';
import { tslArchiveLegacyJsonToBak } from '../cache/json-files.mjs';
import {
  collectConversationArtifactNamesCached,
  extractConversationSearchDoc,
  invalidateConversationArtifactCache,
  searchLedgerSqliteFile,
  tslBackfillSearchIndexInDb,
  tslDeleteSearchDocsInDb,
  tslEnsureSearchSchema,
  tslPrepareSearchSeqBumpStmt,
  tslPrepareSearchUpsertStmt,
  tslRekeySearchDocInDb,
  tslScrubRedactedSearchDocsInDb,
  tslSyncSearchDocInDb,
  tslUpdateColdSearchMetaInDb,
  tslUpsertSearchDocInDb,
} from './search.mjs';

function isSqliteCorruptError(err) {
  const msg = String(err?.message || err?.errstr || err?.code || '');
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(
    msg
  );
}

function tslQuarantineCorruptDbFiles(sqliteFilePath) {
  if (!sqliteFilePath || !existsSync(sqliteFilePath)) return '';
  const stamp = Date.now();
  const quarantineBase = `${sqliteFilePath}.corrupt.${stamp}`;
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${sqliteFilePath}${suffix}`;
    if (!existsSync(src)) continue;
    try {
      renameSync(src, `${quarantineBase}${suffix}`);
    } catch {
      try {
        rmSync(src, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  }
  return quarantineBase;
}

function tslEnsureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      cascade_id TEXT PRIMARY KEY,
      lower_id TEXT NOT NULL UNIQUE,
      is_archived INTEGER NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      write_seq INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conv_write_seq ON conversations(write_seq);
    CREATE INDEX IF NOT EXISTS idx_conv_updated ON conversations(updated_at_ms);
    CREATE TABLE IF NOT EXISTS steps (
      cascade_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      accounting_json TEXT NOT NULL,
      detail_json TEXT,
      PRIMARY KEY (cascade_id, pos)
    );
  `);
  const verRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'")
    .get();
  if (!verRow) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('schema_version', ?)").run(
      LEDGER_SCHEMA_VERSION
    );
  }
  const epochRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'ledger_epoch'")
    .get();
  if (!epochRow) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('ledger_epoch', '1')").run();
  }
  const seqRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'last_write_seq'")
    .get();
  if (!seqRow) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', '0')").run();
  }
  tslEnsureSearchSchema(db);
}

/**
 * Creates a SQLite trajectory ledger controller for one database file.
 *
 * @param {{
 *   sqliteFilePath: string,
 *   legacyJsonPath?: string,
 *   loadJsonFn?: (filePath: string, fallback: any) => any,
 *   reuseWriteConnection?: boolean,
 *   writeConnIdleMs?: number,
 * }} options
 */
export function createTrajectorySqliteLedger({
  sqliteFilePath,
  legacyJsonPath = '',
  loadJsonFn = null,
  brainDirs = null,
  reuseWriteConnection = false,
  writeConnIdleMs = 120_000,
}) {
  const internString = tslCreateInternPool();
  // Cold sessions keep only the header. Hot sessions also keep a packed Uint32Array per-step digest.
  const persistedByLower = new Map();
  let localEpoch = 1;
  let localWriteSeq = 0;
  let lastSeenWalSig = '';
  const writeConnMgr =
    reuseWriteConnection && sqliteFilePath
      ? createTslWriteConnectionManager(sqliteFilePath, {
          idleCloseMs: writeConnIdleMs,
          onOpen: tslEnsureSchema,
        })
      : null;

  const closeWriteConnection = () => writeConnMgr?.close();
  function withLedgerWriteConnection(fn) {
    if (writeConnMgr) return writeConnMgr.withWriteConnection(fn);
    return tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      return fn(db);
    });
  }

  function refreshWalSigAfterOwnWrite() {
    lastSeenWalSig = computeSqliteWalSig(sqliteFilePath).sig;
  }


  function openAndHydrateInitialCore() {
    let migratedLegacy = false;
    const bakJsonPath = legacyJsonPath ? `${legacyJsonPath}.bak` : '';
    const hasLegacyJsonOnDisk = Boolean(
      legacyJsonPath && typeof loadJsonFn === 'function' && existsSync(legacyJsonPath)
    );
    const dbExistsBefore = existsSync(sqliteFilePath);

    if (!dbExistsBefore || hasLegacyJsonOnDisk) {
      tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
        tslEnsureSchema(db);
        const migRow = db
          .prepare("SELECT value FROM ledger_meta WHERE key = 'migrated_legacy_json'")
          .get();
        if (migRow?.value === '1') return;

        let rawLoaded = null;
        if (typeof loadJsonFn === 'function') {
          if (legacyJsonPath && existsSync(legacyJsonPath)) {
            rawLoaded = loadJsonFn(legacyJsonPath, null);
          } else if (!dbExistsBefore && bakJsonPath && existsSync(bakJsonPath)) {
            rawLoaded = loadJsonFn(bakJsonPath, null);
          }
        }

        let dedupedLegacy = null;
        const legacyArtifactsByLower = new Map();
        if (rawLoaded && isPlainObject(rawLoaded)) {
          dedupedLegacy = normalizeLegacyEntriesForMigration(rawLoaded);
          for (const { cascadeId, lowerId } of dedupedLegacy.values()) {
            legacyArtifactsByLower.set(
              lowerId,
              collectConversationArtifactNamesCached(cascadeId, brainDirs)
            );
          }
        }

        db.exec('BEGIN IMMEDIATE');
        try {
          const migRowInTx = db
            .prepare("SELECT value FROM ledger_meta WHERE key = 'migrated_legacy_json'")
            .get();
          if (migRowInTx?.value !== '1') {
            let seq = tslReadMetaInt(db, 'last_write_seq', 0);
            const nowMs = Date.now();
            if (dedupedLegacy) {
              const insConv = db.prepare(`
                INSERT OR REPLACE INTO conversations (
                  cascade_id, lower_id, is_archived, step_count, write_seq, updated_at_ms, meta_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
              `);
              const insStep = db.prepare(`
                INSERT OR REPLACE INTO steps (cascade_id, pos, accounting_json, detail_json)
                VALUES (?, ?, ?, ?)
              `);
              const upSearchDoc = tslPrepareSearchUpsertStmt(db);
              for (const { cascadeId, lowerId, entry } of dedupedLegacy.values()) {
                seq += 1;
                const steps = entry.steps || [];
                const header = tslSerializeEntryHeader(entry);
                const metaJson = JSON.stringify(header);
                const archivedInt = entry.archived ? 1 : 0;
                insConv.run(cascadeId, lowerId, archivedInt, steps.length, seq, nowMs, metaJson);
                for (let pos = 0; pos < steps.length; pos += 1) {
                  const { accountingTuple, detailObj } = splitStepForStorage(steps[pos]);
                  const accJson = JSON.stringify(accountingTuple);
                  const detJson = detailObj ? JSON.stringify(detailObj) : null;
                  insStep.run(cascadeId, pos, accJson, detJson);
                }
                tslUpsertSearchDocInDb(
                  db,
                  extractConversationSearchDoc({
                    cascadeId,
                    meta: header,
                    steps,
                    updatedAtMs: nowMs,
                    stepCount: steps.length,
                    isArchived: Boolean(archivedInt),
                    writeSeq: seq,
                    brainDirs,
                    artifactNames: legacyArtifactsByLower.get(lowerId),
                  }),
                  upSearchDoc
                );
              }
              migratedLegacy = true;
            }
            db.prepare(
              "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', ?)"
            ).run(String(seq));
            db.prepare(
              "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('migrated_legacy_json', '1')"
            ).run();
          }
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // Ignore rollback error
          }
          throw err;
        }
      });

      if (migratedLegacy || hasLegacyJsonOnDisk) {
        tslArchiveLegacyJsonToBak(legacyJsonPath);
      }
    }

    return hydrateAllSlimFromDb();
  }

  /**
   * Initializes schema, migrates legacy `.json` inside a single `BEGIN IMMEDIATE` transaction if needed,
   * self-heals corrupted SQLite images by quarantining `.corrupt.<ts>` and recovering from `.json.bak`,
   * and hydrates all conversations in cold slim accounting mode.
   */
  function openAndHydrateInitial() {
    try {
      return openAndHydrateInitialCore();
    } catch (err) {
      if (!isSqliteCorruptError(err)) {
        throw err;
      }
      persistedByLower.clear();
      closeWriteConnection();
      const quarantined = tslQuarantineCorruptDbFiles(sqliteFilePath);
      console.error(
        `Quarantined corrupt SQLite trajectory ledger (${quarantined || sqliteFilePath}): ${err.message}`
      );
      return openAndHydrateInitialCore();
    }
  }

  function hydrateAllSlimFromDb() {
    if (!existsSync(sqliteFilePath)) {
      localEpoch = 1;
      localWriteSeq = 0;
      lastSeenWalSig = '';
      return { cacheObj: Object.create(null) };
    }
    const cacheObj = Object.create(null);
    const walSigBeforeRead = computeSqliteWalSig(sqliteFilePath).sig;
    tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      db.exec('BEGIN');
      localEpoch = tslReadMetaInt(db, 'ledger_epoch', 1);
      localWriteSeq = tslReadMetaInt(db, 'last_write_seq', 0);
      tslReadAllSlimRows(db, cacheObj, persistedByLower, internString);
      db.exec('COMMIT');
    });
    lastSeenWalSig = walSigBeforeRead;
    return { cacheObj };
  }

  /**
   * Synchronously hydrates full `detail_json` rows for a single cold conversation.
   *
   * @param {string} cascadeId
   * @param {object} currentEntry
   * @returns {object[] | null}
   */
  function loadHydratedStepsForConversation(cascadeId, currentEntry) {
    if (!cascadeId || !currentEntry || !existsSync(sqliteFilePath)) return null;
    const slimSteps = Array.isArray(currentEntry.steps) ? currentEntry.steps : [];
    if (slimSteps.length === 0) return [];

    return tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      return tslReadHydratedSteps(db, cascadeId, slimSteps, persistedByLower, internString);
    });
  }

  /**
   * Persists dirty conversations and removals incrementally inside a single `BEGIN IMMEDIATE` transaction.
   *
   * @param {{
   *   upserts: Array<{ cascadeId: string, entry: object }>,
   *   removals: string[],
   *   bumpEpoch?: boolean,
   *   truncateAll?: boolean,
   * }} batch
   */
  function flushDeltaBatch({
    upserts = [],
    removals = [],
    bumpEpoch = false,
    truncateAll = false,
  } = {}) {
    if (upserts.length === 0 && removals.length === 0 && !bumpEpoch && !truncateAll) {
      return true;
    }

    // Pre-collect artifact basenames OUTSIDE `BEGIN IMMEDIATE` (with bounded TTL caching)
    // so hot flushes never block SQLite's exclusive write lock on filesystem `readdirSync`.
    if (truncateAll) {
      invalidateConversationArtifactCache();
    } else if (removals.length > 0) {
      for (const rawRem of removals) {
        invalidateConversationArtifactCache(rawRem);
      }
    }
    const precollectedArtifactsByLower = new Map();
    for (const item of upserts) {
      const cid = item?.cascadeId;
      const entry = item?.entry;
      if (!cid || !entry || typeof entry !== 'object') continue;
      const lower = String(cid).toLowerCase();
      if (entry._coldSteps && persistedByLower.has(lower)) continue;
      if (!precollectedArtifactsByLower.has(lower)) {
        precollectedArtifactsByLower.set(
          lower,
          collectConversationArtifactNamesCached(cid, brainDirs)
        );
      }
    }

    let committedMutation = false;
    let hadUnseenPeerChanges = false;
    withLedgerWriteConnection((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        let stagedTruncateMode = null;
        let anyDbMutation = false;
        const stagedDeletedLowers = new Set();
        const stagedPersistedByLower = new Map();
        const readCurrentPersisted = (lower) => {
          if (stagedPersistedByLower.has(lower)) return stagedPersistedByLower.get(lower);
          if (stagedDeletedLowers.has(lower)) return null;
          if (stagedTruncateMode === 'all') return null;
          const cur = persistedByLower.get(lower) || null;
          if (stagedTruncateMode === 'unarchived' && cur && !cur.archivedInt) return null;
          return cur;
        };

        const seqBefore = tslReadMetaInt(db, 'last_write_seq', localWriteSeq);
        const epochBefore = tslReadMetaInt(db, 'ledger_epoch', localEpoch);
        const peerDivergedBefore = epochBefore !== localEpoch || seqBefore > localWriteSeq;
        hadUnseenPeerChanges = !truncateAll && peerDivergedBefore;
        let seq = seqBefore;
        let epoch = epochBefore;
        const nowMs = Date.now();

        if (bumpEpoch || truncateAll || removals.length > 0) {
          epoch += 1;
          anyDbMutation = true;
          db.prepare(
            "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('ledger_epoch', ?)"
          ).run(String(epoch));
        }

        if (truncateAll) {
          anyDbMutation = true;
          const hasArchivedInDb = Boolean(
            db.prepare('SELECT 1 FROM conversations WHERE is_archived = 1 LIMIT 1').get()
          );
          if (!hasArchivedInDb) {
            db.exec('DELETE FROM steps; DELETE FROM conversations;');
            tslDeleteSearchDocsInDb(db, { truncateAll: true, truncateUnarchivedOnly: false });
            stagedTruncateMode = 'all';
            stagedDeletedLowers.clear();
            stagedPersistedByLower.clear();
          } else {
            if (peerDivergedBefore) {
              hadUnseenPeerChanges = true;
            }
            db.exec(`
              DELETE FROM steps WHERE cascade_id NOT IN (
                SELECT cascade_id FROM conversations WHERE is_archived = 1
              );
              DELETE FROM conversations WHERE is_archived = 0;
            `);
            tslDeleteSearchDocsInDb(db, { truncateAll: true, truncateUnarchivedOnly: true });
            stagedTruncateMode = 'unarchived';
            for (const [k, digest] of stagedPersistedByLower.entries()) {
              if (!digest?.archivedInt) stagedPersistedByLower.delete(k);
            }
          }
        } else if (removals.length > 0) {
          const lowerSet = new Set();
          const stepCidSet = new Set();
          for (const rawRem of removals) {
            const rawStr = String(rawRem || '').trim();
            if (!rawStr) continue;
            const lower = rawStr.toLowerCase();
            lowerSet.add(lower);
            stepCidSet.add(rawStr);
            const knownDigest = readCurrentPersisted(lower);
            if (knownDigest?.cascadeId) {
              stepCidSet.add(knownDigest.cascadeId);
            }
            stagedDeletedLowers.add(lower);
            stagedPersistedByLower.delete(lower);
          }
          const lowerList = Array.from(lowerSet);
          for (let off = 0; off < lowerList.length; off += SQLITE_IN_CHUNK_SIZE) {
            const chunk = lowerList.slice(off, off + SQLITE_IN_CHUNK_SIZE);
            const placeholders = chunk.map(() => '?').join(',');
            const existingRows = db
              .prepare(`SELECT cascade_id FROM conversations WHERE lower_id IN (${placeholders})`)
              .all(...chunk);
            for (const row of existingRows || []) {
              if (row?.cascade_id) {
                stepCidSet.add(row.cascade_id);
              }
            }
          }
          const stepCidList = Array.from(stepCidSet);
          for (let off = 0; off < stepCidList.length; off += SQLITE_IN_CHUNK_SIZE) {
            const chunk = stepCidList.slice(off, off + SQLITE_IN_CHUNK_SIZE);
            const placeholders = chunk.map(() => '?').join(',');
            db.prepare(`DELETE FROM steps WHERE cascade_id IN (${placeholders})`).run(...chunk);
          }
          for (let off = 0; off < lowerList.length; off += SQLITE_IN_CHUNK_SIZE) {
            const chunk = lowerList.slice(off, off + SQLITE_IN_CHUNK_SIZE);
            const placeholders = chunk.map(() => '?').join(',');
            db.prepare(`DELETE FROM conversations WHERE lower_id IN (${placeholders})`).run(
              ...chunk
            );
          }
          tslDeleteSearchDocsInDb(db, { lowerIds: lowerList });
        }

        if (upserts.length > 0) {
          const selExisting = db.prepare(
            'SELECT cascade_id, step_count, write_seq FROM conversations WHERE lower_id = ?'
          );
          const upConv = db.prepare(`
            INSERT OR REPLACE INTO conversations (
              cascade_id, lower_id, is_archived, step_count, write_seq, updated_at_ms, meta_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          const upStep = db.prepare(`
            INSERT OR REPLACE INTO steps (cascade_id, pos, accounting_json, detail_json)
            VALUES (?, ?, ?, ?)
          `);
          const upSlimStepKeepDetail = db.prepare(`
            INSERT INTO steps (cascade_id, pos, accounting_json, detail_json)
            VALUES (?, ?, ?, NULL)
            ON CONFLICT(cascade_id, pos) DO UPDATE SET
              accounting_json = excluded.accounting_json
          `);
          const truncSteps = db.prepare('DELETE FROM steps WHERE cascade_id = ? AND pos >= ?');
          const rekeyStepsCid = db.prepare('UPDATE steps SET cascade_id = ? WHERE cascade_id = ?');
          const upSearchDoc = tslPrepareSearchUpsertStmt(db);
          const bumpSearchSeq = tslPrepareSearchSeqBumpStmt(db);

          for (const { cascadeId, entry } of upserts) {
            if (!cascadeId || !entry || typeof entry !== 'object') continue;
            const lower = String(cascadeId).toLowerCase();
            const prevDbRow = selExisting.get(lower);
            if (prevDbRow?.cascade_id && prevDbRow.cascade_id !== cascadeId) {
              rekeyStepsCid.run(cascadeId, prevDbRow.cascade_id);
              anyDbMutation = true;
            }

            const prevDigest = readCurrentPersisted(lower);
            const header = tslSerializeEntryHeader(entry);
            const metaJson = JSON.stringify(header);
            const archivedInt = entry.archived ? 1 : 0;
            const steps = Array.isArray(entry.steps) ? entry.steps : [];

            // When an entry is still in `_coldSteps` mode (only metadata such as `signature`, `title`,
            // `workspaceUri`, or `archived` changed without hydrating `detail_json`), NEVER overwrite
            // `detail_json` with NULL or truncate newer steps written concurrently by a peer process.
            if (entry._coldSteps) {
              if (prevDbRow) {
                const preservedStepCount = Math.max(steps.length, Number(prevDbRow.step_count || 0));
                if (
                  prevDigest &&
                  prevDigest.cascadeId === cascadeId &&
                  prevDigest.metaJson === metaJson &&
                  prevDigest.archivedInt === archivedInt &&
                  prevDbRow.cascade_id === cascadeId &&
                  Number(prevDbRow.step_count || 0) === preservedStepCount
                ) {
                  continue;
                }
                seq += 1;
                anyDbMutation = true;
                upConv.run(cascadeId, lower, archivedInt, preservedStepCount, seq, nowMs, metaJson);
                tslUpdateColdSearchMetaInDb(db, {
                  cascadeId,
                  meta: header,
                  updatedAtMs: nowMs,
                  stepCount: preservedStepCount,
                  isArchived: Boolean(archivedInt),
                  writeSeq: seq,
                });
                stagedDeletedLowers.delete(lower);
                stagedPersistedByLower.set(lower, {
                  cascadeId,
                  metaJson,
                  archivedInt,
                  stepSigs:
                    preservedStepCount === steps.length ? prevDigest?.stepSigs || null : null,
                  searchDocSig: null,
                });
                continue;
              }

              // Cold entry flushed when row was absent in `conversations` (e.g. after external reset):
              // insert accounting tuples without ever clobbering any existing `detail_json`.
              for (let pos = 0; pos < steps.length; pos += 1) {
                const { accountingTuple } = splitStepForStorage(steps[pos]);
                upSlimStepKeepDetail.run(cascadeId, pos, JSON.stringify(accountingTuple));
              }
              seq += 1;
              anyDbMutation = true;
              upConv.run(cascadeId, lower, archivedInt, steps.length, seq, nowMs, metaJson);
              tslUpsertSearchDocInDb(
                db,
                extractConversationSearchDoc({
                  cascadeId,
                  meta: header,
                  steps,
                  updatedAtMs: nowMs,
                  stepCount: steps.length,
                  isArchived: Boolean(archivedInt),
                  writeSeq: seq,
                  brainDirs,
                  artifactNames: precollectedArtifactsByLower.get(lower),
                }),
                upSearchDoc
              );
              stagedDeletedLowers.delete(lower);
              stagedPersistedByLower.set(lower, {
                cascadeId,
                metaJson,
                archivedInt,
                stepSigs: null,
                searchDocSig: null,
              });
              continue;
            }

            const dbRowMatchesDigest = Boolean(
              prevDigest &&
                prevDigest.committedEpoch === epoch &&
                prevDbRow &&
                Number(prevDbRow.write_seq || 0) === prevDigest.committedWriteSeq
            );
            const prevStepSigs =
              prevDbRow &&
              prevDigest?.cascadeId === cascadeId &&
              prevDigest.stepSigs instanceof Uint32Array &&
              (prevDigest.committedWriteSeq === undefined || dbRowMatchesDigest)
                ? prevDigest.stepSigs
                : null;
            const prevStepRefs = Array.isArray(prevDigest?.stepRefs) ? prevDigest.stepRefs : null;
            const canSkipIdenticalStepRefs = Boolean(
              dbRowMatchesDigest &&
                prevStepSigs &&
                prevStepRefs &&
                Number(prevDbRow.step_count || 0) === prevDigest.stepCount
            );
            const nextStepSigs = new Uint32Array(steps.length * TSL_SIG_WORDS);
            if (canSkipIdenticalStepRefs) {
              const copyWords = Math.min(prevStepSigs.length, nextStepSigs.length);
              if (copyWords > 0) nextStepSigs.set(prevStepSigs.subarray(0, copyWords));
            }
            let anyStepWritten = false;

            for (let pos = 0; pos < steps.length; pos += 1) {
              const rawStep = steps[pos];
              if (
                canSkipIdenticalStepRefs &&
                pos < prevStepRefs.length &&
                rawStep === prevStepRefs[pos]
              ) {
                continue;
              }
              const { accountingTuple, detailObj } = splitStepForStorage(rawStep);
              const accJson = JSON.stringify(accountingTuple);
              const detJson = detailObj ? JSON.stringify(detailObj) : null;
              const isUnexpandedSlim = Boolean(rawStep?._isSlimStep === true && detJson === null);
              if (!tslStoreStepSignature(nextStepSigs, pos, accJson, detJson, prevStepSigs)) {
                if (isUnexpandedSlim) {
                  upSlimStepKeepDetail.run(cascadeId, pos, accJson);
                } else {
                  upStep.run(cascadeId, pos, accJson, detJson);
                }
                anyStepWritten = true;
              }
            }

            const prevCount = prevDbRow
              ? Number(prevDbRow.step_count || 0)
              : prevStepSigs
                ? prevStepSigs.length / TSL_SIG_WORDS
                : 0;
            if (steps.length < prevCount) {
              truncSteps.run(cascadeId, steps.length);
              anyStepWritten = true;
            }

            let nextCommittedWriteSeq = prevDbRow ? Number(prevDbRow.write_seq || 0) : 0;
            let nextSearchDocSig = dbRowMatchesDigest ? prevDigest?.searchDocSig || null : null;
            if (
              anyStepWritten ||
              !prevDbRow ||
              !prevDigest ||
              prevDigest.cascadeId !== cascadeId ||
              prevDbRow.cascade_id !== cascadeId ||
              prevDigest.metaJson !== metaJson ||
              prevDigest.archivedInt !== archivedInt ||
              prevCount !== steps.length
            ) {
              seq += 1;
              anyDbMutation = true;
              nextCommittedWriteSeq = seq;
              upConv.run(cascadeId, lower, archivedInt, steps.length, seq, nowMs, metaJson);
              nextSearchDocSig = tslSyncSearchDocInDb(
                db,
                extractConversationSearchDoc({
                  cascadeId,
                  meta: header,
                  steps,
                  updatedAtMs: nowMs,
                  stepCount: steps.length,
                  isArchived: Boolean(archivedInt),
                  writeSeq: seq,
                  brainDirs,
                  artifactNames: precollectedArtifactsByLower.get(lower),
                }),
                nextSearchDocSig,
                { upsertStmt: upSearchDoc, bumpSeqStmt: bumpSearchSeq }
              );
            }

            stagedDeletedLowers.delete(lower);
            stagedPersistedByLower.set(lower, {
              cascadeId,
              metaJson,
              archivedInt,
              stepSigs: nextStepSigs,
              stepRefs: steps.slice(),
              stepCount: steps.length,
              committedEpoch: epoch,
              committedWriteSeq: nextCommittedWriteSeq,
              searchDocSig: nextSearchDocSig,
            });
          }
        }

        if (!anyDbMutation) {
          db.exec('ROLLBACK');
          for (const [lower, digest] of stagedPersistedByLower.entries()) {
            persistedByLower.set(lower, digest);
          }
          return;
        }

        db.prepare(
          "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', ?)"
        ).run(String(seq));
        db.exec('COMMIT');
        committedMutation = true;
        if (stagedTruncateMode === 'all') {
          persistedByLower.clear();
        } else if (stagedTruncateMode === 'unarchived') {
          for (const [k, digest] of persistedByLower.entries()) {
            if (!digest?.archivedInt) persistedByLower.delete(k);
          }
        }
        for (const lower of stagedDeletedLowers) {
          persistedByLower.delete(lower);
        }
        for (const [lower, digest] of stagedPersistedByLower.entries()) {
          persistedByLower.set(lower, digest);
        }
        if (!hadUnseenPeerChanges) {
          localEpoch = epoch;
          localWriteSeq = seq;
        }
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });

    if (committedMutation && !hadUnseenPeerChanges) {
      refreshWalSigAfterOwnWrite();
    }
    return true;
  }

  /**
   * Checks WAL composite signature and pulls incremental updates or epoch resets written by peer processes.
   *
   * @returns {{
   *   changed: boolean,
   *   fullReset?: boolean,
   *   cacheObj?: Record<string, any>,
   *   updatedEntries?: Array<{ cascadeId: string, lowerId: string, entry: object }>,
   * }}
   */
  function syncExternalChangesIfNeeded({ force = false } = {}) {
    const walInfo = computeSqliteWalSig(sqliteFilePath);
    if (!walInfo.exists || !walInfo.sig || (!force && walInfo.sig === lastSeenWalSig)) {
      return { changed: false };
    }

    let fullResetNeeded = false;
    const updatedEntries = [];

    tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      const dbEpoch = tslReadMetaInt(db, 'ledger_epoch', 1);
      const dbSeq = tslReadMetaInt(db, 'last_write_seq', 0);
      if (dbEpoch !== localEpoch) {
        fullResetNeeded = true;
        return;
      }
      if (dbSeq <= localWriteSeq) {
        localWriteSeq = dbSeq;
        return;
      }
      tslReadChangedEntries(db, localWriteSeq, persistedByLower, internString, updatedEntries);
      localWriteSeq = dbSeq;
    });

    if (fullResetNeeded) {
      persistedByLower.clear();
      closeWriteConnection();
      const full = hydrateAllSlimFromDb();
      return { changed: true, fullReset: true, cacheObj: full.cacheObj };
    }

    lastSeenWalSig = walInfo.sig;
    if (updatedEntries.length === 0) {
      return { changed: false };
    }
    return { changed: true, fullReset: false, updatedEntries };
  }

  /**
   * 在单事务内在线脱敏指定已删会话的标题、Swarm 标题、子代理初始提示词及步骤明文提示词，
   * 100% 保留 `accounting_json` 与用量统计，递增 `ledger_epoch` 并执行 WAL 截断检查点清除旧明文页。
   *
   * @param {Iterable<string>} targetIds
   * @param {{ placeholderTitle?: string }} [options={}]
   * @returns {{ redactedConversations: number, redactedSteps: number, changedIds: string[] }}
   */
  function redactConversations(targetIds, { placeholderTitle = DEFAULT_REDACTED_SESSION_TITLE } = {}) {
    const lowers = [];
    const seen = new Set();
    for (const raw of targetIds || []) {
      const lower = String(raw || '').trim().toLowerCase();
      if (!lower || seen.has(lower)) continue;
      seen.add(lower);
      lowers.push(lower);
    }
    if (lowers.length === 0 || !existsSync(sqliteFilePath)) {
      return { redactedConversations: 0, redactedSteps: 0, changedIds: [] };
    }

    let redactedConversations = 0;
    let redactedSteps = 0;
    const changedIds = [];

    closeWriteConnection();
    tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      db.exec('PRAGMA secure_delete = ON;');
      db.exec('BEGIN IMMEDIATE');
      try {
        const stagedRedactedByLower = new Map();
        let seq = tslReadMetaInt(db, 'last_write_seq', localWriteSeq);
        let epoch = tslReadMetaInt(db, 'ledger_epoch', localEpoch);
        const nowMs = Date.now();

        const selConv = db.prepare(
          'SELECT cascade_id, lower_id, is_archived, meta_json FROM conversations WHERE lower_id = ?'
        );
        const updConv = db.prepare(
          'UPDATE conversations SET is_archived = 1, write_seq = ?, updated_at_ms = ?, meta_json = ? WHERE lower_id = ?'
        );
        const selSteps = db.prepare(
          'SELECT pos, detail_json FROM steps WHERE cascade_id = ? AND detail_json IS NOT NULL'
        );
        const updStep = db.prepare(
          'UPDATE steps SET detail_json = ? WHERE cascade_id = ? AND pos = ?'
        );

        let anyChanged = false;
        const searchScrubTargets = [];
        const orphanSearchLowers = [];

        for (const lower of lowers) {
          const convRow = selConv.get(lower);
          if (!convRow) {
            orphanSearchLowers.push(lower);
            continue;
          }

          let parsedMeta = {};
          try {
            parsedMeta = JSON.parse(convRow.meta_json) || {};
          } catch {
            parsedMeta = {};
          }
          const { meta: nextMeta, changed: metaChanged } = redactLedgerMetaObject(parsedMeta, {
            placeholderTitle,
          });

          const stepRows = selSteps.all(convRow.cascade_id) || [];
          let convStepsChanged = 0;
          for (const sr of stepRows) {
            let parsedDet = null;
            try {
              parsedDet = JSON.parse(sr.detail_json);
            } catch {
              continue;
            }
            const { detail: nextDet, changed: detChanged } = redactLedgerStepDetailObject(parsedDet);
            if (!detChanged) continue;
            updStep.run(nextDet ? JSON.stringify(nextDet) : null, convRow.cascade_id, sr.pos);
            convStepsChanged += 1;
            redactedSteps += 1;
          }

          if (metaChanged || !convRow.is_archived || convStepsChanged > 0) {
            seq += 1;
            const nextMetaJson = JSON.stringify(nextMeta);
            updConv.run(seq, nowMs, nextMetaJson, lower);
            stagedRedactedByLower.set(lower, {
              cascadeId: convRow.cascade_id,
              metaJson: nextMetaJson,
              archivedInt: 1,
              stepSigs: null,
            });
            redactedConversations += 1;
            changedIds.push(convRow.cascade_id);
            anyChanged = true;
          }
          searchScrubTargets.push({
            cascadeId: convRow.cascade_id,
            lowerId: lower,
            appSource: nextMeta?.appSource,
            updatedAtMs: nowMs,
            writeSeq: seq,
          });
        }

        if (orphanSearchLowers.length > 0) {
          tslDeleteSearchDocsInDb(db, { lowerIds: orphanSearchLowers });
        }
        if (searchScrubTargets.length > 0) {
          tslScrubRedactedSearchDocsInDb(db, searchScrubTargets);
        }

        if (anyChanged) {
          epoch += 1;
          db.prepare(
            "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('ledger_epoch', ?)"
          ).run(String(epoch));
          db.prepare(
            "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', ?)"
          ).run(String(seq));
        }

        db.exec('COMMIT');
        for (const [lower, digest] of stagedRedactedByLower.entries()) {
          persistedByLower.set(lower, digest);
        }
        localEpoch = epoch;
        localWriteSeq = seq;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }

      if (redactedConversations > 0 || redactedSteps > 0) {
        try {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // 忽略检查点异常，已提交数据安全无损
        }
      }
    });

    if (redactedConversations > 0 || redactedSteps > 0) {
      for (const cid of changedIds) {
        invalidateConversationArtifactCache(cid);
      }
      refreshWalSigAfterOwnWrite();
    }
    return { redactedConversations, redactedSteps, changedIds };
  }

  /**
   * 在单事务内将跨端 `move` 迁移的源会话账本条目无损重绑到新分配的 `toCascadeId`，
   * 保留全部历史步级 `accounting_json` 与 `detail_json`，同时消除源 ID 永久归档导致的双倍计费。
   *
   * @param {Array<{ fromCascadeId: string, toCascadeId: string, patchMeta?: Record<string, any> }>} rekeySpecs
   * @returns {{ rekeyedCount: number, pairs: Array<{ fromCascadeId: string, toCascadeId: string }> }}
   */
  function rekeyConversations(rekeySpecs = []) {
    const validSpecs = [];
    const seenFrom = new Set();
    for (const raw of Array.isArray(rekeySpecs) ? rekeySpecs : []) {
      const fromLower = String(raw?.fromCascadeId || '').trim().toLowerCase();
      const toCid = String(raw?.toCascadeId || '').trim();
      const toLower = toCid.toLowerCase();
      if (!fromLower || !toLower || fromLower === toLower || seenFrom.has(fromLower)) continue;
      seenFrom.add(fromLower);
      validSpecs.push({
        fromLower,
        toCid,
        toLower,
        patchMeta: isPlainObject(raw?.patchMeta) ? raw.patchMeta : null,
      });
    }
    if (validSpecs.length === 0 || !existsSync(sqliteFilePath)) {
      return { rekeyedCount: 0, pairs: [] };
    }

    const pairs = [];
    closeWriteConnection();
    tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        const stagedRekeyDeleted = new Set();
        const stagedRekeyUpserts = new Map();
        let seq = tslReadMetaInt(db, 'last_write_seq', localWriteSeq);
        let epoch = tslReadMetaInt(db, 'ledger_epoch', localEpoch);
        const nowMs = Date.now();

        const selConv = db.prepare(
          'SELECT cascade_id, lower_id, is_archived, step_count, meta_json FROM conversations WHERE lower_id = ?'
        );
        const delConv = db.prepare('DELETE FROM conversations WHERE lower_id = ?');
        const delSteps = db.prepare('DELETE FROM steps WHERE cascade_id = ?');
        const moveSteps = db.prepare('UPDATE steps SET cascade_id = ? WHERE cascade_id = ?');
        const insConv = db.prepare(`
          INSERT OR REPLACE INTO conversations (
            cascade_id, lower_id, is_archived, step_count, write_seq, updated_at_ms, meta_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        for (const { fromLower, toCid, toLower, patchMeta } of validSpecs) {
          const srcRow = selConv.get(fromLower);
          if (!srcRow) continue;

          const dstRow = selConv.get(toLower);
          const prevFromDigest = stagedRekeyUpserts.has(fromLower)
            ? stagedRekeyUpserts.get(fromLower)
            : stagedRekeyDeleted.has(fromLower)
              ? null
              : persistedByLower.get(fromLower) || null;

          if (dstRow && Number(dstRow.step_count || 0) >= Number(srcRow.step_count || 0)) {
            delSteps.run(srcRow.cascade_id);
            delConv.run(fromLower);
            tslRekeySearchDocInDb(db, { fromLower, deleteSourceOnly: true });
            stagedRekeyDeleted.add(fromLower);
            stagedRekeyUpserts.delete(fromLower);
            pairs.push({ fromCascadeId: srcRow.cascade_id, toCascadeId: dstRow.cascade_id });
            continue;
          }

          if (dstRow) {
            delSteps.run(dstRow.cascade_id);
            delConv.run(toLower);
            stagedRekeyDeleted.add(toLower);
            stagedRekeyUpserts.delete(toLower);
          }

          let parsedMeta = {};
          try {
            parsedMeta = JSON.parse(srcRow.meta_json) || {};
          } catch {
            parsedMeta = {};
          }
          const mergedMeta = patchMeta ? { ...parsedMeta, ...patchMeta } : { ...parsedMeta };
          delete mergedMeta.signature;
          let archivedInt = srcRow.is_archived ? 1 : 0;
          if (patchMeta && Object.prototype.hasOwnProperty.call(patchMeta, 'archived')) {
            archivedInt = patchMeta.archived ? 1 : 0;
          }
          if (!archivedInt && mergedMeta.archived) {
            delete mergedMeta.archived;
          } else if (archivedInt) {
            mergedMeta.archived = true;
          }
          const nextMetaJson = JSON.stringify(mergedMeta);

          moveSteps.run(toCid, srcRow.cascade_id);
          delConv.run(fromLower);
          seq += 1;
          insConv.run(
            toCid,
            toLower,
            archivedInt,
            Number(srcRow.step_count || 0),
            seq,
            nowMs,
            nextMetaJson
          );
          tslRekeySearchDocInDb(db, {
            fromLower,
            toCascadeId: toCid,
            toLower,
            nextMeta: mergedMeta,
            writeSeq: seq,
          });

          stagedRekeyDeleted.add(fromLower);
          stagedRekeyUpserts.delete(fromLower);
          stagedRekeyDeleted.delete(toLower);
          stagedRekeyUpserts.set(toLower, {
            cascadeId: toCid,
            metaJson: nextMetaJson,
            archivedInt,
            stepSigs: prevFromDigest?.stepSigs || null,
          });
          pairs.push({ fromCascadeId: srcRow.cascade_id, toCascadeId: toCid });
        }

        if (pairs.length > 0) {
          epoch += 1;
          db.prepare(
            "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('ledger_epoch', ?)"
          ).run(String(epoch));
          db.prepare(
            "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', ?)"
          ).run(String(seq));
        }

        db.exec('COMMIT');
        for (const lower of stagedRekeyDeleted) {
          persistedByLower.delete(lower);
        }
        for (const [lower, digest] of stagedRekeyUpserts.entries()) {
          persistedByLower.set(lower, digest);
        }
        localEpoch = epoch;
        localWriteSeq = seq;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });

    if (pairs.length > 0) {
      for (const pair of pairs) {
        invalidateConversationArtifactCache(pair.fromCascadeId);
        invalidateConversationArtifactCache(pair.toCascadeId);
      }
      refreshWalSigAfterOwnWrite();
    }
    return { rekeyedCount: pairs.length, pairs };
  }

  function releasePersistedStepSigs(lowerId) {
    const key = String(lowerId || '').trim().toLowerCase();
    if (!key) return;
    const prev = persistedByLower.get(key);
    if (prev) {
      if (prev.stepSigs) prev.stepSigs = null;
      if (prev.stepRefs) prev.stepRefs = null;
    }
  }

  function backfillSearchIndex({ maxBatch, brainDirs: overrideBrainDirs = null, geminiDir = '' } = {}) {
    if (!existsSync(sqliteFilePath)) {
      return { indexed: 0, remaining: 0 };
    }
    let canRefreshWalSig = false;
    const res = withLedgerWriteConnection((db) => {
      const out = tslBackfillSearchIndexInDb(db, {
        maxBatch,
        brainDirs: overrideBrainDirs || brainDirs,
        geminiDir,
      });
      if (out && out.indexed > 0) {
        const dbEpoch = tslReadMetaInt(db, 'ledger_epoch', localEpoch);
        const dbSeq = tslReadMetaInt(db, 'last_write_seq', localWriteSeq);
        canRefreshWalSig = dbEpoch === localEpoch && dbSeq <= localWriteSeq;
      }
      return out;
    });
    if (canRefreshWalSig) {
      refreshWalSigAfterOwnWrite();
    }
    return res || { indexed: 0, remaining: 0 };
  }

  function searchSessions(options = {}) {
    return searchLedgerSqliteFile(sqliteFilePath, {
      ...options,
      brainDirs: options.brainDirs || brainDirs,
    });
  }

  return {
    sqliteFilePath,
    internString,
    openAndHydrateInitial,
    loadHydratedStepsForConversation,
    flushDeltaBatch,
    syncExternalChangesIfNeeded,
    redactConversations,
    rekeyConversations,
    releasePersistedStepSigs,
    backfillSearchIndex,
    searchSessions,
    close: closeWriteConnection,
    getLocalVersion: () => ({ epoch: localEpoch, writeSeq: localWriteSeq }),
    dehydrateStep: (step) => dehydrateStepForColdMemory(step, internString),
  };
}
