/** @fileoverview Ledger accounting/detail codecs and step flags. */

import { isPlainObject } from '../../core/http-helpers.mjs';
import { inferCompactionStepModels } from '../../metrics/model-evidence.mjs';
import { normalizeCachedStep } from '../../metrics/measurement.mjs';

export const LEDGER_SCHEMA_VERSION = '1';

export const DEFAULT_REDACTED_SESSION_TITLE = '[Deleted Session]';

const TSL_REDACTED_STEP_DETAIL_KEYS = Object.freeze(['turnPrompt', 'turnPromptClean', 'userPrompt']);

/**
 * 原地/浅拷贝脱敏账本会话元数据对象（隐藏标题、Swarm 标题、子代理初始提示词及旁路提问角色），
 * 完整保留所有计费、模型与归属统计元数据。
 *
 * @param {Record<string, any>} rawMeta
 * @param {{ placeholderTitle?: string }} [options={}]
 * @returns {{ meta: Record<string, any>, changed: boolean }}
 */
export function redactLedgerMetaObject(
  rawMeta,
  { placeholderTitle = DEFAULT_REDACTED_SESSION_TITLE } = {}
) {
  const placeholder = String(placeholderTitle || DEFAULT_REDACTED_SESSION_TITLE).trim() || DEFAULT_REDACTED_SESSION_TITLE;
  const meta = isPlainObject(rawMeta) ? { ...rawMeta } : {};
  let changed = false;

  if (typeof meta.title === 'string' && meta.title.trim() && meta.title !== placeholder) {
    meta.title = placeholder;
    changed = true;
  }
  if (isPlainObject(meta.swarmMeta)) {
    const nextSwarm = { ...meta.swarmMeta };
    if (
      typeof nextSwarm.title === 'string' &&
      nextSwarm.title.trim() &&
      nextSwarm.title !== placeholder
    ) {
      nextSwarm.title = placeholder;
      meta.swarmMeta = nextSwarm;
      changed = true;
    }
  }
  if (isPlainObject(meta.subagentSpec)) {
    const nextSpec = { ...meta.subagentSpec };
    let specChanged = false;
    if (Object.prototype.hasOwnProperty.call(nextSpec, 'initialPrompt') && nextSpec.initialPrompt) {
      delete nextSpec.initialPrompt;
      specChanged = true;
    }
    if (
      String(nextSpec.typeName || '').trim().toLowerCase() === 'side_question' &&
      typeof nextSpec.role === 'string' &&
      nextSpec.role.trim() &&
      nextSpec.role !== placeholder
    ) {
      nextSpec.role = placeholder;
      specChanged = true;
    }
    if (specChanged) {
      meta.subagentSpec = nextSpec;
      changed = true;
    }
  }
  if (Object.prototype.hasOwnProperty.call(meta, 'remoteIncMeta')) {
    delete meta.remoteIncMeta;
    changed = true;
  }
  if (meta.archived !== true) {
    meta.archived = true;
    changed = true;
  }
  return { meta, changed };
}

/**
 * 脱敏单步 `detail_json` 对象中的用户输入提示词字段，100% 保留其余上下文构成、时间戳与模型诊断字段。
 *
 * @param {Record<string, any> | null} rawDetail
 * @returns {{ detail: Record<string, any> | null, changed: boolean }}
 */
export function redactLedgerStepDetailObject(rawDetail) {
  if (!isPlainObject(rawDetail)) {
    return { detail: rawDetail ?? null, changed: false };
  }
  let changed = false;
  const next = { ...rawDetail };
  for (const key of TSL_REDACTED_STEP_DETAIL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(next, key) && next[key] !== undefined && next[key] !== '') {
      delete next[key];
      changed = true;
    }
  }
  if (!changed) {
    return { detail: rawDetail, changed: false };
  }
  return {
    detail: Object.keys(next).length > 0 ? next : null,
    changed: true,
  };
}

const TSL_FLAG_COMPACTION = 1 << 0;

const TSL_FLAG_IMAGE_GEN = 1 << 1;

const TSL_FLAG_COMPLETE = 1 << 2;

const TSL_FLAG_SPEED_ELIGIBLE = 1 << 3;

const TSL_FLAG_VISIBLE_TEXT = 1 << 4;

const TSL_FLAG_TOOL_CALLS = 1 << 5;

const TSL_FLAG_REVERTED = 1 << 6;

const TSL_FLAG_FAILED_ATTEMPT = 1 << 7;

