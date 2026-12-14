/**
 * @fileoverview Step-column probe selection, scaled measurement and width locks.
 */

import { FONT_SCALE_FACTORS, normalizeClientFontScale } from '../../core/appearance.js';
import { getElementContentWidth, getVisualTransformScale } from '../../core/geometry.js';
import { patchClasses } from '../../core/domPatch.js';
import { hasStepSafetyReview } from '../../domain/stepDiagnostics.js';
import { formatMetric, formatUsd } from '../../core/formatters.js';
import { resolveModelDisplayInfo } from '../../domain/modelPresentation.js';
import { STEP_COLUMN_REGISTRY, isCompactionStepItem } from '../../registries/stepColumnRegistry.js';
import { formatAgentBadgeText, getAgentBadgeClass } from '../../domain/agentPresentation.js';
import { parseStepTokenComboSegments } from '../../../shared/settings-normalization.mjs';

function estProportionalTextWidth(text) {
  const s = String(text || '');
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code > 0x2e7f) {
      w += 1.8;
    } else if (
      code === 105 || code === 108 || code === 73 || code === 116 || code === 102 ||
      code === 114 || code === 46 || code === 44 || code === 58 || code === 59 ||
      code === 45 || code === 47 || code === 32
    ) {
      w += 0.55;
    } else if (
      code === 109 || code === 119 || code === 77 || code === 87 || code === 71 ||
      code === 79 || code === 81 || code === 67
    ) {
      w += 1.32;
    } else {
      w += 1.0;
    }
  }
  return w;
}

function estTokenChars(val) {
  const n = Math.max(0, Number(val || 0));
  if (n >= 1_000_000) return n >= 10_000_000 ? 6.4 : 5.6;
  if (n >= 100_000) return 6.0;
  if (n >= 10_000) return 5.0;
  if (n >= 1_000) return 4.1;
  if (n >= 100) return 3.0;
  if (n >= 10) return 2.0;
  return 1.0;
}

function estCostWidth(st) {
  return estProportionalTextWidth(formatUsd(st?.costUsd, { precise: true }));
}

function estSegmentChars(seg, st) {
  const inTok = Math.max(0, Number(st?.inputTokens || 0));
  const cacheTok = Math.max(0, Number(st?.cacheReadTokens || 0));
  const outTok = Math.max(0, Number(st?.outputTokens || 0));
  const thinkTok = Math.max(0, Number(st?.thinkingTokens || 0));
  const respTok =
    st?.responseTokens != null
      ? Math.max(0, Number(st.responseTokens))
      : Math.max(0, outTok - thinkTok);
  switch (seg) {
    case 'context':
      return estTokenChars(st?.contextTokens ?? inTok + cacheTok + outTok);
    case 'in':
      return estTokenChars(inTok);
    case 'out':
      return estTokenChars(outTok);
    case 'cache':
      return estTokenChars(cacheTok);
    case 'think':
      return estTokenChars(thinkTok);
    case 'reply':
      return estTokenChars(respTok);
    case 'total':
    default:
      return estTokenChars(inTok + cacheTok + outTok);
  }
}

function resolveBadgeTextForStep(st) {
  return formatAgentBadgeText({
    agentKind:
      st?.agentKind ||
      (!st?.isSubagent ? 'main' : st?.isSideQuestion ? 'side_question' : 'subagent'),
    agentOrdinal:
      st?.agentOrdinal || (st?.isSideQuestion ? st?.sideIndex || 0 : st?.agentIndex || 0),
    isMain: !st?.isSubagent,
    isSideQuestion: Boolean(st?.isSideQuestion),
    sideIndex: st?.sideIndex || 0,
    index: st?.agentIndex || 0,
    badgeText: st?.agentBadge,
  });
}

