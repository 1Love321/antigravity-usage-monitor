/**
 * @fileoverview 高风险扩展内嵌分区：主会话 Prompt Cache 临期自动执行 `/compact`。
 * 整合在「控制中心 → 其他 → 运行设置 → 主会话缓存临期预警」内部，仅当
 * 「开发者选项 → 高风险功能 → 缓存临期自动 `/compact`」入口开启时显示，
 * 采用独立二级风险确认遮罩，复用共享模型参考 TTL 表并在关闭上级门控时立即停用重锁。
 */

import {
  DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC,
  DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT,
  PROMPT_CACHE_AUTO_COMPACT_BEFORE_PRESETS,
  PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT_PRESETS,
  isRiskyAutoCompactEntryOpen,
  normalizePromptCacheAutoCompactBeforeSec,
  normalizePromptCacheAutoCompactEnabled,
  normalizePromptCacheAutoCompactMinContextPct,
} from '../../../shared/settings-normalization.mjs';
import {
  evaluatePromptCacheAutoCompactStatus,
  formatPromptCacheCountdown,
} from '../../../shared/telemetry-display-rules.mjs';
import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { t } from '../../i18n/index.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';
import { SettingRow } from './SettingRow.js';

function formatAutoCompactFeedback(promptCache, settings, endpoint) {
  const autoCompact = promptCache?.autoCompact || null;
  const lastResult = autoCompact?.lastResult || null;
  if (endpoint?.isRemote || autoCompact?.supportedEndpoint === false) {
    return { text: t('settings.oth.autoCompactStatusUnsupported'), tone: 'error' };
  }
  if (lastResult?.status === 'triggered') {
    return { text: t('settings.oth.autoCompactStatusTriggered'), tone: 'ok' };
  }
  if (lastResult?.status === 'skipped') {
    return {
      text:
        lastResult.reason === 'user_skipped'
          ? t('settings.oth.autoCompactStatusSkippedUser')
          : t('settings.oth.autoCompactStatusSkipped'),
      tone: 'muted',
    };
  }
  if (lastResult?.status === 'unsupported') {
    return { text: t('settings.oth.autoCompactStatusUnsupported'), tone: 'error' };
  }
  if (lastResult?.status === 'failed') {
    return { text: t('settings.oth.autoCompactStatusFailed'), tone: 'error' };
  }
  const ev = evaluatePromptCacheAutoCompactStatus(promptCache, settings);
  if (ev.active && ev.state === 'scheduled' && ev.remainingToTriggerSec > 0) {
    return {
      text: t('settings.oth.autoCompactStatusScheduled', {
        time: formatPromptCacheCountdown(ev.remainingToTriggerSec),
      }),
      tone: 'active',
    };
  }
  if (ev.active && ev.state === 'model_disabled') {
    return { text: t('settings.oth.autoCompactStatusModelDisabled'), tone: 'muted' };
  }
  return { text: '', tone: '' };
}