const TSL_CORE_STEP_KEYS = new Set([
  'stepIndex',
  'createdAtMs',
  'isCompactionStep',
  'isImageGenStep',
  'isFailedAttemptStep',
  'isComplete',
  'speedSampleEligible',
  'hasVisibleText',
  'hasToolCalls',
  'isReverted',
  'modelKey',
  'responseModel',
  'apiProvider',
  'modelDisplayName',
  'modelSource',
  'modelIdentityVersion',
  'inputTokens',
  'cacheReadTokens',
  'outputTokens',
  'thinkingTokens',
  'responseTokens',
  'totalDurationSec',
  'totalTokPerSec',
  'nativeTtftSec',
  'speedReason',
  'measurementVersion',
  'accountName',
  'anomaly',
  'billingChannel',
]);

export function tslCreateInternPool() {
  const pool = new Map();
  return function internString(val) {
    if (typeof val !== 'string' || val.length === 0) return '';
    if (val.length > 96) return val;
    const hit = pool.get(val);
    if (hit !== undefined) return hit;
    if (pool.size >= 4096) pool.clear();
    pool.set(val, val);
    return val;
  };
}

// Two lengths and two hash words per step. A single buffer belongs to each hot session.

export const TSL_SIG_WORDS = 4;

export function tslStoreStepSignature(signatures, pos, accJson, detJson, previous = null) {
  const a = typeof accJson === 'string' ? accJson : '';
  const hasDet = typeof detJson === 'string';
  const d = hasDet ? detJson : '';
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < a.length; i += 1) {
    const c = a.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  if (hasDet) {
    h1 = Math.imul(h1 ^ 0x0a, 0x01000193);
    h2 = Math.imul(h2 ^ 0x55, 0x85ebca6b);
    for (let i = 0; i < d.length; i += 1) {
      const c = d.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
  }
  const offset = pos * TSL_SIG_WORDS;
  // Reserve zero for SQL NULL, keeping it distinct from an empty detail string.
  const detailLength = hasDet ? d.length + 1 : 0;
  signatures[offset] = a.length;
  signatures[offset + 1] = detailLength;
  signatures[offset + 2] = h1;
  signatures[offset + 3] = h2;
  return (
    previous !== null &&
    previous[offset] === a.length &&
    previous[offset + 1] === detailLength &&
    previous[offset + 2] === (h1 >>> 0) &&
    previous[offset + 3] === (h2 >>> 0)
  );
}

/**
 * Computes conversation-level `O(1)` step completeness and model-limit metadata
 * so scanner `toFetch` checks and `buildKnownUpstreamModelMap` never need to hydrate cold `detail_json`.
 *
 * @param {object[]} steps
 * @returns {{
 *   hasMissingStepFields: boolean,
 *   hasMissingTurnRailFields: boolean,
 *   hasAnyTurnIndex: boolean,
 *   hasIncompleteTiming: boolean,
 *   modelLimits: Array<[string, number, number]>,
 * }}
 */
export function computePrecomputedStepFlags(steps) {
  const list = Array.isArray(steps) ? steps : [];
  if (list.length === 0) {
    return {
      hasMissingStepFields: false,
      hasMissingTurnRailFields: false,
      hasAnyTurnIndex: false,
      hasAnyContextBreakdown: false,
      hasIncompleteTiming: false,
      modelLimits: [],
    };
  }
  const lastStep = list[list.length - 1];
  const lastHasContextBdProp = Boolean(
    lastStep && Object.prototype.hasOwnProperty.call(lastStep, 'contextBreakdown')
  );
  const lastHasTurnIdxProp = Boolean(
    lastStep && Object.prototype.hasOwnProperty.call(lastStep, 'turnIndex')
  );
  let missingResponseModel = false;
  let missingToolResultsTokens = false;
  let checkedLastBd = false;
  let hasAnyTurnIndex = false;
  let hasAnyContextBreakdown = false;
  let hasIncompleteTiming = false;
  const limitsMap = new Map();

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const st = list[i];
    if (!st || typeof st !== 'object') continue;
    if (st.contextBreakdown && typeof st.contextBreakdown === 'object') {
      hasAnyContextBreakdown = true;
      if (!checkedLastBd) {
        checkedLastBd = true;
        missingToolResultsTokens = !Object.prototype.hasOwnProperty.call(
          st.contextBreakdown,
          'toolResultsTokens'
        );
      }
    }
    if (!Object.prototype.hasOwnProperty.call(st, 'responseModel')) {
      missingResponseModel = true;
    }
    if (st.turnIndex) {
      hasAnyTurnIndex = true;
    }
    if (st.speedReason === 'incomplete_or_invalid_timing') {
      hasIncompleteTiming = true;
    }
    if (
      !st.isCompactionStep &&
      !st.isImageGenStep &&
      !st.isFailedAttemptStep &&
      Number(st.reportedContextLimitTokens) > 0 &&
      st.modelKey &&
      st.modelKey !== 'unknown'
    ) {
      const atMs = Number.isFinite(Number(st.createdAtMs)) ? Number(st.createdAtMs) : 0;
      const prev = limitsMap.get(st.modelKey);
      if (!prev || atMs > prev.at) {
        limitsMap.set(st.modelKey, {
          tokens: Number(st.reportedContextLimitTokens),
          at: atMs,
        });
      }
    }
  }

  const modelLimits = [];
  for (const [modelKey, info] of limitsMap.entries()) {
    modelLimits.push([modelKey, info.tokens, info.at]);
  }

  return {
    hasMissingStepFields: !lastHasContextBdProp || missingResponseModel || missingToolResultsTokens,
    hasMissingTurnRailFields: !lastHasTurnIdxProp,
    hasAnyTurnIndex,
    hasAnyContextBreakdown,
    hasIncompleteTiming,
    modelLimits,
  };
}

