import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import {
  MEASUREMENT_VERSION,
  MODEL_IDENTITY_VERSION,
  MIN_SPEED_DURATION_SECONDS,
  MIN_MEAN_OUTPUT_TOKENS,
  parseIsoMs,
  normalizeCachedStep,
  speedMetric,
  streamSpeedMetric,
  createSpeedAccumulator,
  accumulateSpeed,
  finishSpeed,
  summarizeSpeed,
  summarizeTtft,
  roundMetric,
} from '../backend/metrics/measurement.mjs';
import {
  CACHE_MISS_REASON_KEYS,
  CACHE_MISS_MIN_PROMPT_TOKENS,
  CACHE_MISS_MIN_UNCACHED_INPUT_TOKENS,
  CACHE_MISS_LOW_HIT_RATE_PCT,
  CACHE_MISS_DROP_PP,
  CACHE_STATIC_CHANNEL_FIELDS,
  formatCacheDiagnosisSig,
  diagnoseStepCacheMiss,
  createCacheAttributionTracker,
  createCacheMissAccumulator,
  accumulateCacheDiagnosis,
  finalizeCacheMissSummary,
  mergeCacheMissSummaries,
  annotateStepsWithCacheDiagnosis,
} from '../backend/metrics/cache-attribution.mjs';
import { extractContextBreakdown } from '../backend/metrics/context.mjs';
import {
  classifyStepAnomalyError,
  estimateImageGenStepUsage,
  inferCompactionStepModels,
} from '../backend/metrics/model-evidence.mjs';
import { extractModelSteps } from '../backend/metrics/model-steps.mjs';
import {
  extractLatestTaskSteps,
  summarizeToolCall,
} from '../backend/metrics/tool-summary.mjs';
import {
  getMaxMeaningfulStepIndex,
  isDaemonBackgroundTaskStep,
  extractActiveBackgroundTasks,
  extractLiveActivity,
  parseSwarmWorkerRole,
  isParkedOnSwarmWait,
  extractSwarmMetaFromSteps,
} from '../backend/metrics/activity.mjs';

export const DEFAULT_METRICS_BINDINGS = {
  MEASUREMENT_VERSION,
  MODEL_IDENTITY_VERSION,
  MIN_SPEED_DURATION_SECONDS,
  MIN_MEAN_OUTPUT_TOKENS,
  parseIsoMs,
  CACHE_MISS_REASON_KEYS,
  CACHE_MISS_MIN_PROMPT_TOKENS,
  CACHE_MISS_MIN_UNCACHED_INPUT_TOKENS,
  CACHE_MISS_LOW_HIT_RATE_PCT,
  CACHE_MISS_DROP_PP,
  CACHE_STATIC_CHANNEL_FIELDS,
  formatCacheDiagnosisSig,
  diagnoseStepCacheMiss,
  createCacheAttributionTracker,
  createCacheMissAccumulator,
  accumulateCacheDiagnosis,
  finalizeCacheMissSummary,
  mergeCacheMissSummaries,
  annotateStepsWithCacheDiagnosis,
  extractContextBreakdown,
  classifyStepAnomalyError,
  estimateImageGenStepUsage,
  extractModelSteps,
  inferCompactionStepModels,
  normalizeCachedStep,
  speedMetric,
  streamSpeedMetric,
  createSpeedAccumulator,
  accumulateSpeed,
  finishSpeed,
  summarizeSpeed,
  summarizeTtft,
  extractLatestTaskSteps,
  summarizeToolCall,
  getMaxMeaningfulStepIndex,
  isDaemonBackgroundTaskStep,
  extractActiveBackgroundTasks,
  extractLiveActivity,
  parseSwarmWorkerRole,
  isParkedOnSwarmWait,
  extractSwarmMetaFromSteps,
  roundMetric,
};
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';

const REAL_CATALOG_RAW = JSON.parse(
  fs.readFileSync(new URL('../../../pricing-catalog.json', import.meta.url), 'utf8')
);
const DEFAULT_BUNDLED_CATALOG = {
  schemaVersion: 1,
  pricing: REAL_CATALOG_RAW.pricing,
  placeholders: REAL_CATALOG_RAW.placeholders,
};

