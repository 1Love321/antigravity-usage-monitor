import test from 'node:test';
import assert from 'node:assert/strict';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';

import {
  DEFAULT_PROMPT_CACHE_ALERT_ENABLED,
  DEFAULT_PROMPT_CACHE_DESKTOP_NOTIFY,
  DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC,
  DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT,
  PROMPT_CACHE_MIN_CONTEXT_PCT_PRESETS,
  DEFAULT_PROMPT_CACHE_OVERLAY_ALERT,
  DEFAULT_PROMPT_CACHE_WARN_BEFORE_SEC,
  TOPBAR_SLOT_KEYS,
  DEFAULT_TOPBAR_SLOTS,
  derivePromptCacheModelGroupId,
  normalizePromptCacheAlertEnabled,
  normalizePromptCacheDesktopNotify,
  normalizePromptCacheFamilyTtlSec,
  normalizePromptCacheMinContextPct,
  normalizePromptCacheModelTtlSec,
  normalizePromptCacheOverlayAlert,
  normalizePromptCacheOverlayGlow,
  normalizePromptCacheTtlSeconds,
  normalizePromptCacheWarnBeforeSec,
  resolvePromptCacheTtlSec,
} from '../shared/settings-normalization.mjs';

import {
  evaluatePromptCacheAutoCompactStatus,
  evaluatePromptCacheStatus,
  formatPromptCacheContextSummary,
  formatPromptCacheCountdown,
} from '../shared/telemetry-display-rules.mjs';

import { normalizeFullSettings } from '../backend/settings/schema.mjs';
import {
  clearPromptCacheAutoCompactTimers,
  clearPromptCacheDesktopAlerts,
  executePromptCacheAutoCompactAction,
  getPromptCacheAutoCompactSnapshot,
  resetPromptCacheAutoCompactState,
  resetPromptCacheDesktopAlertState,
  syncPromptCacheAutoCompactTimer,
  syncPromptCacheDesktopAlertTimer,
} from '../backend/api/telemetry.mjs';
import { dispatchLocalPromptCacheCompactViaLsRpc } from '../backend/upstream/rpc.mjs';

import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';

test('prompt cache settings defaults, normalization, TTL precedence, and portable backup round-trip', () => {
  assert.equal(DEFAULT_PROMPT_CACHE_ALERT_ENABLED, false);
  assert.equal(DEFAULT_PROMPT_CACHE_MIN_CONTEXT_PCT, 50);
  assert.equal(PROMPT_CACHE_MIN_CONTEXT_PCT_PRESETS.includes(90), true);
  assert.equal(DEFAULT_PROMPT_CACHE_WARN_BEFORE_SEC, 60);
  assert.equal(DEFAULT_PROMPT_CACHE_OVERLAY_ALERT, true);
  assert.equal(DEFAULT_PROMPT_CACHE_DESKTOP_NOTIFY, false);
  assert.deepEqual(DEFAULT_PROMPT_CACHE_FAMILY_TTL_SEC, {
    Claude: 300,
    Gemini: 300,
    GPT: 300,
    Other: 0,
  });

  // cache_ttl is registered in TOPBAR_SLOT_KEYS but NOT enabled in default capsule layout
  assert.equal(TOPBAR_SLOT_KEYS.includes('cache_ttl'), true);
  assert.equal(DEFAULT_TOPBAR_SLOTS.includes('cache_ttl'), false);

  const defaults = normalizeFullSettings({});
  assert.equal(defaults.promptCacheAlertEnabled, false);
  assert.equal(defaults.promptCacheMinContextPct, 50);
  assert.equal(defaults.promptCacheWarnBeforeSec, 60);
  assert.equal(defaults.promptCacheOverlayAlert, true);
  assert.equal(defaults.promptCacheOverlayGlow, true);
  assert.equal(defaults.promptCacheDesktopNotify, false);
  assert.deepEqual(defaults.promptCacheFamilyTtlSec, {
    Claude: 300,
    Gemini: 300,
    GPT: 300,
    Other: 0,
  });
  assert.deepEqual(defaults.promptCacheModelTtlSec, {});

  // Normalization & bounds + legacy glow fallback when old settings disabled promptCacheOverlayAlert
  assert.equal(normalizePromptCacheAlertEnabled(undefined), false);
  assert.equal(normalizePromptCacheAlertEnabled('true'), false);
  assert.equal(normalizePromptCacheAlertEnabled(true), true);
  assert.equal(normalizePromptCacheOverlayAlert(undefined), true);
  assert.equal(normalizePromptCacheOverlayAlert(false), false);
  assert.equal(normalizePromptCacheOverlayGlow(undefined), true);
  assert.equal(normalizePromptCacheOverlayGlow(undefined, false), false);
  assert.equal(normalizePromptCacheOverlayGlow(true, false), true);
  assert.equal(normalizePromptCacheOverlayGlow(false, true), false);
  assert.equal(normalizeFullSettings({ promptCacheOverlayAlert: false }).promptCacheOverlayGlow, false);
  assert.equal(
    normalizeFullSettings({ promptCacheOverlayAlert: false, promptCacheOverlayGlow: true }).promptCacheOverlayGlow,
    true
  );
  assert.equal(normalizePromptCacheDesktopNotify(undefined), false);
  assert.equal(normalizePromptCacheDesktopNotify(true), true);

  assert.equal(normalizePromptCacheMinContextPct(-10), 50);
  assert.equal(normalizePromptCacheMinContextPct(0), 0);
  assert.equal(normalizePromptCacheMinContextPct(65), 65);
  assert.equal(normalizePromptCacheMinContextPct(150), 100);
  assert.equal(normalizePromptCacheMinContextPct('bad'), 50);

  assert.equal(normalizePromptCacheWarnBeforeSec(5), 15);
  assert.equal(normalizePromptCacheWarnBeforeSec(90), 90);
  assert.equal(normalizePromptCacheWarnBeforeSec(9999), 600);
  assert.equal(normalizePromptCacheWarnBeforeSec(NaN), 60);

  assert.equal(normalizePromptCacheTtlSeconds(0), 0);
  assert.equal(normalizePromptCacheTtlSeconds(10), 60);
  assert.equal(normalizePromptCacheTtlSeconds(600), 600);
  assert.equal(normalizePromptCacheTtlSeconds(99999), 7200);
  assert.equal(normalizePromptCacheTtlSeconds('invalid', null), null);

  assert.deepEqual(
    normalizePromptCacheFamilyTtlSec({
      Claude: 3600,
      Gemini: 0,
      GPT: 20, // clamps to 60
      Other: 'bad', // falls back to 0
      UnknownFamily: 500,
    }),
    { Claude: 3600, Gemini: 0, GPT: 60, Other: 0 }
  );

  // Per-model overrides strip unsafe keys and clamp values
  assert.deepEqual(
    normalizePromptCacheModelTtlSec({
      'model:claude-opus-5-5': 3600,
      MODEL_PLACEHOLDER_M427: 0,
      __proto__: 600,
      constructor: 600,
      'invalid key with spaces!': 600,
      'model:bad-val': 'not-a-number',
    }),
    {
      'model:claude-opus-5-5': 3600,
      MODEL_PLACEHOLDER_M427: 0,
    }
  );

  // Model group derivation matches getContextWindowModels: strips effort suffix while preserving -thinking model identity
  assert.equal(
    derivePromptCacheModelGroupId({
      modelKey: 'MODEL_CLAUDE_OPUS_THINKING',
      modelUpstream: 'claude-opus-5-5-thinking-high',
      modelLabel: 'Claude Opus 5.5 Thinking (High)',
    }),
    'model:claude-opus-5-5-thinking'
  );
  assert.equal(
    derivePromptCacheModelGroupId({
      modelKey: 'MODEL_PLACEHOLDER_M427',
      modelUpstream: 'gemini-4-carbon-high',
      modelLabel: 'Gemini 4 Carbon (High)',
    }),
    'model:gemini-4-carbon'
  );

  // TTL resolution precedence: per-model group > raw modelKey > family default
  const customSettings = normalizeFullSettings({
    promptCacheAlertEnabled: true,
    promptCacheFamilyTtlSec: { Claude: 300, Gemini: 600, GPT: 300, Other: 0 },
    promptCacheModelTtlSec: {
      'model:claude-opus-5-5': 3600,
      'model:gemini-4-carbon': 0, // explicit disable overrides Gemini 600s family default
      MODEL_CUSTOM_X: 900,
    },
  });

  assert.equal(
    resolvePromptCacheTtlSec(
      { modelGroupId: 'model:claude-opus-5-5-thinking', modelKey: 'MODEL_CLAUDE_OPUS', modelFamily: 'Claude' },
      customSettings
    ).ttlSec,
    3600
  );
  assert.equal(
    resolvePromptCacheTtlSec(
      { modelGroupId: 'model:gemini-4-carbon', modelKey: 'MODEL_PLACEHOLDER_M427', modelFamily: 'Gemini' },
      customSettings
    ).ttlSec,
    0
  );
  assert.equal(
    resolvePromptCacheTtlSec(
      { modelGroupId: 'model:other-x', modelKey: 'MODEL_CUSTOM_X', modelFamily: 'Other' },
      customSettings
    ).ttlSec,
    900
  );
  assert.equal(
    resolvePromptCacheTtlSec(
      { modelGroupId: 'model:claude-sonnet-4', modelKey: 'MODEL_CLAUDE_SONNET', modelFamily: 'Claude' },
      customSettings
    ).ttlSec,
    300
  );

  // Portable backup export/import preserves all 8 prompt-cache fields cleanly
  const exportedJson = buildExportableSettingsJson({
    ...customSettings,
    promptCacheMinContextPct: 60,
    promptCacheWarnBeforeSec: 90,
    promptCacheOverlayAlert: false,
    promptCacheOverlayGlow: true,
    promptCacheDesktopNotify: true,
  });
  const parsed = parseImportedSettingsJson(exportedJson);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.patch.promptCacheAlertEnabled, true);
  assert.equal(parsed.patch.promptCacheMinContextPct, 60);
  assert.equal(parsed.patch.promptCacheWarnBeforeSec, 90);
  assert.equal(parsed.patch.promptCacheOverlayAlert, false);
  assert.equal(parsed.patch.promptCacheOverlayGlow, true);
  assert.equal(parsed.patch.promptCacheDesktopNotify, true);
  // Legacy backup with promptCacheOverlayAlert: false and no promptCacheOverlayGlow keeps both off
  const legacyParsed = parseImportedSettingsJson(
    JSON.stringify({ version: 1, settings: { promptCacheOverlayAlert: false } })
  );
  assert.equal(legacyParsed.ok, true);
  assert.equal(legacyParsed.patch.promptCacheOverlayAlert, false);
  assert.equal(legacyParsed.patch.promptCacheOverlayGlow, false);
  assert.deepEqual(parsed.patch.promptCacheFamilyTtlSec, {
    Claude: 300,
    Gemini: 600,
    GPT: 300,
    Other: 0,
  });
  assert.deepEqual(parsed.patch.promptCacheModelTtlSec, {
    'model:claude-opus-5-5': 3600,
    'model:gemini-4-carbon': 0,
    MODEL_CUSTOM_X: 900,
  });
});

