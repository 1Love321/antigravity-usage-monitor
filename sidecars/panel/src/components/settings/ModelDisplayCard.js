/**
 * @fileoverview Model identifier formatting card (`ModelDisplayCard.js`).
 * Uses native `SettingRow` controls for naming style (`label` / `upstream`),
 * host placeholder code (`off` / `append` / `only`), vendor prefix stripping,
 * and reasoning effort stripping.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  DEFAULT_MODEL_PLACEHOLDER_CODE_MODE,
  normalizeModelDisplayMode,
  normalizeModelPlaceholderCodeMode,
  resolveEffectiveModelDisplaySettings,
} from '../../../shared/settings-normalization.mjs';
import { CustomSelect } from '../ui/CustomSelect.js';
import { Panel } from '../ui/Panel.js';
import { SegmentedControl } from '../ui/SegmentedControl.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';
import { SettingRow } from './SettingRow.js';

function splitSelectOptionLabel(rawText) {
  const str = String(rawText || '').trim();
  const match = str.match(/^(.+?)\s*[(（](.+)[)）]$/);
  if (!match) {
    return { label: str, shortLabel: str, subLabel: '' };
  }
  const title = match[1].trim();
  return {
    label: title,
    shortLabel: title,
    subLabel: match[2].trim(),
  };
}

function getStepModelDisplayOptions() {
  return [
    { value: 'label', ...splitSelectOptionLabel(t('settings.oth.modelLabel')) },
    { value: 'upstream', ...splitSelectOptionLabel(t('settings.oth.modelUpstream')) },
  ];
}

function getModelCodeOptions() {
  return [
    { value: 'off', label: t('settings.oth.modelCodeOff') },
    { value: 'append', label: t('settings.oth.modelCodeAppend') },
    { value: 'only', label: t('settings.oth.modelCodeOnly') },
  ];
}

export const ModelDisplayCard = defineComponent({
  name: 'ModelDisplayCard',
  setup({ props, onCleanup }) {
    const onSavePatch = typeof props.onSavePatch === 'function' ? props.onSavePatch : null;
    const statusEl = props.statusEl || null;

    let draftBaseMode = 'label';
    let draftHideVendorPrefix = false;
    let draftPlaceholderCodeMode = DEFAULT_MODEL_PLACEHOLDER_CODE_MODE;
    let draftHideEffortSuffix = false;

    const titleEl = h('span', { text: t('settings.oth.modelTitle') });
    const modeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.modelModeLabel'),
    });

    const stepModelSelect = CustomSelect({
      ariaLabel: t('settings.oth.modelModeLabel'),
      modelValue: 'label',
      options: getStepModelDisplayOptions(),
      onUpdateModelValue: async (val) => {
        const norm = normalizeModelDisplayMode(val);
        draftBaseMode = norm === 'upstream_compact' ? 'upstream' : norm;
        if (norm === 'upstream_compact') {
          draftHideVendorPrefix = true;
          hidePrefixToggle.setProps({ modelValue: 'on' });
        }
        stepModelSelect.setValue(draftBaseMode);
        await onSavePatch?.({
          modelDisplayMode: draftBaseMode,
          showUpstreamModel: draftBaseMode === 'upstream',
          modelHideVendorPrefix: draftHideVendorPrefix,
        });
      },
    });

    const codeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.modelCodeLabel'),
    });
    const codeDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.modelCodeDesc'),
    });
    const placeholderCodeSeg = SegmentedControl({
      ariaLabel: t('settings.oth.modelCodeLabel'),
      modelValue: DEFAULT_MODEL_PLACEHOLDER_CODE_MODE,
      options: getModelCodeOptions(),
      onUpdateModelValue: async (val) => {
        draftPlaceholderCodeMode = normalizeModelPlaceholderCodeMode(val);
        placeholderCodeSeg.setProps({ modelValue: draftPlaceholderCodeMode });
        await onSavePatch?.({ modelPlaceholderCodeMode: draftPlaceholderCodeMode });
      },
    });

    const hidePrefixLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.modelHidePrefixLabel'),
    });
    const hidePrefixDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.modelHidePrefixDesc'),
    });
    const hidePrefixToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.modelHidePrefixLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        draftHideVendorPrefix = val === 'on';
        hidePrefixToggle.setProps({ modelValue: draftHideVendorPrefix ? 'on' : 'off' });
        await onSavePatch?.({
          modelDisplayMode: draftBaseMode,
          showUpstreamModel: draftBaseMode === 'upstream',
          modelHideVendorPrefix: draftHideVendorPrefix,
        });
      },
    });

    const hideEffortLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.modelHideEffortLabel'),
    });
    const hideEffortDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.modelHideEffortDesc'),
    });
    const hideEffortToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.modelHideEffortLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        draftHideEffortSuffix = val === 'on';
        hideEffortToggle.setProps({ modelValue: draftHideEffortSuffix ? 'on' : 'off' });
        await onSavePatch?.({ modelHideEffortSuffix: draftHideEffortSuffix });
      },
    });

    const rootEl = Panel({
      headerClass: 'settings-panel-header',
      title: [createSvgIcon('sliders', { size: 13 }), titleEl],
      actions: statusEl,
      content: [
        SettingRow({
          label: modeLabelEl,
          control: stepModelSelect.el,
          inline: true,
          wrapNarrow: true,
        }).el,
        SettingRow({
          label: codeLabelEl,
          subtitle: codeDescEl,
          control: placeholderCodeSeg.el,
          inline: true,
          wrapNarrow: true,
          className: 'model-display-option-row',
        }).el,
        SettingRow({
          label: hidePrefixLabelEl,
          subtitle: hidePrefixDescEl,
          control: hidePrefixToggle.el,
          inline: true,
          wrapNarrow: true,
          className: 'model-display-option-row',
        }).el,
        SettingRow({
          label: hideEffortLabelEl,
          subtitle: hideEffortDescEl,
          control: hideEffortToggle.el,
          inline: true,
          wrapNarrow: true,
          className: 'model-display-option-row',
        }).el,
      ],
    }).el;

    function renderSettings(settings) {
      if (!settings) return;
      const eff = resolveEffectiveModelDisplaySettings(settings);
      draftBaseMode = eff.baseMode;
      draftHideVendorPrefix = eff.modelHideVendorPrefix;
      draftPlaceholderCodeMode = eff.modelPlaceholderCodeMode;
      draftHideEffortSuffix = eff.modelHideEffortSuffix;

      stepModelSelect.setProps({
        ariaLabel: t('settings.oth.modelModeLabel'),
        modelValue: draftBaseMode,
        options: getStepModelDisplayOptions(),
      });
      placeholderCodeSeg.setProps({
        ariaLabel: t('settings.oth.modelCodeLabel'),
        modelValue: draftPlaceholderCodeMode,
        options: getModelCodeOptions(),
      });
      hidePrefixToggle.setProps({
        modelValue: draftHideVendorPrefix ? 'on' : 'off',
      });
      hideEffortToggle.setProps({
        modelValue: draftHideEffortSuffix ? 'on' : 'off',
      });
    }

    function refreshLabels() {
      patchText(titleEl, t('settings.oth.modelTitle'));
      patchText(modeLabelEl, t('settings.oth.modelModeLabel'));
      patchText(codeLabelEl, t('settings.oth.modelCodeLabel'));
      patchText(codeDescEl, t('settings.oth.modelCodeDesc'));
      patchText(hidePrefixLabelEl, t('settings.oth.modelHidePrefixLabel'));
      patchText(hidePrefixDescEl, t('settings.oth.modelHidePrefixDesc'));
      patchText(hideEffortLabelEl, t('settings.oth.modelHideEffortLabel'));
      patchText(hideEffortDescEl, t('settings.oth.modelHideEffortDesc'));
      stepModelSelect.setProps({
        ariaLabel: t('settings.oth.modelModeLabel'),
        modelValue: draftBaseMode,
        options: getStepModelDisplayOptions(),
      });
      placeholderCodeSeg.setProps({
        ariaLabel: t('settings.oth.modelCodeLabel'),
        modelValue: draftPlaceholderCodeMode,
        options: getModelCodeOptions(),
      });
      hidePrefixToggle.setProps({
        modelValue: draftHideVendorPrefix ? 'on' : 'off',
      });
      hideEffortToggle.setProps({
        modelValue: draftHideEffortSuffix ? 'on' : 'off',
      });
    }

    onCleanup(() => {
      stepModelSelect.destroy();
      placeholderCodeSeg.destroy();
      hidePrefixToggle.destroy();
      hideEffortToggle.destroy();
    });

    return {
      el: rootEl,
      refs: {
        stepModelSelect,
        placeholderCodeSeg,
        hidePrefixToggle,
        hideEffortToggle,
        renderSettings,
        refreshLabels,
      },
    };
  },
});
