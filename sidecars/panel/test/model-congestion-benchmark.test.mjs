import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import { backendHarness } from './backend-harness.mjs';
import { MEASUREMENT_VERSION } from '../backend/metrics/measurement.mjs';
import {
  CONGESTION_HOUR_TTFT_SAMPLES,
  CONGESTION_MODEL_TTFT_SAMPLES,
  accumulateStepIntoCongestion,
  computeModelHourlyCongestionScore,
  computeReservoirQuantiles,
  computeSortedQuantile,
  createModelCongestionAccumulator,
  createTtftReservoir,
  finalizeModelCongestion,
  pushTtftSample,
} from '../backend/usage/snapshots.mjs';
import {
  DEFAULT_VISIBLE_RADAR_MODELS,
  ModelCongestionCard,
  mergeModelCongestionForDisplay,
  resolveCongestionTier,
} from '../src/components/widgets/ModelCongestionCard.js';
import {
  applyCachedConsumptionSlice,
  isEquivalentTelemetry,
} from '../src/store/telemetryReconcile.js';
import {
  getConsumptionRangeCacheEntry,
  invalidateConsumptionCache,
  makeConsumptionRangeCacheKey,
  recordConsumptionSliceToCache,
} from '../src/store/telemetryCache.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { ConsumptionView } from '../src/views/ConsumptionView.js';

function makeLocalHourMs(year, monthIdx, day, hour, minute = 15) {
  return new Date(year, monthIdx, day, hour, minute, 0, 0).getTime();
}

function makeStep({
  modelKey = 'MODEL_PLACEHOLDER_M429',
  responseModel = 'gemini-4-carbon-high',
  createdAtMs = makeLocalHourMs(2026, 10, 18, 10),
  totalDurationSec = 4.0,
  nativeTtftSec = 1.2,
  nativeStreamSec = 2.5,
  inputTokens = 2000,
  cacheReadTokens = 1000,
  outputTokens = 200,
  thinkingTokens = 80,
  responseTokens = 120,
  isCompactionStep = false,
  isImageGenStep = false,
  isFailedAttemptStep = false,
  isComplete = true,
  measurementVersion = MEASUREMENT_VERSION,
  anomaly = null,
  speedReason = null,
} = {}) {
  const totalTokPerSec =
    isComplete && Number.isFinite(totalDurationSec) && totalDurationSec >= 0.5
      ? outputTokens / totalDurationSec
      : null;
  return {
    modelKey,
    responseModel,
    createdAtMs,
    totalDurationSec,
    nativeTtftSec,
    nativeStreamSec,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    isCompactionStep,
    isImageGenStep,
    isFailedAttemptStep,
    isComplete,
    measurementVersion,
    totalTokPerSec,
    speedSampleEligible:
      totalTokPerSec !== null && outputTokens >= 50 && !isCompactionStep && !isImageGenStep,
    speedReason,
    ...(anomaly ? { anomaly } : {}),
  };
}

test('bounded TTFT reservoir computes exact P50/P90 within cap and stays O(cap) deterministic across 50,000 samples', () => {
  assert.equal(computeSortedQuantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5.5);
  assert.equal(computeSortedQuantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9.1);
  assert.equal(computeSortedQuantile([0.45], 0.5), 0.45);
  assert.equal(computeSortedQuantile([], 0.5), null);

  const exactRes = createTtftReservoir(CONGESTION_MODEL_TTFT_SAMPLES);
  for (let i = 1; i <= 100; i += 1) {
    pushTtftSample(exactRes, i * 0.1);
  }
  const exactQ = computeReservoirQuantiles(exactRes);
  assert.equal(exactQ.count, 100);
  assert.equal(exactRes.samples.length, 100);
  assert.equal(exactQ.p50, 5.05);
  assert.equal(exactQ.p90, 9.01);
  assert.equal(exactQ.avg, 5.05);

  const r1 = createTtftReservoir(CONGESTION_MODEL_TTFT_SAMPLES);
  const r2 = createTtftReservoir(CONGESTION_MODEL_TTFT_SAMPLES);
  const t0 = Date.now();
  for (let i = 0; i < 50_000; i += 1) {
    const val = (i % 1000) * 0.01;
    pushTtftSample(r1, val);
    pushTtftSample(r2, val);
  }
  const elapsedMs = Date.now() - t0;
  assert.equal(r1.samples.length, CONGESTION_MODEL_TTFT_SAMPLES);
  assert.equal(r1.count, 50_000);
  assert.ok(elapsedMs < 250, `50,000 reservoir pushes should stay fast, took ${elapsedMs}ms`);

  const q1 = computeReservoirQuantiles(r1);
  const q2 = computeReservoirQuantiles(r2);
  assert.deepEqual(q1, q2);
  assert.ok(Math.abs(q1.p50 - 5.0) < 0.85, `expected P50 near 5.0s, got ${q1.p50}`);
  assert.ok(Math.abs(q1.p90 - 9.0) < 0.85, `expected P90 near 9.0s, got ${q1.p90}`);
  assert.ok(Math.abs(q1.avg - 4.995) < 0.02, `exact running avg must be ~5.0s, got ${q1.avg}`);
});

