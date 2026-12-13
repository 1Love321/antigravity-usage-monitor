/**
 * @fileoverview 本地三端会话管理卡片组件 (`SessionManagerCard.js`)。
 *
 * Usage Monitor 原生风格：
 * - 100% 视口自适应全高列表，支持本机 Desktop / CLI / 旧版 IDE 三端会话筛选、搜索、多维度排行与批量清理；
 * - 支持单击勾选与 Shift 区间连选；
 * - 零原生 checkbox / `<select>` / `window.confirm`：全部采用 `.select-checkbox`、`CustomSelect`、
 *   `SegmentedControl`、`ToggleSwitch`、`SearchInput`、`CustomScrollbar`、`ActionMenu` 与内联危险确认抽屉。
 */

import { createSessionManagerController, normalizeSessionSortKey as normalizeSortKey, sessionItemKey } from '../../features/sessions/sessionManagerController.js';
import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { formatCompactBytes, formatCompactDateTime, formatTokensPrecise, formatUsd } from '../../core/formatters.js';
import { getDefaultCtxInspectorAgentId } from '../../domain/telemetrySelectors.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { searchLocalSessionsAction } from '../../store/sessionActions.js';
import { captureEndpointContext, selectConversation } from '../../store/telemetryActions.js';
import { telemetryStore } from '../../store/telemetryState.js';
import { uiStore } from '../../store/uiStore.js';

export { formatCompactBytes };
import { t } from '../../i18n/index.js';
import { ActionMenu } from '../ui/ActionMenu.js';
import { createSessionVirtualList } from '../ui/SessionVirtualList.js';
import { CustomScrollbar } from '../ui/CustomScrollbar.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { createSearchInput } from '../ui/SearchInput.js';
import { SegmentedControl } from '../ui/SegmentedControl.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';

const SMGR_EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SMGR_LARGE_SESSION_BYTES = 50 * 1024 * 1024;
const SMGR_FTS_DEBOUNCE_MS = 200;
const SMGR_FTS_MIN_QUERY_LEN = 2;
const SMGR_FTS_RESULT_LIMIT = 50;
const SMGR_ROW_PITCH_DEFAULT = 78;
const SMGR_ROW_PITCH_FTS_EXCERPT = 96;

function mapSmgrSourceFilterToApiSource(sourceFilter) {
  if (sourceFilter === 'desktop') return 'app';
  if (sourceFilter === 'cli') return 'cli';
  if (sourceFilter === 'ide_legacy') return 'ide';
  return 'all';
}

function mapFtsAppSourceToClientId(appSource) {
  const s = String(appSource || '').toLowerCase();
  if (s === 'cli') return 'cli';
  if (s === 'ide') return 'ide_legacy';
  return 'desktop';
}

function buildHighlightedSnippetNodes(snippet, matchRanges) {
  const text = String(snippet || '');
  if (!text) return [];
  const ranges = Array.isArray(matchRanges) ? matchRanges : [];
  if (ranges.length === 0) return [text];
  const nodes = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, Math.min(text.length, Number(range?.start || 0)));
    const end = Math.max(start, Math.min(text.length, Number(range?.end || 0)));
    if (end <= start) continue;
    if (start > cursor) {
      nodes.push(text.slice(cursor, start));
    }
    nodes.push(h('mark', { className: 'smgr-fts-mark', text: text.slice(start, end) }));
    cursor = end;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes.length > 0 ? nodes : [text];
}

function getFtsMatchBadgeLabel(item) {
  const kind = String(item?.matchedIn || 'prompt');
  if (kind === 'prompt') {
    if (item?.matchedStepIndex !== null && item?.matchedStepIndex !== undefined && Number.isInteger(Number(item.matchedStepIndex))) {
      return t('settings.smgr.ftsMatchPromptStep', { step: item.matchedStepIndex });
    }
    return t('settings.smgr.ftsMatchPrompt');
  }
  if (kind === 'artifact') return t('settings.smgr.ftsMatchArtifact');
  if (kind === 'workspace') return t('settings.smgr.ftsMatchWorkspace');
  return t('settings.smgr.ftsMatchTitle');
}

function buildSessionSizeTooltip(session) {
  const totalBytes = Math.max(0, Number(session?.sizeBytes || 0));
  const totalLine = t('settings.smgr.sizeTooltipTotal', {
    size: (session?.sizeTruncated ? '≥ ' : '') + formatCompactBytes(totalBytes),
  });
  const dbBytes = Math.max(0, Number(session?.dbSizeBytes || 0));
  const brainBytes = Math.max(0, Number(session?.brainSizeBytes || 0));
  const subBytes = Math.max(0, Number(session?.subagentSizeBytes || 0));
  const parts = [];
  if (dbBytes > 0) parts.push(t('settings.smgr.sizePartDb', { size: formatCompactBytes(dbBytes) }));
  if (brainBytes > 0) parts.push(t('settings.smgr.sizePartBrain', { size: formatCompactBytes(brainBytes) }));
  if (subBytes > 0) parts.push(t('settings.smgr.sizePartSubagents', { size: formatCompactBytes(subBytes) }));
  if (parts.length >= 2 || (parts.length === 1 && (brainBytes > 0 || subBytes > 0))) {
    return `${totalLine}\n${parts.join(' · ')}`;
  }
  return totalLine;
}

function getClientDisplayName(clientId) {
  if (clientId === 'cli') return t('settings.smgr.sourceCli');
  if (clientId === 'ide_legacy') return t('settings.smgr.sourceIde');
  return t('settings.smgr.sourceDesktop');
}

function getSessionDeleteBlockedTip(session) {
  if (!session || session.canDelete) return '';
  const reason = String(session.deleteBlockedReason || '').trim();
  if (reason === 'session_running') return t('settings.smgr.deleteSessionRunningTip');
  if (reason === 'index_only_online') return t('settings.smgr.deleteIndexOnlyOnlineTip');
  if (reason === 'ledger_only') return t('settings.smgr.deleteLedgerOnlyTip');
  if (reason === 'process_check_failed') return t('settings.smgr.guardCheckFailed');
  return t('settings.smgr.deleteRunningTip');
}

function doesRowShowFtsExcerpt(session, ftsHit) {
  if (!ftsHit) return false;
  const kind = String(ftsHit.matchedIn || 'prompt');
  if (kind !== 'title') return true;
  const displayTitle = String(session?.title || session?.sessionId || '').trim();
  const snippet = String(ftsHit.snippet || '').trim();
  return Boolean(snippet && snippet !== displayTitle);
}

function buildLedgerOnlySessionFromHit(hit) {
  const clientId = mapFtsAppSourceToClientId(hit?.appSource);
  const wsPath = String(hit?.workspacePath || '').trim();
  const wsName = wsPath ? wsPath.split(/[\\/]/).filter(Boolean).pop() || wsPath : '';
  return {
    clientId,
    sessionId: hit.cascadeId,
    cascadeId: hit.cascadeId,
    title: hit.title || hit.cascadeId,
    preview: '',
    workspaceName: wsName,
    workspacePath: wsPath,
    lastModifiedMs: Number(hit?.updatedAtMs || 0),
    sizeBytes: 0,
    indexOnly: false,
    ledgerOnly: true,
    canDelete: false,
    deleteBlockedReason: 'ledger_only',
    telemetry: null,
  };
}

