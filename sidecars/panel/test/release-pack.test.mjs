import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import {
  DEFAULT_REPO_ROOT,
  collectReleaseRuntimeFiles,
  packReleaseZip,
} from '../scripts/pack-release-zip.mjs';

test('pack-release-zip ships only runtime-essential files, excludes dev bloat, and extracts a self-contained runnable plugin', async (t) => {
  const relFiles = collectReleaseRuntimeFiles(DEFAULT_REPO_ROOT);

  // Required runtime files exist in whitelist
  for (const mustHave of [
    'plugin.json',
    'mcp_config.json',
    'pricing-catalog.json',
    'LICENSE',
    'assets/logo.svg',
    'sidecars/panel/sidecar.json',
    'sidecars/panel/index.html',
    'sidecars/panel/app.js',
    'sidecars/panel/styles.css',
    'sidecars/panel/main.mjs',
    'sidecars/panel/mcp-entry.mjs',
    'sidecars/panel/bridge-daemon.mjs',
    'sidecars/panel/standalone.mjs',
    'sidecars/panel/macos-menubar.mjs',
    'sidecars/panel/macos-menubar/installer.mjs',
    'sidecars/panel/macos-menubar/main.swift',
    'sidecars/panel/cli-statusline.mjs',
    'sidecars/panel/cli-usage.mjs',
    'sidecars/panel/cli-usage-hook.mjs',
    'sidecars/panel/backend/metrics/measurement.mjs',
    'sidecars/panel/backend/metrics/context.mjs',
    'sidecars/panel/backend/metrics/tool-summary.mjs',
    'sidecars/panel/backend/metrics/activity.mjs',
    'sidecars/panel/backend/metrics/model-evidence.mjs',
    'sidecars/panel/backend/metrics/model-steps.mjs',
    'sidecars/panel/backend/pricing/catalog.mjs',
    'sidecars/panel/backend/pricing/model-pricing.mjs',
    'sidecars/panel/backend/pricing/fx-rates.mjs',
    'sidecars/panel/backend/storage/sqlite/client.mjs',
    'sidecars/panel/backend/storage/sqlite/native-metadata.mjs',
    'sidecars/panel/backend/storage/sqlite/native-step.mjs',
    'sidecars/panel/backend/storage/sqlite/native-summary.mjs',
    'sidecars/panel/backend/storage/sqlite/native-trajectory.mjs',
    'sidecars/panel/backend/storage/sqlite/native-live.mjs',
    'sidecars/panel/backend/storage/proto-wire.mjs',
    'sidecars/panel/backend/storage/ledger/codec.mjs',
    'sidecars/panel/backend/storage/ledger/read.mjs',
    'sidecars/panel/backend/storage/ledger/store.mjs',
    'sidecars/panel/backend/storage/cache/file-writer.mjs',
    'sidecars/panel/backend/storage/cache/json-files.mjs',
    'sidecars/panel/backend/storage/cache/store.mjs',
    'sidecars/panel/backend/storage/cache/local-store.mjs',
    'sidecars/panel/backend/sources/conversation-file-snapshot.mjs',
    'sidecars/panel/backend/sources/transcript-fallback.mjs',
    'sidecars/panel/backend/sources/external-stats.mjs',
    'sidecars/panel/backend/updater/plugin-updater.mjs',
    'sidecars/panel/backend/api/accounts.mjs',
    'sidecars/panel/backend/api/developer-radar.mjs',
    'sidecars/panel/backend/api/local-files.mjs',
    'sidecars/panel/backend/api/network-proxy.mjs',
    'sidecars/panel/backend/api/router.mjs',
    'sidecars/panel/backend/api/sessions.mjs',
    'sidecars/panel/backend/api/settings.mjs',
    'sidecars/panel/backend/api/telemetry.mjs',
    'sidecars/panel/backend/core/paths.mjs',
    'sidecars/panel/backend/core/environment.mjs',
    'sidecars/panel/backend/core/runtime-version.mjs',
    'sidecars/panel/backend/settings/schema.mjs',
    'sidecars/panel/backend/settings/store.mjs',
    'sidecars/panel/backend/proxy/system-proxy.mjs',
    'sidecars/panel/backend/proxy/tunnel.mjs',
    'sidecars/panel/backend/sidecar-worker.mjs',
    'sidecars/panel/backend/runtime/sidecar-worker.mjs',
    'sidecars/panel/backend/runtime/standalone-server.mjs',
    'sidecars/panel/backend/launcher/windows-shortcut-provision.ps1',
    'sidecars/panel/backend/host/bundle-fingerprint.mjs',
    'sidecars/panel/backend/host/devtools-port-probe.mjs',
    'sidecars/panel/backend/host/theme-store.mjs',
    'sidecars/panel/backend/cli/install.mjs',
    'sidecars/panel/backend/cli/terminal.mjs',
    'sidecars/panel/backend/cli/render.mjs',
    'sidecars/panel/backend/cli/local-session.mjs',
    'sidecars/panel/backend/cli/statusline.mjs',
    'sidecars/panel/backend/cli/usage-hook-config.mjs',
    'sidecars/panel/backend/cli/usage-dataset.mjs',
    'sidecars/panel/backend/cli/usage-report.mjs',
    'sidecars/panel/backend/cli/usage-render.mjs',
    'sidecars/panel/backend/remote/ide-ssh.mjs',
    'sidecars/panel/backend/remote/ssh-probe.mjs',
    'sidecars/panel/backend/upstream/discovery.mjs',
    'sidecars/panel/backend/upstream/rpc.mjs',
    'sidecars/panel/backend/upstream/endpoints.mjs',
    'sidecars/panel/backend/upstream/proxy-transport.mjs',
    'sidecars/panel/backend/host/vscode-support.mjs',
    'sidecars/panel/backend/host-i18n/http-fetch.mjs',
    'sidecars/panel/backend/host-i18n/pack-manager.mjs',
    'sidecars/panel/backend/host-i18n/rules.mjs',
    'sidecars/panel/backend/host-i18n/runtime-translator.mjs',
    'sidecars/panel/backend/host-i18n/service.mjs',
    'sidecars/panel/backend/launcher/common.mjs',
    'sidecars/panel/backend/launcher/configure.mjs',
    'sidecars/panel/backend/launcher/ide-argv.mjs',
    'sidecars/panel/backend/launcher/posix.mjs',
    'sidecars/panel/backend/launcher/windows.mjs',
    'sidecars/panel/backend/bridge/cloudcode-proxy.mjs',
    'sidecars/panel/backend/bridge/context-sync.mjs',
    'sidecars/panel/backend/bridge/controller.mjs',
    'sidecars/panel/backend/bridge/hot-update-radar.mjs',
    'sidecars/panel/backend/bridge/overlay-sync.mjs',
    'sidecars/panel/backend/bridge/page-scripts.mjs',
    'sidecars/panel/backend/bridge/targets.mjs',
    'sidecars/panel/backend/bridge/transports.mjs',
    'sidecars/panel/backend/bridge/window-rpc.mjs',
    'sidecars/panel/backend/bridge/window-sync.mjs',
    'sidecars/panel/backend/safety/log-format.mjs',
    'sidecars/panel/backend/safety/log-reader.mjs',
    'sidecars/panel/backend/safety/scanner.mjs',
    'sidecars/panel/backend/quota/account-history.mjs',
    'sidecars/panel/backend/quota/pools.mjs',
    'sidecars/panel/backend/quota/reservation-estimates.mjs',
    'sidecars/panel/backend/quota/reservation-math.mjs',
    'sidecars/panel/backend/quota/reservation-observe.mjs',
    'sidecars/panel/backend/quota/reservation-tracker.mjs',
    'sidecars/panel/backend/scanner/background-drain.mjs',
    'sidecars/panel/backend/scanner/conversation-family.mjs',
    'sidecars/panel/backend/scanner/incremental-activity.mjs',
    'sidecars/panel/backend/scanner/local-sources.mjs',
    'sidecars/panel/backend/scanner/scan-conversations.mjs',
    'sidecars/panel/backend/scanner/trajectory-refresh.mjs',
    'sidecars/panel/backend/scanner/trajectory-steps.mjs',
    'sidecars/panel/backend/scanner/transcript-recovery.mjs',
    'sidecars/panel/backend/usage/calculation.mjs',
    'sidecars/panel/backend/usage/full.mjs',
    'sidecars/panel/backend/usage/selected.mjs',
    'sidecars/panel/backend/usage/snapshots.mjs',
    'sidecars/panel/backend/accounts/actions.mjs',
    'sidecars/panel/backend/accounts/credentials.mjs',
    'sidecars/panel/backend/accounts/keyring.mjs',
    'sidecars/panel/backend/accounts/login.mjs',
    'sidecars/panel/backend/accounts/oauth/http.mjs',
    'sidecars/panel/backend/accounts/oauth/native-clients.mjs',
    'sidecars/panel/backend/accounts/oauth/requests.mjs',
    'sidecars/panel/backend/accounts/vault-store.mjs',
    'sidecars/panel/backend/sessions/cleanup/artifacts.mjs',
    'sidecars/panel/backend/sessions/cleanup/family.mjs',
    'sidecars/panel/backend/sessions/cleanup/transaction.mjs',
    'sidecars/panel/backend/sessions/migration/artifacts.mjs',
    'sidecars/panel/backend/sessions/migration/catalog.mjs',
    'sidecars/panel/backend/sessions/migration/migrate.mjs',
    'sidecars/panel/backend/sessions/online-delete.mjs',
    'sidecars/panel/backend/sessions/preview.mjs',
    'sidecars/panel/backend/sessions/readers.mjs',
    'sidecars/panel/backend/sessions/scan.mjs',
    'sidecars/panel/backend/sessions/storage/artifacts.mjs',
    'sidecars/panel/backend/sessions/storage/layout.mjs',
    'sidecars/panel/backend/sessions/storage/processes.mjs',
    'sidecars/panel/backend/api/session-commands.mjs',
    'sidecars/panel/backend/telemetry/agents.mjs',
    'sidecars/panel/backend/telemetry/fast-scopes.mjs',
    'sidecars/panel/backend/telemetry/service.mjs',
    'sidecars/panel/backend/telemetry/steps.mjs',
    'sidecars/panel/backend/telemetry/views.mjs',
    'sidecars/panel/backend/accounts/account-credentials.ps1',
    'sidecars/panel/backend/runtime/account-switch-posix-worker.mjs',
    'sidecars/panel/shared/settings-normalization.mjs',
    'sidecars/panel/shared/cli-usage-triggers.mjs',
    'sidecars/panel/shared/host-i18n-protocol.mjs',
    'sidecars/panel/shared/workspace-uri.mjs',
  ]) {
    assert.ok(relFiles.includes(mustHave), `Release whitelist must include ${mustHave}`);
  }

  // Non-runtime dev/doc/test/preview files and standalone repository language packs must NEVER enter the release ZIP
  for (const rel of relFiles) {
    assert.doesNotMatch(rel, /^host-i18n\//);
    assert.doesNotMatch(rel, /^sidecars\/panel\/(?:src|test|scripts)\//);
    assert.doesNotMatch(rel, /\.png$/i);
    assert.doesNotMatch(rel, /^README/i);
    assert.doesNotMatch(rel, /^\.gitignore$/);
    assert.doesNotMatch(rel, /(?:^|\/)(?:\.git|\.data|node_modules|plan|dist)(?:\/|$)/);
  }
  assert.equal(relFiles.includes('sidecars/panel/package.json'), false);
  for (const removed of ['sidecars/panel/backend/standalone-server.mjs',
    'sidecars/panel/trajectory-metrics.mjs', 'sidecars/panel/backend/pricing-catalog.mjs',
    'sidecars/panel/backend/model-pricing.mjs', 'sidecars/panel/backend/fx-rates.mjs',
    'sidecars/panel/backend/cli-sqlite-reader.mjs', 'sidecars/panel/backend/local-conversation-file-snapshot.mjs',
    'sidecars/panel/backend/proto-wire.mjs', 'sidecars/panel/backend/sqlite-client.mjs',
    'sidecars/panel/backend/trajectory-cache-file.mjs', 'sidecars/panel/backend/trajectory-cache-store.mjs',
    'sidecars/panel/backend/trajectory-sqlite-ledger.mjs', 'sidecars/panel/backend/transcript-fallback.mjs',
    'sidecars/panel/backend/ls-discovery.mjs', 'sidecars/panel/backend/ls-rpc.mjs',
    'sidecars/panel/backend/endpoint-registry.mjs', 'sidecars/panel/backend/ide-remote-ssh.mjs',
    'sidecars/panel/backend/cli-statusline-config.mjs', 'sidecars/panel/backend/devtools-port-probe.mjs',
    'sidecars/panel/backend/host-theme-store.mjs', 'sidecars/panel/backend/vscode-host-support.mjs',
    'sidecars/panel/backend/desktop-launcher-config.mjs', 'sidecars/panel/backend/host-i18n/index.mjs',
    'sidecars/panel/backend/window-bridge.mjs', 'sidecars/panel/backend/cloudcode-proxy.mjs',
    'sidecars/panel/backend/safety-monitor-scanner.mjs',
    'sidecars/panel/backend/quota-reservation.mjs',
    'sidecars/panel/backend/quota-pools.mjs',
    'sidecars/panel/backend/account-quota-history.mjs',
    'sidecars/panel/backend/local-scanner.mjs',
    'sidecars/panel/backend/usage-aggregator.mjs',
    'sidecars/panel/backend/account-http.mjs',
    'sidecars/panel/backend/account-keyring-store.mjs',
    'sidecars/panel/backend/account-vault-crypto.mjs',
    'sidecars/panel/backend/account-oauth.mjs',
    'sidecars/panel/backend/account-login.mjs',
    'sidecars/panel/backend/account-switch.mjs',
    'sidecars/panel/backend/session-store.mjs',
    'sidecars/panel/backend/session-cleaner.mjs',
    'sidecars/panel/backend/session-manager.mjs',
    'sidecars/panel/backend/session-migrator.mjs',
    'sidecars/panel/backend/session-online-delete.mjs',
    'sidecars/panel/backend/telemetry-builder.mjs',
    'sidecars/panel/backend/config.mjs',
    'sidecars/panel/backend/api-actions.mjs',
    'sidecars/panel/backend/plugin-updater.mjs',
    'sidecars/panel/backend/file-exporter.mjs']) {
    assert.equal(relFiles.includes(removed), false, removed);
  }

  const workDir = mkdtempSync(join(tmpdir(), 'ag-um-pack-test-'));
  t.after(() => {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  });

  const zipPath = join(workDir, 'usage-monitor.zip');
  const extractDir = join(workDir, 'extracted');
  const summary = packReleaseZip({ repoRoot: DEFAULT_REPO_ROOT, outFile: zipPath });

  assert.ok(existsSync(zipPath));
  assert.ok(summary.zipBytes > 100 * 1024, 'ZIP should contain compiled assets and backend');
  assert.ok(
    summary.zipBytes < 3072 * 1024,
    `Runtime-only ZIP should stay compact (<3072 KiB / 3 MiB), got ${(summary.zipBytes / 1024).toFixed(1)} KiB`
  );
  assert.ok(summary.zipBytes - 1_365_255 <= 1740 * 1024, `ZIP growth exceeds the b88e3e0 baseline budget: ${summary.zipBytes} B`);

  // Extract via OS-native expander (same path used by plugin-updater.mjs, where extractDir already exists)
  mkdirSync(extractDir, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
      ],
      { stdio: 'pipe', windowsHide: true }
    );
  } else {
    execFileSync('unzip', ['-oq', zipPath, '-d', extractDir], { stdio: 'pipe' });
  }

  const pluginRoot = join(extractDir, 'usage-monitor');
  assert.ok(existsSync(join(pluginRoot, 'plugin.json')));
  const manifest = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'usage-monitor');
  assert.ok(existsSync(join(pluginRoot, manifest.logo)));
  const sidecarManifest = JSON.parse(readFileSync(join(pluginRoot, 'sidecars/panel/sidecar.json'), 'utf8'));
  assert.equal(sidecarManifest.display_name, 'Usage Monitor');
  assert.equal(sidecarManifest.ui_config?.display_name, 'Usage Monitor');
  assert.equal(sidecarManifest.ui_config?.views?.[0]?.title, 'Usage Monitor');

  // Verify zero broken syntax and clean standalone ESM load from the extracted clean tree (no src/, test/, package.json)
  for (const rel of relFiles) {
    if (rel.endsWith('.mjs') || rel === 'sidecars/panel/app.js') {
      execFileSync(process.execPath, ['--check', join(pluginRoot, rel)], { stdio: 'pipe' });
    }
  }

  const apiMod = await import(pathToFileURL(join(pluginRoot, 'sidecars/panel/backend/api/telemetry.mjs')).href);
  assert.equal(typeof apiMod.executeTelemetryAction, 'function');
  const cliMod = await import(pathToFileURL(join(pluginRoot, 'sidecars/panel/cli-statusline.mjs')).href);
  assert.equal(typeof cliMod.runCliStatusLineMain, 'function');
  const cliUsageMod = await import(pathToFileURL(join(pluginRoot, 'sidecars/panel/cli-usage.mjs')).href);
  assert.equal(typeof cliUsageMod.runCliUsageMain, 'function');
  const cliHookMod = await import(pathToFileURL(join(pluginRoot, 'sidecars/panel/cli-usage-hook.mjs')).href);
  assert.equal(typeof cliHookMod.handleCliUsageHookPayload, 'function');

  assert.equal(readFileSync(join(pluginRoot, 'sidecars/panel/backend/sidecar-worker.mjs'), 'utf8'), "import './runtime/sidecar-worker.mjs';\n");
  for (const entry of ['sidecar-worker.mjs', 'runtime/sidecar-worker.mjs']) {
    const worker = new Worker(pathToFileURL(join(pluginRoot, 'sidecars/panel/backend', entry)), {
      env: { ...process.env, USAGE_MONITOR_DATA_DIR: join(workDir, 'worker-data'),
        ANTIGRAVITY_GEMINI_DIR: join(workDir, 'gemini'), ANTIGRAVITY_LS_ADDRESS: 'test.invalid' },
    });
    try {
      const ready = await once(worker, 'message', { signal: AbortSignal.timeout(10000) });
      assert.equal(ready[0].type, 'ready', entry);
      const response = once(worker, 'message', { signal: AbortSignal.timeout(10000) });
      worker.postMessage({ type: 'api', id: 'pack-settings', pathname: '/api/settings', method: 'POST', data: { modelDisplayMode: 'upstream_compact' } });
      const [result] = await response;
      assert.equal(result.id, 'pack-settings');
      assert.equal(result.ok, true);
      assert.equal(result.response.status, 200);
      const stopped = once(worker, 'message', { signal: AbortSignal.timeout(10000) });
      worker.postMessage({ type: 'shutdown', id: 'pack-stop' });
      assert.equal((await stopped)[0].type, 'shutdown_ack');
    } finally {
      await worker.terminate();
    }
  }
});
