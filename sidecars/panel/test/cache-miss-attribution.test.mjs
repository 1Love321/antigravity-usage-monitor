import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CACHE_MISS_MIN_PROMPT_TOKENS,
  CACHE_MISS_MIN_UNCACHED_INPUT_TOKENS,
  annotateStepsWithCacheDiagnosis,
  createCacheAttributionTracker,
  diagnoseStepCacheMiss,
  finalizeCacheMissSummary,
  formatCacheDiagnosisSig,
  mergeCacheMissSummaries,
} from '../backend/metrics/cache-attribution.mjs';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';

import { setI18nLanguage } from '../src/i18n/index.js';
import {
  buildCacheMissSummaryDiagnostic,
  buildStepCacheDiagnostic,
  formatCacheDiagnosisReasonDetail,
  summarizeStepListCacheMisses,
} from '../src/domain/stepDiagnostics.js';
import { StepTableWidget } from '../src/components/widgets/StepTableWidget.js';
import { createStepsSummaryPanel } from '../src/features/steps/StepsSummaryPanel.js';
import { mergeSelectedAgentUnits } from '../src/features/steps/stepsViewModel.js';
import { StepsDetailView } from '../src/views/StepsDetailView.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import {
  getConsumptionRangeCacheEntry,
  invalidateConsumptionCache,
  recordConsumptionSliceToCache,
  resetConsumptionCacheScope,
  trackConsumptionCacheScope,
} from '../src/store/telemetryCache.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';

const CLAUDE_MODEL = Object.freeze({
  rawModel: 'MODEL_CLAUDE_SONNET_4_6',
  modelId: 'claude-sonnet-4-6',
  label: 'Claude Sonnet 4.6',
  baseLabel: 'Claude Sonnet 4.6',
  shortName: 'Sonnet 4.6',
  family: 'Claude',
  pricing: { input: 3.0, cache: 0.3, output: 15.0 },
  isEstimatedPrice: false,
});

const GEMINI_MODEL = Object.freeze({
  rawModel: 'MODEL_GEMINI_2_5_PRO',
  modelId: 'gemini-2.5-pro',
  label: 'Gemini 2.5 Pro',
  baseLabel: 'Gemini 2.5 Pro',
  shortName: 'Gemini 2.5 Pro',
  family: 'Gemini',
  pricing: { input: 1.25, cache: 0.3125, output: 10.0 },
  isEstimatedPrice: false,
});

const UNPRICED_MODEL = Object.freeze({
  rawModel: 'MODEL_UNKNOWN_EXPERIMENTAL',
  modelId: 'unknown-exp',
  label: 'Unknown Exp',
  baseLabel: 'Unknown Exp',
  shortName: 'Unknown Exp',
  family: 'Claude',
  pricing: null,
  isEstimatedPrice: true,
});

function installMockBrowser() {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const prevResizeObs = globalThis.ResizeObserver;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    document,
    innerWidth: 960,
    innerHeight: 720,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.requestAnimationFrame = undefined;
  globalThis.cancelAnimationFrame = undefined;
  globalThis.ResizeObserver = undefined;
  return () => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    globalThis.ResizeObserver = prevResizeObs;
  };
}

function makeTrajStep({
  stepIndex = 1,
  createdAt,
  completedAt,
  model = 'MODEL_PLACEHOLDER_M35',
  apiProvider = 'API_PROVIDER_ANTHROPIC',
  responseModel = 'claude-sonnet-4-6',
  inputTokens = 1000,
  cacheReadTokens = 0,
  outputTokens = 500,
  type = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
}) {
  return {
    type,
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt,
      completedAt: completedAt || createdAt,
      sourceTrajectoryStepInfo: { stepIndex },
      generatorModel: model,
      modelUsage: {
        model,
        apiProvider,
        inputTokens: String(inputTokens),
        cacheReadTokens: String(cacheReadTokens),
        outputTokens: String(outputTokens),
        responseModel,
      },
    },
    ...(type === 'CORTEX_STEP_TYPE_CHECKPOINT'
      ? { checkpoint: { summary: 'Compacted summary' } }
      : { plannerResponse: { modifiedResponse: 'ok' } }),
  };
}