export const PromptCacheAutoCompactCard = defineComponent({
  name: 'PromptCacheAutoCompactCard',
  setup({ getProps, onCleanup }) {
    let disposed = false;
    let latestSettings = null;
    let latestPromptCache = null;
    let latestEndpoint = null;
    let draftGateOpen = false;
    let draftRiskAccepted = false;
    let draftEnabled = false;
    let draftMinContextPct = DEFAULT_PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT;
    let draftBeforeSec = DEFAULT_PROMPT_CACHE_AUTO_COMPACT_BEFORE_SEC;
    let acceptingRisk = false;
    let lastLayoutSig = '';
    let lastMinCtxSig = '';
    let lastBeforeSig = '';

    const titleEl = h('span', {
      className: 'prompt-cache-auto-compact-title',
      text: t('settings.oth.autoCompactTitle'),
    });
    const toggleDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('settings.oth.autoCompactEnableDesc'),
    });
    const minCtxLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.autoCompactMinCtxLabel'),
    });
    const beforeLabelEl = h('span', {
      className: 'form-label',
      text: t('settings.oth.autoCompactBeforeLabel'),
    });
    const runtimeStatusDotEl = h('span', { className: 'prompt-cache-status-dot' });
    const runtimeStatusTextEl = h('span', {
      className: 'prompt-cache-status-text',
      text: '',
    });
    const runtimeStatusEl = h(
      'div',
      {
        className: 'prompt-cache-auto-compact-status',
        hidden: true,
      },
      [runtimeStatusDotEl, runtimeStatusTextEl]
    );

    async function savePatch(patch, rollback) {
      try {
        await getProps().onSavePatch?.(patch);
      } catch (error) {
        console.error('Prompt cache auto-compact save failed', error);
        if (disposed) return;
        rollback?.();
        render();
      }
    }

    const enableToggle = ToggleSwitch({
      modelValue: 'off',
      ariaLabelKey: 'settings.oth.autoCompactEnableLabel',
      preset: 'enable',
      onUpdateModelValue: async (val) => {
        if (!draftGateOpen || !draftRiskAccepted) return;
        const prev = draftEnabled;
        const next = val === 'on';
        draftEnabled = next;
        if (latestSettings) {
          latestSettings = { ...latestSettings, promptCacheAutoCompactEnabled: next };
        }
        render();
        await savePatch({ promptCacheAutoCompactEnabled: next }, () => {
          draftEnabled = prev;
          if (latestSettings) {
            latestSettings = { ...latestSettings, promptCacheAutoCompactEnabled: prev };
          }
        });
      },
    });

    const minCtxSelect = CustomSelect({
      options: [],
      modelValue: String(draftMinContextPct),
      ariaLabel: t('settings.oth.autoCompactMinCtxLabel'),
      onUpdateModelValue: async (val) => {
        if (!draftGateOpen || !draftRiskAccepted) return;
        const prev = draftMinContextPct;
        const next = normalizePromptCacheAutoCompactMinContextPct(val);
        draftMinContextPct = next;
        if (latestSettings) {
          latestSettings = { ...latestSettings, promptCacheAutoCompactMinContextPct: next };
        }
        render();
        await savePatch({ promptCacheAutoCompactMinContextPct: next }, () => {
          draftMinContextPct = prev;
          if (latestSettings) {
            latestSettings = { ...latestSettings, promptCacheAutoCompactMinContextPct: prev };
          }
        });
      },
    });

    const beforeSelect = CustomSelect({
      options: [],
      modelValue: String(draftBeforeSec),
      ariaLabel: t('settings.oth.autoCompactBeforeLabel'),
      onUpdateModelValue: async (val) => {
        if (!draftGateOpen || !draftRiskAccepted) return;
        const prev = draftBeforeSec;
        const next = normalizePromptCacheAutoCompactBeforeSec(val);
        draftBeforeSec = next;
        if (latestSettings) {
          latestSettings = { ...latestSettings, promptCacheAutoCompactBeforeSec: next };
        }
        render();
        await savePatch({ promptCacheAutoCompactBeforeSec: next }, () => {
          draftBeforeSec = prev;
          if (latestSettings) {
            latestSettings = { ...latestSettings, promptCacheAutoCompactBeforeSec: prev };
          }
        });
      },
    });

    const enableRow = h(
      'div',
      { className: 'settings-action-block prompt-cache-auto-compact-headrow' },
      [
        h('div', { className: 'settings-action-info' }, [titleEl, toggleDescEl]),
        enableToggle.el,
      ]
    );
    const minCtxRow = SettingRow({
      label: minCtxLabelEl,
      control: minCtxSelect.el,
      inline: true,
      hidden: true,
    }).el;
    const beforeRow = SettingRow({
      label: beforeLabelEl,
      control: beforeSelect.el,
      inline: true,
      hidden: true,
    }).el;
    const controlsBody = h('div', { className: 'ctx-controls-body is-locked' }, [
      enableRow,
      minCtxRow,
      beforeRow,
      runtimeStatusEl,
    ]);

    const riskTitleEl = h('strong', {
      className: 'ctx-risk-title',
      text: t('settings.oth.autoCompactRiskTitle'),
    });
    const riskBodyEl = h('p', {
      className: 'ctx-risk-desc',
      text: t('settings.oth.autoCompactRiskBody'),
    });
    const riskAcceptBtnText = h('span', { text: t('settings.oth.autoCompactRiskAcceptBtn') });
    const riskAcceptBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary btn-danger-confirm ctx-risk-accept-btn',
        onClick: async () => {
          if (acceptingRisk || draftRiskAccepted || !draftGateOpen) return;
          acceptingRisk = true;
          draftRiskAccepted = true;
          render();
          try {
            await getProps().onSavePatch?.({ promptCacheAutoCompactRiskAccepted: true });
            if (disposed) return;
          } catch (error) {
            console.error('Prompt cache auto-compact risk acceptance failed', error);
            if (disposed) return;
            draftRiskAccepted = false;
          } finally {
            if (!disposed) {
              acceptingRisk = false;
              render();
            }
          }
        },
      },
      [createSvgIcon('warning', { size: 12 }), riskAcceptBtnText]
    );
    const riskMask = h(
      'div',
      {
        className: 'ctx-risk-mask',
        role: 'region',
        'aria-label': t('settings.oth.autoCompactRiskTitle'),
      },
      [
        h('div', { className: 'ctx-risk-head' }, [
          createSvgIcon('warning', { size: 14, className: 'ctx-risk-icon' }),
          riskTitleEl,
        ]),
        riskBodyEl,
        riskAcceptBtn,
      ]
    );
    const riskStage = h('div', { className: 'ctx-risk-stage' }, [controlsBody, riskMask]);

    const panelEl = h(
      'div',
      {
        className: 'prompt-cache-auto-compact-section settings-prompt-cache-auto-compact-panel',
        hidden: true,
      },
      [h('div', { className: 'prompt-cache-section-divider' }), riskStage]
    );

    function render() {
      patchAttr(panelEl, 'hidden', !draftGateOpen);
      const unlocked = draftGateOpen && draftRiskAccepted;
      if (!unlocked) {
        minCtxSelect.close();
        beforeSelect.close();
      }
      patchClasses(controlsBody, { 'is-locked': !unlocked });
      patchAttr(controlsBody, 'inert', !unlocked);
      patchAttr(controlsBody, 'aria-hidden', unlocked ? null : 'true');
      patchAttr(riskMask, 'hidden', unlocked);
      patchAttr(riskMask, 'aria-label', t('settings.oth.autoCompactRiskTitle'));
      patchText(riskTitleEl, t('settings.oth.autoCompactRiskTitle'));
      patchText(riskBodyEl, t('settings.oth.autoCompactRiskBody'));
      patchText(riskAcceptBtnText, t('settings.oth.autoCompactRiskAcceptBtn'));
      patchAttr(riskAcceptBtn, 'disabled', acceptingRisk);

      const activeEnabled = unlocked && draftEnabled;
      if (!activeEnabled) {
        minCtxSelect.close();
        beforeSelect.close();
      }
      enableToggle.setProps({ modelValue: activeEnabled ? 'on' : 'off' });
      patchAttr(minCtxRow, 'hidden', !activeEnabled);
      patchAttr(beforeRow, 'hidden', !activeEnabled);

      const minCtxLabel = t('settings.oth.autoCompactMinCtxLabel');
      const minCtxSig = `${unlocked ? 1 : 0}|${draftMinContextPct}|${minCtxLabel}|${t('settings.oth.promptCacheMinCtxPct', { pct: draftMinContextPct })}`;
      if (minCtxSig !== lastMinCtxSig) {
        lastMinCtxSig = minCtxSig;
        const ctxPresets = PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT_PRESETS.includes(
          draftMinContextPct
        )
          ? PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT_PRESETS
          : [...PROMPT_CACHE_AUTO_COMPACT_MIN_CONTEXT_PCT_PRESETS, draftMinContextPct].sort(
              (a, b) => a - b
            );
        minCtxSelect.setProps({
          disabled: !unlocked,
          ariaLabel: minCtxLabel,
          modelValue: String(draftMinContextPct),
          options: ctxPresets.map((pct) => ({
            value: String(pct),
            label: t('settings.oth.promptCacheMinCtxPct', { pct }),
          })),
        });
      }

      const beforeLabel = t('settings.oth.autoCompactBeforeLabel');
      const beforeSig = `${unlocked ? 1 : 0}|${draftBeforeSec}|${beforeLabel}|${t('settings.oth.promptCacheTtlSeconds', { count: draftBeforeSec })}`;
      if (beforeSig !== lastBeforeSig) {
        lastBeforeSig = beforeSig;
        const beforePresets = PROMPT_CACHE_AUTO_COMPACT_BEFORE_PRESETS.includes(draftBeforeSec)
          ? PROMPT_CACHE_AUTO_COMPACT_BEFORE_PRESETS
          : [...PROMPT_CACHE_AUTO_COMPACT_BEFORE_PRESETS, draftBeforeSec].sort((a, b) => a - b);
        beforeSelect.setProps({
          disabled: !unlocked,
          ariaLabel: beforeLabel,
          modelValue: String(draftBeforeSec),
          options: beforePresets.map((sec) => ({
            value: String(sec),
            label: t('settings.oth.promptCacheTtlSeconds', { count: sec }),
          })),
        });
      }

      const runtimeFeedback = activeEnabled
        ? formatAutoCompactFeedback(latestPromptCache, latestSettings, latestEndpoint)
        : { text: '', tone: '' };
      patchText(runtimeStatusTextEl, runtimeFeedback.text);
      patchAttr(runtimeStatusEl, 'title', runtimeFeedback.text || null);
      patchClasses(runtimeStatusEl, {
        'is-ok': Boolean(runtimeFeedback.text && runtimeFeedback.tone === 'ok'),
        'is-active': Boolean(runtimeFeedback.text && runtimeFeedback.tone === 'active'),
        'is-error': Boolean(runtimeFeedback.text && runtimeFeedback.tone === 'error'),
      });
      patchAttr(runtimeStatusEl, 'hidden', !runtimeFeedback.text);
      const nextLayoutSig = `${draftGateOpen ? 1 : 0}|${unlocked ? 1 : 0}|${activeEnabled ? 1 : 0}|${runtimeFeedback.text ? 1 : 0}`;
      if (nextLayoutSig !== lastLayoutSig) {
        lastLayoutSig = nextLayoutSig;
        getProps().onLayoutChange?.();
      }
    }

    function update({ settings, promptCache, endpoint } = {}) {
      if (settings) {
        latestSettings = settings;
        draftGateOpen = isRiskyAutoCompactEntryOpen(settings);
        if (!acceptingRisk) {
          draftRiskAccepted = draftGateOpen && settings.promptCacheAutoCompactRiskAccepted === true;
        }
        draftEnabled =
          draftGateOpen &&
          draftRiskAccepted &&
          normalizePromptCacheAutoCompactEnabled(settings.promptCacheAutoCompactEnabled);
        draftMinContextPct = normalizePromptCacheAutoCompactMinContextPct(
          settings.promptCacheAutoCompactMinContextPct
        );
        draftBeforeSec = normalizePromptCacheAutoCompactBeforeSec(
          settings.promptCacheAutoCompactBeforeSec
        );
      }
      if (promptCache !== undefined) latestPromptCache = promptCache;
      if (endpoint !== undefined) latestEndpoint = endpoint;
      render();
    }

    function refreshLabels() {
      lastMinCtxSig = '';
      lastBeforeSig = '';
      patchText(titleEl, t('settings.oth.autoCompactTitle'));
      patchText(toggleDescEl, t('settings.oth.autoCompactEnableDesc'));
      patchText(minCtxLabelEl, t('settings.oth.autoCompactMinCtxLabel'));
      patchText(beforeLabelEl, t('settings.oth.autoCompactBeforeLabel'));
      render();
    }

    onCleanup(() => {
      disposed = true;
      enableToggle.destroy();
      minCtxSelect.destroy();
      beforeSelect.destroy();
    });

    render();

    function closeMenus() {
      minCtxSelect.close();
      beforeSelect.close();
    }

    return {
      el: panelEl,
      refs: {
        panelEl,
        riskMask,
        riskAcceptBtn,
        enableToggle,
        minCtxSelect,
        beforeSelect,
        runtimeStatusEl,
        closeMenus,
        update,
        refreshLabels,
      },
    };
  },
});
