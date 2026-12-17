import test from 'node:test';
import assert from 'node:assert/strict';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import { backendHarness } from './backend-harness.mjs';

const FLASH = 'MODEL_PLACEHOLDER_M318';
const ARGON = 'MODEL_PLACEHOLDER_M417';
const createdAtMs = Date.now() - 20_000;

function makeStep(index, model) {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: index },
      createdAt: new Date(createdAtMs).toISOString(),
      completedAt: new Date(createdAtMs + 5_000).toISOString(),
      modelUsage: {
        model,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '1000',
        cacheReadTokens: '4000',
        outputTokens: '500',
      },
    },
  };
}

test('Ultra user: Argon and Flash sharing Gemini Models remain a single Gemini pool', async () => {
  const sharedReset = new Date(Date.now() + 18 * 3600_000).toISOString();
  const fiveHourReset = new Date(Date.now() + 2 * 3600_000).toISOString();
  const h = backendHarness({
    summaries: { conv1: { stepCount: 1 } },
    trajectories: { conv1: { trajectory: { steps: [makeStep(1, ARGON)] } } },
    userStatus: {
      userTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' },
      planStatus: { planInfo: { planName: 'Pro' } },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Argon (High)',
            modelId: 'gemini-4-argon-high',
            modelOrAlias: { model: ARGON },
            quotaInfo: { remainingFraction: 0.087, resetTime: sharedReset },
          },
          {
            label: 'Gemini 3.8 Flash (High)',
            modelId: 'gemini-3.8-flash-high',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.087, resetTime: sharedReset },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini Flash, Gemini Pro',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.99, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.0868, resetTime: sharedReset },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: fiveHourReset },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: sharedReset },
          ],
        },
      ],
    },
  });

  const p = await h.buildTelemetryPayloadInternal('conv1');
  assert.deepEqual(
    Array.from(p.quotas.pools, (pool) => pool.poolKey),
    ['Gemini', 'Claude & GPT']
  );
  assert.equal(p.account.tierId, 'g1-ultra-lite-tier');
  assert.equal(p.account.tierName, 'Google AI Ultra');
  assert.equal(p.account.tierMultiplier, '5x');
  assert.equal(p.account.planName, '5x');
  assert.equal(p.quotas.activePool.family, 'Gemini');
  assert.equal(p.quotas.activePool.weeklyRemainingPct, 8.7);
  assert.equal(p.quotas.weekly.poolFamily, 'Gemini');
  assert.equal(p.quotas.weekly.title, '每周限额 (Gemini)');
});

test('Pro user Shape 1: dedicated weekly-only Argon group in RetrieveUserQuotaSummary', async () => {
  const geminiWkReset = new Date(Date.now() + 48 * 3600_000).toISOString();
  const argonWkReset = new Date(Date.now() + 72 * 3600_000).toISOString();
  const fiveHourReset = new Date(Date.now() + 3 * 3600_000).toISOString();

  const h = backendHarness({
    summaries: { argonConv: { stepCount: 1 }, flashConv: { stepCount: 1 } },
    trajectories: {
      argonConv: { trajectory: { steps: [makeStep(1, ARGON)] } },
      flashConv: { trajectory: { steps: [makeStep(1, FLASH)] } },
    },
    userStatus: {
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      planStatus: { planInfo: { planName: 'Pro' } },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Argon (High)',
            modelId: 'gemini-4-argon-high',
            modelOrAlias: { model: ARGON },
            quotaInfo: { remainingFraction: 0.35, resetTime: argonWkReset },
          },
          {
            label: 'Gemini 3.8 Flash (High)',
            modelId: 'gemini-3.8-flash-high',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.9, resetTime: geminiWkReset },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini Flash, Gemini Pro',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.95, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9, resetTime: geminiWkReset },
          ],
        },
        {
          displayName: 'Gemini 4 Argon',
          description:
            'For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.',
          buckets: [
            {
              bucketId: 'gemini-argon-wtu-weekly',
              displayName: 'Gemini 4 Argon Weekly Limit',
              description: 'You have used some of your weekly limit, it will fully refresh in 3 days, 22 hours.',
              window: 'weekly',
              remainingFraction: 0.35,
              resetTime: argonWkReset,
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: fiveHourReset },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.8, resetTime: geminiWkReset },
          ],
        },
      ],
    },
  });

  const argonPayload = await h.buildTelemetryPayloadInternal('argonConv');
  assert.deepEqual(
    Array.from(argonPayload.quotas.pools, (pool) => pool.poolKey),
    ['Gemini', 'Argon', 'Claude & GPT']
  );

  const argonPool = argonPayload.quotas.pools.find((pool) => pool.poolKey === 'Argon');
  assert.equal(argonPool.poolLabel, 'Gemini 4 Argon');
  assert.equal(argonPool.isAvailable, true);
  assert.equal(argonPool.has5h, false);
  assert.equal(argonPool.hasWeekly, true);
  assert.equal(argonPool.remainingPct, null);
  assert.equal(argonPool.weeklyRemainingPct, 35);
  assert.equal(argonPool.weeklyUsedPct, 65);
  assert.deepEqual(Array.from(argonPool.models), ['Gemini 4 Argon (High)']);

  // Active Argon conversation binds to Argon pool
  assert.equal(argonPayload.quotas.activePool.family, 'Argon');
  assert.equal(argonPayload.quotas.weekly.poolFamily, 'Argon');
  assert.equal(argonPayload.quotas.weekly.title, '每周限额 (Gemini 4 Argon)');
  assert.equal(argonPayload.quotas.weekly.remainingPct, 35);

  // Active Flash conversation binds to Gemini pool
  const flashPayload = await h.buildTelemetryPayloadInternal('flashConv');
  assert.equal(flashPayload.quotas.activePool.family, 'Gemini');
  assert.equal(flashPayload.quotas.weekly.poolFamily, 'Gemini');
  assert.equal(flashPayload.quotas.weekly.title, '每周限额 (Gemini)');
  assert.equal(flashPayload.quotas.weekly.remainingPct, 90);
});

test('Pro user Shape 2: argon-weekly bucket nested inside Gemini Models group splits into Argon pool', async () => {
  const wkReset = new Date(Date.now() + 60 * 3600_000).toISOString();
  const h = backendHarness({
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: wkReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.88, resetTime: wkReset },
            { bucketId: 'argon-weekly', window: 'weekly', remainingFraction: 0.42, resetTime: wkReset },
          ],
        },
      ],
    },
  });

  const p = await h.buildTelemetryPayloadInternal('none');
  const argonPool = p.quotas.pools.find((pool) => pool.poolKey === 'Argon');
  const geminiPool = p.quotas.pools.find((pool) => pool.poolKey === 'Gemini');
  assert.ok(argonPool);
  assert.equal(argonPool.weeklyRemainingPct, 42);
  assert.equal(argonPool.has5h, false);
  assert.equal(geminiPool.weeklyRemainingPct, 88);
  assert.equal(geminiPool.has5h, true);
});

test('Pro user Shape 3: divergent Argon quotaInfo in GetUserStatus synthesizes Argon pool when absent from summary', async () => {
  const geminiWkReset = new Date(Date.now() + 50 * 3600_000).toISOString();
  const argonWkReset = new Date(Date.now() + 90 * 3600_000).toISOString();
  const fiveHourReset = new Date(Date.now() + 2 * 3600_000).toISOString();

  const h = backendHarness({
    summaries: { argonConv: { stepCount: 1 } },
    trajectories: { argonConv: { trajectory: { steps: [makeStep(1, ARGON)] } } },
    userStatus: {
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Argon (High)',
            modelId: 'gemini-4-argon-high',
            modelOrAlias: { model: ARGON },
            quotaInfo: { remainingFraction: 0.25, resetTime: argonWkReset },
          },
          {
            label: 'Gemini 3.8 Flash (High)',
            modelId: 'gemini-3.8-flash-high',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.85, resetTime: geminiWkReset },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.95, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: geminiWkReset },
          ],
        },
      ],
    },
  });

  const p = await h.buildTelemetryPayloadInternal('argonConv');
  const argonPool = p.quotas.pools.find((pool) => pool.poolKey === 'Argon');
  assert.ok(argonPool, 'synthesizes Argon pool from divergent clientModelConfigs.quotaInfo');
  assert.equal(argonPool.has5h, false);
  assert.equal(argonPool.hasWeekly, true);
  assert.equal(argonPool.weeklyRemainingPct, 25);
  assert.equal(argonPool.weeklyUsedPct, 75);
  assert.equal(p.quotas.activePool.family, 'Argon');
  assert.equal(p.quotas.weekly.remainingPct, 25);
});

test('exhausted 0% bucket omitting remainingFraction in proto3 is reported as 100% used, not unavailable', async () => {
  const argonWkReset = new Date(Date.now() + 30 * 3600_000).toISOString();
  const h = backendHarness({
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini 4 Argon',
          buckets: [
            // Proto3 omits remainingFraction when it equals 0
            { bucketId: 'argon-weekly', window: 'weekly', resetTime: argonWkReset },
          ],
        },
      ],
    },
  });

  const p = await h.buildTelemetryPayloadInternal('none');
  const argonPool = p.quotas.pools.find((pool) => pool.poolKey === 'Argon');
  assert.ok(argonPool);
  assert.equal(argonPool.isAvailable, true);
  assert.equal(argonPool.weeklyRemainingPct, 0);
  assert.equal(argonPool.weeklyUsedPct, 100);
});

test('telemetryStore isEquivalentTelemetry detects quota changes in non-active pools', () => {
  const compare = isEquivalentTelemetry;

  const ctx = { compare };
  const a = {
    account: { tierName: 'Google AI Pro', planName: 'Pro' },
    quotas: {
      activePool: { family: 'Gemini', usedPct: 10, remainingPct: 90, weeklyUsedPct: 20 },
      weekly: { usedPct: 20, remainingPct: 80 },
      pools: [
        { poolKey: 'Gemini', poolLabel: 'Gemini', usedPct: 10, remainingPct: 90, weeklyUsedPct: 20, weeklyRemainingPct: 80 },
        { poolKey: 'Argon', poolLabel: 'Gemini 4 Argon', usedPct: null, remainingPct: null, weeklyUsedPct: 40, weeklyRemainingPct: 60 },
      ],
    },
  };
  const b = structuredClone(a);
  b.quotas.pools[1].weeklyUsedPct = 55;
  b.quotas.pools[1].weeklyRemainingPct = 45;
  assert.equal(ctx.compare(a, b), false);
  const c = structuredClone(a);
  c.quotas.pools[0].cycleWeekly = { tokens: 120_000, costUsd: 0.35, calls: 4 };
  assert.equal(ctx.compare(a, c), false, 'Pool cycleWeekly change must trigger store update');
  const d = structuredClone(a);
  d.quotas.pools[0].cycle5h = { tokens: 50_000, costUsd: 0.15, calls: 2 };
  assert.equal(ctx.compare(a, d), false, 'Pool cycle5h change must trigger store update');
  const e = structuredClone(a);
  e.quotas.pools[0].rateEstimate = {
    rate5hPctPerUsd: 2,
    rateWeeklyPctPerUsd: 0.5,
    eqFull5hUsd: 50,
    eqFullWeeklyUsd: 200,
    samples5h: 6,
    samplesWeekly: 6,
    models: [
      {
        model: 'Gemini 4 Carbon',
        rate5hPctPerUsd: 2,
        rateWeeklyPctPerUsd: 0.5,
        eqFull5hUsd: 50,
        eqFullWeeklyUsd: 200,
        multiplier: 3,
        samples: 6,
      },
    ],
  };
  assert.equal(ctx.compare(a, e), false, 'Pool rateEstimate change must trigger store update');
  const f = structuredClone(a);
  f.quotas.pools[0].externalUsedPct = 4.2;
  assert.equal(ctx.compare(a, f), false, 'Pool externalUsedPct change must trigger store update');
  const g = structuredClone(a);
  g.quotas.pools[0].weeklyExternalUsedPct = 9.5;
  assert.equal(ctx.compare(a, g), false, 'Pool weeklyExternalUsedPct change must trigger store update');
  assert.equal(ctx.compare(a, structuredClone(a)), true);
});