test('diagnoseStepCacheMiss classifies all 5 causes deterministically and enforces priority order', () => {
  const t0 = Date.parse('2026-12-10T10:00:00Z');
  const basePrev = {
    stepIndex: 1,
    createdAtMs: t0,
    totalDurationSec: 10,
    modelKey: CLAUDE_MODEL.rawModel,
    responseModel: CLAUDE_MODEL.modelId,
    inputTokens: 2000,
    cacheReadTokens: 48000, // 96% hit, 50k prompt
    contextBreakdown: {
      systemPromptTokens: 3000,
      systemToolsTokens: 6000,
      mcpToolsTokens: 2000,
      skillsTokens: 1000,
      userRulesTokens: 500,
      checkpointTokens: 0,
    },
  };

  // 1. ttl_expired: idle gap 372s > 300s default Claude TTL
  const ttlStep = {
    stepIndex: 2,
    createdAtMs: t0 + (10 + 372) * 1000,
    modelKey: CLAUDE_MODEL.rawModel,
    responseModel: CLAUDE_MODEL.modelId,
    inputTokens: 52000,
    cacheReadTokens: 0,
    contextBreakdown: { ...basePrev.contextBreakdown },
  };
  const ttlDiag = diagnoseStepCacheMiss({
    prevStep: basePrev,
    currStep: ttlStep,
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: CLAUDE_MODEL,
  });
  assert.ok(ttlDiag);
  assert.equal(ttlDiag.kind, 'ttl_expired');
  assert.equal(ttlDiag.idleGapSec, 372);
  assert.equal(ttlDiag.ttlSec, 300);
  assert.equal(ttlDiag.missedTokens, 50000);
  // (50,000 / 1e6) * (3.0 - 0.3) = 0.05 * 2.7 = $0.135
  assert.equal(ttlDiag.penaltyUsd, 0.135);
  assert.equal(ttlDiag.prevHitPct, 96);

  // 2. compaction: current step or prev step is compaction (even if model & gap also changed -> compaction wins)
  const compactCurr = {
    ...ttlStep,
    isCompactionStep: true,
    modelKey: GEMINI_MODEL.rawModel,
    responseModel: GEMINI_MODEL.modelId,
  };
  const compactDiag = diagnoseStepCacheMiss({
    prevStep: basePrev,
    currStep: compactCurr,
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: GEMINI_MODEL,
  });
  assert.equal(compactDiag?.kind, 'compaction');

  const postCompactStep = {
    stepIndex: 3,
    createdAtMs: t0 + 40 * 1000,
    modelKey: CLAUDE_MODEL.rawModel,
    responseModel: CLAUDE_MODEL.modelId,
    inputTokens: 20000,
    cacheReadTokens: 0,
  };
  const postCompactDiag = diagnoseStepCacheMiss({
    prevStep: { ...basePrev, isCompactionStep: true },
    currStep: postCompactStep,
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: CLAUDE_MODEL,
  });
  assert.equal(postCompactDiag?.kind, 'compaction');
  assert.equal(postCompactDiag?.missedTokens, 20000);

  // Checkpoint shrink detection when checkpointTokens newly appears
  const cpShrinkStep = {
    stepIndex: 3,
    createdAtMs: t0 + 40 * 1000,
    modelKey: CLAUDE_MODEL.rawModel,
    responseModel: CLAUDE_MODEL.modelId,
    inputTokens: 18000,
    cacheReadTokens: 0,
    contextBreakdown: {
      ...basePrev.contextBreakdown,
      checkpointTokens: 1200,
    },
  };
  const cpShrinkDiag = diagnoseStepCacheMiss({
    prevStep: basePrev,
    currStep: cpShrinkStep,
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: CLAUDE_MODEL,
  });
  assert.equal(cpShrinkDiag?.kind, 'compaction');

  // 3. model_switch: beats ttl_expired and prefix_changed
  const switchStep = {
    stepIndex: 2,
    createdAtMs: t0 + 900 * 1000, // also > TTL, but model_switch has higher priority
    modelKey: GEMINI_MODEL.rawModel,
    responseModel: GEMINI_MODEL.modelId,
    inputTokens: 52000,
    cacheReadTokens: 0,
    contextBreakdown: { ...basePrev.contextBreakdown, mcpToolsTokens: 6000 },
  };
  const switchDiag = diagnoseStepCacheMiss({
    prevStep: basePrev,
    currStep: switchStep,
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: GEMINI_MODEL,
  });
  assert.equal(switchDiag?.kind, 'model_switch');
  assert.equal(switchDiag?.fromModel, 'Claude Sonnet 4.6');
  assert.equal(switchDiag?.toModel, 'Gemini 2.5 Pro');
  assert.equal(switchDiag?.missedTokens, 50000);
  // (50,000 / 1e6) * (1.25 - 0.3125) = 0.05 * 0.9375 = 0.046875
  assert.equal(switchDiag?.penaltyUsd, 0.046875);

  // 4. prefix_changed: short idle gap (30s <= 300s), same model, static MCP tools shifted by +900 tokens
  const prefixStep = {
    stepIndex: 2,
    createdAtMs: t0 + (10 + 30) * 1000,
    modelKey: CLAUDE_MODEL.rawModel,
    responseModel: CLAUDE_MODEL.modelId,
    inputTokens: 51000,
    cacheReadTokens: 2000,
    contextBreakdown: {
      ...basePrev.contextBreakdown,
      mcpToolsTokens: 2900,
    },
  };
  const prefixDiag = diagnoseStepCacheMiss({
    prevStep: basePrev,
    currStep: prefixStep,
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: CLAUDE_MODEL,
  });
  assert.equal(prefixDiag?.kind, 'prefix_changed');
  assert.equal(prefixDiag?.changedStaticChannel, 'mcpTools');
  assert.equal(prefixDiag?.staticDeltaTokens, 900);
  assert.equal(prefixDiag?.idleGapSec, 30);
  // unhitPrevPrefix = 50000 - 2000 = 48000; min(51000, 50000, 48000) = 48000
  assert.equal(prefixDiag?.missedTokens, 48000);

  // 5. upstream_miss: short idle gap (25s <= 300s), same model, identical static breakdown, sharp drop
  const upstreamStep = {
    stepIndex: 2,
    createdAtMs: t0 + (10 + 25) * 1000,
    modelKey: CLAUDE_MODEL.rawModel,
    responseModel: CLAUDE_MODEL.modelId,
    inputTokens: 45000,
    cacheReadTokens: 6000,
    contextBreakdown: { ...basePrev.contextBreakdown },
  };
  const upstreamDiag = diagnoseStepCacheMiss({
    prevStep: basePrev,
    currStep: upstreamStep,
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: CLAUDE_MODEL,
  });
  assert.equal(upstreamDiag?.kind, 'upstream_miss');
  assert.equal(upstreamDiag?.idleGapSec, 25);
  assert.equal(upstreamDiag?.missedTokens, 44000); // min(45000, 50000, 50000 - 6000)

  // Custom TTL setting override: extend Claude TTL to 600s -> 372s idle gap is no longer ttl_expired
  const customTtlDiag = diagnoseStepCacheMiss({
    prevStep: basePrev,
    currStep: ttlStep,
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: CLAUDE_MODEL,
    cacheTtlSettings: {
      promptCacheFamilyTtlSec: { Claude: 600, Gemini: 300, GPT: 300, Other: 0 },
      promptCacheModelTtlSec: {},
    },
  });
  assert.equal(customTtlDiag?.kind, 'upstream_miss');
  assert.equal(customTtlDiag?.ttlSec, 600);
});

