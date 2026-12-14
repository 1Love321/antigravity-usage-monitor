/**
 * @fileoverview Session preferences, selection and asynchronous operation lifecycle.
 */
import { captureEndpointContext } from '../../store/telemetryActions.js';
import {
  deleteLocalSessionsAction,
  fetchLocalSessionsList,
  fetchSessionCleanupPreview,
  redactLocalLedgerPrivacy,
} from '../../store/sessionActions.js';
import { t } from '../../i18n/index.js';

const SMGR_PREFS_STORAGE_KEY = 'ag_um_session_clean_prefs_v1';
const SMGR_VALID_SORTS = new Set(['time_desc', 'time_asc', 'size_desc', 'cost_desc', 'tokens_desc']);

export function normalizeSessionSortKey(raw) {
  const k = String(raw || '').trim();
  return SMGR_VALID_SORTS.has(k) ? k : 'time_desc';
}

function loadCleanupPrefs() {
  const defaults = {
    redactLedger: true,
    clearBrowserCache: false,
    hideIndexOnly: true,
    ftsEnabled: true,
    sortBy: 'time_desc',
  };
  try {
    if (typeof localStorage === 'undefined') return defaults;
    const raw = localStorage.getItem(SMGR_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      redactLedger: parsed?.redactLedger !== false,
      clearBrowserCache: Boolean(parsed?.clearBrowserCache),
      hideIndexOnly: parsed?.hideIndexOnly !== false,
      ftsEnabled: parsed?.ftsEnabled !== false,
      sortBy: normalizeSessionSortKey(parsed?.sortBy),
    };
  } catch (error) {
    console.error('Session preferences could not be read', error);
    return defaults;
  }
}

function saveCleanupPrefs(prefs) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(SMGR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch (error) {
    console.error('Session preferences could not be saved', error);
  }
}

export function sessionItemKey(session) {
  return `${session?.clientId || ''}:${session?.sessionId || ''}`;
}