function buildStepAccountingTuple(step) {
  const s = step && typeof step === 'object' ? step : {};
  let flags = 0;
  if (s.isCompactionStep) flags |= TSL_FLAG_COMPACTION;
  if (s.isImageGenStep) flags |= TSL_FLAG_IMAGE_GEN;
  if (s.isComplete) flags |= TSL_FLAG_COMPLETE;
  if (s.speedSampleEligible) flags |= TSL_FLAG_SPEED_ELIGIBLE;
  if (s.hasVisibleText) flags |= TSL_FLAG_VISIBLE_TEXT;
  if (s.hasToolCalls) flags |= TSL_FLAG_TOOL_CALLS;
  if (s.isReverted) flags |= TSL_FLAG_REVERTED;
  if (s.isFailedAttemptStep) flags |= TSL_FLAG_FAILED_ATTEMPT;

  return [
    s.stepIndex ?? null,
    Number(s.createdAtMs || 0),
    flags,
    s.modelKey || '',
    s.responseModel ?? '',
    s.apiProvider || '',
    s.modelDisplayName || '',
    s.modelSource || '',
    s.modelIdentityVersion ?? null,
    Number(s.inputTokens || 0),
    Number(s.cacheReadTokens || 0),
    Number(s.outputTokens || 0),
    Number(s.thinkingTokens || 0),
    s.responseTokens !== undefined && s.responseTokens !== null
      ? Number(s.responseTokens)
      : Math.max(0, Number(s.outputTokens || 0) - Number(s.thinkingTokens || 0)),
    s.totalDurationSec ?? null,
    s.totalTokPerSec ?? null,
    s.nativeTtftSec ?? null,
    s.speedReason ?? null,
    s.measurementVersion ?? null,
    s.accountName ?? null,
    s.anomaly ?? null,
    s.billingChannel && s.billingChannel !== 'official' ? s.billingChannel : null,
  ];
}

/**
 * Splits a full normalized step object into a compact 21-slot accounting tuple and an optional detail object.
 *
 * @param {object} step
 * @returns {{ accountingTuple: any[], detailObj: Record<string, any> | null }}
 */
export function splitStepForStorage(step) {
  const s = step && typeof step === 'object' ? step : {};
  const accountingTuple = buildStepAccountingTuple(s);
  let detailObj = null;
  for (const key of Object.keys(s)) {
    if (TSL_CORE_STEP_KEYS.has(key)) continue;
    if (s[key] === undefined) continue;
    if (!detailObj) detailObj = {};
    detailObj[key] = s[key];
  }
  return { accountingTuple, detailObj };
}

const TSL_SLIM_MARKER = { value: true, enumerable: false, configurable: true, writable: true };

/** Rebuilds a cold accounting step from a compact tuple or legacy plain object. */
export function buildSlimStepFromAccounting(rawAccounting, internFn) {
  if (!Array.isArray(rawAccounting)) {
    if (isPlainObject(rawAccounting)) {
      return buildSlimStepFromAccounting(buildStepAccountingTuple(rawAccounting), internFn);
    }
    return {};
  }
  const slim = tslUnpackAccountingTuple(rawAccounting, internFn);
  Object.defineProperty(slim, '_isSlimStep', TSL_SLIM_MARKER);
  return slim;
}