test('per-model congestion scoring normalizes against each model baseline while enforcing absolute outage and 429 guards', () => {
  // Insufficient calls or zero signal -> null
  assert.equal(
    computeModelHourlyCongestionScore({
      calls: 1,
      ttftSamples: 1,
      p50TtftSec: 1.0,
      p90TtftSec: 1.0,
      baselineTtftSec: 1.0,
      baselineSamples: 10,
    }),
    null
  );
  assert.equal(
    computeModelHourlyCongestionScore({ calls: 5, ttftSamples: 0, severeAnomalyCount: 0, rateLimitCount: 0 }),
    null
  );

  // Fast model (Flash, baseline 0.7s): normal 0.75s is smooth (<25), spike to 3.2s is congested (>=65)
  const flashNormal = computeModelHourlyCongestionScore({
    calls: 10,
    ttftSamples: 10,
    p50TtftSec: 0.75,
    p90TtftSec: 0.9,
    baselineTtftSec: 0.7,
    baselineSamples: 40,
  });
  const flashSpike = computeModelHourlyCongestionScore({
    calls: 10,
    ttftSamples: 10,
    p50TtftSec: 2.8,
    p90TtftSec: 4.1,
    baselineTtftSec: 0.7,
    baselineSamples: 40,
  });
  assert.equal(resolveCongestionTier(flashNormal), 'low');
  assert.ok(flashSpike >= 75, `Flash 4.5x slowdown should be danger (>=75), got ${flashSpike}`);

  // Slow thinking model (Opus, baseline 4.8s): normal 4.9s stays smooth (<25!), spike to 14s/20s is warn/danger
  const opusNormal = computeModelHourlyCongestionScore({
    calls: 8,
    ttftSamples: 8,
    p50TtftSec: 4.9,
    p90TtftSec: 5.8,
    baselineTtftSec: 4.8,
    baselineSamples: 30,
  });
  const opusSlow = computeModelHourlyCongestionScore({
    calls: 8,
    ttftSamples: 8,
    p50TtftSec: 14.0,
    p90TtftSec: 20.0,
    baselineTtftSec: 4.8,
    baselineSamples: 30,
  });
  assert.equal(
    resolveCongestionTier(opusNormal),
    'low',
    `Opus normal 4.9s against 4.8s baseline must stay low, got ${opusNormal}`
  );
  assert.ok(opusSlow >= 65, `Opus 3.4x slowdown should be high congestion, got ${opusSlow}`);

  // Heavy thinking model (baseline 12s): stays smooth (<25) while <18s default TTFT warn threshold
  const heavyNormal = computeModelHourlyCongestionScore({
    calls: 6,
    ttftSamples: 6,
    p50TtftSec: 12.0,
    p90TtftSec: 12.0,
    baselineTtftSec: 12.0,
    baselineSamples: 20,
  });
  assert.equal(
    resolveCongestionTier(heavyNormal),
    'low',
    `12s normal thinking model below default 18s TTFT warn line should stay low, got ${heavyNormal}`
  );

  // Absolute TTFT guard matches default TTFT field colors [18s warn -> 50, 30s danger -> 75]
  const atWarnLine = computeModelHourlyCongestionScore({
    calls: 6,
    ttftSamples: 6,
    p50TtftSec: 18.0,
    p90TtftSec: 18.0,
    baselineTtftSec: 18.0,
    baselineSamples: 20,
  });
  const atDangerLine = computeModelHourlyCongestionScore({
    calls: 6,
    ttftSamples: 6,
    p50TtftSec: 30.0,
    p90TtftSec: 30.0,
    baselineTtftSec: 30.0,
    baselineSamples: 20,
  });
  assert.equal(atWarnLine, 50, '18s default TTFT warn threshold must map exactly to 50 (warn)');
  assert.equal(resolveCongestionTier(atWarnLine), 'warn');
  assert.equal(atDangerLine, 75, '30s default TTFT danger threshold must map exactly to 75 (danger)');
  assert.equal(resolveCongestionTier(atDangerLine), 'danger');

  // 429 rate-limit storm
  const rlStorm = computeModelHourlyCongestionScore({
    calls: 4,
    ttftSamples: 2,
    p50TtftSec: 1.5,
    p90TtftSec: 2.0,
    baselineTtftSec: 1.5,
    baselineSamples: 20,
    rateLimitCount: 3,
    severeAnomalyCount: 3,
  });
  assert.ok(rlStorm >= 85 && rlStorm <= 100, `429 storm should score >=85, got ${rlStorm}`);
});