test('cache attribution excludes cold start, tiny contexts, warm-cache tool bursts, and caps penalty cost safely', () => {
  const t0 = Date.parse('2026-12-10T11:00:00Z');

  // 1. Cold start (first step) is skipped
  const annotatedCold = annotateStepsWithCacheDiagnosis(
    [
      {
        stepIndex: 0,
        createdAtMs: t0,
        modelKey: CLAUDE_MODEL.rawModel,
        inputTokens: 40000,
        cacheReadTokens: 0,
      },
    ],
    () => CLAUDE_MODEL
  );
  assert.equal(annotatedCold.diagnoses[0], null);
  assert.equal(annotatedCold.summary.totalCount, 0);

  // 2. Tiny context (< 4096) & small uncached input (< 2000) excluded
  const prevLarge = {
    stepIndex: 0,
    createdAtMs: t0,
    modelKey: CLAUDE_MODEL.rawModel,
    inputTokens: 1000,
    cacheReadTokens: 30000,
  };
  assert.equal(
    diagnoseStepCacheMiss({
      prevStep: prevLarge,
      currStep: {
        stepIndex: 1,
        createdAtMs: t0 + 400_000,
        modelKey: CLAUDE_MODEL.rawModel,
        inputTokens: CACHE_MISS_MIN_PROMPT_TOKENS - 100,
        cacheReadTokens: 0,
      },
      prevModelInfo: CLAUDE_MODEL,
      currModelInfo: CLAUDE_MODEL,
    }),
    null
  );
  assert.equal(
    diagnoseStepCacheMiss({
      prevStep: prevLarge,
      currStep: {
        stepIndex: 1,
        createdAtMs: t0 + 400_000,
        modelKey: CLAUDE_MODEL.rawModel,
        inputTokens: CACHE_MISS_MIN_UNCACHED_INPUT_TOKENS - 1,
        cacheReadTokens: 5000,
      },
      prevModelInfo: CLAUDE_MODEL,
      currModelInfo: CLAUDE_MODEL,
    }),
    null
  );

  // 3. Warm cache + giant newly appended tool output must NOT trigger false cache-miss penalty:
  // prevPrompt = 30k, currCache = 29.5k (prefix stayed warm!), currInput = 45k new file dump -> hitPct 39.6%,
  // yet unhitPrevPrefix = 30k - 29.5k = 500 < 2000 => excluded!
  assert.equal(
    diagnoseStepCacheMiss({
      prevStep: {
        stepIndex: 1,
        createdAtMs: t0,
        modelKey: CLAUDE_MODEL.rawModel,
        inputTokens: 1000,
        cacheReadTokens: 29000,
      },
      currStep: {
        stepIndex: 2,
        createdAtMs: t0 + 15_000,
        modelKey: CLAUDE_MODEL.rawModel,
        inputTokens: 45000,
        cacheReadTokens: 29500,
      },
      prevModelInfo: CLAUDE_MODEL,
      currModelInfo: CLAUDE_MODEL,
    }),
    null
  );

  // 4. Unpriced / estimated model still classifies cause & missedTokens, with penaltyUsd: null
  const unpricedDiag = diagnoseStepCacheMiss({
    prevStep: prevLarge,
    currStep: {
      stepIndex: 1,
      createdAtMs: t0 + 500_000,
      modelKey: UNPRICED_MODEL.rawModel,
      inputTokens: 32000,
      cacheReadTokens: 0,
    },
    prevModelInfo: UNPRICED_MODEL,
    currModelInfo: UNPRICED_MODEL,
  });
  assert.equal(unpricedDiag?.kind, 'ttl_expired');
  assert.equal(unpricedDiag?.missedTokens, 31000);
  assert.equal(unpricedDiag?.penaltyUsd, null);

  // 5. Penalty cost is strictly bounded by actual input cost and requires input > cache
  const zeroDiscountModel = {
    ...CLAUDE_MODEL,
    pricing: { input: 2.0, cache: 2.0, output: 10.0 },
  };
  const zeroDiscountDiag = diagnoseStepCacheMiss({
    prevStep: prevLarge,
    currStep: {
      stepIndex: 1,
      createdAtMs: t0 + 500_000,
      modelKey: CLAUDE_MODEL.rawModel,
      inputTokens: 32000,
      cacheReadTokens: 0,
    },
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: zeroDiscountModel,
  });
  assert.equal(zeroDiscountDiag?.penaltyUsd, null);

  const boundedDiag = diagnoseStepCacheMiss({
    prevStep: { ...prevLarge, cacheReadTokens: 100_000 },
    currStep: {
      stepIndex: 1,
      createdAtMs: t0 + 500_000,
      modelKey: CLAUDE_MODEL.rawModel,
      inputTokens: 10_000,
      cacheReadTokens: 0,
    },
    prevModelInfo: CLAUDE_MODEL,
    currModelInfo: CLAUDE_MODEL,
  });
  assert.ok(boundedDiag);
  const actualInputCost = (10_000 / 1e6) * CLAUDE_MODEL.pricing.input;
  assert.ok(boundedDiag.penaltyUsd <= actualInputCost);
  assert.equal(boundedDiag.missedTokens, 10_000);

  // 6. Failed attempt step does not reset prevStep state
  const tracker = createCacheAttributionTracker();
  assert.equal(tracker.observeStep(prevLarge, CLAUDE_MODEL), null);
  assert.equal(
    tracker.observeStep(
      {
        stepIndex: 1,
        createdAtMs: t0 + 10_000,
        isFailedAttemptStep: true,
        inputTokens: 0,
        cacheReadTokens: 0,
      },
      CLAUDE_MODEL
    ),
    null
  );
  const afterFailDiag = tracker.observeStep(
    {
      stepIndex: 2,
      createdAtMs: t0 + 400_000,
      modelKey: CLAUDE_MODEL.rawModel,
      inputTokens: 32000,
      cacheReadTokens: 0,
    },
    CLAUDE_MODEL
  );
  assert.equal(afterFailDiag?.kind, 'ttl_expired');
  assert.ok(formatCacheDiagnosisSig(afterFailDiag).startsWith('ttl_expired:31000:'));
});

