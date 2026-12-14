/**
 * @fileoverview Compact, collinear-compressed per-account quota history store
 * (`quota/account-history.mjs`).
 *
 * Records 5-hour and weekly remaining-percentage trajectories across quota pools
 * for the active host account (from live telemetry) and saved backup accounts
 * (from scheduled OAuth refreshes). Bootstraps initial history from existing
 * `quota_reservation_state.json` observations when available.
 */


import { parseIsoMs } from '../metrics/measurement.mjs';
import {
  ACCOUNT_QUOTA_HISTORY_FILE,
  EXTERNAL_CHANNEL_BINDINGS_FILE,
  QUOTA_RESERVATION_STATE_FILE,
  lsRuntimeEndpoint,
} from '../core/environment.mjs';
import { createDeferredPersistTimer, loadJson, saveJson } from '../storage/cache/json-files.mjs';

const AQH_SCHEMA_VERSION = 1;
const AQH_MAX_ACCOUNTS = 32;
const AQH_MAX_POOLS_PER_ACCOUNT = 8;
const AQH_MAX_POINTS_PER_POOL = 1600;
const AQH_PERSIST_MIN_INTERVAL_MS = 30_000;
const AQH_RESET_DRIFT_PERSIST_MS = 30 * 60_000;
const AQH_CHANGE_EPSILON_PCT = 0.05;
const AQH_MAX_FLAT_MERGE_GAP_MS = 6 * 3600 * 1000;
const AQH_LEGACY_POOL_RECENCY_MS = 24 * 3600 * 1000;
const AQH_POOL_SORT_ORDER = Object.freeze({ Gemini: 0, Argon: 1, Carbon: 2, 'Claude & GPT': 3 });

function aqhNormStr(raw, maxLen = 80) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : '';
}

function aqhNormalizeResetIso(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(Math.floor(raw)).toISOString();
  }
  const ms = parseIsoMs(raw);
  return ms > 0 ? new Date(ms).toISOString() : '';
}

function aqhNormalizeTierMeta(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const tierId = aqhNormStr(raw.tierId, 64);
  const tierName = aqhNormStr(raw.tierName, 80);
  const tierMultiplier = aqhNormStr(raw.tierMultiplier, 16);
  const planName = aqhNormStr(raw.planName, 80);
  return {
    ...(tierId ? { tierId } : {}),
    ...(tierName ? { tierName } : {}),
    ...(tierMultiplier ? { tierMultiplier } : {}),
    ...(planName ? { planName } : {}),
  };
}

function aqhNormalizeSnapshotPools(rawPools) {
  if (!Array.isArray(rawPools) || rawPools.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawPools.length && out.length < AQH_MAX_POOLS_PER_ACCOUNT; i++) {
    const p = rawPools[i];
    const pk = aqhNormStr(p?.poolKey || p?.family || p?.poolLabel || '', 64);
    if (!pk || pk === 'Unknown' || seen.has(pk)) continue;
    const r5h = aqhClampPct(p?.remainingPct ?? p?.remaining5hPct);
    const rWk = aqhClampPct(p?.weeklyRemainingPct ?? p?.remainingWeeklyPct);
    if (r5h === null && rWk === null) continue;
    seen.add(pk);
    const resetTime = aqhNormalizeResetIso(p?.resetTime || p?.reset5h);
    const weeklyResetTime = aqhNormalizeResetIso(p?.weeklyResetTime || p?.resetWeekly);
    out.push({
      poolKey: pk,
      poolLabel: aqhNormStr(p?.poolLabel || pk, 80) || pk,
      ...(r5h !== null ? { remainingPct: r5h } : {}),
      ...(rWk !== null ? { weeklyRemainingPct: rWk } : {}),
      ...(resetTime ? { resetTime } : {}),
      ...(weeklyResetTime ? { weeklyResetTime } : {}),
    });
  }
  return out;
}

function aqhNormalizePersistedSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pools = aqhNormalizeSnapshotPools(raw.pools);
  const tierMeta = aqhNormalizeTierMeta(raw);
  const hasTier = Object.keys(tierMeta).length > 0;
  if (pools.length === 0 && !hasTier) return null;
  const fetchedAt = Number.isFinite(Number(raw.fetchedAt)) && Number(raw.fetchedAt) > 0
    ? Math.floor(Number(raw.fetchedAt))
    : 0;
  return {
    pools,
    fetchedAt,
    ...tierMeta,
  };
}