test('per-model congestion accumulator builds sparse hourly buckets, bounds per-hour reservoir, excludes compaction/image-gen/canceled noise', () => {
  const acc = createModelCongestionAccumulator();
  const flashInfo = {
    label: 'Gemini 3.8 Flash',
    baseLabel: 'Gemini 3.8 Flash',
    shortName: '3.8-flash',
    modelId: 'gemini-3.8-flash',
    family: 'Gemini',
  };
  const opusInfo = {
    label: 'Claude Opus 4.6 (Thinking)',
    baseLabel: 'Claude Opus 4.6 (Thinking)',
    shortName: 'opus-4.6',
    modelId: 'claude-opus-4-6-thinking',
    family: 'Claude',
  };

  // Flash: 6 smooth calls at hour 9 (0.7s, plus 2 user-canceled calls that must NOT raise server congestion)
  for (let i = 0; i < 6; i += 1) {
    const st = makeStep({
      modelKey: 'MODEL_PLACEHOLDER_M320',
      responseModel: 'gemini-3.8-flash',
      createdAtMs: makeLocalHourMs(2026, 10, 18, 9, i),
      totalDurationSec: 2.0,
      nativeTtftSec: 0.7,
      outputTokens: 200,
      anomaly:
        i < 2 ? { count: 1, primaryKind: 'canceled', severity: 'warn', kinds: { canceled: 1 } } : null,
    });
    accumulateStepIntoCongestion(acc, st, flashInfo, st.createdAtMs);
  }
  // Flash: 4 spiked calls at hour 21 (3.4s TTFT)
  for (let i = 0; i < 4; i += 1) {
    const st = makeStep({
      modelKey: 'MODEL_PLACEHOLDER_M320',
      responseModel: 'gemini-3.8-flash',
      createdAtMs: makeLocalHourMs(2026, 10, 18, 21, i),
      totalDurationSec: 5.5,
      nativeTtftSec: 3.4,
      outputTokens: 200,
    });
    accumulateStepIntoCongestion(acc, st, flashInfo, st.createdAtMs);
  }
  // Compaction & image-gen noise must be ignored
  accumulateStepIntoCongestion(
    acc,
    makeStep({
      modelKey: 'MODEL_PLACEHOLDER_M320',
      createdAtMs: makeLocalHourMs(2026, 10, 18, 9, 40),
      nativeTtftSec: 42.0,
      totalDurationSec: 50.0,
      isCompactionStep: true,
      anomaly: { count: 4, primaryKind: 'rate_limit', severity: 'danger', kinds: { rate_limit: 4 } },
    }),
    flashInfo,
    makeLocalHourMs(2026, 10, 18, 9, 40)
  );
  accumulateStepIntoCongestion(
    acc,
    makeStep({
      modelKey: 'MODEL_PLACEHOLDER_M320',
      createdAtMs: makeLocalHourMs(2026, 10, 18, 9, 41),
      nativeTtftSec: 20.0,
      totalDurationSec: 25.0,
      isImageGenStep: true,
    }),
    flashInfo,
    makeLocalHourMs(2026, 10, 18, 9, 41)
  );

  // Opus: 4 normal calls at hour 14 (4.8s TTFT) + 1 failed 429 attempt at hour 21 + 1 normal call at hour 21
  for (let i = 0; i < 4; i += 1) {
    const st = makeStep({
      modelKey: 'MODEL_PLACEHOLDER_M405',
      responseModel: 'claude-opus-4-6-thinking',
      createdAtMs: makeLocalHourMs(2026, 10, 18, 14, i),
      totalDurationSec: 9.0,
      nativeTtftSec: 4.8,
      outputTokens: 300,
    });
    accumulateStepIntoCongestion(acc, st, opusInfo, st.createdAtMs);
  }
  accumulateStepIntoCongestion(
    acc,
    makeStep({
      modelKey: 'MODEL_PLACEHOLDER_M405',
      responseModel: 'claude-opus-4-6-thinking',
      createdAtMs: makeLocalHourMs(2026, 10, 18, 21, 5),
      totalDurationSec: 12.0,
      nativeTtftSec: 7.0,
      outputTokens: 300,
    }),
    opusInfo,
    makeLocalHourMs(2026, 10, 18, 21, 5)
  );
  accumulateStepIntoCongestion(
    acc,
    makeStep({
      modelKey: 'MODEL_PLACEHOLDER_M405',
      responseModel: '',
      createdAtMs: makeLocalHourMs(2026, 10, 18, 21, 8),
      isFailedAttemptStep: true,
      isComplete: false,
      totalDurationSec: null,
      nativeTtftSec: null,
      outputTokens: 0,
      anomaly: { count: 1, primaryKind: 'rate_limit', severity: 'danger', kinds: { rate_limit: 1 } },
    }),
    opusInfo,
    makeLocalHourMs(2026, 10, 18, 21, 8)
  );

  // Verify per-hour reservoir cap stays strictly bounded at CONGESTION_HOUR_TTFT_SAMPLES
  const capAcc = createModelCongestionAccumulator();
  const hr4Ms = makeLocalHourMs(2026, 10, 18, 4, 0);
  for (let i = 0; i < 300; i += 1) {
    accumulateStepIntoCongestion(
      capAcc,
      makeStep({ createdAtMs: hr4Ms + i * 100, nativeTtftSec: 0.8 + (i % 5) * 0.1, totalDurationSec: 3 }),
      flashInfo,
      hr4Ms + i * 100
    );
  }
  assert.equal(
    capAcc.perModel.get('Gemini 3.8 Flash').hourlyBuckets.get(4).ttftReservoir.samples.length,
    CONGESTION_HOUR_TTFT_SAMPLES
  );

  const { modelCongestion } = finalizeModelCongestion(acc);
  assert.equal(modelCongestion.length, 2);

  const flash = modelCongestion.find((m) => m.baseLabel === 'Gemini 3.8 Flash');
  const opus = modelCongestion.find((m) => m.baseLabel === 'Claude Opus 4.6 (Thinking)');
  assert.ok(flash && opus);

  // Sparse hourly buckets: only active hours serialized
  assert.deepEqual(
    flash.hourly.map((h) => h.hour),
    [9, 21]
  );
  assert.equal(flash.calls, 10);
  assert.equal(flash.hourly[0].severeAnomalyCount, 0, 'user canceled must not count as server congestion');
  assert.equal(resolveCongestionTier(flash.hourly[0].congestionScore), 'low');
  assert.ok(
    flash.hourly[1].congestionScore >= 75,
    `Flash hour 21 spike should be danger, got ${flash.hourly[1].congestionScore}`
  );

  assert.deepEqual(
    opus.hourly.map((h) => h.hour),
    [14, 21]
  );
  assert.equal(opus.calls, 6);
  assert.equal(resolveCongestionTier(opus.hourly[0].congestionScore), 'low');
  assert.equal(opus.hourly[1].rateLimitCount, 1);
  assert.ok(
    opus.hourly[1].congestionScore > opus.hourly[0].congestionScore,
    'Opus hour 21 with 429 must score higher than normal hour 14'
  );
});