test('Backend active conversation steps and scope=conversation emit cache diagnosis while global consumption omits cacheMissSummary', async () => {
  const nowMs = Date.parse('2026-12-10T12:00:00Z');
  const cid = '11111111-2222-4333-8444-555555555555';

  // Step 0 is 26h ago (warms cache with 40k prompt)
  // Step 1 is 2h ago (idle gap > 5m -> ttl_expired)
  // Step 2 is 1h59m ago (switches model -> model_switch)
  // Step 3 is 1h58m ago (checkpoint compaction -> compaction)
  const tStep0 = new Date(nowMs - 26 * 3600 * 1000).toISOString();
  const tStep1 = new Date(nowMs - 2 * 3600 * 1000).toISOString();
  const tStep2 = new Date(nowMs - 2 * 3600 * 1000 + 30 * 1000).toISOString();
  const tStep3 = new Date(nowMs - 2 * 3600 * 1000 + 60 * 1000).toISOString();

  const harness = backendHarness({
    clock: () => nowMs,
    trajectories: {
      [cid]: {
        trajectory: {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_USER_INPUT',
              status: 'CORTEX_STEP_STATUS_DONE',
              userInput: { userResponse: 'Investigate cache misses' },
              metadata: { createdAt: tStep0 },
            },
            makeTrajStep({
              stepIndex: 1,
              createdAt: tStep0,
              completedAt: new Date(Date.parse(tStep0) + 4000).toISOString(),
              model: 'MODEL_PLACEHOLDER_M35',
              apiProvider: 'API_PROVIDER_ANTHROPIC',
              responseModel: 'claude-sonnet-4-6',
              inputTokens: 40000,
              cacheReadTokens: 0,
              outputTokens: 600,
            }),
            makeTrajStep({
              stepIndex: 2,
              createdAt: tStep1,
              completedAt: new Date(Date.parse(tStep1) + 4000).toISOString(),
              model: 'MODEL_PLACEHOLDER_M35',
              apiProvider: 'API_PROVIDER_ANTHROPIC',
              responseModel: 'claude-sonnet-4-6',
              inputTokens: 42000,
              cacheReadTokens: 0,
              outputTokens: 500,
            }),
            makeTrajStep({
              stepIndex: 3,
              createdAt: tStep2,
              completedAt: new Date(Date.parse(tStep2) + 4000).toISOString(),
              model: 'MODEL_PLACEHOLDER_M37',
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              responseModel: 'gemini-2.5-pro',
              inputTokens: 43000,
              cacheReadTokens: 0,
              outputTokens: 400,
            }),
            makeTrajStep({
              stepIndex: 4,
              createdAt: tStep3,
              completedAt: new Date(Date.parse(tStep3) + 4000).toISOString(),
              type: 'CORTEX_STEP_TYPE_CHECKPOINT',
              model: 'MODEL_PLACEHOLDER_M37',
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              responseModel: 'gemini-2.5-pro',
              inputTokens: 20000,
              cacheReadTokens: 0,
              outputTokens: 300,
            }),
          ],
        },
      },
    },
    summaries: {
      [cid]: {
        summary: 'Cache Miss Parity Session',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 5,
        createdTime: tStep0,
        lastModifiedTime: tStep3,
      },
    },
  });

  const queryApi = async (params) => {
    const res = await harness.executeTelemetryAction(params);
    assert.equal(res.status, 200);
    return JSON.parse(res.body);
  };

  // Full telemetry payload for range=24h
  const fullPayload = await queryApi({ range: '24h', conversationId: cid });
  const activeConv = fullPayload.activeConversation;
  assert.ok(activeConv);
  assert.equal(activeConv.cacheMissSummary.totalCount, 3);
  assert.ok(activeConv.cacheMissSummary.totalPenaltyUsd > 0);
  const kindsActive = activeConv.cacheMissSummary.byReason.map((r) => r.kind).sort();
  assert.deepEqual(kindsActive, ['compaction', 'model_switch', 'ttl_expired']);

  // Steps have cacheDiagnosis + cacheDiagnosisSig attached
  const diagSteps = (activeConv.recentSteps || []).filter((st) => st.cacheDiagnosis);
  assert.equal(diagSteps.length, 3);
  assert.ok(diagSteps.every((st) => typeof st.cacheDiagnosisSig === 'string' && st.cacheDiagnosisSig.length > 0));

  // Display step projection preserves cacheDiagnosis & cacheDiagnosisSig
  const displayPayload = await queryApi({
    range: '24h',
    conversationId: cid,
    stepDetails: 'display',
  });
  const displayDiagSteps = (displayPayload.activeConversation?.recentSteps || []).filter(
    (st) => st.cacheDiagnosis
  );
  assert.equal(displayDiagSteps.length, 3);
  assert.equal(displayDiagSteps[0].cacheDiagnosisSig, diagSteps[0].cacheDiagnosisSig);

  // Fast scope=conversation preserves activeConversation.cacheMissSummary and step cacheDiagnosis
  const fastConvPayload = await queryApi({
    scope: 'conversation',
    conversationId: cid,
  });
  assert.deepEqual(fastConvPayload.activeConversation.cacheMissSummary, activeConv.cacheMissSummary);
  const fastConvDiagSteps = (fastConvPayload.activeConversation?.recentSteps || []).filter(
    (st) => st.cacheDiagnosis
  );
  assert.equal(fastConvDiagSteps.length, 3);

  // Global consumption endpoints NEVER emit consumption.cacheMissSummary
  assert.equal('cacheMissSummary' in fullPayload.consumption, false);
  const fastConsumptionPayload = await queryApi({
    scope: 'consumption',
    range: '24h',
    conversationId: cid,
  });
  assert.equal('cacheMissSummary' in fastConsumptionPayload.consumption, false);

  const presetsPayload = await queryApi({
    scope: 'consumption-presets',
    range: '24h',
    conversationId: cid,
  });
  assert.equal('cacheMissSummary' in presetsPayload.ranges['24h'], false);
  assert.equal('cacheMissSummary' in presetsPayload.ranges.all, false);

  // Helper mergeCacheMissSummaries combines agent summaries accurately
  const mergedSum = mergeCacheMissSummaries([activeConv.cacheMissSummary, activeConv.cacheMissSummary]);
  assert.equal(mergedSum.totalCount, 6);
  assert.equal(mergedSum.totalMissedTokens, activeConv.cacheMissSummary.totalMissedTokens * 2);
  assert.equal(finalizeCacheMissSummary(null).totalCount, 0);
});