export function buildColumnSizerSpec(tableSteps, colKeys, wantedSet, cellCtx) {
  const firstStep = tableSteps[0] || {};
  const colSteps = {};
  const needStep = wantedSet.has('step');
  const needTime = wantedSet.has('time');
  const needModel = wantedSet.has('model');
  const needTps = wantedSet.has('tps');
  const needStreamTps = wantedSet.has('stream_tps');
  const needTtft = wantedSet.has('ttft');
  const needDuration = wantedSet.has('duration');
  const needTokensCombo = wantedSet.has('tokens_combo');
  const needTokensIoCache = wantedSet.has('tokens_io_cache');
  const needTokensCustom = wantedSet.has('tokens_custom');
  const needInput = wantedSet.has('input_tokens');
  const needCacheTok = wantedSet.has('cache_tokens');
  const needOutput = wantedSet.has('output_tokens');
  const needCachePct = wantedSet.has('cache');
  const needCost = wantedSet.has('cost');
  const customSegs = needTokensCustom
    ? parseStepTokenComboSegments(cellCtx?.stepTokenComboFormat)
    : null;

  let bestStepNum = -1;
  let bestStepObj = firstStep;
  let bestTimeObj = null;
  const modelCandidates = needModel ? new Map() : null;
  let maxTpsVal = -1;
  let maxTpsObj = null;
  let maxStreamTpsVal = -1;
  let maxStreamTpsObj = null;
  let maxTtftVal = -1;
  let bestTtftObj = firstStep;
  let maxDurVal = -1;
  let bestDurObj = firstStep;
  let bestComboScore = -1;
  let bestComboObj = firstStep;
  let bestIoCacheScore = -1;
  let bestIoCacheObj = firstStep;
  let bestCustomScore = -1;
  let bestCustomObj = firstStep;
  let maxInputVal = -1;
  let bestInputObj = firstStep;
  let maxCacheTokVal = -1;
  let bestCacheTokObj = firstStep;
  let maxOutputVal = -1;
  let bestOutputObj = firstStep;
  let bestCachePctScore = -1;
  let bestCachePctObj = firstStep;
  let bestCostScore = -1;
  let bestCostObj = firstStep;

  let bestBadgeText = '';
  let bestBadgeWidth = -1;
  let bestBadgeClass = '';
  let hasBoldFirstCol = false;
  const badgeCandidates = cellCtx?.showAgentBadge ? new Set() : null;

  for (let i = 0; i < tableSteps.length; i++) {
    const st = tableSteps[i];
    if (!st || typeof st !== 'object') continue;

    if (
      !hasBoldFirstCol &&
      (isCompactionStepItem(st) ||
        Number(st?.anomaly?.count) > 0 ||
        (hasStepSafetyReview(st, cellCtx?.showStepSafetyReview === true) &&
          (st?.safetyReview?.tier === 'heavy' || Number(st?.safetyReview?.heavyCalls) > 0)))
    ) {
      hasBoldFirstCol = true;
    }

    if (badgeCandidates) {
      const bKey = `${st.agentKind || ''}|${st.isSubagent ? 1 : 0}|${st.isSideQuestion ? 1 : 0}|${st.agentOrdinal || 0}|${st.sideIndex || 0}|${st.agentIndex || 0}|${st.agentBadge || ''}`;
      if (!badgeCandidates.has(bKey)) {
        badgeCandidates.add(bKey);
        const text = resolveBadgeTextForStep(st);
        const bw = estProportionalTextWidth(text);
        if (bw > bestBadgeWidth) {
          bestBadgeWidth = bw;
          bestBadgeText = text;
          bestBadgeClass = getAgentBadgeClass(st.agentIndex || 0, !st.isSubagent);
        }
      }
    }

    if (needStep) {
      const idxNum = Number(st.stepIndex) || 0;
      if (idxNum > bestStepNum) {
        bestStepNum = idxNum;
        bestStepObj = st;
      }
    }

    if (needTime && !bestTimeObj && Number(st.createdAtMs || 0) > 0) {
      bestTimeObj = st;
    }

    if (modelCandidates) {
      const mKey = `${st.modelKey || ''}|${st.baseModelShort || st.modelShort || ''}|${st.baseModelLabel || st.modelLabel || ''}|${st.rawModel || ''}|${st.isCompactionStep ? 1 : 0}`;
      if (!modelCandidates.has(mKey)) {
        modelCandidates.set(mKey, st);
      }
    }

    if (needTps) {
      const tpsVal = Number(st.tokPerSec);
      if (Number.isFinite(tpsVal) && tpsVal >= 0) {
        const tpsScore =
          (tpsVal >= 100 ? String(Math.round(tpsVal)).length : tpsVal.toFixed(1).length) * 1e6 +
          tpsVal;
        if (tpsScore > maxTpsVal) {
          maxTpsVal = tpsScore;
          maxTpsObj = st;
        }
      }
    }

    if (needStreamTps) {
      const sTpsVal = Number(st.streamTokPerSec);
      if (Number.isFinite(sTpsVal) && sTpsVal >= 0) {
        const sTpsScore =
          (sTpsVal >= 100 ? String(Math.round(sTpsVal)).length : sTpsVal.toFixed(1).length) * 1e6 +
          sTpsVal;
        if (sTpsScore > maxStreamTpsVal) {
          maxStreamTpsVal = sTpsScore;
          maxStreamTpsObj = st;
        }
      }
    }

    if (needTtft) {
      const v = Number(st.ttftSec);
      if (Number.isFinite(v) && v >= 0) {
        const score = estProportionalTextWidth(formatMetric(v, 's')) * 1e6 + v;
        if (score > maxTtftVal) {
          maxTtftVal = score;
          bestTtftObj = st;
        }
      }
    }

    if (needDuration) {
      const v = Number(st.totalDurationSec ?? st.streamDurationSec);
      if (Number.isFinite(v) && v >= 0) {
        const score = estProportionalTextWidth(formatMetric(v, 's')) * 1e6 + v;
        if (score > maxDurVal) {
          maxDurVal = score;
          bestDurObj = st;
        }
      }
    }

    if (needTokensCombo) {
      const inTok = Math.max(0, Number(st.inputTokens || 0));
      const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(st.outputTokens || 0));
      const thinkTok = Math.max(0, Number(st.thinkingTokens || 0));
      const respTok =
        st.responseTokens != null
          ? Math.max(0, Number(st.responseTokens))
          : Math.max(0, outTok - thinkTok);
      const ctxTok = Math.max(0, Number(st.contextTokens ?? inTok + cacheTok + outTok));
      const score =
        (estTokenChars(ctxTok) + estTokenChars(thinkTok) + estTokenChars(respTok)) * 1e9 +
        ctxTok;
      if (score > bestComboScore) {
        bestComboScore = score;
        bestComboObj = st;
      }
    }

    if (needTokensIoCache) {
      const inTok = Math.max(0, Number(st.inputTokens || 0));
      const outTok = Math.max(0, Number(st.outputTokens || 0));
      const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
      const score =
        (estTokenChars(inTok) + estTokenChars(outTok) + estTokenChars(cacheTok)) * 1e9 +
        cacheTok;
      if (score > bestIoCacheScore) {
        bestIoCacheScore = score;
        bestIoCacheObj = st;
      }
    }

    if (needTokensCustom && customSegs) {
      let chars = 0;
      for (let s = 0; s < customSegs.length; s++) {
        chars += estSegmentChars(customSegs[s], st);
      }
      if (chars > bestCustomScore) {
        bestCustomScore = chars;
        bestCustomObj = st;
      }
    }

    if (needInput) {
      const v = Math.max(0, Number(st.inputTokens || 0));
      const score = estTokenChars(v) * 1e9 + v;
      if (score > maxInputVal) {
        maxInputVal = score;
        bestInputObj = st;
      }
    }

    if (needCacheTok) {
      const v = Math.max(0, Number(st.cacheReadTokens || 0));
      const score = estTokenChars(v) * 1e9 + v;
      if (score > maxCacheTokVal) {
        maxCacheTokVal = score;
        bestCacheTokObj = st;
      }
    }

    if (needOutput) {
      const v = Math.max(0, Number(st.outputTokens || 0));
      const score = estTokenChars(v) * 1e9 + v;
      if (score > maxOutputVal) {
        maxOutputVal = score;
        bestOutputObj = st;
      }
    }

    if (needCachePct) {
      const pct = Number(st.cacheHitPct ?? 0);
      const hasDec = pct > 0 && pct < 100 && Math.abs(pct - Math.round(pct)) > 1e-6;
      const score = pct >= 100 ? 4 : hasDec ? (pct >= 10 ? 5 : 4) : pct >= 10 ? 3 : 2;
      if (score > bestCachePctScore) {
        bestCachePctScore = score;
        bestCachePctObj = st;
      }
    }

    if (needCost) {
      const c = Number(st.costUsd);
      const score = estCostWidth(st) * 1e6 + (Number.isFinite(c) && c > 0 ? c : 0);
      if (score > bestCostScore) {
        bestCostScore = score;
        bestCostObj = st;
      }
    }
  }

  if (needStep) colSteps.step = bestStepObj;
  if (needTime) colSteps.time = bestTimeObj || firstStep;
  if (needModel && modelCandidates) {
    let bestModelWidth = -1;
    let bestModelObj = firstStep;
    for (const cand of modelCandidates.values()) {
      const disp = resolveModelDisplayInfo(cand, cellCtx?.displaySettings, { fallback: '—' });
      const w = estProportionalTextWidth(disp.baseText || '');
      if (w > bestModelWidth) {
        bestModelWidth = w;
        bestModelObj = cand;
      }
    }
    colSteps.model = bestModelObj;
  }
  if (needTps) {
    colSteps.tps = {
      ...(maxTpsObj || firstStep),
      tokPerSec: maxTpsObj ? maxTpsObj.tokPerSec : firstStep.tokPerSec,
      selectedSpeedReason: null,
    };
  }
  if (needStreamTps) {
    colSteps.stream_tps = {
      ...(maxStreamTpsObj || firstStep),
      streamTokPerSec: maxStreamTpsObj ? maxStreamTpsObj.streamTokPerSec : firstStep.streamTokPerSec,
      streamSpeedReason: null,
    };
  }
  if (needTtft) colSteps.ttft = bestTtftObj;
  if (needDuration) colSteps.duration = bestDurObj;
  if (needTokensCombo) colSteps.tokens_combo = bestComboObj;
  if (needTokensIoCache) colSteps.tokens_io_cache = bestIoCacheObj;
  if (needTokensCustom) colSteps.tokens_custom = bestCustomObj;
  if (needInput) colSteps.input_tokens = bestInputObj;
  if (needCacheTok) colSteps.cache_tokens = bestCacheTokObj;
  if (needOutput) colSteps.output_tokens = bestOutputObj;
  if (needCachePct) colSteps.cache = bestCachePctObj;
  if (needCost) colSteps.cost = bestCostObj;

  const sigParts = colKeys.map((colKey) => {
    const st = colSteps[colKey] || firstStep;
    return `${colKey}=${STEP_COLUMN_REGISTRY[colKey].sigPart(st, cellCtx)}`;
  });
  return {
    colSteps,
    badgeText: bestBadgeText,
    badgeClass: bestBadgeClass,
    hasBoldFirstCol,
    sig: `sizer:${bestBadgeText}:${hasBoldFirstCol ? 1 : 0}:${sigParts.join('|')}`,
  };
}