function aqhSnapshotsMateriallyEqual(prev, next) {
  if (!prev || !next) return false;
  if (
    (prev.tierId || '') !== (next.tierId || '') ||
    (prev.tierName || '') !== (next.tierName || '') ||
    (prev.tierMultiplier || '') !== (next.tierMultiplier || '') ||
    (prev.planName || '') !== (next.planName || '')
  ) {
    return false;
  }
  const prevPools = Array.isArray(prev.pools) ? prev.pools : [];
  const nextPools = Array.isArray(next.pools) ? next.pools : [];
  if (prevPools.length !== nextPools.length) return false;
  for (let i = 0; i < nextPools.length; i++) {
    const a = prevPools[i];
    const b = nextPools[i];
    if (a.poolKey !== b.poolKey || a.poolLabel !== b.poolLabel) return false;
    const a5 = a.remainingPct ?? null;
    const b5 = b.remainingPct ?? null;
    const aw = a.weeklyRemainingPct ?? null;
    const bw = b.weeklyRemainingPct ?? null;
    if (!aqhSameVal(a5, b5) || !aqhSameVal(aw, bw)) return false;
    const aR5 = parseIsoMs(a.resetTime);
    const bR5 = parseIsoMs(b.resetTime);
    if (Boolean(aR5) !== Boolean(bR5) || Math.abs(aR5 - bR5) > AQH_RESET_DRIFT_PERSIST_MS) {
      return false;
    }
    const aRw = parseIsoMs(a.weeklyResetTime);
    const bRw = parseIsoMs(b.weeklyResetTime);
    if (Boolean(aRw) !== Boolean(bRw) || Math.abs(aRw - bRw) > AQH_RESET_DRIFT_PERSIST_MS) {
      return false;
    }
  }
  return true;
}

function aqhSynthesizeLegacySnapshot(acc) {
  if (!acc || !(acc.pools instanceof Map) || acc.pools.size === 0) return null;
  let maxLastTs = 0;
  const candidates = [];
  for (const [pk, pVal] of acc.pools.entries()) {
    const pts = pVal?.points;
    if (!Array.isArray(pts) || pts.length === 0) continue;
    const last = pts[pts.length - 1];
    const lastTs = Number(last?.[0]) || 0;
    if (lastTs <= 0) continue;
    if (lastTs > maxLastTs) maxLastTs = lastTs;
    candidates.push({ pk, pVal, last, lastTs });
  }
  if (candidates.length === 0 || maxLastTs <= 0) return null;
  const pools = [];
  for (const { pk, pVal, last, lastTs } of candidates) {
    if (maxLastTs - lastTs > AQH_LEGACY_POOL_RECENCY_MS) continue;
    const r5h = aqhClampPct(last[1]);
    const rWk = aqhClampPct(last[2]);
    if (r5h === null && rWk === null) continue;
    const resetTime = pVal.reset5hMs > 0 ? new Date(pVal.reset5hMs).toISOString() : '';
    const weeklyResetTime = pVal.resetWeeklyMs > 0 ? new Date(pVal.resetWeeklyMs).toISOString() : '';
    pools.push({
      poolKey: pk,
      poolLabel: String(pVal.label || pk),
      ...(r5h !== null ? { remainingPct: r5h } : {}),
      ...(rWk !== null ? { weeklyRemainingPct: rWk } : {}),
      ...(resetTime ? { resetTime } : {}),
      ...(weeklyResetTime ? { weeklyResetTime } : {}),
    });
  }
  if (pools.length === 0) return null;
  pools.sort(
    (a, b) =>
      (AQH_POOL_SORT_ORDER[a.poolKey] ?? 99) - (AQH_POOL_SORT_ORDER[b.poolKey] ?? 99) ||
      a.poolKey.localeCompare(b.poolKey)
  );
  return {
    pools,
    fetchedAt: maxLastTs,
  };
}

function aqhClampPct(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.round(Math.max(0, Math.min(100, num)) * 10) / 10;
}

function aqhNormEmail(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function aqhSameVal(a, b) {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) < AQH_CHANGE_EPSILON_PCT;
}

const AQH_IMPULSE_MAX_SPAN_MS = 20 * 60_000;
const AQH_IMPULSE_MIN_JUMP_PCT = 3;
const AQH_IMPULSE_MAX_NEIGHBOR_DIFF_PCT = 1.2;

function aqhIsIsolatedUpwardImpulse(prevVal, curVal, nextVal) {
  if (prevVal === null || curVal === null || nextVal === null) return false;
  return (
    curVal - prevVal >= AQH_IMPULSE_MIN_JUMP_PCT &&
    curVal - nextVal >= AQH_IMPULSE_MIN_JUMP_PCT &&
    Math.abs(nextVal - prevVal) <= AQH_IMPULSE_MAX_NEIGHBOR_DIFF_PCT
  );
}

/**
 * Removes isolated single-sample upward spikes (e.g. cross-account `init` seed events
 * where remaining % momentarily jumps `94.8 -> 100 -> 94.7` within minutes and snaps
 * right back to the pre-spike trajectory).
 */