test('evaluatePromptCacheStatus handles all lifecycle states and alert suppression guards', () => {
  assert.equal(formatPromptCacheCountdown(0), '0s');
  assert.equal(formatPromptCacheCountdown(45), '45s');
  assert.equal(formatPromptCacheCountdown(60), '1m');
  assert.equal(formatPromptCacheCountdown(245), '4m05s');
  assert.equal(formatPromptCacheCountdown(3665), '1h01m');
  assert.equal(formatPromptCacheContextSummary(72.4, 145000), '72% (145.0k)');
  assert.equal(formatPromptCacheContextSummary(60, 0), '60%');

  const baseNow = 1_770_000_000_000;
  const enabledSettings = normalizeFullSettings({
    promptCacheAlertEnabled: true,
    promptCacheMinContextPct: 50,
    promptCacheWarnBeforeSec: 60,
    promptCacheFamilyTtlSec: { Claude: 300, Gemini: 300, GPT: 300, Other: 0 },
  });

  const baseAnchor = {
    cascadeId: 'Conv-Alpha',
    title: 'Main Task',
    isMainRunning: false,
    hasRunningSubagents: false,
    waitingApproval: false,
    lastTouchMs: baseNow - 120_000, // 180s left of 300s
    lastStepIsCompaction: false,
    contextTokens: 145000,
    contextLimitTokens: 200000,
    contextPct: 72.5,
    modelKey: 'MODEL_CLAUDE_SONNET',
    modelGroupId: 'model:claude-sonnet-4',
    modelFamily: 'Claude',
    modelLabel: 'Claude Sonnet 4',
  };

  // Disabled by default
  const offEval = evaluatePromptCacheStatus(baseAnchor, normalizeFullSettings({}), baseNow);
  assert.equal(offEval.state, 'disabled');
  assert.equal(offEval.shouldAlert, false);

  // Idle empty (missing anchor or lastTouchMs)
  const emptyEval = evaluatePromptCacheStatus({ ...baseAnchor, lastTouchMs: 0 }, enabledSettings, baseNow);
  assert.equal(emptyEval.state, 'idle_empty');
  assert.equal(emptyEval.shouldAlert, false);

  // Model disabled (Other family default TTL = 0)
  const modelOffEval = evaluatePromptCacheStatus(
    { ...baseAnchor, modelFamily: 'Other', modelGroupId: 'model:unknown' },
    enabledSettings,
    baseNow
  );
  assert.equal(modelOffEval.state, 'model_disabled');
  assert.equal(modelOffEval.shouldAlert, false);

  // Main session running suppresses warning
  const runningEval = evaluatePromptCacheStatus(
    { ...baseAnchor, isMainRunning: true },
    enabledSettings,
    baseNow
  );
  assert.equal(runningEval.state, 'running');
  assert.equal(runningEval.shouldAlert, false);

  // Already compacted suppresses warning
  const compactedEval = evaluatePromptCacheStatus(
    { ...baseAnchor, lastStepIsCompaction: true },
    enabledSettings,
    baseNow
  );
  assert.equal(compactedEval.state, 'compacted');
  assert.equal(compactedEval.shouldAlert, false);

  // Context below percentage threshold suppresses warning (30% < 50%)
  const belowEval = evaluatePromptCacheStatus(
    { ...baseAnchor, contextTokens: 60000, contextLimitTokens: 200000, contextPct: 30 },
    enabledSettings,
    baseNow
  );
  assert.equal(belowEval.state, 'below_threshold');
  assert.equal(belowEval.shouldAlert, false);

  // Derived percentage fallback when contextPct omitted (120k / 200k = 60% >= 50%)
  const derivedPctEval = evaluatePromptCacheStatus(
    { ...baseAnchor, contextTokens: 120000, contextLimitTokens: 200000, contextPct: 0 },
    enabledSettings,
    baseNow
  );
  assert.equal(derivedPctEval.contextPct, 60);
  assert.equal(derivedPctEval.state, 'warm');

  // Warm state (180s left > 60s warn threshold)
  const warmEval = evaluatePromptCacheStatus(baseAnchor, enabledSettings, baseNow);
  assert.equal(warmEval.state, 'warm');
  assert.equal(warmEval.remainingSec, 180);
  assert.equal(warmEval.shouldAlert, false);
  assert.equal(warmEval.cycleKey, `conv-alpha:${baseAnchor.lastTouchMs}`);

  // Expiring state (45s left <= 60s warn threshold) -> shouldAlert: true
  const expiringEval = evaluatePromptCacheStatus(
    { ...baseAnchor, lastTouchMs: baseNow - 255_000 },
    enabledSettings,
    baseNow
  );
  assert.equal(expiringEval.state, 'expiring');
  assert.equal(expiringEval.remainingSec, 45);
  assert.equal(expiringEval.shouldAlert, true);

  // Expiring state suppressed while subagents are running or waiting approval
  const subBusyEval = evaluatePromptCacheStatus(
    { ...baseAnchor, lastTouchMs: baseNow - 255_000, hasRunningSubagents: true },
    enabledSettings,
    baseNow
  );
  assert.equal(subBusyEval.state, 'expiring');
  assert.equal(subBusyEval.shouldAlert, false);

  const approvalEval = evaluatePromptCacheStatus(
    { ...baseAnchor, lastTouchMs: baseNow - 255_000, waitingApproval: true },
    enabledSettings,
    baseNow
  );
  assert.equal(approvalEval.state, 'expiring');
  assert.equal(approvalEval.shouldAlert, false);

  // Expired state (0s left) -> shouldAlert: false
  const expiredEval = evaluatePromptCacheStatus(
    { ...baseAnchor, lastTouchMs: baseNow - 305_000 },
    enabledSettings,
    baseNow
  );
  assert.equal(expiredEval.state, 'expired');
  assert.equal(expiredEval.remainingSec, 0);
  assert.equal(expiredEval.shouldAlert, false);
});