test('telemetryReconcile and telemetryCache detect activeConversation cache diagnosis diffs without storing global consumption cacheMissSummary', () => {
  const baseSummary = {
    totalCount: 2,
    totalPenaltyUsd: 0.42,
    totalMissedTokens: 80000,
    byReason: [
      { kind: 'ttl_expired', count: 1, penaltyUsd: 0.3, missedTokens: 55000, sharePct: 71.4 },
      { kind: 'model_switch', count: 1, penaltyUsd: 0.12, missedTokens: 25000, sharePct: 28.6 },
    ],
  };
  const basePayload = {
    settings: {
      promptCacheFamilyTtlSec: { Claude: 300, Gemini: 300, GPT: 300, Other: 0 },
      promptCacheModelTtlSec: {},
    },
    activeConversation: {
      cascadeId: 'conv-1',
      stepCount: 2,
      cacheMissSummary: baseSummary,
      aggregated: {
        cacheMissSummary: baseSummary,
      },
      recentSteps: [
        { stepIndex: 1, cacheHitPct: 4.5, cacheDiagnosisSig: 'ttl_expired:55000:0.3:420:300::::' },
      ],
      agents: [
        {
          agentId: 'main',
          cacheMissSummary: baseSummary,
          recentSteps: [
            { stepIndex: 1, cacheHitPct: 4.5, cacheDiagnosisSig: 'ttl_expired:55000:0.3:420:300::::' },
          ],
        },
      ],
    },
    consumption: {
      revision: 7,
      selectedRange: { key: '24h', label: '24h', startMs: 1000, endMs: 2000 },
      account: { totalTokens: 100000, costUsd: 1.5, savedCostUsd: 0.8 },
      session: { totalTokens: 50000, costUsd: 0.5 },
      trendSeries: [],
      sourcesBreakdown: [],
      topConversations: [],
      topWorkspaces: [],
    },
    modelBreakdown: [],
  };

  // Identical clone -> equivalent
  const clone = structuredClone(basePayload);
  assert.equal(isEquivalentTelemetry(basePayload, clone), true);

  // Change activeConversation.cacheMissSummary -> NOT equivalent
  const diffActive = structuredClone(basePayload);
  diffActive.activeConversation.cacheMissSummary.totalPenaltyUsd = 0.99;
  assert.equal(isEquivalentTelemetry(basePayload, diffActive), false);

  // Change activeConversation.aggregated.cacheMissSummary -> NOT equivalent
  const diffAgg = structuredClone(basePayload);
  diffAgg.activeConversation.aggregated.cacheMissSummary.totalCount = 3;
  assert.equal(isEquivalentTelemetry(basePayload, diffAgg), false);

  // Change agent cacheMissSummary -> NOT equivalent
  const diffAgent = structuredClone(basePayload);
  diffAgent.activeConversation.agents[0].cacheMissSummary.totalMissedTokens = 90000;
  assert.equal(isEquivalentTelemetry(basePayload, diffAgent), false);

  // Change step cacheDiagnosisSig -> NOT equivalent
  const diffStep = structuredClone(basePayload);
  diffStep.activeConversation.recentSteps[0].cacheDiagnosisSig = 'upstream_miss:55000:0.3:20:300::::';
  assert.equal(isEquivalentTelemetry(basePayload, diffStep), false);

  // Change promptCacheFamilyTtlSec -> NOT equivalent and triggers conversation cache scope invalidation
  const diffTtl = structuredClone(basePayload);
  diffTtl.settings.promptCacheFamilyTtlSec.Claude = 600;
  assert.equal(isEquivalentTelemetry(basePayload, diffTtl), false);

  resetConsumptionCacheScope();
  assert.equal(trackConsumptionCacheScope(basePayload), false);
  assert.equal(trackConsumptionCacheScope(diffTtl), true);
  resetConsumptionCacheScope();

  // Consumption cache entry does NOT store cacheMissSummary
  invalidateConsumptionCache();
  recordConsumptionSliceToCache(basePayload.consumption, basePayload.modelBreakdown, {
    customStartMs: 0,
    customEndMs: 0,
    usageRevision: 7,
    conversationId: 'conv-1',
  });
  const cached = getConsumptionRangeCacheEntry('24h');
  assert.ok(cached);
  assert.equal('cacheMissSummary' in cached, false);
  invalidateConsumptionCache();
});