export function sanitizeQuotaHistoryPoints(points) {
  if (!Array.isArray(points) || points.length < 3) return false;
  let removed = false;
  let i = 1;
  while (i < points.length - 1) {
    const prev = points[i - 1];
    const cur = points[i];
    const next = points[i + 1];
    const spanMs = next[0] - prev[0];
    if (
      spanMs >= 0 &&
      spanMs <= AQH_IMPULSE_MAX_SPAN_MS &&
      (aqhIsIsolatedUpwardImpulse(prev[1], cur[1], next[1]) ||
        aqhIsIsolatedUpwardImpulse(prev[2], cur[2], next[2]))
    ) {
      points.splice(i, 1);
      removed = true;
      if (i > 1) i -= 1;
      continue;
    }
    i += 1;
  }
  return removed;
}

function aqhDownsamplePoints(points, targetLen) {
  if (points.length <= targetLen) return points;
  const keepRecent = Math.floor(targetLen * 0.65);
  const oldEnd = points.length - keepRecent;
  // Keep the oldest sample plus up to four extrema per chronological bucket.
  const buckets = Math.floor((targetLen - keepRecent - 1) / 4);
  const stride = Math.ceil((oldEnd - 1) / buckets);
  const compacted = [points[0]];
  for (let start = 1; start < oldEnd; start += stride) {
    const end = Math.min(oldEnd, start + stride);
    const indices = new Set();
    for (const column of [1, 2]) {
      let min = -1;
      let max = -1;
      for (let i = start; i < end; i++) {
        const value = points[i][column];
        if (value == null) continue;
        if (min < 0 || value < points[min][column]) min = i;
        if (max < 0 || value > points[max][column]) max = i;
      }
      if (min >= 0) {
        indices.add(min);
        indices.add(max);
      }
    }
    for (const i of [...indices].sort((a, b) => a - b)) compacted.push(points[i]);
  }
  for (let i = oldEnd; i < points.length; i++) {
    compacted.push(points[i]);
  }
  return compacted;
}

function aqhAppendPoint(points, tsMs, r5h, rWk) {
  const len = points.length;
  if (len === 0) {
    points.push([tsMs, r5h, rWk]);
    return true;
  }
  const last = points[len - 1];
  if (tsMs < last[0]) {
    return false;
  }
  const resolved5h = r5h !== null ? r5h : last[1];
  const resolvedWk = rWk !== null ? rWk : last[2];
  if (tsMs === last[0]) {
    if (!aqhSameVal(last[1], resolved5h) || !aqhSameVal(last[2], resolvedWk)) {
      last[1] = resolved5h;
      last[2] = resolvedWk;
      return true;
    }
    return false;
  }
  const unchanged = aqhSameVal(last[1], resolved5h) && aqhSameVal(last[2], resolvedWk);
  if (unchanged && len >= 2) {
    const prev = points[len - 2];
    const prevSame = aqhSameVal(prev[1], resolved5h) && aqhSameVal(prev[2], resolvedWk);
    if (prevSame && tsMs - prev[0] <= AQH_MAX_FLAT_MERGE_GAP_MS) {
      // Collinear flat segment: advance trailing endpoint timestamp in place
      if (tsMs - last[0] < 60_000) return false;
      last[0] = tsMs;
      return true;
    }
  }
  if (unchanged && tsMs - last[0] < 10 * 60_000) {
    return false;
  }
  points.push([tsMs, resolved5h, resolvedWk]);
  if (points.length > AQH_MAX_POINTS_PER_POOL) {
    const trimmed = aqhDownsamplePoints(points, Math.floor(AQH_MAX_POINTS_PER_POOL * 0.8));
    points.length = 0;
    for (let i = 0; i < trimmed.length; i++) points.push(trimmed[i]);
  }
  return true;
}