test('backend buildTelemetryPayloadInternal anchors promptCache on main agent valid prefill createdAtMs only', async () => {
  const claudeModel = 'MODEL_CLAUDE_SONNET_4';
  const validCreatedIso = '2026-04-01T10:00:00.000Z';
  const validFinishedIso = '2026-04-01T10:00:40.000Z';
  const failedAttemptIso = '2026-04-01T10:02:00.000Z';
  const imageGenIso = '2026-04-01T10:03:00.000Z';
  const subagentLaterIso = '2026-04-01T10:04:00.000Z';

  const h = backendHarness({
    settings: { promptCacheAlertEnabled: true },
    availableModels: {
      'claude-sonnet-4-thinking': { model: claudeModel, maxTokens: 200000, maxOutputTokens: 32000 },
    },
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Claude Sonnet 4 (Thinking)',
            modelId: 'claude-sonnet-4-thinking',
            modelOrAlias: { model: claudeModel },
          },
        ],
      },
    },
    summaries: {
      'conv-main': {
        summary: 'Main Refactor',
        stepCount: 4,
        lastModifiedTime: subagentLaterIso,
        status: 'IDLE',
      },
    },
    trajectories: {
      'conv-main': {
        trajectory: {
          steps: [
            // Step 0: valid main agent LLM turn (createdAtMs must be chosen, NOT finishedGeneratingAt!)
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              metadata: {
                createdAt: validCreatedIso,
                finishedGeneratingAt: validFinishedIso,
                modelUsage: {
                  model: claudeModel,
                  inputTokens: 120000,
                  cacheReadTokens: 30000,
                  outputTokens: 1200,
                },
              },
              plannerResponse: { response: 'Done.' },
            },
            // Step 1: failed 429 attempt later -> must be ignored for cache anchor
            {
              type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
              status: 'CORTEX_STEP_STATUS_ERROR',
              metadata: {
                createdAt: failedAttemptIso,
                modelUsage: {
                  model: claudeModel,
                  inputTokens: 120000,
                  outputTokens: 0,
                },
              },
              errorMessage: { error: { userErrorMessage: 'HTTP 429 Too Many Requests' } },
            },
            // Step 2: real-shape image generation step later (no modelUsage) -> produces isImageGenStep=true, must be ignored
            {
              type: 'CORTEX_STEP_TYPE_GENERATE_IMAGE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                createdAt: imageGenIso,
                completedAt: '2026-04-01T10:03:05.000Z',
              },
              generateImage: {
                prompt: 'draw diagram',
                modelName: 'gemini-3-pro-image',
                generatedMedia: { uri: 'file:///tmp/out.png' },
              },
            },
            // Step 3: subagent step with a newer timestamp -> must NOT pollute main session anchor
            {
              type: 'CORTEX_STEP_TYPE_SUBAGENT',
              metadata: {
                createdAt: subagentLaterIso,
              },
              subagent: {
                subagentId: 'sub-1',
                trajectory: {
                  steps: [
                    {
                      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                      metadata: {
                        createdAt: subagentLaterIso,
                        finishedGeneratingAt: '2026-04-01T10:04:10.000Z',
                        modelUsage: {
                          model: claudeModel,
                          inputTokens: 50000,
                          outputTokens: 500,
                        },
                      },
                      plannerResponse: { response: 'Subagent done.' },
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
  });

  const payload = await h.buildTelemetryPayloadInternal('conv-main');
  const pc = payload.activeConversation?.promptCache;
  assert.ok(pc, 'activeConversation.promptCache should be populated');
  assert.equal(pc.cascadeId, 'conv-main');
  assert.equal(
    pc.lastTouchMs,
    Date.parse(validCreatedIso),
    'lastTouchMs must use valid main step createdAtMs rather than finishedGeneratingAt, failed step, image step, or subagent step'
  );
  assert.notEqual(pc.lastTouchMs, Date.parse(validFinishedIso));
  assert.equal(pc.isMainRunning, false);
  assert.equal(pc.hasRunningSubagents, false);
  assert.equal(pc.lastStepIsCompaction, false);
  assert.equal(pc.modelFamily, 'Claude');
  assert.equal(pc.modelGroupId, 'model:claude-sonnet-4-thinking');
  assert.ok(pc.contextTokens >= 120000, 'contextTokens should reflect main context usage');

  // Verify compaction step detection suppresses alerts
  const compactedHarness = backendHarness({
    settings: { promptCacheAlertEnabled: true },
    summaries: {
      'conv-compacted': {
        summary: 'Compacted Chat',
        stepCount: 2,
        lastModifiedTime: '2026-04-01T10:05:00.000Z',
        status: 'IDLE',
      },
    },
    trajectories: {
      'conv-compacted': {
        trajectory: {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              metadata: {
                createdAt: validCreatedIso,
                finishedGeneratingAt: validFinishedIso,
                modelUsage: { model: claudeModel, inputTokens: 130000, outputTokens: 500 },
              },
              plannerResponse: { response: 'Before compact' },
            },
            {
              type: 'CORTEX_STEP_TYPE_CHECKPOINT',
              metadata: {
                createdAt: '2026-04-01T10:05:00.000Z',
                modelUsage: { model: claudeModel, inputTokens: 130000, outputTokens: 2000 },
              },
              checkpoint: { userIntent: 'Compact conversation history' },
            },
          ],
        },
      },
    },
  });
  const compactPayload = await compactedHarness.buildTelemetryPayloadInternal('conv-compacted');
  assert.equal(compactPayload.activeConversation?.promptCache?.lastStepIsCompaction, true);
});

test('syncPromptCacheDesktopAlertTimer schedules one-shot alert, deduplicates per cycle, and cancels on disable', async () => {
  resetPromptCacheDesktopAlertState();
  try {
    const notifications = [];
    const onNotify = (copy, ev) => {
      notifications.push({ copy, ev });
    };

    const disabledSettings = normalizeFullSettings({
      promptCacheAlertEnabled: false,
      promptCacheDesktopNotify: true,
    });
    const enabledSettings = normalizeFullSettings({
      promptCacheAlertEnabled: true,
      promptCacheDesktopNotify: true,
      promptCacheMinContextPct: 50,
      promptCacheWarnBeforeSec: 60,
      promptCacheFamilyTtlSec: { Claude: 300, Gemini: 300, GPT: 300, Other: 0 },
    });

    const now1 = Date.now();
    // 45ms before entering the expiring window (ttl=300s, warn=60s -> triggers at lastTouchMs + 240_000)
    const warmAnchor = {
      cascadeId: 'conv-timer-1',
      title: 'Long Refactor Session',
      isMainRunning: false,
      hasRunningSubagents: false,
      waitingApproval: false,
      lastTouchMs: now1 - 240_000 + 45,
      lastStepIsCompaction: false,
      contextTokens: 150000,
      contextLimitTokens: 200000,
      contextPct: 75,
      modelKey: 'MODEL_CLAUDE_SONNET',
      modelGroupId: 'model:claude-sonnet-4',
      modelFamily: 'Claude',
      modelLabel: 'Claude Sonnet 4',
    };

    // Feature disabled -> no-op
    const rOff = syncPromptCacheDesktopAlertTimer(warmAnchor, disabledSettings, {
      nowMs: now1,
      dispatchDesktopNotificationFn: onNotify,
      getLatestSettingsFn: () => disabledSettings,
    });
    assert.equal(rOff.action, 'disabled');
    assert.equal(notifications.length, 0);

    // Warm -> schedules exact one-shot timer (~45ms)
    const rSched = syncPromptCacheDesktopAlertTimer(warmAnchor, enabledSettings, {
      nowMs: now1,
      dispatchDesktopNotificationFn: onNotify,
      getLatestSettingsFn: () => enabledSettings,
    });
    assert.equal(rSched.action, 'scheduled');
    assert.ok(rSched.delayMs >= 0 && rSched.delayMs <= 60);

    // Second poll within same cycle keeps existing timer instead of duplicating
    const rKept = syncPromptCacheDesktopAlertTimer(warmAnchor, enabledSettings, {
      nowMs: now1 + 5,
      dispatchDesktopNotificationFn: onNotify,
      getLatestSettingsFn: () => enabledSettings,
    });
    assert.equal(rKept.action, 'kept_timer');

    // Wait for real one-shot timer to fire
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(notifications.length, 1, 'One-shot desktop timer should fire exactly once');
    assert.ok(notifications[0].copy.title.includes('主会话缓存即将过期'));

    // Subsequent poll in same cycle deduplicates and never re-notifies
    const rDup = syncPromptCacheDesktopAlertTimer(warmAnchor, enabledSettings, {
      nowMs: Date.now(),
      dispatchDesktopNotificationFn: onNotify,
      getLatestSettingsFn: () => enabledSettings,
    });
    assert.equal(rDup.action, 'already_notified_or_empty');
    assert.equal(notifications.length, 1);

    // Early timer wakeup within Windows 15.6ms clock quantization must still fire instead of dropping silently
    const nowSkew = Date.now();
    const skewAnchor = {
      ...warmAnchor,
      cascadeId: 'conv-timer-skew',
      lastTouchMs: nowSkew - 240_000 + 30,
    };
    const rSkew = syncPromptCacheDesktopAlertTimer(skewAnchor, enabledSettings, {
      nowMs: nowSkew + 20, // schedules ~10ms timer that fires ~20ms before wall-clock triggerAtMs
      dispatchDesktopNotificationFn: onNotify,
      getLatestSettingsFn: () => enabledSettings,
    });
    assert.equal(rSkew.action, 'scheduled');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(notifications.length, 2, 'Early timer wakeup within clock-skew grace should still notify');

    // New cycle scheduled, then cancelled via clearPromptCacheDesktopAlerts() before firing -> zero notification
    const now2 = Date.now();
    const cancelAnchor = {
      ...warmAnchor,
      cascadeId: 'conv-timer-2',
      lastTouchMs: now2 - 240_000 + 60,
    };
    const rSched2 = syncPromptCacheDesktopAlertTimer(cancelAnchor, enabledSettings, {
      nowMs: now2,
      dispatchDesktopNotificationFn: onNotify,
      getLatestSettingsFn: () => enabledSettings,
    });
    assert.equal(rSched2.action, 'scheduled');
    clearPromptCacheDesktopAlerts();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(notifications.length, 2, 'Cancelled timer must not fire');

    // Subagent busy clears/pauses pending timer
    const now3 = Date.now();
    const busyAnchor = {
      ...warmAnchor,
      cascadeId: 'conv-timer-3',
      lastTouchMs: now3 - 250_000, // already inside expiring window
      hasRunningSubagents: true,
    };
    const rBusy = syncPromptCacheDesktopAlertTimer(busyAnchor, enabledSettings, {
      nowMs: now3,
      dispatchDesktopNotificationFn: onNotify,
      getLatestSettingsFn: () => enabledSettings,
    });
    assert.equal(rBusy.action, 'paused_busy');
    assert.equal(notifications.length, 2);

    // Verify disabling via backend executeSettingsAction cancels pending desktop timers
    const h = backendHarness({
      settings: { promptCacheAlertEnabled: true, promptCacheDesktopNotify: true },
    });
    const now4 = Date.now();
    const res4 = h.executeSettingsAction({ promptCacheAlertEnabled: false });
    assert.equal(res4.status, 200);
    assert.equal(h.loadSettings().promptCacheAlertEnabled, false);
    const rAfterDisable = syncPromptCacheDesktopAlertTimer(
      { ...warmAnchor, cascadeId: 'conv-timer-4', lastTouchMs: now4 - 250_000 },
      h.loadSettings(),
      {
        nowMs: now4,
        dispatchDesktopNotificationFn: onNotify,
        getLatestSettingsFn: () => h.loadSettings(),
      }
    );
    assert.equal(rAfterDisable.action, 'disabled');
  } finally {
    resetPromptCacheDesktopAlertState();
  }
});

test('frontend Run Settings UI, ContextWindowWidget cache pill, and capsule cache_ttl slot gating', async () => {
  const dom = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;

  const savedPatches = [];
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init?.method || 'GET').toUpperCase();
    if (method === 'POST' && String(url || '').includes('/api/settings')) {
      try {
        savedPatches.push(JSON.parse(String(init.body || '{}')));
      } catch {
        savedPatches.push(null);
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, settings: {} }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    setI18nLanguage('zh-CN');

    const { SettingsOtherTab } = await import('../src/views/settings/SettingsOtherTab.js');
    const { ContextWindowWidget } = await import('../src/components/widgets/ContextWindowWidget.js');
    const { getCapsuleMetricOptions, resolveCapsuleMetricPresentation } = await import(
      '../src/registries/metricRegistry.js'
    );

    // 1. SettingsOtherTab: PromptCacheAlertConfig mounted inside Run Settings, default OFF & collapsed
    const tab = SettingsOtherTab({
      onResetSettings: async () => {},
      onShowModal: () => {},
      onLayoutChange: () => {},
    });

    const pcCfg = tab.refs.promptCacheConfig;
    assert.ok(pcCfg, 'promptCacheConfig should be exposed on SettingsOtherTab refs');

    const sampleModels = [
      { id: 'model:claude-opus-5-5', label: 'Claude Opus 5.5', family: 'Claude' },
      { id: 'model:gemini-4-carbon', label: 'Gemini 4 Carbon', family: 'Gemini' },
    ];
    tab.refs.renderSettings(
      normalizeFullSettings({ promptCacheAlertEnabled: false }),
      sampleModels,
      { state: 'active' },
      'win32',
      null,
      null,
      null
    );
    assert.equal(pcCfg.refs.configBoxEl.hasAttribute('hidden'), true, 'Config box stays hidden when OFF');
    assert.equal(pcCfg.refs.expandBtn.hasAttribute('hidden'), true, 'Expand button stays hidden when OFF');

    // Toggle ON -> keeps configBoxEl collapsed by default, reveals compact expandBtn, and persists { promptCacheAlertEnabled: true }
    const enableOnBtn = pcCfg.refs.enableToggle.el.querySelectorAll('button')[0];
    enableOnBtn.dispatchEvent({ type: 'click', target: enableOnBtn, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pcCfg.refs.configBoxEl.hasAttribute('hidden'), true, 'Config box stays collapsed by default even when ON');
    assert.equal(pcCfg.refs.expandBtn.hasAttribute('hidden'), false, 'Expand button appears when toggled ON');
    assert.deepEqual(savedPatches, [{ promptCacheAlertEnabled: true }]);

    // Click expandBtn -> reveals detailed configBoxEl with 90% preset available
    pcCfg.refs.expandBtn.dispatchEvent({
      type: 'click',
      target: pcCfg.refs.expandBtn,
      stopPropagation() {},
    });
    assert.equal(pcCfg.refs.configBoxEl.hasAttribute('hidden'), false, 'Config box expands when user clicks Configure');
    pcCfg.refs.minCtxSelect.refs.triggerBtn.dispatchEvent({
      type: 'click',
      target: pcCfg.refs.minCtxSelect.refs.triggerBtn,
      stopPropagation() {},
    });
    assert.ok(
      pcCfg.refs.minCtxSelect.refs.optionsListEl
        .querySelectorAll('button')
        .some((b) => b.getAttribute('data-value') === '90'),
      'Min context usage selector should include 90% option'
    );
    pcCfg.refs.minCtxSelect.close();

    // Select model:claude-opus-5-5 in targetSelect, then choose 600s (10 min) in ttlSelect
    savedPatches.length = 0;
    pcCfg.refs.targetSelect.refs.triggerBtn.dispatchEvent({
      type: 'click',
      target: pcCfg.refs.targetSelect.refs.triggerBtn,
      stopPropagation() {},
    });
    const opusOpt = pcCfg.refs.targetSelect.refs.optionsListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-value') === 'model:claude-opus-5-5');
    assert.ok(opusOpt, 'Claude Opus 5.5 model group option should be listed in targetSelect');
    opusOpt.dispatchEvent({ type: 'click', target: opusOpt, stopPropagation() {} });

    pcCfg.refs.ttlSelect.refs.triggerBtn.dispatchEvent({
      type: 'click',
      target: pcCfg.refs.ttlSelect.refs.triggerBtn,
      stopPropagation() {},
    });
    const ttl600Opt = pcCfg.refs.ttlSelect.refs.optionsListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-value') === '600');
    assert.ok(ttl600Opt, '600s TTL option should be available');
    ttl600Opt.dispatchEvent({ type: 'click', target: ttl600Opt, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(savedPatches, [
      { promptCacheModelTtlSec: { 'model:claude-opus-5-5': 600 } },
    ]);

    // Clicking expandBtn again collapses configBoxEl cleanly
    pcCfg.refs.expandBtn.dispatchEvent({
      type: 'click',
      target: pcCfg.refs.expandBtn,
      stopPropagation() {},
    });
    assert.equal(pcCfg.refs.configBoxEl.hasAttribute('hidden'), true, 'Config box collapses when clicking Collapse');

    tab.destroy();

    // 2. ContextWindowWidget: ctxCachePillEl hidden when OFF or subagent, shown on main scope with semantic classes
    let currentAgentScope = 'main';
    const ctxWidget = ContextWindowWidget({
      mode: 'overview',
      getCtxAgentId: () => currentAgentScope,
      setCtxAgentId: (id) => {
        currentAgentScope = id;
      },
    });
    const pillEl = ctxWidget.refs.ctxCachePillEl;
    assert.ok(pillEl, 'ContextWindowWidget should expose ctxCachePillEl');

    const nowMs = Date.now();
    const makeTelemetry = (settingsPatch, promptCachePatch = {}) => ({
      settings: normalizeFullSettings(settingsPatch),
      activeConversation: {
        cascadeId: 'conv-ui-1',
        hasSubagents: true,
        context: { totalTokens: 140000, limitTokens: 200000, usedPct: 70, channels: {} },
        agents: [
          {
            agentId: 'main',
            isMain: true,
            index: 0,
            context: { totalTokens: 140000, limitTokens: 200000, usedPct: 70, channels: {} },
          },
          {
            agentId: 'sub-1',
            isMain: false,
            index: 1,
            context: { totalTokens: 40000, limitTokens: 200000, usedPct: 20, channels: {} },
          },
        ],
        promptCache: {
          cascadeId: 'conv-ui-1',
          title: 'UI Test',
          isMainRunning: false,
          hasRunningSubagents: false,
          waitingApproval: false,
          lastTouchMs: nowMs - 100_000,
          lastStepIsCompaction: false,
          contextTokens: 140000,
          contextLimitTokens: 200000,
          contextPct: 70,
          modelKey: 'MODEL_CLAUDE_SONNET',
          modelGroupId: 'model:claude-sonnet-4',
          modelFamily: 'Claude',
          modelLabel: 'Claude Sonnet 4',
          ...promptCachePatch,
        },
      },
    });

    // Disabled -> pill stays hidden
    ctxWidget.refs.update({ data: makeTelemetry({ promptCacheAlertEnabled: false }) });
    assert.equal(pillEl.hasAttribute('hidden'), true);

    // Enabled + warm on main agent -> visible with is-warm
    ctxWidget.refs.update({ data: makeTelemetry({ promptCacheAlertEnabled: true }) });
    assert.equal(pillEl.hasAttribute('hidden'), false);
    assert.equal(pillEl.classList.contains('is-warm'), true);
    assert.equal(pillEl.classList.contains('is-expiring'), false);

    // Enabled + expiring on main agent -> visible with is-expiring
    ctxWidget.refs.update({
      data: makeTelemetry({ promptCacheAlertEnabled: true }, { lastTouchMs: nowMs - 260_000 }),
    });
    assert.equal(pillEl.hasAttribute('hidden'), false);
    assert.equal(pillEl.classList.contains('is-expiring'), true);

    // Inspecting subagent -> pill MUST hide
    currentAgentScope = 'sub-1';
    ctxWidget.refs.update({
      data: makeTelemetry({ promptCacheAlertEnabled: true }, { lastTouchMs: nowMs - 260_000 }),
    });
    assert.equal(pillEl.hasAttribute('hidden'), true, 'Cache TTL pill must hide when inspecting a subagent');

    // Back to main + expired -> visible with is-expired
    currentAgentScope = 'main';
    ctxWidget.refs.update({
      data: makeTelemetry({ promptCacheAlertEnabled: true }, { lastTouchMs: nowMs - 320_000 }),
    });
    assert.equal(pillEl.hasAttribute('hidden'), false);
    assert.equal(pillEl.classList.contains('is-expired'), true);

    ctxWidget.destroy();

    // 3. metricRegistry: capsule option gating & presentation
    const optsOff = getCapsuleMetricOptions({
      includeCacheTtl: true,
      settings: normalizeFullSettings({ promptCacheAlertEnabled: false }),
    });
    assert.equal(optsOff.some((o) => o.value === 'cache_ttl'), false);

    const optsOn = getCapsuleMetricOptions({
      includeCacheTtl: true,
      settings: normalizeFullSettings({ promptCacheAlertEnabled: true }),
    });
    assert.equal(optsOn.some((o) => o.value === 'cache_ttl'), true);

    const optsPreserved = getCapsuleMetricOptions({
      includeCacheTtl: true,
      selectedSlots: ['cache_ttl'],
      settings: normalizeFullSettings({ promptCacheAlertEnabled: false }),
    });
    assert.equal(optsPreserved.some((o) => o.value === 'cache_ttl'), true);

    const enabledSettings = normalizeFullSettings({ promptCacheAlertEnabled: true });
    const warmPres = resolveCapsuleMetricPresentation('cache_ttl', {
      hasTelemetry: true,
      settings: enabledSettings,
      promptCache: {
        cascadeId: 'conv-ui-1',
        isMainRunning: false,
        hasRunningSubagents: false,
        waitingApproval: false,
        lastTouchMs: nowMs - 100_000,
        lastStepIsCompaction: false,
        contextTokens: 140000,
        contextPct: 70,
        modelFamily: 'Claude',
        modelGroupId: 'model:claude-sonnet-4',
      },
    });
    assert.equal(warmPres.metric, 'cache_ttl');
    assert.equal(warmPres.toneClass, 'tone-good');
    assert.ok(/\d+[ms]/.test(warmPres.text));

    const expiringPres = resolveCapsuleMetricPresentation('cache_ttl', {
      hasTelemetry: true,
      settings: enabledSettings,
      promptCache: {
        cascadeId: 'conv-ui-1',
        isMainRunning: false,
        hasRunningSubagents: false,
        waitingApproval: false,
        lastTouchMs: nowMs - 260_000,
        lastStepIsCompaction: false,
        contextTokens: 140000,
        contextPct: 70,
        modelFamily: 'Claude',
        modelGroupId: 'model:claude-sonnet-4',
      },
    });
    assert.equal(expiringPres.toneClass, 'tone-warn');

    const expiredPres = resolveCapsuleMetricPresentation('cache_ttl', {
      hasTelemetry: true,
      settings: enabledSettings,
      promptCache: {
        cascadeId: 'conv-ui-1',
        isMainRunning: false,
        hasRunningSubagents: false,
        waitingApproval: false,
        lastTouchMs: nowMs - 320_000,
        lastStepIsCompaction: false,
        contextTokens: 140000,
        contextPct: 70,
        modelFamily: 'Claude',
        modelGroupId: 'model:claude-sonnet-4',
      },
    });
    assert.equal(expiredPres.toneClass, 'tone-danger');

    const runningPres = resolveCapsuleMetricPresentation('cache_ttl', {
      hasTelemetry: true,
      settings: enabledSettings,
      promptCache: {
        cascadeId: 'conv-ui-1',
        isMainRunning: true,
        hasRunningSubagents: false,
        waitingApproval: false,
        lastTouchMs: nowMs - 260_000,
        lastStepIsCompaction: false,
        contextTokens: 140000,
        contextPct: 70,
        modelFamily: 'Claude',
        modelGroupId: 'model:claude-sonnet-4',
      },
    });
    assert.equal(runningPres.toneClass, 'tone-info');
    assert.equal(runningPres.running, true);
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});

test('promptCache auto-compact settings enforce two-level risk gate, cascade reset, and stay excluded from portable backup', () => {
  // Cannot enable auto-compact without full developerMode + riskyFeatures + riskAccepted chain
  const locked1 = normalizeFullSettings({
    developerModeEnabled: false,
    riskyFeaturesEnabled: true,
    promptCacheAutoCompactRiskAccepted: true,
    promptCacheAutoCompactEnabled: true,
  });
  assert.equal(locked1.promptCacheAutoCompactRiskAccepted, false);
  assert.equal(locked1.promptCacheAutoCompactEnabled, false);

  const locked2 = normalizeFullSettings({
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    promptCacheAutoCompactRiskAccepted: false,
    promptCacheAutoCompactEnabled: true,
  });
  assert.equal(locked2.promptCacheAutoCompactRiskAccepted, false);
  assert.equal(locked2.promptCacheAutoCompactEnabled, false);

  // Full gate open enables auto-compact and clamps minContextPct / beforeSec
  const unlocked = normalizeFullSettings({
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    promptCacheAutoCompactRiskAccepted: true,
    promptCacheAutoCompactEnabled: true,
    promptCacheAutoCompactMinContextPct: 75,
    promptCacheAutoCompactBeforeSec: 5,
  });
  assert.equal(unlocked.promptCacheAutoCompactRiskAccepted, true);
  assert.equal(unlocked.promptCacheAutoCompactEnabled, true);
  assert.equal(unlocked.promptCacheAutoCompactMinContextPct, 75);
  assert.equal(unlocked.promptCacheAutoCompactBeforeSec, 15, 'beforeSec clamps to >= 15s');

  // Portable backup must NEVER export or import high-risk auto-compact flags
  const exported = JSON.parse(buildExportableSettingsJson(unlocked));
  assert.equal('promptCacheAutoCompactRiskAccepted' in exported.settings, false);
  assert.equal('promptCacheAutoCompactEnabled' in exported.settings, false);
  assert.equal('promptCacheAutoCompactMinContextPct' in exported.settings, false);
  assert.equal('promptCacheAutoCompactBeforeSec' in exported.settings, false);

  const tampered = JSON.stringify({
    format: 'antigravity-usage-monitor-settings',
    schemaVersion: 2,
    settings: {
      promptCacheAlertEnabled: true,
      promptCacheAutoCompactRiskAccepted: true,
      promptCacheAutoCompactEnabled: true,
    },
  });
  const parsed = parseImportedSettingsJson(tampered);
  assert.equal(parsed.ok, true);
  assert.equal('promptCacheAutoCompactRiskAccepted' in parsed.patch, false);
  assert.equal('promptCacheAutoCompactEnabled' in parsed.patch, false);
});

test('evaluatePromptCacheAutoCompactStatus covers all eligibility states and blocks compaction after expiry', () => {
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const activeSettings = normalizeFullSettings({
    developerModeEnabled: true,
    riskyFeaturesEnabled: true,
    promptCacheAutoCompactRiskAccepted: true,
    promptCacheAutoCompactEnabled: true,
    promptCacheAutoCompactMinContextPct: 60,
    promptCacheAutoCompactBeforeSec: 30,
    promptCacheFamilyTtlSec: { Claude: 300, Gemini: 300, GPT: 300, Other: 0 },
  });
  const baseAnchor = {
    cascadeId: 'conv-ac-1',
    title: 'Long Main Session',
    isMainRunning: false,
    hasRunningSubagents: false,
    waitingApproval: false,
    lastTouchMs: nowMs - 250_000, // 50s left -> 20s before trigger at T-30s
    lastStepIsCompaction: false,
    contextTokens: 140000,
    contextLimitTokens: 200000,
    contextPct: 70,
    modelFamily: 'Claude',
    modelGroupId: 'model:claude-sonnet-4',
    modelLabel: 'Claude Sonnet 4',
  };

  const sched = evaluatePromptCacheAutoCompactStatus(baseAnchor, activeSettings, nowMs);
  assert.equal(sched.active, true);
  assert.equal(sched.state, 'scheduled');
  assert.equal(sched.shouldTriggerNow, false);
  assert.equal(sched.remainingToTriggerSec, 20);

  const due = evaluatePromptCacheAutoCompactStatus(
    { ...baseAnchor, lastTouchMs: nowMs - 275_000 },
    activeSettings,
    nowMs
  );
  assert.equal(due.state, 'due');
  assert.equal(due.shouldTriggerNow, true);

  // Never cold-compact an already-expired cache!
  const expired = evaluatePromptCacheAutoCompactStatus(
    { ...baseAnchor, lastTouchMs: nowMs - 310_000 },
    activeSettings,
    nowMs
  );
  assert.equal(expired.state, 'expired');
  assert.equal(expired.shouldTriggerNow, false);

  assert.equal(
    evaluatePromptCacheAutoCompactStatus({ ...baseAnchor, isMainRunning: true }, activeSettings, nowMs).state,
    'running'
  );
  assert.equal(
    evaluatePromptCacheAutoCompactStatus({ ...baseAnchor, hasRunningSubagents: true }, activeSettings, nowMs).state,
    'busy_subagents'
  );
  assert.equal(
    evaluatePromptCacheAutoCompactStatus({ ...baseAnchor, waitingApproval: true }, activeSettings, nowMs).state,
    'waiting_approval'
  );
  assert.equal(
    evaluatePromptCacheAutoCompactStatus({ ...baseAnchor, lastStepIsCompaction: true }, activeSettings, nowMs).state,
    'compacted'
  );
  assert.equal(
    evaluatePromptCacheAutoCompactStatus({ ...baseAnchor, contextPct: 45 }, activeSettings, nowMs).state,
    'below_threshold'
  );
  assert.equal(
    evaluatePromptCacheAutoCompactStatus({ ...baseAnchor, modelFamily: 'Other' }, activeSettings, nowMs).state,
    'model_disabled'
  );
});

test('dispatchLocalPromptCacheCompactViaLsRpc enforces 6-layer live safety guards and preserves userConfig + userAgentSpec', async () => {
  // 1. Remote endpoint immediately rejected without calling any RPC
  let called = 0;
  const rRemote = await dispatchLocalPromptCacheCompactViaLsRpc({
    cascadeId: 'main-1',
    endpoint: { id: 'remote:ssh-1', isRemote: true },
    callLsRpcFn: async () => {
      called += 1;
      return {};
    },
  });
  assert.equal(rRemote.status, 'unsupported');
  assert.equal(rRemote.reason, 'remote_endpoint_readonly');
  assert.equal(called, 0);

  const sampleUserConfig = {
    plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M535', useAiCredits: false },
    executorConfig: { maxSteps: 100 },
  };
  const sampleAgentSpec = {
    builtinAgent: { defaultAgent: { isGoogle: false, isInteractive: true, surface: 'AGENT_SURFACE_HUB' } },
  };
  const compactSlashInfo = {
    name: 'compact',
    type: 'SLASH_COMMAND_TYPE_SYSTEM',
    icon: 'collapse_all',
  };

  const makeMockRpc = ({
    summaries,
    steps = [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        userInput: {
          items: [{ text: 'hello' }],
          userResponse: 'hello',
          userConfig: sampleUserConfig,
          userAgentSpec: sampleAgentSpec,
        },
      },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' },
    ],
    commands = [{ info: compactSlashInfo, title: 'compact' }],
    sentPayloads = [],
  }) => async (method, body) => {
    if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: summaries };
    if (method === 'GetCascadeTrajectorySteps') return { steps };
    if (method === 'GetSlashCommands') return { commands };
    if (method === 'SendUserCascadeMessage') {
      sentPayloads.push(body);
      return {};
    }
    throw new Error(`Unexpected method ${method}`);
  };

  // 2. Rejects subagent target
  const rSubTarget = await dispatchLocalPromptCacheCompactViaLsRpc({
    cascadeId: 'sub-1',
    callLsRpcFn: makeMockRpc({
      summaries: {
        'sub-1': { status: 'CASCADE_RUN_STATUS_IDLE', parentConversationId: 'main-1', stepCount: 4 },
      },
    }),
  });
  assert.equal(rSubTarget.status, 'skipped');
  assert.equal(rSubTarget.reason, 'not_main_conversation');

  // 3. Rejects running main session or running child subagent
  const rMainBusy = await dispatchLocalPromptCacheCompactViaLsRpc({
    cascadeId: 'main-1',
    callLsRpcFn: makeMockRpc({
      summaries: { 'main-1': { status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 10 } },
    }),
  });
  assert.equal(rMainBusy.reason, 'main_running');

  const rChildBusy = await dispatchLocalPromptCacheCompactViaLsRpc({
    cascadeId: 'main-1',
    callLsRpcFn: makeMockRpc({
      summaries: {
        'main-1': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 10 },
        'sub-running': { status: 'CASCADE_RUN_STATUS_RUNNING', rootConversationId: 'main-1', stepCount: 3 },
      },
    }),
  });
  assert.equal(rChildBusy.reason, 'subagent_running');

  // 4. Rejects already-compacted tail or waiting-approval step
  const rCompacted = await dispatchLocalPromptCacheCompactViaLsRpc({
    cascadeId: 'main-1',
    callLsRpcFn: makeMockRpc({
      summaries: { 'main-1': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 10, lastUserInputStepIndex: 8 } },
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { userConfig: sampleUserConfig } },
        { type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'CORTEX_STEP_STATUS_DONE' },
      ],
    }),
  });
  assert.equal(rCompacted.reason, 'already_compacted');

  const rWaiting = await dispatchLocalPromptCacheCompactViaLsRpc({
    cascadeId: 'main-1',
    callLsRpcFn: makeMockRpc({
      summaries: { 'main-1': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 10, lastUserInputStepIndex: 8 } },
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { userConfig: sampleUserConfig } },
        { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING' },
      ],
    }),
  });
  assert.equal(rWaiting.reason, 'step_busy_or_waiting');

  // 5. Downgrades cleanly to unsupported when host lacks system `compact` slash command
  const sentOnUnsupported = [];
  const rNoCmd = await dispatchLocalPromptCacheCompactViaLsRpc({
    cascadeId: 'main-1',
    callLsRpcFn: makeMockRpc({
      summaries: { 'main-1': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 10, lastUserInputStepIndex: 8 } },
      commands: [{ info: { name: 'plan', type: 'SLASH_COMMAND_TYPE_SYSTEM' } }],
      sentPayloads: sentOnUnsupported,
    }),
  });
  assert.equal(rNoCmd.status, 'unsupported');
  assert.equal(rNoCmd.reason, 'compact_command_unavailable');
  assert.equal(sentOnUnsupported.length, 0);

  // 6. Happy path dispatches native SlashCommandScopeItem with preserved cascadeConfig + customAgentSpec
  const sentOk = [];
  const rOk = await dispatchLocalPromptCacheCompactViaLsRpc({
    cascadeId: 'MAIN-1',
    callLsRpcFn: makeMockRpc({
      summaries: { 'main-1': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 10, lastUserInputStepIndex: 8 } },
      sentPayloads: sentOk,
    }),
  });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.status, 'triggered');
  assert.equal(rOk.hasPreservedConfig, true);
  assert.equal(sentOk.length, 1);
  assert.equal(sentOk[0].cascadeId, 'main-1');
  assert.deepEqual(sentOk[0].items, [{ item: { slashCommand: { info: compactSlashInfo } } }]);
  assert.deepEqual(sentOk[0].cascadeConfig, sampleUserConfig);
  assert.deepEqual(sentOk[0].customAgentSpec, sampleAgentSpec);
});

