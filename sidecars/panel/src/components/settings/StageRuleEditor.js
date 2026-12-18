/**
 * @fileoverview In-place Global 3-4 Stage Color & Threshold Editor (`StageRuleEditor.js`)
 * and single Context Channel Color Picker.
 * Mounted directly inside `CanvasSlotMenu` across Mount / Hover / Overview / Steps tabs;
 * mutates the shared global `metricStageRules` or `contextChannelColors` draft immediately.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchStyleVar,
  patchText,
} from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { CustomColorPicker, normalizeHexColor } from '../ui/CustomColorPicker.js';
import { CustomNumberInput } from '../ui/CustomNumberInput.js';
import { SegmentedControl } from '../ui/SegmentedControl.js';
import {
  METRIC_STAGE_FAMILY_DEFS,
  STAGE_COLOR_TOKENS,
  getDefaultMetricStageRule,
  isDefaultMetricStageRule,
  normalizeSingleMetricStageRule,
  resolveMetricStageRule,
} from '../../../shared/settings-normalization.mjs';

const STAGE_TOKEN_LABELS = Object.freeze({
  ok: 'settings.str.stageTokOk',
  info: 'settings.str.stageTokInfo',
  warn: 'settings.str.stageTokWarn',
  danger: 'settings.str.stageTokDanger',
  accent: 'settings.str.stageTokAccent',
  violet: 'settings.str.stageTokViolet',
  rose: 'settings.str.stageTokRose',
  none: 'settings.str.stageTokNone',
});

const CHANNEL_PRESET_HEXES = Object.freeze([
  '#34d399',
  '#38bdf8',
  '#60a5fa',
  '#818cf8',
  '#a78bfa',
  '#f472b6',
  '#fb7185',
  '#fb923c',
  '#facc15',
]);

function formatThresholdText(val, precision = 0, unit = '') {
  const num = Number(val);
  if (!Number.isFinite(num)) return '--';
  const numStr = precision > 0 ? String(Number(num.toFixed(precision))) : String(Math.round(num));
  return unit ? `${numStr}${unit}` : numStr;
}

function buildStageRangeLabel(def, thresholds, index, count) {
  const unit = def?.unit || '';
  const prec = def?.precision ?? 0;
  if (def?.direction === 'asc') {
    if (index === 0) {
      return `≥ ${formatThresholdText(thresholds[0], prec, unit)}`;
    }
    if (index === count - 1) {
      return `< ${formatThresholdText(thresholds[count - 2], prec, unit)}`;
    }
    return `≥ ${formatThresholdText(thresholds[index], prec, unit)}`;
  }
  if (index === 0) {
    return `< ${formatThresholdText(thresholds[0], prec, unit)}`;
  }
  if (index === count - 1) {
    return `≥ ${formatThresholdText(thresholds[count - 2], prec, unit)}`;
  }
  return `< ${formatThresholdText(thresholds[index], prec, unit)}`;
}

function applyDotAppearance(dotEl, colorValue) {
  const isCustomHex = typeof colorValue === 'string' && colorValue.startsWith('#');
  const isNone = !colorValue || colorValue === 'none';
  const classMap = {
    'is-none': isNone,
  };
  for (const tok of STAGE_COLOR_TOKENS) {
    if (tok !== 'none') {
      classMap[`tok-${tok}`] = colorValue === tok;
    }
  }
  patchClasses(dotEl, classMap);
  patchStyleVar(dotEl, '--stage-swatch-bg', isCustomHex ? colorValue : '');
}

export const StageRuleEditor = defineComponent({
  name: 'StageRuleEditor',
  setup({ props, onCleanup }) {
    const isChannelMode = Boolean(props?.channelKey);
    const onChange = typeof props?.onChange === 'function' ? props.onChange : () => {};
    const onPreview = typeof props?.onPreview === 'function' ? props.onPreview : null;
    const onResize = typeof props?.onResize === 'function' ? props.onResize : () => {};
    const standalone = Boolean(props?.standalone);

    const rootEl = h('div', {
      className: standalone ? 'stage-rule-editor is-standalone' : 'stage-rule-editor',
    });

    if (isChannelMode) {
      let currentHex = normalizeHexColor(props?.currentColor) || '';
      let customPickerOpen = false;

      const titleEl = h('span', { className: 'stage-rule-title' }, [
        createSvgIcon('palette', { size: 12 }),
        h('span', { text: props?.title || t('settings.str.ctxColorTitle') }),
      ]);
      const resetBtn = h('button', {
        type: 'button',
        className: 'stage-rule-reset-btn',
        text: t('settings.str.stageReset'),
        onClick: (e) => {
          e.stopPropagation();
          currentHex = '';
          customPickerOpen = false;
          syncChannelUi();
          onChange('');
          onResize();
        },
      });
      const headEl = h('div', { className: 'stage-rule-head' }, [titleEl, resetBtn]);

      const swatchBtns = [];
      const swatchBar = h('div', { className: 'stage-swatch-bar' });
      for (const hex of CHANNEL_PRESET_HEXES) {
        const checkIcon = createSvgIcon('check', { size: 10 });
        patchAttr(checkIcon, 'hidden', true);
        const btn = h(
          'button',
          {
            type: 'button',
            className: 'stage-swatch-dot',
            title: hex,
            'aria-label': hex,
            onClick: (e) => {
              e.stopPropagation();
              currentHex = hex;
              customPickerOpen = false;
              syncChannelUi();
              onChange(hex);
              onResize();
            },
          },
          [checkIcon]
        );
        patchStyleVar(btn, '--stage-swatch-bg', hex);
        swatchBtns.push({ hex, btn, checkIcon });
        swatchBar.appendChild(btn);
      }

      const customCheckIcon = createSvgIcon('check', { size: 10 });
      patchAttr(customCheckIcon, 'hidden', true);
      const customDotBtn = h(
        'button',
        {
          type: 'button',
          className: 'stage-swatch-dot is-custom-trigger',
          title: t('settings.str.stageCustomHex'),
          'aria-label': t('settings.str.stageCustomHex'),
          onClick: (e) => {
            e.stopPropagation();
            customPickerOpen = !customPickerOpen;
            if (customPickerOpen && currentHex) {
              customPicker.setValue(currentHex);
            }
            syncChannelUi();
            onResize();
          },
        },
        [customCheckIcon]
      );
      swatchBar.appendChild(customDotBtn);

      const customPicker = CustomColorPicker({
        value: currentHex || '#38bdf8',
        hidden: true,
        onPreview: (hex) => {
          currentHex = hex;
          syncChannelUi();
          onPreview?.(hex);
        },
        onChange: (hex) => {
          currentHex = hex;
          syncChannelUi();
          onChange(hex);
        },
      });

      const swatchPanel = h('div', { className: 'stage-swatch-panel' }, [
        swatchBar,
        customPicker.el,
      ]);

      function syncChannelUi() {
        let matchedPreset = false;
        for (const entry of swatchBtns) {
          const active = currentHex === entry.hex;
          if (active) matchedPreset = true;
          patchClasses(entry.btn, { 'is-active': active });
          patchAttr(entry.checkIcon, 'hidden', !active);
        }
        const isCustomActive = Boolean(currentHex && !matchedPreset);
        patchClasses(customDotBtn, {
          'is-active': isCustomActive || customPickerOpen,
          'is-has-custom': isCustomActive,
        });
        patchStyleVar(customDotBtn, '--stage-swatch-bg', isCustomActive ? currentHex : '');
        patchAttr(customCheckIcon, 'hidden', !isCustomActive);
        customPicker.setHidden(!customPickerOpen);
        if (currentHex) {
          customPicker.setValue(currentHex);
        }
        patchAttr(resetBtn, 'disabled', !currentHex);
      }

      rootEl.appendChild(headEl);
      rootEl.appendChild(swatchPanel);
      syncChannelUi();

      onCleanup(() => {
        customPicker.destroy();
      });

      return { el: rootEl };
    }

    // --- 6-family Global 3-4 Stage Color & Threshold Mode ---
    const family = props?.family || 'speed';
    const def = METRIC_STAGE_FAMILY_DEFS[family] || METRIC_STAGE_FAMILY_DEFS.speed;
    let rule = resolveMetricStageRule(family, { metricStageRules: props?.metricStageRules });
    let activeStageIdx = -1;
    let stageCustomOpen = false;

    const childComponents = [];

    const countSeg = SegmentedControl({
      ariaLabel: t('settings.str.stageCountAria'),
      modelValue: String(rule.stagesCount),
      options: [
        { value: '3', label: t('settings.str.stageCount3') },
        { value: '4', label: t('settings.str.stageCount4') },
      ],
      onUpdateModelValue: (val) => {
        const nextCount = val === '4' ? 4 : 3;
        if (nextCount === rule.stagesCount) return;
        const nextThresholds = [...rule.thresholds];
        const nextColors = [...rule.colors];
        if (nextCount === 4) {
          const lastT = nextThresholds[nextThresholds.length - 1] ?? def.min;
          const prevT = nextThresholds[nextThresholds.length - 2] ?? def.max;
          const mid =
            def.direction === 'asc'
              ? Math.max(def.min, Number(((lastT + def.min) / 2).toFixed(def.precision)))
              : Math.min(def.max, Number((lastT + Math.max(def.step, lastT - prevT)).toFixed(def.precision)));
          nextThresholds.push(mid);
          nextColors.splice(nextColors.length - 1, 0, 'info');
        } else {
          nextThresholds.splice(2);
          nextColors.splice(1, 1);
        }
        rule = normalizeSingleMetricStageRule(family, {
          stagesCount: nextCount,
          thresholds: nextThresholds,
          colors: nextColors,
        });
        if (activeStageIdx >= rule.stagesCount) activeStageIdx = -1;
        rebuildStageRows();
        syncSwatchPanel();
        onChange(rule);
        onResize();
      },
    });
    childComponents.push(countSeg);

    const headTitle = h('span', { className: 'stage-rule-title' }, [
      createSvgIcon('palette', { size: 12 }),
      h('span', { text: props?.title || t('settings.str.stageTitle') }),
    ]);
    const headEl = h('div', { className: 'stage-rule-head' }, [headTitle, countSeg.el]);

    const rowsHostEl = h('div', { className: 'stage-rule-rows' });
    let rowRecords = [];

    const swatchPanel = h('div', { className: 'stage-swatch-panel', hidden: true });
    const swatchBar = h('div', { className: 'stage-swatch-bar' });
    const swatchEntries = [];

    for (const tok of STAGE_COLOR_TOKENS) {
      const checkIcon = createSvgIcon('check', { size: 10 });
      patchAttr(checkIcon, 'hidden', true);
      const label = t(STAGE_TOKEN_LABELS[tok] || 'settings.str.stageTokNone');
      const btn = h(
        'button',
        {
          type: 'button',
          className: tok === 'none' ? 'stage-swatch-dot is-none' : `stage-swatch-dot tok-${tok}`,
          title: label,
          'aria-label': label,
          onClick: (e) => {
            e.stopPropagation();
            if (activeStageIdx < 0 || activeStageIdx >= rule.colors.length) return;
            stageCustomOpen = false;
            const nextColors = [...rule.colors];
            nextColors[activeStageIdx] = tok;
            rule = normalizeSingleMetricStageRule(family, { ...rule, colors: nextColors });
            syncRowDisplays();
            syncSwatchPanel();
            onChange(rule);
            onResize();
          },
        },
        [checkIcon]
      );
      swatchEntries.push({ tok, btn, checkIcon });
      swatchBar.appendChild(btn);
    }

    const stageCustomCheckIcon = createSvgIcon('check', { size: 10 });
    patchAttr(stageCustomCheckIcon, 'hidden', true);
    const stageCustomDotBtn = h(
      'button',
      {
        type: 'button',
        className: 'stage-swatch-dot is-custom-trigger',
        title: t('settings.str.stageCustomHex'),
        'aria-label': t('settings.str.stageCustomHex'),
        onClick: (e) => {
          e.stopPropagation();
          stageCustomOpen = !stageCustomOpen;
          syncSwatchPanel();
          onResize();
        },
      },
      [stageCustomCheckIcon]
    );
    swatchBar.appendChild(stageCustomDotBtn);

    const stageCustomPicker = CustomColorPicker({
      value: '#38bdf8',
      hidden: true,
      onPreview: (hex) => {
        if (activeStageIdx < 0 || activeStageIdx >= rule.colors.length) return;
        const nextColors = [...rule.colors];
        nextColors[activeStageIdx] = hex;
        rule = normalizeSingleMetricStageRule(family, { ...rule, colors: nextColors });
        syncRowDisplays();
        syncSwatchPanel();
        onPreview?.(rule);
      },
      onChange: (hex) => {
        if (activeStageIdx < 0 || activeStageIdx >= rule.colors.length) return;
        const nextColors = [...rule.colors];
        nextColors[activeStageIdx] = hex;
        rule = normalizeSingleMetricStageRule(family, { ...rule, colors: nextColors });
        syncRowDisplays();
        syncSwatchPanel();
        onChange(rule);
      },
    });
    childComponents.push(stageCustomPicker);

    swatchPanel.appendChild(swatchBar);
    swatchPanel.appendChild(stageCustomPicker.el);

    const resetBtn = h('button', {
      type: 'button',
      className: 'stage-rule-reset-btn',
      text: t('settings.str.stageReset'),
      onClick: (e) => {
        e.stopPropagation();
        if (isDefaultMetricStageRule(family, rule)) return;
        rule = getDefaultMetricStageRule(family);
        activeStageIdx = -1;
        stageCustomOpen = false;
        countSeg.setProps({ modelValue: String(rule.stagesCount) });
        rebuildStageRows();
        syncSwatchPanel();
        onChange(null);
        onResize();
      },
    });

    function destroyRowInputs() {
      for (const rec of rowRecords) {
        rec.numInput?.destroy?.();
      }
      rowRecords = [];
      rowsHostEl.textContent = '';
    }

    function syncRowDisplays() {
      for (let i = 0; i < rowRecords.length; i += 1) {
        const rec = rowRecords[i];
        applyDotAppearance(rec.dotBtn, rule.colors[i]);
        patchClasses(rec.dotBtn, { 'is-active': activeStageIdx === i });
        patchText(rec.rangeEl, buildStageRangeLabel(def, rule.thresholds, i, rule.stagesCount));
        if (rec.numInput && i < rule.thresholds.length) {
          rec.numInput.setProps({ modelValue: rule.thresholds[i] });
        }
      }
      patchAttr(resetBtn, 'disabled', isDefaultMetricStageRule(family, rule));
    }

    function syncSwatchPanel() {
      const show = activeStageIdx >= 0 && activeStageIdx < rule.colors.length;
      patchAttr(swatchPanel, 'hidden', !show);
      if (!show) {
        stageCustomPicker.setHidden(true);
        return;
      }
      const color = rule.colors[activeStageIdx] || 'none';
      for (const entry of swatchEntries) {
        const active = color === entry.tok;
        patchClasses(entry.btn, { 'is-active': active });
        patchAttr(entry.checkIcon, 'hidden', !active);
      }
      const isHex = color.startsWith('#');
      patchClasses(stageCustomDotBtn, {
        'is-active': isHex || stageCustomOpen,
        'is-has-custom': isHex,
      });
      patchStyleVar(stageCustomDotBtn, '--stage-swatch-bg', isHex ? color : '');
      patchAttr(stageCustomCheckIcon, 'hidden', !isHex);
      stageCustomPicker.setHidden(!stageCustomOpen);
      if (isHex) {
        stageCustomPicker.setValue(color);
      }
    }

    function rebuildStageRows() {
      destroyRowInputs();
      for (let i = 0; i < rule.stagesCount; i += 1) {
        const stageIdx = i;
        const dotBtn = h('button', {
          type: 'button',
          className: 'stage-rule-dot-btn',
          'aria-label': t('settings.str.stagePickColor', { index: stageIdx + 1 }),
          onClick: (e) => {
            e.stopPropagation();
            const nextIdx = activeStageIdx === stageIdx ? -1 : stageIdx;
            if (nextIdx !== activeStageIdx) stageCustomOpen = false;
            activeStageIdx = nextIdx;
            syncRowDisplays();
            syncSwatchPanel();
            onResize();
          },
        });
        const rangeEl = h('span', { className: 'stage-rule-range' });
        const leftEl = h('div', { className: 'stage-rule-left' }, [dotBtn, rangeEl]);

        let numInput = null;
        const rowChildren = [leftEl];
        if (stageIdx < rule.stagesCount - 1) {
          numInput = CustomNumberInput({
            modelValue: rule.thresholds[stageIdx],
            min: def.min,
            max: def.max,
            step: def.step,
            precision: def.precision,
            ariaLabel: t('settings.str.stageThresholdAria', { index: stageIdx + 1 }),
            onUpdateModelValue: (val) => {
              const nextThresholds = [...rule.thresholds];
              nextThresholds[stageIdx] = Number(val);
              rule = normalizeSingleMetricStageRule(family, {
                ...rule,
                thresholds: nextThresholds,
              });
              syncRowDisplays();
              onChange(rule);
            },
          });
          patchClasses(numInput.el, { 'stage-rule-threshold': true });
          rowChildren.push(numInput.el);
        } else {
          rowChildren.push(resetBtn);
        }

        const rowEl = h('div', { className: 'stage-rule-row' }, rowChildren);
        rowsHostEl.appendChild(rowEl);
        rowRecords.push({ dotBtn, rangeEl, numInput, rowEl });
      }
      syncRowDisplays();
    }

    rootEl.appendChild(headEl);
    rootEl.appendChild(rowsHostEl);
    rootEl.appendChild(swatchPanel);
    rebuildStageRows();
    syncSwatchPanel();

    onCleanup(() => {
      destroyRowInputs();
      for (const comp of childComponents) {
        comp?.destroy?.();
      }
    });

    return {
      el: rootEl,
    };
  },
});
