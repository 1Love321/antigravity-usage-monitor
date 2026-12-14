import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createTrajectoryCacheStore } from '../backend/storage/cache/store.mjs';
import {
  TSL_SEARCH_MAX_PROMPTS_CHARS,
  collectConversationArtifactNames,
  extractConversationSearchDoc,
  sanitizeFtsSearchQuery,
  searchLedgerSqliteFile,
  tslBackfillSearchIndexInDb,
  tslEnsureSearchSchema,
} from '../backend/storage/ledger/search.mjs';
import { splitStepForStorage } from '../backend/storage/ledger/codec.mjs';
import { dispatchBridgeApiRequest } from '../backend/api/router.mjs';
import {
  parseCliUsageArgs,
  renderCliSearchOutput,
  runCliSessionSearch,
} from '../cli-usage.mjs';
import { createMockDom } from './mock-dom.mjs';

const CLI_USAGE_SCRIPT = fileURLToPath(new URL('../cli-usage.mjs', import.meta.url));

function makeStep(stepIndex, overrides = {}) {
  return {
    stepIndex,
    createdAtMs: Date.parse('2026-12-01T10:00:00Z') + stepIndex * 5000,
    isCompactionStep: false,
    isComplete: true,
    speedSampleEligible: true,
    hasVisibleText: true,
    hasToolCalls: false,
    modelKey: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
    responseModel: 'gemini-2.5-pro',
    modelDisplayName: 'Gemini 2.5 Pro',
    inputTokens: 1000,
    cacheReadTokens: 2000,
    outputTokens: 300,
    thinkingTokens: 100,
    responseTokens: 200,
    ...overrides,
  };
}