test('switching accounts within 10s immediately invalidates quotaSummaryCache', async () => {
  const proReset = '2026-11-03T10:24:10Z';
  const ultraReset = '2026-11-05T16:02:44Z';
  const h = backendHarness({
    userStatus: {
      email: 'pro-user@example.com',
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini Flash, Gemini Pro',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9990884, resetTime: ultraReset },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: '2026-10-30T17:21:07Z' },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-06T03:55:10Z' },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-10-30T17:21:07Z' },
          ],
        },
        {
          displayName: 'Gemini 4 Argon',
          description:
            'For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.',
          buckets: [
            {
              bucketId: 'gemini-argon-wtu-weekly',
              displayName: 'Gemini 4 Argon Weekly Limit',
              window: 'weekly',
              remainingFraction: 0.6623139,
              resetTime: proReset,
            },
          ],
        },
      ],
    },
  });

  const first = await h.buildTelemetryPayloadInternal('none');
  assert.deepEqual(
    Array.from(first.quotas.pools, (pool) => pool.poolKey),
    ['Gemini', 'Argon', 'Claude & GPT']
  );
  const argonPool = first.quotas.pools.find((pool) => pool.poolKey === 'Argon');
  assert.equal(argonPool.weeklyRemainingPct, 66.2);
  assert.equal(argonPool.weeklyUsedPct, 33.8);

  // Switch account to Ultra immediately (within the 10-second local cache window)
  h.state.userStatus = {
    email: 'ultra-user@example.com',
    userTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' },
  };
  h.state.quotaSummary = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.087, resetTime: ultraReset },
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.99, resetTime: '2026-10-30T17:21:07Z' },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-06T03:55:10Z' },
          { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-10-30T17:21:07Z' },
        ],
      },
    ],
  };

  const second = await h.buildTelemetryPayloadInternal('none');
  assert.deepEqual(
    Array.from(second.quotas.pools, (pool) => pool.poolKey),
    ['Gemini', 'Claude & GPT']
  );
  assert.equal(second.quotas.pools[0].weeklyRemainingPct, 8.7);
});

test('late quota results from another account cannot replace the current account cache', async () => {
  const quota = (remainingFraction) => ({ groups: [{
    displayName: 'Gemini Models',
    buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction }],
  }] });
  const pro = { name: 'Same name', userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' } };
  let resolvePrevious;
  const h = backendHarness({
    userStatus: { ...pro, email: 'a@example.com' },
    quotaSummary: new Promise((resolve) => { resolvePrevious = resolve; }),
  });
  const previous = h.buildTelemetryPayloadInternal('none');
  while (!h.state.calls.some(({ method }) => method === 'RetrieveUserQuotaSummary')) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  h.state.userStatus = { ...pro, email: 'b@example.com' };
  h.state.quotaSummary = quota(0.24);
  const switched = await h.buildTelemetryPayloadInternal('none');
  assert.equal(switched.account.email, 'b@example.com');
  assert.equal(switched.quotas.pools.find(({ poolKey }) => poolKey === 'Gemini').weeklyRemainingPct, 24);

  resolvePrevious(quota(0.75));
  const stale = await previous;
  assert.equal(stale.quotas.meta.hasOfficialData, false);
  const refreshed = await h.buildTelemetryPayloadInternal('none');
  assert.equal(refreshed.account.email, 'b@example.com');
  assert.equal(refreshed.quotas.pools.find(({ poolKey }) => poolKey === 'Gemini').weeklyRemainingPct, 24);
});

test('Orchestrator quota pool binding follows active phase: Carbon/Argon while planning, Gemini when offloaded to Hydrogen', async () => {
  const ORCH_CARBON = 'MODEL_PLACEHOLDER_M667';
  const ORCH_ARGON = 'MODEL_PLACEHOLDER_M681';
  const ORCH_EXEC_HYDROGEN = 'MODEL_PLACEHOLDER_M669';
  const geminiReset = new Date(Date.now() + 24 * 3600_000).toISOString();
  const argonReset = new Date(Date.now() + 48 * 3600_000).toISOString();
  const carbonReset = new Date(Date.now() + 72 * 3600_000).toISOString();
  const fiveHourReset = new Date(Date.now() + 2 * 3600_000).toISOString();

  const h = backendHarness({
    summaries: {
      orchCarbonPlan: { stepCount: 1 },
      orchArgonPlan: { stepCount: 1 },
      orchHydrogenExec: { stepCount: 2 },
    },
    trajectories: {
      orchCarbonPlan: { trajectory: { steps: [makeStep(1, ORCH_CARBON)] } },
      orchArgonPlan: { trajectory: { steps: [makeStep(1, ORCH_ARGON)] } },
      orchHydrogenExec: {
        trajectory: { steps: [makeStep(1, ORCH_CARBON), makeStep(2, ORCH_EXEC_HYDROGEN)] },
      },
    },
    userStatus: {
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Orchestrator (Carbon)',
            modelId: 'gemini-pro-orchestrator',
            modelOrAlias: { model: ORCH_CARBON },
            quotaInfo: { remainingFraction: 0.4, resetTime: carbonReset },
          },
          {
            label: 'Orchestrator (Argon)',
            modelId: 'gemini-pro-orchestrator-argon',
            modelOrAlias: { model: ORCH_ARGON },
            quotaInfo: { remainingFraction: 0.6, resetTime: argonReset },
          },
          {
            label: 'Gemini 3.8 Flash (High)',
            modelId: 'gemini-3.8-flash-high',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.9, resetTime: geminiReset },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.95, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9, resetTime: geminiReset },
          ],
        },
        {
          displayName: 'Gemini 4 Argon',
          buckets: [
            { bucketId: 'argon-weekly', window: 'weekly', remainingFraction: 0.6, resetTime: argonReset },
          ],
        },
        {
          displayName: 'Gemini 4 Carbon',
          buckets: [
            { bucketId: 'carbon-weekly', window: 'weekly', remainingFraction: 0.4, resetTime: carbonReset },
          ],
        },
      ],
    },
  });

  const pCarbon = await h.buildTelemetryPayloadInternal('orchCarbonPlan');
  assert.equal(pCarbon.quotas.activePool.family, 'Carbon');
  assert.equal(pCarbon.quotas.weekly.poolFamily, 'Carbon');
  assert.equal(pCarbon.quotas.weekly.remainingPct, 40);

  const pArgon = await h.buildTelemetryPayloadInternal('orchArgonPlan');
  assert.equal(pArgon.quotas.activePool.family, 'Argon');
  assert.equal(pArgon.quotas.weekly.poolFamily, 'Argon');
  assert.equal(pArgon.quotas.weekly.remainingPct, 60);

  const pExec = await h.buildTelemetryPayloadInternal('orchHydrogenExec');
  assert.equal(pExec.quotas.activePool.family, 'Gemini');
  assert.equal(pExec.quotas.weekly.poolFamily, 'Gemini');
  assert.equal(pExec.quotas.weekly.remainingPct, 90);
});

test('per-pool cycle5h and cycleWeekly isolate each pool by its own reset window and sum into quotas.weekly', async () => {
  const now = Date.now();
  const CLAUDE_SONNET = 'MODEL_CLAUDE_4_5_SONNET';
  // Gemini weekly cycle started 1d ago (resets in +6d); 5h cycle started 1h ago (resets in +4h)
  const geminiWkReset = new Date(now + 6 * 24 * 3600_000).toISOString();
  const gemini5hReset = new Date(now + 4 * 3600_000).toISOString();
  // Argon weekly cycle started 5d ago (resets in +2d)
  const argonWkReset = new Date(now + 2 * 24 * 3600_000).toISOString();
  // Claude & GPT weekly cycle started 6d ago (resets in +1d); 5h cycle started 4h ago (resets in +1h)
  const claudeWkReset = new Date(now + 1 * 24 * 3600_000).toISOString();
  const claude5hReset = new Date(now + 1 * 3600_000).toISOString();

  const makeTimedStep = (idx, model, ageMs, provider = 'API_PROVIDER_GOOGLE_GEMINI', tok = 10_000) => {
    const t = now - ageMs;
    return {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        sourceTrajectoryStepInfo: { stepIndex: idx },
        createdAt: new Date(t).toISOString(),
        completedAt: new Date(t + 2_000).toISOString(),
        modelUsage: {
          model,
          apiProvider: provider,
          inputTokens: String(tok),
          cacheReadTokens: '0',
          outputTokens: '1000',
        },
      },
    };
  };

  const h = backendHarness({
    summaries: { multiCycleConv: { stepCount: 6 } },
    trajectories: {
      multiCycleConv: {
        trajectory: {
          steps: [
            // 1. Gemini Flash 30m ago -> inside Gemini 5h (1h ago) & Gemini weekly (1d ago)
            makeTimedStep(1, FLASH, 30 * 60_000, 'API_PROVIDER_GOOGLE_GEMINI', 10_000),
            // 2. Gemini Flash 3h ago -> OUTSIDE Gemini 5h (started 1h ago), INSIDE Gemini weekly (1d ago)
            makeTimedStep(2, FLASH, 3 * 3600_000, 'API_PROVIDER_GOOGLE_GEMINI', 20_000),
            // 3. Gemini Flash 3d ago -> OUTSIDE Gemini weekly (started 1d ago)!
            makeTimedStep(3, FLASH, 3 * 24 * 3600_000, 'API_PROVIDER_GOOGLE_GEMINI', 99_000),
            // 4. Argon 3d ago -> INSIDE Argon weekly (started 5d ago)!
            makeTimedStep(4, ARGON, 3 * 24 * 3600_000, 'API_PROVIDER_GOOGLE_GEMINI', 40_000),
            // 5. Claude 3h ago -> INSIDE Claude 5h (started 4h ago) & Claude weekly (started 6d ago)
            makeTimedStep(5, CLAUDE_SONNET, 3 * 3600_000, 'API_PROVIDER_ANTHROPIC', 30_000),
            // 6. Claude 4d ago -> OUTSIDE Claude 5h, INSIDE Claude weekly (started 6d ago)
            makeTimedStep(6, CLAUDE_SONNET, 4 * 24 * 3600_000, 'API_PROVIDER_ANTHROPIC', 50_000),
          ],
        },
      },
    },
    userStatus: {
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 3.8 Flash (High)',
            modelId: 'gemini-3.8-flash-high',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.85, resetTime: gemini5hReset },
          },
          {
            label: 'Gemini 4 Argon (High)',
            modelId: 'gemini-4-argon-high',
            modelOrAlias: { model: ARGON },
            quotaInfo: { remainingFraction: 0.6, resetTime: argonWkReset },
          },
          {
            label: 'Claude 4.5 Sonnet',
            modelId: 'claude-sonnet-4-5',
            modelOrAlias: { model: CLAUDE_SONNET },
            quotaInfo: { remainingFraction: 0.7, resetTime: claude5hReset },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.85, resetTime: gemini5hReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8, resetTime: geminiWkReset },
          ],
        },
        {
          displayName: 'Gemini 4 Argon',
          buckets: [
            { bucketId: 'argon-weekly', window: 'weekly', remainingFraction: 0.6, resetTime: argonWkReset },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0.7, resetTime: claude5hReset },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: claudeWkReset },
          ],
        },
      ],
    },
  });

  const p = await h.buildTelemetryPayloadInternal('multiCycleConv');
  const byKey = new Map(p.quotas.pools.map((pool) => [pool.poolKey, pool]));

  const geminiPool = byKey.get('Gemini');
  const argonPool = byKey.get('Argon');
  const claudePool = byKey.get('Claude & GPT');

  // Gemini: step 1 (11,000) in 5h; steps 1+2 (32,000) in weekly; step 3 (3d ago) excluded!
  assert.equal(geminiPool.cycle5h.calls, 1);
  assert.equal(geminiPool.cycle5h.tokens, 11_000);
  assert.equal(geminiPool.cycleWeekly.calls, 2);
  assert.equal(geminiPool.cycleWeekly.tokens, 32_000);

  // Argon: step 4 (41,000) in weekly (3d ago < 5d window)
  assert.equal(argonPool.cycleWeekly.calls, 1);
  assert.equal(argonPool.cycleWeekly.tokens, 41_000);

  // Claude & GPT: step 5 (31,000) in 5h; steps 5+6 (82,000) in weekly (4d ago < 6d window, not clipped by Gemini's 1d window!)
  assert.equal(claudePool.cycle5h.calls, 1);
  assert.equal(claudePool.cycle5h.tokens, 31_000);
  assert.equal(claudePool.cycleWeekly.calls, 2);
  assert.equal(claudePool.cycleWeekly.tokens, 82_000);

  // Global quotas.weekly equals the exact sum across all pools' weekly cycles (2 + 1 + 2 = 5 calls; 32k + 41k + 82k = 155k tokens)
  assert.equal(p.quotas.weekly.calls, 5);
  assert.equal(p.quotas.weekly.tokens, 155_000);
  assert.equal(
    p.quotas.weekly.costUsd,
    +(geminiPool.cycleWeekly.costUsd + argonPool.cycleWeekly.costUsd + claudePool.cycleWeekly.costUsd).toFixed(2)
  );

  // Consumption preset 'cycle' and selected range 'cycle' match quotas.weekly across heterogeneous pool reset windows
  assert.equal(p.consumption.presets.cycle.account.calls, 5);
  assert.equal(p.consumption.presets.cycle.account.totalTokens, 155_000);

  const pCycle = await h.buildTelemetryPayloadInternal('multiCycleConv', false, { range: 'cycle' });
  assert.equal(pCycle.consumption.selectedRange.key, 'cycle');
  assert.equal(pCycle.consumption.account.calls, 5);
  assert.equal(pCycle.consumption.account.totalTokens, 155_000);
  const cycleModelsTok = pCycle.modelBreakdown.reduce((sum, m) => sum + m.totalTokens, 0);
  assert.equal(cycleModelsTok, 155_000);
  const cycleSourcesTok = pCycle.consumption.sourcesBreakdown.reduce((sum, s) => sum + s.totalTokens, 0);
  assert.equal(cycleSourcesTok, 155_000);
});