test('syncPromptCacheAutoCompactTimer fires once per cycle, honors skip_cycle API, and PromptCacheAutoCompactCard enforces risk mask UI', async () => {
  resetPromptCacheAutoCompactState();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  try {
    const activeSettings = normalizeFullSettings({
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      promptCacheAutoCompactRiskAccepted: true,
      promptCacheAutoCompactEnabled: true,
      promptCacheAutoCompactMinContextPct: 60,
      promptCacheAutoCompactBeforeSec: 30,
      promptCacheFamilyTtlSec: { Claude: 300, Gemini: 300, GPT: 300, Other: 0 },
    });
    const dispatched = [];
    const dispatchMock = async ({ cascadeId }) => {
      dispatched.push(cascadeId);
      return { ok: true, status: 'triggered', reason: 'dispatched', cascadeId };
    };

    const now1 = Date.now();
    // 45ms before T-30s trigger point (lastTouchMs + 270_000)
    const anchor1 = {
      cascadeId: 'conv-ac-timer-1',
      title: 'Long Session',
      isMainRunning: false,
      hasRunningSubagents: false,
      waitingApproval: false,
      lastTouchMs: now1 - 270_000 + 45,
      lastStepIsCompaction: false,
      contextTokens: 150000,
      contextLimitTokens: 200000,
      contextPct: 75,
      modelFamily: 'Claude',
      modelGroupId: 'model:claude-sonnet-4',
      modelLabel: 'Claude Sonnet 4',
    };
    const rSched = syncPromptCacheAutoCompactTimer(anchor1, activeSettings, {
      nowMs: now1,
      getLatestSettingsFn: () => activeSettings,
      dispatchCompactFn: dispatchMock,
    });
    assert.equal(rSched.action, 'scheduled');
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(dispatched, ['conv-ac-timer-1'], 'fires exactly once on trigger point');

    // Repeated poll in same cycle must never re-fire
    const rDup = syncPromptCacheAutoCompactTimer(anchor1, activeSettings, {
      nowMs: Date.now(),
      getLatestSettingsFn: () => activeSettings,
      dispatchCompactFn: dispatchMock,
    });
    assert.equal(rDup.action, 'already_handled');
    assert.equal(dispatched.length, 1);
    const snapDone = getPromptCacheAutoCompactSnapshot(anchor1, activeSettings, { nowMs: Date.now() });
    assert.equal(snapDone.state, 'triggered');

    // User skip_cycle via executePromptCacheAutoCompactAction cancels pending timer cleanly
    const now2 = Date.now();
    const anchor2 = { ...anchor1, cascadeId: 'conv-ac-timer-2', lastTouchMs: now2 - 270_000 + 60 };
    const rSched2 = syncPromptCacheAutoCompactTimer(anchor2, activeSettings, {
      nowMs: now2,
      getLatestSettingsFn: () => activeSettings,
      dispatchCompactFn: dispatchMock,
    });
    assert.equal(rSched2.action, 'scheduled');
    const skipRes = executePromptCacheAutoCompactAction({
      action: 'skip_cycle',
      cycleKey: rSched2.cycleKey,
      cascadeId: 'conv-ac-timer-2',
    });
    assert.equal(skipRes.status, 200);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(dispatched.length, 1, 'skipped cycle must not dispatch /compact');
    const snapSkipped = getPromptCacheAutoCompactSnapshot(anchor2, activeSettings, { nowMs: Date.now() });
    assert.equal(snapSkipped.state, 'skipped');
    assert.equal(snapSkipped.skipped, true);

    // UI risk mask + unlock flow inside integrated PromptCacheAlertConfig & PromptCacheAutoCompactCard
    const dom = createMockDom();
    globalThis.document = dom.document;
    globalThis.window = dom.window;
    const { PromptCacheAutoCompactCard } = await import(
      '../src/components/settings/PromptCacheAutoCompactCard.js'
    );
    const { PromptCacheAlertConfig } = await import(
      '../src/components/settings/PromptCacheAlertConfig.js'
    );
    const savedPatches = [];
    const card = PromptCacheAutoCompactCard({
      onSavePatch: async (patch) => {
        savedPatches.push(patch);
      },
    });
    // Hidden while riskyFeaturesEnabled is false OR riskyAutoCompactEnabled is false
    card.refs.update({
      settings: normalizeFullSettings({ developerModeEnabled: true, riskyFeaturesEnabled: false }),
    });
    assert.equal(card.refs.panelEl.hasAttribute('hidden'), true);
    card.refs.update({
      settings: normalizeFullSettings({
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        riskyAutoCompactEnabled: false,
      }),
    });
    assert.equal(card.refs.panelEl.hasAttribute('hidden'), true);

    // Visible once riskyAutoCompactEnabled is true, locked behind risk mask before acceptance
    card.refs.update({
      settings: normalizeFullSettings({
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        riskyAutoCompactEnabled: true,
        promptCacheAutoCompactRiskAccepted: false,
      }),
    });
    assert.equal(card.refs.panelEl.hasAttribute('hidden'), false);
    assert.equal(card.refs.riskMask.hasAttribute('hidden'), false);

    // Clicking accept button saves promptCacheAutoCompactRiskAccepted: true and unlocks mask
    card.refs.riskAcceptBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(savedPatches, [{ promptCacheAutoCompactRiskAccepted: true }]);
    assert.equal(card.refs.riskMask.hasAttribute('hidden'), true);
    // Threshold rows stay hidden while auto-compact toggle is OFF, then reveal on enable without disabled flash
    const thresholdRows = card.refs.panelEl.querySelectorAll('.settings-inline-row');
    assert.equal(thresholdRows.length, 2);
    assert.equal(thresholdRows[0].hasAttribute('hidden'), true);
    assert.equal(thresholdRows[1].hasAttribute('hidden'), true);
    const selectDisabledDuringSave = [];
    const enableOnBtn = card.refs.enableToggle.el.querySelectorAll('button')[0];
    const minCtxTrigger = card.refs.minCtxSelect.el.querySelector('.select-trigger');
    const beforeTrigger = card.refs.beforeSelect.el.querySelector('.select-trigger');
    enableOnBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
    selectDisabledDuringSave.push(
      minCtxTrigger.hasAttribute('disabled'),
      beforeTrigger.hasAttribute('disabled')
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(selectDisabledDuringSave, [false, false]);
    assert.equal(thresholdRows[0].hasAttribute('hidden'), false);
    assert.equal(thresholdRows[1].hasAttribute('hidden'), false);
    assert.deepEqual(savedPatches[1], { promptCacheAutoCompactEnabled: true });
    // Status pill renders concise dot-tone class when runtime feedback arrives
    card.refs.update({
      promptCache: { autoCompact: { supportedEndpoint: true, lastResult: { status: 'triggered' } } },
    });
    assert.equal(card.refs.runtimeStatusEl.hasAttribute('hidden'), false);
    assert.equal(card.refs.runtimeStatusEl.classList.contains('is-ok'), true);
    card.destroy();

    // Integrated PromptCacheAlertConfig exposes shared TTL + auto-compact even when P0 alert is off
    const alertCfg = PromptCacheAlertConfig({ onSavePatch: async () => {} });
    alertCfg.refs.update({
      settings: normalizeFullSettings({
        promptCacheAlertEnabled: false,
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        riskyAutoCompactEnabled: false,
      }),
    });
    assert.equal(alertCfg.refs.expandBtn.hasAttribute('hidden'), true);
    assert.equal(alertCfg.refs.autoCompactSection.refs.panelEl.hasAttribute('hidden'), true);

    alertCfg.refs.update({
      settings: normalizeFullSettings({
        promptCacheAlertEnabled: false,
        developerModeEnabled: true,
        riskyFeaturesEnabled: true,
        riskyAutoCompactEnabled: true,
        promptCacheAutoCompactRiskAccepted: false,
      }),
    });
    assert.equal(alertCfg.refs.expandBtn.hasAttribute('hidden'), false);
    alertCfg.refs.expandForAutoCompact();
    assert.equal(alertCfg.refs.configBoxEl.hasAttribute('hidden'), false);
    assert.equal(alertCfg.refs.autoCompactSection.refs.panelEl.hasAttribute('hidden'), false);
    assert.equal(alertCfg.refs.autoCompactSection.refs.riskMask.hasAttribute('hidden'), false);
    // Legacy migration: saved *RiskAccepted: true without explicit risky*Enabled migrates cleanly
    const migrated = normalizeFullSettings({
      developerModeEnabled: true,
      riskyFeaturesEnabled: true,
      accountSwitchRiskAccepted: true,
      contextWindowRiskAccepted: true,
      promptCacheAutoCompactRiskAccepted: true,
      promptCacheAutoCompactEnabled: true,
    });
    assert.equal(migrated.riskyAccountEnabled, true);
    assert.equal(migrated.riskyContextWindowEnabled, true);
    assert.equal(migrated.riskyAutoCompactEnabled, true);
    assert.equal(migrated.promptCacheAutoCompactEnabled, true);
    // Turning off a single sub-feature cascades ONLY that sub-feature
    const onlyCtxOff = normalizeFullSettings({
      ...migrated,
      riskyContextWindowEnabled: false,
    });
    assert.equal(onlyCtxOff.contextWindowRiskAccepted, false);
    assert.equal(onlyCtxOff.riskyAccountEnabled, true);
    assert.equal(onlyCtxOff.accountSwitchRiskAccepted, true);
    assert.equal(onlyCtxOff.riskyAutoCompactEnabled, true);
    assert.equal(onlyCtxOff.promptCacheAutoCompactEnabled, true);
    alertCfg.destroy();
  } finally {
    clearPromptCacheAutoCompactTimers();
    resetPromptCacheAutoCompactState();
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
});
