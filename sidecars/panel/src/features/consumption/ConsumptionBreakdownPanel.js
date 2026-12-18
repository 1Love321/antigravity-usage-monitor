/**
 * @fileoverview Client sources, monthly breakdown and pointer-following detail popover.
 */

import { h, patchAttr, patchClasses, patchKeyedList, patchStyleVar, patchText } from '../../core/domPatch.js';
import { getCanonicalModelColorSeed } from '../../domain/modelPresentation.js';
import { formatTokensPrecise, formatUsd } from '../../core/formatters.js';
import { t } from '../../i18n/index.js';
import { createConsumptionBreakdownContent } from '../../components/widgets/ConsumptionTooltipContent.js';
import { createConsumptionBreakdownRowBuilders, partitionModelSegments } from '../../components/widgets/ConsumptionBreakdownRows.js';
import {
  bindCanvasSubEditable,
  syncCanvasSubRestoreBar,
} from '../../registries/consumptionRegistry.js';

export function createConsumptionBreakdownPanel({
  getRootEl,
  onDrillDown,
  onSelectConversation,
  previewEditable = false,
  onClickSourceSubElement = null,
  onRestoreSourceSubElement = null,
  onClickMonthlySubElement = null,
  onRestoreMonthlySubElement = null,
  onClickRankingSubElement = null,
}) {
  // --- Section 4: 客户端来源列表 ---
  const sourcesTitleSpan = h('span', { className: 'panel-title', text: t('cons.clientSources') });
  const sourcesHoverHint = h('span', {
    className: 'text-muted text-mono cons-hover-hint',
    text: t('cons.hoverModelsHint'),
  });
  const sourcesHeaderEl = h('div', { className: 'panel-header' }, [
    sourcesTitleSpan,
    sourcesHoverHint,
  ]);
  const sourcesListEl = h('div', { className: 'cons-item-list' });
  const sourcesRestoreBarEl = previewEditable
    ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
    : null;
  if (previewEditable && typeof onClickSourceSubElement === 'function') {
    const bindSrc = (el, key) =>
      bindCanvasSubEditable(el, key, {
        previewEditable: true,
        onClickSubElement: onClickSourceSubElement,
      });
    bindSrc(sourcesTitleSpan, 'title');
    bindSrc(sourcesHoverHint, 'hint');
  }
  const sourcesPanel = h('section', { className: 'panel' }, [
    sourcesHeaderEl,
    sourcesListEl,
    ...(sourcesRestoreBarEl ? [sourcesRestoreBarEl] : []),
  ]);

  // --- Section 5: 按月细分 (12 个月垂直按模型配色堆叠柱状图 + 悬停明细浮层) ---
  const monthlyTitleSpan = h('span', { text: t('cons.monthlyTitle') });
  const monthlyYearBadge = h('span', { className: 'cons-badge text-mono', text: '2026' });
  const monthlyHoverHint = h('span', {
    className: 'text-muted text-mono cons-hover-hint',
    text: t('cons.hoverModelsHint'),
  });
  const monthlyHeaderEl = h('div', { className: 'panel-header' }, [
    h('span', { className: 'panel-title' }, [
      monthlyTitleSpan,
      monthlyYearBadge,
    ]),
    monthlyHoverHint,
  ]);
  const monthlyRestoreBarEl = previewEditable
    ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
    : null;
  if (previewEditable && typeof onClickMonthlySubElement === 'function') {
    const bindMo = (el, key) =>
      bindCanvasSubEditable(el, key, {
        previewEditable: true,
        onClickSubElement: onClickMonthlySubElement,
      });
    bindMo(monthlyTitleSpan, 'title');
    bindMo(monthlyYearBadge, 'yearBadge');
    bindMo(monthlyHoverHint, 'hint');
  }

  let activeHoverTargetEl = null;
  let activeHoverPayload = null;
  let cachedBreakdownRootRect = null;
  let cachedBreakdownAnchorRect = null;
  let trackingRafId = 0;

  const popoverContent = createConsumptionBreakdownContent({
    showModelDot: true,
    monoTitle: false,
  });
  const breakdownPopoverEl = h(
    'div',
    { className: 'cons-breakdown-popover is-rich-breakdown', hidden: true },
    popoverContent.children
  );

  function hideBreakdownPopover() {
    if (trackingRafId) {
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(trackingRafId);
      }
      trackingRafId = 0;
    }
    cachedBreakdownRootRect = null;
    cachedBreakdownAnchorRect = null;
    activeHoverPayload = null;
    if (activeHoverTargetEl) {
      patchClasses(activeHoverTargetEl, { 'is-hovered': false });
      activeHoverTargetEl = null;
    }
    patchAttr(breakdownPopoverEl, 'hidden', true);
    patchClasses(breakdownPopoverEl, { 'is-tracking': false });
  }

  function positionBreakdownPopover(anchorEl, pointerClientX = null, pointerClientY = null) {
    if (!cachedBreakdownRootRect) {
      cachedBreakdownRootRect = getRootEl().getBoundingClientRect?.() || {
        left: 0,
        top: 0,
        width: 360,
        height: 600,
      };
    }
    const rootRect = cachedBreakdownRootRect;
    if (!cachedBreakdownAnchorRect) {
      cachedBreakdownAnchorRect = anchorEl?.getBoundingClientRect?.() || {
        left: 0,
        top: 0,
        bottom: 0,
        width: 0,
        height: 0,
      };
    }
    const anchorRect = cachedBreakdownAnchorRect;
    const tipW = Number(breakdownPopoverEl.offsetWidth || 0) || 216;
    const tipH = Number(breakdownPopoverEl.offsetHeight || 0) || 108;
    const rootW = rootRect.width > 0 ? rootRect.width : 360;
    const rootH = rootRect.height > 0 ? rootRect.height : 600;

    const hasPointerX = Number.isFinite(pointerClientX) && pointerClientX > 0 && rootRect.width > 0;
    const hasPointerY = Number.isFinite(pointerClientY) && pointerClientY > 0 && rootRect.height > 0;

    const centerX = hasPointerX
      ? pointerClientX - rootRect.left
      : anchorRect.left - rootRect.left + anchorRect.width / 2;
    const anchorY = hasPointerY
      ? pointerClientY - rootRect.top
      : anchorRect.top - rootRect.top;

    const maxLeft = Math.max(8, rootW - tipW - 8);
    let leftPx = Math.max(8, Math.min(maxLeft, centerX - tipW / 2));

    const aboveTop = anchorY - tipH - (hasPointerY ? 14 : 8);
    const belowTop = hasPointerY ? anchorY + 18 : anchorRect.bottom - rootRect.top + 8;
    let topPx;
    if (aboveTop >= 6) {
      topPx = Math.min(Math.max(6, rootH - tipH - 6), aboveTop);
    } else if (hasPointerX && centerX + 16 + tipW <= rootW - 8) {
      leftPx = centerX + 16;
      topPx = Math.max(6, Math.min(Math.max(6, rootH - tipH - 6), anchorY - tipH / 2));
    } else if (hasPointerX && centerX - 16 - tipW >= 8) {
      leftPx = centerX - 16 - tipW;
      topPx = Math.max(6, Math.min(Math.max(6, rootH - tipH - 6), anchorY - tipH / 2));
    } else {
      topPx = Math.min(Math.max(6, rootH - tipH - 6), Math.max(6, belowTop));
    }

    patchStyleVar(breakdownPopoverEl, '--pop-x', `${Math.round(leftPx)}px`);
    patchStyleVar(breakdownPopoverEl, '--pop-y', `${Math.round(topPx)}px`);
  }

  function showBreakdownPopover(
    anchorEl,
    payload,
    pointerClientX = null,
    pointerClientY = null
  ) {
    if (!payload || !(payload.totalTokens > 0 || payload.calls > 0)) {
      hideBreakdownPopover();
      return;
    }
    const wasHidden = breakdownPopoverEl.hasAttribute('hidden');
    const sameTargetAndPayload =
      !wasHidden && activeHoverTargetEl === anchorEl && activeHoverPayload === payload;
    if (activeHoverTargetEl && activeHoverTargetEl !== anchorEl) {
      patchClasses(activeHoverTargetEl, { 'is-hovered': false });
      cachedBreakdownAnchorRect = null;
    } else if (!activeHoverTargetEl) {
      cachedBreakdownRootRect = null;
      cachedBreakdownAnchorRect = null;
    }
    activeHoverTargetEl = anchorEl;
    activeHoverPayload = payload;
    patchClasses(anchorEl, { 'is-hovered': true });

    if (!sameTargetAndPayload) {
      popoverContent.update({
        title: payload.title || '—',
        calls: payload.calls || 0,
        totalTokens: payload.totalTokens || 0,
        costText: payload.costText || '$0.00',
        inputTokens: payload.inputTokens,
        cacheReadTokens: payload.cacheReadTokens,
        thinkingTokens: payload.thinkingTokens,
        responseTokens: payload.responseTokens,
        outputTokens: payload.outputTokens,
        segments: Array.isArray(payload.segments) ? payload.segments : [],
      });
    }

    patchAttr(breakdownPopoverEl, 'hidden', false);
    positionBreakdownPopover(anchorEl, pointerClientX, pointerClientY);
    if (wasHidden) {
      patchClasses(breakdownPopoverEl, { 'is-tracking': false });
      void breakdownPopoverEl.offsetWidth;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        trackingRafId = window.requestAnimationFrame(() => {
          trackingRafId = 0;
          if (!breakdownPopoverEl.hasAttribute('hidden')) {
            patchClasses(breakdownPopoverEl, { 'is-tracking': true });
          }
        });
      } else {
        patchClasses(breakdownPopoverEl, { 'is-tracking': true });
      }
    }
  }

  function createMonthModelSegment() {
    const segEl = h('div', { className: 'month-seg cons-model-seg' });
    return { el: segEl, refs: { segEl } };
  }

  let monthlyGridEl = null;
  const monthlyColByEl = new Map();

  function findMonthlyColForNode(node) {
    let cur = node;
    while (cur && cur !== monthlyGridEl) {
      const hit = monthlyColByEl.get(cur);
      if (hit) return hit;
      cur = cur.parentNode || null;
    }
    return null;
  }

  const monthlyCols = Array.from({ length: 12 }, (_, idx) => {
    const costText = h('span', { className: 'month-cost text-mono', text: '' });
    const stackWrap = h('div', { className: 'month-stack' });
    const zeroDot = h('span', { className: 'month-zero-dot' });
    const monthLabel = h('span', { className: 'month-label', text: t('cons.monthLabel', { m: idx + 1 }) });
    const tokText = h('span', { className: 'month-tok text-mono', text: '' });

    const colState = { hoverPayload: null, monthRange: null, hasData: false };
    const colEl = h(
      'div',
      {
        className: 'month-col',
        onClick: () => {
          if (previewEditable) return;
          if (colState.monthRange) {
            onDrillDown(colState.monthRange.startMs, colState.monthRange.endMs);
          }
        },
        onMouseEnter: (e) => {
          if (previewEditable) return;
          if (colState.hoverPayload) {
            showBreakdownPopover(
              colEl,
              colState.hoverPayload,
              e?.clientX ?? null,
              e?.clientY ?? null
            );
          } else {
            if (activeHoverTargetEl && monthlyColByEl.has(activeHoverTargetEl)) {
              hideBreakdownPopover();
            }
            e?.stopPropagation?.();
          }
        },
        onMouseMove: (e) => {
          if (previewEditable) return;
          if (colState.hoverPayload && activeHoverTargetEl === colEl) {
            positionBreakdownPopover(colEl, e?.clientX ?? null, e?.clientY ?? null);
          }
        },
        onMouseLeave: (e) => {
          if (previewEditable || activeHoverTargetEl !== colEl) return;
          const nextEl = e?.relatedTarget || null;
          if (nextEl) {
            const nextCol = findMonthlyColForNode(nextEl);
            if ((nextCol && nextCol.colState.hoverPayload) || nextEl === monthlyGridEl) {
              return;
            }
          }
          hideBreakdownPopover();
        },
      },
      [
        costText,
        h('div', { className: 'month-bar-well' }, [stackWrap, zeroDot]),
        monthLabel,
        tokText,
      ]
    );
    if (previewEditable && typeof onClickMonthlySubElement === 'function') {
      const attachMonthTextSub = (el, partKey) => {
        el.addEventListener?.('pointerdown', (e) => {
          if (colState.hasData) e?.stopPropagation?.();
        });
        el.addEventListener?.('click', (e) => {
          if (!colState.hasData) return;
          e?.preventDefault?.();
          e?.stopPropagation?.();
          onClickMonthlySubElement(partKey, el, {});
        });
      };
      attachMonthTextSub(costText, 'topCost');
      attachMonthTextSub(tokText, 'bottomTokens');
    }
    const colRec = {
      el: colEl,
      costText,
      stackWrap,
      zeroDot,
      monthLabel,
      tokText,
      colState,
    };
    monthlyColByEl.set(colEl, colRec);
    return colRec;
  });

  monthlyGridEl = h(
    'div',
    {
      className: 'monthly-grid',
      onMouseLeave: () => {
        if (activeHoverTargetEl && monthlyColByEl.has(activeHoverTargetEl)) {
          hideBreakdownPopover();
        }
      },
    },
    monthlyCols.map((c) => c.el)
  );

  const monthlyPanel = h('section', { className: 'panel' }, [
    monthlyHeaderEl,
    monthlyGridEl,
    ...(monthlyRestoreBarEl ? [monthlyRestoreBarEl] : []),
  ]);

  const {
    createSourceBreakdownRow,
    updateSourceBreakdownRow,
    createTopConversationRow,
    updateTopConversationRow,
  } = createConsumptionBreakdownRowBuilders({
    showPopover: showBreakdownPopover,
    movePopover: positionBreakdownPopover,
    hidePopover: hideBreakdownPopover,
    isHoveredTarget: (targetEl) => activeHoverTargetEl === targetEl,
    onSelectConversation,
    previewEditable,
    onClickSourceSubElement,
    onClickRankingSubElement,
  });


  function render(
    model,
    {
      monthlyYear,
      currentMonthIdx,
      sourcesConfig = null,
      monthlyConfig = null,
      skipSources = false,
      skipMonthly = false,
    }
  ) {
    const { sourcesWithModels, sourcesTotalTok, localeSig, modelColorMap, monthlySeries, monthsMergedModels } = model;

    if (!skipSources) {
      const scfg = sourcesConfig && typeof sourcesConfig === 'object' ? sourcesConfig : {};
      const sShowHeader = scfg.showHeader !== false;
      const sShowTitle = scfg.showTitle !== false;
      const sShowHint = scfg.showHint !== false;
      const srcRowConfig = {
        showSharePill: scfg.showSharePill !== false,
        showTotalTokens: scfg.showTotalTokens !== false,
        showCost: scfg.showCost !== false,
        showSegBar: scfg.showSegBar !== false,
        showCalls: scfg.showCalls !== false,
      };
      const srcCfgSig = `${srcRowConfig.showSharePill ? 1 : 0}${srcRowConfig.showTotalTokens ? 1 : 0}${srcRowConfig.showCost ? 1 : 0}${srcRowConfig.showSegBar ? 1 : 0}${srcRowConfig.showCalls ? 1 : 0}`;
      patchAttr(sourcesHeaderEl, 'hidden', !sShowHeader);
      patchClasses(sourcesPanel, { 'is-headerless': !sShowHeader });
      patchAttr(sourcesTitleSpan, 'hidden', !sShowTitle);
      patchAttr(sourcesHoverHint, 'hidden', !sShowHint);
      // 4. 同步客户端来源列表（长尾合并分段配色 + 右侧总调用数 + 悬停进度条弹出明细浮层）
      patchKeyedList(sourcesListEl, sourcesWithModels, {
        keyFn: (s) => s.name,
        sigFn: (s) => {
          const modelsSig = s.mergedModels
            .map((m) => {
              const seed = getCanonicalModelColorSeed(m);
              return `${m.displayText}:${m.totalTokens}:${m.inputTokens || 0}:${m.cacheReadTokens || 0}:${m.thinkingTokens || 0}:${m.responseTokens || 0}:${m.calls}:${modelColorMap.get(seed) || ''}`;
            })
            .join('|');
          return `${srcCfgSig}:${localeSig}:${s.name}:${s.totalTokens}:${s.inputTokens || 0}:${s.cacheReadTokens || 0}:${s.thinkingTokens || 0}:${s.responseTokens || 0}:${s.costUsd}:${s.unpricedCalls}:${s.calls}:${sourcesTotalTok}:${modelsSig}`;
        },
        createRow: createSourceBreakdownRow,
        updateRow: (refs, s) =>
          updateSourceBreakdownRow(refs, s, sourcesTotalTok, modelColorMap, srcRowConfig),
      });
      if (sourcesRestoreBarEl) {
        const hiddenItems = [];
        if (!sShowHeader) hiddenItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
        if (sShowHeader && !sShowTitle) hiddenItems.push({ key: 'showTitle', label: t('settings.str.subTitle') });
        if (sShowHeader && !sShowHint) hiddenItems.push({ key: 'showHint', label: t('settings.str.consHoverHint') });
        if (!srcRowConfig.showSharePill) hiddenItems.push({ key: 'showSharePill', label: t('settings.str.consRowShare') });
        if (!srcRowConfig.showTotalTokens) hiddenItems.push({ key: 'showTotalTokens', label: t('settings.str.consRowTokens') });
        if (!srcRowConfig.showCost) hiddenItems.push({ key: 'showCost', label: t('settings.str.consRowCost') });
        if (!srcRowConfig.showSegBar) hiddenItems.push({ key: 'showSegBar', label: t('settings.str.consSegBar') });
        if (!srcRowConfig.showCalls) hiddenItems.push({ key: 'showCalls', label: t('settings.str.consSourceCalls') });
        syncCanvasSubRestoreBar(sourcesRestoreBarEl, hiddenItems, onRestoreSourceSubElement);
      }
    }

    if (!skipMonthly) {
      const mcfg = monthlyConfig && typeof monthlyConfig === 'object' ? monthlyConfig : {};
      const mShowHeader = mcfg.showHeader !== false;
      const mShowTitle = mcfg.showTitle !== false;
      const mShowYearBadge = mcfg.showYearBadge !== false;
      const mShowHint = mcfg.showHint !== false;
      const mShowTopCost = mcfg.showTopCost !== false;
      const mShowBottomTokens = mcfg.showBottomTokens !== false;
      patchAttr(monthlyHeaderEl, 'hidden', !mShowHeader);
      patchClasses(monthlyPanel, { 'is-headerless': !mShowHeader });
      patchAttr(monthlyTitleSpan, 'hidden', !mShowTitle);
      patchAttr(monthlyYearBadge, 'hidden', !mShowYearBadge);
      patchAttr(monthlyHoverHint, 'hidden', !mShowHint);

      // 5. 同步 12 个月垂直堆叠柱状图（按模型配色堆叠 + 长尾合并 + 悬停弹出明细浮层）
      patchText(monthlyYearBadge, String(monthlyYear));
      const maxMonthTokens = Math.max(
        1,
        ...monthlySeries.map((m) => Number(m.totalTokens || 0))
      );

      for (let i = 0; i < 12; i++) {
        const col = monthlyCols[i];
        const m = monthlySeries[i] || { totalTokens: 0, costUsd: 0, calls: 0 };
        const mTot = Number(m.totalTokens || 0);
        const mCalls = Number(m.calls || 0);
        const hasData = mTot > 0;
        col.colState.hasData = hasData;
        if (previewEditable) {
          patchClasses(col.costText, { 'is-canvas-sub-editable': hasData });
          patchAttr(col.costText, 'data-sub-part', hasData ? 'topCost' : null);
          patchClasses(col.tokText, { 'is-canvas-sub-editable': hasData });
          patchAttr(col.tokText, 'data-sub-part', hasData ? 'bottomTokens' : null);
        }

        patchClasses(col.el, { 'is-interactive': !previewEditable && (hasData || mCalls > 0) });
        patchClasses(col.monthLabel, { 'is-current': i === currentMonthIdx });
        patchAttr(col.stackWrap, 'hidden', !hasData);
        patchAttr(col.zeroDot, 'hidden', hasData);
        patchAttr(col.costText, 'hidden', !mShowTopCost);
        patchAttr(col.tokText, 'hidden', !mShowBottomTokens);

        if (!hasData) {
          patchText(col.costText, '');
          patchText(col.tokText, '');
          col.colState.hoverPayload = null;
          col.colState.monthRange = null;
          patchKeyedList(col.stackWrap, [], {
            keyFn: (x) => x.key,
            sigFn: (x) => x.key,
            createRow: createMonthModelSegment,
            updateRow: () => {},
          });
        } else {
          const cVal = Number(m.costUsd || 0);
          const isMonthUnpriced =
            mCalls > 0 && Number(m.unpricedCalls || 0) >= mCalls && !(cVal > 0);
          patchText(
            col.costText,
            isMonthUnpriced ? '—' : cVal >= 10 ? `$${Math.round(cVal)}` : `$${cVal.toFixed(2)}`
          );
          patchText(col.tokText, formatTokensPrecise(mTot));

          const totalHeightPct = Math.max(8, Math.min(100, (mTot / maxMonthTokens) * 100));
          patchStyleVar(col.stackWrap, '--bar-h', `${totalHeightPct.toFixed(1)}%`);

          const monthModels = monthsMergedModels[i] || [];
          const barPartitioned = partitionModelSegments(monthModels, modelColorMap, {
            maxMain: 5,
            minSharePct: 1.5,
          });
          // 垂直柱状图底端放主力模型、顶端叠放小占比及「其他」，视觉重心稳定
          const verticalSegments =
            barPartitioned.length > 0
              ? [...barPartitioned].reverse()
              : [{ key: '__month_fallback__', pct: 100, color: 'var(--accent-primary)' }];

          patchKeyedList(col.stackWrap, verticalSegments, {
            keyFn: (seg) => seg.key,
            sigFn: (seg) => `${seg.key}:${seg.pct.toFixed(2)}:${seg.color}`,
            createRow: createMonthModelSegment,
            updateRow: (segRefs, seg) => {
              patchStyleVar(segRefs.segEl, '--seg-h', `${seg.pct.toFixed(2)}%`);
              patchStyleVar(segRefs.segEl, '--seg-color', seg.color);
            },
          });

          col.colState.monthRange = {
            startMs: new Date(monthlyYear, i, 1, 0, 0, 0, 0).getTime(),
            endMs: new Date(monthlyYear, i + 1, 0, 23, 59, 59, 999).getTime(),
          };
          col.colState.hoverPayload = {
            title: t('cons.monthFullLabel', { year: monthlyYear, m: i + 1 }),
            calls: mCalls,
            totalTokens: mTot,
            costText: formatUsd(isMonthUnpriced ? null : cVal, {
              precise: cVal > 0 && cVal < 0.1,
            }),
            inputTokens: m.inputTokens,
            cacheReadTokens: m.cacheReadTokens,
            thinkingTokens: m.thinkingTokens,
            responseTokens: m.responseTokens,
            outputTokens: m.outputTokens,
            segments: barPartitioned,
          };
        }
      }

      if (monthlyRestoreBarEl) {
        const hiddenItems = [];
        if (!mShowHeader) hiddenItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
        if (mShowHeader && !mShowTitle) hiddenItems.push({ key: 'showTitle', label: t('settings.str.subTitle') });
        if (mShowHeader && !mShowYearBadge) hiddenItems.push({ key: 'showYearBadge', label: t('settings.str.consMonthlyYear') });
        if (mShowHeader && !mShowHint) hiddenItems.push({ key: 'showHint', label: t('settings.str.consHoverHint') });
        if (!mShowTopCost) hiddenItems.push({ key: 'showTopCost', label: t('settings.str.consMonthlyTopCost') });
        if (!mShowBottomTokens) hiddenItems.push({ key: 'showBottomTokens', label: t('settings.str.consMonthlyBottomTokens') });
        syncCanvasSubRestoreBar(monthlyRestoreBarEl, hiddenItems, onRestoreMonthlySubElement);
      }
    }

    if (activeHoverTargetEl && activeHoverTargetEl.isConnected === false) {
      hideBreakdownPopover();
    }

  }
  function refreshLocale() {
    patchText(sourcesTitleSpan, t('cons.clientSources'));
    patchText(sourcesHoverHint, t('cons.hoverModelsHint'));
    patchText(monthlyTitleSpan, t('cons.monthlyTitle'));
    patchText(monthlyHoverHint, t('cons.hoverModelsHint'));
    for (let i = 0; i < 12; i++) {
      patchText(monthlyCols[i].monthLabel, t('cons.monthLabel', { m: i + 1 }));
    }
  }
  return { sourcesPanel, monthlyPanel, breakdownPopoverEl, hideBreakdownPopover, render, refreshLocale, destroy: hideBreakdownPopover, conversationRows: { createTopConversationRow, updateTopConversationRow } };
}