test('account tier badge distinguishes Ultra 5x (g1-ultra-lite-tier) vs Ultra 20x (g1-ultra-tier) and deduplicates Pro/Free', async () => {
  const { formatAccountTierBadge } = await import('../src/components/widgets/QuotaPoolsWidget.js');

  const hUltra20 = backendHarness({
    userStatus: {
      userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      planStatus: { planInfo: { planName: 'Pro' } },
    },
  });
  const p20 = await hUltra20.buildTelemetryPayloadInternal(null);
  assert.equal(p20.account.tierMultiplier, '20x');
  assert.equal(p20.account.planName, '20x');
  assert.equal(formatAccountTierBadge(p20.account), 'Google AI Ultra · 20x');

  const hUltra5 = backendHarness({
    userStatus: {
      userTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' },
      planStatus: { planInfo: { planName: 'Pro' } },
    },
  });
  const p5 = await hUltra5.buildTelemetryPayloadInternal(null);
  assert.equal(p5.account.tierMultiplier, '5x');
  assert.equal(p5.account.planName, '5x');
  assert.equal(formatAccountTierBadge(p5.account), 'Google AI Ultra · 5x');

  const hUltraNoId = backendHarness({
    userStatus: {
      userTier: { name: 'Google AI Ultra' },
      planStatus: { planInfo: { planName: 'Pro' } },
    },
  });
  const pNoId = await hUltraNoId.buildTelemetryPayloadInternal(null);
  assert.equal(pNoId.account.tierMultiplier, '');
  assert.equal(formatAccountTierBadge(pNoId.account), 'Google AI Ultra');

  const hPro = backendHarness({
    userStatus: {
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      planStatus: { planInfo: { planName: 'Pro' } },
    },
  });
  const pPro = await hPro.buildTelemetryPayloadInternal(null);
  assert.equal(formatAccountTierBadge(pPro.account), 'Google AI Pro');

  assert.equal(
    formatAccountTierBadge({ tierName: 'Google AI Free', planName: 'Free' }),
    'Google AI Free'
  );
  assert.equal(
    formatAccountTierBadge({ tierName: 'Google AI', planName: 'Enterprise' }),
    'Google AI · Enterprise'
  );

  // 无头 / CLI 回退模式下 GetUserStatus 不可用时，绝不误标为 Google AI · Pro
  const hOffline = backendHarness({ userStatus: null });
  const pOffline = await hOffline.buildTelemetryPayloadInternal(null);
  assert.equal(pOffline.account.tierName, 'Google AI');
  assert.equal(pOffline.account.planName, '');
  assert.equal(formatAccountTierBadge(pOffline.account), 'Google AI');
});

test('argon_weekly capsule & CLI slot enables only when user has an Argon weekly pool and auto-hides otherwise', async () => {
  const [
    { normalizeTopbarCapsuleSlots },
    { hasArgonWeeklyQuotaPool, resolveCapsuleQuotaSlotPct },
    { formatCliStatusLineCapsule },
    { getCapsuleMetricOptions, resolveCapsuleMetricPresentation },
    { setI18nLanguage },
  ] = await Promise.all([
    import('../shared/settings-normalization.mjs'),
    import('../shared/telemetry-display-rules.mjs'),
    import('../backend/cli/render.mjs'),
    import('../src/registries/metricRegistry.js'),
    import('../src/i18n/index.js'),
  ]);
  setI18nLanguage('zh-CN');

  const slots = normalizeTopbarCapsuleSlots(['tps', 'argon_weekly', 'context']);
  assert.deepEqual(slots, ['tps', 'argon_weekly', 'context']);

  const proQuotas = {
    pools: [
      { poolKey: 'Gemini', remainingPct: 90, weeklyRemainingPct: 80 },
      { poolKey: 'Argon', poolLabel: 'Gemini 4 Argon', weeklyRemainingPct: 42 },
      { poolKey: 'Claude & GPT', remainingPct: 100, weeklyRemainingPct: 100 },
    ],
  };
  const ultraQuotas = {
    pools: [
      { poolKey: 'Gemini', remainingPct: 90, weeklyRemainingPct: 80 },
      { poolKey: 'Claude & GPT', remainingPct: 100, weeklyRemainingPct: 100 },
    ],
  };

  assert.equal(hasArgonWeeklyQuotaPool(proQuotas), true);
  assert.equal(hasArgonWeeklyQuotaPool(ultraQuotas), false);
  assert.equal(resolveCapsuleQuotaSlotPct(proQuotas, 'argon_weekly'), 42);
  assert.equal(resolveCapsuleQuotaSlotPct(ultraQuotas, 'argon_weekly'), null);

  // Picker options show argon_weekly only for Argon pool users (or if already selected)
  const optsPro = getCapsuleMetricOptions({ quotas: proQuotas });
  const optsUltra = getCapsuleMetricOptions({ quotas: ultraQuotas });
  const optsUltraSelected = getCapsuleMetricOptions({
    quotas: ultraQuotas,
    selectedSlots: ['argon_weekly'],
  });
  assert.equal(optsPro.some((o) => o.value === 'argon_weekly'), true);
  assert.equal(optsUltra.some((o) => o.value === 'argon_weekly'), false);
  assert.equal(optsUltraSelected.some((o) => o.value === 'argon_weekly'), true);

  // Topbar capsule presentation renders A周 42% for Pro and hides cleanly for Ultra
  const presPro = resolveCapsuleMetricPresentation(
    'argon_weekly',
    { hasTelemetry: true, quotas: proQuotas },
    34.56
  );
  assert.equal(presPro.hidden, false);
  assert.equal(presPro.prefix, 'A周');
  assert.equal(presPro.text, '42%');

  const presUltra = resolveCapsuleMetricPresentation(
    'argon_weekly',
    { hasTelemetry: true, quotas: ultraQuotas },
    34.56
  );
  assert.equal(presUltra.hidden, true);

  // CLI status line renders A周 42% for Pro and omits argon_weekly cleanly for Ultra
  const cliPro = formatCliStatusLineCapsule(
    { hasTelemetry: true, stepCount: 3, tps: 50, usedPct: 30, quotas: proQuotas },
    { slots: ['tps', 'argon_weekly', 'context'], language: 'zh-CN', color: false }
  );
  assert.match(cliPro, /A周 42%/);

  const cliUltra = formatCliStatusLineCapsule(
    { hasTelemetry: true, stepCount: 3, tps: 50, usedPct: 30, quotas: ultraQuotas },
    { slots: ['tps', 'argon_weekly', 'context'], language: 'zh-CN', color: false }
  );
  assert.doesNotMatch(cliUltra, /A周/);
});

test('formatPctNumber collapses boundary 0.0 -> 0 and 100.0 -> 100 while preserving intermediate decimals', async () => {
  const { formatDateSpanBadge, formatPctNumber } = await import('../src/core/formatters.js');
  const { setI18nLanguage } = await import('../src/i18n/index.js');
  assert.equal(formatPctNumber(0), '0');
  assert.equal(formatPctNumber(0, { withSymbol: true }), '0%');
  assert.equal(formatPctNumber(0.04, { withSymbol: true }), '0%');
  assert.equal(formatPctNumber(-0.01, { withSymbol: true }), '0%');
  assert.equal(formatPctNumber(100), '100');
  assert.equal(formatPctNumber(100, { withSymbol: true }), '100%');
  assert.equal(formatPctNumber(99.96, { withSymbol: true }), '100%');
  assert.equal(formatPctNumber(0.5, { withSymbol: true }), '0.5%');
  assert.equal(formatPctNumber(1.0, { withSymbol: true }), '1.0%');
  assert.equal(formatPctNumber(50.0, { withSymbol: true }), '50.0%');
  assert.equal(formatPctNumber(99.9, { withSymbol: true }), '99.9%');

  const d24Morning = new Date(2026, 10, 24, 9, 0).getTime();
  const d24Evening = new Date(2026, 10, 24, 19, 30).getTime();
  const d25Evening = new Date(2026, 10, 25, 18, 0).getTime();
  const dOct28 = new Date(2026, 9, 28, 10, 0).getTime();
  const dPrevYear = new Date(2025, 11, 28, 10, 0).getTime();

  setI18nLanguage('zh-CN');
  assert.equal(formatDateSpanBadge(d24Morning, d24Evening), '11月24日');
  assert.equal(formatDateSpanBadge(d24Morning, d25Evening), '11月24日 ~ 25日');
  assert.equal(formatDateSpanBadge(dOct28, d24Evening), '10月28日 ~ 11月24日');
  assert.equal(formatDateSpanBadge(dPrevYear, d24Evening), '2025年12月28日 ~ 2026年11月24日');

  setI18nLanguage('en-US');
  assert.equal(formatDateSpanBadge(d24Morning, d24Evening), 'Nov 24');
  assert.equal(formatDateSpanBadge(d24Morning, d25Evening), 'Nov 24 ~ 25');
  assert.equal(formatDateSpanBadge(dOct28, d24Evening), 'Oct 28 ~ Nov 24');
  assert.equal(formatDateSpanBadge(dPrevYear, d24Evening), 'Dec 28, 2025 ~ Nov 24, 2026');
  setI18nLanguage('zh-CN');
});