function getSortOptions() {
  return [
    { value: 'time_desc', label: t('settings.smgr.sortTimeDesc') },
    { value: 'time_asc', label: t('settings.smgr.sortTimeAsc') },
    { value: 'size_desc', label: t('settings.smgr.sortSizeDesc') },
    { value: 'cost_desc', label: t('settings.smgr.sortCostDesc') },
    { value: 'tokens_desc', label: t('settings.smgr.sortTokensDesc') },
  ];
}

function compareSessionsBySort(a, b, sortBy) {
  const timeTieBreak = () =>
    (Number(b?.lastModifiedMs || 0) - Number(a?.lastModifiedMs || 0)) ||
    String(a?.sessionId || '').localeCompare(String(b?.sessionId || ''));

  switch (sortBy) {
    case 'time_asc':
      return (
        (Number(a?.lastModifiedMs || 0) - Number(b?.lastModifiedMs || 0)) ||
        String(a?.sessionId || '').localeCompare(String(b?.sessionId || ''))
      );
    case 'size_desc':
      return (Number(b?.sizeBytes || 0) - Number(a?.sizeBytes || 0)) || timeTieBreak();
    case 'cost_desc':
      return (
        (Number(b?.telemetry?.costUsd || 0) - Number(a?.telemetry?.costUsd || 0)) ||
        (Number(b?.telemetry?.totalTokens || 0) - Number(a?.telemetry?.totalTokens || 0)) ||
        timeTieBreak()
      );
    case 'tokens_desc':
      return (
        (Number(b?.telemetry?.totalTokens || 0) - Number(a?.telemetry?.totalTokens || 0)) ||
        (Number(b?.telemetry?.costUsd || 0) - Number(a?.telemetry?.costUsd || 0)) ||
        timeTieBreak()
      );
    case 'time_desc':
    default:
      return timeTieBreak();
  }
}

