/**
 * @fileoverview 主会话 Prompt Cache 临期预警配置组件 (`PromptCacheAlertConfig.js`).
 * 挂载于「控制中心 → 其他 → 运行设置」内，默认关闭，开启后展开上下文门槛、提前提醒、
 * 通知方式以及按模型家族/模型组自定义参考缓存时间（TTL）配置。
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';
import { PromptCacheAutoCompactCard } from './PromptCacheAutoCompactCard.js';
import { SettingRow } from './SettingRow.js';
import {
  DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC,
  DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT,
  DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC,
  DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT,
  PROMPT_CACHE_FAMILIES,
  PROMPT_CACHE_MIN_CONTEXT_PCT_PRESETS,
  PROMPT_CACHE_TTL_PRESET_SECONDS,
  PROMPT_CACHE_WARN_BEFORE_PRESETS,
  isPromptCacheAutoCompactActive,
  isRiskyAutoCompactEntryOpen,
  normalizePromptCacheAlertEnabled,
  normalizePromptCacheAutoCompactBeforeSec,
  normalizePromptCacheAutoCompactMinContextPct,
  normalizePromptCacheDesktopNotify,
  normalizePromptCacheFamilyName,
  normalizePromptCacheFamilyTtlSec,
  normalizePromptCacheMinContextPct,
  normalizePromptCacheModelTtlSec,
  normalizePromptCacheOverlayAlert,
  normalizePromptCacheOverlayGlow,
  normalizePromptCacheWarnBeforeSec,
} from '../../../shared/settings-normalization.mjs';

function inferModelGroupFamily(model) {
  const combined = `${model?.id || ''} ${model?.label || ''}`.toLowerCase();
  if (/claude|anthropic|opus|sonnet|haiku|fable/.test(combined)) return 'Claude';
  if (/gpt|openai|\bo[134](?:[-_\s]|$)/.test(combined)) return 'GPT';
  if (/gemini|carbon|argon|neon|hydrogen|helix|flash|orchestrator/.test(combined)) return 'Gemini';
  return normalizePromptCacheFamilyName(model?.family);
}

function formatTtlDurationLabel(sec) {
  const n = Number(sec || 0);
  if (n <= 0) return t('settings.oth.promptCacheTtlOff');
  if (n % 60 === 0) {
    return t('settings.oth.promptCacheTtlMinutes', { count: Math.round(n / 60) });
  }
  return t('settings.oth.promptCacheTtlSeconds', { count: Math.round(n) });
}

function getFamilyDisplayLabel(family) {
  if (family === 'Other') return t('settings.oth.promptCacheFamilyOther');
  return t('settings.oth.promptCacheFamilyDefault', { family });
}

export const PromptCacheAlertConfig = defineComponent({
  name: 'PromptCacheAlertConfig',
  setup({ getProps, onCleanup }) {
    let disposed = false;
    let latestSettings = null;
    let latestPromptCache = null;
    let latestEndpoint = null;
    let availableModels = [];
    let draftEnabled = false;
    let draftAutoCompactEntryOpen = false;
    let draftMinContextPct = DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT;
    let draftWarnBeforeSec = 60;
    let draftOverlayGlow = true;
    let draftOverlayAlert = true;
    let draftDesktopNotify = false;
    let draftFamilyTtlSec = { ...DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC };
    let draftModelTtlSec = {};
    let selectedTargetKey = 'family:Claude';
    let isExpanded = false;
    let lastExpandedControlsSig = '';

    const savePatch = async (patch) => {
      const fn = getProps?.()?.onSavePatch;
      if (typeof fn === 'function') {
        await fn(patch);
      }
    };

    const toggleLabelEl = h('span', {
      className: 'settings-action-title',
      text: t('settings.oth.promptCacheAlertLabel'),
    });
    const toggleDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.promptCacheAlertDesc'),
    });
    const expandBtnTextEl = h('span', { text: t('settings.oth.promptCacheExpandBtn') });
    const expandChevronEl = createSvgIcon('chevron-down', { size: 11 });
    const expandBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary prompt-cache-expand-btn',
        'aria-expanded': 'false',
        hidden: true,
        onClick: (e) => {
          e?.stopPropagation?.();
          if (!draftEnabled && !draftAutoCompactEntryOpen) return;
          isExpanded = !isExpanded;
          renderControls();
          getProps?.()?.onLayoutChange?.();
        },
      },
      [expandBtnTextEl, expandChevronEl]
    );
    const enableToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.promptCacheAlertLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextEnabled = val === 'on';
        draftEnabled = nextEnabled;
        if (!nextEnabled && !draftAutoCompactEntryOpen) {
          isExpanded = false;
        }
        renderControls();
        getProps?.()?.onLayoutChange?.();
        await savePatch({ promptCacheAlertEnabled: nextEnabled });
      },
    });
    const masterActionsEl = h('div', { className: 'prompt-cache-master-actions' }, [
      expandBtn,
      enableToggle.el,
    ]);
    const masterRowEl = h('div', { className: 'settings-action-block' }, [
      h('div', { className: 'settings-action-info' }, [toggleLabelEl, toggleDescEl]),
      masterActionsEl,
    ]);

    const minCtxLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.promptCacheMinCtxLabel'),
    });
    const minCtxSelect = CustomSelect({
      ariaLabel: t('settings.oth.promptCacheMinCtxLabel'),
      modelValue: String(DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT),
      options: [],
      onUpdateModelValue: async (val) => {
        const nextVal = normalizePromptCacheMinContextPct(Number(val));
        draftMinContextPct = nextVal;
        renderControls();
        await savePatch({ promptCacheMinContextPct: nextVal });
      },
    });
    const minCtxRowEl = SettingRow({
      label: minCtxLabelEl,
      control: minCtxSelect.el,
      inline: true,
    }).el;

    const warnBeforeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.promptCacheWarnBeforeLabel'),
    });
    const warnBeforeSelect = CustomSelect({
      ariaLabel: t('settings.oth.promptCacheWarnBeforeLabel'),
      modelValue: '60',
      options: [],
      onUpdateModelValue: async (val) => {
        const nextVal = normalizePromptCacheWarnBeforeSec(Number(val));
        draftWarnBeforeSec = nextVal;
        renderControls();
        await savePatch({ promptCacheWarnBeforeSec: nextVal });
      },
    });
    const warnBeforeRowEl = SettingRow({
      label: warnBeforeLabelEl,
      control: warnBeforeSelect.el,
      inline: true,
    }).el;

    const overlayGlowLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.promptCacheOverlayGlowLabel'),
    });
    const overlayGlowDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.promptCacheOverlayGlowDesc'),
    });
    const overlayGlowToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.promptCacheOverlayGlowLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextVal = val === 'on';
        draftOverlayGlow = nextVal;
        renderControls();
        await savePatch({ promptCacheOverlayGlow: nextVal });
      },
    });
    const overlayGlowRowEl = h('div', { className: 'settings-action-block prompt-cache-subrow' }, [
      h('div', { className: 'settings-action-info' }, [overlayGlowLabelEl, overlayGlowDescEl]),
      overlayGlowToggle.el,
    ]);

    const overlayAlertLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.promptCacheOverlayAlertLabel'),
    });
    const overlayAlertDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.promptCacheOverlayAlertDesc'),
    });
    const overlayAlertToggle = ToggleSwitch({
      modelValue: 'on',
      ariaLabelKey: 'settings.oth.promptCacheOverlayAlertLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextVal = val === 'on';
        draftOverlayAlert = nextVal;
        renderControls();
        await savePatch({ promptCacheOverlayAlert: nextVal });
      },
    });
    const overlayAlertRowEl = h('div', { className: 'settings-action-block prompt-cache-subrow' }, [
      h('div', { className: 'settings-action-info' }, [overlayAlertLabelEl, overlayAlertDescEl]),
      overlayAlertToggle.el,
    ]);

    const desktopNotifyLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.promptCacheDesktopNotifyLabel'),
    });
    const desktopNotifyDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.promptCacheDesktopNotifyDesc'),
    });
    const desktopNotifyToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.promptCacheDesktopNotifyLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        const nextVal = val === 'on';
        draftDesktopNotify = nextVal;
        renderControls();
        await savePatch({ promptCacheDesktopNotify: nextVal });
      },
    });
    const desktopNotifyRowEl = h('div', { className: 'settings-action-block prompt-cache-subrow' }, [
      h('div', { className: 'settings-action-info' }, [desktopNotifyLabelEl, desktopNotifyDescEl]),
      desktopNotifyToggle.el,
    ]);

    const targetLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.promptCacheModelTargetLabel'),
    });
    const targetSelect = CustomSelect({
      className: 'prompt-cache-target-select',
      ariaLabel: t('settings.oth.promptCacheModelTargetLabel'),
      searchable: true,
      searchThreshold: 6,
      modelValue: selectedTargetKey,
      options: [],
      onUpdateModelValue: (val) => {
        if (!val) return;
        selectedTargetKey = String(val);
        renderControls();
      },
    });
    const targetRowEl = SettingRow({
      label: targetLabelEl,
      control: targetSelect.el,
      inline: true,
    }).el;

    const ttlLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.promptCacheTtlLabel'),
    });
    const ttlSelect = CustomSelect({
      ariaLabel: t('settings.oth.promptCacheTtlLabel'),
      modelValue: '300',
      options: [],
      onUpdateModelValue: async (val) => {
        const raw = String(val || '');
        if (selectedTargetKey.startsWith('family:')) {
          const family = selectedTargetKey.slice('family:'.length);
          const nextFamily = {
            ...draftFamilyTtlSec,
            [family]: Number(raw) === 0 ? 0 : Math.max(60, Math.round(Number(raw) || 300)),
          };
          draftFamilyTtlSec = normalizePromptCacheFamilyTtlSec(nextFamily);
          renderControls();
          await savePatch({ promptCacheFamilyTtlSec: draftFamilyTtlSec });
          return;
        }
        const modelId = selectedTargetKey;
        const nextModels = { ...draftModelTtlSec };
        if (raw === 'inherit') {
          delete nextModels[modelId];
        } else {
          nextModels[modelId] = Number(raw) === 0 ? 0 : Math.max(60, Math.round(Number(raw) || 300));
        }
        draftModelTtlSec = normalizePromptCacheModelTtlSec(nextModels);
        renderControls();
        await savePatch({ promptCacheModelTtlSec: draftModelTtlSec });
      },
    });
    const ttlRowEl = SettingRow({
      label: ttlLabelEl,
      control: ttlSelect.el,
      inline: true,
    }).el;

    const alertSectionDividerEl = h('div', {
      className: 'prompt-cache-section-divider',
      hidden: true,
    });

    const autoCompactSection = PromptCacheAutoCompactCard({
      onSavePatch: async (patch) => {
        if (!disposed && latestSettings) {
          latestSettings = { ...latestSettings, ...patch };
        }
        await savePatch(patch);
        if (!disposed && !isExpanded) {
          renderControls();
        }
      },
      onLayoutChange: () => getProps?.()?.onLayoutChange?.(),
    });

    const configBoxEl = h('div', { className: 'prompt-cache-config-box', hidden: true }, [
      minCtxRowEl,
      warnBeforeRowEl,
      overlayGlowRowEl,
      overlayAlertRowEl,
      desktopNotifyRowEl,
      alertSectionDividerEl,
      targetRowEl,
      ttlRowEl,
      autoCompactSection.el,
    ]);

    const rootEl = h('div', { className: 'prompt-cache-settings-group' }, [
      masterRowEl,
      configBoxEl,
    ]);

    function collectTargetEntries() {
      const entries = PROMPT_CACHE_FAMILIES.map((family) => ({
        key: `family:${family}`,
        kind: 'family',
        family,
        label: getFamilyDisplayLabel(family),
      }));
      const seenModelIds = new Set();
      for (const m of Array.isArray(availableModels) ? availableModels : []) {
        const id = String(m?.id || '').trim();
        if (!id || seenModelIds.has(id)) continue;
        seenModelIds.add(id);
        entries.push({
          key: id,
          kind: 'model',
          family: inferModelGroupFamily(m),
          label: String(m.label || id.replace(/^model:/, '')),
        });
      }
      for (const savedId of Object.keys(draftModelTtlSec || {})) {
        if (seenModelIds.has(savedId)) continue;
        seenModelIds.add(savedId);
        entries.push({
          key: savedId,
          kind: 'model',
          family: inferModelGroupFamily({ id: savedId }),
          label: savedId.replace(/^model:/, ''),
        });
      }
      return entries;
    }

    function buildCompactSummaryText() {
      const autoActive = isPromptCacheAutoCompactActive(latestSettings);
      const autoPct = normalizePromptCacheAutoCompactMinContextPct(
        latestSettings?.promptCacheAutoCompactMinContextPct ??
          DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT
      );
      const autoBefore = normalizePromptCacheAutoCompactBeforeSec(
        latestSettings?.promptCacheAutoCompactBeforeSec ??
          DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC
      );
      if (!draftEnabled && draftAutoCompactEntryOpen) {
        return autoActive
          ? t('settings.oth.promptCacheAutoCompactOnlySummary', {
              pct: t('settings.oth.promptCacheMinCtxPct', { pct: autoPct }),
              before: t('settings.oth.promptCacheTtlSeconds', { count: autoBefore }),
            })
          : t('settings.oth.promptCacheAutoCompactReadySummary');
      }
      const pctText =
        draftMinContextPct <= 0
          ? t('settings.oth.promptCacheMinCtxAny')
          : t('settings.oth.promptCacheMinCtxPct', { pct: draftMinContextPct });
      const warnText = t('settings.oth.promptCacheTtlSeconds', { count: draftWarnBeforeSec });
      const baseSummary = t('settings.oth.promptCacheCollapsedSummary', {
        pct: pctText,
        warn: warnText,
      });
      if (!autoActive) return baseSummary;
      return `${baseSummary} · ${t('settings.oth.promptCacheAutoCompactActiveTag', {
        before: t('settings.oth.promptCacheTtlSeconds', { count: autoBefore }),
      })}`;
    }

    function renderControls() {
      if (disposed) return;
      enableToggle.setProps({ modelValue: draftEnabled ? 'on' : 'off' });
      const canExpand = draftEnabled || draftAutoCompactEntryOpen;
      if (!canExpand) {
        isExpanded = false;
      }
      const showBox = canExpand && isExpanded;
      patchAttr(expandBtn, 'hidden', !canExpand);
      patchAttr(expandBtn, 'aria-expanded', showBox ? 'true' : 'false');
      patchText(
        expandBtnTextEl,
        showBox
          ? t('settings.oth.promptCacheCollapseBtn')
          : t('settings.oth.promptCacheExpandBtn')
      );
      patchSvgIcon(expandChevronEl, showBox ? 'chevron-up' : 'chevron-down');
      patchText(
        toggleDescEl,
        canExpand && !showBox ? buildCompactSummaryText() : t('settings.oth.promptCacheAlertDesc')
      );

      patchAttr(minCtxRowEl, 'hidden', !draftEnabled);
      patchAttr(warnBeforeRowEl, 'hidden', !draftEnabled);
      patchAttr(overlayGlowRowEl, 'hidden', !draftEnabled);
      patchAttr(overlayAlertRowEl, 'hidden', !draftEnabled);
      patchAttr(desktopNotifyRowEl, 'hidden', !draftEnabled);
      patchAttr(alertSectionDividerEl, 'hidden', !draftEnabled);

      const wasHidden = configBoxEl.hasAttribute('hidden');
      patchAttr(configBoxEl, 'hidden', !showBox);
      if (!showBox) {
        minCtxSelect.close();
        warnBeforeSelect.close();
        targetSelect.close();
        ttlSelect.close();
        autoCompactSection.refs.closeMenus?.();
        if (!wasHidden) getProps?.()?.onLayoutChange?.();
        return;
      }

      const modelsSig = (Array.isArray(availableModels) ? availableModels : [])
        .map((m) => `${m?.id || ''}:${m?.label || ''}`)
        .join(',');
      const expandedSig = [
        draftEnabled ? 1 : 0,
        draftMinContextPct,
        draftWarnBeforeSec,
        draftOverlayGlow ? 1 : 0,
        draftOverlayAlert ? 1 : 0,
        draftDesktopNotify ? 1 : 0,
        selectedTargetKey,
        JSON.stringify(draftFamilyTtlSec),
        JSON.stringify(draftModelTtlSec),
        modelsSig,
      ].join('|');
      if (expandedSig === lastExpandedControlsSig) {
        if (wasHidden) getProps?.()?.onLayoutChange?.();
        return;
      }
      lastExpandedControlsSig = expandedSig;

      const minCtxValues = PROMPT_CACHE_MIN_CONTEXT_PCT_PRESETS.includes(draftMinContextPct)
        ? [...PROMPT_CACHE_MIN_CONTEXT_PCT_PRESETS]
        : [...PROMPT_CACHE_MIN_CONTEXT_PCT_PRESETS, draftMinContextPct].sort((a, b) => a - b);
      minCtxSelect.setProps({
        ariaLabel: t('settings.oth.promptCacheMinCtxLabel'),
        modelValue: String(draftMinContextPct),
        options: minCtxValues.map((val) => ({
          value: String(val),
          label:
            val <= 0
              ? t('settings.oth.promptCacheMinCtxAny')
              : t('settings.oth.promptCacheMinCtxPct', { pct: val }),
        })),
      });

      const warnValues = PROMPT_CACHE_WARN_BEFORE_PRESETS.includes(draftWarnBeforeSec)
        ? [...PROMPT_CACHE_WARN_BEFORE_PRESETS]
        : [...PROMPT_CACHE_WARN_BEFORE_PRESETS, draftWarnBeforeSec].sort((a, b) => a - b);
      warnBeforeSelect.setProps({
        ariaLabel: t('settings.oth.promptCacheWarnBeforeLabel'),
        modelValue: String(draftWarnBeforeSec),
        options: warnValues.map((sec) => ({
          value: String(sec),
          label: t('settings.oth.promptCacheTtlSeconds', { count: sec }),
        })),
      });

      overlayGlowToggle.setProps({ modelValue: draftOverlayGlow ? 'on' : 'off' });
      overlayAlertToggle.setProps({ modelValue: draftOverlayAlert ? 'on' : 'off' });
      desktopNotifyToggle.setProps({ modelValue: draftDesktopNotify ? 'on' : 'off' });

      const targets = collectTargetEntries();
      if (!targets.some((item) => item.key === selectedTargetKey)) {
        selectedTargetKey = 'family:Claude';
      }
      const activeTarget = targets.find((item) => item.key === selectedTargetKey) || targets[0];

      targetSelect.setProps({
        ariaLabel: t('settings.oth.promptCacheModelTargetLabel'),
        modelValue: activeTarget.key,
        options: targets.map((item) => {
          if (item.kind === 'family') {
            const sec = Number(draftFamilyTtlSec[item.family] ?? 0);
            return {
              value: item.key,
              label: item.label,
              meta: formatTtlDurationLabel(sec),
            };
          }
          const hasOverride = Object.prototype.hasOwnProperty.call(draftModelTtlSec, item.key);
          const famSec = Number(draftFamilyTtlSec[item.family] ?? 0);
          const meta = hasOverride
            ? Number(draftModelTtlSec[item.key]) <= 0
              ? t('settings.oth.promptCacheTtlOff')
              : t('settings.oth.promptCacheTtlCustomMeta', {
                  duration: formatTtlDurationLabel(draftModelTtlSec[item.key]),
                })
            : t('settings.oth.promptCacheTtlInheritMeta', {
                duration: formatTtlDurationLabel(famSec),
              });
          return {
            value: item.key,
            label: item.label,
            meta,
          };
        }),
      });

      const isFamily = activeTarget.kind === 'family';
      const famSec = Number(draftFamilyTtlSec[activeTarget.family] ?? 0);
      const hasOverride = !isFamily && Object.prototype.hasOwnProperty.call(draftModelTtlSec, activeTarget.key);
      const activeTtlVal = isFamily
        ? String(famSec)
        : hasOverride
          ? String(draftModelTtlSec[activeTarget.key])
          : 'inherit';

      const numericVal = activeTtlVal !== 'inherit' ? Number(activeTtlVal) : null;
      const presetSeconds =
        numericVal !== null &&
        Number.isFinite(numericVal) &&
        !PROMPT_CACHE_TTL_PRESET_SECONDS.includes(numericVal)
          ? [...PROMPT_CACHE_TTL_PRESET_SECONDS, numericVal].sort((a, b) => a - b)
          : [...PROMPT_CACHE_TTL_PRESET_SECONDS];

      const ttlOptions = [];
      if (!isFamily) {
        ttlOptions.push({
          value: 'inherit',
          label: t('settings.oth.promptCacheTtlInheritOption', {
            duration: formatTtlDurationLabel(famSec),
          }),
        });
      }
      for (const sec of presetSeconds) {
        ttlOptions.push({
          value: String(sec),
          label: formatTtlDurationLabel(sec),
        });
      }
      ttlSelect.setProps({
        ariaLabel: t('settings.oth.promptCacheTtlLabel'),
        modelValue: activeTtlVal,
        options: ttlOptions,
      });

      if (wasHidden) getProps?.()?.onLayoutChange?.();
    }

    function update({ settings, models, promptCache, endpoint } = {}) {
      if (Array.isArray(models)) {
        availableModels = models;
      }
      if (promptCache !== undefined) latestPromptCache = promptCache;
      if (endpoint !== undefined) latestEndpoint = endpoint;
      if (settings && typeof settings === 'object') {
        latestSettings = settings;
        draftEnabled = normalizePromptCacheAlertEnabled(settings.promptCacheAlertEnabled);
        draftAutoCompactEntryOpen = isRiskyAutoCompactEntryOpen(settings);
        draftMinContextPct = normalizePromptCacheMinContextPct(
          settings.promptCacheMinContextPct
        );
        draftWarnBeforeSec = normalizePromptCacheWarnBeforeSec(settings.promptCacheWarnBeforeSec);
        draftOverlayAlert = normalizePromptCacheOverlayAlert(settings.promptCacheOverlayAlert);
        draftOverlayGlow = normalizePromptCacheOverlayGlow(
          settings.promptCacheOverlayGlow,
          draftOverlayAlert
        );
        draftDesktopNotify = normalizePromptCacheDesktopNotify(settings.promptCacheDesktopNotify);
        draftFamilyTtlSec = normalizePromptCacheFamilyTtlSec(settings.promptCacheFamilyTtlSec);
        draftModelTtlSec = normalizePromptCacheModelTtlSec(settings.promptCacheModelTtlSec);
      }
      autoCompactSection.refs.update({
        ...(settings ? { settings } : {}),
        ...(promptCache !== undefined ? { promptCache: latestPromptCache } : {}),
        ...(endpoint !== undefined ? { endpoint: latestEndpoint } : {}),
      });
      renderControls();
    }

    function expandForAutoCompact() {
      if (!draftAutoCompactEntryOpen) return;
      isExpanded = true;
      renderControls();
      getProps?.()?.onLayoutChange?.();
    }

    function refreshLabels() {
      lastExpandedControlsSig = '';
      patchText(toggleLabelEl, t('settings.oth.promptCacheAlertLabel'));
      patchText(toggleDescEl, t('settings.oth.promptCacheAlertDesc'));
      patchText(minCtxLabelEl, t('settings.oth.promptCacheMinCtxLabel'));
      patchText(warnBeforeLabelEl, t('settings.oth.promptCacheWarnBeforeLabel'));
      patchText(overlayGlowLabelEl, t('settings.oth.promptCacheOverlayGlowLabel'));
      patchText(overlayGlowDescEl, t('settings.oth.promptCacheOverlayGlowDesc'));
      patchText(overlayAlertLabelEl, t('settings.oth.promptCacheOverlayAlertLabel'));
      patchText(overlayAlertDescEl, t('settings.oth.promptCacheOverlayAlertDesc'));
      patchText(desktopNotifyLabelEl, t('settings.oth.promptCacheDesktopNotifyLabel'));
      patchText(desktopNotifyDescEl, t('settings.oth.promptCacheDesktopNotifyDesc'));
      patchText(targetLabelEl, t('settings.oth.promptCacheModelTargetLabel'));
      patchText(ttlLabelEl, t('settings.oth.promptCacheTtlLabel'));
      autoCompactSection.refs.refreshLabels();
      if (latestSettings) renderControls();
    }

    onCleanup(() => {
      disposed = true;
      enableToggle.destroy();
      minCtxSelect.destroy();
      warnBeforeSelect.destroy();
      overlayGlowToggle.destroy();
      overlayAlertToggle.destroy();
      desktopNotifyToggle.destroy();
      targetSelect.destroy();
      ttlSelect.destroy();
      autoCompactSection.destroy();
    });

    return {
      el: rootEl,
      refs: {
        enableToggle,
        expandBtn,
        configBoxEl,
        minCtxSelect,
        warnBeforeSelect,
        overlayGlowToggle,
        overlayAlertToggle,
        desktopNotifyToggle,
        targetSelect,
        ttlSelect,
        autoCompactSection,
        expandForAutoCompact,
        update,
        refreshLabels,
      },
    };
  },
});