test('Consumption cycle pool filter isolates Gemini vs Claude & GPT vs Argon across full, consumption, and presets scopes', async () => {
  const now = Date.now();
  const CLAUDE_SONNET = 'MODEL_CLAUDE_4_5_SONNET';
  // Gemini weekly cycle refreshed 6h ago (resets in +162h)
  const geminiWkReset = new Date(now + 162 * 3600_000).toISOString();
  const gemini5hReset = new Date(now + 2 * 3600_000).toISOString();
  // Argon weekly cycle started 4d ago (resets in +72h)
  const argonWkReset = new Date(now + 72 * 3600_000).toISOString();
  // Claude & GPT weekly cycle started 30h ago (resets in +138h)
  const claudeWkReset = new Date(now + 138 * 3600_000).toISOString();

  const makeTimedStep = (idx, model, ageMs, provider, tok) => {
    const t = now - ageMs;
    return {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        sourceTrajectoryStepInfo: { stepIndex: idx },
        createdAt: new Date(t).toISOString(),
        completedAt: new Date(t + 2_000).toISOString(),
        modelUsage: {
          model,
          apiProvider: provider,
          inputTokens: String(tok),
          cacheReadTokens: '0',
          outputTokens: '1000',
        },
      },
    };
  };

  const h = backendHarness({
    summaries: { convPoolSplit: { stepCount: 4 } },
    trajectories: {
      convPoolSplit: {
        trajectory: {
          steps: [
            // 1. Gemini 2h ago -> inside Gemini 6h weekly window (11,000 tok)
            makeTimedStep(1, FLASH, 2 * 3600_000, 'API_PROVIDER_GOOGLE_GEMINI', 10_000),
            // 2. Gemini 24h ago -> OUTSIDE Gemini 6h weekly window!
            makeTimedStep(2, FLASH, 24 * 3600_000, 'API_PROVIDER_GOOGLE_GEMINI', 90_000),
            // 3. Claude 24h ago -> INSIDE Claude 30h weekly window (51,000 tok)
            makeTimedStep(3, CLAUDE_SONNET, 24 * 3600_000, 'API_PROVIDER_ANTHROPIC', 50_000),
            // 4. Argon 48h ago -> INSIDE Argon 4d weekly window (31,000 tok)
            makeTimedStep(4, ARGON, 48 * 3600_000, 'API_PROVIDER_GOOGLE_GEMINI', 30_000),
          ],
        },
      },
    },
    userStatus: {
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 3.8 Flash (High)',
            modelId: 'gemini-3.8-flash-high',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.9968, resetTime: gemini5hReset },
          },
          {
            label: 'Gemini 4 Argon (High)',
            modelId: 'gemini-4-argon-high',
            modelOrAlias: { model: ARGON },
            quotaInfo: { remainingFraction: 0.62, resetTime: argonWkReset },
          },
          {
            label: 'Claude 4.5 Sonnet',
            modelId: 'claude-sonnet-4-5',
            modelOrAlias: { model: CLAUDE_SONNET },
            quotaInfo: { remainingFraction: 0.38, resetTime: claudeWkReset },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.99, resetTime: gemini5hReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9968, resetTime: geminiWkReset },
          ],
        },
        {
          displayName: 'Gemini 4 Argon',
          buckets: [
            { bucketId: 'argon-weekly', window: 'weekly', remainingFraction: 0.62, resetTime: argonWkReset },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.38, resetTime: claudeWkReset },
          ],
        },
      ],
    },
  });

  // 1. All-pools cycle: includes step 1 (11k) + step 3 (51k) + step 4 (31k) = 93k
  const allCycle = await h.buildTelemetryPayloadInternal('convPoolSplit', false, { range: 'cycle' });
  assert.equal(allCycle.consumption.selectedRange.key, 'cycle');
  assert.equal(allCycle.consumption.selectedRange.pool, 'all');
  assert.equal(allCycle.consumption.account.calls, 3);
  assert.equal(allCycle.consumption.account.totalTokens, 93_000);

  // 2. Gemini-only cycle: strictly isolates Gemini post-reset window (11k, start anchored ~6h ago, NOT 30h/48h ago!)
  const gemCycle = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: 'convPoolSplit', range: 'cycle', pool: 'Gemini', scope: 'consumption' })).body
  );
  assert.equal(gemCycle.scope, 'consumption');
  assert.equal(gemCycle.consumption.selectedRange.pool, 'Gemini');
  assert.equal(gemCycle.consumption.selectedRange.poolLabel, 'Gemini');
  assert.equal(gemCycle.consumption.account.calls, 1);
  assert.equal(gemCycle.consumption.account.totalTokens, 11_000);
  assert.equal(gemCycle.modelBreakdown.length, 1);
  assert.match(gemCycle.modelBreakdown[0].label, /Gemini/);
  assert.ok(
    gemCycle.consumption.selectedRange.startMs >= now - 7 * 3600_000,
    'Gemini cycle startMs must anchor to Gemini 6h-ago reset rather than Claude/Argon earlier cycles'
  );

  // 3. Claude & GPT cycle: strictly isolates Claude 30h window (51k) while global presets.cycle stays 93k on full payload
  const claudeFull = await h.buildTelemetryPayloadInternal('convPoolSplit', false, {
    range: 'cycle',
    pool: 'Claude & GPT',
  });
  assert.equal(claudeFull.consumption.selectedRange.pool, 'Claude & GPT');
  assert.equal(claudeFull.consumption.account.calls, 1);
  assert.equal(claudeFull.consumption.account.totalTokens, 51_000);
  assert.equal(claudeFull.consumption.presets.cycle.account.totalTokens, 93_000);
  assert.equal(claudeFull.quotas.weekly.tokens, 93_000);

  // 4. Presets bundle pre-computes cycle:<poolKey> slices for 0ms frontend switching
  const presetsBundle = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: 'convPoolSplit', scope: 'consumption-presets' })).body
  );
  assert.equal(presetsBundle.scope, 'consumption-presets');
  assert.equal(presetsBundle.ranges.cycle.account.totalTokens, 93_000);
  assert.equal(presetsBundle.ranges['cycle:Gemini'].account.totalTokens, 11_000);
  assert.equal(presetsBundle.ranges['cycle:Argon'].account.totalTokens, 31_000);
  assert.equal(presetsBundle.ranges['cycle:Claude & GPT'].account.totalTokens, 51_000);
});

test('GetUserStatus >6h weekly resetTime fallback and usageRevision bump when official weekly anchor arrives', async () => {
  const now = Date.now();
  const wkResetIso = new Date(now + 161 * 3600_000).toISOString(); // refreshed 7h ago
  const recentStepTs = now - 2 * 3600_000;
  const preResetStepTs = now - 20 * 3600_000;

  const makeStepAt = (idx, ts, tok) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: idx },
      createdAt: new Date(ts).toISOString(),
      completedAt: new Date(ts + 2_000).toISOString(),
      modelUsage: {
        model: FLASH,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: String(tok),
        cacheReadTokens: '0',
        outputTokens: '500',
      },
    },
  });

  // Case A: RetrieveUserQuotaSummary failed (null), only GetUserStatus returned >6h weekly resetTime
  const hFallback = backendHarness({
    summaries: { convFb: { stepCount: 2 } },
    trajectories: {
      convFb: {
        trajectory: {
          steps: [
            makeStepAt(1, preResetStepTs, 80_000),
            makeStepAt(2, recentStepTs, 10_000),
          ],
        },
      },
    },
    userStatus: {
      email: 'cli-user@example.com',
      userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 3.8 Flash (High)',
            modelId: 'gemini-3.8-flash-high',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.9968, resetTime: wkResetIso },
          },
        ],
      },
    },
    quotaSummary: null,
  });

  const pFb = await hFallback.buildTelemetryPayloadInternal('convFb', false, { range: 'cycle' });
  const gemPoolFb = pFb.quotas.pools.find((p) => p.poolKey === 'Gemini');
  assert.equal(gemPoolFb.weeklyResetTime, wkResetIso, '>6h quotaInfo resetTime must classify as weeklyResetTime');
  assert.equal(gemPoolFb.has5h, false);
  assert.equal(pFb.consumption.selectedRange.isFallbackWeek, undefined);
  assert.equal(pFb.consumption.account.calls, 1, 'Excludes 20h-ago pre-reset step');
  assert.equal(pFb.consumption.account.totalTokens, 10_500);

  // Case B: Cold start without official weekly anchor -> later official quotaSummary arrives -> usageRevision advances
  const hRev = backendHarness({
    summaries: { convRev: { stepCount: 2 } },
    trajectories: {
      convRev: {
        trajectory: {
          steps: [
            makeStepAt(1, preResetStepTs, 80_000),
            makeStepAt(2, recentStepTs, 10_000),
          ],
        },
      },
    },
    userStatus: {
      email: 'rev-user@example.com',
      userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      cascadeModelConfigData: { clientModelConfigs: [] },
    },
    quotaSummary: null,
  });

  const coldPayload = await hRev.buildTelemetryPayloadInternal('convRev', false, { range: 'cycle' });
  assert.equal(coldPayload.consumption.selectedRange.isFallbackWeek, true);
  const revBefore = coldPayload.consumption.revision;

  hRev.state.quotaSummary = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9968, resetTime: wkResetIso },
        ],
      },
    ],
  };
  const warmPayload = await hRev.buildTelemetryPayloadInternal('convRev', true, { range: 'cycle' });
  assert.equal(warmPayload.consumption.selectedRange.isFallbackWeek, undefined);
  assert.equal(warmPayload.consumption.account.calls, 1);
  assert.ok(
    warmPayload.consumption.revision > revBefore,
    'usageRevision must increment when official weekly reset anchor arrives and alters cycle window'
  );
});

test('accounts without Claude quota entitlement hide Claude & GPT pool, skip reservation tracking, and auto-hide Claude slots while preserving full-outage fallback', async () => {
  const [
    { buildQuotaPoolItems },
    { getCapsuleMetricOptions, resolveCapsuleMetricPresentation },
    { formatCliStatusLineCapsule },
    { setI18nLanguage },
  ] = await Promise.all([
    import('../src/components/widgets/QuotaPoolsWidget.js'),
    import('../src/registries/metricRegistry.js'),
    import('../backend/cli/render.mjs'),
    import('../src/i18n/index.js'),
  ]);
  setI18nLanguage('zh-CN');

  const gemini5hReset = new Date(Date.now() + 2 * 3600_000).toISOString();
  const geminiWkReset = new Date(Date.now() + 5 * 24 * 3600_000).toISOString();

  // Case A: Account has Gemini quota but NO Claude entitlement (locked/disabled Claude configs, no 3p group in summary)
  const hGeminiOnly = backendHarness({
    userStatus: {
      email: 'gemini-only@example.com',
      userTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Neon (Extra High)',
            modelId: 'gemini-4-neon',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.78, resetTime: geminiWkReset },
          },
          {
            label: 'Claude Opus 5.5',
            modelId: 'claude-opus-5-5',
            modelOrAlias: { model: 'MODEL_CLAUDE_OPUS_5_5' },
            disabled: true,
            quotaInfo: { disabled: true },
          },
          {
            label: 'Claude Sonnet 5.5',
            modelId: 'claude-sonnet-5-5',
            modelOrAlias: { model: 'MODEL_CLAUDE_SONNET_5_5' },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.64, resetTime: gemini5hReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.78, resetTime: geminiWkReset },
          ],
        },
      ],
    },
  });

  const pOnly = await hGeminiOnly.buildTelemetryPayloadInternal('none');
  assert.deepEqual(
    Array.from(pOnly.quotas.pools, (pool) => pool.poolKey),
    ['Gemini'],
    'Unentitled empty Claude & GPT pool must be omitted when Gemini quota is available'
  );
  assert.equal(pOnly.quotas.pools[0].isAvailable, true);
  assert.equal(pOnly.quotas.pools[0].remainingPct, 64);

  // Frontend defensive filter also hides stale unavailable pools when another pool has real data
  const widgetItems = buildQuotaPoolItems({
    pools: [
      { poolKey: 'Gemini', poolLabel: 'Gemini', isAvailable: true, usedPct: 36, remainingPct: 64 },
      { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', isAvailable: false, usedPct: null, remainingPct: null },
    ],
  });
  assert.deepEqual(
    widgetItems.map((item) => item.key),
    ['Gemini']
  );

  // Capsule / CLI metric picker & presentation auto-hide claude_5h / claude_weekly on Gemini-only accounts
  const pickerOpts = getCapsuleMetricOptions({ quotas: pOnly.quotas });
  assert.equal(pickerOpts.some((o) => o.value === 'claude_5h'), false);
  assert.equal(pickerOpts.some((o) => o.value === 'claude_weekly'), false);
  const pickerWithSelected = getCapsuleMetricOptions({
    quotas: pOnly.quotas,
    selectedSlots: ['claude_5h'],
  });
  assert.equal(pickerWithSelected.some((o) => o.value === 'claude_5h'), true);

  const capClaude5h = resolveCapsuleMetricPresentation(
    'claude_5h',
    { hasTelemetry: true, quotas: pOnly.quotas },
    34.56
  );
  assert.equal(capClaude5h.hidden, true);
  const capClaudeWk = resolveCapsuleMetricPresentation(
    'claude_weekly',
    { hasTelemetry: true, quotas: pOnly.quotas },
    34.56
  );
  assert.equal(capClaudeWk.hidden, true);

  const cliLine = formatCliStatusLineCapsule(
    { hasTelemetry: true, stepCount: 2, tps: 50, usedPct: 25, quotas: pOnly.quotas },
    { slots: ['tps', 'claude_5h', 'claude_weekly', 'context'], language: 'zh-CN', color: false }
  );
  assert.doesNotMatch(cliLine, /C5h|C周/);
  assert.match(cliLine, /50\.0 t\/s/);

  // Case B: Full quota RPC failure (zero available pools) still keeps fallback placeholders visible
  const hOutage = backendHarness({
    userStatus: {
      email: 'outage@example.com',
      cascadeModelConfigData: { clientModelConfigs: [] },
    },
    quotaSummary: null,
  });
  const pOutage = await hOutage.buildTelemetryPayloadInternal('none');
  assert.deepEqual(
    Array.from(pOutage.quotas.pools, (pool) => pool.poolKey),
    ['Gemini', 'Claude & GPT']
  );
  assert.equal(pOutage.quotas.pools.every((pool) => pool.isAvailable === false), true);
  const outageWidgetItems = buildQuotaPoolItems(pOutage.quotas);
  assert.deepEqual(
    Array.from(outageWidgetItems, (item) => item.key),
    ['Gemini', 'Claude & GPT']
  );
});