test('SQLite FTS5 search matches Chinese/English across title, prompt, artifact, workspace, and filters by source', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'um-fts-match-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sqliteFilePath = join(dir, 'trajectory_store.sqlite');
  const brainDir = join(dir, 'brain');
  const cid1 = '11111111-1111-4111-8111-111111111111';
  const cid2 = '22222222-2222-4222-8222-222222222222';
  const cid3 = '33333333-3333-4333-8333-333333333333';

  // Seed artifact files for cid2 (including noise files that MUST be ignored)
  mkdirSync(join(brainDir, cid2, '.system_generated', 'logs'), { recursive: true });
  mkdirSync(join(brainDir, cid2, 'scratch'), { recursive: true });
  mkdirSync(join(brainDir, cid2, 'reports'), { recursive: true });
  writeFileSync(join(brainDir, cid2, 'implementation_plan.md'), '# Huge dump should never be read\n' + 'x'.repeat(200_000));
  writeFileSync(join(brainDir, cid2, 'implementation_plan.md.metadata.json'), '{}');
  writeFileSync(join(brainDir, cid2, 'implementation_plan.md.resolved.0'), 'old');
  writeFileSync(join(brainDir, cid2, 'reports', '配额核销设计图.png'), 'png');
  writeFileSync(join(brainDir, cid2, '.system_generated', 'logs', 'hidden_secret.txt'), 'secret');
  writeFileSync(join(brainDir, cid2, 'scratch', 'temp_scratch.txt'), 'temp');

  const artifactText = collectConversationArtifactNames(cid2, [brainDir]);
  assert.ok(artifactText.includes('implementation_plan.md'));
  assert.ok(artifactText.includes('reports/配额核销设计图.png'));
  assert.equal(artifactText.includes('.metadata.json'), false);
  assert.equal(artifactText.includes('.resolved'), false);
  assert.equal(artifactText.includes('hidden_secret.txt'), false);
  assert.equal(artifactText.includes('temp_scratch.txt'), false);

  const store = createTrajectoryCacheStore({
    sqliteFilePath,
    enableSqlite: true,
    brainDirs: [brainDir],
  });

  store.setCachedTrajectory(cid1, {
    title: '排查配额状态机延迟核销',
    appSource: 'standalone',
    workspaceUri: 'file:///F:/repos/antigravity-usage-monitor',
    lastModifiedMs: 1_790_000_100_000,
    steps: [
      makeStep(1, { turnPromptClean: '先看一下配额池的基本结构' }),
      makeStep(4, { turnPromptClean: '为什么双窗口斜率比在低余额时触发提前转正？请分析 reservation tracker' }),
    ],
  });
  store.setCachedTrajectory(cid2, {
    title: 'CLI Refactor',
    appSource: 'cli',
    workspaceUri: 'file:///home/dev/backend-gateway',
    lastModifiedMs: 1_790_000_200_000,
    steps: [
      makeStep(2, { turnPromptClean: 'Optimize SQLite WAL polling latency on headless Linux' }),
    ],
  });
  store.setCachedTrajectory(cid3, {
    title: 'IDE Remote Workspace Check',
    appSource: 'ide',
    workspaceUri: 'file:///Users/dev/quantum-ledger-workbench',
    lastModifiedMs: 1_790_000_300_000,
    steps: [
      makeStep(1, { turnPromptClean: 'Check SSH tunnel reconnect loop' }),
    ],
  });
  assert.equal(store.flushTrajectoryCacheNow(), true);

  // 1. 5-char CJK title match via FTS5 trigram
  const rTitle = store.searchSessions({ query: '配额状态机' });
  assert.equal(rTitle.ok, true);
  assert.equal(rTitle.engine, 'fts5');
  assert.equal(rTitle.results.length, 1);
  assert.equal(rTitle.results[0].cascadeId, cid1);
  assert.equal(rTitle.results[0].matchedIn, 'title');
  assert.equal(rTitle.results[0].appSource, 'app');
  assert.ok(rTitle.results[0].matchRanges.length >= 1);

  // 2. 2-char CJK query ("配额") via short fallback hits both cid1 (title) and cid2 (artifact)
  const rShortCjk = store.searchSessions({ query: '配额' });
  assert.equal(rShortCjk.ok, true);
  assert.equal(rShortCjk.results.length, 2);
  assert.deepEqual(
    rShortCjk.results.map((r) => r.cascadeId).sort(),
    [cid1, cid2].sort()
  );

  // 3. Prompt body match returns exact matchedStepIndex (step 4)
  const rPrompt = store.searchSessions({ query: '斜率比 reservation' });
  assert.equal(rPrompt.results.length, 1);
  assert.equal(rPrompt.results[0].cascadeId, cid1);
  assert.equal(rPrompt.results[0].matchedIn, 'prompt');
  assert.equal(rPrompt.results[0].matchedStepIndex, 4);
  assert.match(rPrompt.results[0].snippet, /斜率比/);

  // 4. Artifact basename match (English + CJK)
  const rArtEn = store.searchSessions({ query: 'implementation_plan.md' });
  assert.equal(rArtEn.results.length, 1);
  assert.equal(rArtEn.results[0].cascadeId, cid2);
  assert.equal(rArtEn.results[0].matchedIn, 'artifact');
  assert.equal(rArtEn.results[0].matchedStepIndex, null);

  const rArtZh = store.searchSessions({ query: '核销设计图' });
  assert.equal(rArtZh.results.length, 1);
  assert.equal(rArtZh.results[0].cascadeId, cid2);
  assert.equal(rArtZh.results[0].matchedIn, 'artifact');

  // 5. Workspace path match + source filter
  const rWs = store.searchSessions({ query: 'quantum-ledger' });
  assert.equal(rWs.results.length, 1);
  assert.equal(rWs.results[0].cascadeId, cid3);
  assert.equal(rWs.results[0].matchedIn, 'workspace');
  assert.equal(rWs.results[0].appSource, 'ide');

  const rCliOnly = store.searchSessions({ query: '配额', source: 'cli' });
  assert.equal(rCliOnly.results.length, 1);
  assert.equal(rCliOnly.results[0].cascadeId, cid2);

  // 6. Cold metadata-only update preserves previously indexed prompts_text
  const reopened = createTrajectoryCacheStore({
    sqliteFilePath,
    enableSqlite: true,
    brainDirs: [brainDir],
  });
  const coldEntry = reopened.getCachedTrajectory(cid1);
  assert.equal(reopened.isConversationCold(cid1), true);
  reopened.setCachedTrajectory(cid1, { ...coldEntry, title: '排查配额状态机延迟核销 v2' });
  assert.equal(reopened.flushTrajectoryCacheNow(), true);
  const afterColdMeta = reopened.searchSessions({ query: '斜率比' });
  assert.equal(afterColdMeta.results.length, 1);
  assert.equal(afterColdMeta.results[0].title, '排查配额状态机延迟核销 v2');
  assert.equal(afterColdMeta.results[0].matchedStepIndex, 4);
});