export const SessionManagerCard = defineComponent({
  name: 'SessionManagerCard',
  setup({ getProps, onCleanup }) {
    const controller = createSessionManagerController({
      getProps,
      ui: {
        renderConfirmBox, renderList, renderResultBanner, rebuildTopMoreMenu,
        refreshScroll: () => listScrollbar.refresh(),
        syncLoading: () => {
          patchAttr(refreshBtn, 'disabled', state.isLoading);
          patchAttr(listEl, 'aria-busy', state.isLoading ? 'true' : 'false');
        },
        refreshPreview: () => {
          syncSourceSegments();
          renderList();
        },
        refreshCatalog: () => {
          syncSourceSegments(); syncGuardNotice(); rebuildTopMoreMenu();
          if (isFtsQueryActive()) {
            scheduleFtsSearch({ immediate: true, skipRender: true, preserveResultsWhileLoading: true });
          }
          renderList();
          getProps()?.onLayoutChange?.();
        },
      },
    });
    const state = controller.state;
    const { getAllSessions, dismissConfirmDrawer, openDeleteConfirm, executeConfirmedDelete, handleSweepLedger, reload, ensureLoaded, markStale } = controller;
    let sourceFilter = 'all';
    let searchQuery = '';
    let prefsExpanded = false;
    let ftsDisposed = false;
    let ftsReqSeq = 0;
    let ftsDebounceTimer = null;
    let ftsStatus = 'idle'; // 'idle' | 'loading' | 'done'
    let ftsResults = [];
    let ftsHitMap = new Map();

    function isFtsQueryActive() {
      return Boolean(
        state.prefs.ftsEnabled &&
        !state.remoteUnsupported &&
        Array.from(searchQuery).length >= SMGR_FTS_MIN_QUERY_LEN
      );
    }

    // 1. 顶栏
    const titleTextEl = h('span', { text: t('settings.smgr.title') });
    const totalCountBadge = h('span', { className: 'smgr-title-count', text: '0' });
    const totalSizeTextEl = h('span', { text: '' });
    const totalSizeBadge = h(
      'span',
      { className: 'smgr-title-size', hidden: true },
      [createSvgIcon('database', { size: 10 }), totalSizeTextEl]
    );
    const refreshBtnTextEl = h('span', { text: t('settings.smgr.refresh') });
    const refreshBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm smgr-refresh-btn',
        onClick: () => {
          void reload();
        },
      },
      [createSvgIcon('refresh', { size: 12 }), refreshBtnTextEl]
    );

    const moreMenu = ActionMenu({
      align: 'right',
      ariaLabel: t('settings.smgr.moreAria'),
      items: [],
    });

    const headerEl = h('div', { className: 'panel-header smgr-header' }, [
      h('span', { className: 'panel-title' }, [
        createSvgIcon('layers', { size: 13 }),
        titleTextEl,
        totalCountBadge,
        totalSizeBadge,
      ]),
      h('div', { className: 'smgr-header-actions' }, [refreshBtn, moreMenu.el]),
    ]);

    // 2. 来源分段条
    const sourceSeg = SegmentedControl({
      options: [],
      modelValue: sourceFilter,
      ariaLabel: t('settings.smgr.sourceAria'),
      onChange: (val) => {
        sourceFilter = val || 'all';
        listEl.scrollTop = 0;
        state.lastAnchorKey = '';
        dismissConfirmDrawer();
        scheduleFtsSearch({ skipRender: true, immediate: true });
        renderList();
      },
    });
    sourceSeg.el.classList.add('smgr-source-seg');

    // 3. 运行态守卫提示（仅只读受限或进程探测失败时显示）
    const guardNoticeEl = h('div', { className: 'smgr-guard-notice', hidden: true });

    // 4. 可折叠清理偏好抽屉
    const prefRedactLabelEl = h('div', {
      className: 'smgr-pref-title',
      text: t('settings.smgr.prefRedactLedger'),
    });
    const prefRedactDescEl = h('div', {
      className: 'smgr-pref-desc',
      text: t('settings.smgr.prefRedactLedgerDesc'),
    });
    const prefRedactToggle = ToggleSwitch({
      preset: 'enable',
      modelValue: state.prefs.redactLedger ? 'on' : 'off',
      ariaLabel: t('settings.smgr.prefRedactLedger'),
      onChange: (v) => {
        state.prefs.redactLedger = v === 'on';
        controller.savePrefs();
        renderConfirmBox();
      },
    });

    const prefCacheLabelEl = h('div', {
      className: 'smgr-pref-title',
      text: t('settings.smgr.prefClearCache'),
    });
    const prefCacheDescEl = h('div', {
      className: 'smgr-pref-desc',
      text: t('settings.smgr.prefClearCacheDesc'),
    });
    const prefCacheToggle = ToggleSwitch({
      preset: 'enable',
      modelValue: state.prefs.clearBrowserCache ? 'on' : 'off',
      ariaLabel: t('settings.smgr.prefClearCache'),
      onChange: (v) => {
        state.prefs.clearBrowserCache = v === 'on';
        controller.savePrefs();
        renderConfirmBox();
      },
    });

    const prefsDrawerEl = h('div', { className: 'smgr-prefs-drawer', hidden: true }, [
      h('div', { className: 'smgr-pref-row' }, [
        h('div', { className: 'smgr-pref-text' }, [prefRedactLabelEl, prefRedactDescEl]),
        prefRedactToggle.el,
      ]),
      h('div', { className: 'smgr-pref-row' }, [
        h('div', { className: 'smgr-pref-text' }, [prefCacheLabelEl, prefCacheDescEl]),
        prefCacheToggle.el,
      ]),
    ]);

    // 5. 搜索 + 排行下拉 + 齐平列表操作栏
    const searchControl = createSearchInput({
      wrapClassName: 'smgr-search-wrap',
      inputClassName: 'smgr-search-input',
      clearClassName: 'smgr-search-clear',
      placeholder: t('settings.smgr.searchPlaceholder'),
      ariaLabel: t('settings.smgr.searchAria'),
      clearAriaLabel: t('settings.smgr.clearSearchAria'),
      onInput: (val) => {
        searchQuery = String(val || '').trim();
        listEl.scrollTop = 0;
        state.lastAnchorKey = '';
        dismissConfirmDrawer();
        scheduleFtsSearch({ skipRender: true });
        renderList();
      },
    });

    const sortSelect = CustomSelect({
      ariaLabel: t('settings.smgr.sortAria'),
      modelValue: state.prefs.sortBy,
      options: getSortOptions(),
      className: 'smgr-sort-select',
      onUpdateModelValue: (val) => {
        const nextSort = normalizeSortKey(val);
        if (nextSort === state.prefs.sortBy) return;
        state.prefs.sortBy = nextSort;
        controller.savePrefs();
        listEl.scrollTop = 0;
        state.lastAnchorKey = '';
        dismissConfirmDrawer();
        renderList();
      },
    });

    const searchRowEl = h('div', { className: 'smgr-search-row' }, [
      searchControl.el,
      sortSelect.el,
    ]);

    const selectAllCheckBoxEl = h('span', {
      className: 'select-checkbox smgr-checkbox smgr-select-all-box',
      'aria-hidden': 'true',
    });
    const toggleAllTextEl = h('span', {
      className: 'smgr-select-all-label',
      text: t('settings.smgr.selectAll'),
    });
    const toggleAllBtn = h(
      'button',
      {
        type: 'button',
        className: 'smgr-select-all-btn',
        onClick: () => handleToggleSelectAll(),
      },
      [selectAllCheckBoxEl, toggleAllTextEl]
    );

    const clearSelBtn = h('button', {
      type: 'button',
      className: 'smgr-inline-link-btn smgr-clear-sel-btn',
      hidden: true,
      text: t('settings.smgr.clearSelShort'),
      onClick: () => {
        if (state.selectedKeys.size === 0 || state.isDeleting) return;
        state.selectedKeys.clear();
        state.lastAnchorKey = '';
        dismissConfirmDrawer();
        renderList();
      },
    });

    const ftsCheckBoxEl = h('span', {
      className: `select-checkbox smgr-checkbox smgr-inline-check${state.prefs.ftsEnabled ? ' is-checked' : ''}`,
      'aria-hidden': 'true',
    }, state.prefs.ftsEnabled ? [createSvgIcon('check', { size: 9 })] : []);
    const ftsToggleTextEl = h('span', { text: t('settings.smgr.ftsToggle') });
    const ftsToggleBtn = h(
      'button',
      {
        type: 'button',
        className: `smgr-inline-toggle${state.prefs.ftsEnabled ? ' is-active' : ''}`,
        'aria-pressed': state.prefs.ftsEnabled ? 'true' : 'false',
        title: t('settings.smgr.ftsToggleTitle'),
        onClick: () => {
          state.prefs.ftsEnabled = !state.prefs.ftsEnabled;
          controller.savePrefs();
          syncFtsToggleButton();
          listEl.scrollTop = 0;
          state.lastAnchorKey = '';
          dismissConfirmDrawer();
          if (!state.prefs.ftsEnabled) {
            resetFtsSearch({ skipRender: true });
          } else {
            scheduleFtsSearch({ immediate: true, skipRender: true });
          }
          renderList();
        },
      },
      [ftsCheckBoxEl, ftsToggleTextEl]
    );

    function syncFtsToggleButton() {
      const active = Boolean(state.prefs.ftsEnabled);
      patchClasses(ftsToggleBtn, { 'is-active': active });
      patchAttr(ftsToggleBtn, 'aria-pressed', active ? 'true' : 'false');
      patchClasses(ftsCheckBoxEl, { 'is-checked': active });
      ftsCheckBoxEl.textContent = '';
      if (active) {
        ftsCheckBoxEl.appendChild(createSvgIcon('check', { size: 9 }));
      }
    }

    const hideIdxBoxEl = h('span', {
      className: `select-checkbox smgr-checkbox smgr-inline-check${state.prefs.hideIndexOnly ? ' is-checked' : ''}`,
      'aria-hidden': 'true',
    }, state.prefs.hideIndexOnly ? [createSvgIcon('check', { size: 9 })] : []);
    const hideIdxBtnTextEl = h('span', { text: t('settings.smgr.hideIndexOnly') });
    const hideIdxBtn = h(
      'button',
      {
        type: 'button',
        className: `smgr-inline-toggle${state.prefs.hideIndexOnly ? ' is-active' : ''}`,
        'aria-pressed': state.prefs.hideIndexOnly ? 'true' : 'false',
        title: t('settings.smgr.hideIndexOnlyTitle'),
        onClick: () => {
          state.prefs.hideIndexOnly = !state.prefs.hideIndexOnly;
          controller.savePrefs();
          syncHideIdxButton();
          listEl.scrollTop = 0;
          state.lastAnchorKey = '';
          dismissConfirmDrawer();
          renderList();
        },
      },
      [hideIdxBoxEl, hideIdxBtnTextEl]
    );

    function syncHideIdxButton() {
      patchClasses(hideIdxBtn, { 'is-active': state.prefs.hideIndexOnly });
      patchAttr(hideIdxBtn, 'aria-pressed', state.prefs.hideIndexOnly ? 'true' : 'false');
      patchClasses(hideIdxBoxEl, { 'is-checked': state.prefs.hideIndexOnly });
      hideIdxBoxEl.textContent = '';
      if (state.prefs.hideIndexOnly) {
        hideIdxBoxEl.appendChild(createSvgIcon('check', { size: 9 }));
      }
    }

    const batchDeleteTextEl = h('span');
    const batchDeleteBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-danger-sm smgr-batch-delete-btn',
        hidden: true,
        onClick: () => {
          const targets = getSelectedTargets();
          if (targets.length > 0) void openDeleteConfirm(targets);
        },
      },
      [createSvgIcon('trash', { size: 12 }), batchDeleteTextEl]
    );

    const selectedSizeTextEl = h('span', { text: '' });
    const selectedSizeEl = h(
      'span',
      { className: 'smgr-selected-size', hidden: true },
      [createSvgIcon('database', { size: 10 }), selectedSizeTextEl]
    );

    const actionBarEl = h('div', { className: 'smgr-action-bar' }, [
      h('div', { className: 'smgr-action-left' }, [toggleAllBtn, clearSelBtn, selectedSizeEl]),
      h('div', { className: 'smgr-action-right' }, [ftsToggleBtn, hideIdxBtn, batchDeleteBtn]),
    ]);

    const toolbarEl = h('div', { className: 'smgr-toolbar' }, [searchRowEl, actionBarEl]);

    // 6. 内联二次确认抽屉和结果提示条
    const confirmBoxEl = h('div', { className: 'smgr-confirm-box', hidden: true });
    const resultBoxEl = h('div', { className: 'smgr-result', hidden: true });

    // 7. 100% 高度自适应统一会话列表滚动区
    const listEl = h('div', { className: 'smgr-list' });
    const listScrollbar = CustomScrollbar({
      contentEl: listEl,
      className: 'smgr-list-scroll-host',
    });

    const rootEl = h('section', { className: 'panel smgr-panel' }, [
      headerEl,
      sourceSeg.el,
      guardNoticeEl,
      prefsDrawerEl,
      confirmBoxEl,
      resultBoxEl,
      toolbarEl,
      listScrollbar.el,
    ]);

    // -----------------------------------------------------------------------
    // 数据过滤、排行与多选辅助
    // -----------------------------------------------------------------------

    function getFilteredSessions() {
      const all = getAllSessions();
      const q = searchQuery.toLowerCase();
      const isExactUuid = SMGR_EXACT_UUID_RE.test(q);
      const ftsActive = isFtsQueryActive();
      const filtered = all.filter((s) => {
        if (sourceFilter !== 'all' && s.clientId !== sourceFilter) return false;
        if (state.prefs.hideIndexOnly && s.indexOnly && !isExactUuid) return false;
        if (!q) return true;
        const localMatch =
          String(s.title || '').toLowerCase().includes(q) ||
          String(s.preview || '').toLowerCase().includes(q) ||
          String(s.workspaceName || '').toLowerCase().includes(q) ||
          String(s.workspacePath || '').toLowerCase().includes(q) ||
          String(s.sessionId || '').toLowerCase().includes(q);
        if (localMatch) return true;
        if (ftsActive && ftsHitMap.has(String(s.sessionId || '').toLowerCase())) {
          return true;
        }
        return false;
      });

      if (q && ftsActive && ftsResults.length > 0) {
        const catalogLowerIds = new Set(
          all.map((s) => String(s?.sessionId || '').trim().toLowerCase()).filter(Boolean)
        );
        const addedLedgerIds = new Set();
        for (const hit of ftsResults) {
          const lowerId = String(hit?.cascadeId || '').trim().toLowerCase();
          if (!lowerId || catalogLowerIds.has(lowerId) || addedLedgerIds.has(lowerId)) continue;
          const ledgerRow = buildLedgerOnlySessionFromHit(hit);
          if (sourceFilter !== 'all' && ledgerRow.clientId !== sourceFilter) continue;
          addedLedgerIds.add(lowerId);
          filtered.push(ledgerRow);
        }
      }

      if (state.prefs.sortBy !== 'time_desc' || filtered.length > 1) {
        filtered.sort((a, b) => compareSessionsBySort(a, b, state.prefs.sortBy));
      }
      return filtered;
    }

    function getSessionByKey(key) {
      if (!key) return null;
      return getAllSessions().find((s) => sessionItemKey(s) === key) || null;
    }

    function getSelectedStats() {
      const targets = [];
      let totalSizeBytes = 0;
      let sizeTruncated = false;
      for (const s of getAllSessions()) {
        if (s.canDelete && state.selectedKeys.has(sessionItemKey(s))) {
          if (s.sizeTruncated) sizeTruncated = true;
          targets.push({ clientId: s.clientId, sessionId: s.sessionId });
          totalSizeBytes += Math.max(0, Number(s.sizeBytes || 0));
        }
      }
      return { targets, count: targets.length, totalSizeBytes, sizeTruncated };
    }

    function getSelectedTargets() {
      return getSelectedStats().targets;
    }

    function computeAllSessionsTotalBytes() {
      const all = getAllSessions();
      if (all.length > 0) {
        return all.reduce((sum, s) => sum + Math.max(0, Number(s.sizeBytes || 0)), 0);
      }
      return Math.max(0, Number(state.catalog?.counts?.totalSizeBytes || 0));
    }

    function syncTotalSizeBadge(filtered) {
      if (!state.catalog || state.remoteUnsupported) {
        patchAttr(totalSizeBadge, 'hidden', true);
        return;
      }
      const allTotalBytes = computeAllSessionsTotalBytes();
      const filteredBytes = Array.isArray(filtered)
        ? filtered.reduce((sum, s) => sum + Math.max(0, Number(s.sizeBytes || 0)), 0)
        : allTotalBytes;
      const isNarrowed = sourceFilter !== 'all' || Boolean(searchQuery);
      const displayBytes = isNarrowed ? filteredBytes : filteredBytes || allTotalBytes;
      const lowerBound = filtered?.some((row) => row.sizeTruncated);
      const formattedDisplay = (lowerBound ? '≥ ' : '') + formatCompactBytes(displayBytes);
      patchText(totalSizeTextEl, formattedDisplay);
      patchClasses(totalSizeBadge, { 'is-filtered': isNarrowed });
      const tip = isNarrowed
        ? t('settings.smgr.filteredSizeTitle', {
            filtered: formattedDisplay,
            total: formatCompactBytes(allTotalBytes),
          })
        : t('settings.smgr.totalSizeTitle', { size: formattedDisplay });
      patchAttr(totalSizeBadge, 'title', tip);
      patchAttr(totalSizeBadge, 'aria-label', tip);
      patchAttr(totalSizeBadge, 'hidden', state.partial);
    }

    function rebuildTopMoreMenu() {
      moreMenu.refs.setItems([
        {
          key: 'toggle_prefs',
          icon: 'sliders',
          label: prefsExpanded
            ? t('settings.smgr.togglePrefsHide')
            : t('settings.smgr.togglePrefsShow'),
          onSelect: () => {
            prefsExpanded = !prefsExpanded;
            patchAttr(prefsDrawerEl, 'hidden', !prefsExpanded);
            rebuildTopMoreMenu();
            listScrollbar.refresh();
            getProps()?.onLayoutChange?.();
          },
        },
        {
          key: 'sweep_ledger',
          icon: 'shield',
          label: t('settings.smgr.sweepLedger'),
          disabled: state.isSweeping || state.remoteUnsupported,
          onSelect: () => {
            void handleSweepLedger();
          },
        },
      ]);
    }

    function isClientOnlineDeleteSupported(clientId) {
      if (state.catalog?.onlineDeleteClients && typeof state.catalog.onlineDeleteClients === 'object') {
        return Boolean(state.catalog.onlineDeleteClients[clientId]);
      }
      const info = Array.isArray(state.catalog?.clients)
        ? state.catalog.clients.find((c) => c.id === clientId)
        : null;
      return Boolean(info?.onlineDeleteSupported);
    }

    function syncSourceSegments() {
      const counts = state.catalog?.counts?.byClient || { desktop: 0, cli: 0, ide_legacy: 0 };
      const sizeByClient = state.catalog?.counts?.byClientSizeBytes || {};
      const total = Number(state.catalog?.counts?.total || 0);
      const running = state.catalog?.runningClients || {};
      const clientsList = Array.isArray(state.catalog?.clients) ? state.catalog.clients : [];
      const allTotalBytes = computeAllSessionsTotalBytes();

      const formatLabel = (base, count, isRun) => `${base} (${count})${isRun ? ' •' : ''}`;
      const opts = [
        {
          value: 'all',
          label: `${t('settings.smgr.sourceAll')} (${total})`,
          title:
            allTotalBytes > 0
              ? t('settings.smgr.totalSizeTitle', { size: formatCompactBytes(allTotalBytes) })
              : '',
        },
      ];

      for (const defId of ['desktop', 'cli', 'ide_legacy']) {
        const info = clientsList.find((c) => c.id === defId);
        const cnt = Number(counts[defId] || 0);
        if (info?.exists || cnt > 0 || defId === 'desktop') {
          const isRun = Boolean(running[defId]);
          const isOnline = isRun && isClientOnlineDeleteSupported(defId);
          const clientBytes = Number(info?.totalSizeBytes ?? sizeByClient[defId] ?? 0);
          const titleParts = [];
          if (clientBytes > 0) {
            titleParts.push(
              t('settings.smgr.totalSizeTitle', { size: formatCompactBytes(clientBytes) })
            );
          }
          if (isRun) {
            titleParts.push(
              isOnline ? t('settings.smgr.runningDotOnlineTitle') : t('settings.smgr.runningDotTitle')
            );
          }
          opts.push({
            value: defId,
            label: formatLabel(getClientDisplayName(defId), cnt, isRun),
            title: titleParts.join(' · '),
          });
        }
      }
      if (!opts.some((o) => o.value === sourceFilter)) {
        sourceFilter = 'all';
      }
      sourceSeg.setProps({
        options: opts,
        modelValue: sourceFilter,
        ariaLabel: t('settings.smgr.sourceAria'),
      });
      patchText(totalCountBadge, String(total));
    }

    function syncGuardNotice() {
      if (state.remoteUnsupported) {
        patchText(guardNoticeEl, t('settings.smgr.remoteUnsupported'));
        patchClasses(guardNoticeEl, { 'is-warn': false });
        patchAttr(guardNoticeEl, 'hidden', false);
        return;
      }
      const rc = state.catalog?.runningClients;
      if (!rc) {
        patchAttr(guardNoticeEl, 'hidden', true);
        return;
      }
      if (rc.checked === false) {
        patchText(guardNoticeEl, t('settings.smgr.guardCheckFailed'));
        patchClasses(guardNoticeEl, { 'is-warn': true });
        patchAttr(guardNoticeEl, 'hidden', false);
        return;
      }
      const readOnlyNames = [];
      for (const defId of ['desktop', 'cli', 'ide_legacy']) {
        if (!rc[defId]) continue;
        if (!isClientOnlineDeleteSupported(defId)) {
          readOnlyNames.push(getClientDisplayName(defId));
        }
      }
      if (readOnlyNames.length > 0) {
        patchText(
          guardNoticeEl,
          t('settings.smgr.guardNotice', { clients: readOnlyNames.join(' / ') })
        );
        patchClasses(guardNoticeEl, { 'is-warn': true });
        patchAttr(guardNoticeEl, 'hidden', false);
      } else {
        patchAttr(guardNoticeEl, 'hidden', true);
      }
    }

    function syncSelectionButtons(filtered) {
      const deletableFiltered = filtered.filter((s) => s.canDelete);
      const selectedInFiltered = deletableFiltered.filter((s) =>
        state.selectedKeys.has(sessionItemKey(s))
      ).length;
      const allSelected =
        deletableFiltered.length > 0 && selectedInFiltered === deletableFiltered.length;
      const partialSelected = selectedInFiltered > 0 && !allSelected;

      patchClasses(selectAllCheckBoxEl, {
        'is-checked': allSelected,
        'is-partial': partialSelected,
      });
      selectAllCheckBoxEl.textContent = '';
      if (allSelected) {
        selectAllCheckBoxEl.appendChild(createSvgIcon('check', { size: 9 }));
      } else if (partialSelected) {
        selectAllCheckBoxEl.appendChild(h('span', { className: 'smgr-partial-dash' }));
      }

      const { count: selCount, totalSizeBytes: selSizeBytes, sizeTruncated } = getSelectedStats();
      patchText(
        toggleAllTextEl,
        allSelected
          ? t('settings.smgr.clearSel')
          : selCount > 0
            ? t('settings.smgr.selectedCount', { n: selCount })
            : t('settings.smgr.selectAll')
      );
      patchAttr(toggleAllBtn, 'disabled', deletableFiltered.length === 0 || state.isDeleting || state.partial);
      patchAttr(clearSelBtn, 'hidden', selCount === 0 || allSelected);
      patchAttr(clearSelBtn, 'disabled', state.isDeleting);

      patchAttr(selectedSizeEl, 'hidden', selCount === 0);
      if (selCount > 0) {
        const formattedSelSize = (sizeTruncated ? '≥ ' : '') + formatCompactBytes(selSizeBytes);
        patchText(selectedSizeTextEl, formattedSelSize);
        const selSizeTip = t('settings.smgr.selectedSizeTitle', { size: formattedSelSize });
        patchAttr(selectedSizeEl, 'title', selSizeTip);
        patchAttr(selectedSizeEl, 'aria-label', selSizeTip);
      }

      patchAttr(batchDeleteBtn, 'hidden', selCount === 0);
      patchAttr(batchDeleteBtn, 'disabled', selCount === 0 || state.isDeleting || state.partial);
      patchText(batchDeleteTextEl, t('settings.smgr.deleteSelected', { n: selCount }));
    }

    function renderResultBanner() {
      resultBoxEl.textContent = '';
      if (!state.resultBanner) {
        patchAttr(resultBoxEl, 'hidden', true);
        return;
      }
      patchAttr(resultBoxEl, 'hidden', false);
      patchClasses(resultBoxEl, { 'is-ok': Boolean(state.resultBanner.ok), 'is-err': !state.resultBanner.ok });
      resultBoxEl.appendChild(
        h('div', { className: 'smgr-result-msg', text: state.resultBanner.text || '' })
      );
      if (state.resultBanner.detail) {
        resultBoxEl.appendChild(
          h('div', { className: 'smgr-result-detail', text: state.resultBanner.detail })
        );
      }
    }

    function renderConfirmBox() {
      confirmBoxEl.textContent = '';
      if (!state.confirmState) {
        patchAttr(confirmBoxEl, 'hidden', true);
        return;
      }
      patchAttr(confirmBoxEl, 'hidden', false);
      const { targets, preview, includeOrphans, purgeProtectedBrain } = state.confirmState;
      const deletableN = Number(preview?.deletableCount || 0);
      const onlineDeletableN = Number(preview?.onlineDeletableCount || 0);
      const offlineDeletableN =
        preview?.offlineDeletableCount !== undefined
          ? Number(preview.offlineDeletableCount || 0)
          : Math.max(0, deletableN - onlineDeletableN);
      const protectedItems = Array.isArray(preview?.protectedMigrationItems)
        ? preview.protectedMigrationItems
        : [];
      const protectedCount = protectedItems.length;
      const protectedOnlineCount =
        preview?.protectedMigrationOnlineCount !== undefined
          ? Number(preview.protectedMigrationOnlineCount || 0)
          : protectedItems.filter((it) => it?.mode === 'online').length;
      const protectedOfflineCount = Math.max(0, protectedCount - protectedOnlineCount);
      const effectiveDeletableN = purgeProtectedBrain
        ? deletableN
        : Math.max(0, deletableN - protectedOnlineCount);

      const header = h('div', { className: 'smgr-confirm-head' }, [
        createSvgIcon('warning', { size: 13 }),
        h('span', { className: 'smgr-confirm-title', text: t('settings.smgr.confirmTitle') }),
      ]);
      confirmBoxEl.appendChild(header);

      const bullets = [t('settings.smgr.confirmSummary', { n: effectiveDeletableN })];
      let reclaimableBytes = 0;
      if (preview && Number.isFinite(Number(preview.reclaimableSizeBytes))) {
        const rawReclaim = Math.max(0, Number(preview.reclaimableSizeBytes));
        const protOnlineBytes = Math.max(0, Number(preview.protectedOnlineSizeBytes || 0));
        reclaimableBytes = purgeProtectedBrain
          ? rawReclaim
          : Math.max(0, rawReclaim - protOnlineBytes);
      } else if (Array.isArray(targets) && targets.length > 0) {
        const blockedSet = new Set(
          (Array.isArray(preview?.blockedByRunning) ? preview.blockedByRunning : []).map(
            (b) => `${b.clientId}:${b.sessionId}`
          )
        );
        const protOnlineSet = new Set(
          protectedItems
            .filter((it) => it?.mode === 'online')
            .map((it) => `${it.clientId}:${it.sessionId}`)
        );
        for (const item of targets) {
          const itemKey = `${item.clientId}:${item.sessionId}`;
          if (blockedSet.has(itemKey)) continue;
          if (!purgeProtectedBrain && protOnlineSet.has(itemKey)) continue;
          const hit = getSessionByKey(itemKey);
          reclaimableBytes += Math.max(0, Number(hit?.sizeBytes || 0));
        }
      }
      if (effectiveDeletableN > 0 && reclaimableBytes > 0) {
        bullets.push(
          t('settings.smgr.confirmReclaimSize', { size: formatCompactBytes(reclaimableBytes) })
        );
      }
      if (onlineDeletableN > 0 && offlineDeletableN > 0) {
        bullets.push(
          t('settings.smgr.confirmOnlineMixed', { online: onlineDeletableN, offline: offlineDeletableN })
        );
      } else if (onlineDeletableN > 0) {
        bullets.push(t('settings.smgr.confirmOnlineMode', { n: onlineDeletableN }));
      }
      if (Array.isArray(targets) && targets.length > 0) {
        const previewLabels = targets.slice(0, 3).map((item) => {
          const hit = getSessionByKey(`${item.clientId}:${item.sessionId}`);
          return hit?.title || item.sessionId.slice(0, 8);
        });
        const moreSuffix = targets.length > 3 ? ` (+${targets.length - 3})` : '';
        bullets.push(
          t('settings.smgr.confirmTargets', {
            titles: `${previewLabels.join(' / ')}${moreSuffix}`,
          })
        );
      }
      if ((preview?.cascadeSubagentCount || 0) > 0) {
        bullets.push(t('settings.smgr.confirmCascade', { n: preview.cascadeSubagentCount }));
      }
      if ((preview?.crossSourceIndexMatches?.length || 0) > 0) {
        bullets.push(t('settings.smgr.confirmCrossIndex', { n: preview.crossSourceIndexMatches.length }));
      }
      if (protectedOfflineCount > 0) {
        bullets.push(t('settings.smgr.confirmProtected', { n: protectedOfflineCount }));
      }
      if (protectedOnlineCount > 0) {
        bullets.push(t('settings.smgr.confirmProtectedOnline', { n: protectedOnlineCount }));
      }
      if ((preview?.blockedByRunning?.length || 0) > 0) {
        bullets.push(t('settings.smgr.confirmBlocked', { n: preview.blockedByRunning.length }));
      }
      const desktopRunning = Boolean(preview?.runningClients?.desktop ?? state.catalog?.runningClients?.desktop);
      const optLabels = [];
      if (state.prefs.redactLedger) optLabels.push(t('settings.smgr.confirmOptRedact'));
      if (state.prefs.clearBrowserCache && !desktopRunning) optLabels.push(t('settings.smgr.confirmOptCache'));
      if (optLabels.length > 0) {
        bullets.push(t('settings.smgr.confirmOptions', { opts: optLabels.join(' + ') }));
      }

      const ul = h('ul', { className: 'smgr-confirm-list' });
      for (const line of bullets) {
        ul.appendChild(h('li', { text: line }));
      }
      confirmBoxEl.appendChild(ul);

      if (protectedCount > 0) {
        const protToggleRow = h(
          'button',
          {
            type: 'button',
            className: 'smgr-confirm-orphan-toggle smgr-confirm-protected-toggle',
            'aria-pressed': purgeProtectedBrain ? 'true' : 'false',
            onClick: () => {
              if (!state.confirmState || state.isDeleting) return;
              state.confirmState.purgeProtectedBrain = !state.confirmState.purgeProtectedBrain;
              renderConfirmBox();
            },
          },
          [
            h(
              'span',
              {
                className: `select-checkbox smgr-checkbox${purgeProtectedBrain ? ' is-checked' : ''}`,
                'aria-hidden': 'true',
              },
              purgeProtectedBrain ? [createSvgIcon('check', { size: 9 })] : []
            ),
            h('span', { text: t('settings.smgr.confirmPurgeProtectedToggle') }),
          ]
        );
        confirmBoxEl.appendChild(protToggleRow);
      }

      const orphanCount = preview?.orphanIndexMatches?.length || 0;
      if (orphanCount > 0) {
        const orphanRow = h(
          'button',
          {
            type: 'button',
            className: 'smgr-confirm-orphan-toggle',
            'aria-pressed': includeOrphans ? 'true' : 'false',
            onClick: () => {
              if (!state.confirmState || state.isDeleting) return;
              state.confirmState.includeOrphans = !state.confirmState.includeOrphans;
              renderConfirmBox();
            },
          },
          [
            h(
              'span',
              {
                className: `select-checkbox smgr-checkbox${includeOrphans ? ' is-checked' : ''}`,
                'aria-hidden': 'true',
              },
              includeOrphans ? [createSvgIcon('check', { size: 9 })] : []
            ),
            h('span', { text: t('settings.smgr.confirmOrphanToggle', { n: orphanCount }) }),
          ]
        );
        confirmBoxEl.appendChild(orphanRow);
      }

      const execBtn = h('button', {
        type: 'button',
        className: 'btn-danger-sm smgr-confirm-exec-btn',
        disabled: state.isDeleting || effectiveDeletableN === 0,
        text: state.isDeleting ? t('settings.smgr.confirmRunning') : t('settings.smgr.confirmExec'),
        onClick: () => {
          void executeConfirmedDelete();
        },
      });
      const cancelBtn = h('button', {
        type: 'button',
        className: 'btn-ghost-sm smgr-confirm-cancel-btn',
        disabled: state.isDeleting,
        text: t('settings.smgr.confirmCancel'),
        onClick: () => {
          state.confirmState = null;
          renderConfirmBox();
          listScrollbar.refresh();
          getProps()?.onLayoutChange?.();
        },
      });
      confirmBoxEl.appendChild(h('div', { className: 'smgr-confirm-actions' }, [execBtn, cancelBtn]));
    }

    function handleToggleSessionSelection(session, filtered, event) {
      if (!session?.canDelete || state.isDeleting || state.partial) return;
      const key = sessionItemKey(session);
      const willSelect = !state.selectedKeys.has(key);

      if (Boolean(event?.shiftKey) && state.lastAnchorKey) {
        const anchorIdx = filtered.findIndex((item) => sessionItemKey(item) === state.lastAnchorKey);
        const curIdx = filtered.findIndex((item) => sessionItemKey(item) === key);
        if (anchorIdx >= 0 && curIdx >= 0) {
          event?.preventDefault?.();
          const start = Math.min(anchorIdx, curIdx);
          const end = Math.max(anchorIdx, curIdx);
          for (let i = start; i <= end; i += 1) {
            const item = filtered[i];
            if (!item?.canDelete) continue;
            const k = sessionItemKey(item);
            if (willSelect) state.selectedKeys.add(k);
            else state.selectedKeys.delete(k);
          }
          dismissConfirmDrawer();
          renderList();
          return;
        }
      }

      if (willSelect) state.selectedKeys.add(key);
      else state.selectedKeys.delete(key);
      state.lastAnchorKey = key;
      dismissConfirmDrawer();
      renderList();
    }

    const virtualList = createSessionVirtualList(
      listEl,
      SMGR_ROW_PITCH_DEFAULT,
      createRow,
      () => listScrollbar.refresh()
    );

    function renderList() {
      if (!state.catalog && state.loadError) {
        virtualList.setRows([], () => h('div', { className: 'smgr-empty', hidden: true }));
        syncTotalSizeBadge([]);
        syncSelectionButtons([]);
        return;
      }

      const filtered = getFilteredSessions();
      syncTotalSizeBadge(filtered);
      syncSelectionButtons(filtered);
      const ftsActive = isFtsQueryActive();
      const hasFtsExcerptRows =
        ftsActive &&
        ftsHitMap.size > 0 &&
        filtered.some((s) => {
          const hit = ftsHitMap.get(String(s?.sessionId || '').toLowerCase());
          return doesRowShowFtsExcerpt(s, hit);
        });
      const emptyKey =
        state.isLoading && (!state.catalog || state.partial)
          ? 'settings.smgr.emptyLoading'
          : ftsActive && ftsStatus === 'loading'
            ? 'settings.smgr.ftsSearching'
            : 'settings.smgr.emptyNone';
      virtualList.setRows(
        filtered,
        () =>
          h('div', {
            className: 'smgr-empty',
            text: t(emptyKey),
          }),
        hasFtsExcerptRows ? SMGR_ROW_PITCH_FTS_EXCERPT : SMGR_ROW_PITCH_DEFAULT
      );
    }

    function createRow(s, filtered) {
      const key = sessionItemKey(s);
      const isChecked = s.canDelete && state.selectedKeys.has(key);
      const blockedTip = getSessionDeleteBlockedTip(s);
      const ftsHit = isFtsQueryActive()
        ? ftsHitMap.get(String(s.sessionId || '').toLowerCase()) || null
        : null;
      const showFtsExcerpt = doesRowShowFtsExcerpt(s, ftsHit);

      const checkBtn = h(
        'button',
        {
          type: 'button',
          role: 'checkbox',
          'aria-checked': isChecked ? 'true' : 'false',
          className: `select-checkbox smgr-checkbox${isChecked ? ' is-checked' : ''}`,
          disabled: !s.canDelete || state.isDeleting || state.partial,
          title: blockedTip,
          onClick: (e) => {
            e?.stopPropagation?.();
            handleToggleSessionSelection(s, filtered, e);
          },
        },
        isChecked ? [createSvgIcon('check', { size: 9 })] : []
      );

      const sessionSizeBytes = Math.max(0, Number(s.sizeBytes || 0));
      const sizeBadgeClass = [
        'smgr-badge',
        'smgr-size-badge',
        sessionSizeBytes >= SMGR_LARGE_SESSION_BYTES ? 'is-large' : '',
        sessionSizeBytes === 0 ? 'is-zero' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const tags = [
        h('span', {
          className: `smgr-badge is-client-${s.clientId}`,
          text: getClientDisplayName(s.clientId),
        }),
      ];
      if (s.ledgerOnly) {
        tags.push(h('span', { className: 'smgr-badge is-muted', text: t('settings.smgr.tagLedgerOnly') }));
      } else {
        tags.push(
          h(
            'span',
            {
              className: sizeBadgeClass,
              title: s.sizePending ? t('settings.smgr.sizing') : buildSessionSizeTooltip(s),
            },
            [
              createSvgIcon('database', { size: 10 }),
              h('span', {
                text: s.sizePending
                  ? '…'
                  : (s.sizeTruncated ? '≥ ' : '') + formatCompactBytes(sessionSizeBytes),
              }),
            ]
          )
        );
      }
      if (s.indexOnly) {
        tags.push(h('span', { className: 'smgr-badge is-muted', text: t('settings.smgr.tagIndexOnly') }));
      }
      if (s.isFork) {
        tags.push(h('span', { className: 'smgr-badge is-accent', text: t('settings.smgr.tagFork') }));
      }
      if (s.subagentCount > 0) {
        tags.push(
          h('span', {
            className: 'smgr-badge is-muted',
            text: t('settings.smgr.tagSubagents', { n: s.subagentCount }),
          })
        );
      }
      if (s.protectedByMigration) {
        tags.push(h('span', { className: 'smgr-badge is-info', text: t('settings.smgr.tagProtected') }));
      }
      if (s.sessionRunning) {
        tags.push(h('span', { className: 'smgr-badge is-warn', text: t('settings.smgr.tagGenerating') }));
      } else if (s.clientRunning && !s.canDelete) {
        tags.push(h('span', { className: 'smgr-badge is-warn', text: t('settings.smgr.tagRunning') }));
      }

      const ftsOpenBtn = ftsHit
        ? h(
            'button',
            {
              type: 'button',
              className: 'smgr-fts-open-btn',
              title: t('settings.smgr.ftsOpenStepsTitle'),
              onClick: (e) => {
                e?.stopPropagation?.();
                openConversationInSteps(ftsHit);
              },
            },
            [
              h('span', { text: t('settings.smgr.ftsOpenSteps') }),
              createSvgIcon('arrow-right', { size: 10 }),
            ]
          )
        : null;
      if (ftsOpenBtn && !showFtsExcerpt) {
        tags.push(ftsOpenBtn);
      }

      const rightMetaParts = [];
      if (s.lastModifiedMs > 0) rightMetaParts.push(formatCompactDateTime(s.lastModifiedMs));

      const telNodes = [];
      if (s.telemetry?.recorded && s.telemetry.hasUsage) {
        const tParts = [];
        if (s.telemetry.totalTokens > 0) tParts.push(formatTokensPrecise(s.telemetry.totalTokens));
        if (s.telemetry.costUsd > 0) tParts.push(formatUsd(s.telemetry.costUsd));
        if (tParts.length > 0) {
          telNodes.push(
            h('span', { className: 'smgr-item-tel', text: tParts.join(' · ') })
          );
        }
      }

      const displayTitle = s.title || s.sessionId;
      const titleHighlightNodes =
        ftsHit && !showFtsExcerpt
          ? buildHighlightedSnippetNodes(ftsHit.snippet || displayTitle, ftsHit.matchRanges)
          : null;
      const titleEl = titleHighlightNodes
        ? h('span', { className: 'smgr-item-title' }, titleHighlightNodes)
        : h('span', { className: 'smgr-item-title', text: displayTitle });

      const bodyChildren = [
        h('div', { className: 'smgr-item-top' }, [
          titleEl,
          h('span', { className: 'smgr-item-meta', text: rightMetaParts.join(' · ') }),
        ]),
        h('div', { className: 'smgr-item-sub' }, [
          h('span', { className: 'smgr-item-ws', text: s.workspaceName || s.sessionId.slice(0, 8) }),
          ...telNodes,
        ]),
        h('div', { className: 'smgr-item-tags' }, tags),
      ];

      if (ftsHit && showFtsExcerpt) {
        const matchKind = String(ftsHit.matchedIn || 'prompt');
        const tagToneClass =
          matchKind === 'artifact'
            ? ' is-artifact'
            : matchKind === 'prompt'
              ? ' is-prompt'
              : ' is-meta';
        const snippetNodes = buildHighlightedSnippetNodes(
          ftsHit.snippet || ftsHit.workspacePath || ftsHit.cascadeId,
          ftsHit.matchRanges
        );
        bodyChildren.push(
          h('div', { className: 'smgr-fts-hit' }, [
            h('span', { className: `smgr-fts-tag${tagToneClass}`, text: getFtsMatchBadgeLabel(ftsHit) }),
            h('span', { className: 'smgr-fts-snippet' }, snippetNodes),
            ftsOpenBtn,
          ])
        );
      }

      const itemEl = h(
        'div',
        {
          className: `smgr-item${isChecked ? ' is-checked' : ''}${s.canDelete ? '' : ' is-blocked'}`,
          'data-session-key': key,
          'data-session-id': s.sessionId,
          title: blockedTip,
          onClick: (e) => {
            handleToggleSessionSelection(s, filtered, e);
          },
        },
        [
          checkBtn,
          h('div', { className: 'smgr-item-body' }, bodyChildren),
        ]
      );
      return itemEl;
    }

    // -----------------------------------------------------------------------
    // 全文记忆检索（防抖 200ms + 请求代次防串台 + 统一列表内联高亮）
    // -----------------------------------------------------------------------

    function openConversationInSteps(item) {
      const cascadeId = String(item?.cascadeId || '').trim();
      if (!cascadeId) return;
      const customHandler = getProps()?.onOpenConversation;
      if (typeof customHandler === 'function') {
        customHandler(cascadeId, item);
        return;
      }
      void selectConversation(cascadeId);
      uiStore.setState({
        activeView: 'steps',
        stepsSubTab: 'steps',
        selectedAgentScope: 'all',
        ctxInspectorAgentId: getDefaultCtxInspectorAgentId(
          telemetryStore.getState().telemetry?.settings
        ),
      });
    }

    function rebuildFtsHitMap(results) {
      const nextMap = new Map();
      for (const item of results) {
        const lowerId = String(item?.cascadeId || '').trim().toLowerCase();
        if (lowerId && !nextMap.has(lowerId)) {
          nextMap.set(lowerId, item);
        }
      }
      ftsHitMap = nextMap;
    }

    function resetFtsSearch({ skipRender = false } = {}) {
      ftsReqSeq += 1;
      if (ftsDebounceTimer) {
        clearTimeout(ftsDebounceTimer);
        ftsDebounceTimer = null;
      }
      const hadState = ftsStatus !== 'idle' || ftsResults.length > 0 || ftsHitMap.size > 0;
      ftsStatus = 'idle';
      ftsResults = [];
      ftsHitMap = new Map();
      if (!skipRender && hadState) {
        renderList();
      }
    }

    function scheduleFtsSearch({
      immediate = false,
      skipRender = false,
      preserveResultsWhileLoading = false,
    } = {}) {
      if (ftsDebounceTimer) {
        clearTimeout(ftsDebounceTimer);
        ftsDebounceTimer = null;
      }
      if (!isFtsQueryActive()) {
        resetFtsSearch({ skipRender });
        return;
      }
      const seq = ++ftsReqSeq;
      const querySnapshot = searchQuery;
      const apiSource = mapSmgrSourceFilterToApiSource(sourceFilter);
      if (!preserveResultsWhileLoading) {
        ftsResults = [];
        ftsHitMap = new Map();
      }
      ftsStatus = 'loading';
      if (!skipRender) {
        renderList();
      }

      const execute = async () => {
        ftsDebounceTimer = null;
        if (ftsDisposed || seq !== ftsReqSeq) return;
        const context = captureEndpointContext(() => !ftsDisposed && seq === ftsReqSeq);
        const customSearch = getProps()?.searchSessions;
        const runner = typeof customSearch === 'function' ? customSearch : searchLocalSessionsAction;
        try {
          const res = await runner(
            { q: querySnapshot, source: apiSource, limit: SMGR_FTS_RESULT_LIMIT },
            context
          );
          if (ftsDisposed || seq !== ftsReqSeq || !context.isValid()) return;
          if (res?.error === 'unsupported_remote') {
            ftsStatus = 'idle';
            ftsResults = [];
            ftsHitMap = new Map();
          } else {
            ftsResults = Array.isArray(res?.results) ? res.results : [];
            rebuildFtsHitMap(ftsResults);
            ftsStatus = 'done';
          }
          renderList();
        } catch (err) {
          if (err?.name === 'AbortError' || ftsDisposed || seq !== ftsReqSeq) return;
          ftsResults = [];
          ftsHitMap = new Map();
          ftsStatus = 'done';
          renderList();
        }
      };

      if (immediate) {
        void execute();
      } else {
        ftsDebounceTimer = setTimeout(() => {
          void execute();
        }, SMGR_FTS_DEBOUNCE_MS);
      }
    }

    // -----------------------------------------------------------------------
    // 异步交互流程
    // -----------------------------------------------------------------------

    function handleToggleSelectAll() {
      if (state.partial) return;
      const deletable = getFilteredSessions().filter((s) => s.canDelete);
      if (deletable.length === 0) return;
      const allSelected = deletable.every((s) => state.selectedKeys.has(sessionItemKey(s)));
      if (allSelected) {
        for (const s of deletable) state.selectedKeys.delete(sessionItemKey(s));
      } else {
        for (const s of deletable) state.selectedKeys.add(sessionItemKey(s));
      }
      state.lastAnchorKey = '';
      dismissConfirmDrawer();
      renderList();
    }

    function refreshLabels() {
      patchText(titleTextEl, t('settings.smgr.title'));
      patchText(refreshBtnTextEl, t('settings.smgr.refresh'));
      moreMenu.refs.setAriaLabel(t('settings.smgr.moreAria'));
      rebuildTopMoreMenu();
      searchControl.syncLabels({
        placeholder: t('settings.smgr.searchPlaceholder'),
        ariaLabel: t('settings.smgr.searchAria'),
        clearAriaLabel: t('settings.smgr.clearSearchAria'),
      });
      patchText(ftsToggleTextEl, t('settings.smgr.ftsToggle'));
      patchAttr(ftsToggleBtn, 'title', t('settings.smgr.ftsToggleTitle'));
      sortSelect.setProps({
        ariaLabel: t('settings.smgr.sortAria'),
        modelValue: state.prefs.sortBy,
        options: getSortOptions(),
      });
      patchText(clearSelBtn, t('settings.smgr.clearSelShort'));
      patchText(hideIdxBtnTextEl, t('settings.smgr.hideIndexOnly'));
      patchAttr(hideIdxBtn, 'title', t('settings.smgr.hideIndexOnlyTitle'));
      patchText(prefRedactLabelEl, t('settings.smgr.prefRedactLedger'));
      patchText(prefRedactDescEl, t('settings.smgr.prefRedactLedgerDesc'));
      patchText(prefCacheLabelEl, t('settings.smgr.prefClearCache'));
      patchText(prefCacheDescEl, t('settings.smgr.prefClearCacheDesc'));
      syncSourceSegments();
      syncGuardNotice();
      renderConfirmBox();
      renderList();
    }

    rebuildTopMoreMenu();
    syncSourceSegments();

    onCleanup(() => {
      ftsDisposed = true;
      ftsReqSeq += 1;
      if (ftsDebounceTimer) {
        clearTimeout(ftsDebounceTimer);
        ftsDebounceTimer = null;
      }
      controller.destroy();
      virtualList.destroy();
      moreMenu.destroy();
      sourceSeg.destroy();
      sortSelect.destroy();
      prefRedactToggle.destroy();
      prefCacheToggle.destroy();
      listScrollbar.destroy();
    });

    return {
      el: rootEl,
      refs: {
        refreshBtn,
        totalSizeBadge,
        selectedSizeEl,
        searchInput: searchControl.inputEl,
        ftsToggleBtn,
        sortSelect,
        hideIdxBtn,
        toggleAllBtn,
        clearSelBtn,
        batchDeleteBtn,
        confirmBoxEl,
        resultBoxEl,
        listEl,
        isLoaded: () => state.loadedOnce,
        ensureLoaded,
        reload,
        markStale: () => {
          resetFtsSearch({ skipRender: true });
          markStale();
        },
        refreshLabels,
      },
    };
  },
});
