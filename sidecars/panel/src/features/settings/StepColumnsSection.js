/**
 * @fileoverview Step-column ordering, token-format draft and real step-table preview.
 */
import { isSameList, hasUnusedOption, createCanvasAddSlot } from './structurePreviewControls.js';
import { h, patchAttr, patchText } from '../../core/domPatch.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { getStepColumnOptions } from '../../registries/stepColumnRegistry.js';
import {
  DEFAULT_STEP_TABLE_COLUMNS as DEFAULT_CLIENT_STEP_COLUMNS,
  DEFAULT_STEP_TOKEN_COMBO_FORMAT as DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT,
  STEP_COLORABLE_COLUMN_KEYS,
  STEP_DENSITY_COLUMN_KEYS,
  STEP_UNIT_COLUMN_KEYS,
  normalizeStepColumnConfigs,
  normalizeStepTableColumns as normalizeClientStepColumns,
  normalizeStepTokenComboFormat as normalizeClientStepTokenComboFormat,
  resolveMetricStageFamilyForKey,
} from '../../../shared/settings-normalization.mjs';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { CollapsibleSection } from '../../components/settings/CollapsibleSection.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import { StepTableWidget } from '../../components/widgets/StepTableWidget.js';

export function StepColumnsSection({
  canvasMenu,
  closeCanvasMenu,
  buildDraftTelemetry,
  isStructureVisible,
  persistStructurePatch,
  onLayoutChange,
  sharedStyleBus = null,
}) {
  let visible = false;
  let draftShowStepTurnRail = false;
  let draftShowStepAgentBadge = true;
  let draftShowStepSpeedColor = false;
  let draftShowStepFilterToolbar = false;
  let draftShowStepSafetyReview = false;
  let draftStepTokenComboFormat = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
  let rawStepTokenComboText = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
  let draftStepColumns = [...DEFAULT_CLIENT_STEP_COLUMNS];
  let draftStepColumnConfigs = {};
  // --- Pane 4: 调用明细字段 (`steps`) ---
  function commitStepColumns(nextCols) {
    draftStepColumns = normalizeClientStepColumns(nextCols);
    sharedStyleBus?.markCustomMutated?.();
    syncStepsSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(stepsSection, { stepTableColumns: draftStepColumns });
  }

  function commitStepColumnConfig(colKey, partial) {
    const prev = draftStepColumnConfigs[colKey] || {};
    const nextEntry = { ...prev, ...partial };
    if (nextEntry.density !== 'compact') delete nextEntry.density;
    if (typeof nextEntry.color !== 'boolean') delete nextEntry.color;
    const nextMap = { ...draftStepColumnConfigs };
    if (Object.keys(nextEntry).length === 0) delete nextMap[colKey];
    else nextMap[colKey] = nextEntry;
    draftStepColumnConfigs = normalizeStepColumnConfigs(nextMap);
    sharedStyleBus?.markCustomMutated?.();
    syncStepsSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(stepsSection, { stepColumnConfigs: draftStepColumnConfigs });
  }

  function openStepColumnMenu(colIdx, colKey, thEl) {
    const options = getStepColumnOptions(draftStepTokenComboFormat);
    const disposers = [];
    const afterContent = [];
    const colCfg = draftStepColumnConfigs[colKey] || {};
    const canColor = STEP_COLORABLE_COLUMN_KEYS.includes(colKey);
    const canUnit = STEP_UNIT_COLUMN_KEYS.includes(colKey);
    const canDensity = STEP_DENSITY_COLUMN_KEYS.includes(colKey);
    const stageFamily = resolveMetricStageFamilyForKey(colKey);

    if (canColor || canDensity) {
      const styleRows = [];
      if (canColor) {
        const isSpeedCol = colKey === 'tps' || colKey === 'stream_tps';
        const isColorOn =
          typeof colCfg.color === 'boolean'
            ? colCfg.color
            : isSpeedCol
              ? draftShowStepSpeedColor || Boolean(sharedStyleBus?.getMetricStageRules?.()?.speed)
              : true;
        const colorSw = ToggleSwitch({
          preset: 'enable',
          ariaLabel: t('settings.str.stepColColorLabel'),
          modelValue: isColorOn ? 'on' : 'off',
          onUpdateModelValue: (val) => commitStepColumnConfig(colKey, { color: val !== 'off' }),
        });
        disposers.push(() => colorSw.destroy());
        styleRows.push(
          h('div', { className: 'canvas-menu-section-row' }, [
            h('span', {
              className: 'canvas-menu-section-label',
              text: t('settings.str.stepColColorLabel'),
            }),
            colorSw.el,
          ])
        );
      }
      if (canDensity) {
        const densityLabel = t(
          canUnit ? 'settings.str.stepColDensityLabel' : 'settings.str.slotDensityLabel'
        );
        const unitSeg = SegmentedControl({
          ariaLabel: densityLabel,
          modelValue: colCfg.density === 'compact' ? 'compact' : 'full',
          options: [
            { value: 'full', label: t('settings.str.densityFull') },
            { value: 'compact', label: t('settings.str.densityCompact') },
          ],
          onUpdateModelValue: (val) => commitStepColumnConfig(colKey, { density: val }),
        });
        disposers.push(() => unitSeg.destroy());
        styleRows.push(
          h('div', { className: 'canvas-menu-section-row' }, [
            h('span', {
              className: 'canvas-menu-section-label',
              text: densityLabel,
            }),
            unitSeg.el,
          ])
        );
      }
      afterContent.push(h('div', { className: 'canvas-menu-section' }, styleRows));
    }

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
          sharedStyleBus.commitMetricStageRules(stepsSection, nextMap);
        },
        onResize: () => canvasMenu.refreshLayout?.(),
      });
      disposers.push(() => stageEd.destroy());
      afterContent.push(stageEd.el);
    }

    canvasMenu.open({
      anchorEl: thEl,
      mode: 'replace',
      wide: afterContent.length > 0,
      title: t('settings.str.canvasSwitchColTitle'),
      currentValue: colKey,
      items: draftStepColumns,
      options,
      afterContent: afterContent.length > 0 ? afterContent : null,
      canRemove: draftStepColumns.length > 2,
      minRemoveHint: t('settings.slot.minReached', { min: 2 }),
      onSelect: (nextVal) => {
        const next = applyCanvasSlotSelection(draftStepColumns, colIdx, nextVal);
        if (next) commitStepColumns(next);
      },
      onRemove: () => {
        if (draftStepColumns.length <= 2) return;
        commitStepColumns(draftStepColumns.filter((_, idx) => idx !== colIdx));
      },
      onCloseCleanup: () => {
        for (const fn of disposers) fn();
      },
    });
  }

  const stepTablePreview = StepTableWidget({
    standalone: true,
    interactiveBadges: false,
    onDragStart: closeCanvasMenu,
    onClickColumn: openStepColumnMenu,
    onPreviewColumns: (previewCols) => {
      draftStepColumns = normalizeClientStepColumns(previewCols);
    },
    onReorderColumns: commitStepColumns,
  });

  const stepColAddSlot = createCanvasAddSlot({
    dataTarget: 'step-column',
    onClick: (btnEl) => {
      if (draftStepColumns.length >= 14) return;
      const options = getStepColumnOptions(draftStepTokenComboFormat);
      canvasMenu.open({
        anchorEl: btnEl,
        mode: 'add',
        align: 'center',
        title: t('settings.str.canvasAddColTitle'),
        items: draftStepColumns,
        options,
        onSelect: (nextVal) => {
          if (draftStepColumns.length >= 14 || draftStepColumns.includes(nextVal)) return;
          commitStepColumns([...draftStepColumns, nextVal]);
        },
      });
    },
  });

  const stepsPreviewCanvas = h('div', { className: 'structure-preview-canvas' }, [
    stepTablePreview.el,
    stepColAddSlot.el,
  ]);

  const stepTurnRailLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.stepTurnRailToggle'),
  });
  const stepAgentBadgeLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.stepAgentBadgeToggle'),
  });
  const stepFilterToolbarLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.stepFilterToolbarToggle'),
  });
  const stepSafetyReviewLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.stepSafetyReviewToggle'),
  });
  const stepSafetyReviewHintEl = h('span', {
    className: 'settings-hint-text',
    text: t('settings.str.stepSafetyReviewHint'),
  });
  const stepTokenComboLabelEl = h('span', {
    className: 'form-label',
    text: t('settings.str.stepTokenComboLabel'),
  });
  const stepTokenComboHintEl = h('span', {
    className: 'settings-hint-text',
    text: t('settings.str.stepTokenComboHint'),
  });

  const stepTurnRailToggle = ToggleSwitch({
    ariaLabelKey: 'settings.str.stepTurnRailToggle',
    preset: 'visibility',
    modelValue: 'hide',
    onUpdateModelValue: (val) => {
      draftShowStepTurnRail = val !== 'hide';
      syncStepsSectionMeta();
      void persistStructurePatch(stepsSection, {
        showStepTurnRail: draftShowStepTurnRail,
      });
    },
  });

  const stepAgentBadgeToggle = ToggleSwitch({
    ariaLabelKey: 'settings.str.stepAgentBadgeToggle',
    preset: 'visibility',
    modelValue: 'show',
    onUpdateModelValue: (val) => {
      draftShowStepAgentBadge = val !== 'hide';
      syncStepsSectionMeta();
      void persistStructurePatch(stepsSection, {
        showStepAgentBadge: draftShowStepAgentBadge,
      });
    },
  });

  const stepFilterToolbarToggle = ToggleSwitch({
    ariaLabelKey: 'settings.str.stepFilterToolbarToggle',
    preset: 'enable',
    modelValue: 'off',
    onUpdateModelValue: (val) => {
      draftShowStepFilterToolbar = val !== 'off';
      syncStepsSectionMeta();
      void persistStructurePatch(stepsSection, {
        showStepFilterToolbar: draftShowStepFilterToolbar,
      });
    },
  });

  const stepSafetyReviewToggle = ToggleSwitch({
    ariaLabelKey: 'settings.str.stepSafetyReviewToggle',
    preset: 'enable',
    modelValue: 'off',
    onUpdateModelValue: (val) => {
      draftShowStepSafetyReview = val !== 'off';
      syncStepsSectionMeta();
      void persistStructurePatch(stepsSection, {
        showStepSafetyReview: draftShowStepSafetyReview,
      });
    },
  });

  function commitStepTokenComboInput() {
    const rawTrimmed = String(stepTokenComboInput.value || '').trim();
    const normFmt = normalizeClientStepTokenComboFormat(rawTrimmed);
    rawStepTokenComboText = normFmt;
    draftStepTokenComboFormat = normFmt;
    stepTokenComboInput.value = normFmt;
    if (rawTrimmed && !draftStepColumns.includes('tokens_custom')) {
      const comboIdx = draftStepColumns.findIndex(
        (k) => k === 'tokens_combo' || k === 'tokens_io_cache'
      );
      if (comboIdx >= 0) {
        const nextCols = [...draftStepColumns];
        nextCols[comboIdx] = 'tokens_custom';
        draftStepColumns = normalizeClientStepColumns(nextCols);
      } else {
        draftStepColumns = normalizeClientStepColumns([...draftStepColumns, 'tokens_custom']);
      }
    }
    syncStepsSectionMeta();
    onLayoutChange?.();
    void persistStructurePatch(stepsSection, {
      stepTokenComboFormat: draftStepTokenComboFormat,
      stepTableColumns: draftStepColumns,
    });
  }

  const stepTokenComboInput = h('input', {
    type: 'text',
    className: 'settings-text-input',
    spellcheck: 'false',
    value: rawStepTokenComboText,
    placeholder: t('settings.str.stepTokenComboPlaceholder'),
    'aria-label': t('settings.str.stepTokenComboLabel'),
    onInput: () => {
      rawStepTokenComboText = stepTokenComboInput.value;
      draftStepTokenComboFormat = normalizeClientStepTokenComboFormat(rawStepTokenComboText);
      refreshStepsPreview();
    },
    onChange: () => {
      commitStepTokenComboInput();
    },
    onKeydown: (e) => {
      if (e?.key === 'Enter') {
        e.preventDefault();
        stepTokenComboInput.blur();
      }
    },
  });

  const stepsSection = CollapsibleSection({
    collapsible: false,
    icon: 'table',
    title: t('settings.str.stepsSection'),
    badgeText: t('settings.str.stepsBadge', { count: draftStepColumns.length }),
    onReset: () => {
      closeCanvasMenu();
      draftShowStepTurnRail = false;
      draftShowStepAgentBadge = true;
      draftShowStepSpeedColor = false;
      draftShowStepFilterToolbar = false;
      draftShowStepSafetyReview = false;
      draftStepTokenComboFormat = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
      rawStepTokenComboText = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
      stepTokenComboInput.value = DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT;
      draftStepColumns = [...DEFAULT_CLIENT_STEP_COLUMNS];
      draftStepColumnConfigs = {};
      syncStepsSectionMeta();
      onLayoutChange?.();
      void persistStructurePatch(
        stepsSection,
        {
          showStepTurnRail: false,
          showStepAgentBadge: true,
          showStepSpeedColor: false,
          showStepFilterToolbar: false,
          showStepSafetyReview: false,
          stepTokenComboFormat: DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT,
          stepTableColumns: [...DEFAULT_CLIENT_STEP_COLUMNS],
          stepColumnConfigs: {},
        },
        'settings.resetDone'
      );
    },
    children: [
      stepsPreviewCanvas,
      h('div', { className: 'settings-divider' }),
      h('div', { className: 'settings-inline-row' }, [
        stepTurnRailLabelEl,
        stepTurnRailToggle.el,
      ]),
      h('div', { className: 'settings-inline-row' }, [
        stepAgentBadgeLabelEl,
        stepAgentBadgeToggle.el,
      ]),
      h('div', { className: 'settings-inline-row' }, [
        stepFilterToolbarLabelEl,
        stepFilterToolbarToggle.el,
      ]),
      h('div', { className: 'settings-inline-row' }, [
        stepSafetyReviewLabelEl,
        stepSafetyReviewToggle.el,
      ]),
      stepSafetyReviewHintEl,
      h('div', { className: 'settings-divider' }),
      h('div', { className: 'form-row' }, [
        stepTokenComboLabelEl,
        stepTokenComboInput,
        stepTokenComboHintEl,
      ]),
    ],
  });

  function refreshStepsPreview() {
    if (!isStructureVisible() || !visible) return;
    const mockData = buildDraftTelemetry();
    const mockSteps = mockData.activeConversation?.recentSteps || [];
    const previewCols =
      document?.activeElement === stepTokenComboInput &&
      String(rawStepTokenComboText || '').trim() &&
      !draftStepColumns.includes('tokens_custom')
        ? normalizeClientStepColumns(
            draftStepColumns.some((k) => k === 'tokens_combo' || k === 'tokens_io_cache')
              ? draftStepColumns.map((k) =>
                  k === 'tokens_combo' || k === 'tokens_io_cache' ? 'tokens_custom' : k
                )
              : [...draftStepColumns, 'tokens_custom']
          )
        : draftStepColumns;
    stepTablePreview.refs.renderStepTable(
      mockSteps,
      'mock-preview-conv',
      previewCols,
      getEffectiveLocale(),
      {
        effectiveScopes: ['all'],
        hasSubagents: true,
        isMergedMultiAgents: true,
        showStepTurnRail: draftShowStepTurnRail,
        showStepAgentBadge: draftShowStepAgentBadge,
        showStepSpeedColor: draftShowStepSpeedColor,
        showStepSafetyReview: draftShowStepSafetyReview,
        stepTokenComboFormat: draftStepTokenComboFormat,
        displaySettings: mockData.settings,
    }
    );
  }

  function syncStepsSectionMeta() {
    stepTurnRailToggle.setProps({
      modelValue: draftShowStepTurnRail ? 'show' : 'hide',
    });
    stepAgentBadgeToggle.setProps({
      modelValue: draftShowStepAgentBadge ? 'show' : 'hide',
    });
    stepFilterToolbarToggle.setProps({
      modelValue: draftShowStepFilterToolbar ? 'on' : 'off',
    });
    stepSafetyReviewToggle.setProps({
      modelValue: draftShowStepSafetyReview ? 'on' : 'off',
    });
    if (document?.activeElement !== stepTokenComboInput) {
      stepTokenComboInput.value = rawStepTokenComboText;
    }
    const stepOptions = getStepColumnOptions(draftStepTokenComboFormat);
    stepColAddSlot.setState({
      visible:
        draftStepColumns.length < 14 && hasUnusedOption(draftStepColumns, stepOptions),
      ariaLabel: t('settings.str.addStepCol', { count: draftStepColumns.length, max: 14 }),
    });
    stepsSection.refs.setBadge(t('settings.str.stepsBadge', { count: draftStepColumns.length }));
    const isDefault =
      draftShowStepTurnRail === false &&
      draftShowStepAgentBadge === true &&
      draftShowStepSpeedColor === false &&
      draftShowStepFilterToolbar === false &&
      draftShowStepSafetyReview === false &&
      draftStepTokenComboFormat === DEFAULT_CLIENT_STEP_TOKEN_COMBO_FORMAT &&
      Object.keys(draftStepColumnConfigs).length === 0 &&
      isSameList(draftStepColumns, DEFAULT_CLIENT_STEP_COLUMNS);
    stepsSection.refs.setResetDisabled(isDefault);
    refreshStepsPreview();
  }

  function getDraftSettings() {
    return { showStepTurnRail: draftShowStepTurnRail, showStepAgentBadge: draftShowStepAgentBadge,
      showStepSpeedColor: draftShowStepSpeedColor, showStepFilterToolbar: draftShowStepFilterToolbar,
      showStepSafetyReview: draftShowStepSafetyReview, stepTokenComboFormat: draftStepTokenComboFormat,
      stepTableColumns: draftStepColumns, stepColumnConfigs: draftStepColumnConfigs };
  }

  function renderSettings(settings) {
    draftShowStepTurnRail = settings.showStepTurnRail === true;
    draftShowStepAgentBadge = settings.showStepAgentBadge !== false;
    draftShowStepSpeedColor = settings.showStepSpeedColor === true;
    draftShowStepFilterToolbar = settings.showStepFilterToolbar === true;
    draftShowStepSafetyReview = settings.showStepSafetyReview === true;
    draftStepTokenComboFormat = normalizeClientStepTokenComboFormat(
      settings.stepTokenComboFormat
    );
    rawStepTokenComboText = draftStepTokenComboFormat;
    draftStepColumns = normalizeClientStepColumns(settings.stepTableColumns);
    draftStepColumnConfigs = normalizeStepColumnConfigs(settings.stepColumnConfigs);
  }

  function refreshLabels() {
    stepsSection.refs.setTitle(t('settings.str.stepsSection'));
    stepsSection.refs.setResetLabel(t('settings.resetBtn'));
    patchText(stepTurnRailLabelEl, t('settings.str.stepTurnRailToggle'));
    patchText(stepAgentBadgeLabelEl, t('settings.str.stepAgentBadgeToggle'));
    patchText(stepFilterToolbarLabelEl, t('settings.str.stepFilterToolbarToggle'));
    stepFilterToolbarToggle.setProps({ ariaLabel: t('settings.str.stepFilterToolbarToggle') });
    patchText(stepSafetyReviewLabelEl, t('settings.str.stepSafetyReviewToggle'));
    patchText(stepSafetyReviewHintEl, t('settings.str.stepSafetyReviewHint'));
    stepSafetyReviewToggle.setProps({ ariaLabel: t('settings.str.stepSafetyReviewToggle') });
    patchText(stepTokenComboLabelEl, t('settings.str.stepTokenComboLabel'));
    patchText(stepTokenComboHintEl, t('settings.str.stepTokenComboHint'));
    patchAttr(stepTokenComboInput, 'placeholder', t('settings.str.stepTokenComboPlaceholder'));
    patchAttr(stepTokenComboInput, 'aria-label', t('settings.str.stepTokenComboLabel'));
  }

  function setVisible(next) {
    visible = next;
    patchAttr(stepsSection.el, 'hidden', !next);
  }

  function destroy() {
    stepTablePreview.destroy();
    stepTurnRailToggle.destroy();
    stepAgentBadgeToggle.destroy();
    stepFilterToolbarToggle.destroy();
    stepSafetyReviewToggle.destroy();
    stepsSection.destroy();
  }

  return { el: stepsSection.el, section: stepsSection, renderSettings, refreshLabels, setVisible, getDraftSettings,
    refreshPreview: refreshStepsPreview, sync: syncStepsSectionMeta, destroy,
    pause: () => stepTablePreview.refs.hideTurnTip(),
    refs: { stepTablePreview, stepColAddSlot, stepTurnRailToggle, stepAgentBadgeToggle, stepFilterToolbarToggle, stepSafetyReviewToggle } };
}