test('fast-scopes (consumption & consumption-presets), telemetryCache, and telemetryReconcile maintain exact parity with full telemetry', async () => {
  const hr9Iso = new Date(makeLocalHourMs(2026, 10, 18, 9, 10)).toISOString();
  const hr9EndIso = new Date(makeLocalHourMs(2026, 10, 18, 9, 10) + 4000).toISOString();
  const hr9Iso2 = new Date(makeLocalHourMs(2026, 10, 18, 9, 15)).toISOString();
  const hr9EndIso2 = new Date(makeLocalHourMs(2026, 10, 18, 9, 15) + 4000).toISOString();
  const hr20Iso = new Date(makeLocalHourMs(2026, 10, 18, 20, 10)).toISOString();
  const hr20EndIso = new Date(makeLocalHourMs(2026, 10, 18, 20, 10) + 12000).toISOString();
  const hr20Iso2 = new Date(makeLocalHourMs(2026, 10, 18, 20, 12)).toISOString();
  const hr20EndIso2 = new Date(makeLocalHourMs(2026, 10, 18, 20, 12) + 14000).toISOString();
  const clockMs = makeLocalHourMs(2026, 10, 18, 21, 0);
  const cid = 'bbbbbbbb-2222-4222-8222-222222222222';

  const mkRawStep = (idx, startIso, endIso, model, retryInfos = []) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: idx },
      createdAt: startIso,
      finishedGeneratingAt: endIso,
      modelUsage: {
        model,
        inputTokens: '2000',
        cacheReadTokens: '4000',
        outputTokens: '300',
        thinkingOutputTokens: '120',
      },
      ...(retryInfos.length > 0 ? { retryInfos } : {}),
    },
    plannerResponse: { response: 'Done' },
  });

  const rawSteps = [
    mkRawStep(1, hr9Iso, hr9EndIso, 'MODEL_PLACEHOLDER_M429'),
    mkRawStep(2, hr9Iso2, hr9EndIso2, 'MODEL_PLACEHOLDER_M429'),
    mkRawStep(3, hr20Iso, hr20EndIso, 'MODEL_PLACEHOLDER_M405', [
      { error: 'HTTP 429 RESOURCE_EXHAUSTED', retryDelay: '2.0s' },
    ]),
    mkRawStep(4, hr20Iso2, hr20EndIso2, 'MODEL_PLACEHOLDER_M405'),
  ];
  const genMeta = [
    { stepIndices: [1], chatModel: { timeToFirstToken: '1.0s', streamingDuration: '2.0s' } },
    { stepIndices: [2], chatModel: { timeToFirstToken: '1.4s', streamingDuration: '2.0s' } },
    { stepIndices: [3], chatModel: { timeToFirstToken: '6.0s', streamingDuration: '4.0s' } },
    { stepIndices: [4], chatModel: { timeToFirstToken: '8.0s', streamingDuration: '4.0s' } },
  ];

  const harness = backendHarness({
    clock: () => clockMs,
    summaries: {
      [cid]: {
        summary: 'Congestion Session',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 4,
        createdTime: hr9Iso,
        lastModifiedTime: hr20EndIso2,
      },
    },
    trajectories: {
      [cid]: { trajectory: { steps: rawSteps, generatorMetadata: genMeta } },
    },
  });

  const fullPayload = JSON.parse(
    JSON.stringify(await harness.buildTelemetryPayloadInternal(cid, false, { range: 'all' }))
  );
  const fullCong = fullPayload.consumption?.modelCongestion || [];
  assert.equal(fullCong.length, 2);
  assert.equal(fullCong[0].hourly.length, 1);
  assert.equal(fullCong[1].hourly.length, 1);

  const fastConsRes = await harness.executeTelemetryAction({
    conversationId: cid,
    range: 'all',
    scope: 'consumption',
  });
  assert.equal(fastConsRes.status, 200);
  const fastConsPayload = JSON.parse(fastConsRes.body);
  assert.deepEqual(fastConsPayload.consumption.modelCongestion, fullCong);

  const presetsRes = await harness.executeTelemetryAction({
    conversationId: cid,
    scope: 'consumption-presets',
  });
  assert.equal(presetsRes.status, 200);
  const presetsPayload = JSON.parse(presetsRes.body);
  assert.deepEqual(presetsPayload.ranges.all.modelCongestion, fullCong);
  assert.deepEqual(presetsPayload.ranges.today.modelCongestion, fullCong);

  assert.equal(isEquivalentTelemetry(fullPayload, structuredClone(fullPayload)), true);
  const mutated = structuredClone(fullPayload);
  const prevScore = mutated.consumption.modelCongestion[0].hourly[0].congestionScore;
  mutated.consumption.modelCongestion[0].hourly[0].congestionScore = prevScore === 95 ? 42 : 95;
  assert.equal(isEquivalentTelemetry(fullPayload, mutated), false);

  invalidateConsumptionCache();
  recordConsumptionSliceToCache(fullPayload.consumption, fullPayload.modelBreakdown, {
    usageRevision: fullPayload.consumption.revision,
    conversationId: cid,
  });
  const cachedEntry = getConsumptionRangeCacheEntry(makeConsumptionRangeCacheKey('all'));
  assert.deepEqual(cachedEntry.modelCongestion, fullCong);

  const strippedBase = {
    ...fullPayload,
    consumption: {
      ...fullPayload.consumption,
      modelCongestion: [],
    },
  };
  const applied = applyCachedConsumptionSlice(strippedBase, cachedEntry, cachedEntry.revision);
  assert.deepEqual(applied.consumption.modelCongestion, fullCong);
  invalidateConsumptionCache();
});