test('FTS5 query sanitization prevents syntax injection and handles punctuation safely', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'um-fts-inject-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqliteFilePath = join(dir, 'trajectory_store.sqlite');
  const store = createTrajectoryCacheStore({ sqliteFilePath, enableSqlite: true, brainDirs: [] });
  const cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  store.setCachedTrajectory(cid, {
    title: 'Fix foo-bar:baz* "quoted" OR NOT (test) ^100',
    appSource: 'cli',
    steps: [makeStep(1, { turnPromptClean: 'Handle NEAR/5 + {braces} AND "quotes" safely' })],
  });
  assert.equal(store.flushTrajectoryCacheNow(), true);

  const dangerousQueries = [
    'foo-bar:baz*',
    '"quoted"',
    'OR NOT (test)',
    '^100',
    'NEAR/5',
    '""" AND OR NOT () * ^ : + \0',
    'title:secret OR 1=1',
  ];
  for (const q of dangerousQueries) {
    const res = store.searchSessions({ query: q });
    assert.equal(res.ok, true, `Must not throw for query: ${q}`);
    assert.ok(Array.isArray(res.results));
  }
  assert.equal(store.searchSessions({ query: 'foo-bar:baz*' }).results.length, 1);
  assert.equal(store.searchSessions({ query: '"quoted"' }).results.length, 1);
  assert.equal(store.searchSessions({ query: 'NEAR/5' }).results.length, 1);
  assert.equal(sanitizeFtsSearchQuery('   \0  ').query, '');
});

test('extractConversationSearchDoc deduplicates prompts and enforces strict 16 KB cap', () => {
  const steps = [];
  // Duplicate prompts should only appear once
  steps.push(makeStep(1, { turnPromptClean: 'Repeated prompt alpha' }));
  steps.push(makeStep(2, { turnPromptClean: 'Repeated prompt alpha' }));
  // 20 large distinct prompts (> 40 KB total) must cap strictly at 16 KB
  for (let i = 3; i <= 25; i += 1) {
    steps.push(
      makeStep(i, {
        turnPromptClean: `Turn_${i}_` + 'A'.repeat(2500),
        rawLargeToolDump: 'NEVER_INDEX_THIS_DUMP_' + 'Z'.repeat(50_000),
      })
    );
  }
  const doc = extractConversationSearchDoc({
    cascadeId: '44444444-4444-4444-8444-444444444444',
    meta: { title: 'Cap Test', appSource: 'cli' },
    steps,
    brainDirs: [],
  });
  assert.ok(doc.promptsText.length <= TSL_SEARCH_MAX_PROMPTS_CHARS);
  assert.equal(doc.promptsText.split('Repeated prompt alpha').length - 1, 1);
  assert.equal(doc.promptsText.includes('NEVER_INDEX_THIS_DUMP'), false);
});