export function createSessionManagerController({ getProps, ui }) {
  const state = {
    prefs: loadCleanupPrefs(),
    loadedOnce: false,
    isLoading: false,
    partial: false,
    isDeleting: false,
    isSweeping: false,
    remoteUnsupported: false,
    loadError: '',
    catalog: null,
    selectedKeys: new Set(),
    lastAnchorKey: '',
    confirmState: null,
    resultBanner: null,
  };
  let disposed = false;
  let operationEpoch = 0;
  let previewReqSeq = 0;
  let reloadSeq = 0;
  let previewTimer = null;
  let inFlightReloadPromise = null;
  function dismissConfirmDrawer() {
    previewReqSeq += 1;
    if (!state.confirmState || state.isDeleting) return;
    state.confirmState = null;
    ui.renderConfirmBox();
    getProps()?.onLayoutChange?.();
  }

  function resolveApi() {
    const p = getProps() || {};
    return {
      loadList: typeof p.loadList === 'function' ? p.loadList : fetchLocalSessionsList,
      loadPreview: typeof p.loadPreview === 'function' ? p.loadPreview : fetchSessionCleanupPreview,
      runDelete: typeof p.runDelete === 'function' ? p.runDelete : deleteLocalSessionsAction,
      runSweep: typeof p.runSweep === 'function' ? p.runSweep : redactLocalLedgerPrivacy,
    };
  }

  function getAllSessions() {
    return Array.isArray(state.catalog?.sessions) ? state.catalog.sessions : [];
  }

  async function openDeleteConfirm(targets) {
    if (disposed || !Array.isArray(targets) || targets.length === 0 || state.isDeleting) return;
    const reqSeq = ++previewReqSeq;
    const context = captureEndpointContext(() => !disposed && reqSeq === previewReqSeq);
    state.resultBanner = null;
    ui.renderResultBanner();
    try {
      const preview = await resolveApi().loadPreview({ targets }, context);
      if (!context.isValid() || state.isDeleting) return;
      state.confirmState = {
        context,
        targets: targets.map((item) => ({ clientId: item.clientId, sessionId: item.sessionId })),
        preview,
        includeOrphans: false,
        purgeProtectedBrain: false,
      };
      ui.renderConfirmBox();
      ui.refreshScroll();
      getProps()?.onLayoutChange?.();
    } catch (err) {
      if (err?.name !== 'AbortError') console.error('Session deletion preview failed', err);
      if (!context.isValid()) return;
      state.resultBanner = { ok: false, text: err?.message || 'preview_failed' };
      ui.renderResultBanner();
    }
  }

  async function executeConfirmedDelete() {
    if (disposed || !state.confirmState || state.isDeleting) return;
    if (!state.confirmState.context.isValid()) {
      markStale();
      return;
    }
    const epoch = operationEpoch;
    const context = captureEndpointContext(() => !disposed && epoch === operationEpoch);
    state.isDeleting = true;
    ui.renderConfirmBox();
    try {
      const desktopRunning = Boolean(
        state.confirmState.preview?.runningClients?.desktop ?? state.catalog?.runningClients?.desktop
      );
      const res = await resolveApi().runDelete({
        targets: state.confirmState.targets,
        redactLedger: state.prefs.redactLedger,
        clearBrowserCache: state.prefs.clearBrowserCache && !desktopRunning,
        preserveProtectedBrain: !state.confirmState.purgeProtectedBrain,
        includeOrphanIndexes: state.confirmState.includeOrphans,
        orphanIndexTargets: state.confirmState.includeOrphans
          ? state.confirmState.preview?.orphanIndexMatches || []
          : [],
      }, context);
      if (!context.isValid()) return;

      state.confirmState = null;
      ui.renderConfirmBox();

      const parts = [];
      if ((res?.deletedCount || 0) > 0) {
        parts.push(t('settings.smgr.resultDeleted', { n: res.deletedCount }));
      }
      if ((res?.cascadeSubagentCount || 0) > 0) {
        parts.push(t('settings.smgr.resultCascade', { n: res.cascadeSubagentCount }));
      }
      if ((res?.crossOrphanCleanedCount || 0) > 0) {
        parts.push(t('settings.smgr.resultOrphan', { n: res.crossOrphanCleanedCount }));
      }
      if ((res?.ledgerRedaction?.redactedConversations || 0) > 0) {
        parts.push(
          t('settings.smgr.resultRedacted', { n: res.ledgerRedaction.redactedConversations })
        );
      }
      if ((res?.failedCount || 0) > 0) {
        parts.push(t('settings.smgr.resultFailed', { n: res.failedCount }));
      }

      const detailParts = [];
      if (Array.isArray(res?.failed) && res.failed.length > 0) {
        detailParts.push(res.failed.map((f) => `${f.sessionId.slice(0, 8)}: ${f.error}`).join('; '));
      }
      if (Array.isArray(res?.warnings) && res.warnings.length > 0) {
        detailParts.push(t('settings.smgr.resultWarnings', { msg: res.warnings.join('; ') }));
      }

      state.resultBanner = {
        ok: Boolean(res?.ok),
        text: parts.join(' · ') || res?.error || 'delete_failed',
        detail: detailParts.join(' | '),
      };
      ui.renderResultBanner();

      for (const d of res?.deleted || []) {
        const dk = `${d.clientId}:${d.sessionId}`;
        state.selectedKeys.delete(dk);
        if (state.lastAnchorKey === dk) state.lastAnchorKey = '';
      }
      await reload();
    } catch (err) {
      if (err?.name !== 'AbortError') console.error('Session deletion failed', err);
      if (!context.isValid()) return;
      state.confirmState = null;
      state.resultBanner = { ok: false, text: err?.message || 'delete_failed' };
      ui.renderResultBanner();
      getProps()?.onLayoutChange?.();
    } finally {
      if (context.isValid()) {
        state.isDeleting = false;
        ui.renderConfirmBox();
        ui.renderList();
      }
    }
  }

  async function handleSweepLedger() {
    if (disposed || state.isSweeping) return;
    const epoch = operationEpoch;
    const context = captureEndpointContext(() => !disposed && epoch === operationEpoch);
    state.isSweeping = true;
    ui.rebuildTopMoreMenu();
    try {
      const res = await resolveApi().runSweep(context);
      if (!context.isValid()) return;
      if (res?.ok) {
        const convs = Number(res.redactedConversations || 0);
        const steps = Number(res.redactedSteps || 0);
        state.resultBanner = {
          ok: true,
          text:
            convs > 0
              ? t('settings.smgr.sweepDone', { convs, steps })
              : t('settings.smgr.sweepNone'),
        };
      } else {
        state.resultBanner = {
          ok: false,
          text: t('settings.smgr.sweepFailed', { error: res?.error || 'unknown' }),
        };
      }
      ui.renderResultBanner();
    } catch (err) {
      if (err?.name !== 'AbortError') console.error('Session ledger cleanup failed', err);
      if (!context.isValid()) return;
      state.resultBanner = {
        ok: false,
        text: t('settings.smgr.sweepFailed', { error: err?.message || 'unknown' }),
      };
      ui.renderResultBanner();
    } finally {
      if (context.isValid()) {
        state.isSweeping = false;
        ui.rebuildTopMoreMenu();
      }
    }
  }

  async function reload(options = undefined) {
    if (disposed) return;
    const force = options?.force !== false;
    const seq = ++reloadSeq;
    const context = captureEndpointContext(() => !disposed && seq === reloadSeq);
    clearTimeout(previewTimer);
    previewTimer = null;
    state.isLoading = true;
    state.loadError = '';
    ui.syncLoading();
    if (state.resultBanner && !state.resultBanner.ok) {
      state.resultBanner = null;
      ui.renderResultBanner();
    }
    if (!state.catalog) ui.renderList();

    const run = (async () => {
      try {
        const previewClients = new Set();
        const previewRows = [];
        const byClient = {};
        const previewMigClientsById = new Map();
        const previewMigSessionsByClient = {};
        const previewMigDesktopProjects = [];
        let previewMigSqliteSupported = true;
        const showPreview = !state.loadedOnce;
        let lastPaint = -Infinity;

        const buildPreviewMigrationCatalog = () => {
          if (previewMigClientsById.size === 0) return null;
          const clients = Array.from(previewMigClientsById.values());
          const detected = clients.filter((c) => c?.exists);
          const hasAnyTarget = detected.some((c) => c?.canBeTarget);
          const sessionsByClient = {};
          for (const client of clients) {
            sessionsByClient[client.id] = [...(previewMigSessionsByClient[client.id] || [])];
          }
          return {
            available: Boolean(previewMigSqliteSupported && detected.length >= 2 && hasAnyTarget),
            sqliteSupported: previewMigSqliteSupported,
            partial: true,
            clients,
            sessionsByClient,
            desktopProjects: [...previewMigDesktopProjects],
          };
        };

        const res = await resolveApi().loadList({
          context,
          includePreview: showPreview,
          force,
          isCurrent: () => context.isValid(),
          onPage(page) {
            if (!context.isValid() || !showPreview || !page) {
              return;
            }
            if (page.preview) previewClients.add(page.clientId);
            if (!page.preview && previewClients.has(page.clientId)) return;

            let hasVisualUpdate = false;
            if (page.migClient && page.clientId) {
              previewMigClientsById.set(page.clientId, page.migClient);
              if (typeof page.migSqliteSupported === 'boolean') {
                previewMigSqliteSupported = page.migSqliteSupported;
              }
              hasVisualUpdate = true;
            }
            if (page.clientId && Array.isArray(page.moves) && page.moves.length > 0) {
              (previewMigSessionsByClient[page.clientId] ??= []).push(...page.moves);
              hasVisualUpdate = true;
            }
            if (Array.isArray(page.projects) && page.projects.length > 0) {
              previewMigDesktopProjects.push(...page.projects);
              hasVisualUpdate = true;
            }
            if (Array.isArray(page.sessions) && page.sessions.length > 0) {
              previewRows.push(...page.sessions);
              byClient[page.clientId] = (byClient[page.clientId] || 0) + page.sessions.length;
              state.catalog = { sessions: previewRows, counts: { total: previewRows.length, byClient } };
              hasVisualUpdate = true;
            }
            if (!hasVisualUpdate) return;
            state.partial = true;
            const now = Date.now();
            const paint = () => {
              previewTimer = null;
              if (!context.isValid() || !state.partial) return;
              if (previewRows.length > 0) {
                ui.refreshPreview?.();
              }
              const previewMig = buildPreviewMigrationCatalog();
              if (previewMig) {
                getProps()?.onCatalogPreview?.(previewMig);
              }
              lastPaint = Date.now();
            };
            if (now - lastPaint >= 70) {
              clearTimeout(previewTimer);
              paint();
            } else if (previewTimer === null) {
              previewTimer = setTimeout(paint, 70 - (now - lastPaint));
            }
          },
        });
        if (!context.isValid()) return;
        clearTimeout(previewTimer);
        previewTimer = null;
        state.loadedOnce = true;
        state.partial = false;
        state.loadError = '';
        if (res?.error === 'unsupported_remote') {
          state.remoteUnsupported = true;
          state.catalog = { clients: [], runningClients: null, sessions: [], counts: { total: 0, byClient: {} }, warnings: [] };
        } else {
          state.remoteUnsupported = false;
          state.catalog = res || { clients: [], runningClients: null, sessions: [], counts: { total: 0, byClient: {} }, warnings: [] };
        }
        getProps()?.onCatalogLoaded?.(res);

        const validKeys = new Set(getAllSessions().map(sessionItemKey));
        for (const k of Array.from(state.selectedKeys)) {
          if (!validKeys.has(k)) state.selectedKeys.delete(k);
        }
        if (state.lastAnchorKey && !validKeys.has(state.lastAnchorKey)) {
          state.lastAnchorKey = '';
        }
        ui.refreshCatalog();
      } catch (err) {
        if (err?.name !== 'AbortError') console.error('Session catalog failed', err);
        if (!context.isValid()) return;
        clearTimeout(previewTimer);
        previewTimer = null;
        if (state.partial) {
          state.catalog = null;
          state.partial = false;
          ui.renderList();
        }
        state.loadError = err?.message || 'scan_failed';
        state.resultBanner = { ok: false, text: state.loadError };
        ui.renderResultBanner();
        getProps()?.onCatalogError?.(state.loadError, err);
      } finally {
        if (inFlightReloadPromise === run) {
          inFlightReloadPromise = null;
        }
        if (context.isValid()) {
          state.isLoading = false;
          ui.syncLoading();
          if (!state.catalog) {
            ui.renderList();
          }
        }
      }
    })();

    inFlightReloadPromise = run;
    return run;
  }

  async function ensureLoaded() {
    if (disposed || state.loadedOnce) return;
    if (inFlightReloadPromise) return inFlightReloadPromise;
    await reload({ force: false });
  }

  function markStale() {
    operationEpoch += 1;
    clearTimeout(previewTimer);
    previewTimer = null;
    inFlightReloadPromise = null;
    state.isDeleting = false;
    state.isSweeping = false;
    state.isLoading = false;
    state.partial = false;
    reloadSeq += 1;
    state.loadedOnce = false;
    state.remoteUnsupported = false;
    state.loadError = '';
    state.catalog = null;
    state.selectedKeys.clear();
    state.resultBanner = null;
    state.lastAnchorKey = '';
    dismissConfirmDrawer();
    ui.syncLoading();
    ui.renderResultBanner();
    ui.renderList();
    ui.rebuildTopMoreMenu();
  }

  function destroy() {
    disposed = true;
    clearTimeout(previewTimer);
    previewTimer = null;
    inFlightReloadPromise = null;
    operationEpoch += 1;
    reloadSeq += 1;
    previewReqSeq += 1;
  }

  return {
    state,
    getAllSessions,
    dismissConfirmDrawer,
    openDeleteConfirm,
    executeConfirmedDelete,
    handleSweepLedger,
    reload,
    ensureLoaded,
    markStale,
    destroy,
    savePrefs: () => saveCleanupPrefs(state.prefs),
  };
}
