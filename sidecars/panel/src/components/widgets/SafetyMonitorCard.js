/**
 * @fileoverview Standalone native-styled Safety Monitor panel for `ConsumptionView` (`SafetyMonitorCard.js`).
 * Reuses `ConsumptionView`'s `.cons-unified-matrix` (3 KPI top row + 3 dot-coded breakdown bottom row)
 * and bottom `.progress-track.cons-seg-bar` so it aligns pixel-for-pixel with sibling cards in both Classic and Modern UI.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import { formatPctNumber, formatTokens, getEffectiveTokenUnitSig } from '../../core/formatters.js';
import { scaleBucketsExact } from '../../../shared/telemetry-display-rules.mjs';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import {
  bindCanvasSubEditable,
  syncCanvasSubRestoreBar,
} from '../../registries/consumptionRegistry.js';

const FLASH_LITE_5H_CAP_REF = 4400;
const DEFAULT_RETENTION_DAYS = 7;

const RANGE_KEY_TO_I18N = Object.freeze({
  cycle: 'cons.rangeCycle',
  today: 'cons.rangeToday',
  '24h': 'cons.range24h',
  '7d': 'cons.range7d',
  '14d': 'cons.range14d',
  '30d': 'cons.range30d',
  all: 'cons.rangeAll',
  custom: 'cons.rangeCustom',
});

/**
 * 解析当前最高优先级的后台安全审查告警类型。
 *
 * @param {object|null|undefined} alerts
 * @returns {'fallback429'|'heavyBurst'|'nearLimit'|''}
 */
export function resolveSafetyMonitorAlert(alerts) {
  if (!alerts || typeof alerts !== 'object') return '';
  if (alerts.has429Fallback) return 'fallback429';
  if (alerts.hasHeavyBurst) return 'heavyBurst';
  if (alerts.nearFlashLiteLimit) return 'nearLimit';
  return '';
}