test('Frontend StepTableWidget, StepsSummaryPanel, and StepsDetailView render cache miss diagnostics and multi-currency costs', async () => {
  const restoreBrowser = installMockBrowser();
  const prevTelemetryState = telemetryStore.getState();
  const prevUiState = uiStore.getState();
  let stepsDetailView = null;

  try {
    setI18nLanguage('zh-CN');
    const currencyOpts = {
      displayCurrency: 'CNY',
      locale: 'zh-CN',
      fxStatus: { source: 'live', date: '2026-12-10', rates: { CNY: 7.2 }, fetchedAtMs: 12345 },
    };

    const sampleSteps = [
      {
        stepIndex: 2,
        createdAtMs: Date.parse('2026-12-10T10:06:22Z'),
        modelKey: CLAUDE_MODEL.rawModel,
        modelShort: 'Sonnet 4.6',
        modelLabel: 'Claude Sonnet 4.6',
        inputTokens: 52000,
        cacheReadTokens: 0,
        outputTokens: 600,
        contextTokens: 52600,
        cacheHitPct: 0,
        costUsd: 0.165,
        cacheDiagnosis: {
          kind: 'ttl_expired',
          idleGapSec: 372,
          ttlSec: 300,
          missedTokens: 50000,
          penaltyUsd: 0.135,
          prevHitPct: 96,
        },
        cacheDiagnosisSig: 'ttl_expired:50000:0.135:372:300::::',
      },
      {
        stepIndex: 1,
        createdAtMs: Date.parse('2026-12-10T10:00:00Z'),
        modelKey: CLAUDE_MODEL.rawModel,
        modelShort: 'Sonnet 4.6',
        modelLabel: 'Claude Sonnet 4.6',
        inputTokens: 2000,
        cacheReadTokens: 48000,
        outputTokens: 500,
        contextTokens: 50500,
        cacheHitPct: 96,
        costUsd: 0.028,
      },
    ];

    // 1. Domain helper formats root cause & multi-currency cost accurately
    const stepDiag = buildStepCacheDiagnostic(sampleSteps[0], currencyOpts);
    assert.ok(stepDiag);
    assert.equal(stepDiag.severity, 'cache-miss');
    assert.match(stepDiag.title, /#2/);
    assert.match(formatCacheDiagnosisReasonDetail(sampleSteps[0].cacheDiagnosis), /6分12秒/);
    assert.match(formatCacheDiagnosisReasonDetail(sampleSteps[0].cacheDiagnosis), /5分钟/);
    assert.ok(stepDiag.rows.some((r) => String(r.value).includes('+$0.14') && String(r.value).includes('¥')));

    // 2. StepTableWidget marks cache cell with .has-cache-diag and opens hover tip on mouseenter
    const tableWidget = StepTableWidget({ standalone: true });
    tableWidget.refs.renderStepTable(
      sampleSteps,
      'conv-ui-1',
      ['step', 'model', 'cache', 'cost'],
      'zh-CN',
      { currencyOpts }
    );
    const cacheCells = tableWidget.refs.stepsTbody.querySelectorAll('td.has-cache-diag');
    assert.equal(cacheCells.length, 1);
    assert.equal(tableWidget.refs.anomalyTipEl.hasAttribute('hidden'), true);
    cacheCells[0].onmouseenter?.({ target: cacheCells[0] });
    assert.equal(tableWidget.refs.anomalyTipEl.hasAttribute('hidden'), false);
    assert.equal(tableWidget.refs.anomalyTipEl.classList.contains('is-cache-miss'), true);
    assert.match(tableWidget.refs.anomalyTipEl.textContent, /6分12秒/);
    assert.match(tableWidget.refs.anomalyTipEl.textContent, /\+\$0\.14/);
    cacheCells[0].onmouseleave?.({});
    assert.equal(tableWidget.refs.anomalyTipEl.hasAttribute('hidden'), true);
    tableWidget.destroy();

    // 3. StepsSummaryPanel folds cache miss tag into the existing anomaly strip (no separate strip row) & merges multi-agent summaries
    const unitSummary = summarizeStepListCacheMisses(sampleSteps);
    assert.equal(unitSummary.totalCount, 1);
    const mergedUnits = mergeSelectedAgentUnits([
      { agentId: 'main', recentSteps: sampleSteps, modelBreakdown: [], cacheMissSummary: unitSummary },
      { agentId: 'sub-1', recentSteps: [], modelBreakdown: [], cacheMissSummary: unitSummary },
    ]);
    assert.equal(mergedUnits.cacheMissSummary.totalCount, 2);

    let shownTipDiag = null;
    const filteredClicks = [];
    const summaryPanel = createStepsSummaryPanel({
      onChange: () => {},
      onFilterSteps: (modelsArg, kindArg) => {
        filteredClicks.push({ models: modelsArg, kind: kindArg });
      },
      showAnomalyTip: (_el, d) => {
        shownTipDiag = d;
      },
      hideAnomalyTip: () => {
        shownTipDiag = null;
      },
      onLayoutChange: () => {},
    });
    // Case A: Cache misses only (0 API anomalies) -> anomaly strip shows compact cache-miss tag without separate strip or fake 0-error meta
    summaryPanel.render({
      steps: sampleSteps,
      isMergedMultiAgents: false,
      models: [],
      activeModelSource: { cacheMissSummary: unitSummary },
      availableModelKeys: new Set(),
      hasMultipleModels: false,
      modelSelectOptions: [],
      modelColorByGroup: new Map(),
      showAgentPrefix: false,
      displaySettings: {},
      locale: 'zh-CN',
      cacheMissSummary: unitSummary,
      currencyOpts,
    });
    assert.equal(summaryPanel.refs.modelsAnomalyStripEl.hasAttribute('hidden'), false);
    assert.equal(summaryPanel.refs.modelsAnomalyStripEl.querySelector('.steps-anomaly-strip-meta')?.hasAttribute('hidden'), true);
    const cacheTagOnly = summaryPanel.refs.modelsAnomalyStripEl.querySelector('.smodel-anomaly-tag.is-cache-miss');
    assert.ok(cacheTagOnly);
    assert.equal(cacheTagOnly.textContent, '缓存未命中1');
    cacheTagOnly.onmouseenter?.();
    assert.ok(shownTipDiag);
    assert.equal(shownTipDiag.severity, 'cache-miss');
    assert.equal(shownTipDiag.title, '缓存未命中归因');
    assert.match(shownTipDiag.sub, /1 次/);
    assert.ok(shownTipDiag.rows.some((r) => String(r.value).includes('¥')));
    assert.ok(buildCacheMissSummaryDiagnostic(unitSummary, currencyOpts));

    // Case B: Both API anomalies and cache misses coexist on the SAME single anomaly strip
    summaryPanel.render({
      steps: sampleSteps,
      isMergedMultiAgents: false,
      models: [
        {
          label: 'Claude Sonnet 4.6',
          shortName: 'Sonnet 4.6',
          calls: 2,
          inputTokens: 54000,
          cacheReadTokens: 48000,
          outputTokens: 1100,
          totalTokens: 103100,
          costUsd: 0.193,
          anomalyCount: 2,
          anomalySteps: 1,
          anomalyByKind: { rate_limit: 2 },
        },
      ],
      activeModelSource: { cacheMissSummary: unitSummary },
      availableModelKeys: new Set(),
      hasMultipleModels: false,
      modelSelectOptions: [],
      modelColorByGroup: new Map(),
      showAgentPrefix: false,
      displaySettings: {},
      locale: 'zh-CN',
      cacheMissSummary: unitSummary,
      currencyOpts,
    });
    assert.equal(summaryPanel.refs.modelsAnomalyStripEl.querySelector('.steps-anomaly-strip-meta')?.hasAttribute('hidden'), false);
    const allStripTags = summaryPanel.refs.modelsAnomalyStripEl.querySelectorAll('.smodel-anomaly-tag');
    assert.equal(allStripTags.length, 2);
    assert.match(allStripTags[0].textContent, /限流2/);
    assert.match(allStripTags[1].textContent, /缓存未命中1/);
    allStripTags[1].dispatchEvent({ type: 'click' });
    assert.deepEqual(filteredClicks, [{ models: ['__all__'], kind: 'cache_miss' }]);
    summaryPanel.destroy();

    // 4. StepsDetailView wires step cache hover, merged anomaly-strip tag, and click-to-filter cache-miss steps end-to-end
    stepsDetailView = StepsDetailView();
    uiStore.setState({
      monitorVisible: true,
      activeView: 'steps',
      stepsSubTab: 'steps',
      selectedAgentScope: 'all',
    });
    telemetryStore.setState({
      telemetry: {
        settings: {
          language: 'zh-CN',
          displayCurrency: 'CNY',
          stepTableColumns: ['step', 'model', 'cache', 'cost'],
        },
        fxStatus: currencyOpts.fxStatus,
        activeConversation: {
          cascadeId: 'cid-steps-detail-cache',
          cacheMissSummary: unitSummary,
          recentSteps: sampleSteps,
          modelBreakdown: [
            {
              label: 'Claude Sonnet 4.6',
              shortName: 'Sonnet 4.6',
              calls: 2,
              inputTokens: 54000,
              cacheReadTokens: 48000,
              outputTokens: 1100,
              thinkingTokens: 0,
              responseTokens: 1100,
              totalTokens: 103100,
              costUsd: 0.193,
              cacheHitPct: 47.1,
            },
          ],
        },
      },
    });

    await Promise.resolve();
    const viewCacheCells = stepsDetailView.el.querySelectorAll('td.has-cache-diag');
    assert.equal(viewCacheCells.length, 1);
    uiStore.setState({ stepsSubTab: 'models' });
    await Promise.resolve();
    assert.equal(stepsDetailView.el.querySelector('.steps-cache-miss-strip'), null);
    const mergedCacheTag = stepsDetailView.el.querySelector('.steps-anomaly-strip .smodel-anomaly-tag.is-cache-miss');
    assert.ok(mergedCacheTag);
    assert.equal(mergedCacheTag.textContent, '缓存未命中1');

    // Clicking the merged cache-miss tag jumps to "steps" view filtered strictly to cache-miss steps
    // (When filter toolbar is OFF, the anomaly filterbar stays visible as the exit banner)
    mergedCacheTag.dispatchEvent({ type: 'click' });
    await Promise.resolve();
    assert.equal(uiStore.getState().stepsSubTab, 'steps');
    assert.equal(stepsDetailView.el.querySelector('.steps-anomaly-filterbar')?.hasAttribute('hidden'), false);
    assert.match(stepsDetailView.el.querySelector('.steps-anomaly-filter-label')?.textContent || '', /缓存未命中/);
    assert.equal(stepsDetailView.el.querySelectorAll('td.has-cache-diag').length, 1);
    assert.equal(stepsDetailView.el.querySelectorAll('tbody tr').length, 1);

    // When filter toolbar is ON, the "缓存异常" quick chip is highlighted directly and the redundant filterbar hides
    telemetryStore.setState({
      telemetry: {
        ...telemetryStore.getState().telemetry,
        settings: {
          ...telemetryStore.getState().telemetry.settings,
          showStepFilterToolbar: true,
        },
      },
    });
    await Promise.resolve();
    assert.equal(stepsDetailView.el.querySelector('.steps-anomaly-filterbar')?.hasAttribute('hidden'), true);
    const activeChip = stepsDetailView.el.querySelector('.steps-quick-chips .seg-btn.is-active');
    assert.equal(activeChip?.getAttribute('data-seg-value'), 'cache_miss');
    assert.match(activeChip?.textContent || '', /缓存异常 1/);
    assert.equal(stepsDetailView.el.querySelectorAll('tbody tr').length, 1);
  } finally {
    stepsDetailView?.destroy?.();
    telemetryStore.setState(prevTelemetryState);
    uiStore.setState(prevUiState);
    await Promise.resolve();
    setI18nLanguage('zh-CN');
    restoreBrowser();
  }
});