export const BACKEND_MODULE_FILES = [
  '../shared/settings-normalization.mjs',
  '../shared/currency-catalog.mjs',
  '../shared/telemetry-display-rules.mjs',
  '../shared/window-bridge-protocol.mjs',
  '../shared/host-i18n-protocol.mjs',
  '../shared/host-theme.mjs',
  '../shared/workspace-uri.mjs',
  '../shared/prompt-clean.mjs',
  '../shared/cli-usage-triggers.mjs',
  '../backend/core/fs-atomic.mjs',
  '../backend/core/paths.mjs',
  '../backend/core/environment.mjs',
  '../backend/core/runtime-version.mjs',
  '../backend/settings/schema.mjs',
  '../backend/core/http-helpers.mjs',
  '../backend/proxy/system-proxy.mjs',
  '../backend/proxy/tunnel.mjs',
  '../backend/storage/sqlite/client.mjs',
  '../backend/storage/ledger/codec.mjs',
  '../backend/storage/cache/json-files.mjs',
  '../backend/storage/ledger/read.mjs',
  '../backend/storage/ledger/search.mjs',
  '../backend/storage/ledger/store.mjs',
  '../backend/storage/cache/store.mjs',
  '../backend/storage/cache/local-store.mjs',
  '../backend/pricing/catalog.mjs',
  '../backend/pricing/model-pricing.mjs',
  '../backend/sources/external-stats.mjs',
  '../backend/storage/proto-wire.mjs',
  '../backend/storage/sqlite/native-metadata.mjs',
  '../backend/storage/sqlite/native-summary.mjs',
  '../backend/settings/store.mjs',
  '../backend/host/devtools-port-probe.mjs',
  '../backend/host/theme-store.mjs',
  '../backend/host/bundle-fingerprint.mjs',
  '../backend/quota/pools.mjs',
  '../backend/upstream/discovery.mjs',
  '../backend/upstream/endpoints.mjs',
  '../backend/upstream/rpc.mjs',
  '../backend/quota/account-history.mjs',
  '../backend/pricing/fx-rates.mjs',
  '../backend/upstream/proxy-transport.mjs',
  '../backend/host-i18n/http-fetch.mjs',
  '../backend/host-i18n/rules.mjs',
  '../backend/host-i18n/pack-manager.mjs',
  '../backend/host-i18n/runtime-translator.mjs',
  '../backend/sources/conversation-file-snapshot.mjs',
  '../backend/storage/sqlite/native-step.mjs',
  '../backend/storage/sqlite/native-live.mjs',
  '../backend/storage/sqlite/native-trajectory.mjs',
  '../backend/sources/transcript-fallback.mjs',
  '../backend/remote/ssh-probe.mjs',
  '../backend/remote/ide-ssh.mjs',
  '../backend/host-i18n/service.mjs',
  '../backend/launcher/common.mjs',
  '../backend/launcher/windows.mjs',
  '../backend/launcher/posix.mjs',
  '../backend/launcher/configure.mjs',
  '../backend/launcher/ide-argv.mjs',
  '../backend/cli/install.mjs',
  '../backend/cli/usage-hook-config.mjs',
  '../backend/bridge/cloudcode-rewrites.mjs',
  '../backend/bridge/cloudcode-proxy.mjs',
  '../backend/bridge/page-scripts.mjs',
  '../backend/bridge/transports.mjs',
  '../backend/bridge/targets.mjs',
  '../backend/bridge/context-sync.mjs',
  '../backend/bridge/window-rpc.mjs',
  '../backend/bridge/overlay-sync.mjs',
  '../backend/bridge/window-sync.mjs',
  '../backend/bridge/controller.mjs',
  '../backend/bridge/hot-update-diff.mjs',
  '../backend/bridge/hot-update-radar.mjs',
  '../backend/safety/log-format.mjs',
  '../backend/safety/log-reader.mjs',
  '../backend/safety/scanner.mjs',
  '../backend/quota/reservation-math.mjs',
  '../backend/quota/reservation-estimates.mjs',
  '../backend/quota/reservation-observe.mjs',
  '../backend/quota/reservation-tracker.mjs',
  '../backend/scanner/local-sources.mjs',
  '../backend/scanner/trajectory-steps.mjs',
  '../backend/scanner/transcript-recovery.mjs',
  '../backend/scanner/incremental-activity.mjs',
  '../backend/scanner/background-drain.mjs',
  '../backend/scanner/trajectory-refresh.mjs',
  '../backend/scanner/conversation-family.mjs',
  '../backend/scanner/scan-conversations.mjs',
  '../backend/usage/calculation.mjs',
  '../backend/usage/snapshots.mjs',
  '../backend/usage/selected.mjs',
  '../backend/usage/full.mjs',
  '../backend/accounts/credentials.mjs',
  '../backend/accounts/keyring.mjs',
  '../backend/accounts/oauth/native-clients.mjs',
  '../backend/accounts/oauth/requests.mjs',
  '../backend/accounts/login.mjs',
  '../backend/accounts/vault-store.mjs',
  '../backend/accounts/actions.mjs',
  '../backend/telemetry/steps.mjs',
  '../backend/telemetry/agents.mjs',
  '../backend/telemetry/views.mjs',
  '../backend/telemetry/fast-scopes.mjs',
  '../backend/telemetry/service.mjs',
  '../backend/updater/staged-apply.mjs',
  '../backend/updater/plugin-updater.mjs',
  '../backend/api/telemetry.mjs',
  '../backend/api/accounts.mjs',
  '../backend/api/settings.mjs',
  '../backend/api/network-proxy.mjs',
  '../backend/api/developer-radar.mjs',
  '../backend/api/sessions.mjs',
  '../backend/api/router.mjs',
  '../main.mjs',
  '../backend/cli/terminal.mjs',
  '../backend/cli/render.mjs',
];