export function createStepColumnSizer({ tableEl, theadRow, paneEl, getDataset, getFontScale }) {
  let lockedColKey = '';
  let lockedPaneWidth = 0;
  let lockedWhileScaled = false;
  function getPaneContentWidth() {
    return getElementContentWidth(paneEl);
  }

  function computeColLockKey(ds) {
    if (!ds?.isVirtualized) return '';
    return `${ds.locale}:${ds.colOrderSig}:${getFontScale()}:${ds.showAgentBadge ? 1 : 0}:${ds.railActive ? 1 : 0}:${ds.sortKey || ''}:${ds.sortDir || ''}:${ds.sizerSpec?.sig || ''}`;
  }

  function unlockColumnWidths() {
    const wasLocked = Boolean(lockedColKey) || Boolean(tableEl.classList?.contains?.('is-cols-locked'));
    lockedColKey = '';
    lockedPaneWidth = 0;
    lockedWhileScaled = false;
    if (!wasLocked) return;
    patchClasses(tableEl, { 'is-cols-locked': false });
    if (tableEl.style) {
      tableEl.style.minWidth = '';
    }
    const ths = theadRow.children || [];
    for (let i = 0; i < ths.length; i++) {
      if (ths[i]?.style) ths[i].style.width = '';
    }
  }

  function lockColumnWidthsIfNeeded() {
    if (!getDataset()?.isVirtualized) return;
    const paneW = getPaneContentWidth();
    if (paneW <= 0) return;
    const nextKey = computeColLockKey(getDataset());
    const { scaleX: preScaleX } = getVisualTransformScale(tableEl);
    const scaleSettled = lockedWhileScaled && Math.abs(preScaleX - 1) <= 0.001;
    if (lockedColKey === nextKey && Math.abs(paneW - lockedPaneWidth) < 1 && !scaleSettled) return;

    const ths = theadRow.children || [];
    const colCount = getDataset().colKeys.length;
    if (ths.length !== colCount) return;

    // Release fixed layout momentarily if stale so browser resolves natural widths from sizer + header
    if (tableEl.classList?.contains('is-cols-locked')) {
      unlockColumnWidths();
    }

    const { scaleX } = getVisualTransformScale(tableEl);
    const widths = [];
    let sumWidths = 0;
    for (let i = 0; i < colCount; i++) {
      const rawW = Number(ths[i]?.getBoundingClientRect?.()?.width || 0);
      const w = rawW > 0 ? rawW / scaleX : Number(ths[i]?.offsetWidth || 0);
      if (!Number.isFinite(w) || w <= 0) return;
      widths.push(w);
      sumWidths += w;
    }
    const rawTableRectW = Number(tableEl.getBoundingClientRect?.()?.width || 0);
    const unscaledTableRectW = rawTableRectW > 0 ? rawTableRectW / scaleX : 0;
    const layoutTableW = Math.max(
      Number(tableEl.scrollWidth || 0),
      Number(tableEl.offsetWidth || 0)
    );
    const tableW = Math.max(unscaledTableRectW, layoutTableW, sumWidths);
    if (!Number.isFinite(tableW) || tableW <= 0) return;

    for (let i = 0; i < colCount; i++) {
      if (ths[i]?.style) {
        ths[i].style.width = `${widths[i].toFixed(2)}px`;
      }
    }
    if (tableEl.style) {
      tableEl.style.minWidth = tableW > paneW + 0.5 ? `${Math.ceil(tableW)}px` : '';
    }
    patchClasses(tableEl, { 'is-cols-locked': true });
    lockedColKey = nextKey;
    lockedPaneWidth = paneW;
    lockedWhileScaled = Math.abs(scaleX - 1) > 0.001;
  }

  function readUiFontScale(fallbackScaleKey = '') {
    if (typeof getComputedStyle === 'function') {
      const raw = getComputedStyle(tableEl)?.getPropertyValue?.('--ui-font-scale');
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 2.5) return parsed;
    }
    return fallbackScaleKey ? FONT_SCALE_FACTORS[normalizeClientFontScale(fallbackScaleKey)] : 1;
  }

  function needsLock(ds = getDataset()) {
    if (!lockedColKey || lockedColKey !== computeColLockKey(ds)) return true;
    const scaleSettled = lockedWhileScaled && Math.abs(getVisualTransformScale(tableEl).scaleX - 1) <= 0.001;
    if (scaleSettled) return true;
    const paneW = getPaneContentWidth();
    return paneW > 0 && Math.abs(paneW - lockedPaneWidth) >= 1;
  }

  return { getPaneContentWidth, lockColumnWidthsIfNeeded, unlockColumnWidths, readUiFontScale, needsLock };
}
