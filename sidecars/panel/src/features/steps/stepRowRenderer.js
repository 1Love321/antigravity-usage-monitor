/**
 * @fileoverview Keyed step rows, cell patching, row pooling and entering animation.
 */

import { h, patchAttr, patchClasses, patchKeyedList, patchText } from '../../core/domPatch.js';
import { buildStepCacheDiagnostic, buildStepTimingDiagnostic, hasStepCacheDiagnosis, hasStepSafetyReview, hasStepTimingData } from '../../domain/stepDiagnostics.js';
import { t } from '../../i18n/index.js';
import { STEP_COLUMN_REGISTRY, isCompactionStepItem } from '../../registries/stepColumnRegistry.js';
import { formatAgentBadgeText, formatAgentLabel, getAgentBadgeClass } from '../../domain/agentPresentation.js';

const MAX_ROW_POOL_SIZE = 96;

export function createStepRowRenderer({ interactiveBadges, onSelectAgentScopes, interactions }) {
  const rowPool = [];
  const activeEnterTimers = new Map();
  const { clearCellHover, clearTimingCellHover, clearRowTimingHovers, buildStepRowDiagnostic, showAnomalyTip, hideAnomalyTip, bindTurnHover, bindTimingHover } = interactions;
  function clearRowEnterState(tr) {
    if (!tr) return;
    const timer = activeEnterTimers.get(tr);
    if (timer) {
      clearTimeout(timer);
      activeEnterTimers.delete(tr);
    }
    tr.onanimationend = null;
    patchClasses(tr, { 'is-step-entering': false });
  }


  function patchRows(tbody, windowItems, context) {
    const { locale, colOrderSig, showAgentBadge, railActive, colKeys, cellCtx, isVirtualized, wantedSet, tableSteps, effectiveScopes, enteringRowKeys } = context;
    patchKeyedList(tbody, windowItems, {
      keyFn: (item) => item.rowKey,
      sigFn: (item) => {
        if (item.isSizer) {
          return `${locale}:${colOrderSig}:${showAgentBadge ? 1 : 0}:${railActive ? 1 : 0}:${item.sizerSpec.sig}`;
        }
        if (item.isSpacer) {
          return `spacer:${item.colSpan}:${item.height}`;
        }
        const { st } = item;
        const parts = colKeys
          .map((colKey) => STEP_COLUMN_REGISTRY[colKey].sigPart(st, cellCtx))
          .join('|');
        const badgeSig = showAgentBadge
          ? `${cellCtx.scopeSigKey}:${st.agentId || 'main'}:${st.agentBadge || ''}:${st.agentLabel || ''}`
          : '';
        const stripeSig = isVirtualized ? (item.isStripeEven ? 'E' : 'O') : 'N';
        const anomalySig = st.anomalySig || '';
        const safetySig = hasStepSafetyReview(st, cellCtx.showStepSafetyReview === true)
          ? st.safetyReviewSig ||
            `${st.safetyReview.tier}:${st.safetyReview.heavyCalls || 0}:${st.safetyReview.lightCalls || 0}:${st.safetyReview.blockedMs || 0}`
          : '';
        const compactSig = isCompactionStepItem(st) ? 'C' : '';
        const revertedSig = st.isReverted ? 'R' : '';
        const cacheDiagSig = st.cacheDiagnosisSig || '';
        const cacheCurrencySig = cacheDiagSig ? cellCtx.currencySig || '' : '';
        return `${locale}:${colOrderSig}:${stripeSig}:${badgeSig}:${anomalySig}:${safetySig}:${compactSig}:${revertedSig}:${cacheDiagSig}:${cacheCurrencySig}:${railActive}:${item.hasTurn}:${item.hasUp}:${item.hasDown}:${item.isStart}:${item.isLatest}:${item.prompt}:${parts}`;
      },
      createRow: (item) => {
        if (item.isSizer) {
          const tr = h('tr', { className: 'step-vsizer', 'aria-hidden': 'true' });
          return {
            el: tr,
            refs: {
              isSizer: true,
              isSpacer: false,
              cellMap: new Map(),
              colOrderSig: '',
              agentBadgeEl: null,
            },
          };
        }
        if (item.isSpacer) {
          const td = h('td', {
            className: 'step-vspacer-cell',
            colspan: String(item.colSpan),
          });
          const tr = h('tr', { className: 'step-vspacer', 'aria-hidden': 'true' }, [td]);
          return { el: tr, refs: { isSizer: false, isSpacer: true, td } };
        }
        if (rowPool.length > 0) {
          return rowPool.pop();
        }
        const tr = h('tr');
        return {
          el: tr,
          refs: {
            isSizer: false,
            isSpacer: false,
            cellMap: new Map(),
            colOrderSig: '',
            railEl: null,
            agentBadgeEl: null,
            hoverTd: null,
            timingHoverTds: new Set(),
          },
        };
      },
      updateRow: (refs, item, _idx, tr) => {
        if (item.isSizer) {
          const spec = item.sizerSpec;
          patchClasses(tr, { 'has-bold-first': Boolean(spec.hasBoldFirstCol) });
          if (refs.colOrderSig !== colOrderSig) {
            for (const [oldColKey, entry] of refs.cellMap) {
              if (!wantedSet.has(oldColKey)) {
                if (refs.agentBadgeEl?.parentNode === entry.innerEl) {
                  entry.innerEl.removeChild(refs.agentBadgeEl);
                }
                tr.removeChild(entry.td);
                refs.cellMap.delete(oldColKey);
              }
            }
            const isNewSizer = refs.colOrderSig === '';
            for (let i = 0; i < colKeys.length; i++) {
              const colKey = colKeys[i];
              let entry = refs.cellMap.get(colKey);
              if (!entry) {
                const created = STEP_COLUMN_REGISTRY[colKey].createCell();
                const innerEl = h('div', { className: 'step-vsizer-inner' });
                while (created.td.firstChild) {
                  innerEl.appendChild(created.td.firstChild);
                }
                created.td.appendChild(innerEl);
                entry = { td: created.td, refs: created.refs, innerEl };
                refs.cellMap.set(colKey, entry);
              }
              if (isNewSizer) {
                tr.appendChild(entry.td);
              } else {
                const currentTd = tr.children[i] || null;
                if (currentTd !== entry.td) tr.insertBefore(entry.td, currentTd);
              }
            }
            refs.colOrderSig = colOrderSig;
          }
          for (const colKey of colKeys) {
            const entry = refs.cellMap.get(colKey);
            const probeStep = spec.colSteps[colKey] || tableSteps[0];
            if (entry && probeStep) {
              STEP_COLUMN_REGISTRY[colKey].updateCell(entry.refs, probeStep, cellCtx);
            }
          }
          const firstColKey = colKeys[0];
          const firstInner = firstColKey ? refs.cellMap.get(firstColKey)?.innerEl || null : null;
          const showSizerBadge = Boolean(showAgentBadge && firstInner && spec.badgeText);
          if (showSizerBadge && !refs.agentBadgeEl) {
            refs.agentBadgeEl = h('span', { className: 'agent-badge' });
          }
          if (firstInner && refs.agentBadgeEl) {
            if (refs.agentBadgeEl.parentNode !== firstInner || firstInner.firstChild !== refs.agentBadgeEl) {
              firstInner.insertBefore(refs.agentBadgeEl, firstInner.firstChild);
            }
            patchAttr(refs.agentBadgeEl, 'hidden', !showSizerBadge);
            if (showSizerBadge) {
              patchAttr(refs.agentBadgeEl, 'class', `agent-badge ${spec.badgeClass || ''}`.trim());
              patchText(refs.agentBadgeEl, spec.badgeText);
            }
          }
          return;
        }
        if (item.isSpacer) {
          patchAttr(refs.td, 'colspan', String(item.colSpan));
          if (refs.td?.style) {
            refs.td.style.height = `${item.height}px`;
          }
          return;
        }
        const { st, hasTurn, hasUp, hasDown, isStart, isLatest, prompt } = item;
        patchClasses(tr, { 'is-stripe-even': Boolean(isVirtualized && item.isStripeEven) });
        if (refs.colOrderSig !== colOrderSig) {
          if (refs.hoverTd) {
            clearCellHover(refs.hoverTd);
            refs.hoverTd = null;
          }
          clearRowTimingHovers(refs);
          for (const [oldColKey, entry] of refs.cellMap) {
            if (!wantedSet.has(oldColKey)) {
              if (refs.railEl?.parentNode === entry.td) {
                entry.td.removeChild(refs.railEl);
              }
              if (refs.agentBadgeEl?.parentNode === entry.td) {
                entry.td.removeChild(refs.agentBadgeEl);
              }
              tr.removeChild(entry.td);
              refs.cellMap.delete(oldColKey);
            }
          }

          const isNewRow = refs.colOrderSig === '';
          for (let i = 0; i < colKeys.length; i++) {
            const colKey = colKeys[i];
            let cell = refs.cellMap.get(colKey);
            if (!cell) {
              cell = STEP_COLUMN_REGISTRY[colKey].createCell();
              refs.cellMap.set(colKey, cell);
            }
            if (isNewRow) {
              tr.appendChild(cell.td);
            } else {
              const currentTd = tr.children[i] || null;
              if (currentTd !== cell.td) tr.insertBefore(cell.td, currentTd);
            }
          }
          refs.colOrderSig = colOrderSig;
        }

        for (const colKey of colKeys) {
          const cellEntry = refs.cellMap.get(colKey);
          STEP_COLUMN_REGISTRY[colKey].updateCell(cellEntry.refs, st, cellCtx);
        }

        const firstColKey = colKeys[0];
        const firstTd = firstColKey ? refs.cellMap.get(firstColKey)?.td || null : null;
        const showRowRail = Boolean(hasTurn && firstTd);
        if (showRowRail && !refs.railEl) {
          refs.railEl = h('span', { className: 'turn-rail', 'aria-hidden': 'true' });
        }
        if (showAgentBadge && firstTd && !refs.agentBadgeEl) {
          refs.agentBadgeEl = h('span', { className: 'agent-badge' });
        }
        if (firstTd) {
          if (refs.railEl && (refs.railEl.parentNode !== firstTd || firstTd.firstChild !== refs.railEl)) {
            firstTd.insertBefore(refs.railEl, firstTd.firstChild);
          }
          const afterRail = refs.railEl
            ? refs.railEl.nextSibling ?? firstTd.children[1] ?? null
            : firstTd.firstChild;
          if (
            refs.agentBadgeEl &&
            (refs.agentBadgeEl.parentNode !== firstTd || afterRail !== refs.agentBadgeEl)
          ) {
            firstTd.insertBefore(refs.agentBadgeEl, afterRail);
          }
        }

        patchAttr(refs.agentBadgeEl, 'hidden', !showAgentBadge || !firstTd);
        if (showAgentBadge && firstTd) {
          const badgeCls = getAgentBadgeClass(st.agentIndex || 0, !st.isSubagent);
          const clickableCls = interactiveBadges && onSelectAgentScopes ? ' is-clickable' : '';
          patchAttr(refs.agentBadgeEl, 'class', `agent-badge${clickableCls} ${badgeCls}`);
          const badgeText = formatAgentBadgeText({
            agentKind:
              st.agentKind ||
              (!st.isSubagent ? 'main' : st.isSideQuestion ? 'side_question' : 'subagent'),
            agentOrdinal:
              st.agentOrdinal || (st.isSideQuestion ? st.sideIndex || 0 : st.agentIndex || 0),
            isMain: !st.isSubagent,
            isSideQuestion: Boolean(st.isSideQuestion),
            sideIndex: st.sideIndex || 0,
            index: st.agentIndex || 0,
            badgeText: st.agentBadge,
          });
          patchText(refs.agentBadgeEl, badgeText);

          if (interactiveBadges && onSelectAgentScopes) {
            const targetScope = st.agentId || 'main';
            const isSoleTarget =
              effectiveScopes.length === 1 && effectiveScopes[0] === targetScope;
            const agentName = formatAgentLabel({
              agentKind:
                st.agentKind ||
                (!st.isSubagent ? 'main' : st.isSideQuestion ? 'side_question' : 'subagent'),
              agentOrdinal:
                st.agentOrdinal || (st.isSideQuestion ? st.sideIndex || 0 : st.agentIndex || 0),
              customRole: st.agentCustomRole,
              isMain: !st.isSubagent,
              isSideQuestion: Boolean(st.isSideQuestion),
              sideIndex: st.sideIndex || 0,
              index: st.agentIndex || 0,
              role: st.agentRole || '',
              shortLabel: st.agentLabel || '',
            });
            patchAttr(
              refs.agentBadgeEl,
              'title',
              isSoleTarget
                ? t('steps.badgeBackAll')
                : t('steps.badgeFilterAgent', { agent: agentName })
            );
            refs.agentBadgeEl.onclick = (e) => {
              e?.stopPropagation?.();
              if (e && (e.ctrlKey || e.metaKey || e.shiftKey) && effectiveScopes[0] !== 'all') {
                const next = effectiveScopes.includes(targetScope)
                  ? effectiveScopes.filter((id) => id !== targetScope)
                  : [...effectiveScopes, targetScope];
                onSelectAgentScopes(next.length > 0 ? next : ['all']);
              } else {
                onSelectAgentScopes(isSoleTarget ? ['all'] : [targetScope]);
              }
            };
          } else {
            patchAttr(refs.agentBadgeEl, 'title', null);
            refs.agentBadgeEl.onclick = null;
          }
        } else if (refs.agentBadgeEl) {
          refs.agentBadgeEl.onclick = null;
        }

        const hasStepAnomaly = Boolean(st?.anomaly && Number(st.anomaly.count) > 0);
        const isAnomalyDanger = Boolean(hasStepAnomaly && st.anomaly.severity === 'danger');
        const isAnomalyWarn = Boolean(hasStepAnomaly && !isAnomalyDanger);
        const isCompactionRow = isCompactionStepItem(st);
        const isRevertedRow = Boolean(st?.isReverted);
        const hasSafetyReview = hasStepSafetyReview(st, cellCtx.showStepSafetyReview === true);
        const isSafetyHeavy = Boolean(
          hasSafetyReview &&
            (st.safetyReview?.tier === 'heavy' || Number(st.safetyReview?.heavyCalls) > 0)
        );
        const isSafetyLight = Boolean(hasSafetyReview && !isSafetyHeavy);
        const hasRowTip = hasStepAnomaly || isCompactionRow || isRevertedRow || hasSafetyReview;
        const rowDiagGetter = hasRowTip
          ? () =>
              buildStepRowDiagnostic(
                st,
                cellCtx.displaySettings,
                hasStepAnomaly,
                isCompactionRow,
                isRevertedRow,
                hasSafetyReview
              )
          : null;
        patchClasses(tr, {
          'is-reverted': isRevertedRow,
          'is-compaction': isCompactionRow,
          'is-anomaly-warn': isAnomalyWarn,
          'is-anomaly-danger': isAnomalyDanger,
          'is-safety-light': isSafetyLight,
          'is-safety-heavy': isSafetyHeavy,
        });
        if (hasRowTip) {
          const anchorEl = firstTd || tr;
          tr.onmouseenter = () => {
            showAnomalyTip(anchorEl, rowDiagGetter());
          };
          tr.onmouseleave = hideAnomalyTip;
        } else {
          tr.onmouseenter = null;
          tr.onmouseleave = null;
        }

        patchAttr(refs.railEl, 'hidden', !showRowRail);
        if (showRowRail) {
          const marker = isStart ? ' is-origin' : !hasUp && hasDown ? ' is-cap' : '';
          patchAttr(
            refs.railEl,
            'class',
            `turn-rail${isLatest ? ' is-latest' : ''}${hasUp ? ' has-up' : ''}${hasDown ? ' has-down' : ''}${marker}`
          );
        }

        const hasTimingTip = hasStepTimingData(st);
        const timingDiagGetter = hasTimingTip ? () => buildStepTimingDiagnostic(st) : null;
        const hasCacheDiagTip = hasStepCacheDiagnosis(st);
        const cacheDiagGetter = hasCacheDiagTip
          ? () => buildStepCacheDiagnostic(st, cellCtx.currencyOpts)
          : null;
        const isFirstTimingCol = firstColKey === 'ttft' || firstColKey === 'duration';
        const firstCellDiagGetter = isFirstTimingCol
          ? timingDiagGetter
          : firstColKey === 'cache'
            ? cacheDiagGetter
            : null;

        const hoverTd = showRowRail && prompt ? firstTd : null;
        if (refs.hoverTd !== hoverTd) clearCellHover(refs.hoverTd);
        refs.hoverTd = hoverTd;
        if (hoverTd) {
          bindTurnHover(hoverTd, {
            badge: refs.agentBadgeEl,
            prompt,
            rowAnchorEl: firstTd || tr,
            rowDiagGetter,
            timingDiagGetter: firstCellDiagGetter,
            tr,
          }, firstColKey === 'step' && !hasRowTip);
        }

        if (!refs.timingHoverTds) refs.timingHoverTds = new Set();
        const nextTimingTds = new Set();
        if (timingDiagGetter) {
          for (const timingColKey of ['ttft', 'duration']) {
            const timingTd = refs.cellMap.get(timingColKey)?.td || null;
            if (!timingTd || timingTd === hoverTd) continue;
            nextTimingTds.add(timingTd);
            bindTimingHover(timingTd, {
              tr,
              rowAnchorEl: firstTd || tr,
              rowDiagGetter,
              timingDiagGetter,
            });
          }
        }
        if (cacheDiagGetter) {
          const cacheTd = refs.cellMap.get('cache')?.td || null;
          if (cacheTd && cacheTd !== hoverTd) {
            nextTimingTds.add(cacheTd);
            bindTimingHover(cacheTd, {
              tr,
              rowAnchorEl: firstTd || tr,
              rowDiagGetter,
              timingDiagGetter: cacheDiagGetter,
            });
          }
        }
        for (const prevTd of refs.timingHoverTds) {
          if (!nextTimingTds.has(prevTd)) {
            clearTimingCellHover(prevTd);
          }
        }
        refs.timingHoverTds = nextTimingTds;

        if (enteringRowKeys?.has(item.rowKey)) {
          clearRowEnterState(tr);
          patchClasses(tr, { 'is-step-entering': true });
          tr.onanimationend = (ev) => {
            if (!ev || !ev.target || ev.target === tr) {
              clearRowEnterState(tr);
            }
          };
          const timer = setTimeout(() => clearRowEnterState(tr), 960);
          activeEnterTimers.set(tr, timer);
        }
      },
      destroyRow: (refs, tr) => {
        if (refs?.hoverTd) {
          clearCellHover(refs.hoverTd);
          refs.hoverTd = null;
        }
        clearRowTimingHovers(refs);
        clearRowEnterState(tr);
        if (!refs?.isSpacer && !refs?.isSizer && tr) {
          patchClasses(tr, {
            'is-stripe-even': false,
            'is-step-entering': false,
            'is-reverted': false,
            'is-compaction': false,
            'is-anomaly-warn': false,
            'is-anomaly-danger': false,
          });
          tr.onmouseenter = null;
          tr.onmouseleave = null;
          if (refs.agentBadgeEl) {
            refs.agentBadgeEl.onclick = null;
          }
          if (rowPool.length < MAX_ROW_POOL_SIZE) {
            rowPool.push({ el: tr, refs });
          }
        }
      },
    });
  }
  function destroy() {
    rowPool.length = 0;
    for (const tr of [...activeEnterTimers.keys()]) clearRowEnterState(tr);
  }
  return { patchRows, destroy };
}