test('Issue #104: parseCliUsageQuotaJson normalizes agy /usage output (incl. 1970 reset cleanup and 0% exhaustion) into full official quota pools', async () => {
  const { parseCliUsageQuotaJson } = await import('../backend/upstream/discovery.mjs');
  const { buildOfficialQuotaPools, selectVisibleQuotaPools } = await import('../backend/quota/pools.mjs');

  const rawStdout = [
    'some leading cli notice',
    JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      num_turns: 0,
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      command: {
        name: 'usage',
        data: {
          description: 'Shared 5h and weekly limits',
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.976,
                  reset_time: '2026-12-11T01:29:28Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0,
                  reset_time: '2026-12-06T12:29:28Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
                {
                  id: '3p-5h',
                  window: '5h',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    }),
  ].join('\n');

  const normalized = parseCliUsageQuotaJson(rawStdout);
  assert.ok(normalized, 'parseCliUsageQuotaJson must parse valid agy /usage JSON');
  assert.equal(normalized.groups.length, 2);
  assert.equal(normalized.groups[1].buckets[0].resetTime, undefined, 'Epoch-zero 1970 reset_time must be omitted');

  const { quotaPoolsMap } = buildOfficialQuotaPools(normalized, []);
  const visible = selectVisibleQuotaPools(quotaPoolsMap);
  assert.deepEqual(
    visible.map((p) => p.poolKey),
    ['Gemini', 'Claude & GPT']
  );

  const gemini = quotaPoolsMap.get('Gemini');
  assert.equal(gemini.isAvailable, true);
  assert.equal(gemini.remainingPct, 0, 'Zero remaining_fraction must be preserved as 0%');
  assert.equal(gemini.resetTime, '2026-12-06T12:29:28Z');
  assert.equal(gemini.weeklyRemainingPct, 97.6);
  assert.equal(gemini.weeklyResetTime, '2026-12-11T01:29:28Z');

  const claude = quotaPoolsMap.get('Claude & GPT');
  assert.equal(claude.isAvailable, true);
  assert.equal(claude.remainingPct, 100);
  assert.equal(claude.resetTime, null);
  assert.equal(claude.weeklyRemainingPct, 100);
  assert.equal(claude.weeklyResetTime, null);

  // Reject non-SUCCESS payloads cleanly
  assert.equal(
    parseCliUsageQuotaJson(JSON.stringify({ status: 'ERROR', command: { name: 'usage', data: { groups: [] } } })),
    null
  );
});

test('Issue #104: resolveLocalAgyCliExecutable & probeCliUsageQuotaSummary enforce CLI dir gate, recursion guard, and tmpdir cwd', async () => {
  const { resolveLocalAgyCliExecutable, probeCliUsageQuotaSummary } = await import(
    '../backend/upstream/discovery.mjs'
  );

  // 1. Desktop-only machine without ~/.gemini/antigravity-cli must not spawn agy even if on PATH
  assert.equal(
    resolveLocalAgyCliExecutable({
      platform: 'linux',
      homeDir: '/home/desktop-only',
      env: { PATH: '/usr/local/bin' },
      existsSyncFn: (p) => p === '/usr/local/bin/agy',
    }),
    ''
  );

  // 2. CLI-initialized machine resolves ~/.gemini/antigravity-cli/bin/agy or PATH agy
  assert.equal(
    resolveLocalAgyCliExecutable({
      platform: 'linux',
      homeDir: '/home/cli-user',
      env: { PATH: '/usr/bin' },
      existsSyncFn: (p) =>
        p === '/home/cli-user/.gemini/antigravity-cli' || p === '/usr/local/bin/agy',
    }),
    '/usr/local/bin/agy'
  );

  // 3. Recursion guard immediately blocks re-entrant probes
  const blocked = await probeCliUsageQuotaSummary({
    agyBin: '/usr/local/bin/agy',
    env: { USAGE_MONITOR_INTERNAL_CLI_QUOTA_PROBE: '1' },
    execFileFn: async () => {
      throw new Error('execFileFn must not run when recursion guard is set');
    },
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Recursive/i);

  // 4. Invokes exact flags, injects recursion guard env, and runs in tmpdir cwd
  let captured = null;
  const okRes = await probeCliUsageQuotaSummary({
    agyBin: '/usr/local/bin/agy',
    cwd: '/tmp/isolated-cwd',
    env: { HOME: '/home/cli-user' },
    execFileFn: async (file, args, opts) => {
      captured = { file, args, opts };
      return JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.88 }],
              },
            ],
          },
        },
      });
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(captured.file, '/usr/local/bin/agy');
  assert.deepEqual(captured.args, ['-p', '/usage', '--output-format', 'json']);
  assert.equal(captured.opts.cwd, '/tmp/isolated-cwd');
  assert.equal(captured.opts.env.USAGE_MONITOR_INTERNAL_CLI_QUOTA_PROBE, '1');
});

test('Issue #104: getCliFallbackQuotaSummary provides non-blocking single-flight SWR, disk hydration, cooldowns, and force throttling', async (t) => {
  const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { getCliFallbackQuotaSummary, resetCliFallbackQuotaCache } = await import(
    '../backend/upstream/rpc.mjs'
  );

  const dir = mkdtempSync(join(tmpdir(), 'ag-cli-quota-swr-'));
  const cacheFile = join(dir, 'cli_quota_fallback_cache.json');
  t.after(() => {
    resetCliFallbackQuotaCache();
    rmSync(dir, { recursive: true, force: true });
  });
  resetCliFallbackQuotaCache();

  // 1. Missing agy binary returns null quietly and backs off during cooldown
  let missingCalls = 0;
  const missingProbe = async () => {
    missingCalls += 1;
    return { ok: false, notInstalled: true, error: 'agy CLI unavailable' };
  };
  const miss1 = await getCliFallbackQuotaSummary(false, {
    probeFn: missingProbe,
    cacheFilePath: cacheFile,
    nowMs: 1_700_000_000_000,
    waitForRefresh: true,
  });
  assert.equal(miss1, null);
  assert.equal(missingCalls, 1);

  const miss2 = await getCliFallbackQuotaSummary(false, {
    probeFn: missingProbe,
    cacheFilePath: cacheFile,
    nowMs: 1_700_000_060_000,
    waitForRefresh: true,
  });
  assert.equal(miss2, null);
  assert.equal(missingCalls, 1, 'Missing binary must respect 300s cooldown');

  // 2. Cold start is non-blocking, deduplicates concurrent polls (single-flight), persists to disk, and fires onUpdate
  resetCliFallbackQuotaCache();
  let probeCount = 0;
  let updateSignals = 0;
  let resolveSlowProbe = null;
  const slowProbe = () => {
    probeCount += 1;
    return new Promise((resolveDone) => {
      resolveSlowProbe = resolveDone;
    });
  };
  const baseNow = 1_700_001_000_000;
  const coldA = await getCliFallbackQuotaSummary(false, {
    probeFn: slowProbe,
    cacheFilePath: cacheFile,
    nowMs: baseNow,
    onUpdate: () => {
      updateSignals += 1;
    },
  });
  const coldB = await getCliFallbackQuotaSummary(false, {
    probeFn: slowProbe,
    cacheFilePath: cacheFile,
    nowMs: baseNow + 2000,
  });
  assert.equal(coldA.data, null);
  assert.equal(coldA.refreshFailed, false, 'In-flight cold warm-up must not report refreshFailed');
  assert.equal(coldB.data, null);
  assert.equal(probeCount, 1, 'Concurrent 2s polls must deduplicate into a single agy probe');

  const samplePayload = {
    description: '',
    groups: [
      {
        displayName: 'Gemini Models',
        description: '',
        buckets: [
          { bucketId: 'gemini-5h', displayName: '5h', window: '5h', remainingFraction: 0.91, resetTime: '2026-12-06T14:00:00Z' },
          { bucketId: 'gemini-weekly', displayName: 'weekly', window: 'weekly', remainingFraction: 0.95, resetTime: '2026-12-13T02:00:00Z' },
        ],
      },
    ],
  };
  resolveSlowProbe({ ok: true, data: samplePayload });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(updateSignals, 1);
  assert.equal(existsSync(cacheFile), true, 'Successful probe must persist disk SWR cache');

  // 3. Fresh cache hit returns immediately without re-probing; force refresh respects 15s throttle
  const warmHit = await getCliFallbackQuotaSummary(false, {
    probeFn: slowProbe,
    cacheFilePath: cacheFile,
    nowMs: baseNow + 30_000,
  });
  assert.equal(warmHit.data.groups[0].buckets[0].remainingFraction, 0.91);
  assert.equal(warmHit.isStale, false);
  assert.equal(probeCount, 1);

  const throttledForce = await getCliFallbackQuotaSummary(true, {
    probeFn: slowProbe,
    cacheFilePath: cacheFile,
    nowMs: baseNow + 5_000,
  });
  assert.equal(throttledForce.data.groups[0].buckets[0].remainingFraction, 0.91);
  assert.equal(probeCount, 1, 'Repeated manual refresh inside 15s must be throttled');

  // 4. Restart hydrates immediately from disk cache (0ms SWR) and refreshes in background when stale (>300s)
  resetCliFallbackQuotaCache();
  let refreshedCalls = 0;
  const refreshedPayload = {
    description: '',
    groups: [
      {
        displayName: 'Gemini Models',
        description: '',
        buckets: [
          { bucketId: 'gemini-5h', displayName: '5h', window: '5h', remainingFraction: 0.84, resetTime: '2026-12-06T14:00:00Z' },
        ],
      },
    ],
  };
  const staleRes = await getCliFallbackQuotaSummary(false, {
    probeFn: async () => {
      refreshedCalls += 1;
      return { ok: true, data: refreshedPayload };
    },
    cacheFilePath: cacheFile,
    nowMs: baseNow + 310_000,
  });
  assert.equal(staleRes.data.groups[0].buckets[0].remainingFraction, 0.91, 'Restart must return persisted disk cache immediately');
  assert.equal(staleRes.isStale, true);
  assert.equal(refreshedCalls, 1, 'Stale disk cache must trigger background SWR refresh');

  await new Promise((r) => setTimeout(r, 15));
  const afterSwr = await getCliFallbackQuotaSummary(false, {
    probeFn: async () => {
      refreshedCalls += 1;
      return { ok: true, data: refreshedPayload };
    },
    cacheFilePath: cacheFile,
    nowMs: baseNow + 311_000,
  });
  assert.equal(afterSwr.data.groups[0].buckets[0].remainingFraction, 0.84);
  assert.equal(afterSwr.isStale, false);
  assert.equal(refreshedCalls, 1);
});

