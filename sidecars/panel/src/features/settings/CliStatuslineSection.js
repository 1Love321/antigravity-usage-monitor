/**
 * @fileoverview CLI statusline slots, drag session, preview and restore action.
 */
import { formatCliPreviewSlot } from './cliStatuslinePreview.js';

import { hasUnusedOption, createCanvasAddSlot } from './structurePreviewControls.js';
import {
  areSlotListsEqual,
  createClickSuppressor,
  createDropSettleAnimator,
  startLinearDragReorder,
} from '../../core/drag.js';
import {
  applyStageColorVars,
  h,
  patchAttr,
  patchClasses,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import {
  getCapsuleMetricOptions,
  resolveQuotaSlotWindowCapabilities,
} from '../../registries/metricRegistry.js';
import {
  CAPSULE_PCT_SLOT_KEYS,
  CAPSULE_QUOTA_WINDOW_SLOT_KEYS,
  isTopbarMultiSessionVisible as isClientTopbarMultiSessionVisible,
  normalizeCliSlotConfigs,
  normalizeCliStatusLineSlots as normalizeClientCliStatusLineSlots,
  resolveCliSlotConfig,
  resolveEffectiveCliStatusLineSlots as resolveEffectiveClientCliStatusLineSlots,
  resolveMetricStageFamilyForKey,
} from '../../../shared/settings-normalization.mjs';
import { resolveOverlayCtxInspectorAgentId, resolveScopedConversation } from '../../domain/telemetrySelectors.js';
import { triggerCliStatusLineAction } from '../../store/maintenanceActions.js';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import { buildCapsuleSlotContext } from '../../components/widgets/CapsuleBarWidget.js';

export function CliStatuslineSection({
  canvasMenu,
  closeCanvasMenu,
  buildDraftTelemetry,
  persistStructurePatch,
  onLayoutChange,
  getTopbarDraft,
  isMountSelected,
  onStatusResult,
  sharedStyleBus = null,
}) {
  let disposed = false;
  let draftEnableCliStatusLine = true;
  let draftCliStatusLineSlots = null;
  let draftCliSlotConfigs = {};
  let latestSettings = null;
  let latestCliStatusLine = null;
  let latestQuotas = null;
  function getEffectiveDraftCliSlots() {
    return resolveEffectiveClientCliStatusLineSlots({
      cliStatusLineSlots: draftCliStatusLineSlots,
      topbarCapsuleSlots: getTopbarDraft().topbarCapsuleSlots,
    });
  }

  const cliCapsuleLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.cliCapsuleToggle'),
  });
  const cliStatusHintEl = h('span', {
    className: 'settings-hint-text cli-status-hint',
  });
  let cliActionBusy = false;
  let activeCliStatusAction = '';
  const cliStatusActionBtn = h('button', {
    type: 'button',
    className: 'cli-status-action-btn',
    hidden: true,
    text: t('settings.str.cliRestoreBtn'),
    onClick: async () => {
      if (cliActionBusy || !activeCliStatusAction) return;
      cliActionBusy = true;
      const actionToRun = activeCliStatusAction;
      patchAttr(cliStatusActionBtn, 'disabled', true);
      patchText(cliStatusActionBtn, t('settings.str.cliRestoringBtn'));
      cliSection.refs.showStatus(t('settings.saving'), 0);
      try {
        const res = await triggerCliStatusLineAction(actionToRun);
        if (disposed) return;
        if (res && typeof res === 'object') onStatusResult(res);
        if (res?.cliStatusLine) {
          latestCliStatusLine = res.cliStatusLine;
        }
        if (res?.settings && typeof res.settings === 'object') {
          latestSettings = { ...(latestSettings || {}), ...res.settings };
          draftEnableCliStatusLine = latestSettings.enableCliStatusLine !== false;
        }
        cliSection.refs.showStatus(
          res?.ok === false ? t('settings.saveFailed') : t('settings.saved'),
          1800
        );
      } catch (error) {
        if (error?.name !== 'AbortError') console.error('CLI statusline action failed', error);
        if (!disposed) cliSection.refs.showStatus(t('settings.saveFailed'), 2500);
      } finally {
        if (!disposed) {
          cliActionBusy = false;
          patchAttr(cliStatusActionBtn, 'disabled', false);
          syncCliSectionMeta();
          onLayoutChange?.();
        }
      }
    },
  });

  // --- CLI Statusline interactive preview (drag-reorder + click-to-switch + dashed add) ---
  function commitCliSlots(nextSlots) {
    draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(nextSlots);
    syncCliSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(cliSection, {
      cliStatusLineSlots: draftCliStatusLineSlots,
    });
  }

  function commitCliSlotConfig(slotKey, partial) {
    const cur = resolveCliSlotConfig(slotKey, { cliSlotConfigs: draftCliSlotConfigs });
    draftCliSlotConfigs = normalizeCliSlotConfigs({
      ...draftCliSlotConfigs,
      [slotKey]: { ...cur, ...partial },
    });
    sharedStyleBus?.markCustomMutated?.();
    syncCliSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(cliSection, { cliSlotConfigs: draftCliSlotConfigs });
  }

  function openCliSlotMenu(slotIdx, slotKey, anchorEl) {
    const effectiveSlots = getEffectiveDraftCliSlots();
    const options = getCapsuleMetricOptions({
      quotas: latestQuotas,
      selectedSlots: effectiveSlots,
    });
    const disposers = [];
    const afterContent = [];
    const slotCfg = resolveCliSlotConfig(slotKey, { cliSlotConfigs: draftCliSlotConfigs });
    const densitySeg = SegmentedControl({
      ariaLabel: t('settings.str.slotDensityLabel'),
      modelValue: slotCfg.density,
      options: [
        { value: 'full', label: t('settings.str.densityFull') },
        { value: 'compact', label: t('settings.str.densityCompact') },
      ],
      onUpdateModelValue: (val) => commitCliSlotConfig(slotKey, { density: val }),
    });
    disposers.push(() => densitySeg.destroy());

    const styleRows = [
      h('div', { className: 'canvas-menu-section-row' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('settings.str.slotDensityLabel') }),
        densitySeg.el,
      ]),
    ];

    if (CAPSULE_PCT_SLOT_KEYS.includes(slotKey)) {
      const graphicSeg = SegmentedControl({
        ariaLabel: t('settings.str.slotGraphicLabel'),
        modelValue: slotCfg.graphic,
        options: [
          { value: 'pill', label: t('settings.str.graphicPill') },
          { value: 'bar', label: t('settings.str.graphicBar') },
          { value: 'text', label: t('settings.str.graphicText') },
        ],
        onUpdateModelValue: (val) => commitCliSlotConfig(slotKey, { graphic: val }),
      });
      disposers.push(() => graphicSeg.destroy());
      styleRows.push(
        h('div', { className: 'canvas-menu-section-row' }, [
          h('span', { className: 'canvas-menu-section-label', text: t('settings.str.slotGraphicLabel') }),
          graphicSeg.el,
        ])
      );
    }

    if (CAPSULE_QUOTA_WINDOW_SLOT_KEYS.includes(slotKey)) {
      const windowCaps = resolveQuotaSlotWindowCapabilities(slotKey, latestQuotas);
      if (windowCaps.hasMultipleWindows) {
        const quotaWindowSeg = SegmentedControl({
          ariaLabel: t('settings.str.slotQuotaWindowLabel'),
          modelValue: slotCfg.quotaWindow || 'both',
          options: [
            { value: 'both', label: t('settings.str.quotaWindowBoth') },
            { value: '5h', label: t('settings.str.quotaWindow5h') },
            { value: 'weekly', label: t('settings.str.quotaWindowWeekly') },
          ],
          onUpdateModelValue: (val) => commitCliSlotConfig(slotKey, { quotaWindow: val }),
        });
        disposers.push(() => quotaWindowSeg.destroy());
        styleRows.push(
          h('div', { className: 'canvas-menu-section-row' }, [
            h('span', {
              className: 'canvas-menu-section-label',
              text: t('settings.str.slotQuotaWindowLabel'),
            }),
            quotaWindowSeg.el,
          ])
        );
      }
    }

    afterContent.push(h('div', { className: 'canvas-menu-section' }, styleRows));

    const stageFamily = resolveMetricStageFamilyForKey(slotKey);
    if (stageFamily && sharedStyleBus) {
      const stageEd = StageRuleEditor({
        family: stageFamily,
        metricStageRules: sharedStyleBus.getMetricStageRules(),
        onPreview: (nextRule) => {
          const nextMap = { ...(sharedStyleBus.getMetricStageRules() || {}) };
          if (!nextRule) delete nextMap[stageFamily];
          else nextMap[stageFamily] = nextRule;
          sharedStyleBus.previewMetricStageRules?.(nextMap);
        },
        onChange: (nextRule) => {
          const nextMap = { ...(sharedStyleBus.getMetricStageRules() || {}) };
          if (!nextRule) delete nextMap[stageFamily];
          else nextMap[stageFamily] = nextRule;
          sharedStyleBus.commitMetricStageRules(cliSection, nextMap);
        },
        onResize: () => canvasMenu.refreshLayout?.(),
      });
      disposers.push(() => stageEd.destroy());
      afterContent.push(stageEd.el);
    }

    canvasMenu.open({
      anchorEl,
      mode: 'replace',
      wide: true,
      title: t('settings.str.canvasSwitchMetricTitle'),
      currentValue: slotKey,
      items: effectiveSlots,
      options,
      afterContent,
      canRemove: effectiveSlots.length > 1,
      minRemoveHint: t('settings.slot.minReached', { min: 1 }),
      onSelect: (nextVal) => {
        const next = applyCanvasSlotSelection(effectiveSlots, slotIdx, nextVal);
        if (next) commitCliSlots(next);
      },
      onRemove: () => {
        if (effectiveSlots.length <= 1) return;
        commitCliSlots(effectiveSlots.filter((_, idx) => idx !== slotIdx));
      },
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  const cliCapsuleToggle = ToggleSwitch({
    ariaLabelKey: 'settings.str.cliCapsuleToggle',
    preset: 'enable',
    modelValue: 'on',
    onUpdateModelValue: (val) => {
      closeCanvasMenu();
      draftEnableCliStatusLine = val !== 'off';
      syncCliSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(cliSection, {
        enableCliStatusLine: draftEnableCliStatusLine,
      });
    },
  });

  const cliPreviewMultiTextEl = h('span', {
    text: t('settings.str.cliPreviewRunning', { count: 1 }),
  });
  const cliPreviewMultiEl = h('span', { className: 'cli-preview-multi' }, [
    h('span', { className: 'cli-preview-dot', 'aria-hidden': 'true', text: '●' }),
    cliPreviewMultiTextEl,
  ]);
  const cliPreviewSlotParts = [];
  const cliPreviewSepEls = [];
  const cliPreviewChildren = [cliPreviewMultiEl];
  let activeCliDrag = null;
  const cliSettleAnimator = createDropSettleAnimator('is-settling', ' scale(1.04)');
  const cliClickSuppressor = createClickSuppressor();

  function resetCliDragVisuals() {
    patchClasses(cliPreviewEl, { 'is-dragging-cli': false });
    for (const parts of cliPreviewSlotParts) {
      patchClasses(parts.slotEl, { 'is-dragging': false, 'is-drag-sibling': false });
      if (parts.slotEl?.style) {
        parts.slotEl.style.transition = '';
        parts.slotEl.style.transform = '';
      }
    }
    for (const sep of cliPreviewSepEls) {
      patchClasses(sep, { 'is-drag-sep': false });
      if (sep?.style) {
        sep.style.transition = '';
        sep.style.transform = '';
      }
    }
  }

  function teardownActiveCliDrag({ revert = false } = {}) {
    if (!activeCliDrag) return;
    const { startSlots, getWorkingSlots, session } = activeCliDrag;
    const moved = session.isMoved();
    activeCliDrag = null;
    session.cancel(true);
    resetCliDragVisuals();
    if (revert && moved && !areSlotListsEqual(startSlots, getWorkingSlots())) {
      draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(startSlots);
      refreshCliPreview();
    }
  }

  function startCliSlotDrag(e, startIdx) {
    if (e && e.button != null && e.button !== 0) return;
    const effectiveSlots = getEffectiveDraftCliSlots();
    if (effectiveSlots.length <= 1 || startIdx < 0 || startIdx >= effectiveSlots.length) return;
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (activeCliDrag) teardownActiveCliDrag({ revert: false });
    cliSettleAnimator.clear();

    const startSlots = [...effectiveSlots];
    const count = startSlots.length;
    const slotEls = cliPreviewSlotParts.slice(0, count).map((p) => p.slotEl);

    const session = startLinearDragReorder(e, {
      axis: 'x',
      items: startSlots,
      startIdx,
      itemEls: slotEls,
      containerEl: cliPreviewEl,
      fallbackSize: 56,
      fallbackGap: 18,
      threshold: 3,
      rubberBandMax: 12,
      crossMax: 4,
      crossRatio: 0.14,
      dragScale: ' scale(1.04)',
      onStart: () => {
        closeCanvasMenu();
        patchClasses(cliPreviewEl, { 'is-dragging-cli': true });
        for (let k = 0; k < count; k += 1) {
          patchClasses(slotEls[k], {
            'is-dragging': k === startIdx,
            'is-drag-sibling': k !== startIdx,
          });
        }
        for (let s = 0; s < count - 1; s += 1) {
          patchClasses(cliPreviewSepEls[s], { 'is-drag-sep': true });
        }
      },
      onPreview: (working) => {
        draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(working);
      },
      onCancel: () => teardownActiveCliDrag({ revert: true }),
      onFinish: ({ moved, changed, targetIdx, finalItems, residualX, residualY }) => {
        const shouldEmitClick = !moved;
        cliClickSuppressor.arm();
        teardownActiveCliDrag({ revert: false });
        if (changed) {
          commitCliSlots(finalItems);
        } else if (shouldEmitClick) {
          openCliSlotMenu(startIdx, startSlots[startIdx], cliPreviewSlotParts[startIdx].slotEl);
        }
        if (moved && cliPreviewSlotParts[targetIdx]?.slotEl) {
          cliSettleAnimator.trigger(cliPreviewSlotParts[targetIdx].slotEl, residualX, residualY);
        }
      },
    });

    activeCliDrag = { startSlots, getWorkingSlots: session.getWorkingItems, session };
  }

  for (let i = 0; i < 6; i += 1) {
    if (i > 0) {
      const sepEl = h('span', {
        className: 'cli-preview-sep',
        'aria-hidden': 'true',
        text: '|',
      });
      cliPreviewSepEls.push(sepEl);
      cliPreviewChildren.push(sepEl);
    }
    const prefixEl = h('span', { className: 'cli-preview-prefix' });
    const valueEl = h('span', { className: 'cli-preview-val' });
    const slotEl = h(
      'span',
      {
        className: 'cli-preview-slot',
        'data-cli-slot-idx': String(i),
        onPointerdown: (e) => startCliSlotDrag(e, i),
        onClick: (e) => {
          if (cliClickSuppressor.consume()) return;
          const effectiveSlots = getEffectiveDraftCliSlots();
          if (i < 0 || i >= effectiveSlots.length) return;
          e?.stopPropagation?.();
          openCliSlotMenu(i, effectiveSlots[i], slotEl);
        },
      },
      [prefixEl, valueEl]
    );
    cliPreviewSlotParts.push({ slotEl, prefixEl, valueEl });
    cliPreviewChildren.push(slotEl);
  }
  const cliPreviewEl = h('div', { className: 'cli-status-preview' }, cliPreviewChildren);

  const cliAddSlot = createCanvasAddSlot({
    dataTarget: 'cli-slot',
    onClick: (btnEl) => {
      const effectiveSlots = getEffectiveDraftCliSlots();
      if (effectiveSlots.length >= 6) return;
      const options = getCapsuleMetricOptions({
        quotas: latestQuotas,
        selectedSlots: effectiveSlots,
      });
      canvasMenu.open({
        anchorEl: btnEl,
        mode: 'add',
        align: 'center',
        title: t('settings.str.canvasAddCliTitle'),
        items: effectiveSlots,
        options,
        onSelect: (nextVal) => {
          if (effectiveSlots.length >= 6 || effectiveSlots.includes(nextVal)) return;
          commitCliSlots([...effectiveSlots, nextVal]);
        },
      });
    },
  });

  const cliStatusFooterEl = h('div', { className: 'cli-status-footer', hidden: true }, [
    cliStatusHintEl,
    cliStatusActionBtn,
  ]);

  const cliStatusDetailEl = h('div', { className: 'cli-statusline-detail' }, [
    cliPreviewEl,
    cliAddSlot.el,
    cliStatusFooterEl,
  ]);

  const cliSection = CollapsibleSection({
    collapsible: false,
    icon: 'terminal',
    title: t('settings.str.cliSection'),
    badgeText: t('settings.str.cliBadge', { count: getEffectiveDraftCliSlots().length }),
    onReset: () => {
      closeCanvasMenu();
      draftEnableCliStatusLine = true;
      draftCliStatusLineSlots = null;
      draftCliSlotConfigs = {};
      syncCliSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(
        cliSection,
        {
          enableCliStatusLine: true,
          cliStatusLineSlots: null,
          cliSlotConfigs: {},
        },
        'settings.resetDone'
      );
    },
    children: [
      h('div', { className: 'settings-inline-row' }, [cliCapsuleLabelEl, cliCapsuleToggle.el]),
      cliStatusDetailEl,
    ],
  });
  patchClasses(cliSection.el, { 'cli-statusline-group': true });
  patchAttr(cliSection.el, 'hidden', true);
  const cliStatusGroupEl = cliSection.el;

  function refreshCliPreview(previewData = null) {
    const effectiveSlots = getEffectiveDraftCliSlots();
    const mockData = previewData || buildDraftTelemetry();
    const { scopedConv, ctxAgent, aggregated } = resolveScopedConversation(
      mockData,
      'all',
      resolveOverlayCtxInspectorAgentId(mockData, 'auto')
    );
    const slotCtx = buildCapsuleSlotContext(mockData, { scopedConv, ctxAgent, aggregated });
    const runningCount = Math.max(
      1,
      Array.isArray(mockData?.runningConversations) ? mockData.runningConversations.length : 1
    );
    patchAttr(
      cliPreviewMultiEl,
      'hidden',
      !isClientTopbarMultiSessionVisible(getTopbarDraft().topbarMultiSessionMode, runningCount)
    );
    patchText(cliPreviewMultiTextEl, t('settings.str.cliPreviewRunning', { count: runningCount }));
    const canReorderCli = effectiveSlots.length > 1;
    patchClasses(cliPreviewEl, {
      'is-cli-reorderable': canReorderCli,
      'is-cli-clickable': effectiveSlots.length >= 1,
    });
    const cliSlotHint = canReorderCli
      ? t('settings.str.capsuleEditHint')
      : t('settings.str.canvasClickSwitchHint');
    for (let i = 0; i < cliPreviewSlotParts.length; i += 1) {
      const parts = cliPreviewSlotParts[i];
      const sepEl = i > 0 ? cliPreviewSepEls[i - 1] : null;
      const key = effectiveSlots[i];
      const visible = Boolean(key);
      patchAttr(parts.slotEl, 'hidden', !visible);
      if (sepEl) patchAttr(sepEl, 'hidden', !visible);
      if (visible) {
        const item = formatCliPreviewSlot(key, slotCtx);
        const isPill = Number.isFinite(item.pillPct);
        patchAttr(parts.slotEl, 'data-metric', key);
        patchAttr(parts.slotEl, 'title', cliSlotHint);
        patchText(parts.prefixEl, item.prefix || '');
        patchText(parts.valueEl, item.text || '');
        patchStyleVar(parts.slotEl, '--cli-pill-pct', isPill ? `${item.pillPct}%` : '');
        patchClasses(parts.slotEl, {
          'is-pill': isPill,
          'tone-good': item.tone === 'good',
          'tone-info': item.tone === 'info',
          'tone-warn': item.tone === 'warn',
          'tone-danger': item.tone === 'danger',
          'tone-accent': item.tone === 'accent',
          'tone-violet': item.tone === 'violet',
          'tone-rose': item.tone === 'rose',
          'tone-muted': item.tone === 'muted',
        });
        applyStageColorVars(parts.slotEl, item.customHex);
      }
    }
  }

  function syncCliSectionVisibility() {
    const cliInstalled = Boolean(latestCliStatusLine?.installed);
    patchAttr(cliSection.el, 'hidden', !(isMountSelected() && cliInstalled));
  }

  function syncCliSectionMeta() {
    const cliInstalled = Boolean(latestCliStatusLine?.installed);
    syncCliSectionVisibility();
    cliCapsuleToggle.setProps({
      modelValue: draftEnableCliStatusLine ? 'on' : 'off',
    });
    patchAttr(cliStatusDetailEl, 'hidden', !draftEnableCliStatusLine);
    const effectiveCliSlots = getEffectiveDraftCliSlots();
    const cliOptions = getCapsuleMetricOptions({
      quotas: latestQuotas,
      selectedSlots: effectiveCliSlots,
    });
    cliAddSlot.setState({
      visible:
        draftEnableCliStatusLine &&
        effectiveCliSlots.length < 6 &&
        hasUnusedOption(effectiveCliSlots, cliOptions),
      ariaLabel: t('settings.str.addCliSlot', { count: effectiveCliSlots.length, max: 6 }),
    });
    cliSection.refs.setBadge(
      draftEnableCliStatusLine
        ? t('settings.str.cliBadge', { count: effectiveCliSlots.length })
        : t('settings.str.cliBadgeOff')
    );
    cliSection.refs.setResetDisabled(
      draftEnableCliStatusLine === true &&
        draftCliStatusLineSlots === null &&
        Object.keys(draftCliSlotConfigs).length === 0
    );
    const cliConfigError = String(latestCliStatusLine?.error || '').trim();
    const preservedCustom = Boolean(latestCliStatusLine?.preservedCustom);
    const isConfigured = Boolean(latestCliStatusLine?.configured);
    const hasInlineSlotFlags = /(?:^|\s)--(?:slots|preset)(?:=|\s|$)/i.test(
      String(latestCliStatusLine?.managedFlags || '')
    );
    const isPausedInCli =
      cliInstalled && !cliConfigError && !preservedCustom && !isConfigured && draftEnableCliStatusLine;
    const cliHintText = cliConfigError
      ? t('settings.str.cliConfigErrorHint', { reason: cliConfigError })
      : preservedCustom
        ? t('settings.str.cliCustomCmdHint')
        : isPausedInCli
          ? t('settings.str.cliPausedHint')
          : hasInlineSlotFlags
            ? t('settings.str.cliFlagsOverrideHint')
            : '';
    patchAttr(cliStatusFooterEl, 'hidden', !cliHintText);
    patchClasses(cliStatusHintEl, { 'is-warn': Boolean(cliConfigError) || preservedCustom || isPausedInCli });
    patchText(cliStatusHintEl, cliHintText);
    activeCliStatusAction = cliConfigError
      ? ''
      : preservedCustom || isPausedInCli
        ? 'force_install'
        : hasInlineSlotFlags
          ? 'clear_flags'
          : '';
    patchAttr(cliStatusActionBtn, 'hidden', !activeCliStatusAction);
    patchClasses(cliStatusActionBtn, { 'is-warn': preservedCustom });
    if (!cliActionBusy && activeCliStatusAction) {
      patchText(
        cliStatusActionBtn,
        preservedCustom
          ? t('settings.str.cliRestoreBtn')
          : isPausedInCli
            ? t('settings.str.cliEnableBtn')
            : t('settings.str.cliClearFlagsBtn')
      );
    }
    refreshCliPreview();
  }

  function renderSettings(settings, { cliStatusLine, quotas }) {
    latestSettings = settings;
    latestCliStatusLine = cliStatusLine;
    latestQuotas = quotas;
    draftEnableCliStatusLine = settings.enableCliStatusLine !== false;
    draftCliStatusLineSlots = normalizeClientCliStatusLineSlots(settings.cliStatusLineSlots);
    draftCliSlotConfigs = normalizeCliSlotConfigs(settings.cliSlotConfigs);
  }

  function refreshLabels() {
    cliSection.refs.setTitle(t('settings.str.cliSection'));
    cliSection.refs.setResetLabel(t('settings.resetBtn'));
    patchText(cliCapsuleLabelEl, t('settings.str.cliCapsuleToggle'));
  }

  function destroy() {
    disposed = true;
    teardownActiveCliDrag({ revert: false });
    cliSettleAnimator.clear();
    cliClickSuppressor.clear();
    cliCapsuleToggle.destroy();
    cliSection.destroy();
  }

  return { el: cliSection.el, section: cliSection, renderSettings, refreshLabels, destroy,
    sync: syncCliSectionMeta, syncVisibility: syncCliSectionVisibility, refreshPreview: refreshCliPreview,
    getEffectiveSlots: getEffectiveDraftCliSlots,
    getDraftSettings: () => ({
      enableCliStatusLine: draftEnableCliStatusLine,
      cliStatusLineSlots: draftCliStatusLineSlots,
      cliSlotConfigs: draftCliSlotConfigs,
    }),
    refs: { cliCapsuleToggle, cliStatusGroupEl, cliStatusDetailEl, cliPreviewEl, cliAddSlot, cliStatusFooterEl, cliStatusHintEl, cliStatusActionBtn } };
}
