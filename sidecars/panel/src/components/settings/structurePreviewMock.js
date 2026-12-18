/**
 * @fileoverview Realistic Simulated Telemetry Builder (`structurePreviewMock.js`)
 * for `SettingsStructureTab` real-UI live previews.
 * Exercises all 13 capsule metrics, 8 overview metrics, 10 context channels + subagents,
 * multi-pool quotas, live running task + subagent, and 12 step table columns.
 */

import { computeModelHourlyCongestionScore } from '../../../shared/telemetry-display-rules.mjs';
import { getEffectiveLocale, t } from '../../i18n/index.js';

export function buildStructurePreviewTelemetry(
  baseSettings = {},
  draftOverrides = {},
  {
    includeArgonPool = false,
    previewRange = null,
    previewCyclePool = 'all',
    customStartMs = 0,
    customEndMs = 0,
  } = {}
) {
  const anchorMinMs = Math.floor(Date.now() / 60000) * 60000;
  const reset5hIso = new Date(anchorMinMs + (2 * 60 + 42) * 60000).toISOString();
  const resetWkIso = new Date(anchorMinMs + (4 * 24 * 60 + 180) * 60000).toISOString();
  const resetClaude5hIso = new Date(anchorMinMs + (1 * 60 + 18) * 60000).toISOString();

  const mergedSettings = {
    ...(baseSettings && typeof baseSettings === 'object' ? baseSettings : {}),
    ...draftOverrides,
  };

  const sessionTitle = t('settings.mock.sessionTitle');
  const subRole = t('settings.mock.subRole');
  const promptLatest = t('settings.mock.turnPromptLatest');
  const promptPrev = t('settings.mock.turnPromptPrev');
  const mainBadge = t('fmt.mainBadge');
  const subBadge1 = t('fmt.subBadge', { index: 1 });
  const compactionSuffix = t('fmt.compactionSuffix');

  const mainContext = {
    totalTokens: 142800,
    limitTokens: 256000,
    compactionLimitTokens: 256000,
    compactionUsedTokens: 142800,
    usedPct: 55.8,
    messagesTokens: 119660,
    toolResultsTokens: 86400,
    assistantTokens: 24200,
    systemToolsTokens: 11800,
    checkpointTokens: 7600,
    systemPromptTokens: 5800,
    skillsTokens: 3100,
    userRulesTokens: 1900,
    userInputTokens: 1120,
    mcpToolsTokens: 540,
    subagentTokens: 340,
    channelDetails: {
      skills: [
        { name: 'sidecar-memory-audit', scope: 'workspace', tokens: 1240, exact: true },
        { name: 'host-i18n-sync', scope: 'workspace', tokens: 860, exact: true },
        { name: 'git-commit-writing', scope: 'global', tokens: 620, exact: false },
        { name: 'antigravity-guide', scope: 'builtin', tokens: 380, exact: false },
      ],
      userRules: [
        { name: 'user_global', scope: 'global', tokens: 1480, exact: true },
        { name: 'workspace_frontend', scope: 'workspace', tokens: 420, exact: true },
      ],
      mcpTools: [
        {
          name: 'usage-monitor_host',
          toolCount: 4,
          tokens: 340,
          exact: false,
          subItems: ['get_telemetry', 'save_settings', 'refresh_quota'],
        },
        {
          name: 'powershell',
          toolCount: 2,
          tokens: 200,
          exact: false,
          subItems: ['run_script', 'inspect_process'],
        },
      ],
      systemTools: [
        { name: 'edit_file', tokens: 3200, exact: true },
        { name: 'run_command', tokens: 2950, exact: true },
        { name: 'read_file', tokens: 2150, exact: true },
        { name: 'invoke_subagent', tokens: 1900, exact: true },
        { name: 'write_file', tokens: 1600, exact: true },
      ],
      systemPrompt: [
        { name: 'Antigravity Core Identity & Tools', tokens: 3800, exact: true },
        { name: 'Sandbox & Artifact Rules', tokens: 2000, exact: true },
      ],
    },
  };

  const subContext = {
    totalTokens: 72704,
    limitTokens: 256000,
    compactionLimitTokens: 256000,
    compactionUsedTokens: 72704,
    usedPct: 28.4,
    messagesTokens: 63704,
    toolResultsTokens: 51200,
    assistantTokens: 11400,
    systemToolsTokens: 5600,
    systemPromptTokens: 3400,
    userInputTokens: 1104,
    checkpointTokens: 0,
    skillsTokens: 0,
    userRulesTokens: 0,
    mcpToolsTokens: 0,
    subagentTokens: 0,
    channelDetails: {
      systemTools: [
        { name: 'read_file', tokens: 2800, exact: true },
        { name: 'grep_search', tokens: 2800, exact: true },
      ],
      systemPrompt: [
        { name: 'Subagent Research Harness', tokens: 3400, exact: true },
      ],
    },
  };

  const mockSteps = [
    {
      stepIndex: 24,
      agentCascadeId: 'mock-main',
      agentId: 'main',
      agentKind: 'main',
      agentOrdinal: 0,
      agentIndex: 0,
      isSubagent: false,
      agentBadge: mainBadge,
      agentLabel: t('fmt.mainAgent'),
      modelLabel: 'Gemini 4 Carbon (High)',
      modelShort: 'carbon-4-high',
      rawModel: 'MODEL_PLACEHOLDER_M429',
      modelUpstream: 'gemini-4-carbon-high',
      upstreamModel: 'gemini-4-carbon-high',
      tokPerSec: 68.4,
      streamTokPerSec: 124.0,
      ttftSec: 1.15,
      totalDurationSec: 12.6,
      nativeStreamSec: 11.45,
      streamDurationSec: 11.45,
      contextTokens: 142800,
      inputTokens: 7800,
      cacheReadTokens: 133580,
      outputTokens: 1420,
      thinkingTokens: 860,
      responseTokens: 560,
      cacheHitPct: 94.5,
      costUsd: 0.042,
      inCostUsd: 0.0156,
      cacheCostUsd: 0.0134,
      outCostUsd: 0.0142,
      createdAtMs: anchorMinMs - 14_000,
      turnIndex: 2,
      rootTurnIndex: 2,
      isTurnStart: false,
      isRootTurnStart: false,
      isLatestTurn: true,
      isRootLatestTurn: true,
      turnPrompt: promptLatest,
      rootTurnPrompt: promptLatest,
      hasToolCalls: true,
      safetyReview: {
        tier: 'light',
        lightCalls: 1,
        heavyCalls: 0,
        blockedMs: 1850,
        heavyTrajChars: 0,
        estInputTokensLower: 0,
        estInputTokensUpper: 0,
        triggeredCount: 0,
        rateLimit429Count: 0,
        fallbackCount: 0,
        failedCount: 0,
        maxSeverity: 0,
        maxConfidence: 10,
        triggerRules: ['edit_file'],
        riskSignals: [],
        reasons: [
          {
            tier: 'light',
            kind: 'cleared',
            severity: 0,
            confidence: 10,
            text: 'Routine edit to a local workspace file to update formatting rules; no risk signals present.',
          },
        ],
        ambiguous: false,
      },
      safetyReviewSig: 'L:0:1:1850:0:0:0:0:0:edit_file:0:0::L:cleared:0:91:Routine edit to a local ',
    },
    {
      stepIndex: 8,
      agentCascadeId: 'mock-sub-1',
      agentId: 'sub-1',
      agentKind: 'subagent',
      agentOrdinal: 1,
      agentIndex: 1,
      isSubagent: true,
      agentBadge: subBadge1,
      agentRole: subRole,
      agentLabel: subRole,
      modelLabel: 'Gemini 3.8 Flash (High)',
      modelShort: 'flash-3.8-high',
      rawModel: 'MODEL_PLACEHOLDER_M318',
      modelUpstream: 'gemini-3.8-flash-high',
      upstreamModel: 'gemini-3.8-flash-high',
      tokPerSec: 96.2,
      streamTokPerSec: 149.2,
      ttftSec: 0.68,
      totalDurationSec: 5.4,
      nativeStreamSec: 4.72,
      streamDurationSec: 4.72,
      contextTokens: 72704,
      inputTokens: 8600,
      cacheReadTokens: 63400,
      outputTokens: 704,
      thinkingTokens: 240,
      responseTokens: 464,
      cacheHitPct: 88.1,
      costUsd: 0.009,
      inCostUsd: 0.0065,
      cacheCostUsd: 0.0005,
      outCostUsd: 0.0026,
      createdAtMs: anchorMinMs - 42_000,
      turnIndex: 1,
      rootTurnIndex: 2,
      isTurnStart: true,
      isRootTurnStart: false,
      isLatestTurn: true,
      isRootLatestTurn: true,
      turnPrompt: promptLatest,
      rootTurnPrompt: promptLatest,
    },
    {
      stepIndex: 22,
      agentCascadeId: 'mock-main',
      agentId: 'main',
      agentKind: 'main',
      agentOrdinal: 0,
      agentIndex: 0,
      isSubagent: false,
      agentBadge: mainBadge,
      agentLabel: t('fmt.mainAgent'),
      isCompactionStep: true,
      baseModelLabel: 'Gemini 4 Carbon (High)',
      baseModelShort: 'carbon-4-high',
      baseModelUpstream: 'gemini-4-carbon-high',
      modelLabel: `Gemini 4 Carbon (High)${compactionSuffix}`,
      modelShort: `carbon-4-high${compactionSuffix}`,
      rawModel: 'MODEL_PLACEHOLDER_M429',
      modelUpstream: `gemini-4-carbon-high${compactionSuffix}`,
      upstreamModel: 'gemini-4-carbon-high',
      tokPerSec: 46.5,
      streamTokPerSec: 88.7,
      ttftSec: 3.4,
      totalDurationSec: 15.8,
      nativeStreamSec: 12.4,
      streamDurationSec: 12.4,
      contextTokens: 128400,
      inputTokens: 49200,
      cacheReadTokens: 78100,
      outputTokens: 1100,
      thinkingTokens: 720,
      responseTokens: 380,
      cacheHitPct: 61.4,
      costUsd: 0.068,
      inCostUsd: 0.0492,
      cacheCostUsd: 0.0078,
      outCostUsd: 0.011,
      createdAtMs: anchorMinMs - 88_000,
      turnIndex: 2,
      rootTurnIndex: 2,
      isTurnStart: true,
      isRootTurnStart: true,
      isLatestTurn: true,
      isRootLatestTurn: true,
      turnPrompt: promptLatest,
      rootTurnPrompt: promptLatest,
    },
    {
      stepIndex: 19,
      agentCascadeId: 'mock-main',
      agentId: 'main',
      agentKind: 'main',
      agentOrdinal: 0,
      agentIndex: 0,
      isSubagent: false,
      agentBadge: mainBadge,
      agentLabel: t('fmt.mainAgent'),
      modelKey: 'MODEL_PLACEHOLDER_M667',
      modelLabel: 'Gemini Pro Orchestrator (Carbon)',
      modelShort: 'orchestrator-carbon',
      rawModel: 'MODEL_PLACEHOLDER_M667',
      modelUpstream: 'gemini-pro-orchestrator',
      upstreamModel: 'gemini-pro-orchestrator',
      tokPerSec: 17.8,
      streamTokPerSec: 67.8,
      ttftSec: 19.4,
      totalDurationSec: 31.2,
      nativeStreamSec: 11.8,
      streamDurationSec: 11.8,
      contextTokens: 96200,
      inputTokens: 95400,
      cacheReadTokens: 0,
      outputTokens: 800,
      thinkingTokens: 540,
      responseTokens: 260,
      cacheHitPct: 0,
      costUsd: 0.198,
      inCostUsd: 0.19,
      cacheCostUsd: 0,
      outCostUsd: 0.008,
      createdAtMs: anchorMinMs - 215_000,
      turnIndex: 1,
      rootTurnIndex: 1,
      isTurnStart: true,
      isRootTurnStart: true,
      isLatestTurn: false,
      isRootLatestTurn: false,
      turnPrompt: promptPrev,
      rootTurnPrompt: promptPrev,
      hasToolCalls: true,
      safetyReview: {
        tier: 'heavy',
        lightCalls: 1,
        heavyCalls: 1,
        blockedMs: 7400,
        heavyTrajChars: 301600,
        estInputTokensLower: 75400,
        estInputTokensUpper: 100533,
        triggeredCount: 0,
        rateLimit429Count: 0,
        fallbackCount: 0,
        failedCount: 0,
        maxSeverity: 6,
        maxConfidence: 9,
        triggerRules: ['unquoted_shell_operators'],
        riskSignals: ['Signal B'],
        reasons: [
          {
            tier: 'light',
            kind: 'escalated',
            severity: 6,
            confidence: 9,
            text: 'Command uses shell piping with BypassSandbox enabled, triggering Risk Signal B for oversight review.',
          },
        ],
        ambiguous: false,
      },
      safetyReviewSig: 'H:1:1:7400:301600:0:0:0:0:unquoted_shell_operators:0:6:Signal B:L:escalated:6:100:Command uses shell pipin',
    },
  ];

  // 36-step realistic sparkline series (newest-first) for Large Trend preview cards so
  // adaptive sparklines smoothly reveal more historical steps on wider 1/2/3-col layouts,
  // while keeping `mockSteps` at 4 compact rows for the Step Table preview.
  const mockSparklineSteps = [
    { tokPerSec: 68.4, ttftSec: 1.15, costUsd: 0.042, cacheHitPct: 94.5, contextTokens: 142800, inputTokens: 7800, cacheReadTokens: 133580, outputTokens: 1420 },
    { tokPerSec: 34.2, ttftSec: 2.35, costUsd: 0.056, cacheHitPct: 86.2, contextTokens: 139200, inputTokens: 16200, cacheReadTokens: 121800, outputTokens: 1200 },
    { tokPerSec: 91.8, ttftSec: 0.82, costUsd: 0.029, cacheHitPct: 95.1, contextTokens: 136400, inputTokens: 6400, cacheReadTokens: 128800, outputTokens: 1200 },
    { tokPerSec: 42.6, ttftSec: 1.94, costUsd: 0.051, cacheHitPct: 82.4, contextTokens: 131800, inputTokens: 19400, cacheReadTokens: 111200, outputTokens: 1200 },
    { tokPerSec: 74.5, ttftSec: 1.08, costUsd: 0.036, cacheHitPct: 91.6, contextTokens: 128400, inputTokens: 9800, cacheReadTokens: 117500, outputTokens: 1100 },
    { tokPerSec: 36.1, ttftSec: 2.65, costUsd: 0.068, cacheHitPct: 61.4, contextTokens: 124600, inputTokens: 45200, cacheReadTokens: 78300, outputTokens: 1100 },
    { tokPerSec: 84.3, ttftSec: 0.94, costUsd: 0.033, cacheHitPct: 93.2, contextTokens: 158200, inputTokens: 9600, cacheReadTokens: 147200, outputTokens: 1400 },
    { tokPerSec: 71.2, ttftSec: 1.26, costUsd: 0.039, cacheHitPct: 90.8, contextTokens: 149500, inputTokens: 12400, cacheReadTokens: 135800, outputTokens: 1300 },
    { tokPerSec: 48.9, ttftSec: 1.78, costUsd: 0.048, cacheHitPct: 84.5, contextTokens: 138400, inputTokens: 18600, cacheReadTokens: 118600, outputTokens: 1200 },
    { tokPerSec: 69.7, ttftSec: 1.12, costUsd: 0.037, cacheHitPct: 92.1, contextTokens: 129600, inputTokens: 9200, cacheReadTokens: 119200, outputTokens: 1200 },
    { tokPerSec: 73.1, ttftSec: 1.05, costUsd: 0.034, cacheHitPct: 91.0, contextTokens: 118400, inputTokens: 9800, cacheReadTokens: 107500, outputTokens: 1100 },
    { tokPerSec: 77.4, ttftSec: 0.96, costUsd: 0.031, cacheHitPct: 89.4, contextTokens: 106800, inputTokens: 10400, cacheReadTokens: 95400, outputTokens: 1000 },
    { tokPerSec: 86.2, ttftSec: 0.88, costUsd: 0.028, cacheHitPct: 87.2, contextTokens: 98200, inputTokens: 11600, cacheReadTokens: 85600, outputTokens: 1000 },
    { tokPerSec: 64.8, ttftSec: 1.45, costUsd: 0.044, cacheHitPct: 76.5, contextTokens: 88400, inputTokens: 19800, cacheReadTokens: 67600, outputTokens: 1000 },
    { tokPerSec: 59.3, ttftSec: 1.62, costUsd: 0.041, cacheHitPct: 81.2, contextTokens: 84200, inputTokens: 14900, cacheReadTokens: 68200, outputTokens: 1100 },
    { tokPerSec: 78.6, ttftSec: 1.02, costUsd: 0.032, cacheHitPct: 90.4, contextTokens: 80600, inputTokens: 7400, cacheReadTokens: 72100, outputTokens: 1100 },
    { tokPerSec: 82.1, ttftSec: 0.91, costUsd: 0.029, cacheHitPct: 92.0, contextTokens: 77400, inputTokens: 6100, cacheReadTokens: 70200, outputTokens: 1100 },
    { tokPerSec: 51.4, ttftSec: 1.88, costUsd: 0.049, cacheHitPct: 78.8, contextTokens: 74800, inputTokens: 15200, cacheReadTokens: 58500, outputTokens: 1100 },
    { tokPerSec: 66.9, ttftSec: 1.24, costUsd: 0.038, cacheHitPct: 88.6, contextTokens: 71200, inputTokens: 7900, cacheReadTokens: 62200, outputTokens: 1100 },
    { tokPerSec: 75.2, ttftSec: 1.11, costUsd: 0.035, cacheHitPct: 89.8, contextTokens: 68400, inputTokens: 6800, cacheReadTokens: 60600, outputTokens: 1000 },
    { tokPerSec: 44.8, ttftSec: 2.15, costUsd: 0.054, cacheHitPct: 72.3, contextTokens: 65100, inputTokens: 17400, cacheReadTokens: 46700, outputTokens: 1000 },
    { tokPerSec: 63.5, ttftSec: 1.38, costUsd: 0.04, cacheHitPct: 85.4, contextTokens: 61800, inputTokens: 8800, cacheReadTokens: 52000, outputTokens: 1000 },
    { tokPerSec: 79.4, ttftSec: 0.98, costUsd: 0.031, cacheHitPct: 91.2, contextTokens: 58900, inputTokens: 5100, cacheReadTokens: 52800, outputTokens: 1000 },
    { tokPerSec: 72.0, ttftSec: 1.18, costUsd: 0.036, cacheHitPct: 89.0, contextTokens: 55600, inputTokens: 6000, cacheReadTokens: 48600, outputTokens: 1000 },
    { tokPerSec: 55.7, ttftSec: 1.66, costUsd: 0.045, cacheHitPct: 80.5, contextTokens: 52400, inputTokens: 9900, cacheReadTokens: 41500, outputTokens: 1000 },
    { tokPerSec: 83.8, ttftSec: 0.89, costUsd: 0.028, cacheHitPct: 92.6, contextTokens: 49200, inputTokens: 3600, cacheReadTokens: 44600, outputTokens: 1000 },
    { tokPerSec: 69.1, ttftSec: 1.29, costUsd: 0.037, cacheHitPct: 87.9, contextTokens: 46000, inputTokens: 5500, cacheReadTokens: 39600, outputTokens: 900 },
    { tokPerSec: 47.3, ttftSec: 2.04, costUsd: 0.052, cacheHitPct: 74.1, contextTokens: 42800, inputTokens: 10800, cacheReadTokens: 31100, outputTokens: 900 },
    { tokPerSec: 74.8, ttftSec: 1.07, costUsd: 0.034, cacheHitPct: 90.1, contextTokens: 39600, inputTokens: 3900, cacheReadTokens: 34800, outputTokens: 900 },
    { tokPerSec: 67.2, ttftSec: 1.32, costUsd: 0.039, cacheHitPct: 86.7, contextTokens: 36200, inputTokens: 4800, cacheReadTokens: 30500, outputTokens: 900 },
    { tokPerSec: 81.5, ttftSec: 0.95, costUsd: 0.03, cacheHitPct: 91.8, contextTokens: 32800, inputTokens: 2700, cacheReadTokens: 29200, outputTokens: 900 },
    { tokPerSec: 61.9, ttftSec: 1.51, costUsd: 0.043, cacheHitPct: 82.0, contextTokens: 29400, inputTokens: 5200, cacheReadTokens: 23300, outputTokens: 900 },
    { tokPerSec: 70.4, ttftSec: 1.19, costUsd: 0.036, cacheHitPct: 88.2, contextTokens: 25600, inputTokens: 3000, cacheReadTokens: 21700, outputTokens: 900 },
    { tokPerSec: 53.6, ttftSec: 1.74, costUsd: 0.047, cacheHitPct: 77.4, contextTokens: 21800, inputTokens: 4800, cacheReadTokens: 16200, outputTokens: 800 },
    { tokPerSec: 76.2, ttftSec: 1.04, costUsd: 0.033, cacheHitPct: 89.5, contextTokens: 17400, inputTokens: 1800, cacheReadTokens: 14800, outputTokens: 800 },
    { tokPerSec: 62.4, ttftSec: 1.48, costUsd: 0.042, cacheHitPct: 68.0, contextTokens: 12600, inputTokens: 4000, cacheReadTokens: 7800, outputTokens: 800 },
  ].map((pt, idx) => ({
    ...pt,
    streamTokPerSec: idx === 0 ? 124.0 : +(pt.tokPerSec * 1.48).toFixed(1),
  }));

  const mainAgent = {
    agentId: 'main',
    cascadeId: 'mock-main',
    isMain: true,
    agentKind: 'main',
    agentOrdinal: 0,
    index: 0,
    badgeText: mainBadge,
    role: t('fmt.mainAgent'),
    isRunning: true,
    stepCount: 16,
    speedSampleCount: 15,
    speedSummary: { sampleCount: 15, excludedCount: 1 },
    latestTokPerSec: 68.4,
    latestStreamTokPerSec: 124.0,
    latestStreamSec: 11.45,
    latestOutputTokens: 1420,
    latestThinkingTokens: 860,
    avgTokPerSec: 54.8,
    latestTtftSec: 1.15,
    avgTtftSec: 1.62,
    ttftSummary: { avgSec: 1.62, sampleCount: 15 },
    latestStepCostUsd: 0.042,
    sessionCostUsd: 1.16,
    latestCacheHitPct: 94.5,
    sessionCacheHitPct: 89.2,
    latestPromptTokens: 141380,
    inputTokens: 152400,
    cacheReadTokens: 1260000,
    outputTokens: 22100,
    totalTokens: 1434500,
    latestModelLabel: 'Gemini 4 Carbon (High)',
    latestModelShort: 'carbon-4-high',
    latestRawModel: 'MODEL_PLACEHOLDER_M429',
    latestUpstreamModel: 'gemini-4-carbon-high',
    activeModelLabel: 'Gemini 4 Carbon (High)',
    activeModelShort: 'carbon-4-high',
    activeModelUpstream: 'gemini-4-carbon-high',
    sessionUnpricedCalls: 0,
    modelBreakdown: [
      {
        modelKey: 'MODEL_PLACEHOLDER_M429',
        modelShort: 'carbon-4-high',
        modelLabel: 'Gemini 4 Carbon (High)',
        modelUpstream: 'gemini-4-carbon-high',
        upstreamModel: 'gemini-4-carbon-high',
        calls: 16,
        inputTokens: 152400,
        cacheReadTokens: 1260000,
        outputTokens: 22100,
        thinkingTokens: 14200,
        totalTokens: 1434500,
        costUsd: 1.16,
        sharePct: 100,
      },
    ],
    context: mainContext,
    recentSteps: mockSteps.filter((s) => !s.isSubagent),
    sparklineSteps: mockSparklineSteps,
  };

  const subAgent1 = {
    agentId: 'sub-1',
    cascadeId: 'mock-sub-1',
    isMain: false,
    agentKind: 'subagent',
    agentOrdinal: 1,
    index: 1,
    badgeText: subBadge1,
    shortLabel: `${t('fmt.subAgent')} #1`,
    role: subRole,
    isRunning: false,
    stepCount: 8,
    speedSampleCount: 8,
    speedSummary: { sampleCount: 8, excludedCount: 0 },
    latestTokPerSec: 96.2,
    latestStreamTokPerSec: 149.2,
    latestStreamSec: 4.72,
    latestOutputTokens: 704,
    latestThinkingTokens: 240,
    avgTokPerSec: 88.5,
    latestTtftSec: 0.68,
    avgTtftSec: 0.82,
    ttftSummary: { avgSec: 0.82, sampleCount: 8 },
    latestStepCostUsd: 0.009,
    sessionCostUsd: 0.12,
    latestCacheHitPct: 88.1,
    sessionCacheHitPct: 86.4,
    latestPromptTokens: 72000,
    inputTokens: 34000,
    cacheReadTokens: 280000,
    outputTokens: 6300,
    totalTokens: 320300,
    latestModelLabel: 'Gemini 3.8 Flash (High)',
    latestModelShort: 'flash-3.8-high',
    latestRawModel: 'MODEL_PLACEHOLDER_M318',
    latestUpstreamModel: 'gemini-3.8-flash-high',
    activeModelLabel: 'Gemini 3.8 Flash (High)',
    activeModelShort: 'flash-3.8-high',
    activeModelUpstream: 'gemini-3.8-flash-high',
    sessionUnpricedCalls: 0,
    modelBreakdown: [
      {
        modelKey: 'MODEL_PLACEHOLDER_M318',
        modelShort: 'flash-3.8-high',
        modelLabel: 'Gemini 3.8 Flash (High)',
        modelUpstream: 'gemini-3.8-flash-high',
        upstreamModel: 'gemini-3.8-flash-high',
        calls: 8,
        inputTokens: 34000,
        cacheReadTokens: 280000,
        outputTokens: 6300,
        thinkingTokens: 2100,
        totalTokens: 320300,
        costUsd: 0.12,
        sharePct: 100,
      },
    ],
    context: subContext,
    recentSteps: mockSteps.filter((s) => s.isSubagent),
  };

  const aggregated = {
    ...mainAgent,
    agentId: 'all',
    isMain: false,
    agentKind: 'all',
    agentOrdinal: 0,
    badgeText: t('header.scopeAllShort'),
    activeAgentId: 'sub-1',
    activeAgentKind: 'subagent',
    activeAgentOrdinal: 1,
    stepCount: 24,
    speedSampleCount: 23,
    speedSummary: { sampleCount: 23, excludedCount: 1 },
    avgTokPerSec: 59.6,
    avgTtftSec: 1.38,
    ttftSummary: { avgSec: 1.38, sampleCount: 23 },
    sessionCostUsd: 1.28,
    sessionUnpricedCalls: 0,
    sessionCacheHitPct: 88.9,
    inputTokens: 186400,
    cacheReadTokens: 1540000,
    outputTokens: 28400,
    totalTokens: 1754800,
    activeAgentBadge: subBadge1,
    modelBreakdown: [...mainAgent.modelBreakdown, ...subAgent1.modelBreakdown],
    recentSteps: mockSteps,
    sparklineSteps: mockSparklineSteps,
  };

  const mockDayMs = 86_400_000;
  const mockHourMs = 3_600_000;
  const isZhLocale = String(getEffectiveLocale() || '').toLowerCase().startsWith('zh');
  const rawMockDefaultRange = String(mergedSettings.consumptionDefaultRange || 'last');
  const rawMockRanges = Array.isArray(mergedSettings.consumptionTimeRanges) && mergedSettings.consumptionTimeRanges.length > 0
    ? mergedSettings.consumptionTimeRanges
    : ['cycle', 'today', '24h', '7d', '14d', '30d', 'all', 'custom'];
  const explicitPreviewRange =
    typeof previewRange === 'string' && rawMockRanges.includes(previewRange) ? previewRange : '';
  const previewRangeKey =
    explicitPreviewRange ||
    (rawMockDefaultRange !== 'last' && rawMockRanges.includes(rawMockDefaultRange)
      ? rawMockDefaultRange
      : rawMockRanges.includes('14d')
        ? '14d'
        : rawMockRanges[0] || '14d');

  const rawCustomStart = Number(customStartMs || 0);
  const rawCustomEnd = Number(customEndMs || 0);
  const resolvedCustomEndMs =
    previewRangeKey === 'custom' && rawCustomEnd > 0 ? rawCustomEnd : anchorMinMs;
  const resolvedCustomStartMs =
    previewRangeKey === 'custom' && rawCustomStart > 0 && rawCustomStart < resolvedCustomEndMs
      ? rawCustomStart
      : resolvedCustomEndMs - 6 * mockDayMs;
  const customSpanHours = Math.max(
    1,
    Math.round((resolvedCustomEndMs - resolvedCustomStartMs) / mockHourMs)
  );
  const customSpanDays = Math.max(1, Math.ceil(customSpanHours / 24));

  const rangeScaleByKey = {
    today: 0.045,
    '24h': 0.062,
    cycle: 0.48,
    '7d': 0.47,
    '14d': 1.0,
    '30d': 2.1,
    all: 3.95,
    custom: Math.max(0.03, Math.min(4.5, customSpanDays / 14)),
  };
  const activeRangeScale = rangeScaleByKey[previewRangeKey] ?? 1.0;

  // Calibrated from real heavy-agent usage profiles (14d baseline ≈ 1.43B tokens / ~5,950 calls):
  // - Strong power-law head (top 2 models ≈ 84%, realistic sparse tail across remaining catalog models);
  // - Real agent prompt-cache structure (cacheRead 91–96.7%, fresh input 3–8%, output 0.6–1.2%);
  // - Exact USD cost & cache savings computed from pricing-catalog.json rates (per 1M tokens).
  const buildCatalogConsModel = ({
    modelKey,
    label,
    shortName,
    rawModel,
    upstreamModel,
    calls,
    totalTokens,
    cacheReadShare,
    outputShare,
    thinkOfOutput = 0.42,
    rates,
    avgTokPerSec,
    avgTtftSec,
    baselineTtftSec,
    baselineP90TtftSec,
    radarPattern,
    minRangeTier = 0,
  }) => {
    const cacheReadTokens = Math.round(totalTokens * cacheReadShare);
    const outputTokens = Math.max(400, Math.round(totalTokens * outputShare));
    const inputTokens = Math.max(1000, totalTokens - cacheReadTokens - outputTokens);
    const thinkingTokens = Math.round(outputTokens * thinkOfOutput);
    const responseTokens = Math.max(0, outputTokens - thinkingTokens);
    const promptTokens = inputTokens + cacheReadTokens;
    const cacheHitPct = promptTokens > 0 ? +((cacheReadTokens / promptTokens) * 100).toFixed(1) : 0;
    const costUsd = +(
      (inputTokens * rates.input + cacheReadTokens * rates.cache + outputTokens * rates.output) /
      1_000_000
    ).toFixed(2);
    const savedCostUsd = +(
      (cacheReadTokens * Math.max(0, rates.input - rates.cache)) /
      1_000_000
    ).toFixed(2);
    return {
      modelKey,
      label,
      shortName,
      rawModel,
      upstreamModel,
      calls,
      inputTokens,
      cacheReadTokens,
      thinkingTokens,
      responseTokens,
      outputTokens,
      totalTokens,
      costUsd,
      savedCostUsd,
      cacheHitPct,
      avgTokPerSec,
      avgTtftSec,
      baselineTtftSec,
      baselineP90TtftSec,
      radarPattern,
      minRangeTier,
      speedSamples: Math.max(1, Math.round(calls * 0.985)),
      ttftSamples: Math.max(1, Math.round(calls * 0.985)),
      unpricedCalls: 0,
      _rates: rates,
    };
  };

  // Independent per-model 24h congestion fingerprints (00..23):
  // '.' = no samples (sleep 05-08 or unused hour), 'g' = smooth, 'y' = mild, 'o' = slow, 'r' = congested.
  // No diagonal phase-shifting across rows; head models are dense, long-tail models are naturally sparse.
  const baseMockConsModels = [
    buildCatalogConsModel({
      modelKey: 'MODEL_PLACEHOLDER_M535',
      label: 'Gemini 4 Neon (XHigh)',
      shortName: 'neon-4-xhigh',
      rawModel: 'MODEL_PLACEHOLDER_M535',
      upstreamModel: 'gemini-4-neon-xhigh',
      calls: 3640,
      totalTokens: 912_600_000,
      cacheReadShare: 0.959,
      outputShare: 0.0062,
      thinkOfOutput: 0.41,
      rates: { input: 3, cache: 0.15, output: 15 },
      avgTokPerSec: 70.4,
      avgTtftSec: 10.8,
      baselineTtftSec: 7.8,
      baselineP90TtftSec: 18.6,
      radarPattern: 'gygggy...oyyyogygyoygggy',
      minRangeTier: 0,
    }),
    buildCatalogConsModel({
      modelKey: 'MODEL_PLACEHOLDER_M429',
      label: 'Gemini 4 Carbon (High)',
      shortName: 'carbon-4-high',
      rawModel: 'MODEL_PLACEHOLDER_M429',
      upstreamModel: 'gemini-4-carbon-high',
      calls: 1180,
      totalTokens: 286_400_000,
      cacheReadShare: 0.951,
      outputShare: 0.0068,
      thinkOfOutput: 0.44,
      rates: { input: 4, cache: 0.2, output: 20 },
      avgTokPerSec: 51.6,
      avgTtftSec: 15.4,
      baselineTtftSec: 11.2,
      baselineP90TtftSec: 36.4,
      radarPattern: 'oygggy...yyorrrroyoyyroo',
      minRangeTier: 0,
    }),
    buildCatalogConsModel({
      modelKey: 'MODEL_PLACEHOLDER_M525',
      label: 'Gemini 4 Hydrogen (High)',
      shortName: 'hydrogen-4-high',
      rawModel: 'MODEL_PLACEHOLDER_M525',
      upstreamModel: 'gemini-4-hydrogen-high',
      calls: 412,
      totalTokens: 82_500_000,
      cacheReadShare: 0.922,
      outputShare: 0.0095,
      thinkOfOutput: 0.34,
      rates: { input: 1.5, cache: 0.075, output: 7.5 },
      avgTokPerSec: 94.2,
      avgTtftSec: 5.1,
      baselineTtftSec: 4.0,
      baselineP90TtftSec: 9.2,
      radarPattern: 'ggg........or.g.....gg.g',
      minRangeTier: 0,
    }),
    buildCatalogConsModel({
      modelKey: 'MODEL_PLACEHOLDER_M318',
      label: 'Gemini 3.8 Flash (High)',
      shortName: 'flash-3.8-high',
      rawModel: 'MODEL_PLACEHOLDER_M318',
      upstreamModel: 'gemini-3.8-flash-high',
      calls: 318,
      totalTokens: 56_800_000,
      cacheReadShare: 0.902,
      outputShare: 0.011,
      thinkOfOutput: 0.32,
      rates: { input: 0.75, cache: 0.075, output: 3.75 },
      avgTokPerSec: 84.6,
      avgTtftSec: 6.4,
      baselineTtftSec: 4.8,
      baselineP90TtftSec: 11.4,
      radarPattern: '.g........ggy.gyog...gg.',
      minRangeTier: 1,
    }),
    buildCatalogConsModel({
      modelKey: 'MODEL_PLACEHOLDER_M402',
      label: 'Claude Opus 5.5 (High)',
      shortName: 'opus-5.5-high',
      rawModel: 'MODEL_PLACEHOLDER_M402',
      upstreamModel: 'claude-opus-5-5-high',
      calls: 146,
      totalTokens: 36_400_000,
      cacheReadShare: 0.931,
      outputShare: 0.0085,
      thinkOfOutput: 0.48,
      rates: { input: 4, cache: 0.2, output: 20 },
      avgTokPerSec: 68.5,
      avgTtftSec: 2.8,
      baselineTtftSec: 2.4,
      baselineP90TtftSec: 4.1,
      radarPattern: '.g........g...gy....g.g.',
      minRangeTier: 1,
    }),
    buildCatalogConsModel({
      modelKey: 'MODEL_PLACEHOLDER_M417',
      label: 'Gemini 4 Argon (High)',
      shortName: 'argon-4-high',
      rawModel: 'MODEL_PLACEHOLDER_M417',
      upstreamModel: 'gemini-4-argon-high',
      calls: 108,
      totalTokens: 24_800_000,
      cacheReadShare: 0.916,
      outputShare: 0.008,
      thinkOfOutput: 0.45,
      rates: { input: 4, cache: 0.2, output: 20 },
      avgTokPerSec: 48.2,
      avgTtftSec: 16.8,
      baselineTtftSec: 12.6,
      baselineP90TtftSec: 34.0,
      radarPattern: '.............or.o....yoy',
      minRangeTier: 1,
    }),
    buildCatalogConsModel({
      modelKey: 'MODEL_PLACEHOLDER_M405',
      label: 'Claude Sonnet 5.5 (High)',
      shortName: 'sonnet-5.5-high',
      rawModel: 'MODEL_PLACEHOLDER_M405',
      upstreamModel: 'claude-sonnet-5-5-high',
      calls: 78,
      totalTokens: 16_200_000,
      cacheReadShare: 0.918,
      outputShare: 0.0095,
      thinkOfOutput: 0.38,
      rates: { input: 2, cache: 0.1, output: 10 },
      avgTokPerSec: 74.3,
      avgTtftSec: 2.6,
      baselineTtftSec: 2.3,
      baselineP90TtftSec: 3.8,
      radarPattern: '...........g...g...g..g.',
      minRangeTier: 2,
    }),
    buildCatalogConsModel({
      modelKey: 'MODEL_PLACEHOLDER_M26',
      label: 'Claude Opus 4.6 (Thinking)',
      shortName: 'opus-4.6',
      rawModel: 'MODEL_PLACEHOLDER_M26',
      upstreamModel: 'claude-opus-4-6-thinking',
      calls: 36,
      totalTokens: 8_400_000,
      cacheReadShare: 0.905,
      outputShare: 0.0105,
      thinkOfOutput: 0.5,
      rates: { input: 5, cache: 0.5, output: 25 },
      avgTokPerSec: 54.8,
      avgTtftSec: 3.1,
      baselineTtftSec: 2.5,
      baselineP90TtftSec: 4.4,
      radarPattern: '..............gg.......g',
      minRangeTier: 2,
    }),
    buildCatalogConsModel({
      modelKey: 'gpt-5.4',
      label: 'GPT-5.4',
      shortName: 'gpt-5.4',
      rawModel: 'gpt-5.4',
      upstreamModel: 'gpt-5.4',
      calls: 24,
      totalTokens: 4_100_000,
      cacheReadShare: 0.872,
      outputShare: 0.013,
      thinkOfOutput: 0.36,
      rates: { input: 2.5, cache: 0.25, output: 15 },
      avgTokPerSec: 64.2,
      avgTtftSec: 3.4,
      baselineTtftSec: 2.8,
      baselineP90TtftSec: 5.2,
      radarPattern: '..........g......y...g..',
      minRangeTier: 2,
    }),
    buildCatalogConsModel({
      modelKey: 'gpt-6.2-astra',
      label: 'GPT-6.2 Astra',
      shortName: 'gpt-6.2-astra',
      rawModel: 'gpt-6.2-astra',
      upstreamModel: 'gpt-6.2-astra',
      calls: 12,
      totalTokens: 2_200_000,
      cacheReadShare: 0.858,
      outputShare: 0.015,
      thinkOfOutput: 0.44,
      rates: { input: 8, cache: 0.4, output: 40 },
      avgTokPerSec: 58.9,
      avgTtftSec: 4.2,
      baselineTtftSec: 3.5,
      baselineP90TtftSec: 6.4,
      radarPattern: '................g.....y.',
      minRangeTier: 2,
    }),
  ];

  // Shorter windows naturally use fewer distinct models (e.g., today/24h only touch active primary models)
  const rangeModelTier =
    previewRangeKey === 'today' || previewRangeKey === '24h'
      ? 0
      : previewRangeKey === '7d' || previewRangeKey === 'cycle'
        ? 1
        : previewRangeKey === 'custom' && customSpanDays <= 2
          ? 0
          : previewRangeKey === 'custom' && customSpanDays <= 7
            ? 1
            : 2;

  const rangeEligibleModels =
    previewRangeKey === 'cycle' && previewCyclePool && previewCyclePool !== 'all'
      ? baseMockConsModels.filter((m) => {
          const isGemini = /^gemini/i.test(m.upstreamModel || m.label);
          if (previewCyclePool === 'Gemini') return isGemini;
          if (previewCyclePool === 'Claude & GPT') return !isGemini;
          if (previewCyclePool === 'Argon') return /argon/i.test(m.upstreamModel || m.label);
          return true;
        })
      : baseMockConsModels.filter((m) => m.minRangeTier <= rangeModelTier);
  const activeBaseModels = rangeEligibleModels.length > 0 ? rangeEligibleModels : baseMockConsModels;

  const stripInternalModelMeta = (m) => {
    const { _rates, radarPattern, minRangeTier, baselineTtftSec, baselineP90TtftSec, ...pub } = m;
    return pub;
  };

  const scaledInternalModels =
    activeRangeScale === 1
      ? activeBaseModels
      : activeBaseModels.map((m) => {
          const inputTokens = Math.max(1000, Math.round(m.inputTokens * activeRangeScale));
          const cacheReadTokens = Math.max(0, Math.round(m.cacheReadTokens * activeRangeScale));
          const thinkingTokens = Math.max(0, Math.round(m.thinkingTokens * activeRangeScale));
          const responseTokens = Math.max(200, Math.round(m.responseTokens * activeRangeScale));
          const outputTokens = thinkingTokens + responseTokens;
          const totalTokens = inputTokens + cacheReadTokens + outputTokens;
          const calls = Math.max(1, Math.round(m.calls * activeRangeScale));
          const rates = m._rates;
          const costUsd = +(
            (inputTokens * rates.input + cacheReadTokens * rates.cache + outputTokens * rates.output) /
            1_000_000
          ).toFixed(2);
          const savedCostUsd = +(
            (cacheReadTokens * Math.max(0, rates.input - rates.cache)) /
            1_000_000
          ).toFixed(2);
          const pTok = inputTokens + cacheReadTokens;
          return {
            ...m,
            calls,
            inputTokens,
            cacheReadTokens,
            thinkingTokens,
            responseTokens,
            outputTokens,
            totalTokens,
            costUsd,
            savedCostUsd,
            cacheHitPct: pTok > 0 ? +((cacheReadTokens / pTok) * 100).toFixed(1) : 0,
            speedSamples: Math.max(1, Math.round(m.speedSamples * activeRangeScale)),
            ttftSamples: Math.max(1, Math.round(m.ttftSamples * activeRangeScale)),
          };
        });

  const mockConsModels = scaledInternalModels.map(stripInternalModelMeta);

  const pickConsModel = (idx) => mockConsModels[idx % mockConsModels.length] || mockConsModels[0];

  const mockAcctTotals = mockConsModels.reduce(
    (acc, m) => {
      acc.totalTokens += m.totalTokens;
      acc.inputTokens += m.inputTokens;
      acc.cacheReadTokens += m.cacheReadTokens;
      acc.outputTokens += m.outputTokens;
      acc.thinkingTokens += m.thinkingTokens;
      acc.responseTokens += m.responseTokens;
      acc.costUsd += m.costUsd;
      acc.savedCostUsd += m.savedCostUsd;
      acc.calls += m.calls;
      return acc;
    },
    {
      totalTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      responseTokens: 0,
      costUsd: 0,
      savedCostUsd: 0,
      calls: 0,
    }
  );
  mockAcctTotals.costUsd = +mockAcctTotals.costUsd.toFixed(2);
  mockAcctTotals.savedCostUsd = +mockAcctTotals.savedCostUsd.toFixed(2);
  const mockPromptTot = mockAcctTotals.inputTokens + mockAcctTotals.cacheReadTokens;
  mockAcctTotals.cacheHitPct =
    mockPromptTot > 0 ? +((mockAcctTotals.cacheReadTokens / mockPromptTot) * 100).toFixed(1) : 0;

  const isHourlyPreviewRange =
    previewRangeKey === 'today' ||
    previewRangeKey === '24h' ||
    (previewRangeKey === 'custom' && customSpanHours <= 48);
  const todayStartDate = new Date(anchorMinMs);
  todayStartDate.setHours(0, 0, 0, 0);
  const todayStartMs = todayStartDate.getTime();
  const todayCurrentHour = new Date(anchorMinMs).getHours();
  const previewHourlyCount =
    previewRangeKey === 'today'
      ? Math.max(1, todayCurrentHour + 1)
      : previewRangeKey === 'custom'
        ? Math.min(48, Math.max(4, customSpanHours))
        : 24;
  const previewDayCount =
    previewRangeKey === 'custom'
      ? Math.min(365, Math.max(2, customSpanDays))
      : previewRangeKey === 'all'
        ? 120
        : previewRangeKey === '30d'
          ? 30
          : previewRangeKey === '7d' || previewRangeKey === 'cycle'
            ? 7
            : 14;
  const mockConsEndMs = previewRangeKey === 'custom' ? resolvedCustomEndMs : anchorMinMs;
  const mockConsStartMs =
    previewRangeKey === 'custom'
      ? resolvedCustomStartMs
      : previewRangeKey === 'today'
        ? todayStartMs
        : isHourlyPreviewRange
          ? anchorMinMs - (previewHourlyCount - 1) * mockHourMs
          : anchorMinMs - (previewDayCount - 1) * mockDayMs;

  const buildBucketModels = (bucketTokens, bucketCalls, weightedModels) => {
    const safeTotal = Math.max(0, Math.round(Number(bucketTokens) || 0));
    const safeCalls = Math.max(0, Math.round(Number(bucketCalls) || 0));
    if (!Array.isArray(weightedModels) || weightedModels.length === 0 || safeTotal <= 0) return [];
    const seen = new Set();
    const unique = [];
    for (const entry of weightedModels) {
      if (!entry?.model || seen.has(entry.model.modelKey)) continue;
      seen.add(entry.model.modelKey);
      unique.push(entry);
    }
    if (unique.length === 0) return [];
    const weightSum = unique.reduce((s, x) => s + Math.max(0, Number(x.weight) || 0), 0) || 1;
    let remTok = safeTotal;
    let remCalls = safeCalls;
    return unique.map((entry, idx) => {
      const m = entry.model;
      const isLast = idx === unique.length - 1;
      const share = Math.max(0, Number(entry.weight) || 0) / weightSum;
      const mTok = isLast ? Math.max(0, remTok) : Math.max(0, Math.round(safeTotal * share));
      remTok -= mTok;
      const mCalls = isLast
        ? Math.max(1, remCalls)
        : Math.max(1, Math.min(Math.max(1, remCalls - (unique.length - 1 - idx)), Math.round(safeCalls * share)));
      remCalls -= mCalls;
      const baseTok = Math.max(1, Number(m.totalTokens) || 1);
      const inRatio = Number(m.inputTokens || 0) / baseTok;
      const cacheRatio = Number(m.cacheReadTokens || 0) / baseTok;
      const thinkRatio = Number(m.thinkingTokens || 0) / baseTok;
      const iTok = Math.round(mTok * inRatio);
      const cTok = Math.round(mTok * cacheRatio);
      const oTok = Math.max(0, mTok - iTok - cTok);
      const tTok = Math.min(oTok, Math.round(mTok * thinkRatio));
      const rTok = Math.max(0, oTok - tTok);
      return {
        ...m,
        totalTokens: mTok,
        inputTokens: iTok,
        cacheReadTokens: cTok,
        thinkingTokens: tTok,
        responseTokens: rTok,
        outputTokens: oTok,
        calls: mCalls,
      };
    });
  };

  // Real developer circadian rhythm: late-night finish, 04-08 sleep gap, morning/afternoon/evening bursts
  const hourlyActivityWeights = [
    0.18, 0.42, 0.95, 1.38, 0, 0, 0, 0,
    0, 0.88, 1.24, 2.05, 0.34, 0.48, 1.12, 1.56,
    1.84, 0.92, 0.26, 0.45, 0.78, 1.44, 0.52, 0.24,
  ];
  // Real non-uniform daily intensity profile (sprint days, normal days, quiet rest days, occasional zero day)
  const dailyActivityWeights = [
    1.08, 0.66, 0.48, 0.96, 1.38, 0.64, 0.98, 1.46, 0.92, 0.47, 1.86, 0.29, 0.09, 0.08, 0.58,
    1.28, 1.14, 1.65, 1.32, 0.84, 0.54, 0.19, 0.1, 0, 1.12, 0.72, 1.44, 0.86, 0.34, 1.18,
  ];

  const trendRawWeights = isHourlyPreviewRange
    ? Array.from({ length: previewHourlyCount }, (_, idx) => {
        const startMs = mockConsStartMs + idx * mockHourMs;
        const h = new Date(startMs).getHours();
        return hourlyActivityWeights[h] ?? 0;
      })
    : Array.from({ length: previewDayCount }, (_, idx) => {
        // Align the tail of the sequence to recent real-like sprint/rest cadence
        const tailOffset = dailyActivityWeights.length - (previewDayCount - idx);
        if (tailOffset >= 0 && tailOffset < dailyActivityWeights.length) {
          return dailyActivityWeights[tailOffset];
        }
        const cycleIdx = ((idx * 7 + 3) % dailyActivityWeights.length);
        return idx % 19 === 6 ? 0 : dailyActivityWeights[cycleIdx];
      });
  const trendWeightSum = trendRawWeights.reduce((s, w) => s + w, 0) || 1;
  const lastActiveTrendIdx = (() => {
    for (let i = trendRawWeights.length - 1; i >= 0; i -= 1) {
      if (trendRawWeights[i] > 0) return i;
    }
    return trendRawWeights.length - 1;
  })();

  const acctInRatio = mockAcctTotals.totalTokens > 0 ? mockAcctTotals.inputTokens / mockAcctTotals.totalTokens : 0.036;
  const acctCacheRatio = mockAcctTotals.totalTokens > 0 ? mockAcctTotals.cacheReadTokens / mockAcctTotals.totalTokens : 0.957;
  const acctThinkRatio = mockAcctTotals.outputTokens > 0 ? mockAcctTotals.thinkingTokens / mockAcctTotals.outputTokens : 0.42;

  let remTrendTok = mockAcctTotals.totalTokens;
  let remTrendCost = mockAcctTotals.costUsd;
  let remTrendCalls = mockAcctTotals.calls;
  const pad2 = (n) => String(n).padStart(2, '0');

  const mockTrendSeries = trendRawWeights.map((w, idx) => {
    const startMs = isHourlyPreviewRange
      ? mockConsStartMs + idx * mockHourMs
      : mockConsStartMs + idx * mockDayMs;
    const d = new Date(startMs);
    const label = isHourlyPreviewRange
      ? `${pad2(d.getHours())}:00`
      : `${d.getMonth() + 1}/${d.getDate()}`;
    const endMs = startMs + (isHourlyPreviewRange ? mockHourMs : mockDayMs) - 1;
    if (!(w > 0)) {
      return {
        label,
        startMs,
        endMs,
        granularity: isHourlyPreviewRange ? 'hour' : 'day',
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        calls: 0,
        models: [],
      };
    }
    const isLastActive = idx === lastActiveTrendIdx;
    const share = w / trendWeightSum;
    const tok = isLastActive ? Math.max(0, remTrendTok) : Math.max(1000, Math.round(mockAcctTotals.totalTokens * share));
    const costUsd = isLastActive ? Math.max(0, +remTrendCost.toFixed(2)) : +(mockAcctTotals.costUsd * share).toFixed(2);
    const calls = isLastActive ? Math.max(1, remTrendCalls) : Math.max(1, Math.round(mockAcctTotals.calls * share));
    remTrendTok = Math.max(0, remTrendTok - tok);
    remTrendCost = Math.max(0, remTrendCost - costUsd);
    remTrendCalls = Math.max(0, remTrendCalls - calls);
    const cTok = Math.round(tok * acctCacheRatio);
    const iTok = Math.round(tok * acctInRatio);
    const oTok = Math.max(200, tok - cTok - iTok);
    const tTok = Math.round(oTok * acctThinkRatio);
    const rTok = Math.max(0, oTok - tTok);
    const bucketModelWeights = [
      { model: pickConsModel(0), weight: 0.64 },
      { model: pickConsModel(1), weight: 0.21 },
      { model: pickConsModel(2), weight: 0.09 },
      ...(mockConsModels.length > 3 ? [{ model: pickConsModel(3), weight: 0.06 }] : []),
    ];
    return {
      label,
      startMs,
      endMs,
      granularity: isHourlyPreviewRange ? 'hour' : 'day',
      tokens: tok,
      inputTokens: iTok,
      cacheReadTokens: cTok,
      thinkingTokens: tTok,
      responseTokens: rTok,
      outputTokens: oTok,
      costUsd,
      calls,
      models: buildBucketModels(tok, calls, bucketModelWeights),
    };
  });

  // Per-model 24h congestion radar built from independent real-world sparsity & latency patterns.
  // Each active hour is scored through the exact shared `computeModelHourlyCongestionScore()` formula.
  const mockModelCongestion = scaledInternalModels.map((m, mIdx) => {
    let totalRl = 0;
    let totalSevere = 0;
    const baselineTtftSec = m.baselineTtftSec || m.avgTtftSec;
    const baselineP90TtftSec = m.baselineP90TtftSec || +(baselineTtftSec * 2.1).toFixed(2);
    const baselineSamples = m.ttftSamples;
    const pattern = String(m.radarPattern || '........................').padEnd(24, '.');
    const activeHours = [];
    for (let h = 0; h < 24; h += 1) {
      if (previewRangeKey === 'today' && h > todayCurrentHour) continue;
      if (pattern[h] !== '.') activeHours.push(h);
    }
    const activeCount = Math.max(1, activeHours.length);
    const hourWeightSum =
      activeHours.reduce((s, h) => s + (hourlyActivityWeights[h] || 0.35), 0) || activeCount;

    const hourly = Array.from({ length: 24 }, (_, hour) => {
      const code = previewRangeKey === 'today' && hour > todayCurrentHour ? '.' : pattern[hour];
      if (!code || code === '.') {
        return {
          hour,
          calls: 0,
          ttftSamples: 0,
          p50TtftSec: null,
          p90TtftSec: null,
          avgTtftSec: null,
          avgTps: null,
          speedTokens: 0,
          speedSeconds: 0,
          rateLimitCount: 0,
          severeAnomalyCount: 0,
          anomalyRatePct: 0,
          congestionScore: null,
        };
      }
      const hWeight = hourlyActivityWeights[hour] || 0.35;
      const calls = Math.max(3, Math.round((m.calls * hWeight) / hourWeightSum));
      // Target realistic p50/p90 latency around the model's real baseline so score lands cleanly in each tier
      const isSlowBaseline = baselineTtftSec >= 7;
      let p50TtftSec;
      let p90TtftSec;
      let rl = 0;
      let sev = 0;
      let tpsMult = 1.02;
      if (code === 'g') {
        p50TtftSec = +(Math.min(baselineTtftSec * 0.88, 7.6)).toFixed(2);
        p90TtftSec = +(Math.min(baselineTtftSec * 1.18, 12.2)).toFixed(2);
        tpsMult = 1.04;
      } else if (code === 'y') {
        p50TtftSec = +(isSlowBaseline ? Math.max(baselineTtftSec * 1.18, 11.8) : baselineTtftSec * 1.48).toFixed(2);
        p90TtftSec = +(isSlowBaseline ? Math.max(baselineTtftSec * 1.75, 19.4) : baselineTtftSec * 2.15).toFixed(2);
        tpsMult = 0.91;
      } else if (code === 'o') {
        p50TtftSec = +(isSlowBaseline ? Math.max(baselineTtftSec * 1.55, 17.5) : baselineTtftSec * 2.25).toFixed(2);
        p90TtftSec = +(isSlowBaseline ? Math.max(baselineTtftSec * 2.45, 31.0) : baselineTtftSec * 3.15).toFixed(2);
        sev = calls >= 40 ? Math.max(1, Math.round(calls * 0.02)) : 1;
        tpsMult = 0.78;
      } else {
        // 'r' congested peak
        p50TtftSec = +(isSlowBaseline ? Math.max(baselineTtftSec * 2.25, 24.8) : baselineTtftSec * 3.45).toFixed(2);
        p90TtftSec = +(isSlowBaseline ? Math.max(baselineTtftSec * 3.55, 44.5) : baselineTtftSec * 4.85).toFixed(2);
        rl = mIdx === 1 || mIdx === 5 ? 1 : 0;
        sev = Math.max(2, Math.round(calls * 0.045));
        tpsMult = 0.61;
      }
      totalRl += rl;
      totalSevere += sev;
      const ttftSamples = Math.max(3, calls - rl);
      const avgTtftSec = +((p50TtftSec * 0.72 + p90TtftSec * 0.28)).toFixed(2);
      const avgTps = +(m.avgTokPerSec * tpsMult).toFixed(1);
      const speedSeconds = +(calls * 7.8).toFixed(1);
      const speedTokens = Math.round(avgTps * speedSeconds);
      const anomalyRatePct = calls > 0 ? +((sev / calls) * 100).toFixed(1) : 0;
      const congestionScore = computeModelHourlyCongestionScore({
        calls,
        ttftSamples,
        p50TtftSec,
        avgTtftSec,
        p90TtftSec,
        baselineTtftSec,
        baselineSamples,
        rateLimitCount: rl,
        severeAnomalyCount: sev,
      });
      return {
        hour,
        calls,
        ttftSamples,
        p50TtftSec,
        p90TtftSec,
        avgTtftSec,
        avgTps,
        speedTokens,
        speedSeconds,
        rateLimitCount: rl,
        severeAnomalyCount: sev,
        anomalyRatePct,
        congestionScore,
      };
    });
    return {
      label: m.label,
      shortName: m.shortName,
      rawModel: m.rawModel,
      upstreamModel: m.upstreamModel,
      calls: m.calls,
      baselineTtftSec,
      baselineP90TtftSec,
      baselineSamples,
      rateLimitCount: totalRl,
      severeAnomalyCount: totalSevere,
      hourly,
    };
  });

  // Annual monthly series stays anchored to the real year scale (never shrinks when switching to Today/24h!)
  const curMonth = new Date(anchorMinMs).getMonth();
  const baseAnnual14dTotals = baseMockConsModels.reduce(
    (acc, m) => {
      acc.totalTokens += m.totalTokens;
      acc.costUsd += m.costUsd;
      acc.calls += m.calls;
      return acc;
    },
    { totalTokens: 0, costUsd: 0, calls: 0 }
  );
  // Real-world annual trajectory: empty before adoption, gradual ramp, quiet dip, autumn/winter sprint peaks
  const annualMonthMultipliers = [0, 0, 0.045, 0.015, 0.29, 0.38, 0.12, 1.14, 0.41, 0.92, 2.74, 1.92];
  const annualBasePublicModels = baseMockConsModels.map(stripInternalModelMeta);
  const mockMonthlySeries = Array.from({ length: 12 }, (_, idx) => {
    const monthLabel = t('cons.monthLabel', { m: idx + 1 });
    const factor = annualMonthMultipliers[idx] || 0;
    if (idx > curMonth || !(factor > 0)) {
      return { month: idx + 1, label: monthLabel, totalTokens: 0, costUsd: 0, calls: 0, unpricedCalls: 0, models: [] };
    }
    const tot = Math.round(baseAnnual14dTotals.totalTokens * factor);
    const cacheTok = Math.round(tot * 0.946);
    const inTok = Math.round(tot * 0.046);
    const outTok = Math.max(1000, tot - inTok - cacheTok);
    const calls = Math.max(8, Math.round(baseAnnual14dTotals.calls * factor));
    return {
      month: idx + 1,
      label: monthLabel,
      totalTokens: tot,
      inputTokens: inTok,
      cacheReadTokens: cacheTok,
      thinkingTokens: Math.round(outTok * 0.42),
      responseTokens: Math.round(outTok * 0.58),
      outputTokens: outTok,
      costUsd: +(baseAnnual14dTotals.costUsd * factor).toFixed(2),
      calls,
      unpricedCalls: 0,
      models: buildBucketModels(tot, calls, [
        { model: annualBasePublicModels[0], weight: 0.62 },
        { model: annualBasePublicModels[1], weight: 0.21 },
        { model: annualBasePublicModels[2], weight: 0.08 },
        { model: annualBasePublicModels[3], weight: 0.05 },
        { model: annualBasePublicModels[4], weight: 0.04 },
      ]),
    };
  });

  const rangeLabelKeyMap = {
    cycle: 'cons.rangeCycle',
    today: 'cons.rangeToday',
    '24h': 'cons.range24h',
    '7d': 'cons.range7d',
    '14d': 'cons.range14d',
    '30d': 'cons.range30d',
    all: 'cons.rangeAll',
    custom: 'cons.rangeCustom',
  };

  const base14dFullTotals = baseMockConsModels.reduce(
    (acc, m) => {
      acc.totalTokens += m.totalTokens;
      acc.inputTokens += m.inputTokens;
      acc.cacheReadTokens += m.cacheReadTokens;
      acc.outputTokens += m.outputTokens;
      acc.thinkingTokens += m.thinkingTokens;
      acc.responseTokens += m.responseTokens;
      acc.costUsd += m.costUsd;
      acc.savedCostUsd += m.savedCostUsd;
      acc.calls += m.calls;
      return acc;
    },
    {
      totalTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      responseTokens: 0,
      costUsd: 0,
      savedCostUsd: 0,
      calls: 0,
    }
  );
  const base14dPrompt = base14dFullTotals.inputTokens + base14dFullTotals.cacheReadTokens;
  const base14dCacheHit =
    base14dPrompt > 0 ? +((base14dFullTotals.cacheReadTokens / base14dPrompt) * 100).toFixed(1) : 0;

  const scaleAccountTotals = (factor) => {
    const totalTokens = Math.round(base14dFullTotals.totalTokens * factor);
    const inputTokens = Math.round(base14dFullTotals.inputTokens * factor);
    const cacheReadTokens = Math.round(base14dFullTotals.cacheReadTokens * factor);
    const outputTokens = Math.max(0, totalTokens - inputTokens - cacheReadTokens);
    const thinkingTokens = Math.round(outputTokens * 0.42);
    const responseTokens = Math.max(0, outputTokens - thinkingTokens);
    return {
      totalTokens,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      costUsd: +(base14dFullTotals.costUsd * factor).toFixed(2),
      savedCostUsd: +(base14dFullTotals.savedCostUsd * factor).toFixed(2),
      calls: Math.max(1, Math.round(base14dFullTotals.calls * factor)),
      cacheHitPct: base14dCacheHit,
    };
  };

  const mockPresets = {
    cycle: { label: t('cons.rangeCycle'), account: scaleAccountTotals(rangeScaleByKey.cycle) },
    today: { label: t('cons.rangeToday'), account: scaleAccountTotals(rangeScaleByKey.today) },
    '24h': { label: t('cons.range24h'), account: scaleAccountTotals(rangeScaleByKey['24h']) },
    '7d': { label: t('cons.range7d'), account: scaleAccountTotals(rangeScaleByKey['7d']) },
    '14d': { label: t('cons.range14d'), account: scaleAccountTotals(1.0) },
    '30d': { label: t('cons.range30d'), account: scaleAccountTotals(rangeScaleByKey['30d']) },
    all: { label: t('cons.rangeAll'), account: scaleAccountTotals(rangeScaleByKey.all) },
  };
  mockPresets[previewRangeKey] = {
    label: t(rangeLabelKeyMap[previewRangeKey] || 'cons.range14d'),
    account: { ...mockAcctTotals },
  };

  const buildExactBreakdownRows = (specs) => {
    const wSum = specs.reduce((s, sp) => s + sp.weight, 0) || 1;
    let remTok = mockAcctTotals.totalTokens;
    let remIn = mockAcctTotals.inputTokens;
    let remCache = mockAcctTotals.cacheReadTokens;
    let remThink = mockAcctTotals.thinkingTokens;
    let remResp = mockAcctTotals.responseTokens;
    let remCost = mockAcctTotals.costUsd;
    let remCalls = mockAcctTotals.calls;
    return specs.map((sp, idx) => {
      const isLast = idx === specs.length - 1;
      const ratio = sp.weight / wSum;
      const totalTokens = isLast ? remTok : Math.round(mockAcctTotals.totalTokens * ratio);
      const inputTokens = isLast ? remIn : Math.round(mockAcctTotals.inputTokens * ratio);
      const cacheReadTokens = isLast ? remCache : Math.round(mockAcctTotals.cacheReadTokens * ratio);
      const thinkingTokens = isLast ? remThink : Math.round(mockAcctTotals.thinkingTokens * ratio);
      const responseTokens = isLast ? remResp : Math.round(mockAcctTotals.responseTokens * ratio);
      const outputTokens = Math.max(0, totalTokens - inputTokens - cacheReadTokens);
      const costUsd = isLast ? +remCost.toFixed(2) : +(mockAcctTotals.costUsd * ratio).toFixed(2);
      const calls = isLast ? Math.max(1, remCalls) : Math.max(1, Math.round(mockAcctTotals.calls * ratio));
      remTok -= totalTokens;
      remIn -= inputTokens;
      remCache -= cacheReadTokens;
      remThink -= thinkingTokens;
      remResp -= responseTokens;
      remCost -= costUsd;
      remCalls -= calls;
      const pTok = inputTokens + cacheReadTokens;
      const cacheHitPct = pTok > 0 ? +((cacheReadTokens / pTok) * 100).toFixed(1) : 0;
      const { weight: _w, modelWeights, ...meta } = sp;
      return {
        ...meta,
        totalTokens,
        inputTokens,
        cacheReadTokens,
        thinkingTokens,
        responseTokens,
        outputTokens,
        costUsd,
        calls,
        cacheHitPct,
        unpricedCalls: 0,
        models: buildBucketModels(totalTokens, calls, modelWeights),
      };
    });
  };

  // Real Pareto workspace concentration: main repo dominates (~63%), secondary active repos tail off sharply
  const allWorkspaceSpecs = [
    {
      weight: 62.8,
      workspaceKey: 'ws-usage-monitor',
      label: 'antigravity-usage-monitor',
      workspacePath: 'f:/projects/antigravity-usage-monitor',
      sessionCount: Math.max(2, Math.round(42 * activeRangeScale)),
      latestCascadeId: 'mock-conv-1',
      canJump: false,
      lastActiveMs: anchorMinMs - 12 * 60000,
      modelWeights: [
        { model: pickConsModel(0), weight: 0.68 },
        { model: pickConsModel(1), weight: 0.24 },
        { model: pickConsModel(2), weight: 0.08 },
      ],
    },
    {
      weight: 21.4,
      workspaceKey: 'ws-api-gateway',
      label: 'cloud-api-gateway',
      workspacePath: 'f:/projects/cloud-api-gateway',
      sessionCount: Math.max(1, Math.round(16 * activeRangeScale)),
      latestCascadeId: 'mock-conv-2',
      canJump: false,
      lastActiveMs: anchorMinMs - 95 * 60000,
      modelWeights: [
        { model: pickConsModel(0), weight: 0.56 },
        { model: pickConsModel(1), weight: 0.34 },
        { model: pickConsModel(3), weight: 0.1 },
      ],
    },
    {
      weight: 8.6,
      workspaceKey: 'ws-design-system',
      label: 'ui-design-tokens',
      workspacePath: 'f:/projects/ui-design-tokens',
      sessionCount: Math.max(1, Math.round(9 * activeRangeScale)),
      latestCascadeId: 'mock-conv-3',
      canJump: false,
      lastActiveMs: anchorMinMs - 4 * mockHourMs,
      modelWeights: [
        { model: pickConsModel(1), weight: 0.52 },
        { model: pickConsModel(2), weight: 0.32 },
        { model: pickConsModel(4), weight: 0.16 },
      ],
    },
    {
      weight: 3.9,
      workspaceKey: 'ws-agent-runtime',
      label: 'agent-sandbox-runtime',
      workspacePath: 'f:/projects/agent-sandbox-runtime',
      sessionCount: Math.max(1, Math.round(5 * activeRangeScale)),
      latestCascadeId: 'mock-conv-4',
      canJump: false,
      lastActiveMs: anchorMinMs - 9 * mockHourMs,
      modelWeights: [
        { model: pickConsModel(0), weight: 0.58 },
        { model: pickConsModel(4), weight: 0.42 },
      ],
    },
    {
      weight: 2.1,
      workspaceKey: 'ws-data-pipeline',
      label: 'telemetry-etl-worker',
      workspacePath: 'f:/projects/telemetry-etl-worker',
      sessionCount: Math.max(1, Math.round(4 * activeRangeScale)),
      latestCascadeId: 'mock-conv-5',
      canJump: false,
      lastActiveMs: anchorMinMs - mockDayMs,
      modelWeights: [
        { model: pickConsModel(2), weight: 0.62 },
        { model: pickConsModel(3), weight: 0.38 },
      ],
    },
    {
      weight: 1.2,
      workspaceKey: 'ws-docs-portal',
      label: 'developer-docs-site',
      workspacePath: 'f:/projects/developer-docs-site',
      sessionCount: Math.max(1, Math.round(3 * activeRangeScale)),
      latestCascadeId: 'mock-conv-6',
      canJump: false,
      lastActiveMs: anchorMinMs - 2 * mockDayMs,
      modelWeights: [
        { model: pickConsModel(2), weight: 0.68 },
        { model: pickConsModel(3), weight: 0.32 },
      ],
    },
  ];
  const mockTopWorkspaces = buildExactBreakdownRows(
    isHourlyPreviewRange ? allWorkspaceSpecs.slice(0, 3) : allWorkspaceSpecs
  );

  // Exact backend USAGE_SOURCE_LABELS (`Antigravity App`, `Antigravity IDE`, `Antigravity CLI`)
  const mockSourcesBreakdown = buildExactBreakdownRows([
    {
      weight: 68.4,
      name: 'Antigravity App',
      modelWeights: [
        { model: pickConsModel(0), weight: 0.66 },
        { model: pickConsModel(1), weight: 0.22 },
        { model: pickConsModel(2), weight: 0.08 },
        { model: pickConsModel(3), weight: 0.04 },
      ],
    },
    {
      weight: 29.2,
      name: 'Antigravity IDE',
      modelWeights: [
        { model: pickConsModel(0), weight: 0.54 },
        { model: pickConsModel(1), weight: 0.28 },
        { model: pickConsModel(4), weight: 0.11 },
        { model: pickConsModel(3), weight: 0.07 },
      ],
    },
    {
      weight: 2.4,
      name: 'Antigravity CLI',
      modelWeights: [
        { model: pickConsModel(2), weight: 0.52 },
        { model: pickConsModel(3), weight: 0.34 },
        { model: pickConsModel(0), weight: 0.14 },
      ],
    },
  ]);

  const scaleConvRow = (base, modelWeights) => {
    const totalTokens = Math.max(2000, Math.round(base.totalTokens * activeRangeScale));
    const inputTokens = Math.max(400, Math.round(base.inputTokens * activeRangeScale));
    const cacheReadTokens = Math.max(0, Math.round(base.cacheReadTokens * activeRangeScale));
    const outputTokens = Math.max(200, totalTokens - inputTokens - cacheReadTokens);
    const thinkingTokens = Math.round(outputTokens * 0.42);
    const responseTokens = Math.max(0, outputTokens - thinkingTokens);
    const calls = Math.max(1, Math.round(base.calls * activeRangeScale));
    return {
      ...base,
      totalTokens,
      inputTokens,
      cacheReadTokens,
      thinkingTokens,
      responseTokens,
      outputTokens,
      costUsd: +(base.costUsd * activeRangeScale).toFixed(2),
      calls,
      models: buildBucketModels(totalTokens, calls, modelWeights),
    };
  };

  // Real long-lived agent sessions: top thread reaches hundreds of millions of cached tokens, steep tail decay
  const allTopConversations = [
    scaleConvRow(
      {
        cascadeId: 'mock-conv-1',
        title: sessionTitle,
        totalTokens: 438_000_000,
        inputTokens: 12_260_000,
        cacheReadTokens: 423_080_000,
        costUsd: 146.8,
        calls: 1720,
        cacheHitPct: 97.2,
        unpricedCalls: 0,
        lastActiveMs: anchorMinMs - 10 * 60000,
        sourceName: 'Antigravity App',
        canJump: false,
      },
      [
        { model: pickConsModel(0), weight: 0.78 },
        { model: pickConsModel(1), weight: 0.22 },
      ]
    ),
    scaleConvRow(
      {
        cascadeId: 'mock-conv-2',
        title: isZhLocale ? '网关鉴权和重试策略排查' : 'API Gateway Auth & Retry Audit',
        totalTokens: 286_000_000,
        inputTokens: 9_840_000,
        cacheReadTokens: 274_320_000,
        costUsd: 102.4,
        calls: 1140,
        cacheHitPct: 96.5,
        unpricedCalls: 0,
        lastActiveMs: anchorMinMs - 75 * 60000,
        sourceName: 'Antigravity IDE',
        canJump: false,
      },
      [
        { model: pickConsModel(0), weight: 0.62 },
        { model: pickConsModel(1), weight: 0.38 },
      ]
    ),
    scaleConvRow(
      {
        cascadeId: 'mock-conv-3',
        title: isZhLocale ? 'SQLite FTS5 索引构建和查询优化' : 'SQLite FTS5 Index & Query Tuning',
        totalTokens: 148_000_000,
        inputTokens: 6_620_000,
        cacheReadTokens: 140_340_000,
        costUsd: 64.2,
        calls: 612,
        cacheHitPct: 95.5,
        unpricedCalls: 0,
        lastActiveMs: anchorMinMs - 3 * mockHourMs,
        sourceName: 'Antigravity App',
        canJump: false,
      },
      [
        { model: pickConsModel(1), weight: 0.68 },
        { model: pickConsModel(2), weight: 0.32 },
      ]
    ),
    scaleConvRow(
      {
        cascadeId: 'mock-conv-4',
        title: isZhLocale ? '悬浮窗窄侧边栏自适应布局调整' : 'Narrow Sidebar Capsule Responsive Fix',
        totalTokens: 82_400_000,
        inputTokens: 3_180_000,
        cacheReadTokens: 78_640_000,
        costUsd: 29.8,
        calls: 342,
        cacheHitPct: 96.1,
        unpricedCalls: 0,
        lastActiveMs: anchorMinMs - 7 * mockHourMs,
        sourceName: 'Antigravity App',
        canJump: false,
      },
      [
        { model: pickConsModel(0), weight: 0.72 },
        { model: pickConsModel(3), weight: 0.28 },
      ]
    ),
    scaleConvRow(
      {
        cascadeId: 'mock-conv-5',
        title: isZhLocale ? '多账号配额预占状态机边界测试' : 'Quota Reservation State Machine Tests',
        totalTokens: 39_600_000,
        inputTokens: 2_120_000,
        cacheReadTokens: 37_140_000,
        costUsd: 16.4,
        calls: 178,
        cacheHitPct: 94.6,
        unpricedCalls: 0,
        lastActiveMs: anchorMinMs - mockDayMs,
        sourceName: 'Antigravity IDE',
        canJump: false,
      },
      [
        { model: pickConsModel(4), weight: 0.58 },
        { model: pickConsModel(2), weight: 0.42 },
      ]
    ),
    scaleConvRow(
      {
        cascadeId: 'mock-conv-6',
        title: isZhLocale ? '多语种词典对齐和发版脚本检查' : 'Locale Sync & Release Packaging Audit',
        totalTokens: 18_200_000,
        inputTokens: 1_160_000,
        cacheReadTokens: 16_860_000,
        costUsd: 6.1,
        calls: 94,
        cacheHitPct: 93.6,
        unpricedCalls: 0,
        lastActiveMs: anchorMinMs - 2 * mockDayMs,
        sourceName: 'Antigravity CLI',
        canJump: false,
      },
      [
        { model: pickConsModel(2), weight: 0.56 },
        { model: pickConsModel(3), weight: 0.44 },
      ]
    ),
  ];
  const mockTopConversations = isHourlyPreviewRange
    ? allTopConversations.slice(0, 3)
    : allTopConversations;

  const mockSafetyMonitor = {
    scannedAtMs: anchorMinMs,
    sourceCount: 3,
    retentionDays: 7,
    lastHeavyEventAtMs: anchorMinMs - 3 * mockHourMs,
    lastFallbackAtMs: 0,
    last429AtMs: anchorMinMs - 14 * mockHourMs,
    alerts: {
      has429Fallback: false,
      hasHeavyBurst: true,
      nearFlashLiteLimit: false,
    },
    window5h: {
      flashLiteCalls: 6,
      heavyCalls: 0,
      totalStreamGen: 264,
      hiddenStreamGen: 6,
      estInputTokensLower: 18400,
      estInputTokensUpper: 25600,
      blockedMs: 1420,
      rateLimit429Count: 0,
      fallbackCount: 0,
    },
    window24h: {
      flashLiteCalls: 14,
      heavyCalls: 1,
      totalStreamGen: 512,
      hiddenStreamGen: 15,
      estInputTokensLower: 46000,
      estInputTokensUpper: 64200,
      blockedMs: 4860,
      rateLimit429Count: 0,
      fallbackCount: 0,
    },
    window7d: {
      flashLiteCalls: 78,
      heavyCalls: 4,
      totalStreamGen: 3120,
      hiddenStreamGen: 82,
      estInputTokensLower: 248000,
      estInputTokensUpper: 342000,
      blockedMs: 21400,
      rateLimit429Count: 1,
      fallbackCount: 0,
    },
  };

  const activeSafetyBase = isHourlyPreviewRange ? mockSafetyMonitor.window24h : mockSafetyMonitor.window7d;

  const mockConsumption = {
    revision: 1,
    monthlyYear: new Date(anchorMinMs).getFullYear(),
    selectedRange: {
      key: previewRangeKey,
      pool: previewRangeKey === 'cycle' ? previewCyclePool || 'all' : 'all',
      label: t(rangeLabelKeyMap[previewRangeKey] || 'cons.range14d'),
      startMs: mockConsStartMs,
      endMs: mockConsEndMs,
    },
    account: { ...mockAcctTotals },
    presets: mockPresets,
    trendSeries: mockTrendSeries,
    topWorkspaces: mockTopWorkspaces,
    topConversations: mockTopConversations,
    sourcesBreakdown: mockSourcesBreakdown,
    modelCongestion: mockModelCongestion,
    monthlySeries: mockMonthlySeries,
    safetyRange: {
      rangeKey: previewRangeKey,
      ...activeSafetyBase,
      retentionDays: 7,
      isRetentionCapped: !isHourlyPreviewRange && previewDayCount > 7,
    },
  };

  return {
    settings: mergedSettings,
    modelBreakdown: mockConsModels,
    consumption: mockConsumption,
    safetyMonitor: mockSafetyMonitor,
    account: {
      tierId: 'g1-ultra-lite-tier',
      tierName: 'Google AI Ultra',
      tierMultiplier: '5x',
      planName: '5x',
      aiCredits: 0,
    },
    quotas: {
      meta: {
        hasOfficialData: true,
        isStale: false,
        refreshFailed: false,
      },
      activePool: {
        family: 'Gemini',
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        usedPct: 36,
        remainingPct: 64,
        resetTime: reset5hIso,
        weeklyUsedPct: 48,
        weeklyRemainingPct: 52,
        weeklyResetTime: resetWkIso,
      },
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          family: 'Gemini',
          usedPct: 36,
          remainingPct: 64,
          reservedPct: 1.0,
          reservedLeaseCount: 1,
          safetyReviewUsedPct: 1.4,
          resetTime: reset5hIso,
          weeklyUsedPct: 48,
          weeklyRemainingPct: 52,
          weeklyReservedPct: 0.5,
          weeklyReservedLeaseCount: 1,
          weeklyResetTime: resetWkIso,
          cycle5h: { tokens: 1754800, costUsd: 1.28, calls: 24 },
          cycleWeekly: { tokens: 14200000, costUsd: 11.4, calls: 186 },
          rateEstimate: {
            rate5hPctPerUsd: 27.3,
            eqFull5hUsd: 3.66,
            eqFull5hTokens: 4870000,
            rateWeeklyPctPerUsd: 4.21,
            eqFullWeeklyUsd: 23.8,
            eqFullWeeklyTokens: 29600000,
            samples5h: 18,
            samplesWeekly: 92,
            models: [
              {
                model: 'Gemini 4 Carbon (High)',
                multiplier: 1.0,
                rate5hPctPerUsd: 27.3,
                eqFull5hUsd: 3.66,
                eqFull5hTokens: 4870000,
                eqFullWeeklyUsd: 23.8,
                eqFullWeeklyTokens: 29600000,
                samples: 18,
              },
            ],
          },
        },
        ...(includeArgonPool
          ? [
              {
                poolKey: 'Argon',
                poolLabel: 'Gemini 4 Argon',
                family: 'Argon',
                has5h: false,
                hasWeekly: true,
                weeklyUsedPct: 58,
                weeklyRemainingPct: 42,
                weeklyResetTime: resetWkIso,
                cycleWeekly: { tokens: 4200000, costUsd: 6.4, calls: 48 },
              },
            ]
          : []),
        {
          poolKey: 'Claude & GPT',
          poolLabel: 'Claude & GPT',
          family: 'Claude & GPT',
          usedPct: 68,
          remainingPct: 32,
          resetTime: resetClaude5hIso,
          weeklyUsedPct: 41,
          weeklyRemainingPct: 59,
          weeklyResetTime: resetWkIso,
          cycle5h: { tokens: 620000, costUsd: 2.15, calls: 11 },
          cycleWeekly: { tokens: 5800000, costUsd: 18.6, calls: 92 },
          rateEstimate: {
            rate5hPctPerUsd: 31.6,
            eqFull5hUsd: 3.16,
            eqFull5hTokens: 912000,
            rateWeeklyPctPerUsd: 2.2,
            eqFullWeeklyUsd: 45.4,
            eqFullWeeklyTokens: 14100000,
            samples5h: 11,
            samplesWeekly: 64,
            models: [
              {
                model: 'Claude Sonnet 4.6',
                multiplier: 1.5,
                rate5hPctPerUsd: 31.6,
                eqFull5hUsd: 3.16,
                eqFull5hTokens: 912000,
                eqFullWeeklyUsd: 45.4,
                eqFullWeeklyTokens: 14100000,
                samples: 11,
              },
            ],
          },
        },
      ],
      weekly: {
        isOfficial: true,
        usedPct: 48,
        remainingPct: 52,
        resetTime: resetWkIso,
        tokens: 20000000,
        costUsd: 30.0,
        calls: 278,
      },
    },
    runningConversations: [
      {
        cascadeId: 'mock-preview-conv',
        title: sessionTitle,
        isCurrentSelected: true,
        isMainRunning: true,
        isRunning: true,
        subagentCount: 1,
        runningSubagentCount: 0,
        latestTokPerSec: 68.4,
        contextUsedPct: 55.8,
        mainActivity: {
          phase: 'generating',
          label: t('live.generating'),
          stepProgress: '#24',
          detail: 'src/auth/tokenRefresh.ts',
          startedAtMs: Date.now() - 8000,
          signature: 'mock-preview:24',
          taskSteps: {
            total: 4,
            done: 2,
            inProgress: 1,
            failed: 0,
            currentTitle: t('settings.mock.taskStep3'),
            items: [
              { title: t('settings.mock.taskStep1'), status: 'done' },
              { title: t('settings.mock.taskStep2'), status: 'done' },
              { title: t('settings.mock.taskStep3'), status: 'in_progress' },
              { title: t('settings.mock.taskStep4'), status: 'pending' },
            ],
          },
        },
        subagents: [
          {
            cascadeId: 'mock-sub-1',
            index: 1,
            agentKind: 'subagent',
            agentOrdinal: 1,
            badgeText: subBadge1,
            shortLabel: `${t('fmt.subAgent')} #1`,
            role: subRole,
            isRunning: false,
            stepCount: 8,
            contextUsedPct: 41.2,
            lastModifiedMs: anchorMinMs - 42_000,
            liveActivity: {
              phase: 'done',
              label: t('live.done'),
              detail: '',
              stepProgress: '',
              startedAtMs: anchorMinMs - 42_000,
              signature: 'mock-sub-1:8',
            },
          },
        ],
      },
    ],
    activeConversation: {
      ...mainAgent,
      cascadeId: 'mock-preview-conv',
      title: sessionTitle,
      hasSubagents: true,
      promptCache: {
        cascadeId: 'mock-preview-conv',
        title: sessionTitle,
        isMainRunning: false,
        hasRunningSubagents: false,
        waitingApproval: false,
        lastTouchMs: Date.now() - 80_000,
        lastStepIsCompaction: false,
        contextTokens: mainContext.totalTokens,
        contextLimitTokens: mainContext.limitTokens,
        contextPct: mainContext.usedPct,
        modelKey: 'MODEL_PLACEHOLDER_M429',
        modelGroupId: 'model:gemini-4-carbon',
        modelFamily: 'Gemini',
        modelLabel: 'Gemini 4 Carbon',
      },
      agents: [mainAgent, subAgent1],
      aggregated,
      recentSteps: mockSteps,
      sparklineSteps: mockSparklineSteps,
    },
  };
}
