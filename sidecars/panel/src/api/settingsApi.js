/**
 * @fileoverview settingsApi business requests.
 */

import { callSidecarApi } from '../core/httpClient.js';

export function postSettingsPatch(patch, context) {
  return callSidecarApi('/api/settings', { method: 'POST', body: patch, context });
}
export function postSettingsReset(context) {
  return callSidecarApi('/api/settings/reset', { method: 'POST', body: {}, context });
}
export function postModelContextWindow(modelId, option, context) {
  return callSidecarApi('/api/context-window', { method: 'POST', body: { modelId, option }, context });
}
export function cacheHostThemeSnapshot(snapshot, context) {
  return postSettingsPatch({ __hostThemeAction: 'cache', payload: snapshot }, context);
}
export function postPromptCacheAutoCompactAction(payload, context) {
  return callSidecarApi('/api/prompt-cache/auto-compact', { method: 'POST', body: payload, context });
}