export function createAccountQuotaHistoryTracker({
  loadState = () => null,
  saveState = () => {},
  loadSeedEvents = () => null,
  persistMinIntervalMs = AQH_PERSIST_MIN_INTERVAL_MS,
  enableTrailingTimer = false,
} = {}) {
  const accountsMap = new Map();
  let latestHostEmail = '';
  let hydrated = false;
  let seededFromQr = false;
  let lastPersistMs = 0;
  let dirty = false;
  let pendingThrottledWrite = false;
  let snapshotTouched = false;
  const minPersistIntervalMs = Math.max(0, Number(persistMinIntervalMs) || 0);
  const persistTimer = createDeferredPersistTimer(
    () => persistIfNeeded(Date.now(), true),
    enableTrailingTimer
  );

  function ensureAccountEntry(email, nowMs) {
    let acc = accountsMap.get(email);
    if (acc) {
      acc.updatedAtMs = nowMs;
      return acc;
    }
    if (accountsMap.size >= AQH_MAX_ACCOUNTS) {
      let oldestEmail = null;
      let oldestTs = Infinity;
      for (const [k, v] of accountsMap.entries()) {
        if ((v.updatedAtMs || 0) < oldestTs) {
          oldestTs = v.updatedAtMs || 0;
          oldestEmail = k;
        }
      }
      if (oldestEmail) accountsMap.delete(oldestEmail);
    }
    acc = { updatedAtMs: nowMs, pools: new Map(), latestSnapshot: null };
    accountsMap.set(email, acc);
    return acc;
  }

  function hydrate() {
    if (hydrated) return;
    hydrated = true;
    try {
      const raw = loadState();
      if (raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object') {
        seededFromQr = Boolean(raw.seededFromQr);
        for (const [rawEmail, accVal] of Object.entries(raw.accounts)) {
          const email = aqhNormEmail(rawEmail);
          if (!email || !accVal || typeof accVal !== 'object') continue;
          const poolsMap = new Map();
          for (const [pk, pVal] of Object.entries(accVal.pools || {})) {
            if (!pk || !pVal || !Array.isArray(pVal.points)) continue;
            const cleanPts = [];
            for (let i = 0; i < pVal.points.length; i++) {
              const pt = pVal.points[i];
              if (!Array.isArray(pt) || !(Number(pt[0]) > 0)) continue;
              const r5 = aqhClampPct(pt[1]);
              const rw = aqhClampPct(pt[2]);
              if (r5 === null && rw === null) continue;
              cleanPts.push([Math.floor(Number(pt[0])), r5, rw]);
            }
            if (cleanPts.length > 0) {
              if (sanitizeQuotaHistoryPoints(cleanPts)) {
                dirty = true;
              }
              poolsMap.set(pk, {
                label: String(pVal.label || pk),
                reset5hMs: Number(pVal.reset5hMs) > 0 ? Math.floor(Number(pVal.reset5hMs)) : 0,
                resetWeeklyMs:
                  Number(pVal.resetWeeklyMs) > 0 ? Math.floor(Number(pVal.resetWeeklyMs)) : 0,
                points: aqhDownsamplePoints(cleanPts, AQH_MAX_POINTS_PER_POOL),
              });
            }
          }
          const latestSnapshot = aqhNormalizePersistedSnapshot(accVal.latestSnapshot);
          if (poolsMap.size > 0 || latestSnapshot) {
            accountsMap.set(email, {
              updatedAtMs: Number(accVal.updatedAtMs) || Date.now(),
              pools: poolsMap,
              latestSnapshot,
            });
          }
        }
      }
    } catch {
      // Ignore corrupt history file and start fresh
    }
  }

  function seedFromReservationEventsIfEmpty(activeEmail) {
    if (seededFromQr || !activeEmail) return;
    const existing = accountsMap.get(activeEmail);
    if (existing && existing.pools.size > 0) {
      seededFromQr = true;
      return;
    }
    seededFromQr = true;
    try {
      const qr = loadSeedEvents();
      const events = Array.isArray(qr?.events) ? qr.events : [];
      if (events.length === 0) return;
      const acc = ensureAccountEntry(activeEmail, Date.now());
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const pk = String(ev?.pool || '').trim();
        const win = String(ev?.win || '').trim();
        const tsMs = parseIsoMs(ev?.ts);
        const used = Number(ev?.usedPct);
        if (!pk || !(tsMs > 0) || !Number.isFinite(used)) continue;
        const rem = aqhClampPct(100 - used);
        if (rem === null) continue;
        let poolEntry = acc.pools.get(pk);
        if (!poolEntry) {
          if (acc.pools.size >= AQH_MAX_POOLS_PER_ACCOUNT) continue;
          poolEntry = { label: pk, reset5hMs: 0, resetWeeklyMs: 0, points: [] };
          acc.pools.set(pk, poolEntry);
        }
        if (ev?.event === 'init' && poolEntry.points.length > 0) {
          const lastPt = poolEntry.points[poolEntry.points.length - 1];
          const prevVal = win === 'weekly' ? lastPt[2] : lastPt[1];
          if (prevVal !== null && rem - prevVal >= AQH_IMPULSE_MIN_JUMP_PCT) {
            continue;
          }
        }
        aqhAppendPoint(
          poolEntry.points,
          tsMs,
          win === '5h' ? rem : null,
          win === 'weekly' ? rem : null
        );
        dirty = true;
      }
      for (const poolEntry of acc.pools.values()) {
        sanitizeQuotaHistoryPoints(poolEntry.points);
      }
    } catch {
      // Optional seed is best-effort
    }
  }

  function persistIfNeeded(nowMs, force = false) {
    if (!dirty && !(force && snapshotTouched)) {
      if (force) persistTimer.clear();
      return;
    }
    if (!force && lastPersistMs > 0 && minPersistIntervalMs > 0) {
      const elapsed = nowMs - lastPersistMs;
      if (elapsed >= 0 && elapsed < minPersistIntervalMs) {
        pendingThrottledWrite = true;
        persistTimer.schedule(minPersistIntervalMs - elapsed);
        return;
      }
    }
    persistTimer.clear();
    lastPersistMs = nowMs;
    dirty = false;
    pendingThrottledWrite = false;
    snapshotTouched = false;
    const serializedAccounts = {};
    for (const [email, acc] of accountsMap.entries()) {
      const poolsObj = {};
      for (const [pk, pVal] of acc.pools.entries()) {
        if (!pVal.points.length) continue;
        poolsObj[pk] = {
          label: pVal.label,
          ...(pVal.reset5hMs > 0 ? { reset5hMs: pVal.reset5hMs } : {}),
          ...(pVal.resetWeeklyMs > 0 ? { resetWeeklyMs: pVal.resetWeeklyMs } : {}),
          points: pVal.points,
        };
      }
      if (Object.keys(poolsObj).length > 0 || acc.latestSnapshot) {
        serializedAccounts[email] = {
          updatedAtMs: acc.updatedAtMs,
          pools: poolsObj,
          ...(acc.latestSnapshot ? { latestSnapshot: acc.latestSnapshot } : {}),
        };
      }
    }
    try {
      saveState({
        schemaVersion: AQH_SCHEMA_VERSION,
        seededFromQr,
        updatedAt: new Date(nowMs).toISOString(),
        accounts: serializedAccounts,
      });
    } catch {
      // Best-effort persistence
    }
  }

  function recordSnapshot(rawEmail, pools, nowMs = Date.now(), opts = {}) {
    const { isActiveHost = false } = opts || {};
    const email = aqhNormEmail(rawEmail);
    const normalizedPools = aqhNormalizeSnapshotPools(pools);
    const incomingTier = aqhNormalizeTierMeta(opts);
    const hasIncomingTier = Object.keys(incomingTier).length > 0;
    if (!email || (normalizedPools.length === 0 && !hasIncomingTier)) return;
    hydrate();
    if (isActiveHost) {
      latestHostEmail = email;
      seedFromReservationEventsIfEmpty(email);
    }
    const tsMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
    const acc = ensureAccountEntry(email, tsMs);
    let anyChanged = false;

    for (let i = 0; i < normalizedPools.length; i++) {
      const p = normalizedPools[i];
      const pk = p.poolKey;
      const r5h = p.remainingPct ?? null;
      const rWk = p.weeklyRemainingPct ?? null;

      let poolEntry = acc.pools.get(pk);
      if (!poolEntry) {
        if (acc.pools.size >= AQH_MAX_POOLS_PER_ACCOUNT) continue;
        poolEntry = {
          label: p.poolLabel,
          reset5hMs: 0,
          resetWeeklyMs: 0,
          points: [],
        };
        acc.pools.set(pk, poolEntry);
      }
      if (p.poolLabel) poolEntry.label = p.poolLabel;
      const nextReset5h = parseIsoMs(p.resetTime);
      const nextResetWk = parseIsoMs(p.weeklyResetTime);
      // Unused pools slide resetTime forward on every poll; defer small drifts until the next sample or flush.
      if (nextReset5h > 0 && nextReset5h !== poolEntry.reset5hMs) {
        if (Math.abs(nextReset5h - poolEntry.reset5hMs) > AQH_RESET_DRIFT_PERSIST_MS) anyChanged = true;
        else dirty = true;
        poolEntry.reset5hMs = nextReset5h;
      }
      if (nextResetWk > 0 && nextResetWk !== poolEntry.resetWeeklyMs) {
        if (Math.abs(nextResetWk - poolEntry.resetWeeklyMs) > AQH_RESET_DRIFT_PERSIST_MS) anyChanged = true;
        else dirty = true;
        poolEntry.resetWeeklyMs = nextResetWk;
      }
      if (aqhAppendPoint(poolEntry.points, tsMs, r5h, rWk)) {
        anyChanged = true;
      }
    }

    const prevSnap = acc.latestSnapshot;
    const prevTier = aqhNormalizeTierMeta(prevSnap);
    const mergedTier =
      incomingTier.tierId || incomingTier.tierName
        ? incomingTier
        : { ...prevTier, ...incomingTier };
    const nextPools =
      normalizedPools.length > 0
        ? normalizedPools
        : Array.isArray(prevSnap?.pools)
          ? prevSnap.pools
          : [];
    const nextSnapshot = {
      pools: nextPools,
      fetchedAt: Math.max(tsMs, Number(prevSnap?.fetchedAt) || 0),
      ...mergedTier,
    };
    if (!aqhSnapshotsMateriallyEqual(prevSnap, nextSnapshot)) {
      anyChanged = true;
    } else if (tsMs > (Number(prevSnap?.fetchedAt) || 0)) {
      snapshotTouched = true;
    }
    acc.latestSnapshot = nextSnapshot;

    if (anyChanged) {
      dirty = true;
      persistIfNeeded(tsMs, false);
    } else if (pendingThrottledWrite) {
      persistIfNeeded(tsMs, false);
    }
  }

  function removeAccount(rawEmail, nowMs = Date.now()) {
    const email = aqhNormEmail(rawEmail);
    if (!email) return;
    hydrate();
    if (accountsMap.delete(email)) {
      dirty = true;
      persistIfNeeded(nowMs, true);
    }
  }

  function getHistoryPayload({ allowedEmails = null } = {}) {
    hydrate();
    const allowSet = Array.isArray(allowedEmails)
      ? new Set(allowedEmails.map(aqhNormEmail).filter(Boolean))
      : null;
    const out = {};
    for (const [email, acc] of accountsMap.entries()) {
      if (allowSet && !allowSet.has(email)) continue;
      const poolsObj = {};
      for (const [pk, pVal] of acc.pools.entries()) {
        if (!pVal.points.length) continue;
        poolsObj[pk] = {
          label: pVal.label,
          ...(pVal.reset5hMs > 0 ? { reset5hMs: pVal.reset5hMs } : {}),
          ...(pVal.resetWeeklyMs > 0 ? { resetWeeklyMs: pVal.resetWeeklyMs } : {}),
          points: pVal.points,
        };
      }
      if (Object.keys(poolsObj).length > 0) {
        out[email] = { pools: poolsObj };
      }
    }
    return out;
  }

  function getLatestSnapshots({ allowedEmails = null } = {}) {
    hydrate();
    const allowSet = Array.isArray(allowedEmails)
      ? new Set(allowedEmails.map(aqhNormEmail).filter(Boolean))
      : null;
    const out = {};
    for (const [email, acc] of accountsMap.entries()) {
      if (allowSet && !allowSet.has(email)) continue;
      const snap = acc.latestSnapshot || aqhSynthesizeLegacySnapshot(acc);
      if (!snap) continue;
      out[email] = {
        pools: Array.isArray(snap.pools) ? snap.pools.map((p) => ({ ...p })) : [],
        fetchedAt: Number(snap.fetchedAt) || 0,
        ...(snap.tierId ? { tierId: snap.tierId } : {}),
        ...(snap.tierName ? { tierName: snap.tierName } : {}),
        ...(snap.tierMultiplier ? { tierMultiplier: snap.tierMultiplier } : {}),
        ...(snap.planName ? { planName: snap.planName } : {}),
      };
    }
    return out;
  }

  function reset() {
    accountsMap.clear();
    latestHostEmail = '';
    hydrated = true;
    seededFromQr = false;
    persistTimer.clear();
    lastPersistMs = 0;
    dirty = false;
    pendingThrottledWrite = false;
    snapshotTouched = false;
  }

  return {
    recordSnapshot,
    removeAccount,
    getHistoryPayload,
    getLatestSnapshots,
    getLatestHostEmail: () => latestHostEmail,
    flush: (nowMs = Date.now()) => persistIfNeeded(nowMs, true),
    reset,
  };
}

