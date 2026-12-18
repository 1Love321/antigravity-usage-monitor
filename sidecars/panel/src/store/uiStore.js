/**
 * @fileoverview UI navigation and view state store.
 */

import { createReactiveStore } from '../core/reactive.js';
import { t } from '../i18n/index.js';

export function getViewTabs({ includeConsumption = true } = {}) {
  const tabs = [{ value: 'overview', label: t('nav.overview'), icon: 'pulse' }];
  if (includeConsumption !== false) {
    tabs.push({ value: 'consumption', label: t('nav.consumption'), icon: 'chart-bar' });
  }
  tabs.push(
    { value: 'steps', label: t('nav.steps'), icon: 'table' },
    { value: 'settings', label: t('nav.settings'), icon: 'sliders' }
  );
  return tabs;
}

export const DEEP_DEVELOPER_UNLOCK_TAPS = 7;

export const uiStore = createReactiveStore({
  activeView: 'overview',
  monitorVisible: true,
  stepsSubTab: 'steps', // 'turns' | 'steps' | 'models'
  settingsSubTab: 'general', // 'general' | 'structure' | 'sessions' | 'account' | 'developer' | 'other'
  settingsStructureTab: 'mount', // 'mount' | 'hover' | 'overview' | 'consumption' | 'steps'
  deepDeveloperUnlocked: false, // 仅当前面板会话内存有效，关闭或重启后自动恢复隐藏
  selectedAgentScope: 'all', // 'all' | 'main' | <subagent cascadeId>
  ctxInspectorAgentId: 'main', // 'main' | 'auto' | <subagent cascadeId>
  toast: null, // { id, message, detail, actionLabel, onAction, tone, durationMs }
  pluginUpdateNotice: null, // { id, message, tone: 'error' | 'warn', createdAtMs }
  settingsFocusTarget: null, // { id, tab: 'general', section: 'plugin-update' }
});

let toastSeq = 0;
let pluginUpdateNoticeSeq = 0;
let settingsFocusSeq = 0;

/**
 * 触发全局底部轻量通知条（用于文件导出路径提示、一键定位文件夹及剪贴板复制反馈）。
 *
 * @param {{ message: string, detail?: string, actionLabel?: string, onAction?: (() => void) | null, tone?: 'ok' | 'info' | 'warn', durationMs?: number }} toastConfig
 * @returns {number}
 */
export function showUiToast(toastConfig) {
  if (!toastConfig || !toastConfig.message) return 0;
  toastSeq += 1;
  uiStore.setState({
    toast: {
      id: toastSeq,
      message: String(toastConfig.message),
      detail: toastConfig.detail ? String(toastConfig.detail) : '',
      actionLabel: toastConfig.actionLabel ? String(toastConfig.actionLabel) : '',
      onAction: typeof toastConfig.onAction === 'function' ? toastConfig.onAction : null,
      tone: toastConfig.tone || 'ok',
      durationMs: Number(toastConfig.durationMs) >= 0 ? Number(toastConfig.durationMs) : 5200,
    },
  });
  return toastSeq;
}

export function dismissUiToast(toastId = 0) {
  const cur = uiStore.getState().toast;
  if (!cur) return;
  if (toastId && cur.id !== toastId) return;
  uiStore.setState({ toast: null });
}

export function setPluginUpdateNotice(message, { tone = 'error' } = {}) {
  const text = String(message || '').trim();
  if (!text) return 0;
  pluginUpdateNoticeSeq += 1;
  uiStore.setState({
    pluginUpdateNotice: {
      id: pluginUpdateNoticeSeq,
      message: text,
      tone: tone === 'warn' ? 'warn' : 'error',
      createdAtMs: Date.now(),
    },
  });
  return pluginUpdateNoticeSeq;
}

export function clearPluginUpdateNotice(noticeId = 0) {
  const cur = uiStore.getState().pluginUpdateNotice;
  if (!cur) return;
  if (noticeId && cur.id !== noticeId) return;
  uiStore.setState({ pluginUpdateNotice: null });
}

export function consumeSettingsFocusTarget(targetId = 0) {
  const cur = uiStore.getState().settingsFocusTarget;
  if (!cur) return;
  if (targetId && cur.id !== targetId) return;
  uiStore.setState({ settingsFocusTarget: null });
}

export function navigateToPluginUpdateFailure(message = '', { tone = 'error' } = {}) {
  const cur = uiStore.getState().pluginUpdateNotice;
  const text = String(message || cur?.message || t('settings.gen.updateFailedMsg')).trim();
  pluginUpdateNoticeSeq += 1;
  settingsFocusSeq += 1;
  uiStore.setState({
    activeView: 'settings',
    settingsSubTab: 'general',
    pluginUpdateNotice: text
      ? {
          id: pluginUpdateNoticeSeq,
          message: text,
          tone: tone === 'warn' ? 'warn' : 'error',
          createdAtMs: Date.now(),
        }
      : cur,
    settingsFocusTarget: {
      id: settingsFocusSeq,
      tab: 'general',
      section: 'plugin-update',
    },
  });
  return settingsFocusSeq;
}

export function getVisibleMonitorView(state = uiStore.getState()) {
  return state.monitorVisible ? state.activeView : null;
}

export function unlockDeepDeveloperMode({ navigate = true } = {}) {
  const patch = { deepDeveloperUnlocked: true };
  if (navigate) {
    patch.activeView = 'settings';
    patch.settingsSubTab = 'developer';
  }
  uiStore.setState(patch, { sync: true });
}

export function lockDeepDeveloperMode({ fallbackSubTab = 'general' } = {}) {
  const cur = uiStore.getState();
  if (!cur.deepDeveloperUnlocked && cur.settingsSubTab !== 'developer') return;
  const patch = { deepDeveloperUnlocked: false };
  if (cur.settingsSubTab === 'developer') {
    patch.settingsSubTab = fallbackSubTab;
  }
  uiStore.setState(patch, { sync: true });
}