test('Issue #149: external proxy models passing API_PROVIDER_GOOGLE_GEMINI resolve true family, stay out of official quota pools, and remain in Consumption', async () => {
  const EXT_GPT = 'MODEL_PLACEHOLDER_M1207';
  const NEON = 'MODEL_PLACEHOLDER_M37';
  const fiveHourReset = new Date(Date.now() + 3 * 3600_000).toISOString();
  const weeklyReset = new Date(Date.now() + 96 * 3600_000).toISOString();

  const neonStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 1 },
      createdAt: new Date(createdAtMs).toISOString(),
      completedAt: new Date(createdAtMs + 4_000).toISOString(),
      modelUsage: {
        model: NEON,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '1000000',
        cacheReadTokens: '17500000',
        outputTokens: '500000',
      },
    },
  };
  const extGptStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 2 },
      createdAt: new Date(createdAtMs + 6_000).toISOString(),
      completedAt: new Date(createdAtMs + 10_000).toISOString(),
      modelUsage: {
        model: EXT_GPT,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '1000000',
        cacheReadTokens: '38000000',
        outputTokens: '550000',
      },
    },
  };

  const h = backendHarness({
    summaries: { conv149: { stepCount: 2 } },
    trajectories: {
      conv149: {
        trajectory: {
          steps: [neonStep, extGptStep],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: NEON,
                responseModel: 'gemini-4-neon',
                modelDisplayName: 'Gemini 4 Neon',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: EXT_GPT,
                responseModel: 'gpt-6.2-sol',
                modelDisplayName: 'gpt-6.2-sol · ChatGPT 订阅 (High)',
              },
            },
          ],
        },
      },
    },
    userStatus: {
      email: 'pro@example.com',
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Neon',
            modelId: 'gemini-4-neon',
            modelOrAlias: { model: NEON },
            quotaInfo: { remainingFraction: 0.77, resetTime: fiveHourReset },
          },
          {
            label: 'gpt-6.2-sol · ChatGPT 订阅 (High)',
            modelId: 'agy-ext-gpt-6-2-sol-high',
            modelOrAlias: { model: EXT_GPT },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.77, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.62, resetTime: weeklyReset },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: fiveHourReset },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: weeklyReset },
          ],
        },
      ],
    },
  });

  const extInfo = h.resolveModelInfo(
    EXT_GPT,
    new Map([[EXT_GPT, { modelId: 'agy-ext-gpt-6-2-sol-high', label: 'gpt-6.2-sol · ChatGPT 订阅 (High)', hasOfficialQuota: false }]]),
    'API_PROVIDER_GOOGLE_GEMINI',
    'gpt-6.2-sol · ChatGPT 订阅 (High)',
    'gpt-6.2-sol'
  );
  assert.equal(extInfo.family, 'GPT');
  assert.equal(extInfo.billingChannel, 'external_custom');
  assert.equal(extInfo.externalSource, 'ChatGPT 订阅');

  const p = await h.buildTelemetryPayloadInternal('conv149');
  const geminiPool = p.quotas.pools.find((pool) => pool.poolKey === 'Gemini');
  const claudeGptPool = p.quotas.pools.find((pool) => pool.poolKey === 'Claude & GPT');

  assert.equal(geminiPool.cycle5h.tokens, 19_000_000, 'Gemini pool must include only official Neon tokens');
  assert.equal(geminiPool.cycle5h.calls, 1);
  assert.equal(geminiPool.cycleWeekly.tokens, 19_000_000);
  assert.equal(claudeGptPool.cycle5h.tokens, 0, 'External ChatGPT subscription must not pollute official Claude & GPT pool');
  assert.equal(claudeGptPool.cycleWeekly.tokens, 0);

  // Active pool does not highlight official subscription pools when latest step is external
  assert.equal(p.quotas.activePool.poolKey, 'Unknown');

  // Total consumption and model ranking retain 100% of external + official tokens
  assert.equal(p.consumption.account.totalTokens, 58_550_000);
  assert.equal(p.consumption.account.calls, 2);
  assert.equal(p.modelBreakdown.some((m) => /gpt-6\.2-sol/i.test(`${m.label} ${m.upstreamName || ''}`)), true);

  // Enriched recent step exposes billingChannel
  const step2 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  assert.equal(step2.family, 'GPT');
  assert.equal(step2.billingChannel, 'external_custom');

  // External channels summary surfaces external_custom with cumulative total and source tag
  assert.equal(Array.isArray(p.quotas.externalChannels), true);
  assert.equal(p.quotas.externalChannels.length, 1);
  const extCh = p.quotas.externalChannels[0];
  assert.equal(extCh.channelKey, 'external_custom');
  assert.equal(extCh.runtimeActive, true);
  assert.equal(extCh.hasActivity, true);
  assert.equal(extCh.total.tokens, 39_550_000);
  assert.equal(extCh.total.calls, 1);
  assert.deepEqual(Array.from(extCh.sources), ['ChatGPT 订阅']);
});

test('GetAvailableModels custom-* / LLAMA_WITH_SPECIAL entries and third-party DeepSeek/Kimi models classify as external_custom without polluting Gemini pool', async () => {
  const LOW_CUSTOM_GEMINI = 'MODEL_PLACEHOLDER_M412';
  const DEEPSEEK_SLOT = 'MODEL_PLACEHOLDER_M413';
  const fiveHourReset = new Date(Date.now() + 2 * 3600_000).toISOString();
  const weeklyReset = new Date(Date.now() + 48 * 3600_000).toISOString();

  const h = backendHarness({
    summaries: { convCustom: { stepCount: 2 } },
    trajectories: {
      convCustom: {
        trajectory: {
          steps: [makeStep(1, LOW_CUSTOM_GEMINI), makeStep(2, DEEPSEEK_SLOT)],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: LOW_CUSTOM_GEMINI,
                responseModel: 'gemini-2.5-pro',
                modelDisplayName: 'Gemini 2.5 Pro',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: DEEPSEEK_SLOT,
                responseModel: 'deepseek-r1',
                modelDisplayName: 'DeepSeek R1',
              },
            },
          ],
        },
      },
    },
    availableModels: {
      'custom-gemini-2-5-pro': {
        model: LOW_CUSTOM_GEMINI,
        displayName: 'Gemini 2.5 Pro',
        tokenizerType: 'LLAMA_WITH_SPECIAL',
      },
      'custom-deepseek-r1': {
        model: DEEPSEEK_SLOT,
        displayName: 'DeepSeek R1',
        tokenizerType: 'LLAMA_WITH_SPECIAL',
      },
    },
    userStatus: {
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 3.8 Flash (High)',
            modelId: 'gemini-3.8-flash-high',
            modelOrAlias: { model: FLASH },
            quotaInfo: { remainingFraction: 0.9, resetTime: fiveHourReset },
          },
        ],
      },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: weeklyReset },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: fiveHourReset },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: weeklyReset },
          ],
        },
      ],
    },
  });

  const p = await h.buildTelemetryPayloadInternal('convCustom');
  const geminiPool = p.quotas.pools.find((pool) => pool.poolKey === 'Gemini');
  const claudePool = p.quotas.pools.find((pool) => pool.poolKey === 'Claude & GPT');
  assert.equal(geminiPool.cycle5h.tokens, 0, 'custom-* Gemini proxy model must not enter official Gemini pool');
  assert.equal(claudePool.cycle5h.tokens, 0);

  const deepseekStep = p.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  assert.equal(deepseekStep.family, 'Other', 'DeepSeek with API_PROVIDER_GOOGLE_GEMINI must resolve to Other, not Gemini');
  assert.equal(deepseekStep.billingChannel, 'external_custom');

  assert.equal(p.quotas.externalChannels.length, 1);
  assert.equal(p.quotas.externalChannels[0].channelKey, 'external_custom');
  assert.equal(p.quotas.externalChannels[0].total.calls, 2);
  assert.equal(p.quotas.externalChannels[0].total.tokens, 11_000);

  // Offline historical external Claude / GLM without ' · ' source suffix and after proxy shutdown
  const offlineClaudeInfo = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M414',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Claude Sonnet 4.6',
    'claude-sonnet-4-6'
  );
  assert.equal(offlineClaudeInfo.family, 'Claude');
  assert.equal(offlineClaudeInfo.billingChannel, 'external_custom');
  assert.equal(offlineClaudeInfo.externalSource, '');

  const offlineGlmInfo = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M415',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'GLM-4.7',
    'glm-4.7'
  );
  assert.equal(offlineGlmInfo.family, 'Other');
  assert.equal(offlineGlmInfo.billingChannel, 'external_custom');
});

test('Gemini API BYOK and Vertex AI ADC channels isolate live steps, persist in ledger t[21], skip historical backfill, and preserve official ANTHROPIC_VERTEX/OPENAI_VERTEX subscription steps', async () => {
  const [
    { splitStepForStorage, buildSlimStepFromAccounting },
    { attachStepAccountOwners },
    { readCliBillingProviderMode },
  ] = await Promise.all([
    import('../backend/storage/ledger/codec.mjs'),
    import('../backend/scanner/trajectory-steps.mjs'),
    import('../backend/upstream/rpc.mjs'),
  ]);

  // 0. Ambient OS env vars (GEMINI_API_KEY / GOOGLE_GENAI_USE_VERTEXAI) must NEVER trigger external channels
  assert.equal(
    readCliBillingProviderMode({
      GEMINI_API_KEY: 'AIzaSyAmbientEnvVarForOtherTools',
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GEMINI_CONFIG_DIR: '/non-existent-test-cli-dir',
    }),
    ''
  );

  // 1. Ledger tuple t[21] round-trips billingChannel cleanly while keeping 'official' null in compact storage
  const { accountingTuple: packedExt } = splitStepForStorage({
    createdAtMs,
    modelKey: FLASH,
    responseModel: 'gemini-2.5-pro',
    inputTokens: 1000,
    cacheReadTokens: 2000,
    outputTokens: 300,
    accountName: 'byok@example.com',
    billingChannel: 'gemini_api',
  });
  assert.equal(packedExt[21], 'gemini_api');
  const unpackedExt = buildSlimStepFromAccounting(packedExt);
  assert.equal(unpackedExt.billingChannel, 'gemini_api');

  const { accountingTuple: packedOfficial } = splitStepForStorage({
    createdAtMs,
    modelKey: FLASH,
    billingChannel: 'official',
  });
  assert.equal(packedOfficial[21], null);
  assert.equal(buildSlimStepFromAccounting(packedOfficial).billingChannel, undefined);

  // 2. attachStepAccountOwners stamps recent live steps but never retroactively stamps cold historical steps (>10m old)
  const nowMs = Date.now();
  const coldOldStep = { createdAtMs: nowMs - 3600_000, modelKey: FLASH };
  const liveRecentStep = { createdAtMs: nowMs - 15_000, modelKey: FLASH };
  const stampedCold = attachStepAccountOwners(
    [coldOldStep, liveRecentStep],
    null,
    'byok@example.com',
    'byok@example.com',
    'gemini_api'
  );
  assert.equal(stampedCold[0].billingChannel, undefined, 'Historical >10m cold step must not be stamped as BYOK');
  assert.equal(stampedCold[1].billingChannel, 'gemini_api', 'Fresh live step must be stamped with active BYOK channel');

  // 3. Runtime Gemini API Key active (GetGeminiApiKeyStatus) isolates live Gemini steps and exposes keySuffix
  const fiveHourReset = new Date(nowMs + 2 * 3600_000).toISOString();
  const weeklyReset = new Date(nowMs + 72 * 3600_000).toISOString();
  const hByok = backendHarness({
    summaries: { convByok: { stepCount: 1 } },
    trajectories: { convByok: { trajectory: { steps: [makeStep(1, FLASH)] } } },
    geminiApiKeyStatus: {
      active: true,
      hasSavedKey: true,
      savedKeySuffix: '9xQz',
    },
    userStatus: {
      email: 'byok@example.com',
      isUsingLocalGeminiApiKey: true,
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1, resetTime: weeklyReset },
          ],
        },
      ],
    },
  });
  const pByok = await hByok.buildTelemetryPayloadInternal('convByok');
  assert.equal(pByok.quotas.pools.find((p) => p.poolKey === 'Gemini').cycle5h.tokens, 0);
  const geminiApiCh = pByok.quotas.externalChannels.find((c) => c.channelKey === 'gemini_api');
  assert.ok(geminiApiCh);
  assert.equal(geminiApiCh.keySuffix, '9xQz');
  assert.equal(geminiApiCh.runtimeActive, true);
  assert.equal(geminiApiCh.total.tokens, 5_500);

  // 3b. Rotating to a new Gemini API key suffix resets cumulative total until new calls arrive
  hByok.state.geminiApiKeyStatus = {
    active: true,
    hasSavedKey: true,
    savedKeySuffix: '4kLm',
    savedKeyLength: 39,
  };
  const pByokRotated = await hByok.buildTelemetryPayloadInternal('convByok', true);
  const rotatedCh = pByokRotated.quotas.externalChannels.find((c) => c.channelKey === 'gemini_api');
  assert.ok(rotatedCh);
  assert.equal(rotatedCh.keySuffix, '4kLm');
  assert.equal(rotatedCh.total.tokens, 0, 'Changing Gemini API key must reset cumulative total');
  assert.equal(rotatedCh.hasActivity, false);

  // 4. Official subscription steps routed via API_PROVIDER_ANTHROPIC_VERTEX / API_PROVIDER_OPENAI_VERTEX remain 'official' when isAdc is false
  const CLAUDE_SONNET = 'MODEL_CLAUDE_4_5_SONNET';
  const GPT_OSS = 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM';
  const vertexRoutedSteps = [
    {
      ...makeStep(1, CLAUDE_SONNET),
      metadata: {
        ...makeStep(1, CLAUDE_SONNET).metadata,
        modelUsage: {
          model: CLAUDE_SONNET,
          apiProvider: 'API_PROVIDER_ANTHROPIC_VERTEX',
          inputTokens: '1000',
          cacheReadTokens: '2000',
          outputTokens: '500',
        },
      },
    },
    {
      ...makeStep(2, GPT_OSS),
      metadata: {
        ...makeStep(2, GPT_OSS).metadata,
        sourceTrajectoryStepInfo: { stepIndex: 2 },
        modelUsage: {
          model: GPT_OSS,
          apiProvider: 'API_PROVIDER_OPENAI_VERTEX',
          inputTokens: '1000',
          cacheReadTokens: '1000',
          outputTokens: '500',
        },
      },
    },
  ];
  const hOfficialSub = backendHarness({
    summaries: { convSub: { stepCount: 2 } },
    trajectories: { convSub: { trajectory: { steps: vertexRoutedSteps } } },
    userStatus: {
      email: 'sub@example.com',
      isAdc: false,
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1, resetTime: weeklyReset },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0.88, resetTime: fiveHourReset },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.75, resetTime: weeklyReset },
          ],
        },
      ],
    },
  });
  const pSub = await hOfficialSub.buildTelemetryPayloadInternal('convSub');
  assert.equal(
    pSub.quotas.externalChannels ?? null,
    null,
    'Official ANTHROPIC_VERTEX / OPENAI_VERTEX must never trigger Vertex AI external channel'
  );
  assert.equal(pSub.quotas.pools.find((p) => p.poolKey === 'Claude & GPT').cycle5h.tokens, 6_000);

  // 4b. Dormant MODEL_PRICING_TYPE_BYOK on a Gemini model while GetGeminiApiKeyStatus.active is false must NOT show Gemini API
  const hDormantByok = backendHarness({
    summaries: { convDormant: { stepCount: 1 } },
    trajectories: { convDormant: { trajectory: { steps: [makeStep(1, FLASH)] } } },
    geminiApiKeyStatus: {
      active: false,
      hasSavedKey: false,
      savedKeySuffix: '',
    },
    availableModels: {
      'gemini-2.5-flash': {
        model: FLASH,
        displayName: 'Gemini 2.5 Flash',
        pricingType: 'MODEL_PRICING_TYPE_BYOK',
      },
    },
    userStatus: {
      email: 'sub@example.com',
      isUsingLocalGeminiApiKey: false,
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: weeklyReset },
          ],
        },
      ],
    },
  });
  const pDormant = await hDormantByok.buildTelemetryPayloadInternal('convDormant');
  assert.equal(pDormant.quotas.externalChannels ?? null, null);
  assert.equal(pDormant.quotas.pools.find((p) => p.poolKey === 'Gemini').cycle5h.tokens, 5_500);

  // 5. Real GCP Vertex AI ADC mode (userStatus.isAdc === true) isolates live steps into vertex_ai channel
  const hAdc = backendHarness({
    summaries: { convAdc: { stepCount: 1 } },
    trajectories: { convAdc: { trajectory: { steps: [makeStep(1, FLASH)] } } },
    userStatus: {
      email: 'adc@example.com',
      isAdc: true,
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1, resetTime: weeklyReset },
          ],
        },
      ],
    },
  });
  const pAdc = await hAdc.buildTelemetryPayloadInternal('convAdc');
  assert.equal(pAdc.quotas.pools.find((p) => p.poolKey === 'Gemini').cycle5h.tokens, 0);
  const vertexCh = pAdc.quotas.externalChannels.find((c) => c.channelKey === 'vertex_ai');
  assert.ok(vertexCh);
  assert.equal(vertexCh.isAdc, true);
  assert.equal(vertexCh.total.tokens, 5_500);
});