function aqhIsTestRuntime() {
  return (
    lsRuntimeEndpoint?.addr === 'test.invalid' ||
    String(process?.env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid'
  );
}

const defaultAccountQuotaHistoryTracker = createAccountQuotaHistoryTracker({
  loadState: () => (aqhIsTestRuntime() ? null : loadJson(ACCOUNT_QUOTA_HISTORY_FILE, null)),
  saveState: (payload) => {
    if (!aqhIsTestRuntime()) saveJson(ACCOUNT_QUOTA_HISTORY_FILE, payload, { indent: 0 });
  },
  loadSeedEvents: () => (aqhIsTestRuntime() ? null : loadJson(QUOTA_RESERVATION_STATE_FILE, null)),
  enableTrailingTimer: true,
});

export function recordAccountQuotaSnapshot(email, pools, nowMs = Date.now(), opts = {}) {
  defaultAccountQuotaHistoryTracker.recordSnapshot(email, pools, nowMs, opts);
}

export function removeAccountQuotaHistory(email, nowMs = Date.now()) {
  defaultAccountQuotaHistoryTracker.removeAccount(email, nowMs);
}

export function getAccountQuotaHistoryPayload(opts = {}) {
  return defaultAccountQuotaHistoryTracker.getHistoryPayload(opts);
}

export function getAccountLatestQuotaSnapshots(opts = {}) {
  return defaultAccountQuotaHistoryTracker.getLatestSnapshots(opts);
}

export function getLatestRecordedHostEmail() {
  return defaultAccountQuotaHistoryTracker.getLatestHostEmail();
}

export function flushAccountQuotaHistoryNow(nowMs = Date.now()) {
  defaultAccountQuotaHistoryTracker.flush(nowMs);
}

export function resetAccountQuotaHistoryState() {
  defaultAccountQuotaHistoryTracker.reset();
}

const ECB_CHANNELS = Object.freeze(['external_custom', 'gemini_api', 'vertex_ai']);
const ecbMemoryByEndpoint = new Map();
let ecbDiskLoaded = false;

function ecbEnsureLoaded() {
  if (ecbDiskLoaded) return;
  ecbDiskLoaded = true;
  if (aqhIsTestRuntime()) return;
  const saved = loadJson(EXTERNAL_CHANNEL_BINDINGS_FILE, null);
  if (!saved || typeof saved !== 'object' || typeof saved.endpoints !== 'object') return;
  for (const [epKey, rawMap] of Object.entries(saved.endpoints)) {
    if (!rawMap || typeof rawMap !== 'object') continue;
    const epObj = {};
    for (const ch of ECB_CHANNELS) {
      const item = rawMap[ch];
      if (!item || typeof item !== 'object') continue;
      epObj[ch] = {
        identitySig: String(item.identitySig || ''),
        active: Boolean(item.active),
        sinceMs: Math.max(0, Number(item.sinceMs || 0)),
        updatedAtMs: Math.max(0, Number(item.updatedAtMs || 0)),
      };
    }
    ecbMemoryByEndpoint.set(epKey, epObj);
  }
}

function ecbPersistToDisk() {
  if (aqhIsTestRuntime()) return;
  const endpoints = {};
  for (const [epKey, epObj] of ecbMemoryByEndpoint.entries()) {
    endpoints[epKey] = epObj;
  }
  saveJson(EXTERNAL_CHANNEL_BINDINGS_FILE, { version: 1, endpoints });
}

// RPC 可能只返回启用标志或部分身份信息。合并同一凭证的已知字段，明确冲突时才重新计数。
function mergeActiveBindingSignature(previous, current) {
  if (previous === current) return current;
  if (previous === 'adc:local' && current.startsWith('adc:')) return current;
  if (current === 'adc:local' && previous.startsWith('adc:')) return previous;

  const oldKey = /^key:(.*):(\d+)$/.exec(previous);
  const newKey = /^key:(.*):(\d+)$/.exec(current);
  if (!oldKey || !newKey) return null;
  const [, oldSuffix, oldLength] = oldKey;
  const [, newSuffix, newLength] = newKey;
  if (oldSuffix && newSuffix && oldSuffix !== newSuffix) return null;
  if (oldLength !== '0' && newLength !== '0' && oldLength !== newLength) return null;
  return `key:${newSuffix || oldSuffix}:${newLength === '0' ? oldLength : newLength}`;
}

/**
 * 追踪外部计费通道的当前 API / 密钥绑定身份签名：
 * - 首次观测到某通道启用时，`sinceMs = 0`（保留当前已配密钥/反代下的既有累计）；
 * - 同一身份持续使用期间绝不按 5h 或 7d 清零/过期；
 * - 仅当 API 接入源、模型列表或密钥尾号/长度发生变更（或被移除后重新启用）时，推进 `sinceMs = nowMs` 重新累计。
 */
export function resolveExternalChannelBindings({
  endpointId = 'local',
  detectedExternalCatalog = null,
  geminiApiKeyStatus = null,
  isGeminiApiKeyActive = false,
  isVertexAdcActive = false,
  cliBillingMode = '',
  hasDesktopUserStatus = false,
  hasAuthoritativeCatalog = false,
  accountScope = '',
  nowMs = Date.now(),
} = {}) {
  ecbEnsureLoaded();
  const epKey = String(endpointId || 'local');
  let epStore = ecbMemoryByEndpoint.get(epKey);
  if (!epStore) {
    epStore = {};
    ecbMemoryByEndpoint.set(epKey, epStore);
  }

  let dirty = false;
  const bindings = {};
  const sigParts = [];

  for (const channelKey of ECB_CHANNELS) {
    const prev = epStore[channelKey] || null;
    const catBucket = detectedExternalCatalog?.get?.(channelKey) || null;
    const catSources = Array.isArray(catBucket?.sources) ? [...catBucket.sources].filter(Boolean) : [];
    const catModels = Array.isArray(catBucket?.models) ? [...catBucket.models].filter(Boolean) : [];
    let active = false;
    let identitySig = '';
    let authoritativeOff = false;

    if (channelKey === 'gemini_api') {
      active = isGeminiApiKeyActive || (!hasDesktopUserStatus && cliBillingMode === 'gemini_api');
      if (active) {
        identitySig = isGeminiApiKeyActive
          ? `key:${String(geminiApiKeyStatus?.savedKeySuffix || '')}:${Math.max(0, Number(geminiApiKeyStatus?.savedKeyLength || 0))}`
          : 'cli:gemini';
      } else {
        authoritativeOff = geminiApiKeyStatus !== null || prev?.identitySig === 'cli:gemini';
      }
    } else if (channelKey === 'vertex_ai') {
      // 宿主状态缺失时，缓存的模型目录不能证明 ADC 已切换为目录中的接入源。
      const pendingAdc = !hasDesktopUserStatus && prev?.active && prev.identitySig.startsWith('adc:');
      active = Boolean(
        isVertexAdcActive || (!hasDesktopUserStatus && cliBillingMode === 'vertex_ai') ||
          (catBucket && !pendingAdc)
      );
      if (active) {
        identitySig = isVertexAdcActive
          ? `adc:${String(accountScope || 'local').trim().toLowerCase()}`
          : catBucket
            ? `src:${[...(catSources.length > 0 ? catSources : catModels)].sort().join('|')}`
            : 'cli:vertex';
      } else {
        authoritativeOff = prev?.identitySig.startsWith('src:')
          ? hasAuthoritativeCatalog
          : hasDesktopUserStatus || prev?.identitySig === 'cli:vertex';
      }
    } else {
      active = Boolean(catBucket);
      if (active) {
        identitySig =
          catSources.length > 0
            ? `src:${[...catSources].sort().join('|')}`
            : `models:${[...catModels].sort().join('|')}`;
      } else {
        authoritativeOff = Boolean(hasAuthoritativeCatalog);
      }
    }

    let effectiveActive = active;
    let effectiveSig = identitySig;
    let effectiveSinceMs = 0;

    if (active) {
      const merged = prev?.active ? mergeActiveBindingSignature(prev.identitySig, identitySig) : null;
      effectiveSig = merged ?? identitySig;
      if (prev) effectiveSinceMs = merged === null ? nowMs : prev.sinceMs;
      if (!prev?.active || prev.identitySig !== effectiveSig) {
        epStore[channelKey] = {
          identitySig: effectiveSig,
          active: true,
          sinceMs: effectiveSinceMs,
          updatedAtMs: nowMs,
        };
        dirty = true;
      }
    } else if (prev) {
      if (prev.active && authoritativeOff) {
        epStore[channelKey] = {
          ...prev,
          active: false,
          updatedAtMs: nowMs,
        };
        dirty = true;
      } else if (prev.active && !authoritativeOff) {
        // 保留累计起点，但不在宿主离线时把上次的密钥或 ADC 显示为正在使用。
        effectiveActive = hasDesktopUserStatus || channelKey === 'external_custom';
        effectiveSig = prev.identitySig;
        effectiveSinceMs = Math.max(0, Number(prev.sinceMs || 0));
      }
    }

    bindings[channelKey] = {
      active: effectiveActive,
      identitySig: effectiveSig,
      sinceMs: effectiveSinceMs,
      activeSources: catSources,
    };
    sigParts.push(`${channelKey}:${effectiveActive ? 1 : 0}:${effectiveSig}:${effectiveSinceMs}`);
  }

  if (dirty) {
    if (ecbMemoryByEndpoint.size > 16) {
      const oldestKey = ecbMemoryByEndpoint.keys().next().value;
      if (oldestKey && oldestKey !== epKey) ecbMemoryByEndpoint.delete(oldestKey);
    }
    ecbPersistToDisk();
  }

  return {
    bindings,
    sig: sigParts.join(';'),
  };
}

export function resetExternalChannelBindingsState() {
  ecbMemoryByEndpoint.clear();
  ecbDiskLoaded = false;
}

export function resolveExternalBillingRuntimeContext({
  endpointId = 'local',
  isRemote = false,
  userStatus = null,
  officialQuotaInfo = null,
  clientConfigs = [],
  contextModelCatalog = null,
  quotaPoolsMap = null,
  detectedExternalCatalog = null,
  cliBillingMode = '',
  accountScope = '',
  nowMs = Date.now(),
} = {}) {
  const geminiApiKeyStatus = officialQuotaInfo?.geminiApiKeyStatus || null;
  const isGeminiApiKeyActive = Boolean(
    !isRemote && (geminiApiKeyStatus?.active || userStatus?.isUsingLocalGeminiApiKey)
  );
  const isVertexAdcActive = Boolean(userStatus?.isAdc || officialQuotaInfo?.vertexAdcActive);
  const runtimeBillingMode = isGeminiApiKeyActive
    ? 'gemini_api'
    : isVertexAdcActive
      ? 'vertex_ai'
      : '';
  const hasOfficialSubscriptionBuckets = quotaPoolsMap
    ? Array.from(quotaPoolsMap.values()).some((p) => Boolean(p?.isAvailable))
    : false;
  const hasAuthoritativeCatalog = Boolean(
    (Array.isArray(clientConfigs) && clientConfigs.length > 0) ||
      (contextModelCatalog &&
        typeof contextModelCatalog === 'object' &&
        Object.keys(contextModelCatalog).length > 0)
  );
  const { bindings, sig } = resolveExternalChannelBindings({
    endpointId,
    detectedExternalCatalog,
    geminiApiKeyStatus,
    isGeminiApiKeyActive,
    isVertexAdcActive,
    cliBillingMode,
    hasDesktopUserStatus: Boolean(userStatus),
    hasAuthoritativeCatalog,
    accountScope,
    nowMs,
  });
  return {
    geminiApiKeyStatus,
    isGeminiApiKeyActive,
    isVertexAdcActive,
    runtimeBillingMode,
    hasOfficialSubscriptionBuckets,
    hasAuthoritativeCatalog,
    externalChannelBindings: bindings,
    externalChannelBindingsSig: sig,
  };
}