function loadCombinedBackendSource() {
  return BACKEND_MODULE_FILES.map((relPath) =>
    fs.readFileSync(new URL(relPath, import.meta.url), 'utf8')
  ).join('\n');
}

function stripEsmSyntax(rawSource, mainUrl) {
  return stripModuleSyntax(rawSource).replaceAll('import.meta.url', JSON.stringify(mainUrl));
}

export function backendHarness({
  cache={},
  deepStats=null,
  transcripts={},
  swarmMembers={},
  diskDirs={},
  settings={},
  trajectories={},
  summaries={},
  userStatus={},
  availableModels={},
  geminiApiKeyStatus=null,
  quotaSummary={groups:[]},
  localCatalog=DEFAULT_BUNDLED_CATALOG,
  remoteCatalog=null,
  pluginManifest=null,
  hasGitDir=false,
  gitConfigText=null,
  pluginRootPath=null,
  remoteFetch=null,
  execFileImpl=null,
  virtualFiles=null,
  sourceText=null,
  clock=null,
  timerApi={ setTimeout, clearTimeout },
  metricsImplementation=DEFAULT_METRICS_BINDINGS,
}={}) {
  const mainUrl = pluginRootPath ? `file://${pluginRootPath}/sidecars/panel/main.mjs` : 'file:///test/sidecars/panel/main.mjs';
  const mainPath = pluginRootPath ? `${pluginRootPath}/sidecars/panel/main.mjs` : '/test/sidecars/panel/main.mjs';
  const source = stripEsmSyntax(sourceText ?? loadCombinedBackendSource(), mainUrl);
  const state={calls:[],errors:[],saves:[],settings,trajectories,summaries,transcripts,transcriptMtimeMs:1,swarmMembers,swarmMembersMtimeMs:1,userStatus,geminiApiKeyStatus,quotaSummary,localCatalog,remoteCatalog,pluginManifest,hasGitDir,gitConfigText,deepStats,deepStatsMtimeMs:1,virtualFiles:virtualFiles instanceof Map ? virtualFiles : (virtualFiles ? new Map(Object.entries(virtualFiles)) : null)};
  const vfsKey = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const pendingTmpWrites = new Map();
  const commitSave = (p, s) => {
    const norm = String(p).replace(/\\/g, '/');
    if (state.virtualFiles) {
      state.virtualFiles.set(vfsKey(norm), Buffer.isBuffer(s) ? Buffer.from(s) : Buffer.from(String(s), 'utf8'));
      if (norm.endsWith('/plugin.json') || norm === 'plugin.json') {
        try {
          state.pluginManifest = JSON.parse(Buffer.isBuffer(s) ? s.toString('utf8') : String(s));
        } catch {}
      }
      if (!norm.endsWith('settings.json') && !norm.endsWith('remote_pricing_cache.json')) {
        return;
      }
    }
    const parsed = typeof s === 'string' ? JSON.parse(s) : (Buffer.isBuffer(s) ? JSON.parse(s.toString('utf8')) : s);
    state.saves.push({ path: p, data: parsed });
    if (norm.endsWith('settings.json')) {
      state.settings = parsed;
    }
    if (norm.endsWith('remote_pricing_cache.json')) {
      state.remoteCatalog = parsed;
    }
  };
  const ctx={
    ...DEFAULT_METRICS_BINDINGS, ...metricsImplementation, URL, AbortSignal, Buffer, TextDecoder, ...timerApi, isDeepStrictEqual, inflateRawSync, createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual,
    ...(clock ? { Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [clock()])); }
      static now() { return clock(); }
    } } : {}),
    process:{pid:12345,platform:'win32',env:{ANTIGRAVITY_EXECUTABLE_DATA_DIR:'/test-data',ANTIGRAVITY_LS_ADDRESS:'test.invalid',ANTIGRAVITY_CSRF_TOKEN:'test'}},
    console:{error:m=>state.errors.push(m)},
    chmodSync:()=>{},
    closeSync:()=>{},
    fsyncSync:()=>{},
    openSync:()=>1,
    parentPort:null,
    realpathSync:(p)=>p,
    threadId:0,
    cpSync:(src, dst)=>{
      if (!state.virtualFiles) return;
      const srcKey = vfsKey(src);
      const dstKey = vfsKey(dst);
      if (state.virtualFiles.has(srcKey)) {
        const val = state.virtualFiles.get(srcKey);
        state.virtualFiles.set(dstKey, Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(String(val), 'utf8'));
        return;
      }
      const prefix = `${srcKey}/`;
      for (const [k, val] of [...state.virtualFiles.entries()]) {
        if (k.startsWith(prefix)) {
          state.virtualFiles.set(`${dstKey}/${k.slice(prefix.length)}`, Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(String(val), 'utf8'));
        }
      }
    },
    rmSync:(target)=>{
      if (!state.virtualFiles) return;
      const key = vfsKey(target);
      state.virtualFiles.delete(key);
      const prefix = `${key}/`;
      for (const k of [...state.virtualFiles.keys()]) {
        if (k.startsWith(prefix)) state.virtualFiles.delete(k);
      }
    },
    renameSync:(from, to)=>{
      const key = String(from);
      if (pendingTmpWrites.has(key)) {
        const staged = pendingTmpWrites.get(key);
        pendingTmpWrites.delete(key);
        commitSave(to, staged);
      } else if (state.virtualFiles?.has(vfsKey(from))) {
        const content = state.virtualFiles.get(vfsKey(from));
        state.virtualFiles.delete(vfsKey(from));
        commitSave(to, content);
      }
    },
    unlinkSync:(p)=>{
      pendingTmpWrites.delete(String(p));
    },
    execFile:execFileImpl || ((cmd,args,opts,cb)=>{
      const fn = typeof opts === 'function' ? opts : cb;
      fn(new Error('execFile not mocked'));
    }),
    spawnSync:()=>({status:1,stdout:'',stderr:''}),
    existsSync:p=>{
      const norm = String(p).replace(/\\/g, '/');
      if (state.virtualFiles) {
        const key = vfsKey(norm);
        if (state.virtualFiles.has(key)) return true;
        const prefix = `${key}/`;
        for (const k of state.virtualFiles.keys()) {
          if (k.startsWith(prefix)) return true;
        }
      }
      if (norm.endsWith('settings.json') || norm.endsWith('trajectory_usage_cache.json')) return true;
      if (norm.endsWith('/antigravity/brain/.deep_stats_cache.json')) return Boolean(state.deepStats);
      if (norm.endsWith('pricing-catalog.json')) return Boolean(state.localCatalog);
      if (norm.endsWith('remote_pricing_cache.json')) return Boolean(state.remoteCatalog);
      if (norm.endsWith('plugin.json')) return Boolean(state.pluginManifest);
      if (norm.endsWith('/.system_generated/logs/transcript.jsonl')) {
        const m = norm.match(/\/brain\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i);
        return Boolean(m && state.transcripts?.[m[1]]);
      }
      if (norm.endsWith('/.system_generated/swarm/members.json')) {
        const m = norm.match(/\/brain\/([^/]+)\/\.system_generated\/swarm\/members\.json$/i);
        return Boolean(m && state.swarmMembers?.[m[1]]);
      }
      if (norm.endsWith('/.git')) return Boolean(state.hasGitDir || state.gitConfigText);
      if (norm.endsWith('/.git/config')) return Boolean(state.gitConfigText);
      if (diskDirs && Object.prototype.hasOwnProperty.call(diskDirs, norm)) return true;
      return false;
    },
    mkdirSync:()=>{},
    readdirSync:(p, options)=>{
      const norm = String(p).replace(/\\/g, '/');
      if (diskDirs?.[norm] instanceof Error) throw diskDirs[norm];
      const names = diskDirs && Array.isArray(diskDirs[norm]) ? diskDirs[norm] : [];
      if (!options?.withFileTypes) return names;
      return names.map(name => ({
        name,
        isDirectory: () => Object.prototype.hasOwnProperty.call(diskDirs, `${norm}/${name}`),
        isFile: () => !Object.prototype.hasOwnProperty.call(diskDirs, `${norm}/${name}`),
      }));
    },
    statSync:(p, opts)=>{
      const norm = String(p).replace(/\\/g, '/');
      if (state.virtualFiles) {
        const key = vfsKey(norm);
        if (state.virtualFiles.has(key)) {
          const val = state.virtualFiles.get(key);
          const buf = Buffer.isBuffer(val) ? val : Buffer.from(String(val), 'utf8');
          return { mtimeMs: 1, size: buf.length, isFile: () => true, isDirectory: () => false };
        }
        const prefix = `${key}/`;
        for (const k of state.virtualFiles.keys()) {
          if (k.startsWith(prefix)) {
            return { mtimeMs: 1, size: 0, isFile: () => false, isDirectory: () => true };
          }
        }
      }
      if (opts?.throwIfNoEntry === false && !ctx.existsSync(p)) return undefined;
      if (norm.endsWith('/.system_generated/logs/transcript.jsonl')) {
        const m = norm.match(/\/brain\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i);
        const lines = m && state.transcripts?.[m[1]];
        if (lines) {
          const text = Array.isArray(lines) ? lines.map(x => JSON.stringify(x)).join('\n') : String(lines);
          return {mtimeMs:state.transcriptMtimeMs,size:Buffer.byteLength(text,'utf8')};
        }
      }
      if (norm.endsWith('/.system_generated/swarm/members.json')) {
        const m = norm.match(/\/brain\/([^/]+)\/\.system_generated\/swarm\/members\.json$/i);
        const obj = m && state.swarmMembers?.[m[1]];
        if (obj) {
          const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
          return {mtimeMs:state.swarmMembersMtimeMs,size:Buffer.byteLength(text,'utf8')};
        }
      }
      if (norm.endsWith('/antigravity/brain/.deep_stats_cache.json') && state.deepStats) {
        return {mtimeMs:state.deepStatsMtimeMs,size:JSON.stringify(state.deepStats).length};
      }
      return {mtimeMs:0,size:0};
    },
    lstatSync:(p, opts)=>{
      const st = ctx.statSync(p, opts);
      return st ? {...st, isSymbolicLink:()=>false} : st;
    },
    readlinkSync:()=>'',
    readFileSync:(p, enc)=>{
      const norm = String(p).replace(/\\/g, '/');
      if (state.virtualFiles) {
        const key = vfsKey(norm);
        if (state.virtualFiles.has(key)) {
          const val = state.virtualFiles.get(key);
          const buf = Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(String(val), 'utf8');
          return enc ? buf.toString(typeof enc === 'string' ? enc : enc.encoding || 'utf8') : buf;
        }
      }
      if (norm.endsWith('/.system_generated/logs/transcript.jsonl')) {
        const m = norm.match(/\/brain\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i);
        const lines = m && state.transcripts?.[m[1]];
        return Array.isArray(lines) ? lines.map(x => JSON.stringify(x)).join('\n') : String(lines || '');
      }
      if (norm.endsWith('/.system_generated/swarm/members.json')) {
        const m = norm.match(/\/brain\/([^/]+)\/\.system_generated\/swarm\/members\.json$/i);
        const obj = m && state.swarmMembers?.[m[1]];
        return typeof obj === 'string' ? obj : JSON.stringify(obj || {});
      }
      if (norm.endsWith('settings.json')) return JSON.stringify(state.settings);
      if (norm.endsWith('/antigravity/brain/.deep_stats_cache.json')) return JSON.stringify(state.deepStats);
      if (norm.endsWith('pricing-catalog.json')) return JSON.stringify(state.localCatalog);
      if (norm.endsWith('remote_pricing_cache.json')) return JSON.stringify(state.remoteCatalog);
      if (norm.endsWith('plugin.json')) return JSON.stringify(state.pluginManifest);
      if (norm.endsWith('/.git/config')) return String(state.gitConfigText || '');
      if (norm.endsWith('.ps1')) {
        const scriptUrls = {
          'accounts/account-credentials.ps1': new URL('../backend/accounts/account-credentials.ps1', import.meta.url),
          'launcher/windows-shortcut-provision.ps1': new URL('../backend/launcher/windows-shortcut-provision.ps1', import.meta.url),
        };
        const relativeScript = norm.slice(norm.lastIndexOf('/backend/') + '/backend/'.length);
        return fs.readFileSync(scriptUrls[relativeScript], 'utf8');
      }
      return JSON.stringify(cache);
    },
    writeFileSync:(p,s)=>{
      if (/\.tmp-\d+$/.test(String(p))) {
        pendingTmpWrites.set(String(p), s);
        return;
      }
      commitSave(p, s);
    },
    writeTrajectoryCacheFile:(p,data)=>{
      if (state.cacheWriteError) throw state.cacheWriteError;
      state.saves.push({path:p,data:JSON.parse(JSON.stringify(data))});
    },
    homedir:()=>'/test-home',tmpdir:()=>'/test-tmp',dirname:path.dirname,join:path.join,basename:path.basename,pathWin32:path.win32,winPath:path.win32,posixPath:path.posix,delimiter:path.delimiter,pathToFileURL,fileURLToPath:()=>mainPath,
    Response:class {constructor(body,options){this.body=body;this.options=options;}},
    SidecarApp:class {page(){} api(){} run(){}},
    fetch:async(url,options={})=>{
      if (/^https?:\/\/(?!test\.invalid)/i.test(String(url)) && remoteFetch) {
        return remoteFetch(url, options);
      }
      const method=url.split('/').pop(); const body=options.body ? JSON.parse(options.body) : {};state.calls.push({method,body});
      if(method==='GetCascadeTrajectory') {
        const data=state.trajectories[body.cascadeId];
        if(data instanceof Error) throw data;
        return {ok:true,json:async()=>data||{}};
      }
      if(method==='RetrieveUserQuotaSummary') {
        const qs=await state.quotaSummary;
        if(qs instanceof Error) throw qs;
        return {ok:true,json:async()=>({response:qs})};
      }
      if (method === 'GetGeminiApiKeyStatus' && state.geminiApiKeyStatus instanceof Error) {
        throw state.geminiApiKeyStatus;
      }
      const data={GetUserStatus:{userStatus:state.userStatus},GetAvailableModels:{response:{models:availableModels}},GetGeminiApiKeyStatus:state.geminiApiKeyStatus||{},GetAllCascadeTrajectories:{trajectorySummaries:state.summaries}}[method];
      return {ok:true,json:async()=>data};
    },
  };
  vm.runInNewContext(source+'\n globalThis.api={buildTelemetryPayloadInternal,executeTelemetryAction,dispatchBridgeApiRequest,executeAccountCredentialAction,executeNetworkProxyGetAction,executeNetworkProxyPostAction,executeDeveloperRadarGetAction,executeDeveloperRadarPostAction,inspectHostBundleFingerprint,diffDeveloperRadarSnapshots,callLsRpc,getDefaultCloudCodeProxyStatus,computeStepCost,resolveModelInfo,resolvePricingAt,inferFamilyFromProviderOrKey,isNeonModelIdentifier,isArgonModelIdentifier,isCarbonModelIdentifier,getBaseModelLabel,formatUpstreamModelId,PLACEHOLDER_MAP,normalizeQuotaFraction,classifyOfficialBucketWindow,classifyQuotaPoolIdentity,buildOfficialQuotaPools,resolveTimeWindow,sanitizeCatalogPayload,rebuildActiveCatalog,getPricingPhaseEpoch,detectCustomGitForkRepo,persistTrajectoryCacheIfNeeded,flushTrajectoryCacheNow,getCachedTrajectory,listCachedTrajectoryEntries,hasPendingTrajectoryCacheSave,syncCloudCatalog,getCloudStatus,isValidSemver,compareSemver,performPluginUpdate,resolveMigratedGitRemoteUrl,loadSettings,executeSettingsAction,executeModelContextWindowAction,executeResetSettingsAction,executeRebuildCacheAction,clearRuntimeCaches,normalizeTopbarCapsuleSlots,normalizeTopbarMultiSessionMode,isTopbarMultiSessionVisible,normalizeContextAgentMode,normalizeCliStatusLineSlots,resolveEffectiveCliStatusLineSlots,normalizeHoverModules,normalizeOverviewModules,normalizeOverviewMetrics,normalizeStepTableColumns,normalizeStepTokenComboFormat,parseStepTokenComboSegments,normalizeModelDisplayMode,normalizePopoverWidthMode,normalizePopoverWidth,normalizeStandalonePort,normalizeAutoConfigureLaunch,normalizeEnableRemoteSshTelemetry,normalizeEnableCliUsageHook,parseIdeRemoteAuthority,setStandalonePortListener,parseAnnotationPbtxtTitle,readLocalSummarySnapshot,readLocalSqliteTrajectory,computeSqliteWalSig,getLocalCacheRebuildStatus,stopLocalBackgroundCacheRebuild,buildCliStatusSnapshot,buildCliStatusLineCommand,isManagedCliStatusLineCommand,extractManagedCliStatusLineFlags,getCliStatusLineRuntimeStatus,applyCliStatusLineToSettingsObject,buildCliUsageHookCommand,applyCliUsageHookToHooksObject,getCliUsageHookRuntimeStatus,cliDisplayWidth,parseCliModelAndEffort,formatCliStatusLineCapsule,registerRemoteEndpoint,getRegisteredRemoteEndpoint,resolveEndpointContext,clearRemoteEndpointCaches,clearRemoteEndpointRegistry,setRemoteWindowRpcInvoker,setLoopbackHttpsRequester,getEndpointCacheStore,pruneStaleRemoteEndpoints,trackEndpointRequestStart,trackEndpointRequestEnd,shouldRemoteEndpointPreferTier2,markRemoteEndpointPreferTier2};',ctx);
  return {...ctx.api,state};
}