test('bounded incremental backfill indexes pre-existing ledger rows without stalling and skips already-redacted rows', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'um-fts-backfill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqliteFilePath = join(dir, 'trajectory_store.sqlite');

  // Create a legacy trajectory_store.sqlite WITHOUT session_search_docs / session_search_fts
  const db = new DatabaseSync(sqliteFilePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE conversations (
      cascade_id TEXT PRIMARY KEY,
      lower_id TEXT NOT NULL UNIQUE,
      is_archived INTEGER NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      write_seq INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL
    );
    CREATE TABLE steps (
      cascade_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      accounting_json TEXT NOT NULL,
      detail_json TEXT,
      PRIMARY KEY (cascade_id, pos)
    );
    INSERT INTO ledger_meta VALUES ('schema_version', '1'), ('ledger_epoch', '1'), ('last_write_seq', '5');
  `);

  const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');

  const rows = [
    { cid: 'c1', archived: 0, seq: 1, ts: 1000, title: 'Oldest alpha', prompt: 'legacy alpha token' },
    { cid: 'c2', archived: 0, seq: 2, ts: 2000, title: 'Second beta', prompt: 'legacy beta token' },
    { cid: 'c3', archived: 1, seq: 3, ts: 3000, title: '[Deleted Session]', prompt: '' },
    { cid: 'c4', archived: 0, seq: 4, ts: 4000, title: 'Fourth gamma', prompt: 'legacy gamma token' },
    { cid: 'c5', archived: 0, seq: 5, ts: 5000, title: 'Newest delta', prompt: 'legacy delta token' },
  ];
  for (const r of rows) {
    insConv.run(r.cid, r.cid, r.archived, 1, r.seq, r.ts, JSON.stringify({ title: r.title, appSource: 'standalone' }));
    const { accountingTuple, detailObj } = splitStepForStorage(
      makeStep(1, r.prompt ? { turnPromptClean: r.prompt } : {})
    );
    insStep.run(r.cid, 0, JSON.stringify(accountingTuple), detailObj ? JSON.stringify(detailObj) : null);
  }
  db.close();

  // First call with maxBackfill: 2 only indexes the 2 newest rows (c5, c4)
  const pass1 = searchLedgerSqliteFile(sqliteFilePath, {
    query: 'delta',
    maxBackfill: 2,
    brainDirs: [],
  });
  assert.equal(pass1.backfill.indexed, 2);
  assert.equal(pass1.backfill.remaining, 3);
  assert.equal(pass1.results.length, 1);
  assert.equal(pass1.results[0].cascadeId, 'c5');

  // Second & third calls drain remaining rows cleanly
  const pass2 = searchLedgerSqliteFile(sqliteFilePath, { query: 'beta', maxBackfill: 2, brainDirs: [] });
  assert.equal(pass2.backfill.indexed, 2);
  assert.equal(pass2.backfill.remaining, 1);

  const pass3 = searchLedgerSqliteFile(sqliteFilePath, { query: 'alpha', maxBackfill: 2, brainDirs: [] });
  assert.equal(pass3.backfill.indexed, 1);
  assert.equal(pass3.backfill.remaining, 0);
  assert.equal(pass3.results.length, 1);
  assert.equal(pass3.results[0].cascadeId, 'c1');

  // Already-redacted row c3 MUST NOT appear in search
  const redactedSearch = searchLedgerSqliteFile(sqliteFilePath, { query: 'Deleted Session', brainDirs: [] });
  assert.equal(redactedSearch.results.length, 0);
});

test('redaction and deletion immediately scrub search index and FTS5 postings so redacted prompts never leak', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'um-fts-redact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqliteFilePath = join(dir, 'trajectory_store.sqlite');
  const brainDir = join(dir, 'brain');
  const secretCid = '55555555-5555-4555-8555-555555555555';
  const keepCid = '66666666-6666-4666-8666-666666666666';
  const movedCid = '77777777-7777-4777-8777-777777777777';

  mkdirSync(join(brainDir, secretCid), { recursive: true });
  writeFileSync(join(brainDir, secretCid, 'confidential_key_audit.md'), 'secret');

  const store = createTrajectoryCacheStore({
    sqliteFilePath,
    enableSqlite: true,
    brainDirs: [brainDir],
  });
  store.setCachedTrajectory(secretCid, {
    title: '机密客户配额排查',
    appSource: 'standalone',
    workspaceUri: 'file:///F:/private/vault-project',
    steps: [makeStep(2, { turnPromptClean: '请检查机密令牌 TOPSECRET_ALPHA_999 泄漏问题' })],
  });
  store.setCachedTrajectory(keepCid, {
    title: '公开配额统计优化',
    appSource: 'cli',
    steps: [makeStep(1, { turnPromptClean: '优化普通统计聚合性能' })],
  });
  assert.equal(store.flushTrajectoryCacheNow(), true);

  // Confirm searchable before redaction
  assert.equal(store.searchSessions({ query: 'TOPSECRET_ALPHA_999' }).results.length, 1);
  assert.equal(store.searchSessions({ query: 'confidential_key_audit' }).results.length, 1);
  assert.equal(store.searchSessions({ query: '机密客户' }).results.length, 1);

  // Redact secretCid
  const redRes = store.redactConversations([secretCid]);
  assert.equal(redRes.ok, true);
  assert.equal(redRes.redactedConversations, 1);

  // MUST NOT leak via title, prompt, artifact, workspace, or placeholder title!
  for (const leaked of ['TOPSECRET_ALPHA_999', 'confidential_key_audit', '机密客户', 'vault-project', 'Deleted Session']) {
    const r = store.searchSessions({ query: leaked });
    assert.equal(r.results.length, 0, `Redacted conversation leaked via query: ${leaked}`);
  }
  // Unredacted session remains searchable
  assert.equal(store.searchSessions({ query: '普通统计聚合' }).results.length, 1);

  // Verify FTS5 integrity & direct MATCH returns 0 rows
  const rawDb = new DatabaseSync(sqliteFilePath, { readOnly: true });
  try {
    const rawHits = rawDb
      .prepare('SELECT rowid FROM session_search_fts WHERE session_search_fts MATCH ?')
      .all('"TOPSECRET_ALPHA_999"');
    assert.equal(rawHits.length, 0);
  } finally {
    rawDb.close();
  }

  // Rekey (cross-client move migration) transfers search doc cleanly to new UUID
  const rk = store.rekeyConversations([
    { fromCascadeId: keepCid, toCascadeId: movedCid, patchMeta: { appSource: 'standalone' } },
  ]);
  assert.equal(rk.rekeyedCount, 1);
  const afterRekey = store.searchSessions({ query: '普通统计聚合' });
  assert.equal(afterRekey.results.length, 1);
  assert.equal(afterRekey.results[0].cascadeId, movedCid);
  assert.equal(afterRekey.results[0].appSource, 'app');
});

test('GET /api/sessions/search route, compatibility fallback, and cli-usage.mjs search --json E2E', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'um-fts-api-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const geminiDir = join(dir, '.gemini');
  const cliBrain = join(geminiDir, 'antigravity-cli', 'brain');
  const sqliteFilePath = join(dataDir, 'trajectory_store.sqlite');
  const cidCli = '88888888-8888-4888-8888-888888888888';
  const cidApp = '99999999-9999-4999-8999-999999999999';

  mkdirSync(join(cliBrain, cidCli), { recursive: true });
  writeFileSync(join(cliBrain, cidCli, 'quota_migration_plan.md'), '# plan');

  const store = createTrajectoryCacheStore({
    sqliteFilePath,
    enableSqlite: true,
    brainDirs: [cliBrain],
  });
  store.setCachedTrajectory(cidCli, {
    title: 'CLI 配额诊断',
    appSource: 'cli',
    workspaceUri: 'file:///srv/cli-agent',
    lastModifiedMs: 1_790_500_000_000,
    steps: [makeStep(3, { turnPromptClean: '排查配额状态机超时与重试问题' })],
  });
  store.setCachedTrajectory(cidApp, {
    title: 'Desktop 配额诊断',
    appSource: 'standalone',
    workspaceUri: 'file:///F:/desktop-app',
    lastModifiedMs: 1_790_600_000_000,
    steps: [makeStep(1, { turnPromptClean: '检查桌面端配额状态机渲染' })],
  });
  assert.equal(store.flushTrajectoryCacheNow(), true);

  // 1. GET /api/sessions/search
  const apiRes = await dispatchBridgeApiRequest(
    '/api/sessions/search',
    'GET',
    { q: '配额状态机', source: 'cli', limit: '5' },
    { sessionOptions: { sqliteFilePath, geminiDir } }
  );
  assert.equal(apiRes.status, 200);
  const apiBody = JSON.parse(apiRes.body);
  assert.equal(apiBody.ok, true);
  assert.equal(apiBody.results.length, 1);
  assert.equal(apiBody.results[0].cascadeId, cidCli);
  assert.equal(apiBody.results[0].matchedIn, 'prompt');
  assert.equal(apiBody.results[0].matchedStepIndex, 3);

  // 2. POST /api/settings compatibility fallback
  const compatRes = await dispatchBridgeApiRequest(
    '/api/settings',
    'POST',
    { __sessionManagerAction: 'search', payload: { q: 'quota_migration_plan.md' } },
    { sessionOptions: { sqliteFilePath, geminiDir } }
  );
  assert.equal(compatRes.status, 200);
  const compatBody = JSON.parse(compatRes.body);
  assert.equal(compatBody.results.length, 1);
  assert.equal(compatBody.results[0].matchedIn, 'artifact');

  // 3. CLI argument parsing
  const parsedArgs = parseCliUsageArgs(['search', '配额状态机', '--source', 'cli', '-n', '15', '--json']);
  assert.equal(parsedArgs.error, '');
  assert.equal(parsedArgs.view, 'search');
  assert.equal(parsedArgs.search, '配额状态机');
  assert.equal(parsedArgs.source, 'cli');
  assert.equal(parsedArgs.limit, 15);
  assert.equal(parsedArgs.json, true);
  assert.ok(parseCliUsageArgs(['search']).error);

  // 4. Real subprocess E2E: node cli-usage.mjs search "配额状态机" --source cli -n 15 --json
  const stdout = execFileSync(
    process.execPath,
    [CLI_USAGE_SCRIPT, 'search', '配额状态机', '--source', 'cli', '-n', '15', '--json'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        USAGE_MONITOR_DATA_DIR: dataDir,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
      },
      timeout: 15000,
    }
  );
  const cliJson = JSON.parse(stdout);
  assert.equal(cliJson.view, 'search');
  assert.equal(cliJson.query, '配额状态机');
  assert.equal(cliJson.source, 'cli');
  assert.equal(cliJson.total, 1);
  assert.equal(cliJson.results[0].cascadeId, cidCli);
  assert.equal(cliJson.results[0].matchedIn, 'prompt');
  assert.equal(cliJson.results[0].matchedStepIndex, 3);

  // 5. ANSI render helper (color & no-color)
  const searchData = runCliSessionSearch({
    query: '配额状态机',
    dataDir,
    geminiBase: geminiDir,
    limit: 10,
  });
  const ansiOut = renderCliSearchOutput(searchData, { language: 'zh-CN', color: true, width: 90 });
  assert.match(ansiOut, /本地记忆检索/);
  assert.match(ansiOut, /\x1b\[/);
  assert.match(ansiOut, /提问命中 #3/);
  const plainOut = renderCliSearchOutput(searchData, { language: 'en-US', color: false, ascii: true, width: 90 });
  assert.match(plainOut, /Session Search/);
  assert.equal(/\x1b\[/.test(plainOut), false);
});

test('SessionManagerCard integrates debounced FTS5 prompt/artifact hits into the single unified session list with native action-bar checkbox toggle', async (t) => {
  const dom = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  let card = null;
  t.after(() => {
    try {
      card?.destroy();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  });

  const { setI18nLanguage } = await import('../src/i18n/index.js');
  const { SessionManagerCard } = await import('../src/components/settings/SessionManagerCard.js');
  setI18nLanguage('zh-CN');

  const cidCatalogPromptHit = '11111111-1111-4111-8111-111111111111';
  const cidLedgerArtifactHit = '22222222-2222-4222-8222-222222222222';
  const cidCatalogUnmatched = '33333333-3333-4333-8333-333333333333';

  const searchCalls = [];
  const pendingResolvers = [];
  const openedConversations = [];

  card = SessionManagerCard({
    loadList: async () => ({
      clients: [{ id: 'desktop', exists: true, totalSizeBytes: 3072 }],
      runningClients: { checked: true, desktop: false, cli: false, ide_legacy: false },
      sessions: [
        {
          clientId: 'desktop',
          sessionId: cidCatalogPromptHit,
          title: 'Local Session One',
          workspaceName: 'repo',
          lastModifiedMs: 1_790_600_000_000,
          sizeBytes: 2048,
          canDelete: true,
        },
        {
          clientId: 'desktop',
          sessionId: cidCatalogUnmatched,
          title: 'Unrelated Session',
          workspaceName: 'other',
          lastModifiedMs: 1_790_000_000_000,
          sizeBytes: 1024,
          canDelete: true,
        },
      ],
      counts: { total: 2, byClient: { desktop: 2 }, totalSizeBytes: 3072 },
      warnings: [],
    }),
    searchSessions: (params) => {
      searchCalls.push(params);
      return new Promise((resolve) => {
        pendingResolvers.push(resolve);
      });
    },
    onOpenConversation: (cid, item) => {
      openedConversations.push({ cid, item });
    },
  });

  await card.refs.ensureLoaded();

  // 1. Layout check: .smgr-search-row has ONLY search input + sort select, and .smgr-fts-section does not exist
  const searchRow = card.el.querySelector('.smgr-search-row');
  assert.ok(searchRow);
  assert.equal(searchRow.children.length, 2);
  assert.ok(searchRow.children[0].classList.contains('smgr-search-wrap'));
  assert.ok(searchRow.children[1].classList.contains('smgr-sort-select'));
  assert.equal(card.el.querySelector('.smgr-fts-section'), null);
  assert.equal(card.el.querySelector('.smgr-fts-toggle'), null);

  // 2. Native inline checkbox toggle sits in .smgr-action-right beside hideIdxBtn
  const actionRight = card.el.querySelector('.smgr-action-right');
  assert.ok(actionRight);
  assert.equal(card.refs.ftsToggleBtn.parentNode, actionRight);
  assert.ok(card.refs.ftsToggleBtn.classList.contains('smgr-inline-toggle'));
  assert.equal(card.refs.ftsToggleBtn.getAttribute('aria-pressed'), 'true');
  assert.ok(card.refs.ftsToggleBtn.querySelector('.select-checkbox.smgr-inline-check.is-checked'));
  assert.match(card.refs.ftsToggleBtn.textContent, /含提问和产物/);

  // 3. 1-char query must NOT trigger full-text search
  card.refs.searchInput.value = '配';
  card.refs.searchInput.dispatchEvent({ type: 'input', target: card.refs.searchInput });
  assert.equal(searchCalls.length, 0);

  // 4. Trigger query #1 ("配额"): while pending with 0 local title matches, unified list shows calm searching state
  card.refs.searchInput.value = '配额';
  card.refs.searchInput.dispatchEvent({ type: 'input', target: card.refs.searchInput });
  assert.match(card.refs.listEl.querySelector('.smgr-empty')?.textContent || '', /正在检索提问正文和产物/);
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(searchCalls.length, 1);
  assert.equal(searchCalls[0].q, '配额');
  assert.equal(searchCalls[0].limit, 50);

  // 5. Trigger query #2 ("配额状态机") before query #1 resolves
  card.refs.searchInput.value = '配额状态机';
  card.refs.searchInput.dispatchEvent({ type: 'input', target: card.refs.searchInput });
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(searchCalls.length, 2);
  assert.equal(searchCalls[1].q, '配额状态机');

  // Resolve query #2 FIRST with catalog prompt hit (XSS-laden snippet) + ledger-only artifact hit
  pendingResolvers[1]({
    ok: true,
    query: '配额状态机',
    total: 2,
    results: [
      {
        cascadeId: cidCatalogPromptHit,
        title: 'Local Session One',
        appSource: 'app',
        workspacePath: '/srv/repo',
        updatedAtMs: 1_790_600_000_000,
        stepCount: 6,
        matchedIn: 'prompt',
        matchedStepIndex: 3,
        snippet: '<img src=x onerror=alert(1)> 排查配额状态机问题',
        matchRanges: [{ start: 31, end: 36 }],
      },
      {
        cascadeId: cidLedgerArtifactHit,
        title: 'CLI 配额归档排查',
        appSource: 'cli',
        workspacePath: '/srv/demo',
        updatedAtMs: 1_790_500_000_000,
        stepCount: 4,
        matchedIn: 'artifact',
        matchedStepIndex: null,
        snippet: 'reports/配额状态机核销图.png',
        matchRanges: [{ start: 8, end: 13 }],
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));

  // Resolve STALE query #1 AFTER query #2 — MUST be ignored!
  pendingResolvers[0]({
    ok: true,
    query: '配额',
    total: 1,
    results: [
      {
        cascadeId: 'stale-old-result',
        title: 'Stale Result',
        appSource: 'app',
        matchedIn: 'title',
        snippet: 'Stale 配额',
        matchRanges: [{ start: 6, end: 8 }],
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));

  // 6. Verify single unified .smgr-list renders both hits with inline excerpts, safe <mark>, and proper delete guards
  const rows = card.refs.listEl.querySelectorAll('.smgr-item');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].getAttribute('data-session-id'), cidCatalogPromptHit);
  assert.equal(rows[1].getAttribute('data-session-id'), cidLedgerArtifactHit);

  // Catalog session hit keeps enabled checkbox; ledger-only hit has disabled checkbox + "仅账本" badge
  assert.equal(rows[0].querySelector('.smgr-checkbox').hasAttribute('disabled'), false);
  assert.equal(rows[1].querySelector('.smgr-checkbox').hasAttribute('disabled'), true);
  assert.match(rows[1].textContent, /仅账本/);

  // Verify inline match tags, XSS-safe text + <mark> nodes, and zero injected <img> elements
  assert.equal(card.refs.listEl.querySelectorAll('img').length, 0);
  assert.equal(rows[0].querySelector('.smgr-fts-tag')?.textContent, '提问 #3');
  assert.equal(rows[1].querySelector('.smgr-fts-tag')?.textContent, '产物');
  const marks = card.refs.listEl.querySelectorAll('mark.smgr-fts-mark');
  assert.equal(marks.length, 2);
  assert.equal(marks[0].textContent, '配额状态机');
  assert.equal(marks[1].textContent, '配额状态机');
  assert.ok(rows[0].textContent.includes('<img src=x onerror=alert(1)>'));

  // 7. Clicking "明细" opens StepsDetailView WITHOUT toggling row selection checkbox
  const openBtn = rows[0].querySelector('.smgr-fts-open-btn');
  assert.ok(openBtn);
  openBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(openedConversations.length, 1);
  assert.equal(openedConversations[0].cid, cidCatalogPromptHit);
  assert.equal(rows[0].classList.contains('is-checked'), false);

  // 8. Unchecking the native inline toggle hides prompt/artifact-only matches immediately
  card.refs.ftsToggleBtn.dispatchEvent({ type: 'click', target: card.refs.ftsToggleBtn });
  assert.equal(card.refs.ftsToggleBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(card.refs.ftsToggleBtn.querySelector('.select-checkbox.is-checked'), null);
  assert.equal(card.refs.listEl.querySelectorAll('.smgr-item').length, 0);
  assert.match(card.refs.listEl.querySelector('.smgr-empty')?.textContent || '', /未发现匹配的本地会话/);

  // 9. Re-checking the toggle triggers immediate FTS search and restores unified rows
  card.refs.ftsToggleBtn.dispatchEvent({ type: 'click', target: card.refs.ftsToggleBtn });
  assert.equal(card.refs.ftsToggleBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(searchCalls.length, 3);
  pendingResolvers[2]({
    ok: true,
    query: '配额状态机',
    total: 1,
    results: [
      {
        cascadeId: cidCatalogPromptHit,
        title: 'Local Session One',
        appSource: 'app',
        matchedIn: 'prompt',
        matchedStepIndex: 3,
        snippet: '排查配额状态机问题',
        matchRanges: [{ start: 2, end: 7 }],
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(card.refs.listEl.querySelectorAll('.smgr-item').length, 1);
  assert.equal(
    card.refs.listEl.querySelector('.smgr-item')?.getAttribute('data-session-id'),
    cidCatalogPromptHit
  );
});

test('guarded session_search_docs_au trigger upgrades legacy DBs, preserves FTS5 integrity, and streaming backfill skips tool noise', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'um-fts-perf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqliteFilePath = join(dir, 'trajectory_store.sqlite');

  const db = new DatabaseSync(sqliteFilePath);
  t.after(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
  });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE conversations (
      cascade_id TEXT PRIMARY KEY,
      lower_id TEXT NOT NULL UNIQUE,
      is_archived INTEGER NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      write_seq INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL
    );
    CREATE TABLE steps (
      cascade_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      accounting_json TEXT NOT NULL,
      detail_json TEXT,
      PRIMARY KEY (cascade_id, pos)
    );
    INSERT INTO ledger_meta VALUES ('schema_version', '1'), ('ledger_epoch', '1'), ('last_write_seq', '2');
  `);

  // Initialize schema, then downgrade trigger to legacy unguarded form to test automatic upgrade.
  tslEnsureSearchSchema(db);
  db.exec(`
    DROP TRIGGER session_search_docs_au;
    CREATE TRIGGER session_search_docs_au AFTER UPDATE ON session_search_docs BEGIN
      INSERT INTO session_search_fts(session_search_fts, rowid, title, prompts_text, artifact_names, workspace_path)
      VALUES ('delete', old.doc_id, old.title, old.prompts_text, old.artifact_names, old.workspace_path);
      INSERT INTO session_search_fts(rowid, title, prompts_text, artifact_names, workspace_path)
      VALUES (new.doc_id, new.title, new.prompts_text, new.artifact_names, new.workspace_path);
    END;
  `);

  tslEnsureSearchSchema(db);
  const auTrigger = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'session_search_docs_au'")
    .get();
  assert.match(String(auTrigger?.sql || ''), /WHEN\s+old\.title\s+IS\s+NOT\s+new\.title/i);

  // Seed one conversation with tool-only `contextChannels.systemPrompt` rows plus >20 KB of prompts
  // and one conversation with mixed-case ASCII 2-char token ("UI") + CJK 2-char token ("配额").
  const cidBig = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const cidShort = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');

  insConv.run(cidBig, cidBig, 0, 40, 1, 2000, JSON.stringify({ title: 'Mega Stream Session', appSource: 'cli' }));
  for (let p = 0; p < 40; p += 1) {
    const acc = JSON.stringify([p + 1, 2000 + p * 1000, 100, 200, 50, 10, 0.01, 'M1']);
    const det =
      p % 2 === 0
        ? JSON.stringify({ contextChannels: { systemPrompt: 'SYSTEM_NOISE_NEVER_INDEX' }, toolCalls: [{ name: 'read_file' }] })
        : JSON.stringify({ turnPromptClean: `PromptTurn_${p}_` + 'X'.repeat(1400) });
    insStep.run(cidBig, p, acc, det);
  }

  insConv.run(cidShort, cidShort, 0, 1, 2, 3000, JSON.stringify({ title: 'Fix UI 配额 badge', appSource: 'standalone' }));
  insStep.run(
    cidShort,
    0,
    JSON.stringify([1, 3000, 100, 200, 50, 10, 0.01, 'M1']),
    JSON.stringify({ turnPromptClean: 'Inspect UI alignment' })
  );

  const bf = tslBackfillSearchIndexInDb(db, { maxBatch: 10, brainDirs: [] });
  assert.equal(bf.indexed, 2);
  assert.equal(bf.remaining, 0);

  const bigDoc = db.prepare('SELECT prompts_text FROM session_search_docs WHERE lower_id = ?').get(cidBig);
  assert.ok(bigDoc.prompts_text.length <= TSL_SEARCH_MAX_PROMPTS_CHARS);
  assert.ok(bigDoc.prompts_text.includes('PromptTurn_1_'));
  assert.equal(bigDoc.prompts_text.includes('SYSTEM_NOISE_NEVER_INDEX'), false);

  // Metadata-only update must leave FTS5 integrity intact and search results unchanged
  db.prepare('UPDATE session_search_docs SET updated_at_ms = 999999, step_count = 99, source_write_seq = 50 WHERE lower_id = ?').run(cidBig);
  db.exec("INSERT INTO session_search_fts(session_search_fts) VALUES('integrity-check');");
  db.close();

  // Verify both pure non-ASCII 2-char ("配额") and case-insensitive ASCII 2-char ("ui") queries hit accurately
  const rCjk2 = searchLedgerSqliteFile(sqliteFilePath, { query: '配额', brainDirs: [] });
  assert.equal(rCjk2.results.length, 1);
  assert.equal(rCjk2.results[0].cascadeId, cidShort);

  const rAscii2 = searchLedgerSqliteFile(sqliteFilePath, { query: 'ui', brainDirs: [] });
  assert.equal(rAscii2.results.length, 1);
  assert.equal(rAscii2.results[0].cascadeId, cidShort);

  const rNoise = searchLedgerSqliteFile(sqliteFilePath, { query: 'SYSTEM_NOISE_NEVER_INDEX', brainDirs: [] });
  assert.equal(rNoise.results.length, 0);
});