function externalUsageFixture(options) {
  const h = backendHarness({
    summaries: { conv: { stepCount: 1 } },
    trajectories: { conv: { trajectory: { steps: [makeStep(1, FLASH)] } } },
    ...options,
  });
  return {
    state: h.state,
    async read() {
      const payload = await h.buildTelemetryPayloadInternal('conv', true);
      return payload.quotas.externalChannels?.[0];
    },
  };
}

test('Gemini API totals survive missing host and key status but reset after confirmed deactivation', async () => {
  const user = { email: 'byok@example.com', isUsingLocalGeminiApiKey: true };
  const key = { active: true, savedKeySuffix: '9xQz', savedKeyLength: 39 };
  const { state, read } = externalUsageFixture({ userStatus: user, geminiApiKeyStatus: key });
  assert.equal((await read()).total.tokens, 5_500);

  state.geminiApiKeyStatus = new Error('key status timeout');
  assert.equal((await read()).total.tokens, 5_500);
  state.userStatus = { email: user.email };
  assert.equal((await read()).total.tokens, 5_500);
  state.userStatus = null;
  assert.equal(await read(), undefined);
  state.userStatus = user;
  state.geminiApiKeyStatus = { active: true, savedKeySuffix: key.savedKeySuffix };
  assert.equal((await read()).total.tokens, 5_500);
  state.geminiApiKeyStatus = key;
  const recovered = await read();
  assert.equal(recovered.sinceMs, 0);
  assert.equal(recovered.total.tokens, 5_500);

  state.userStatus = { email: user.email, isUsingLocalGeminiApiKey: false };
  state.geminiApiKeyStatus = { active: false };
  assert.equal(await read(), undefined);
  state.userStatus = user;
  state.geminiApiKeyStatus = key;
  assert.equal((await read()).total.tokens, 0);
});

test('Vertex AI totals survive missing host or account details but reset on an ADC account switch', async () => {
  const user = { email: 'adc@example.com', isAdc: true };
  const { state, read } = externalUsageFixture({
    userStatus: user,
    availableModels: {
      'custom-gemini': { model: 'custom-gemini', displayName: 'Gemini · Vertex AI' },
    },
  });
  assert.equal((await read()).total.tokens, 5_500);
  state.userStatus = null;
  assert.equal(await read(), undefined);
  state.userStatus = { isAdc: true };
  assert.equal((await read()).total.tokens, 5_500);
  state.userStatus = user;
  const recovered = await read();
  assert.equal(recovered.sinceMs, 0);
  assert.equal(recovered.total.tokens, 5_500);

  state.userStatus = { ...user, email: 'another@example.com' };
  assert.ok((await read()).sinceMs > 0);
});

test('QuotaPoolsWidget renders external channel rows strictly on demand, suppresses them in single-pool filter mode, and reconciles externalChannels updates', async () => {
  const [{ createMockDom }, { QuotaPoolsWidget }, { i18nStore, setI18nLanguage }] = await Promise.all([
    import('./mock-dom.mjs'),
    import('../src/components/widgets/QuotaPoolsWidget.js'),
    import('../src/i18n/index.js'),
  ]);

  const prevDoc = globalThis.document;
  const prevLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;
  setI18nLanguage('zh-CN');

  try {
    const baseData = {
      account: { tierName: 'Google AI Pro', planName: 'Pro' },
      settings: { quotaDisplayMode: 'remaining' },
      quotas: {
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            family: 'Gemini',
            isAvailable: true,
            usedPct: 20,
            remainingPct: 80,
            weeklyUsedPct: 35,
            weeklyRemainingPct: 65,
          },
        ],
        externalChannels: [],
      },
    };

    const widget = QuotaPoolsWidget({ compactHover: false });
    widget.refs.update({ data: baseData, minuteTick: 1 });
    assert.equal(widget.refs.extChannelsListEl.hidden, true);
    assert.equal(widget.el.querySelectorAll('.quota-ext-channel-row').length, 0);

    const withExtData = {
      ...baseData,
      quotas: {
        ...baseData.quotas,
        externalChannels: [
          {
            channelKey: 'external_custom',
            runtimeActive: true,
            hasActivity: true,
            sources: ['ChatGPT 订阅'],
            models: ['gpt-6.2-sol'],
            total: { calls: 167, tokens: 39_550_000, costUsd: 14.8 },
          },
          {
            channelKey: 'gemini_api',
            runtimeActive: true,
            hasActivity: false,
            keySuffix: '9xQz',
            models: [],
            sources: [],
            total: { calls: 0, tokens: 0, costUsd: 0 },
          },
          {
            channelKey: 'vertex_ai',
            runtimeActive: true,
            hasActivity: true,
            isAdc: true,
            models: ['gemini-2.5-pro'],
            sources: [],
            total: { calls: 8, tokens: 480_000, costUsd: 1.6 },
          },
        ],
      },
    };

    assert.equal(
      isEquivalentTelemetry(baseData, withExtData),
      false,
      'telemetryReconcile must detect quotas.externalChannels additions/updates'
    );

    widget.refs.update({ data: withExtData, minuteTick: 1 });
    assert.equal(widget.refs.extChannelsListEl.hidden, false);
    const rows = widget.el.querySelectorAll('.quota-ext-channel-row');
    assert.equal(rows.length, 3);
    assert.equal(widget.el.querySelector('.quota-ext-dot'), null);
    assert.equal(widget.el.querySelector('.quota-ext-badge'), null);
    assert.equal(rows[0].querySelector('.quota-ext-title').textContent, '外部自接入');
    assert.equal(rows[0].querySelector('.quota-ext-sub').textContent, '· ChatGPT 订阅');
    assert.equal(rows[0].querySelector('.quota-ext-right').textContent, '总 39.5M ($14.80)');
    assert.equal(rows[1].querySelector('.quota-ext-title').textContent, 'Gemini API');
    assert.equal(rows[1].querySelector('.quota-ext-sub').textContent, '· ···9xQz');
    assert.equal(rows[1].querySelector('.quota-ext-right').textContent, '暂无调用');
    assert.equal(rows[2].querySelector('.quota-ext-title').textContent, 'Vertex AI');
    assert.equal(rows[2].querySelector('.quota-ext-sub').textContent, '· ADC');
    assert.equal(rows[2].querySelector('.quota-ext-right').textContent, '总 480.0k ($1.60)');

    // Single-pool hover filter suppresses external channel summary rows
    widget.refs.setFilterPoolFamily('gemini');
    assert.equal(widget.refs.extChannelsListEl.hidden, true);
    assert.equal(widget.el.querySelectorAll('.quota-ext-channel-row').length, 0);
  } finally {
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
  }
});