function tslUnpackAccountingTuple(t, internFn = (v) => v || '') {
  const flags = Number(t[2] || 0);
  const slim = {
    stepIndex: t[0] ?? null,
    createdAtMs: Number(t[1] || 0),
    isCompactionStep: Boolean(flags & TSL_FLAG_COMPACTION),
    isComplete: Boolean(flags & TSL_FLAG_COMPLETE),
    speedSampleEligible: Boolean(flags & TSL_FLAG_SPEED_ELIGIBLE),
    hasVisibleText: Boolean(flags & TSL_FLAG_VISIBLE_TEXT),
    hasToolCalls: Boolean(flags & TSL_FLAG_TOOL_CALLS),
    modelKey: internFn(t[3] || ''),
    responseModel: internFn(t[4] || ''),
    apiProvider: internFn(t[5] || ''),
    modelDisplayName: internFn(t[6] || ''),
    modelSource: internFn(t[7] || ''),
    modelIdentityVersion: t[8] ?? null,
    inputTokens: Number(t[9] || 0),
    cacheReadTokens: Number(t[10] || 0),
    outputTokens: Number(t[11] || 0),
    thinkingTokens: Number(t[12] || 0),
    responseTokens: Number(t[13] || 0),
    totalDurationSec: t[14] ?? null,
    totalTokPerSec: t[15] ?? null,
    nativeTtftSec: t[16] ?? null,
    speedReason: t[17] ? internFn(t[17]) : null,
    measurementVersion: t[18] ?? null,
  };
  if (flags & TSL_FLAG_IMAGE_GEN) {
    slim.isImageGenStep = true;
  }
  if (flags & TSL_FLAG_REVERTED) {
    slim.isReverted = true;
  }
  if (flags & TSL_FLAG_FAILED_ATTEMPT) {
    slim.isFailedAttemptStep = true;
  }
  if (t[19]) {
    slim.accountName = internFn(t[19]);
  }
  if (t[20]) {
    slim.anomaly = t[20];
  }
  if (t[21] && t[21] !== 'official') {
    slim.billingChannel = internFn(t[21]);
  }
  return slim;
}

/**
 * Merges a slim accounting step and parsed `detail_json` object into a complete step object.
 *
 * @param {object | any[]} accountingOrSlim
 * @param {Record<string, any> | null | undefined} detailObj
 * @param {(val: string) => string} [internFn]
 * @returns {object}
 */
export function mergeStepFromStorage(accountingOrSlim, detailObj, internFn) {
  if (detailObj && typeof detailObj === 'object' && !Array.isArray(detailObj)) {
    const base = Array.isArray(accountingOrSlim)
      ? tslUnpackAccountingTuple(accountingOrSlim, internFn)
      : accountingOrSlim;
    return { ...base, ...detailObj };
  }
  return Array.isArray(accountingOrSlim)
    ? buildSlimStepFromAccounting(accountingOrSlim, internFn)
    : { ...(accountingOrSlim || {}) };
}

/**
 * Converts a hydrated in-memory step into its cold slim representation, releasing heavy `detail` properties.
 *
 * @param {object} step
 * @param {(val: string) => string} [internFn]
 * @returns {object}
 */
export function dehydrateStepForColdMemory(step, internFn) {
  return buildSlimStepFromAccounting(buildStepAccountingTuple(step), internFn);
}

export function tslSerializeEntryHeader(entry) {
  const meta = {};
  for (const [k, v] of Object.entries(entry || {})) {
    if (k === 'steps' || k === '_coldSteps') continue;
    if (v !== undefined) meta[k] = v;
  }
  if (!meta._stepFlags) {
    if (entry?._stepFlags) {
      meta._stepFlags = entry._stepFlags;
    } else if (Array.isArray(entry?.steps)) {
      meta._stepFlags = computePrecomputedStepFlags(entry.steps);
    }
  }
  return meta;
}

export function normalizeLegacyEntriesForMigration(rawLoaded) {
  const dedupedByLower = new Map();
  if (!isPlainObject(rawLoaded)) return dedupedByLower;
  for (const [rawId, rawEntry] of Object.entries(rawLoaded)) {
    const id = String(rawId || '').trim();
    const lower = id.toLowerCase();
    if (!lower || !isPlainObject(rawEntry)) continue;
    const rawSteps = Array.isArray(rawEntry.steps) ? rawEntry.steps.filter(isPlainObject) : [];
    const normalized = inferCompactionStepModels(
      rawSteps.map((s) => normalizeCachedStep(s)).filter(Boolean)
    );
    const canonId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      ? lower
      : id;
    const prev = dedupedByLower.get(lower);
    if (!prev || normalized.length >= prev.entry.steps.length) {
      dedupedByLower.set(lower, {
        cascadeId: canonId,
        lowerId: lower,
        entry: { ...rawEntry, steps: normalized },
      });
    }
  }
  return dedupedByLower;
}