test('ModelCongestionCard renders per-model 24h strips, display-mode merging, overflow toggle, delegated hover tooltip, and integrates in ConsumptionView', async (t) => {
  const prevLocale = i18nStore.getState().locale;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevTelState = { ...telemetryStore.getState() };
  const prevUiState = { ...uiStore.getState() };

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  let card = null;
  let view = null;
  t.after(() => {
    card?.destroy?.();
    view?.destroy?.();
    setI18nLanguage(prevLocale);
    telemetryStore.setState(prevTelState, { sync: true });
    uiStore.setState(prevUiState, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  setI18nLanguage('zh-CN');

  const mkModel = (label, shortName, calls, baseTtft, hours) => ({
    label,
    baseLabel: label,
    shortName,
    upstreamName: shortName,
    upstreamModels: [shortName],
    modelKey: shortName,
    modelKeys: [shortName],
    calls,
    baselineTtftSec: baseTtft,
    baselineP90TtftSec: +(baseTtft * 1.9).toFixed(2),
    baselineSamples: calls,
    rateLimitCount: hours.reduce((s, h) => s + (h.rateLimitCount || 0), 0),
    severeAnomalyCount: hours.reduce((s, h) => s + (h.severeAnomalyCount || 0), 0),
    hourly: hours,
  });

  const rawModels = [
    mkModel('Claude Opus 4.6 (Thinking)', 'claude-opus-4-6-thinking', 48, 3.6, [
      {
        hour: 9,
        calls: 12,
        ttftSamples: 12,
        p50TtftSec: 3.4,
        p90TtftSec: 4.5,
        avgTtftSec: 3.6,
        avgTps: 46.5,
        speedTokens: 4650,
        speedSeconds: 100,
        rateLimitCount: 0,
        severeAnomalyCount: 0,
        anomalyRatePct: 0,
        congestionScore: 6,
      },
      {
        hour: 21,
        calls: 10,
        ttftSamples: 10,
        p50TtftSec: 12.2,
        p90TtftSec: 19.4,
        avgTtftSec: 13.5,
        avgTps: 31.2,
        speedTokens: 3120,
        speedSeconds: 100,
        rateLimitCount: 3,
        severeAnomalyCount: 3,
        anomalyRatePct: 30,
        congestionScore: 88,
      },
    ]),
    mkModel('Gemini 4 Carbon (High)', 'gemini-4-carbon-high', 36, 1.5, [
      {
        hour: 9,
        calls: 10,
        ttftSamples: 10,
        p50TtftSec: 1.4,
        p90TtftSec: 2.0,
        avgTtftSec: 1.5,
        avgTps: 84.0,
        speedTokens: 8400,
        speedSeconds: 100,
        rateLimitCount: 0,
        severeAnomalyCount: 0,
        anomalyRatePct: 0,
        congestionScore: 0,
      },
    ]),
    mkModel('Gemini 4 Carbon (Low)', 'gemini-4-carbon-low', 24, 1.1, [
      {
        hour: 9,
        calls: 8,
        ttftSamples: 8,
        p50TtftSec: 1.0,
        p90TtftSec: 1.5,
        avgTtftSec: 1.1,
        avgTps: 98.0,
        speedTokens: 9800,
        speedSeconds: 100,
        rateLimitCount: 0,
        severeAnomalyCount: 0,
        anomalyRatePct: 0,
        congestionScore: 0,
      },
    ]),
    mkModel('GPT-6.3 Astra', 'gpt-6.3-astra', 20, 1.2, [
      { hour: 14, calls: 6, ttftSamples: 6, p50TtftSec: 1.2, p90TtftSec: 1.8, avgTtftSec: 1.3, avgTps: 72, speedTokens: 720, speedSeconds: 10, rateLimitCount: 0, severeAnomalyCount: 0, anomalyRatePct: 0, congestionScore: 0 },
    ]),
    mkModel('Gemini 3.8 Flash', 'gemini-3.8-flash', 15, 0.65, [
      { hour: 14, calls: 5, ttftSamples: 5, p50TtftSec: 0.65, p90TtftSec: 0.9, avgTtftSec: 0.7, avgTps: 145, speedTokens: 1450, speedSeconds: 10, rateLimitCount: 0, severeAnomalyCount: 0, anomalyRatePct: 0, congestionScore: 0 },
    ]),
    mkModel('Claude Sonnet 4.6', 'claude-sonnet-4-6', 10, 2.0, [
      { hour: 15, calls: 4, ttftSamples: 4, p50TtftSec: 2.0, p90TtftSec: 2.8, avgTtftSec: 2.1, avgTps: 66, speedTokens: 660, speedSeconds: 10, rateLimitCount: 0, severeAnomalyCount: 0, anomalyRatePct: 0, congestionScore: 0 },
    ]),
  ];

  // Display-mode merge & no model color dots beside names
  const mergedDefault = mergeModelCongestionForDisplay(rawModels, { modelDisplayMode: 'short' });
  assert.equal(mergedDefault.length, 6);

  const mergedSameUpstream = mergeModelCongestionForDisplay(
    [
      rawModels[1],
      { ...rawModels[2], label: 'Gemini 4 Carbon (High)', baseLabel: 'Gemini 4 Carbon (High)' },
    ],
    { modelDisplayMode: 'short' }
  );
  assert.equal(mergedSameUpstream.length, 1);
  assert.equal(mergedSameUpstream[0].calls, 60);
  assert.equal(mergedSameUpstream[0].hourly24[9].calls, 18);

  // Card hidden when empty
  card = ModelCongestionCard();
  document.body.appendChild(card.el);
  card.refs.update({ modelCongestion: [] });
  assert.equal(card.el.hasAttribute('hidden'), true);

  // Render 6 models -> capped at 5 with overflow toggle button and zero model color dots
  card.refs.update({
    modelCongestion: rawModels,
    displaySettings: { modelDisplayMode: 'short' },
  });
  assert.equal(card.el.hasAttribute('hidden'), false);
  assert.equal(card.el.querySelectorAll('.cons-model-dot').length, 0);
  assert.equal(card.el.querySelectorAll('.mcr-row').length, DEFAULT_VISIBLE_RADAR_MODELS);
  assert.equal(card.refs.moreBtnEl.hasAttribute('hidden'), false);
  assert.match(card.refs.moreBtnEl.textContent, /1/);

  // Expand to show all 6 models
  card.refs.moreBtnEl.dispatchEvent({ type: 'click' });
  assert.equal(card.el.querySelectorAll('.mcr-row').length, 6);

  // Verify Opus row cells & delegated hover tooltip
  const firstRow = card.el.querySelectorAll('.mcr-row')[0];
  const cells = firstRow.querySelectorAll('.mcr-cell');
  assert.equal(cells.length, 24);
  assert.equal(cells[0].getAttribute('data-tier'), 'empty');
  assert.equal(cells[9].getAttribute('data-tier'), 'low');
  assert.equal(cells[21].getAttribute('data-tier'), 'danger');

  assert.equal(card.refs.tooltipEl.hasAttribute('hidden'), true);
  card.refs.stageEl.dispatchEvent({ type: 'mouseover', target: cells[21], clientX: 380, clientY: 36 });
  assert.equal(card.refs.tooltipEl.hasAttribute('hidden'), false);
  const tipText = card.refs.tooltipEl.textContent || '';
  assert.match(tipText, /Claude Opus 4\.6/);
  assert.match(tipText, /21:00–21:59/);
  assert.match(tipText, /88/);
  assert.match(tipText, /3\.6s/);
  assert.match(tipText, /429/);

  // Crossing the 2px gap between cells (.mcr-strip) or rows (.mcr-list) must NOT hide/flash tooltip
  const firstStrip = firstRow.querySelector('.mcr-strip');
  card.refs.stageEl.dispatchEvent({ type: 'mousemove', target: firstStrip, clientX: 392, clientY: 36 });
  assert.equal(card.refs.tooltipEl.hasAttribute('hidden'), false);
  card.refs.stageEl.dispatchEvent({ type: 'mousemove', target: card.refs.listEl, clientX: 392, clientY: 48 });
  assert.equal(card.refs.tooltipEl.hasAttribute('hidden'), false);
  // Moving onto model name column hides tooltip cleanly
  const firstNameEl = firstRow.querySelector('.mcr-model-id');
  card.refs.stageEl.dispatchEvent({ type: 'mousemove', target: firstNameEl, clientX: 40, clientY: 36 });
  assert.equal(card.refs.tooltipEl.hasAttribute('hidden'), true);

  // Scroll on .custom-scroll-content invalidates cached DOMRect so tooltip never drifts
  const scrollWrap = document.createElement('div');
  scrollWrap.className = 'custom-scroll-content';
  scrollWrap.appendChild(card.el);
  document.body.appendChild(scrollWrap);
  card.refs.stageEl.setRect({ left: 20, top: 400, right: 500, bottom: 540, width: 480, height: 140 });
  card.refs.stageEl.dispatchEvent({ type: 'mouseover', target: cells[21], clientX: 400, clientY: 430 });
  const tipYBeforeShift = card.refs.tooltipEl.style.getPropertyValue('--tip-y');
  card.refs.stageEl.setRect({ left: 20, top: 150, right: 500, bottom: 290, width: 480, height: 140 });
  scrollWrap.dispatchEvent({ type: 'scroll' });
  card.refs.stageEl.dispatchEvent({ type: 'mousemove', target: cells[21], clientX: 400, clientY: 180 });
  const tipYAfterShift = card.refs.tooltipEl.style.getPropertyValue('--tip-y');
  assert.equal(tipYAfterShift, tipYBeforeShift, 'tooltip Y relative to stage must stay exact after scroll');

  card.refs.stageEl.dispatchEvent({ type: 'mouseleave' });
  assert.equal(card.refs.tooltipEl.hasAttribute('hidden'), true);

  // Full ConsumptionView integration
  uiStore.setState(
    { monitorVisible: true, activeView: 'consumption', settingsOpen: false },
    { sync: true }
  );
  telemetryStore.setState(
    {
      selectedTimeRange: 'all',
      telemetry: {
        settings: { language: 'zh-CN', modelDisplayMode: 'short' },
        modelBreakdown: [
          { label: 'Claude Opus 4.6 (Thinking)', shortName: 'claude-opus-4-6-thinking', calls: 48, totalTokens: 50_000, costUsd: 0.5 },
        ],
        consumption: {
          selectedRange: { key: 'all', label: '全部', startMs: 1_700_000_000_000, endMs: 1_700_086_400_000 },
          account: { totalTokens: 50_000, inputTokens: 10_000, cacheReadTokens: 30_000, outputTokens: 10_000, calls: 48, costUsd: 0.5, savedCostUsd: 0.1, cacheHitPct: 75 },
          trendSeries: [],
          sourcesBreakdown: [],
          monthlyYear: 2026,
          monthlySeries: [],
          modelCongestion: rawModels,
        },
      },
    },
    { sync: true }
  );
  view = ConsumptionView({});
  document.body.appendChild(view.el);
  await Promise.resolve();
  assert.equal(view.refs.modelCongestionCard.el.hasAttribute('hidden'), false);
  assert.equal(view.refs.modelCongestionCard.refs.rangeBadgeEl.hasAttribute('hidden'), false);
  assert.equal(view.refs.modelCongestionCard.refs.rangeBadgeEl.textContent, '全部');
  assert.equal(view.refs.modelCongestionCard.el.querySelectorAll('.mcr-row').length, 5);
  assert.equal(view.refs.modelCongestionCard.el.querySelectorAll('.mcr-cell').length, 5 * 24);
  assert.equal(view.el.querySelectorAll('.cons-item-row').length, 1);
});