function formatSafetyBlockedDuration(rawMs) {
  const ms = Math.max(0, Number(rawMs) || 0);
  if (ms === 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${Number(totalSec.toFixed(1))}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

function getSafetyWindowCalls(win) {
  if (!win || typeof win !== 'object') return 0;
  return Math.max(0, Number(win.flashLiteCalls) || 0) + Math.max(0, Number(win.heavyCalls) || 0);
}

/**
 * 解析当前待展示的安全审查窗口对象：
 * 优先使用与「消耗统计」时间范围严格对齐的 `safetyRange`，独立调用时平滑回退到 `window5h` / `window24h`。
 */
function resolveActiveSafetyWindow({ safetyMonitor, safetyRange, rangeKey }) {
  if (safetyRange && typeof safetyRange === 'object') {
    return { win: safetyRange, fallbackWinKey: '' };
  }
  if (!safetyMonitor || typeof safetyMonitor !== 'object') {
    return { win: {}, fallbackWinKey: '' };
  }
  if (rangeKey === '24h' && safetyMonitor.window24h) {
    return { win: safetyMonitor.window24h, fallbackWinKey: '24h' };
  }
  if (
    (rangeKey === '7d' || rangeKey === '14d' || rangeKey === '30d' || rangeKey === 'all') &&
    safetyMonitor.window7d
  ) {
    return { win: safetyMonitor.window7d, fallbackWinKey: '7d' };
  }
  const c5h = getSafetyWindowCalls(safetyMonitor.window5h);
  const c24h = getSafetyWindowCalls(safetyMonitor.window24h);
  if (c5h === 0 && c24h > 0) {
    return { win: safetyMonitor.window24h || {}, fallbackWinKey: '24h' };
  }
  return { win: safetyMonitor.window5h || {}, fallbackWinKey: '5h' };
}

function resolveScopeBadgeText({
  rangeKey,
  rangeLabel,
  dateSpan,
  fallbackWinKey,
  isRetentionCapped,
  retentionDays,
}) {
  let base = '';
  if (rangeKey === 'custom' && dateSpan) {
    base = dateSpan;
  } else if (rangeKey && RANGE_KEY_TO_I18N[rangeKey]) {
    base = t(RANGE_KEY_TO_I18N[rangeKey]);
  } else if (rangeLabel) {
    base = String(rangeLabel);
  } else if (dateSpan) {
    base = String(dateSpan);
  } else if (fallbackWinKey) {
    base = fallbackWinKey;
  }

  if (isRetentionCapped) {
    const capText = t('safety.scopeRetentionCap', { days: retentionDays });
    return base ? `${base} · ${capText}` : capText;
  }
  return base;
}

function buildSafetyCardSignature({
  enabled,
  safetyMonitor,
  safetyRange,
  rangeKey,
  rangeLabel,
  dateSpan,
}) {
  const locale = getEffectiveLocale();
  if (!enabled) return `${locale}|off`;
  const { win, fallbackWinKey } = resolveActiveSafetyWindow({
    safetyMonitor,
    safetyRange,
    rangeKey,
  });
  const w5 = safetyMonitor?.window5h || {};
  const al = safetyMonitor?.alerts || {};
  return [
    locale,
    getEffectiveTokenUnitSig(locale),
    'on',
    rangeKey || '',
    rangeLabel || '',
    dateSpan || '',
    fallbackWinKey,
    win.rangeKey || '',
    win.isRetentionCapped ? 1 : 0,
    win.retentionDays || safetyMonitor?.retentionDays || DEFAULT_RETENTION_DAYS,
    win.totalStreamGen || 0,
    win.hiddenStreamGen || 0,
    win.flashLiteCalls || 0,
    win.heavyCalls || 0,
    win.blockedMs || 0,
    win.rateLimit429Count || 0,
    win.fallbackCount || 0,
    win.estInputTokensLower || 0,
    win.estInputTokensUpper || 0,
    w5.flashLiteCalls || 0,
    w5.rateLimit429Count || 0,
    w5.fallbackCount || 0,
    al.has429Fallback ? 1 : 0,
    al.hasHeavyBurst ? 1 : 0,
    al.nearFlashLiteLimit ? 1 : 0,
  ].join('|');
}

export const SafetyMonitorCard = defineComponent({
  name: 'SafetyMonitorCard',
  setup({ props, onCleanup }) {
    const previewEditable = Boolean(props?.previewEditable);
    const onClickSubElement =
      typeof props?.onClickSubElement === 'function' ? props.onClickSubElement : null;
    const onRestoreSubElement =
      typeof props?.onRestoreSubElement === 'function' ? props.onRestoreSubElement : null;
    let latestState = {
      enabled: false,
      safetyMonitor: null,
      safetyRange: null,
      rangeKey: '',
      rangeLabel: '',
      dateSpan: '',
      config: null,
    };
    let lastSig = '';

    // 1. Header: title + interactive help popover + semantic alert tag + followed range scope
    const titleEl = h('span', { text: t('safety.cardTitle') });
    const helpPopMainEl = h('p', { className: 'safety-help-pop-text' });
    const helpPopCapEl = h('p', { className: 'safety-help-pop-meta text-mono' });
    const helpPopStatusEl = h('p', { className: 'safety-help-pop-meta text-mono' });
    const helpPopRetentionEl = h('p', { className: 'safety-help-pop-meta', hidden: true });
    helpPopRetentionEl.hidden = true;
    const helpPopoverEl = h(
      'div',
      {
        className: 'safety-help-popover',
        role: 'tooltip',
        hidden: true,
      },
      [helpPopMainEl, helpPopCapEl, helpPopStatusEl, helpPopRetentionEl]
    );
    helpPopoverEl.hidden = true;

    let helpPopOpen = false;
    let helpPopCloseTimer = null;

    const cancelHelpPopClose = () => {
      if (helpPopCloseTimer) {
        clearTimeout(helpPopCloseTimer);
        helpPopCloseTimer = null;
      }
    };

    const setHelpPopOpen = (open) => {
      const next = Boolean(open);
      helpPopOpen = next;
      helpPopoverEl.hidden = !next;
      patchAttr(helpPopoverEl, 'hidden', !next);
      patchAttr(helpBtnEl, 'aria-expanded', next ? 'true' : 'false');
      patchClasses(helpBtnEl, { 'is-open': next });
    };

    const openHelpPop = () => {
      if (previewEditable) return;
      cancelHelpPopClose();
      if (!helpPopOpen) setHelpPopOpen(true);
    };

    const scheduleHelpPopClose = () => {
      cancelHelpPopClose();
      helpPopCloseTimer = setTimeout(() => {
        helpPopCloseTimer = null;
        setHelpPopOpen(false);
      }, 130);
    };

    const helpBtnEl = h(
      'button',
      {
        type: 'button',
        className: 'safety-help-btn',
        'aria-label': t('safety.disclaimer'),
        'aria-haspopup': 'true',
        'aria-expanded': 'false',
        onMouseenter: openHelpPop,
        onMouseleave: scheduleHelpPopClose,
        onFocus: openHelpPop,
        onBlur: scheduleHelpPopClose,
        onClick: (ev) => {
          ev?.stopPropagation?.();
          if (previewEditable && onClickSubElement) {
            setHelpPopOpen(false);
            onClickSubElement('title', titleEl, {});
            return;
          }
          cancelHelpPopClose();
          setHelpPopOpen(!helpPopOpen);
        },
        onKeydown: (ev) => {
          if (ev?.key === 'Escape' && helpPopOpen) {
            ev.stopPropagation?.();
            cancelHelpPopClose();
            setHelpPopOpen(false);
          }
        },
      },
      [createSvgIcon('help-circle', { size: 13 })]
    );

    helpPopoverEl.addEventListener?.('mouseenter', openHelpPop);
    helpPopoverEl.addEventListener?.('mouseleave', scheduleHelpPopClose);

    const handleDocPointerDown = (ev) => {
      if (!helpPopOpen) return;
      const target = ev?.target;
      if (target && (helpBtnEl.contains?.(target) || helpPopoverEl.contains?.(target))) {
        return;
      }
      cancelHelpPopClose();
      setHelpPopOpen(false);
    };
    const handleDocKeydown = (ev) => {
      if (ev?.key === 'Escape' && helpPopOpen) {
        cancelHelpPopClose();
        setHelpPopOpen(false);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener?.('pointerdown', handleDocPointerDown, true);
      document.addEventListener?.('keydown', handleDocKeydown);
    }
    onCleanup?.(() => {
      cancelHelpPopClose();
      helpPopoverEl.removeEventListener?.('mouseenter', openHelpPop);
      helpPopoverEl.removeEventListener?.('mouseleave', scheduleHelpPopClose);
      if (typeof document !== 'undefined') {
        document.removeEventListener?.('pointerdown', handleDocPointerDown, true);
        document.removeEventListener?.('keydown', handleDocKeydown);
      }
    });

    const alertTagEl = h('span', { className: 'status-tag', hidden: true });
    alertTagEl.hidden = true;
    const scopeBadgeEl = h('span', { className: 'safety-scope-badge text-mono' });

    // 2. Native ConsumptionView 3+3 metric matrix (uniform typography, zero duplication, zero nested boxes)
    const shareLabelEl = h('span', { className: 'text-muted cons-matrix-text' });
    const sharePctEl = h('strong', { className: 'cons-hero-num text-mono', text: '0%' });
    const shareCallsEl = h('span', { className: 'text-muted text-mono cons-matrix-text' });

    const estLabelEl = h('span', { className: 'text-muted cons-matrix-text' });
    const estValEl = h('strong', { className: 'cons-hero-num text-mono', text: '--' });

    const blockedLabelEl = h('span', { className: 'text-muted cons-matrix-text' });
    const blockedValEl = h('strong', { className: 'cons-hero-num text-mono', text: '0s' });

    const normalLabelEl = h('span');
    const normalValEl = h('strong', { className: 'cons-hero-num text-mono', text: '0' });
    const normalPctEl = h('span', { className: 'text-muted text-mono cons-matrix-text' });

    const flashLabelEl = h('span');
    const flashValEl = h('strong', { className: 'cons-hero-num text-mono', text: '0' });
    const flashPctEl = h('span', { className: 'text-muted text-mono cons-matrix-text' });

    const heavyLabelEl = h('span');
    const heavyValEl = h('strong', { className: 'cons-hero-num text-mono', text: '0' });
    const heavyPctEl = h('span', { className: 'text-muted text-mono cons-matrix-text' });

    const matrixBottomRowEl = h('div', { className: 'cons-split-3 cons-matrix-bottom' }, [
      h('div', { className: 'cons-col' }, [
        h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
          h('span', { className: 'dot-swatch safety-dot-normal' }),
          normalLabelEl,
        ]),
        h('div', { className: 'cons-baseline' }, [normalValEl, normalPctEl]),
      ]),
      h('div', { className: 'cons-col is-bordered-col' }, [
        h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
          h('span', { className: 'dot-swatch safety-dot-precheck' }),
          flashLabelEl,
        ]),
        h('div', { className: 'cons-baseline' }, [flashValEl, flashPctEl]),
      ]),
      h('div', { className: 'cons-col is-bordered-col' }, [
        h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
          h('span', { className: 'dot-swatch safety-dot-heavy' }),
          heavyLabelEl,
        ]),
        h('div', { className: 'cons-baseline' }, [heavyValEl, heavyPctEl]),
      ]),
    ]);

    const matrixEl = h('div', { className: 'cons-box cons-unified-matrix' }, [
      h('div', { className: 'cons-split-3' }, [
        h('div', { className: 'cons-col' }, [
          shareLabelEl,
          h('div', { className: 'cons-baseline' }, [sharePctEl, shareCallsEl]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          estLabelEl,
          h('div', { className: 'cons-baseline' }, [estValEl]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          blockedLabelEl,
          h('div', { className: 'cons-baseline' }, [blockedValEl]),
        ]),
      ]),
      matrixBottomRowEl,
    ]);

    // 3. Bottom anchor bar (matching FourSegmentBar in overviewPanel)
    const segVisibleEl = h('div', { className: 'progress-seg safety-seg-normal' });
    const segFlashEl = h('div', { className: 'progress-seg safety-seg-precheck' });
    const segHeavyEl = h('div', { className: 'progress-seg safety-seg-heavy' });
    const shareBarEl = h(
      'div',
      { className: 'progress-track cons-seg-bar', hidden: true },
      [segVisibleEl, segFlashEl, segHeavyEl]
    );
    shareBarEl.hidden = true;

    const emptyEl = h('div', { className: 'safety-empty-state', hidden: true });
    emptyEl.hidden = true;

    const headerEl = h('div', { className: 'panel-header safety-monitor-head' }, [
      h('span', { className: 'panel-title safety-monitor-title' }, [
        titleEl,
        helpBtnEl,
        alertTagEl,
      ]),
      scopeBadgeEl,
    ]);
    const restoreBarEl = previewEditable
      ? h('div', { className: 'canvas-sub-restore-bar', hidden: true })
      : null;

    if (previewEditable && onClickSubElement) {
      const bind = (el, key) =>
        bindCanvasSubEditable(el, key, { previewEditable: true, onClickSubElement });
      bind(titleEl, 'title');
      bind(alertTagEl, 'alertBanner');
      bind(scopeBadgeEl, 'rangeBadge');
      bind(matrixBottomRowEl, 'bottomRow');
      bind(shareBarEl, 'segBar');
    }

    const rootEl = h(
      'section',
      { className: 'panel safety-monitor-panel', hidden: true },
      [
        headerEl,
        helpPopoverEl,
        matrixEl,
        shareBarEl,
        emptyEl,
        ...(restoreBarEl ? [restoreBarEl] : []),
      ]
    );
    rootEl.hidden = true;

    function render() {
      const { enabled, safetyMonitor, safetyRange, rangeKey, rangeLabel, dateSpan, config } =
        latestState;
      const cfg = config && typeof config === 'object' ? config : {};
      const showHeader = cfg.showHeader !== false;
      const showTitle = cfg.showTitle !== false;
      const showRangeBadge = cfg.showRangeBadge !== false;
      const showAlertBanner = cfg.showAlertBanner !== false;
      const showBottomRow = cfg.showBottomRow !== false;
      const showSegBar = cfg.showSegBar !== false;
      const cfgSig = `${showHeader ? 1 : 0}${showTitle ? 1 : 0}${showRangeBadge ? 1 : 0}${showAlertBanner ? 1 : 0}${showBottomRow ? 1 : 0}${showSegBar ? 1 : 0}`;
      const sig = `${buildSafetyCardSignature({
        enabled,
        safetyMonitor,
        safetyRange,
        rangeKey,
        rangeLabel,
        dateSpan,
      })}|${cfgSig}`;
      if (sig === lastSig) return;
      lastSig = sig;

      const shouldShow = enabled === true;
      rootEl.hidden = !shouldShow;
      patchAttr(rootEl, 'hidden', !shouldShow);
      if (!shouldShow) {
        if (helpPopOpen) setHelpPopOpen(false);
        return;
      }

      patchAttr(headerEl, 'hidden', !showHeader);
      patchClasses(rootEl, { 'is-headerless': !showHeader });
      patchAttr(titleEl, 'hidden', !showTitle);
      patchAttr(helpBtnEl, 'hidden', !showTitle);
      patchAttr(scopeBadgeEl, 'hidden', !showRangeBadge);
      patchAttr(matrixBottomRowEl, 'hidden', !showBottomRow);

      if (restoreBarEl) {
        const hiddenItems = [];
        if (!showHeader) hiddenItems.push({ key: 'showHeader', label: t('settings.str.subHeaderBar') });
        if (showHeader && !showTitle) hiddenItems.push({ key: 'showTitle', label: t('settings.str.subTitle') });
        if (showHeader && !showRangeBadge) hiddenItems.push({ key: 'showRangeBadge', label: t('settings.str.consRangeBadge') });
        if (showHeader && !showAlertBanner) hiddenItems.push({ key: 'showAlertBanner', label: t('settings.str.consSafetyAlert') });
        if (!showBottomRow) hiddenItems.push({ key: 'showBottomRow', label: t('settings.str.consSafetyBottomRow') });
        if (!showSegBar) hiddenItems.push({ key: 'showSegBar', label: t('settings.str.consSegBar') });
        syncCanvasSubRestoreBar(restoreBarEl, hiddenItems, onRestoreSubElement);
      }

      const { win: activeWin, fallbackWinKey } = resolveActiveSafetyWindow({
        safetyMonitor,
        safetyRange,
        rangeKey,
      });
      const alertKind = resolveSafetyMonitorAlert(safetyMonitor?.alerts);
      const retentionDays = Math.max(
        1,
        Number(activeWin.retentionDays || safetyMonitor?.retentionDays) || DEFAULT_RETENTION_DAYS
      );
      const isRetentionCapped = Boolean(activeWin.isRetentionCapped);

      patchText(titleEl, t('safety.cardTitle'));
      const disclaimerText = t('safety.disclaimer');
      patchAttr(helpBtnEl, 'aria-label', disclaimerText);
      patchText(helpPopMainEl, disclaimerText);

      const scopeText = resolveScopeBadgeText({
        rangeKey: rangeKey || activeWin.rangeKey || '',
        rangeLabel,
        dateSpan,
        fallbackWinKey,
        isRetentionCapped,
        retentionDays,
      });
      patchText(scopeBadgeEl, scopeText);

      const flCalls = Math.max(0, Number(activeWin.flashLiteCalls) || 0);
      const heavyCalls = Math.max(0, Number(activeWin.heavyCalls) || 0);
      const totalStream = Math.max(0, Number(activeWin.totalStreamGen) || 0);
      const hiddenStream = Math.max(0, Number(activeWin.hiddenStreamGen) || 0);
      const totalMonitorCalls = flCalls + heavyCalls;
      const effHidden = hiddenStream > 0 ? hiddenStream : totalMonitorCalls;
      const effTotal = Math.max(totalStream, effHidden, totalMonitorCalls);
      const normalCalls = Math.max(0, effTotal - totalMonitorCalls);
      const hiddenPctNum = effTotal > 0 ? (effHidden / effTotal) * 100 : 0;

      const lowTok = Math.max(0, Number(activeWin.estInputTokensLower) || 0);
      const highTok = Math.max(0, Number(activeWin.estInputTokensUpper) || 0);
      const r429 = Math.max(0, Number(activeWin.rateLimit429Count) || 0);
      const fb = Math.max(0, Number(activeWin.fallbackCount) || 0);
      const blockedStr = formatSafetyBlockedDuration(activeWin.blockedMs);
      const fl5h = Math.max(0, Number(safetyMonitor?.window5h?.flashLiteCalls) || 0);
      const hasLive429 =
        r429 > 0 || Math.max(0, Number(safetyMonitor?.window5h?.rateLimit429Count) || 0) > 0;

      patchText(
        helpPopCapEl,
        t('safety.legendPrecheckTip', {
          used: fl5h || flCalls,
          cap: FLASH_LITE_5H_CAP_REF.toLocaleString('en-US'),
        })
      );
      patchText(helpPopStatusEl, t('safety.helpStatusMeta', { r429, fb }));
      helpPopRetentionEl.hidden = !isRetentionCapped;
      patchAttr(helpPopRetentionEl, 'hidden', !isRetentionCapped);
      if (isRetentionCapped) {
        patchText(helpPopRetentionEl, t('safety.scopeRetentionCapTip', { days: retentionDays }));
      }

      // Header tag fires only on genuine 429 throttling, heavy bursts, or 5h cap warnings
      const isTrue429Alert = alertKind === 'fallback429' && hasLive429;
      const badgeText = isTrue429Alert
        ? t('safety.alert429Badge')
        : alertKind === 'heavyBurst'
          ? t('safety.alertBurstBadge')
          : alertKind === 'nearLimit'
            ? t('safety.alertLimitBadge')
            : '';
      const showAlertTag = showAlertBanner && Boolean(badgeText);
      alertTagEl.hidden = !showAlertTag;
      patchAttr(alertTagEl, 'hidden', !showAlertTag);
      patchText(alertTagEl, badgeText);
      patchClasses(alertTagEl, {
        'state-danger': isTrue429Alert,
        'state-warn': alertKind === 'heavyBurst' || alertKind === 'nearLimit',
      });

      const hasAnyActivity = totalMonitorCalls > 0 || r429 > 0 || fb > 0;
      patchClasses(rootEl, { 'is-empty': !hasAnyActivity });
      matrixEl.hidden = !hasAnyActivity;
      patchAttr(matrixEl, 'hidden', !hasAnyActivity);
      emptyEl.hidden = hasAnyActivity;
      patchAttr(emptyEl, 'hidden', hasAnyActivity);

      if (!hasAnyActivity) {
        shareBarEl.hidden = true;
        patchAttr(shareBarEl, 'hidden', true);
        patchText(
          emptyEl,
          isRetentionCapped
            ? t('safety.emptyWindowCapped', { days: retentionDays })
            : t('safety.emptyWindow')
        );
        return;
      }

      // Row 1: 3 summary KPIs
      patchText(shareLabelEl, t('safety.metricShareTitle'));
      patchText(
        sharePctEl,
        totalStream > 0 ? `${formatPctNumber(hiddenPctNum)}%` : `${effHidden}`
      );
      patchText(shareCallsEl, totalStream > 0 ? t('cons.callsCount', { calls: effHidden }) : '');

      patchText(estLabelEl, t('safety.metricEstTokens'));
      patchText(
        estValEl,
        highTok > 0 ? `~${formatTokens(lowTok)}–${formatTokens(highTok)}` : '--'
      );

      patchText(blockedLabelEl, t('safety.metricBlocked'));
      patchText(blockedValEl, blockedStr);

      // Row 2: 3 mutually-exclusive request buckets matching bottom bar 1-to-1
      let normalPct = 0;
      let flashPct = 0;
      let heavyPct = 0;
      if (effTotal > 0) {
        const scaled = scaleBucketsExact(
          { normal: normalCalls, flash: flCalls, heavy: heavyCalls },
          ['normal', 'flash', 'heavy'],
          1000
        );
        normalPct = +(scaled.normal / 10).toFixed(1);
        flashPct = +(scaled.flash / 10).toFixed(1);
        heavyPct = +(scaled.heavy / 10).toFixed(1);
      }

      patchText(normalLabelEl, t('safety.legendNormal'));
      patchText(normalValEl, String(normalCalls));
      patchText(normalPctEl, effTotal > 0 ? `${normalPct}%` : '');

      patchText(flashLabelEl, t('safety.legendPrecheck'));
      patchText(flashValEl, String(flCalls));
      patchText(flashPctEl, effTotal > 0 ? `${flashPct}%` : '');

      patchText(heavyLabelEl, t('safety.legendHeavy'));
      patchText(heavyValEl, String(heavyCalls));
      patchText(heavyPctEl, effTotal > 0 ? `${heavyPct}%` : '');

      // Bottom bar
      const hasBar = showSegBar && effTotal > 0 && totalMonitorCalls > 0;
      shareBarEl.hidden = !hasBar;
      patchAttr(shareBarEl, 'hidden', !hasBar);
      if (hasBar) {
        const visW = Math.max(0, (normalCalls / effTotal) * 100);
        const flW = Math.max(0, (flCalls / effTotal) * 100);
        const hvW = Math.max(0, 100 - visW - flW);
        patchStyleVar(segVisibleEl, '--seg-w', `${+visW.toFixed(2)}%`);
        patchStyleVar(segFlashEl, '--seg-w', `${+flW.toFixed(2)}%`);
        patchStyleVar(segHeavyEl, '--seg-w', `${+hvW.toFixed(2)}%`);
      }
    }

    function update({
      enabled = true,
      safetyMonitor = null,
      safetyRange = null,
      rangeKey = '',
      rangeLabel = '',
      dateSpan = '',
      config = null,
    } = {}) {
      latestState = {
        enabled: enabled !== false,
        safetyMonitor: safetyMonitor || null,
        safetyRange: safetyRange || null,
        rangeKey: String(rangeKey || ''),
        rangeLabel: String(rangeLabel || ''),
        dateSpan: String(dateSpan || ''),
        config: config || null,
      };
      render();
    }

    function refreshLabels() {
      lastSig = '';
      render();
    }

    return {
      el: rootEl,
      refs: {
        update,
        refreshLabels,
        alertTagEl,
        scopeBadgeEl,
        helpBtnEl,
        helpPopoverEl,
        shareBarEl,
      },
    };
  },
});
