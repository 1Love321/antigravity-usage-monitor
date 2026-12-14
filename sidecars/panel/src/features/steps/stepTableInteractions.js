/**
 * @fileoverview Table prompt and diagnostic tips with reusable cell hover handlers.
 */

import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { buildStepAnomalyDiagnostic, buildStepCompactionDiagnostic, buildStepRevertedDiagnostic, buildStepSafetyReviewDiagnostic, buildStepSafetyReviewInlineRow } from '../../domain/stepDiagnostics.js';
import { t } from '../../i18n/index.js';

export function createStepTableInteractions({ getBoundsEl }) {
  const turnTipEl = h('div', {
    className: 'turn-prompt-tip',
    role: 'tooltip',
    hidden: true,
  });
  const hideTurnTip = () => patchAttr(turnTipEl, 'hidden', true);

  const anomalyTipTitleEl = h('div', { className: 'step-anomaly-tip-title' });
  const anomalyTipSubEl = h('div', { className: 'step-anomaly-tip-sub text-mono', hidden: true });
  const anomalyTipHeadEl = h('div', { className: 'step-anomaly-tip-head' }, [
    anomalyTipTitleEl,
    anomalyTipSubEl,
  ]);
  const anomalyTipListEl = h('div', { className: 'step-anomaly-tip-list' });
  const anomalyTipHintEl = h('div', { className: 'step-anomaly-tip-hint', hidden: true });
  const anomalyTipEl = h(
    'div',
    {
      className: 'step-anomaly-tip',
      role: 'tooltip',
      hidden: true,
    },
    [anomalyTipHeadEl, anomalyTipListEl, anomalyTipHintEl]
  );
  const hideAnomalyTip = () => patchAttr(anomalyTipEl, 'hidden', true);

  let boundsContainerGetter = getBoundsEl;

  function setBoundsElGetter(fn) {
    if (typeof fn === 'function') {
      boundsContainerGetter = fn;
    }
  }

  function positionFloatingTip(tipEl, anchorEl) {
    const boundsEl = boundsContainerGetter?.();
    if (
      !boundsEl ||
      typeof boundsEl.getBoundingClientRect !== 'function' ||
      typeof anchorEl?.getBoundingClientRect !== 'function'
    ) {
      return;
    }
    const panelRect = boundsEl.getBoundingClientRect();
    const anchorRect = anchorEl.getBoundingClientRect();
    if (!(panelRect.width > 0 && panelRect.height > 0)) return;
    const tipH = tipEl.offsetHeight || 56;
    const tipW = tipEl.offsetWidth || 220;
    const placeAbove =
      panelRect.bottom - anchorRect.bottom < tipH + 10 &&
      anchorRect.top - panelRect.top > tipH + 6;
    const topPx = placeAbove
      ? Math.max(4, Math.round(anchorRect.top - panelRect.top - tipH - 5))
      : Math.round(anchorRect.bottom - panelRect.top + 5);
    const maxLeft = Math.max(6, Math.round(panelRect.width - tipW - 8));
    const leftPx = Math.min(
      maxLeft,
      Math.max(6, Math.round(anchorRect.left - panelRect.left))
    );
    tipEl.style.top = `${topPx}px`;
    tipEl.style.left = `${leftPx}px`;
  }

  function showTurnTip(anchorCell, promptText) {
    const text = String(promptText || '').trim();
    if (!anchorCell || !text) {
      hideTurnTip();
      return;
    }
    hideAnomalyTip();
    patchText(turnTipEl, text);
    patchAttr(turnTipEl, 'hidden', false);
    positionFloatingTip(turnTipEl, anchorCell);
  }

  function showAnomalyTip(anchorEl, diag) {
    if (!anchorEl || !diag || !diag.title) {
      hideAnomalyTip();
      return;
    }
    hideTurnTip();
    const rows = Array.isArray(diag.rows) ? diag.rows : [];
    patchClasses(anomalyTipEl, {
      'is-danger': diag.severity === 'danger',
      'is-compaction': diag.severity === 'compaction',
      'is-timing': diag.severity === 'timing',
      'is-reverted': diag.severity === 'reverted',
      'is-cache-miss': diag.severity === 'cache-miss',
      'is-rich': Boolean(diag.rich || rows.some((r) => r?.expanded)),
    });
    patchText(anomalyTipTitleEl, diag.title);
    patchAttr(anomalyTipSubEl, 'hidden', !diag.sub);
    if (diag.sub) patchText(anomalyTipSubEl, diag.sub);

    while (anomalyTipListEl.firstChild) {
      anomalyTipListEl.removeChild(anomalyTipListEl.firstChild);
    }
    for (const row of rows) {
      const hasKvValue = row.value !== undefined && row.value !== null && row.value !== '';
      const lineEl = hasKvValue
        ? h(
            'div',
            { className: `step-anomaly-tip-row is-kv${row.danger ? ' is-danger' : ''}` },
            [
              h('span', { className: 'step-anomaly-tip-k', text: row.text }),
              h('span', {
                className: `step-anomaly-tip-v text-mono${row.toneClass ? ` ${row.toneClass}` : ''}`,
                text: row.value,
              }),
            ]
          )
        : h('div', {
            className: `step-anomaly-tip-row${row.danger ? ' is-danger' : ''}`,
            text: row.text,
          });
      const itemChildren = [lineEl];
      if (row.detail) {
        const detailCls = [
          'step-anomaly-tip-detail',
          row.mono === false ? '' : 'text-mono',
          row.expanded ? 'is-expanded' : '',
        ]
          .filter(Boolean)
          .join(' ');
        itemChildren.push(
          h('div', {
            className: detailCls,
            text: row.detail,
          })
        );
      }
      anomalyTipListEl.appendChild(h('div', { className: 'step-anomaly-tip-item' }, itemChildren));
    }
    patchAttr(anomalyTipListEl, 'hidden', rows.length === 0);

    patchAttr(anomalyTipHintEl, 'hidden', !diag.hint);
    if (diag.hint) patchText(anomalyTipHintEl, diag.hint);

    patchAttr(anomalyTipEl, 'hidden', false);
    positionFloatingTip(anomalyTipEl, anchorEl);
  }

  const hoverRows = new WeakMap();
  const timingHoverRows = new WeakMap();
  function enterStepCell(event) {
    const { badge, prompt } = hoverRows.get(this);
    if (event?.target === badge) hideTurnTip();
    else showTurnTip(this, prompt);
  }

  function moveInStepCell(event) {
    const { badge } = hoverRows.get(this);
    if (event?.target === badge) hideTurnTip();
  }

  function buildStepRowDiagnostic(
    st,
    displaySettings,
    hasStepAnomaly,
    isCompactionRow,
    isRevertedRow,
    hasSafetyReview
  ) {
    const appendSafetyRow = (diag) => {
      if (!diag || !hasSafetyReview) return diag;
      const safetyRow = buildStepSafetyReviewInlineRow(st);
      if (!safetyRow) return diag;
      return {
        ...diag,
        rows: [...(Array.isArray(diag.rows) ? diag.rows : []), safetyRow],
      };
    };

    if (hasStepAnomaly) {
      const diag = buildStepAnomalyDiagnostic(st);
      if (diag) {
        const extraHints = [];
        if (diag.hint) extraHints.push(diag.hint);
        if (isCompactionRow) extraHints.push(t('steps.compactionAnomalyHint'));
        if (isRevertedRow) extraHints.push(t('steps.revertedAlsoHint'));
        const merged =
          extraHints.length > 0
            ? {
                ...diag,
                hint: extraHints.join(' · '),
              }
            : diag;
        return appendSafetyRow(merged);
      }
      return diag;
    }
    if (isCompactionRow) {
      const diag = buildStepCompactionDiagnostic(st, displaySettings);
      if (diag && isRevertedRow) {
        return appendSafetyRow({
          ...diag,
          hint: diag.hint
            ? `${diag.hint} · ${t('steps.revertedAlsoHint')}`
            : t('steps.revertedAlsoHint'),
        });
      }
      return appendSafetyRow(diag);
    }
    if (isRevertedRow) {
      return appendSafetyRow(buildStepRevertedDiagnostic(st, displaySettings));
    }
    if (hasSafetyReview) {
      return buildStepSafetyReviewDiagnostic(st);
    }
    return null;
  }

  function moveAlongTurnRail(event) {
    const { badge, prompt, rowDiagGetter, timingDiagGetter } = hoverRows.get(this);
    const rect = this.getBoundingClientRect?.();
    const relX = rect ? (event?.clientX ?? 0) - rect.left : 0;
    if (event?.target !== badge && relX <= 18) {
      showTurnTip(this, prompt);
    } else {
      hideTurnTip();
      const diag = timingDiagGetter?.() || rowDiagGetter?.();
      if (diag) {
        showAnomalyTip(this, diag);
      } else {
        hideAnomalyTip();
      }
    }
  }

  function leaveStepCell(event) {
    const entry = hoverRows.get(this);
    hideTurnTip();
    if (entry?.rowDiagGetter && entry.tr && event?.relatedTarget && entry.tr.contains?.(event.relatedTarget)) {
      showAnomalyTip(entry.rowAnchorEl || this, entry.rowDiagGetter());
    } else if (entry?.timingDiagGetter) {
      hideAnomalyTip();
    }
  }

  function clearCellHover(cell) {
    if (!cell || !hoverRows.delete(cell)) return;
    cell.onmouseenter = null;
    cell.onmousemove = null;
    cell.onmouseleave = null;
  }

  function enterTimingCell() {
    const entry = timingHoverRows.get(this);
    if (!entry) return;
    const diag = entry.timingDiagGetter?.();
    if (diag) {
      showAnomalyTip(this, diag);
    }
  }

  function leaveTimingCell(event) {
    const entry = timingHoverRows.get(this);
    if (
      entry?.rowDiagGetter &&
      entry.tr &&
      event?.relatedTarget &&
      entry.tr.contains?.(event.relatedTarget)
    ) {
      showAnomalyTip(entry.rowAnchorEl || entry.tr, entry.rowDiagGetter());
      return;
    }
    hideAnomalyTip();
  }

  function clearTimingCellHover(cell) {
    if (!cell || !timingHoverRows.delete(cell)) return;
    cell.onmouseenter = null;
    cell.onmouseleave = null;
  }

  function clearRowTimingHovers(refs) {
    if (!refs?.timingHoverTds) return;
    for (const td of refs.timingHoverTds) {
      clearTimingCellHover(td);
    }
    refs.timingHoverTds.clear();
  }


  function bindTurnHover(cell, entry, wholeCell) {
    hoverRows.set(cell, entry);
    cell.onmouseenter = wholeCell ? enterStepCell : null;
    cell.onmousemove = wholeCell ? moveInStepCell : moveAlongTurnRail;
    cell.onmouseleave = leaveStepCell;
  }
  function bindTimingHover(cell, entry) {
    timingHoverRows.set(cell, entry);
    cell.onmouseenter = enterTimingCell;
    cell.onmouseleave = leaveTimingCell;
  }
  function destroy() { hideTurnTip(); hideAnomalyTip(); }

  return { turnTipEl, anomalyTipEl, hideTurnTip, hideAnomalyTip, showAnomalyTip, setBoundsElGetter, buildStepRowDiagnostic, clearCellHover, clearTimingCellHover, clearRowTimingHovers, bindTurnHover, bindTimingHover, destroy };
}