test('Issue #188: quota_current combines current model 5h + weekly into one dynamic slot across capsule, Pro Argon fallback, CLI statusLine, and host DOM model switch', async () => {
  const {
    TOPBAR_SLOT_KEYS,
    getDefaultCapsuleSlotConfig,
    getDefaultCliSlotConfig,
    normalizeCliStatusLineSlots,
    normalizeTopbarCapsuleSlots,
    resolveMetricStageFamilyForKey,
  } = await import('../shared/settings-normalization.mjs');
  const {
    applyHostSelectedModelToQuotas,
    resolveCapsuleQuotaSlotPct,
    resolveCurrentModelQuotaPair,
    resolveQuotaPoolKeyFromModelText,
    resolveQuotaSlotWindowCapabilities,
  } = await import('../shared/telemetry-display-rules.mjs');
  const {
    normalizeCapsuleSlotConfigs,
    normalizeCliSlotConfigs,
    resolveCapsuleSlotConfig,
    resolveCliSlotConfig,
  } = await import('../shared/settings-normalization.mjs');
  const { getCapsuleMetricOptions, resolveCapsuleMetricPresentation } = await import(
    '../src/registries/metricRegistry.js'
  );
  const { formatCliPreviewSlot } = await import(
    '../src/features/settings/cliStatuslinePreview.js'
  );
  const { formatCliStatusLineCapsule } = await import('../backend/cli/render.mjs');
  const { readHostComposerSelectedModel } = await import(
    '../src/components/layout/overlayHostAnchors.js'
  );
  const { createMockDom } = await import('./mock-dom.mjs');
  const { setI18nLanguage } = await import('../src/i18n/index.js');

  const prevLocale = 'zh-CN';
  setI18nLanguage('zh-CN');

  // 1. Registry & normalization registration for unified quota slots (quota_current, gemini_quota, claude_quota, argon_weekly)
  assert.equal(TOPBAR_SLOT_KEYS.includes('quota_current'), true);
  assert.equal(TOPBAR_SLOT_KEYS.includes('gemini_quota'), true);
  assert.equal(TOPBAR_SLOT_KEYS.includes('claude_quota'), true);
  assert.equal(TOPBAR_SLOT_KEYS.includes('quota_5h'), false);
  assert.equal(TOPBAR_SLOT_KEYS.includes('quota_weekly'), false);
  assert.deepEqual(
    normalizeTopbarCapsuleSlots(['tps', 'quota_current', 'gemini_quota', 'claude_quota', 'context']),
    ['tps', 'quota_current', 'gemini_quota', 'claude_quota', 'context']
  );
  assert.deepEqual(
    normalizeCliStatusLineSlots(['tps', 'quota_current', 'gemini_quota', 'claude_quota']),
    ['tps', 'quota_current', 'gemini_quota', 'claude_quota']
  );
  assert.equal(resolveMetricStageFamilyForKey('quota_current'), 'quota');
  assert.equal(resolveMetricStageFamilyForKey('gemini_quota'), 'quota');
  assert.equal(resolveMetricStageFamilyForKey('claude_quota'), 'quota');
  assert.equal(getDefaultCapsuleSlotConfig('quota_current').graphic, 'ring');
  assert.equal(getDefaultCapsuleSlotConfig('quota_current').quotaWindow, 'both');
  assert.equal(getDefaultCapsuleSlotConfig('gemini_quota').quotaWindow, 'both');
  assert.equal(getDefaultCapsuleSlotConfig('claude_quota').quotaWindow, 'both');
  assert.equal(getDefaultCliSlotConfig('quota_current').graphic, 'pill');
  assert.equal(getDefaultCliSlotConfig('quota_current').quotaWindow, 'both');

  // Per-slot quotaWindow persists in capsuleSlotConfigs and cliSlotConfigs when non-default
  const normCapCfg = normalizeCapsuleSlotConfigs({
    quota_current: { density: 'full', graphic: 'ring', quotaWindow: '5h' },
    gemini_quota: { density: 'full', graphic: 'ring', quotaWindow: 'weekly' },
    claude_quota: { density: 'full', graphic: 'ring', quotaWindow: 'both' },
  });
  assert.equal(normCapCfg.quota_current.quotaWindow, '5h');
  assert.equal(normCapCfg.gemini_quota.quotaWindow, 'weekly');
  assert.equal(normCapCfg.claude_quota, undefined, 'default both config omits redundant entry');
  assert.equal(
    resolveCapsuleSlotConfig('quota_current', { capsuleSlotConfigs: normCapCfg }).quotaWindow,
    '5h'
  );
  const normCliCfg = normalizeCliSlotConfigs({
    gemini_quota: { density: 'full', graphic: 'pill', quotaWindow: '5h' },
  });
  assert.equal(resolveCliSlotConfig('gemini_quota', { cliSlotConfigs: normCliCfg }).quotaWindow, '5h');

  const geminiPool = {
    poolKey: 'Gemini',
    poolLabel: 'Gemini',
    family: 'Gemini',
    isAvailable: true,
    has5h: true,
    hasWeekly: true,
    remainingPct: 88,
    weeklyRemainingPct: 64,
  };
  const claudePool = {
    poolKey: 'Claude & GPT',
    poolLabel: 'Claude & GPT',
    family: 'Claude & GPT',
    isAvailable: true,
    has5h: true,
    hasWeekly: true,
    remainingPct: 32,
    weeklyRemainingPct: 59,
  };
  const argonWeeklyOnlyPool = {
    poolKey: 'Argon',
    poolLabel: 'Gemini 4 Argon',
    family: 'Argon',
    isAvailable: true,
    has5h: false,
    hasWeekly: true,
    remainingPct: null,
    weeklyRemainingPct: 42,
  };

  const ultraQuotas = { activePool: geminiPool, pools: [geminiPool, claudePool] };
  const proQuotas = {
    activePool: geminiPool,
    pools: [geminiPool, argonWeeklyOnlyPool, claudePool],
  };

  // Picker exposes unified quota_current, gemini_quota, claude_quota and hides legacy split keys unless selected
  const opts = getCapsuleMetricOptions({ quotas: ultraQuotas });
  assert.equal(opts.some((o) => o.value === 'quota_current'), true);
  assert.equal(opts.some((o) => o.value === 'gemini_quota'), true);
  assert.equal(opts.some((o) => o.value === 'claude_quota'), true);
  assert.equal(opts.some((o) => o.value === 'gemini_5h'), false);
  assert.equal(opts.some((o) => o.value === 'claude_weekly'), false);
  const optsWithLegacy = getCapsuleMetricOptions({
    quotas: ultraQuotas,
    selectedSlots: ['gemini_5h'],
  });
  assert.equal(optsWithLegacy.some((o) => o.value === 'gemini_5h'), true);

  // Dynamic multi-window capability detection: only pools with both 5h & weekly expose window selector
  assert.deepEqual(resolveQuotaSlotWindowCapabilities('quota_current', proQuotas), {
    has5h: true,
    hasWeekly: true,
    hasMultipleWindows: true,
  });
  assert.deepEqual(resolveQuotaSlotWindowCapabilities('gemini_quota', proQuotas), {
    has5h: true,
    hasWeekly: true,
    hasMultipleWindows: true,
  });
  assert.deepEqual(resolveQuotaSlotWindowCapabilities('claude_quota', proQuotas), {
    has5h: true,
    hasWeekly: true,
    hasMultipleWindows: true,
  });
  assert.deepEqual(resolveQuotaSlotWindowCapabilities('argon_weekly', proQuotas), {
    has5h: false,
    hasWeekly: true,
    hasMultipleWindows: false,
  });
  // Weekly-only account suppresses window selector on quota_current as well
  const weeklyOnlyQuotas = { activePool: argonWeeklyOnlyPool, pools: [argonWeeklyOnlyPool] };
  assert.deepEqual(resolveQuotaSlotWindowCapabilities('quota_current', weeklyOnlyQuotas), {
    has5h: false,
    hasWeekly: true,
    hasMultipleWindows: false,
  });

  // Per-slot quotaWindow switches between both / 5h / weekly on quota_current, gemini_quota, claude_quota
  const claudeView = applyHostSelectedModelToQuotas(ultraQuotas, 'Claude Opus 5.5');
  const c5hSingle = resolveCapsuleMetricPresentation(
    'quota_current',
    { hasTelemetry: true, quotas: claudeView },
    32.67,
    { slotConfig: { density: 'full', graphic: 'ring', quotaWindow: '5h' } }
  );
  const cWkSingle = resolveCapsuleMetricPresentation(
    'quota_current',
    { hasTelemetry: true, quotas: claudeView },
    32.67,
    { slotConfig: { density: 'full', graphic: 'ring', quotaWindow: 'weekly' } }
  );
  assert.equal(c5hSingle.prefix, 'C5h');
  assert.equal(c5hSingle.text, '32%');
  assert.equal(cWkSingle.prefix, 'C周');
  assert.equal(cWkSingle.text, '59%');

  const gemBoth = resolveCapsuleMetricPresentation(
    'gemini_quota',
    { hasTelemetry: true, quotas: claudeView },
    32.67,
    { slotConfig: { density: 'full', graphic: 'ring', quotaWindow: 'both' } }
  );
  assert.equal(gemBoth.prefix, 'G5h');
  assert.equal(gemBoth.text, '88% · 周 64%');
  const gemWkOnly = resolveCapsuleMetricPresentation(
    'gemini_quota',
    { hasTelemetry: true, quotas: claudeView },
    32.67,
    { slotConfig: { density: 'full', graphic: 'ring', quotaWindow: 'weekly' } }
  );
  assert.equal(gemWkOnly.prefix, 'G周');
  assert.equal(gemWkOnly.text, '64%');

  // 2. Active Gemini -> single slot "G5h 88% · 周 64%", compact text "88/64", ring uses tighter pct (64)
  const gFull = resolveCapsuleMetricPresentation(
    'quota_current',
    { hasTelemetry: true, quotas: ultraQuotas },
    32.67
  );
  assert.equal(gFull.prefix, 'G5h');
  assert.equal(gFull.text, '88% · 周 64%');
  assert.equal(gFull.barPct, 64);

  const gCompactText = resolveCapsuleMetricPresentation(
    'quota_current',
    { hasTelemetry: true, quotas: ultraQuotas },
    32.67,
    { slotConfig: { density: 'compact', graphic: 'text' } }
  );
  assert.equal(gCompactText.prefix, '');
  assert.equal(gCompactText.text, '88/64');

  // 3. Switching host Composer model selector to Claude / GPT flips to "C5h 32% · 周 59%" without mutating original pools
  assert.notEqual(claudeView, ultraQuotas);
  assert.equal(ultraQuotas.activePool, geminiPool, 'original quotas object must remain untouched');
  assert.equal(claudeView.pools, ultraQuotas.pools, 'full pools list preserved for hover preview');
  const cFull = resolveCapsuleMetricPresentation(
    'quota_current',
    { hasTelemetry: true, quotas: claudeView },
    32.67
  );
  assert.equal(cFull.prefix, 'C5h');
  assert.equal(cFull.text, '32% · 周 59%');
  assert.equal(cFull.barPct, 32);
  assert.equal(resolveQuotaPoolKeyFromModelText('GPT-5.4', ultraQuotas), 'Claude & GPT');

  // Same-pool model selection returns exact same reference (zero redundant allocation)
  assert.equal(applyHostSelectedModelToQuotas(ultraQuotas, 'Gemini 4 Neon Extra High'), ultraQuotas);

  // 4. Pro Argon weekly-only pool: never fabricates 5h; even if quotaWindow is 'both' or '5h', cleanly shows A周 42%
  const proArgonView = applyHostSelectedModelToQuotas(proQuotas, 'Gemini 4 Argon');
  assert.equal(proArgonView.activePool.poolKey, 'Argon');
  const pFullBoth = resolveCapsuleMetricPresentation(
    'quota_current',
    { hasTelemetry: true, quotas: proArgonView },
    32.67,
    { slotConfig: { density: 'full', graphic: 'ring', quotaWindow: 'both' } }
  );
  assert.equal(pFullBoth.prefix, 'A周');
  assert.equal(pFullBoth.text, '42%');
  assert.equal(pFullBoth.barPct, 42);
  const pFull5hFallback = resolveCapsuleMetricPresentation(
    'quota_current',
    { hasTelemetry: true, quotas: proArgonView },
    32.67,
    { slotConfig: { density: 'full', graphic: 'ring', quotaWindow: '5h' } }
  );
  assert.equal(pFull5hFallback.prefix, 'A周');
  assert.equal(pFull5hFallback.text, '42%');

  // Ultra account without separate Argon pool maps Argon to shared Gemini pool
  assert.equal(resolveQuotaPoolKeyFromModelText('Gemini 4 Argon', ultraQuotas), 'Gemini');

  // 5. Empty/Unknown active pool gracefully falls back to first available pool
  const emptyActiveQuotas = {
    activePool: { poolKey: 'Unknown', isAvailable: false, remainingPct: null, weeklyRemainingPct: null },
    pools: [geminiPool, claudePool],
  };
  assert.equal(resolveCapsuleQuotaSlotPct(emptyActiveQuotas, 'quota_current'), 64);
  assert.equal(resolveCurrentModelQuotaPair(emptyActiveQuotas).d5h.roundedPct, 88);
  assert.equal(resolveCurrentModelQuotaPair(emptyActiveQuotas).dWk.roundedPct, 64);

  // 6. CLI statusLine terminal renderer + Settings CLI preview respect per-slot quotaWindow
  const cliGemini = formatCliStatusLineCapsule(
    { hasTelemetry: true, stepCount: 2, tps: 50, usedPct: 25, quotas: ultraQuotas },
    { slots: ['quota_current'], language: 'zh-CN', color: false }
  );
  assert.match(cliGemini, /G5h 88% · 周 64%/);

  const cliClaudeWk = formatCliStatusLineCapsule(
    { hasTelemetry: true, stepCount: 2, tps: 50, usedPct: 25, quotas: claudeView },
    {
      slots: ['quota_current'],
      language: 'zh-CN',
      color: false,
      settings: { cliSlotConfigs: { quota_current: { density: 'full', graphic: 'pill', quotaWindow: 'weekly' } } },
    }
  );
  assert.match(cliClaudeWk, /C周 59%/);

  const cliPreview = formatCliPreviewSlot('quota_current', {
    quotas: claudeView,
    settings: { cliSlotConfigs: { quota_current: { density: 'full', graphic: 'pill', quotaWindow: '5h' } } },
  });
  assert.equal(cliPreview.prefix, 'C5h ');
  assert.equal(cliPreview.text, '32%');

  // 7. Host DOM model-selector-trigger live reader + O(1) cached button fast path
  const prevDoc = globalThis.document;
  const dom = createMockDom();
  globalThis.document = dom.document;
  try {
    const triggerBtn = dom.document.createElement('button');
    triggerBtn.setAttribute('data-testid', 'model-selector-trigger');
    triggerBtn.textContent = 'Gemini 4 Neon Extra High';
    dom.document.body.appendChild(triggerBtn);

    const firstRead = readHostComposerSelectedModel(null, null, null);
    assert.equal(firstRead.text, 'Gemini 4 Neon Extra High');
    assert.equal(firstRead.btn, triggerBtn);

    // Mutate button text as if user selected Claude in Composer dropdown
    triggerBtn.textContent = 'Claude Opus 5.5';
    const secondRead = readHostComposerSelectedModel(null, null, firstRead.btn);
    assert.equal(secondRead.text, 'Claude Opus 5.5');
    assert.equal(secondRead.btn, triggerBtn);
  } finally {
    globalThis.document = prevDoc;
    setI18nLanguage(prevLocale);
  }
});
