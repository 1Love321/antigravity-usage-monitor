import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  classifyDevToolsPortProduct,
  createDevToolsPortProber,
  parseDevToolsActivePortDescriptor,
  parseWindowsNetstatListeningPorts,
  verifyDevToolsBrowserIdentity,
} from '../backend/host/devtools-port-probe.mjs';
import {
  MACOS_MANAGED_WRAPPER_KEY,
  createMacOsLaunchWrapper,
  inspectMacOsLaunchWrapperStatus,
  patchLinuxDesktopEntryText,
  removeMacOsLaunchWrapper,
} from '../backend/launcher/posix.mjs';
import {
  buildWindowsRelaunchInnerScript,
  inspectWindowsLnkBuffer,
  patchWindowsRunRegistryCommand,
  patchWindowsShellOpenCommand,
} from '../backend/launcher/windows.mjs';
import {
  classifyHostProductFromCommandLine,
  detectCurrentHostProduct,
  detectCurrentHostProductFromAncestors,
  resolveDesktopHostExecutable,
  resolvePreferredBridgeTargetProduct,
} from '../backend/launcher/common.mjs';
import {
  triggerDesktopHostRelaunch,
} from '../backend/launcher/configure.mjs';
import {
  createWindowBridgeController,
} from '../backend/bridge/controller.mjs';
import {
  buildDomRouteCascadeIdSnippet,
  buildIdeChatRouteProbeExpression,
} from '../backend/bridge/page-scripts.mjs';
import {
  ensureRemoteDebuggingInArgvText,
} from '../backend/launcher/ide-argv.mjs';
import { executeBridgeRelaunchAction } from '../backend/api/settings.mjs';
import { createMockDom } from './mock-dom.mjs';

test('DevToolsActivePort dual-line parser, browserWsPath collision guard, and bounded negative cache', async () => {
  assert.equal(parseDevToolsActivePortDescriptor(''), null);
  assert.equal(parseDevToolsActivePortDescriptor('abc\n/devtools/browser/1'), null);
  assert.equal(parseDevToolsActivePortDescriptor('70000\n/devtools/browser/1'), null);

  assert.deepEqual(
    parseDevToolsActivePortDescriptor('51234\r\n/devtools/browser/9f8e-11aa\r\n'),
    { port: 51234, browserWsPath: '/devtools/browser/9f8e-11aa' }
  );
  assert.deepEqual(parseDevToolsActivePortDescriptor('49152'), {
    port: 49152,
    browserWsPath: '',
  });

  assert.equal(
    classifyDevToolsPortProduct('C:\\Users\\dev\\AppData\\Roaming\\Antigravity IDE\\DevToolsActivePort'),
    'ide'
  );
  assert.equal(
    classifyDevToolsPortProduct('/Users/dev/Library/Application Support/Antigravity/DevToolsActivePort'),
    'desktop'
  );

  // Browser identity & port-reuse collision protection
  assert.equal(
    verifyDevToolsBrowserIdentity(
      {
        Browser: 'Chrome/132.0.0.0',
        webSocketDebuggerUrl: 'ws://127.0.0.1:51234/devtools/browser/9f8e-11aa',
      },
      '/devtools/browser/9f8e-11aa'
    ).valid,
    true
  );
  assert.equal(
    verifyDevToolsBrowserIdentity(
      {
        Browser: 'Chrome/132.0.0.0',
        webSocketDebuggerUrl: 'ws://127.0.0.1:51234/devtools/browser/DIFFERENT-INSTANCE',
      },
      '/devtools/browser/9f8e-11aa'
    ).reason,
    'browser_ws_path_mismatch'
  );
  assert.equal(
    verifyDevToolsBrowserIdentity({ status: 'vite-dev-server' }, '').reason,
    'not_devtools_endpoint'
  );

  // Negative cache skips dead port files in 0 network calls until file metadata changes
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-port-probe-'));
  try {
    const idePortFile = path.join(tmpDir, 'Antigravity IDE', 'DevToolsActivePort');
    const desktopPortFile = path.join(tmpDir, 'Antigravity', 'DevToolsActivePort');
    fs.mkdirSync(path.dirname(idePortFile), { recursive: true });
    fs.mkdirSync(path.dirname(desktopPortFile), { recursive: true });
    fs.writeFileSync(idePortFile, '54321\n/devtools/browser/stale-ide\n', 'utf8');
    fs.writeFileSync(desktopPortFile, '54322\n/devtools/browser/live-desktop\n', 'utf8');

    const probedPorts = [];
    const prober = createDevToolsPortProber({
      maxNegativeCacheEntries: 8,
      fetchVersionFn: async (port) => {
        probedPorts.push(port);
        if (port === 54322) {
          return {
            Browser: 'Electron',
            webSocketDebuggerUrl: 'ws://127.0.0.1:54322/devtools/browser/live-desktop',
          };
        }
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });

    const first = await prober.probeActiveDevToolsPorts({
      candidateFiles: [idePortFile, desktopPortFile],
    });
    assert.deepEqual(first.livePorts, [54322]);
    assert.deepEqual(first.liveProducts, ['desktop']);
    assert.equal(first.stalePortDetected, true);
    assert.deepEqual(first.staleProducts, ['ide']);
    assert.deepEqual(probedPorts, [54321, 54322]);
    assert.equal(prober.getNegativeCacheSize(), 1);

    // Second pass with unchanged stale file -> dead port 54321 is NOT probed over TCP again!
    probedPorts.length = 0;
    const second = await prober.probeActiveDevToolsPorts({
      candidateFiles: [idePortFile, desktopPortFile],
    });
    assert.deepEqual(second.livePorts, [54322]);
    assert.equal(second.stalePortDetected, true);
    assert.deepEqual(probedPorts, [54322], 'Stale port skipped via negative cache');

    // Once IDE restarts and rewrites DevToolsActivePort with a new live port -> cache invalidates automatically
    fs.writeFileSync(idePortFile, '54399\n/devtools/browser/new-ide\n', 'utf8');
    const proberLiveIde = createDevToolsPortProber({
      fetchVersionFn: async (port) => ({
        Browser: 'Electron',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${port === 54399 ? 'new-ide' : 'live-desktop'}`,
      }),
    });
    const third = await proberLiveIde.probeActiveDevToolsPorts({
      candidateFiles: [idePortFile, desktopPortFile],
    });
    assert.deepEqual(third.livePorts, [54399, 54322]);
    assert.equal(third.stalePortDetected, false);

    // Transient PROBE_TIMEOUT negative cache expires after TTL so a briefly busy live host recovers automatically
    let fakeProbeNow = 10_000;
    let transientCalls = 0;
    const ttlProber = createDevToolsPortProber({
      timeoutNegativeTtlMs: 15_000,
      nowFn: () => fakeProbeNow,
      fetchVersionFn: async (port) => {
        transientCalls += 1;
        if (transientCalls === 1) throw new Error('PROBE_TIMEOUT');
        return {
          Browser: 'Electron',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/live-desktop`,
        };
      },
    });
    const t1 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [desktopPortFile] });
    assert.deepEqual(t1.livePorts, []);
    assert.equal(t1.stalePortDetected, true);
    assert.equal(transientCalls, 1);

    // Within 15s TTL -> still skipped
    fakeProbeNow += 5_000;
    const t2 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [desktopPortFile] });
    assert.deepEqual(t2.livePorts, []);
    assert.equal(transientCalls, 1);

    // After 15s TTL -> re-probed and recovered without needing file mtime change
    fakeProbeNow += 11_000;
    const t3 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [desktopPortFile] });
    assert.deepEqual(t3.livePorts, [54322]);
    assert.equal(t3.stalePortDetected, false);
    assert.equal(transientCalls, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Desktop vs IDE launcher strict mutual exclusion, targeted relaunch, and macOS managed .app wrapper', async () => {
  // 1. Windows Run / ShellOpen / .lnk binary inspection strictly separates Antigravity.exe and Antigravity IDE.exe
  const ideRunCmd = '"C:\\Program Files\\Antigravity IDE\\Antigravity IDE.exe"';
  const deskRunCmd = '"C:\\Program Files\\Antigravity\\Antigravity.exe"';

  assert.equal(patchWindowsRunRegistryCommand(ideRunCmd, { product: 'desktop' }).matched, false);
  const patchedIdeRun = patchWindowsRunRegistryCommand(ideRunCmd, { product: 'ide' });
  assert.equal(patchedIdeRun.matched, true);
  assert.equal(patchedIdeRun.changed, true);
  assert.match(patchedIdeRun.value, /--remote-debugging-port=0$/);

  assert.equal(patchWindowsShellOpenCommand(`${deskRunCmd} "%1"`, { product: 'ide' }).matched, false);
  const patchedIdeOpen = patchWindowsShellOpenCommand(`${ideRunCmd} "%1"`, { product: 'ide' });
  assert.equal(patchedIdeOpen.matched, true);
  assert.equal(
    patchedIdeOpen.value,
    '"C:\\Program Files\\Antigravity IDE\\Antigravity IDE.exe" --remote-debugging-port=0 "%1"'
  );

  const fakeIdeLnk = Buffer.concat([
    Buffer.alloc(40),
    Buffer.from('C:\\Program Files\\Antigravity IDE\\Antigravity IDE.exe --remote-debugging-port=0', 'utf16le'),
  ]);
  assert.equal(inspectWindowsLnkBuffer(fakeIdeLnk, { product: 'desktop' }).matched, false);
  assert.deepEqual(inspectWindowsLnkBuffer(fakeIdeLnk, { product: 'ide' }), {
    matched: true,
    hasDebugPort: true,
  });

  // 2. Linux .desktop patching strictly separates antigravity vs antigravity-ide
  const ideDesktopText = '[Desktop Entry]\nName=Antigravity IDE\nExec=/usr/share/antigravity-ide/antigravity-ide %F\n';
  assert.equal(patchLinuxDesktopEntryText(ideDesktopText, { product: 'desktop' }).matched, false);
  const patchedLinuxIde = patchLinuxDesktopEntryText(ideDesktopText, { product: 'ide' });
  assert.equal(patchedLinuxIde.matched, true);
  assert.equal(
    patchedLinuxIde.text,
    '[Desktop Entry]\nName=Antigravity IDE\nExec=/usr/share/antigravity-ide/antigravity-ide --remote-debugging-port=0 %F\n'
  );

  // 3. Dual-host coexistence targeted relaunch only restarts IDE and only deletes IDE stale port files
  const macHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mac-wrap-'));
  try {
    const fakeAppsRoot = path.join(macHome, 'Applications');
    const desktopApp = path.join(fakeAppsRoot, 'Antigravity.app');
    const ideApp = path.join(fakeAppsRoot, 'Antigravity IDE.app');
    fs.mkdirSync(path.join(desktopApp, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(ideApp, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(ideApp, 'Contents', 'Resources'), { recursive: true });
    fs.writeFileSync(path.join(desktopApp, 'Contents', 'MacOS', 'Antigravity'), '', 'utf8');
    fs.writeFileSync(path.join(ideApp, 'Contents', 'MacOS', 'Antigravity IDE'), '', 'utf8');
    fs.writeFileSync(
      path.join(ideApp, 'Contents', 'Info.plist'),
      '<plist><dict><key>CFBundleIconFile</key><string>code.icns</string></dict></plist>',
      'utf8'
    );
    fs.writeFileSync(path.join(ideApp, 'Contents', 'Resources', 'code.icns'), 'ICNS_BYTES', 'utf8');

    const resolvedIde = resolveDesktopHostExecutable({
      platform: 'darwin',
      homeDir: macHome,
      preferredProduct: 'ide',
    });
    assert.equal(resolvedIde.found, true);
    assert.equal(resolvedIde.kind, 'ide');
    assert.equal(resolvedIde.appBundlePath, ideApp);

    let spawnedEnv = null;
    const relaunchRes = await triggerDesktopHostRelaunch({
      platform: 'darwin',
      homeDir: macHome,
      preferredProduct: 'ide',
      stalePortFiles: [
        '/Users/dev/Library/Application Support/Antigravity/DevToolsActivePort',
        '/Users/dev/Library/Application Support/Antigravity IDE/DevToolsActivePort',
      ],
      spawnFn: async (_cmd, _args, opts) => {
        spawnedEnv = opts.env;
        return { pid: 999 };
      },
      allowInTest: true,
    });
    assert.equal(relaunchRes.ok, true);
    assert.equal(relaunchRes.product, 'ide');
    assert.equal(spawnedEnv.AGY_RELAUNCH_APP, ideApp);
    assert.equal(
      spawnedEnv.AGY_STALE_PORT_FILES,
      '/Users/dev/Library/Application Support/Antigravity IDE/DevToolsActivePort',
      'Must never delete live Desktop DevToolsActivePort when relaunching IDE'
    );

    // 4. macOS on-demand wrapper creation (LSUIElement=true + icon + managed marker) & safe removal
    assert.equal(inspectMacOsLaunchWrapperStatus({ platform: 'darwin', homeDir: macHome }).exists, false);

    const created = await createMacOsLaunchWrapper({
      product: 'ide',
      platform: 'darwin',
      homeDir: macHome,
      execFileFn: async () => '',
      allowInTest: true,
    });
    assert.equal(created.ok, true);
    assert.ok(created.wrapperPath.endsWith('Antigravity IDE (Monitor).app'));

    const plistContent = fs.readFileSync(path.join(created.wrapperPath, 'Contents', 'Info.plist'), 'utf8');
    assert.match(plistContent, /<key>LSUIElement<\/key>\s*<true\/>/);
    assert.ok(plistContent.includes(`<key>${MACOS_MANAGED_WRAPPER_KEY}</key>`));
    assert.equal(
      fs.readFileSync(path.join(created.wrapperPath, 'Contents', 'Resources', 'launcher.icns'), 'utf8'),
      'ICNS_BYTES'
    );
    const launcherSh = fs.readFileSync(path.join(created.wrapperPath, 'Contents', 'MacOS', 'launcher'), 'utf8');
    assert.match(launcherSh, /--args --remote-debugging-port=0/);

    const statusAfterCreate = inspectMacOsLaunchWrapperStatus({ platform: 'darwin', homeDir: macHome });
    assert.equal(statusAfterCreate.exists, true);
    assert.equal(statusAfterCreate.ideExists, true);
    assert.equal(statusAfterCreate.desktopExists, false);

    // Unmanaged .app at Desktop wrapper path MUST NOT be deleted by removeMacOsLaunchWrapper
    const unmanagedApp = path.join(fakeAppsRoot, 'Antigravity (Monitor).app');
    fs.mkdirSync(path.join(unmanagedApp, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(unmanagedApp, 'Contents', 'Info.plist'), '<plist><dict></dict></plist>', 'utf8');

    const removed = removeMacOsLaunchWrapper({
      product: 'both',
      platform: 'darwin',
      homeDir: macHome,
      allowInTest: true,
    });
    assert.equal(removed.ok, true);
    assert.deepEqual(removed.removedPaths, [created.wrapperPath]);
    assert.equal(fs.existsSync(created.wrapperPath), false, 'Managed wrapper deleted');
    assert.equal(fs.existsSync(unmanagedApp), true, 'Unmanaged user .app strictly preserved');
  } finally {
    fs.rmSync(macHome, { recursive: true, force: true });
  }
});

test('Multi-host lease coordination prevents Follower start() from clobbering active Leader lease, and macOS UI surfaces wrapper controls', async () => {
  const leaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lease-guard-'));
  const leaseFile = path.join(leaseDir, 'window-bridge-lease.json');

  // Simulate another live process (ppid or current pid? Use a mock lease by spawning a tiny sleep node child)
  const { spawn } = await import('node:child_process');
  const dummyLeader = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  dummyLeader.unref?.();

  let followerCtrl = null;
  try {
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        pid: dummyLeader.pid,
        bundleVersion: '500',
        bridgePort: 59123,
        bridgeToken: 'a'.repeat(64),
        syncState: 'active',
        aliveCount: 1,
        targets: 1,
        updatedAtMs: Date.now(),
      }),
      'utf8'
    );

    followerCtrl = createWindowBridgeController({
      leaseFilePath: leaseFile,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: () => '500',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      env: { USERPROFILE: leaseDir, APPDATA: leaseDir, LOCALAPPDATA: leaseDir },
      homeDir: leaseDir,
    });

    // start() must NOT start bridge server or overwrite dummyLeader's lease!
    followerCtrl.start();
    const syncOut = await followerCtrl.syncAllWindows();
    assert.equal(syncOut.reason, 'follower_yield');
    assert.equal(followerCtrl.getBridgeInfo().running, false);

    const leaseOnDisk = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
    assert.equal(leaseOnDisk.pid, dummyLeader.pid, 'Leader PID preserved without clobbering');
    assert.equal(leaseOnDisk.bridgePort, 59123);
  } finally {
    if (followerCtrl) await followerCtrl.stop();
    try {
      dummyLeader.kill();
    } catch {}
    fs.rmSync(leaseDir, { recursive: true, force: true });
  }

  // Verify BridgeStatusNotice shows macOS wrapper button ONLY on darwin, and SettingsOtherTab shows cleanup row
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const { BridgeStatusNotice } = await import('../src/components/settings/BridgeStatusNotice.js');
    const { SettingsOtherTab } = await import('../src/views/settings/SettingsOtherTab.js');

    const notice = BridgeStatusNotice({});
    notice.refs.update({
      visible: true,
      hostPlatform: 'win32',
      windowBridge: { state: 'no_devtools_port', canRelaunch: true, targetProduct: 'ide' },
    });
    assert.equal(notice.refs.macWrapperBtnEl.hasAttribute('hidden'), true, 'Hidden on Windows');
    assert.match(notice.refs.relaunchBtnEl.textContent, /IDE/);

    notice.refs.update({
      visible: true,
      hostPlatform: 'darwin',
      windowBridge: {
        state: 'no_devtools_port',
        canRelaunch: true,
        macWrapperExists: false,
        targetProduct: 'desktop',
      },
    });
    assert.equal(notice.refs.macWrapperBtnEl.hasAttribute('hidden'), false, 'Shown on macOS when unmounted');
    assert.match(notice.refs.macWrapperBtnEl.textContent, /~\/Applications/);
    notice.destroy();

    const otherTab = SettingsOtherTab({});
    otherTab.refs.renderSettings(
      { autoConfigureLaunch: true, enableRemoteSshTelemetry: true },
      [],
      { state: 'active', macWrapperExists: true },
      'darwin'
    );
    assert.equal(
      otherTab.refs.macWrapperRemoveBtn.parentNode.hasAttribute('hidden'),
      false,
      'SettingsOtherTab exposes macOS wrapper removal row even when mounted'
    );
    otherTab.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('Adversarial audit regressions: HTTP_404 non-CDP negative caching, dual-host auto relaunch, symlink/unmanaged .app guards, and JSONC argv strip', async () => {
  const http = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-adv-probe-'));

  // 1. [MEDIUM-4] Express/static server returning 404 on both /json/version and /json/list MUST be negative-cached,
  // while a minimal CDP server returning 404 on /json/version and valid target Array on /json/list is accepted.
  let expressHits = 0;
  const expressSrv = http.createServer((_req, res) => {
    expressHits += 1;
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Cannot GET');
  });
  const minimalCdpSrv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'p1',
            type: 'page',
            url: 'https://127.0.0.1:9000/',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9000/devtools/page/p1',
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await Promise.all([
    new Promise((r) => expressSrv.listen(0, '127.0.0.1', r)),
    new Promise((r) => minimalCdpSrv.listen(0, '127.0.0.1', r)),
  ]);

  try {
    const expressPort = expressSrv.address().port;
    const cdpPort = minimalCdpSrv.address().port;
    const stalePortFile = path.join(tmpDir, 'Antigravity IDE', 'DevToolsActivePort');
    const livePortFile = path.join(tmpDir, 'Antigravity', 'DevToolsActivePort');
    fs.mkdirSync(path.dirname(stalePortFile), { recursive: true });
    fs.mkdirSync(path.dirname(livePortFile), { recursive: true });
    fs.writeFileSync(stalePortFile, `${expressPort}\n/devtools/browser/reused\n`, 'utf8');
    fs.writeFileSync(livePortFile, `${cdpPort}\n/devtools/browser/minimal\n`, 'utf8');

    const realProber = createDevToolsPortProber({ timeoutMs: 300 });
    const pass1 = await realProber.probeActiveDevToolsPorts({
      candidateFiles: [stalePortFile, livePortFile],
    });
    assert.deepEqual(pass1.livePorts, [cdpPort]);
    assert.equal(pass1.stalePortDetected, true);
    assert.equal(pass1.staleFiles[0].reason, 'not_devtools_endpoint');
    assert.equal(expressHits, 2, 'First pass checks /json/version then /json/list once');

    expressHits = 0;
    const pass2 = await realProber.probeActiveDevToolsPorts({
      candidateFiles: [stalePortFile, livePortFile],
    });
    assert.deepEqual(pass2.livePorts, [cdpPort]);
    assert.equal(expressHits, 0, 'Second pass skips non-DevTools HTTP server via negative cache');

    // 2. [HIGH-3] Dual-host auto relaunch prefers running Antigravity IDE over closed Desktop install
    const winDeskExe = path.join(tmpDir, 'Programs', 'Antigravity', 'Antigravity.exe');
    const winIdeExe = path.join(tmpDir, 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe');
    fs.mkdirSync(path.dirname(winDeskExe), { recursive: true });
    fs.mkdirSync(path.dirname(winIdeExe), { recursive: true });
    fs.writeFileSync(winDeskExe, '', 'utf8');
    fs.writeFileSync(winIdeExe, '', 'utf8');

    const autoRelaunchWin = await triggerDesktopHostRelaunch({
      platform: 'win32',
      env: { LOCALAPPDATA: tmpDir, TEMP: tmpDir },
      homeDir: tmpDir,
      preferredProduct: 'auto',
      execFileFn: async (_cmd, args) => {
        const joined = args.join(' ');
        if (joined.includes('Get-Process')) {
          return JSON.stringify({ path: winIdeExe, name: 'Antigravity IDE' });
        }
        return '{"ok":true}';
      },
      allowInTest: true,
    });
    assert.equal(autoRelaunchWin.ok, true);
    assert.equal(autoRelaunchWin.product, 'ide', 'Auto relaunch targets running IDE instead of closed Desktop');
    assert.equal(autoRelaunchWin.executablePath, winIdeExe);

    // 3. [MEDIUM-5] Elevated UAC .lnk patch block verifies TargetPath exe leaf per product
    const ideInnerPs = buildWindowsRelaunchInnerScript(winIdeExe, [], 'ide', {
      readOnlyShortcutPaths: ['C:\\Users\\Public\\Desktop\\Antigravity IDE.lnk'],
    });
    assert.match(ideInnerPs, /GetFileName\(\$lnkTarget\) -ieq 'Antigravity IDE\.exe'/);
    assert.doesNotMatch(ideInnerPs, /GetFileName\(\$lnkTarget\) -ieq 'Antigravity\.exe'/);

    // 4. [HIGH-5] Symlink & unmanaged .app overwrite protection + per-product macOS wrapper status in UI
    const macAppsDir = path.join(tmpDir, 'Applications');
    const srcApp = path.join(macAppsDir, 'Antigravity.app');
    const unmanagedWrapper = path.join(macAppsDir, 'Antigravity (Monitor).app');
    fs.mkdirSync(path.join(srcApp, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(srcApp, 'Contents', 'MacOS', 'Antigravity'), '', 'utf8');
    fs.mkdirSync(path.join(unmanagedWrapper, 'Contents'), { recursive: true });
    fs.writeFileSync(
      path.join(unmanagedWrapper, 'Contents', 'Info.plist'),
      '<plist><dict><key>CFBundleName</key><string>UserCustomApp</string></dict></plist>',
      'utf8'
    );

    const overwriteAttempt = await createMacOsLaunchWrapper({
      product: 'desktop',
      platform: 'darwin',
      homeDir: tmpDir,
      execFileFn: async () => '',
      allowInTest: true,
    });
    assert.equal(overwriteAttempt.ok, false);
    assert.equal(overwriteAttempt.status, 409, 'Must refuse overwriting unmanaged .app bundle');

    const symlinkAttempt = await createMacOsLaunchWrapper({
      product: 'ide',
      platform: 'darwin',
      homeDir: tmpDir,
      execFileFn: async () => '',
      fsOps: {
        existsFn: (p) => p === srcApp || p.includes('Antigravity IDE.app'),
        lstatFn: (p) => ({
          isSymbolicLink: () => String(p).endsWith('Antigravity IDE (Monitor).app'),
        }),
      },
      allowInTest: true,
    });
    assert.equal(symlinkAttempt.ok, false);
    assert.equal(symlinkAttempt.status, 409, 'Must refuse operating on symbolic link wrapper path');

    // 5. [MEDIUM-3] ensureRemoteDebuggingInArgvText({ enabled: false }) strips managed "0" while preserving comments & custom port
    const jsoncWithManagedZero = [
      '{',
      '\t// Keep user comment intact',
      '\t"enable-crash-reporter": true,',
      '\t"remote-debugging-port": "0"',
      '}',
      '',
    ].join('\n');
    const strippedArgv = ensureRemoteDebuggingInArgvText(jsoncWithManagedZero, { enabled: false });
    assert.equal(strippedArgv.valid, true);
    assert.equal(strippedArgv.changed, true);
    assert.equal(strippedArgv.removed, true);
    assert.match(strippedArgv.text, /\/\/ Keep user comment intact/);
    assert.doesNotMatch(strippedArgv.text, /remote-debugging-port/);

    const customPortArgv = '{\n\t"remote-debugging-port": "9229"\n}\n';
    const preservedCustom = ensureRemoteDebuggingInArgvText(customPortArgv, { enabled: false });
    assert.equal(preservedCustom.changed, false);
    assert.equal(preservedCustom.alreadyConfigured, true);
    assert.match(preservedCustom.text, /"9229"/);

    // Numeric custom port must also report alreadyConfigured=true on enabled:false
    const numericCustomPort = ensureRemoteDebuggingInArgvText('{\n\t"remote-debugging-port": 9229\n}\n', {
      enabled: false,
    });
    assert.equal(numericCustomPort.changed, false);
    assert.equal(numericCustomPort.alreadyConfigured, true);

    // 6. Toggling autoConfigureLaunch off runs single-flight cleanup ONCE (never 2 concurrent PowerShell runs,
    //    and never loops on subsequent polls when user has a custom port in argv.json)
    const cleanupHome = path.join(tmpDir, 'cleanup-home');
    const ideCfgDir = path.join(cleanupHome, '.antigravity-ide');
    fs.mkdirSync(ideCfgDir, { recursive: true });
    fs.writeFileSync(path.join(ideCfgDir, 'argv.json'), '{\n  "remote-debugging-port": 9229\n}\n', 'utf8');
    let autoLaunchFlag = true;
    let activeCleanup = 0;
    let maxCleanupConc = 0;
    let cleanupCalls = 0;
    const cleanupCtrl = createWindowBridgeController({
      env: { APPDATA: cleanupHome, LOCALAPPDATA: cleanupHome, USERPROFILE: cleanupHome },
      platform: 'win32',
      homeDir: cleanupHome,
      autoConfigureIdeArgv: true,
      allowDesktopLauncherInTest: true,
      getSettingsFn: () => ({
        enableWindowOverlay: true,
        windowMountMode: 'dual',
        autoConfigureLaunch: autoLaunchFlag,
      }),
      getBundleVersionFn: () => '200',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      launcherExecFileFn: async () => {
        cleanupCalls += 1;
        activeCleanup += 1;
        maxCleanupConc = Math.max(maxCleanupConc, activeCleanup);
        await new Promise((r) => setTimeout(r, 60));
        activeCleanup -= 1;
        return JSON.stringify({ updatedPaths: [], configuredPaths: ['C:\\x.lnk'], readOnlyPaths: [] });
      },
    });
    try {
      await cleanupCtrl.syncAllWindows();
      cleanupCalls = 0;
      activeCleanup = 0;
      maxCleanupConc = 0;
      autoLaunchFlag = false;
      await cleanupCtrl.notifySettingChanged(true);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(cleanupCalls, 1, 'Exactly one launcher cleanup pass when toggling autoConfigureLaunch off');
      assert.equal(maxCleanupConc, 1, 'Never spawns two concurrent cleanup passes');

      // Subsequent poll with custom port in argv.json must NOT re-trigger cleanup
      await cleanupCtrl.syncAllWindows();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(cleanupCalls, 1, 'Custom port in argv.json must not cause repeated cleanup loops');
    } finally {
      await cleanupCtrl.stop();
    }

    // 7. Follower yield trusts Leader lease stalePortDetected=false instead of staying stuck at prior local true
    const stickyHome = path.join(tmpDir, 'sticky-home');
    fs.mkdirSync(path.join(stickyHome, 'Antigravity'), { recursive: true });
    fs.writeFileSync(
      path.join(stickyHome, 'Antigravity', 'DevToolsActivePort'),
      '59998\n/devtools/browser/dead\n',
      'utf8'
    );
    const stickyLease = path.join(stickyHome, 'lease.json');
    const stickyCtrl = createWindowBridgeController({
      leaseFilePath: stickyLease,
      env: { APPDATA: stickyHome, LOCALAPPDATA: stickyHome, USERPROFILE: stickyHome },
      platform: 'win32',
      homeDir: stickyHome,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: false }),
      getBundleVersionFn: () => '300',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      portProberOptions: {
        fetchVersionFn: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
    });
    const { spawn } = await import('node:child_process');
    const liveLeader = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    liveLeader.unref?.();
    try {
      await stickyCtrl.syncAllWindows();
      assert.equal(stickyCtrl.getBridgeStatus().stalePortDetected, true);
      fs.writeFileSync(
        stickyLease,
        JSON.stringify({
          pid: liveLeader.pid,
          bundleVersion: '300',
          syncState: 'active',
          aliveCount: 1,
          targets: 1,
          stalePortDetected: false,
          hasReadOnlyShortcuts: false,
          updatedAtMs: Date.now(),
        }),
        'utf8'
      );
      await stickyCtrl.syncAllWindows();
      assert.equal(stickyCtrl.getBridgeStatus().state, 'active');
      assert.equal(
        stickyCtrl.getBridgeStatus().stalePortDetected,
        false,
        'Follower clears prior local stalePortDetected when healthy Leader lease reports false'
      );
    } finally {
      try {
        liveLeader.kill();
      } catch {}
      await stickyCtrl.stop();
    }

    // 8. executeBridgeRelaunchAction({ product: 'desktop' }) must NOT touch ~/.antigravity-ide/argv.json
    const deskOnlyHome = path.join(tmpDir, 'desk-only-home');
    const deskOnlyIdeDir = path.join(deskOnlyHome, '.antigravity-ide');
    fs.mkdirSync(deskOnlyIdeDir, { recursive: true });
    const deskOnlyIdeArgv = path.join(deskOnlyIdeDir, 'argv.json');
    const origArgv = '{\n  "enable-crash-reporter": true\n}\n';
    fs.writeFileSync(deskOnlyIdeArgv, origArgv, 'utf8');
    const prevUp = process.env.USERPROFILE;
    const prevHm = process.env.HOME;
    process.env.USERPROFILE = deskOnlyHome;
    process.env.HOME = deskOnlyHome;
    try {
      await executeBridgeRelaunchAction({ product: 'desktop' });
      assert.equal(
        fs.readFileSync(deskOnlyIdeArgv, 'utf8'),
        origArgv,
        'Desktop-only relaunch must not mutate IDE argv.json'
      );
    } finally {
      if (prevUp === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUp;
      if (prevHm === undefined) delete process.env.HOME;
      else process.env.HOME = prevHm;
    }
  } finally {
    await Promise.all([
      new Promise((r) => expressSrv.close(r)),
      new Promise((r) => minimalCdpSrv.close(r)),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Verified live DevTools port is not 15s-banned on transient PROBE_TIMEOUT and active bridge avoids false cdp_unreachable alarms', async () => {
  const http = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-transient-cdp-'));
  const desktopPortFile = path.join(tmpDir, 'Antigravity', 'DevToolsActivePort');
  fs.mkdirSync(path.dirname(desktopPortFile), { recursive: true });

  // 1. Unit check on createDevToolsPortProber: previously-verified live port hitting PROBE_TIMEOUT is NOT negative-cached
  fs.writeFileSync(desktopPortFile, '54552\n/devtools/browser/live-abc\n', 'utf8');
  let mode = 'live'; // 'live' | 'timeout' | 'refused'
  let probeCalls = 0;
  const prober = createDevToolsPortProber({
    timeoutNegativeTtlMs: 15_000,
    fetchVersionFn: async (port) => {
      probeCalls += 1;
      if (mode === 'timeout') throw new Error('PROBE_TIMEOUT');
      if (mode === 'refused') {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      }
      return {
        Browser: 'Chrome/152.0',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/live-abc`,
      };
    },
  });

  const p1 = await prober.probeActiveDevToolsPorts({ candidateFiles: [desktopPortFile] });
  assert.deepEqual(p1.livePorts, [54552]);
  assert.equal(p1.hasTransientTimeout, false);
  assert.equal(probeCalls, 1);

  // Busy UI hiccup -> PROBE_TIMEOUT does NOT enter 15s negative cache
  mode = 'timeout';
  const p2 = await prober.probeActiveDevToolsPorts({ candidateFiles: [desktopPortFile] });
  assert.deepEqual(p2.livePorts, []);
  assert.equal(p2.hasTransientTimeout, true);
  assert.equal(p2.stalePortDetected, false);
  assert.equal(prober.getNegativeCacheSize(), 0, 'Previously verified live port must not be negative-cached on PROBE_TIMEOUT');

  // Very next poll immediately re-probes and recovers without waiting 15s!
  mode = 'live';
  const p3 = await prober.probeActiveDevToolsPorts({ candidateFiles: [desktopPortFile] });
  assert.deepEqual(p3.livePorts, [54552]);
  assert.equal(p3.hasTransientTimeout, false);
  assert.equal(probeCalls, 3);

  // Genuine host exit (ECONNREFUSED) evicts verifiedLiveFiles and enters negativeCache immediately
  mode = 'refused';
  const p4 = await prober.probeActiveDevToolsPorts({ candidateFiles: [desktopPortFile] });
  assert.deepEqual(p4.livePorts, []);
  assert.equal(p4.hasTransientTimeout, false);
  assert.equal(p4.stalePortDetected, true);
  assert.equal(prober.getNegativeCacheSize(), 1);

  // 2. End-to-end WindowBridgeController: active bridge holds 'active' across transient PROBE_TIMEOUT & live HTTP heartbeat,
  //    then transitions cleanly to 'cdp_unreachable' on genuine ECONNREFUSED or sustained outage without heartbeat.
  let cdpVersionMode = 'live'; // 'live' | 'timeout' | 'refused'
  let cdpSrvPort = 0;
  const cdpSrv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'main-1',
            type: 'page',
            title: 'Antigravity',
            url: 'https://127.0.0.1:9000/c/11111111-2222-3333-4444-555555555555',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpSrvPort}/devtools/page/main-1`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  class FakeWs {
    constructor() {
      this._listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (list) this._listeners.set(type, list.filter((x) => x !== fn));
    }
    _emit(type, ev) {
      for (const fn of this._listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() => {
        this._emit('message', {
          data: JSON.stringify({
            id: msg.id,
            result: {
              result: {
                value: {
                  alive: true,
                  visible: true,
                  dockKind: 'flow',
                  bundleVersion: 'v-transient-1',
                  bridgePort: 0,
                  bridgeToken: '',
                  mountMode: 'dual',
                },
              },
            },
          }),
        });
      });
    }
    close() {}
  }

  let ctrl = null;
  try {
    await new Promise((resolve) => cdpSrv.listen(0, '127.0.0.1', resolve));
    cdpSrvPort = cdpSrv.address().port;

    const appDataDir = path.join(tmpDir, 'AppData', 'Roaming');
    const portFile = path.join(appDataDir, 'Antigravity', 'DevToolsActivePort');
    fs.mkdirSync(path.dirname(portFile), { recursive: true });
    fs.writeFileSync(portFile, `${cdpSrvPort}\n/devtools/browser/bridge-live\n`, 'utf8');

    ctrl = createWindowBridgeController({
      env: { USERPROFILE: tmpDir, APPDATA: appDataDir, LOCALAPPDATA: path.join(tmpDir, 'AppData', 'Local') },
      platform: 'win32',
      homeDir: tmpDir,
      autoConfigureIdeArgv: false,
      activeTransientMissTolerance: 2,
      overlayHeartbeatGraceMs: 15_000,
      WebSocketImpl: FakeWs,
      portProberOptions: {
        fetchVersionFn: async (port) => {
          if (cdpVersionMode === 'timeout') throw new Error('PROBE_TIMEOUT');
          if (cdpVersionMode === 'refused') {
            const err = new Error('connect ECONNREFUSED');
            err.code = 'ECONNREFUSED';
            throw err;
          }
          return {
            Browser: 'Chrome/152.0',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/bridge-live`,
          };
        },
      },
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: () => 'v-transient-1',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, contentType: 'application/json', body: '{"ok":true}' }),
    });

    // Initial sync establishes active bridge
    const s1 = await ctrl.syncAllWindows();
    assert.equal(s1.ok, true);
    assert.equal(ctrl.getBridgeStatus().state, 'active');

    // Transient busy timeouts (miss 1 & miss 2) MUST hold state='active' (no false restart banner)
    cdpVersionMode = 'timeout';
    const s2 = await ctrl.syncAllWindows();
    assert.equal(s2.reason, 'cdp_transient_busy');
    assert.equal(ctrl.getBridgeStatus().state, 'active', 'Miss #1 must hold active');

    const s3 = await ctrl.syncAllWindows();
    assert.equal(s3.reason, 'cdp_transient_busy');
    assert.equal(ctrl.getBridgeStatus().state, 'active', 'Miss #2 within tolerance must hold active');

    // Active overlay HTTP heartbeat keeps bridge 'active' even past miss #3
    const info = ctrl.getBridgeInfo();
    const hbRes = await fetch(`http://127.0.0.1:${info.port}/api/telemetry`, {
      headers: {
        Origin: 'https://127.0.0.1:9000',
        'X-Usage-Monitor-Token': info.token,
      },
    });
    assert.equal(hbRes.status, 200);
    const s4 = await ctrl.syncAllWindows();
    assert.equal(s4.reason, 'cdp_transient_busy');
    assert.equal(ctrl.getBridgeStatus().state, 'active', 'Recent authenticated overlay heartbeat suppresses false cdp_unreachable');

    // Recovery resets miss counter cleanly
    cdpVersionMode = 'live';
    const s5 = await ctrl.syncAllWindows();
    assert.equal(s5.ok, true);
    assert.equal(ctrl.getBridgeStatus().state, 'active');

    // Genuine host exit (ECONNREFUSED) transitions to 'cdp_unreachable' immediately even after recent heartbeat
    cdpVersionMode = 'refused';
    const s6 = await ctrl.syncAllWindows();
    assert.equal(s6.reason, 'cdp_unreachable');
    assert.equal(ctrl.getBridgeStatus().state, 'cdp_unreachable', 'Hard ECONNREFUSED surfaces cdp_unreachable immediately');
  } finally {
    if (ctrl) await ctrl.stop();
    await new Promise((r) => cdpSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Issue #124: bridge locks targetProduct to current host (macOS Desktop vs IDE dual-install, reverse IDE, standalone fallback, and Antigravity Desktop.app)', async () => {
  // Pure helper boundary checks: detectCurrentHostProduct & resolvePreferredBridgeTargetProduct
  assert.equal(detectCurrentHostProduct({ env: {}, platform: 'darwin', homeDir: '/Users/dev' }), '');
  assert.equal(
    detectCurrentHostProduct({
      env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/Users/dev/.gemini/antigravity-cli/sidecar_data/panel/data' },
      platform: 'darwin',
      homeDir: '/Users/dev',
    }),
    '',
    'CLI data dir must not be misclassified as desktop or ide'
  );
  assert.equal(
    detectCurrentHostProduct({
      env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/Users/dev/antigravity-usage-monitor/.data' },
      platform: 'darwin',
      homeDir: '/Users/dev',
    }),
    '',
    'Plugin repo directory name must not trigger false desktop match'
  );
  assert.equal(
    detectCurrentHostProduct({
      env: { CHROME_DEVTOOLS_MCP_JS: '/Applications/Visual Studio Code.app/Contents/Resources/app/mcp.js' },
      platform: 'darwin',
      homeDir: '/Users/dev',
      existsFn: () => true,
    }),
    '',
    'Non-Antigravity .app bundle must not be classified as desktop'
  );
  assert.equal(
    detectCurrentHostProduct({
      env: { USAGE_MONITOR_HOST_EXE: '/Users/dev/Applications/Antigravity (Monitor).app/Contents/MacOS/launcher' },
      platform: 'darwin',
      homeDir: '/Users/dev',
      existsFn: () => true,
    }),
    '',
    'Managed (Monitor).app wrapper must not be treated as host bundle'
  );
  assert.equal(
    resolvePreferredBridgeTargetProduct({
      currentHostProduct: 'desktop',
      probeReport: { staleProducts: ['ide'], liveProducts: [] },
      desktopFound: false,
      ideFound: true,
      argvConfigured: true,
    }),
    'desktop'
  );
  assert.equal(
    resolvePreferredBridgeTargetProduct({
      currentHostProduct: 'desktop',
      probeReport: { staleProducts: [], liveProducts: ['ide'] },
      desktopFound: false,
      ideFound: true,
      argvConfigured: true,
    }),
    'desktop'
  );
  assert.equal(
    resolvePreferredBridgeTargetProduct({
      currentHostProduct: 'ide',
      probeReport: { staleProducts: ['desktop'], liveProducts: [] },
      desktopFound: true,
      ideFound: false,
      argvConfigured: false,
    }),
    'ide'
  );
  assert.equal(
    resolvePreferredBridgeTargetProduct({
      currentHostProduct: '',
      probeReport: { staleProducts: [], liveProducts: ['desktop'] },
      desktopFound: true,
      ideFound: true,
      argvConfigured: true,
    }),
    'ide',
    'Standalone/no-hint mode preserves existing live-other heuristic'
  );
  assert.equal(
    resolvePreferredBridgeTargetProduct({
      currentHostProduct: '',
      probeReport: { staleProducts: [], liveProducts: ['ide'] },
      desktopFound: true,
      ideFound: true,
      argvConfigured: true,
    }),
    'desktop',
    'Standalone/no-hint mode preserves existing live-ide -> desktop heuristic'
  );
  assert.equal(
    resolvePreferredBridgeTargetProduct({
      currentHostProduct: '',
      probeReport: { staleProducts: [], liveProducts: [] },
      desktopFound: true,
      ideFound: true,
      argvConfigured: false,
    }),
    'auto'
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-issue124-'));
  const refuseProber = {
    fetchVersionFn: async () => {
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    },
  };
  try {
    // --- Case A (Exact Issue #124 repro): macOS Desktop sidecar with stale IDE DevToolsActivePort & ~/.antigravity-ide ---
    const macHomeA = path.join(tmpRoot, 'mac-case-a');
    const macAppsA = path.join(macHomeA, 'Applications');
    const desktopAppA = path.join(macAppsA, 'Antigravity.app');
    const ideAppA = path.join(macAppsA, 'Antigravity IDE.app');
    const idePortFileA = path.join(macHomeA, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort');
    const ideArgvDirA = path.join(macHomeA, '.antigravity-ide');
    fs.mkdirSync(path.join(desktopAppA, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(ideAppA, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(path.dirname(idePortFileA), { recursive: true });
    fs.mkdirSync(ideArgvDirA, { recursive: true });
    fs.writeFileSync(path.join(desktopAppA, 'Contents', 'MacOS', 'Antigravity'), '', 'utf8');
    fs.writeFileSync(path.join(ideAppA, 'Contents', 'MacOS', 'Antigravity IDE'), '', 'utf8');
    fs.writeFileSync(idePortFileA, '59801\n/devtools/browser/stale-ide\n', 'utf8');
    fs.writeFileSync(path.join(ideArgvDirA, 'argv.json'), '{\n  "enable-crash-reporter": true\n}\n', 'utf8');

    const desktopSidecarEnvA = {
      HOME: macHomeA,
      ANTIGRAVITY_AGENTAPI_EXE: path.join(desktopAppA, 'Contents', 'Resources', 'bin', 'language_server_darwin_arm64'),
    };
    const ctrlA = createWindowBridgeController({
      env: desktopSidecarEnvA,
      platform: 'darwin',
      homeDir: macHomeA,
      autoConfigureIdeArgv: true,
      allowDesktopLauncherInTest: true,
      portProberOptions: refuseProber,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: true }),
      getBundleVersionFn: () => '124',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
    });
    try {
      await ctrlA.syncAllWindows();
      const stA = ctrlA.getBridgeStatus();
      assert.equal(stA.targetProduct, 'desktop', 'macOS Desktop host must lock targetProduct to desktop despite stale IDE port');
      assert.equal(stA.argvConfigured, false, 'IDE argv.json must not poison macOS signed Desktop argvConfigured');
      assert.equal(stA.launcherConfigured, false, 'macOS signed Desktop remains launcherConfigured=false');
      assert.equal(stA.canRelaunch, true);
      assert.match(
        fs.readFileSync(path.join(ideArgvDirA, 'argv.json'), 'utf8'),
        /"remote-debugging-port": "0"/,
        'ensureIdeRemoteDebuggingArgv still configures IDE safely in background'
      );

      // Verify BridgeStatusNotice renders Desktop CTA (never "Relaunch IDE & Enable Mount")
      const prevDoc = globalThis.document;
      const prevWin = globalThis.window;
      const { document } = createMockDom();
      globalThis.document = document;
      globalThis.window = {
        location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
        addEventListener() {},
        removeEventListener() {},
      };
      try {
        const { BridgeStatusNotice } = await import('../src/components/settings/BridgeStatusNotice.js');
        const notice = BridgeStatusNotice({});
        notice.refs.update({ visible: true, hostPlatform: 'darwin', windowBridge: stA });
        assert.doesNotMatch(notice.refs.relaunchBtnEl.textContent, /IDE/, 'Relaunch button must target Desktop, not IDE');
        notice.destroy();
      } finally {
        globalThis.document = prevDoc;
        globalThis.window = prevWin;
      }
    } finally {
      await ctrlA.stop();
    }

    // Subcase A2: external node sidecar with ONLY ANTIGRAVITY_EXECUTABLE_DATA_DIR (no AGENTAPI_EXE) + missing standard Desktop .app
    const desktopDataDirA = path.join(macHomeA, '.gemini', 'antigravity', 'sidecar_data', 'usage-monitor', 'panel', 'data');
    const ctrlA2 = createWindowBridgeController({
      env: { HOME: macHomeA, ANTIGRAVITY_EXECUTABLE_DATA_DIR: desktopDataDirA },
      platform: 'darwin',
      homeDir: macHomeA,
      existsHostFn: (p) => String(p).includes('Antigravity IDE.app'),
      autoConfigureIdeArgv: false,
      portProberOptions: refuseProber,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: false }),
      getBundleVersionFn: () => '124',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
    });
    try {
      await ctrlA2.syncAllWindows();
      assert.equal(
        ctrlA2.getBridgeStatus().targetProduct,
        'desktop',
        'ANTIGRAVITY_EXECUTABLE_DATA_DIR locks Desktop even when only IDE .app is found statically'
      );
    } finally {
      await ctrlA2.stop();
    }

    // Subcase A3: triggerDesktopHostRelaunch with preferredProduct='auto' honors ANTIGRAVITY_EXECUTABLE_DATA_DIR
    let spawnedEnvA = null;
    const relaunchAutoA = await triggerDesktopHostRelaunch({
      platform: 'darwin',
      homeDir: macHomeA,
      env: { HOME: macHomeA, ANTIGRAVITY_EXECUTABLE_DATA_DIR: desktopDataDirA },
      preferredProduct: 'auto',
      spawnFn: async (_cmd, _args, opts) => {
        spawnedEnvA = opts.env;
        return { pid: 1241 };
      },
      allowInTest: true,
    });
    assert.equal(relaunchAutoA.ok, true);
    assert.equal(relaunchAutoA.product, 'desktop');
    assert.equal(spawnedEnvA.AGY_RELAUNCH_APP, desktopAppA);

    // --- Case B (Reverse): running inside Antigravity IDE with stale Desktop DevToolsActivePort ---
    const macHomeB = path.join(tmpRoot, 'mac-case-b');
    const desktopPortFileB = path.join(macHomeB, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
    const ideAppB = path.join(macHomeB, 'Applications', 'Antigravity IDE.app');
    const ideArgvDirB = path.join(macHomeB, '.antigravity-ide');
    fs.mkdirSync(path.dirname(desktopPortFileB), { recursive: true });
    fs.mkdirSync(path.join(ideAppB, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(ideArgvDirB, { recursive: true });
    fs.writeFileSync(desktopPortFileB, '59802\n/devtools/browser/stale-desktop\n', 'utf8');
    fs.writeFileSync(path.join(ideAppB, 'Contents', 'MacOS', 'Antigravity IDE'), '', 'utf8');
    fs.writeFileSync(path.join(ideArgvDirB, 'argv.json'), '{\n  "remote-debugging-port": "0"\n}\n', 'utf8');

    const ctrlB = createWindowBridgeController({
      env: {
        HOME: macHomeB,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(macHomeB, '.gemini', 'antigravity-ide', 'sidecar_data', 'usage-monitor', 'panel', 'data'),
      },
      platform: 'darwin',
      homeDir: macHomeB,
      autoConfigureIdeArgv: true,
      allowDesktopLauncherInTest: true,
      portProberOptions: refuseProber,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: true }),
      getBundleVersionFn: () => '124',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
    });
    try {
      await ctrlB.syncAllWindows();
      const stB = ctrlB.getBridgeStatus();
      assert.equal(stB.targetProduct, 'ide', 'IDE host must lock targetProduct to ide despite stale Desktop port');
      assert.equal(stB.argvConfigured, true, 'IDE target retains argvConfigured=true from ~/.antigravity-ide/argv.json');
    } finally {
      await ctrlB.stop();
    }

    // --- Case C (Standalone / daemon mode with NO current-host env hints): falls back to probe heuristics ---
    const ctrlC = createWindowBridgeController({
      env: { HOME: macHomeA },
      platform: 'darwin',
      homeDir: macHomeA,
      autoConfigureIdeArgv: false,
      portProberOptions: refuseProber,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: false }),
      getBundleVersionFn: () => '124',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
    });
    try {
      await ctrlC.syncAllWindows();
      assert.equal(
        ctrlC.getBridgeStatus().targetProduct,
        'ide',
        'No-hint standalone/daemon mode falls back to stale IDE port heuristic'
      );
    } finally {
      await ctrlC.stop();
    }

    // --- Case D (macOS non-standard bundle naming: Antigravity Desktop.app) ---
    const macHomeD = path.join(tmpRoot, 'mac-case-d');
    const customDesktopApp = path.join(macHomeD, 'Applications', 'Antigravity Desktop.app');
    const customDesktopBin = path.join(customDesktopApp, 'Contents', 'MacOS', 'Antigravity');
    const ideAppD = path.join(macHomeD, 'Applications', 'Antigravity IDE.app');
    fs.mkdirSync(path.dirname(customDesktopBin), { recursive: true });
    fs.mkdirSync(path.join(ideAppD, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(customDesktopBin, '', 'utf8');
    fs.writeFileSync(path.join(ideAppD, 'Contents', 'MacOS', 'Antigravity IDE'), '', 'utf8');

    // Keep real /Applications bundles out of the simulated Mac.
    const existsInHomeD = (p) => p.startsWith(macHomeD + path.sep) && fs.existsSync(p);
    const resolvedCustomStatic = resolveDesktopHostExecutable({
      env: { HOME: macHomeD },
      platform: 'darwin',
      homeDir: macHomeD,
      existsFn: existsInHomeD,
      preferredProduct: 'desktop',
    });
    assert.equal(resolvedCustomStatic.found, true);
    assert.equal(resolvedCustomStatic.kind, 'desktop');
    assert.equal(resolvedCustomStatic.appBundlePath, customDesktopApp);
    assert.equal(resolvedCustomStatic.executablePath, customDesktopBin);

    const resolvedCustomHint = resolveDesktopHostExecutable({
      env: {
        ANTIGRAVITY_AGENTAPI_EXE: '/Applications/Antigravity Desktop.app/Contents/Resources/bin/language_server_darwin_arm64',
      },
      platform: 'darwin',
      homeDir: '/Users/dev',
      preferredProduct: 'auto',
      envHintsOnly: true,
      existsFn: (p) =>
        p === '/Applications/Antigravity Desktop.app' ||
        p === '/Applications/Antigravity Desktop.app/Contents/MacOS/Antigravity',
    });
    assert.equal(resolvedCustomHint.found, true);
    assert.equal(resolvedCustomHint.kind, 'desktop');
    assert.equal(resolvedCustomHint.appBundlePath, '/Applications/Antigravity Desktop.app');
    assert.equal(resolvedCustomHint.executablePath, '/Applications/Antigravity Desktop.app/Contents/MacOS/Antigravity');

    let spawnedEnvD = null;
    const relaunchCustomD = await triggerDesktopHostRelaunch({
      platform: 'darwin',
      homeDir: macHomeD,
      env: { HOME: macHomeD },
      existsFn: existsInHomeD,
      preferredProduct: 'desktop',
      spawnFn: async (_cmd, _args, opts) => {
        spawnedEnvD = opts.env;
        return { pid: 1242 };
      },
      allowInTest: true,
    });
    assert.equal(relaunchCustomD.ok, true);
    assert.equal(relaunchCustomD.product, 'desktop');
    assert.equal(spawnedEnvD.AGY_RELAUNCH_APP, customDesktopApp);
    assert.equal(spawnedEnvD.AGY_APP_NAME, 'Antigravity Desktop');

    const ctrlD = createWindowBridgeController({
      env: {
        HOME: macHomeD,
        ANTIGRAVITY_AGENTAPI_EXE: path.join(customDesktopApp, 'Contents', 'Resources', 'bin', 'language_server_darwin_arm64'),
      },
      platform: 'darwin',
      homeDir: macHomeD,
      existsHostFn: existsInHomeD,
      autoConfigureIdeArgv: false,
      portProberOptions: refuseProber,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: false }),
      getBundleVersionFn: () => '124',
      readAssetFn: async () => '',
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
    });
    try {
      await ctrlD.syncAllWindows();
      assert.equal(ctrlD.getBridgeStatus().canRelaunch, true);
      assert.equal(ctrlD.getBridgeStatus().targetProduct, 'desktop');
    } finally {
      await ctrlD.stop();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Issue #124 hardening: ancestor host fallback, dual-running IDE live isolation, and follower lease protection', async (t) => {
  // 1. Command-line classification & USAGE_MONITOR_PLUGIN_DATA boundary checks
  assert.equal(
    classifyHostProductFromCommandLine(
      '/Applications/Antigravity.app/Contents/Resources/bin/language_server_darwin_arm64 --port 1234',
      'darwin'
    ),
    'desktop'
  );
  assert.equal(
    classifyHostProductFromCommandLine(
      '/Applications/Antigravity Desktop.app/Contents/MacOS/Antigravity --foo',
      'darwin'
    ),
    'desktop'
  );
  assert.equal(
    classifyHostProductFromCommandLine(
      '/Applications/Antigravity IDE.app/Contents/Resources/app/extensions/antigravity/bin/language_server_darwin_arm64',
      'darwin'
    ),
    'ide'
  );
  assert.equal(
    classifyHostProductFromCommandLine(
      '/Users/dev/Applications/Antigravity (Monitor).app/Contents/MacOS/launcher',
      'darwin'
    ),
    '',
    'Managed (Monitor).app must not classify as host'
  );
  assert.equal(
    classifyHostProductFromCommandLine(
      '/opt/homebrew/bin/node /Users/dev/antigravity-usage-monitor/sidecars/panel/main.mjs',
      'darwin'
    ),
    '',
    'Plugin repo script path under node must not trigger false host match'
  );
  assert.equal(
    classifyHostProductFromCommandLine('language_server_darwin_arm64 --app_data_dir antigravity-ide', 'darwin'),
    'ide'
  );
  assert.equal(
    classifyHostProductFromCommandLine('language_server_darwin_arm64 --app_data_dir antigravity', 'darwin'),
    'desktop'
  );
  assert.equal(
    classifyHostProductFromCommandLine('language_server_darwin_arm64 --app_data_dir antigravity-cli', 'darwin'),
    ''
  );
  assert.equal(
    detectCurrentHostProduct({
      env: { USAGE_MONITOR_PLUGIN_DATA: '/Users/dev/.gemini/antigravity/plugin_data/usage-monitor' },
      platform: 'darwin',
      homeDir: '/Users/dev',
    }),
    'desktop'
  );
  assert.equal(
    detectCurrentHostProduct({
      env: { USAGE_MONITOR_PLUGIN_DATA: '${PLUGIN_DATA}' },
      platform: 'darwin',
      homeDir: '/Users/dev',
    }),
    ''
  );

  // 2. macOS ancestor walk: system node -> shell wrapper -> Antigravity.app
  const macProcTable = new Map([
    [300, '200 /bin/sh -c node /Users/dev/plugin/main.mjs'],
    [200, '100 /Applications/Antigravity.app/Contents/Resources/bin/language_server_darwin_arm64 --port 8888'],
  ]);
  const macAncestorRes = await detectCurrentHostProductFromAncestors({
    platform: 'darwin',
    ppid: 300,
    execFileFn: async (file, args) => {
      assert.equal(file, 'ps');
      const pidArg = Number(args[args.length - 1]);
      return macProcTable.get(pidArg) || '';
    },
  });
  assert.equal(macAncestorRes, 'desktop');

  // Linux /proc ancestor walk (zero subprocess)
  const linuxProcFiles = new Map([
    ['/proc/400/cmdline', '/usr/bin/node\0/home/dev/plugin/main.mjs\0'],
    ['/proc/400/stat', '400 (node) S 350 1 1 0 -1'],
    ['/proc/350/cmdline', '/opt/Antigravity IDE/antigravity-ide\0--no-sandbox\0'],
    ['/proc/350/stat', '350 (antigravity-ide) S 1 1 1 0 -1'],
  ]);
  const linuxAncestorRes = await detectCurrentHostProductFromAncestors({
    platform: 'linux',
    ppid: 400,
    existsSyncFn: (p) => p === '/proc' || linuxProcFiles.has(p),
    readFileSyncFn: (p) => linuxProcFiles.get(p) || '',
    readlinkSyncFn: (p) => (p === '/proc/350/exe' ? '/opt/Antigravity IDE/antigravity-ide' : '/usr/bin/node'),
  });
  assert.equal(linuxAncestorRes, 'ide');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-issue124-hardening-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const macHome = path.join(tmpRoot, 'mac-dual');
  const desktopApp = path.join(macHome, 'Applications', 'Antigravity.app');
  const ideApp = path.join(macHome, 'Applications', 'Antigravity IDE.app');
  const idePortFile = path.join(macHome, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort');
  const ideArgvDir = path.join(macHome, '.antigravity-ide');
  fs.mkdirSync(path.join(desktopApp, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(ideApp, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.dirname(idePortFile), { recursive: true });
  fs.mkdirSync(ideArgvDir, { recursive: true });
  fs.writeFileSync(path.join(desktopApp, 'Contents', 'MacOS', 'Antigravity'), '', 'utf8');
  fs.writeFileSync(path.join(ideApp, 'Contents', 'MacOS', 'Antigravity IDE'), '', 'utf8');
  fs.writeFileSync(path.join(ideArgvDir, 'argv.json'), '{"remote-debugging-port":"0"}\n', 'utf8');

  // 3. No-env-hint controller resolves Desktop via ancestorHostProbeFn despite stale IDE port
  fs.writeFileSync(idePortFile, '59802\n/devtools/browser/stale-ide\n', 'utf8');
  const refuseProber = {
    fetchVersionFn: async () => {
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    },
  };
  const ctrlAncestor = createWindowBridgeController({
    env: { HOME: macHome },
    platform: 'darwin',
    homeDir: macHome,
    autoConfigureIdeArgv: false,
    ancestorHostProbeFn: async () => 'desktop',
    portProberOptions: refuseProber,
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: false }),
    getBundleVersionFn: () => '124-hardening',
    readAssetFn: async () => '',
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
  });
  try {
    await ctrlAncestor.syncAllWindows();
    const stAnc = ctrlAncestor.getBridgeStatus();
    assert.equal(stAnc.targetProduct, 'desktop');
    assert.equal(stAnc.state, 'no_devtools_port');
    assert.equal(stAnc.stalePortDetected, false);
  } finally {
    await ctrlAncestor.stop();
  }

  // 4. Dual-running Desktop (no debug port) + live mounted Antigravity IDE:
  //    IDE keeps mounting cleanly, yet Desktop status MUST stay no_devtools_port (never masked as active!)
  let ideServerPort = 0;
  const ideCdpServer = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Browser: 'Chrome/134.0.0.0',
          webSocketDebuggerUrl: `ws://127.0.0.1:${ideServerPort}/devtools/browser/live-ide`,
        })
      );
      return;
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'ide-win-1',
            type: 'page',
            url: 'vscode-file://vscode-app/Applications/Antigravity%20IDE.app/Contents/Resources/app/out/vs/code/electron-browser/workbench/workbench.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${ideServerPort}/devtools/page/ide-win-1`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => ideCdpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => ideCdpServer.close(() => resolve())));
  ideServerPort = ideCdpServer.address().port;
  fs.writeFileSync(idePortFile, `${ideServerPort}\n/devtools/browser/live-ide\n`, 'utf8');

  const injectedUrls = [];
  class FakeIdeWS {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => {
        for (const fn of this.listeners.get('open') || []) fn();
      });
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const expr = String(msg?.params?.expression || '');
      let value = { alive: false };
      if (expr.includes('hostTheme')) {
        value = { isRemote: false, hostTheme: null };
      } else if (expr.includes('__MOCK_APP_JS__')) {
        injectedUrls.push(this.url);
        value = { alive: true, visible: true, dockKind: 'topbar' };
      }
      queueMicrotask(() => {
        const data = JSON.stringify({ id: msg.id, result: { result: { value } } });
        for (const fn of this.listeners.get('message') || []) fn({ data });
      });
    }
    close() {}
  }

  const desktopDataDir = path.join(macHome, '.gemini', 'antigravity', 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const dualLeaseFile = path.join(tmpRoot, 'dual-lease.json');
  const ctrlDualDesktop = createWindowBridgeController({
    env: { HOME: macHome, ANTIGRAVITY_EXECUTABLE_DATA_DIR: desktopDataDir },
    platform: 'darwin',
    homeDir: macHome,
    leaseFilePath: dualLeaseFile,
    autoConfigureIdeArgv: false,
    WebSocketImpl: FakeIdeWS,
    getLocalHubPortsFn: () => ({ allPorts: new Set(), httpsPorts: new Set(), csrfTokens: new Set() }),
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: false }),
    getBundleVersionFn: () => '124-dual',
    readAssetFn: async (rel) => (String(rel).endsWith('app.js') ? '/* __MOCK_APP_JS__ */' : '/* css */'),
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
  });
  try {
    const dualSyncOut = await ctrlDualDesktop.syncAllWindows();
    assert.ok(dualSyncOut.aliveCount >= 1, 'Live IDE window still stays mounted while Desktop is leader');
    assert.ok(injectedUrls.some((u) => u.includes('/devtools/page/ide-win-1')));
    const stDual = ctrlDualDesktop.getBridgeStatus();
    assert.equal(stDual.state, 'no_devtools_port', 'Live IDE must not mask missing Desktop debug port as active');
    assert.equal(stDual.targetProduct, 'desktop');
    assert.equal(stDual.stalePortDetected, false);
    const savedDualLease = JSON.parse(fs.readFileSync(dualLeaseFile, 'utf8'));
    assert.deepEqual(savedDualLease.liveProducts, ['ide']);

    // Verify BridgeStatusNotice remains visible on Desktop with Desktop CTA
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const { document } = createMockDom();
    globalThis.document = document;
    globalThis.window = {
      location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
      addEventListener() {},
      removeEventListener() {},
    };
    try {
      const { BridgeStatusNotice } = await import('../src/components/settings/BridgeStatusNotice.js');
      const notice = BridgeStatusNotice({});
      notice.refs.update({ visible: true, hostPlatform: 'darwin', windowBridge: stDual });
      assert.equal(notice.el.hasAttribute('hidden'), false, 'BridgeStatusNotice must remain visible on unmounted Desktop');
      assert.doesNotMatch(notice.refs.relaunchBtnEl.textContent, /IDE/);
      notice.destroy();
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  } finally {
    await ctrlDualDesktop.stop();
  }

  // 5. Follower lease isolation: Desktop follower yielding to IDE sidecar leader keeps targetProduct=desktop & state=no_devtools_port
  const followerLeaseFile = path.join(tmpRoot, 'follower-lease.json');
  const otherLivePid = process.ppid > 1 && process.ppid !== process.pid ? process.ppid : process.pid + 1;
  fs.writeFileSync(
    followerLeaseFile,
    JSON.stringify({
      pid: otherLivePid,
      role: 'sidecar',
      bundleVersion: '124-follow',
      syncState: 'active',
      aliveCount: 1,
      targets: 1,
      argvConfigured: true,
      launcherConfigured: true,
      argvUpdatedThisBoot: true,
      stalePortDetected: false,
      targetProduct: 'ide',
      liveProducts: ['ide'],
      staleProducts: [],
      canRelaunch: true,
      updatedAtMs: Date.now(),
    }),
    'utf8'
  );
  const ctrlDesktopFollower = createWindowBridgeController({
    env: { HOME: macHome, ANTIGRAVITY_EXECUTABLE_DATA_DIR: desktopDataDir },
    platform: 'darwin',
    homeDir: macHome,
    leaseFilePath: followerLeaseFile,
    autoConfigureIdeArgv: false,
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: false }),
    getBundleVersionFn: () => '124-follow',
    readAssetFn: async () => '',
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
  });
  try {
    const yieldOut = await ctrlDesktopFollower.syncAllWindows();
    assert.equal(yieldOut.reason, 'follower_yield');
    const stFollow = ctrlDesktopFollower.getBridgeStatus();
    assert.equal(stFollow.targetProduct, 'desktop', 'IDE leader lease must not hijack Desktop follower targetProduct');
    assert.equal(stFollow.state, 'no_devtools_port', 'IDE-only liveProducts in lease must not mask Desktop follower state');
    assert.equal(stFollow.argvConfigured, false, 'IDE leader argvConfigured must not leak into Desktop follower');
    assert.equal(stFollow.launcherConfigured, false);
  } finally {
    await ctrlDesktopFollower.stop();
  }

  // Reverse follower check: IDE follower yielding to Desktop leader (whose lease reports liveProducts=['ide']) sees active
  fs.writeFileSync(
    followerLeaseFile,
    JSON.stringify({
      pid: otherLivePid,
      role: 'sidecar',
      bundleVersion: '124-follow',
      syncState: 'no_devtools_port',
      aliveCount: 1,
      targets: 1,
      argvConfigured: false,
      launcherConfigured: false,
      stalePortDetected: false,
      targetProduct: 'desktop',
      liveProducts: ['ide'],
      staleProducts: [],
      canRelaunch: true,
      updatedAtMs: Date.now(),
    }),
    'utf8'
  );
  const ideDataDir = path.join(macHome, '.gemini', 'antigravity-ide', 'sidecar_data', 'usage-monitor', 'panel', 'data');
  const ctrlIdeFollower = createWindowBridgeController({
    env: { HOME: macHome, ANTIGRAVITY_EXECUTABLE_DATA_DIR: ideDataDir },
    platform: 'darwin',
    homeDir: macHome,
    leaseFilePath: followerLeaseFile,
    autoConfigureIdeArgv: false,
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual', autoConfigureLaunch: false }),
    getBundleVersionFn: () => '124-follow',
    readAssetFn: async () => '',
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
  });
  try {
    const ideYieldOut = await ctrlIdeFollower.syncAllWindows();
    assert.equal(ideYieldOut.reason, 'follower_yield');
    const stIdeFollow = ctrlIdeFollower.getBridgeStatus();
    assert.equal(stIdeFollow.targetProduct, 'ide');
    assert.equal(stIdeFollow.state, 'active');
  } finally {
    await ctrlIdeFollower.stop();
  }
});

test('DevToolsActivePort stale/overwritten file recovers live IDE browser CDP port via process fallback and caches it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-port-recover-'));
  try {
    const idePortFile = path.join(tmpDir, 'Antigravity IDE', 'DevToolsActivePort');
    const desktopPortFile = path.join(tmpDir, 'Antigravity', 'DevToolsActivePort');
    fs.mkdirSync(path.dirname(idePortFile), { recursive: true });
    fs.mkdirSync(path.dirname(desktopPortFile), { recursive: true });
    fs.writeFileSync(idePortFile, '52498\n/devtools/browser/overwritten-stale-ide\n', 'utf8');
    fs.writeFileSync(desktopPortFile, '62886\n/devtools/browser/live-desktop\n', 'utf8');

    let nowMs = 100_000;
    let processScanCalls = 0;
    let idePortAlive = true;
    const probedPorts = [];

    const prober = createDevToolsPortProber({
      nowFn: () => nowMs,
      processScanCooldownMs: 15_000,
      discoverProcessPortsFn: async (missingProducts) => {
        processScanCalls += 1;
        assert.equal(missingProducts.has('ide'), true);
        assert.equal(missingProducts.has('desktop'), false);
        return [
          { product: 'ide', port: 52409 }, // Node utility inspector (must be ignored)
          { product: 'ide', port: 53262 }, // Real Antigravity IDE browser CDP port
        ];
      },
      fetchVersionFn: async (port) => {
        probedPorts.push(port);
        if (port === 62886) {
          return {
            Browser: 'Chrome/152.0.0.0',
            'User-Agent': 'Mozilla/5.0 Antigravity/2.36.0 Chrome/152.0.0.0 Electron/44.9.1',
            webSocketDebuggerUrl: 'ws://127.0.0.1:62886/devtools/browser/live-desktop',
          };
        }
        if (port === 52409) {
          return {
            Browser: 'node.js/v22.21.1',
            'Protocol-Version': '1.1',
          };
        }
        if (port === 53262 && idePortAlive) {
          return {
            Browser: 'Chrome/142.0.7444.175',
            'User-Agent': 'Mozilla/5.0 AntigravityIDE/1.107.0 Chrome/142.0.7444.175 Electron/39.2.3',
            webSocketDebuggerUrl: 'ws://127.0.0.1:53262/devtools/browser/live-ide-uuid',
          };
        }
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });

    // 1. Initial probe hits stale 52498 -> triggers 1 process scan -> recovers 53262 and ignores Node inspector 52409
    const first = await prober.probeActiveDevToolsPorts({
      candidateFiles: [desktopPortFile, idePortFile],
    });
    assert.equal(processScanCalls, 1);
    assert.deepEqual(first.livePorts, [62886, 53262]);
    assert.deepEqual(first.liveProducts.sort(), ['desktop', 'ide']);
    assert.deepEqual(first.staleProducts, []);
    assert.deepEqual(first.staleFiles, []);
    assert.equal(first.stalePortDetected, false);
    assert.deepEqual(prober.getRecoveredLivePorts(), [53262]);

    // 2. Subsequent probe verifies cached recovered port directly without re-scanning OS processes
    nowMs += 3_000;
    const second = await prober.probeActiveDevToolsPorts({
      candidateFiles: [desktopPortFile, idePortFile],
    });
    assert.equal(processScanCalls, 1, 'cached recovered port must not trigger another process scan');
    assert.deepEqual(second.livePorts, [62886, 53262]);
    assert.equal(second.stalePortDetected, false);

    // 3. If recovered IDE port later dies within cooldown, stale status resumes and cooldown prevents thrashing
    idePortAlive = false;
    nowMs += 3_000;
    const third = await prober.probeActiveDevToolsPorts({
      candidateFiles: [desktopPortFile, idePortFile],
    });
    assert.equal(processScanCalls, 1, 'cooldown must prevent immediate rescan after recovered port dies');
    assert.deepEqual(third.livePorts, [62886]);
    assert.deepEqual(third.staleProducts, ['ide']);
    assert.equal(third.stalePortDetected, true);
    assert.deepEqual(prober.getRecoveredLivePorts(), []);

    // 4. After cooldown expires and IDE restarts on 53262, recovery succeeds again
    idePortAlive = true;
    nowMs += 15_000;
    const fourth = await prober.probeActiveDevToolsPorts({
      candidateFiles: [desktopPortFile, idePortFile],
    });
    assert.equal(processScanCalls, 2);
    assert.deepEqual(fourth.livePorts, [62886, 53262]);
    assert.equal(fourth.stalePortDetected, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows process-port fallback: stale-only trigger, per-product backoff & file-change re-arm, process-image priority, and localized netstat parsing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-win-fallback-hardening-'));
  try {
    // 1. Missing DevToolsActivePort for an uninstalled/inactive product must NOT trigger process scanning
    const desktopOnlyFile = path.join(tmpDir, 'Antigravity', 'DevToolsActivePort');
    const missingIdeFile = path.join(tmpDir, 'Antigravity IDE', 'DevToolsActivePort');
    fs.mkdirSync(path.dirname(desktopOnlyFile), { recursive: true });
    fs.writeFileSync(desktopOnlyFile, '62886\n/devtools/browser/live-desktop\n', 'utf8');

    let idleScanCalls = 0;
    const idleProber = createDevToolsPortProber({
      timeoutMs: 300,
      processScanCooldownMs: 15_000,
      discoverProcessPortsFn: async () => {
        idleScanCalls += 1;
        return [];
      },
      fetchVersionFn: async (port) => {
        if (port === 62886) {
          return {
            Browser: 'Chrome/152.0.0.0',
            webSocketDebuggerUrl: 'ws://127.0.0.1:62886/devtools/browser/live-desktop',
          };
        }
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });
    const idleRes = await idleProber.probeActiveDevToolsPorts({
      candidateFiles: [desktopOnlyFile, missingIdeFile],
    });
    assert.deepEqual(idleRes.livePorts, [62886]);
    assert.equal(idleScanCalls, 0, 'Non-existent DevToolsActivePort file must not trigger process fallback scan');

    // 2. Stale file for a genuinely closed host backs off (15s -> 60s -> 300s) and re-arms immediately when file changes
    const staleIdeFile = path.join(tmpDir, 'closed-ide', 'Antigravity IDE', 'DevToolsActivePort');
    fs.mkdirSync(path.dirname(staleIdeFile), { recursive: true });
    fs.writeFileSync(staleIdeFile, '52100\n/devtools/browser/closed-ide-1\n', 'utf8');

    let nowMs = 1_000_000;
    let backoffScanCalls = 0;
    const backoffProber = createDevToolsPortProber({
      timeoutMs: 300,
      processScanCooldownMs: 15_000,
      nowFn: () => nowMs,
      discoverProcessPortsFn: async (products) => {
        backoffScanCalls += 1;
        assert.deepEqual(Array.from(products), ['ide']);
        return [];
      },
      fetchVersionFn: async () => {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });

    // Scan #1 (initial stale miss -> next wait 15s)
    await backoffProber.probeActiveDevToolsPorts({ candidateFiles: [staleIdeFile] });
    assert.equal(backoffScanCalls, 1);

    // Still inside 15s window -> skipped
    nowMs += 14_000;
    await backoffProber.probeActiveDevToolsPorts({ candidateFiles: [staleIdeFile] });
    assert.equal(backoffScanCalls, 1);

    // At 15s -> Scan #2 (second consecutive miss -> next wait 60s)
    nowMs += 1_000;
    await backoffProber.probeActiveDevToolsPorts({ candidateFiles: [staleIdeFile] });
    assert.equal(backoffScanCalls, 2);

    // At +45s (inside 60s backoff) -> skipped
    nowMs += 45_000;
    await backoffProber.probeActiveDevToolsPorts({ candidateFiles: [staleIdeFile] });
    assert.equal(backoffScanCalls, 2);

    // At +60s -> Scan #3 (third consecutive miss -> next wait 300s)
    nowMs += 15_000;
    await backoffProber.probeActiveDevToolsPorts({ candidateFiles: [staleIdeFile] });
    assert.equal(backoffScanCalls, 3);

    // At +200s (inside 300s backoff) -> skipped
    nowMs += 200_000;
    await backoffProber.probeActiveDevToolsPorts({ candidateFiles: [staleIdeFile] });
    assert.equal(backoffScanCalls, 3);

    // Updating stale DevToolsActivePort file content re-arms scan immediately without waiting for 300s cap
    fs.writeFileSync(staleIdeFile, '52101\n/devtools/browser/closed-ide-2\n', 'utf8');
    nowMs += 1_000;
    await backoffProber.probeActiveDevToolsPorts({ candidateFiles: [staleIdeFile] });
    assert.equal(backoffScanCalls, 4, 'Modified stale DevToolsActivePort file must immediately re-arm process scan');

    // 3. Authoritative OS process image product takes precedence over generic User-Agent heuristics
    const genericUaIdeFile = path.join(tmpDir, 'ua-prio', 'Antigravity IDE', 'DevToolsActivePort');
    const genericUaDeskFile = path.join(tmpDir, 'ua-prio', 'Antigravity', 'DevToolsActivePort');
    fs.mkdirSync(path.dirname(genericUaIdeFile), { recursive: true });
    fs.mkdirSync(path.dirname(genericUaDeskFile), { recursive: true });
    fs.writeFileSync(genericUaIdeFile, '52200\n/devtools/browser/stale-ide\n', 'utf8');
    fs.writeFileSync(genericUaDeskFile, '52201\n/devtools/browser/live-desk\n', 'utf8');

    const prioProber = createDevToolsPortProber({
      timeoutMs: 300,
      discoverProcessPortsFn: async (products) => {
        assert.deepEqual(Array.from(products), ['ide']);
        return [{ product: 'ide', port: 53300 }];
      },
      fetchVersionFn: async (port) => {
        if (port === 52201) {
          return {
            Browser: 'Chrome/152.0.0.0',
            'User-Agent': 'Mozilla/5.0 Antigravity/2.40.0 Chrome/152.0.0.0',
            webSocketDebuggerUrl: 'ws://127.0.0.1:52201/devtools/browser/live-desk',
          };
        }
        if (port === 53300) {
          return {
            Browser: 'Chrome/142.0.7444.175',
            // Generic UA mentions "Antigravity" without "IDE", yet OS process image identified it as 'ide'
            'User-Agent': 'Mozilla/5.0 Antigravity/2.40.0 Chrome/142.0.7444.175 Electron/39.2.3',
            webSocketDebuggerUrl: 'ws://127.0.0.1:53300/devtools/browser/recovered-ide',
          };
        }
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
    });
    const prioRes = await prioProber.probeActiveDevToolsPorts({
      candidateFiles: [genericUaDeskFile, genericUaIdeFile],
    });
    assert.deepEqual(prioRes.livePorts, [52201, 53300]);
    assert.deepEqual(prioRes.liveProducts.sort(), ['desktop', 'ide']);
    assert.deepEqual(prioRes.staleProducts, []);

    // 4. Localized Windows netstat parsing handles non-English states (German ABHÖREN, French ÉCOUTE) via 0.0.0.0:0 / [::]:0
    const pidMap = new Map([
      ['1001', 'ide'],
      ['1002', 'desktop'],
    ]);
    const localizedNetstat = [
      'Aktive Verbindungen',
      '  Proto  Lokale Adresse         Remoteadresse          Status           PID',
      '  TCP    127.0.0.1:53262        0.0.0.0:0              ABHÖREN          1001',
      '  TCP    [::1]:53263            [::]:0                 ÉCOUTE           1002',
      '  TCP    127.0.0.1:53264        127.0.0.1:61000        HERGESTELLT      1001',
      '  TCP    0.0.0.0:53265          0.0.0.0:0              ABHÖREN          1001',
      '  TCP    127.0.0.1:53266        0.0.0.0:0              LISTENING        9999',
      '  UDP    127.0.0.1:53267        *:*                                     1001',
    ].join('\r\n');
    assert.deepEqual(parseWindowsNetstatListeningPorts(localizedNetstat, pidMap), [
      { product: 'ide', port: 53262 },
      { product: 'desktop', port: 53263 },
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IDE extension chat DOM route snippet avoids stale initial pathname UUID on blank conversation and binds focus watcher', () => {
  const snippet = buildDomRouteCascadeIdSnippet();
  const staleUuid = 'c507c5f3-b5c3-4d9a-98fe-e0f1b93cbd22';
  const evalSnippet = (winObj, docObj) =>
    new Function('window', 'document', `return ${snippet};`)(winObj, docObj);

  // Modern IDE extension chat shell with no conversation-view / selected row (e.g. blank new chat) returns ''
  const blankExtResult = evalSnippet(
    { location: { pathname: `/c/${staleUuid}`, search: '?extensionView=true&hostVariant=antigravity-ide' } },
    {
      activeElement: null,
      querySelector(sel) {
        if (sel.includes('conversation-list-sidebar')) return {};
        return null;
      },
      querySelectorAll() {
        return [];
      },
    }
  );
  assert.equal(blankExtResult, '');

  // Legacy extension view without modern chat shell testids preserves pathname fallback
  const legacyExtResult = evalSnippet(
    { location: { pathname: `/c/${staleUuid}`, search: '?extensionView=true' } },
    {
      activeElement: null,
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
    }
  );
  assert.equal(legacyExtResult, staleUuid);

  // Route probe expression registers and disposes window focus listener for multi-pane IDE chat switching
  const probeExpr = buildIdeChatRouteProbeExpression(51896, 'tok-test', snippet);
  const added = [];
  const removed = [];
  const fakeWin = {
    innerWidth: 800,
    innerHeight: 600,
    location: { pathname: `/c/${staleUuid}`, search: '?extensionView=true' },
    addEventListener(ev, fn) {
      added.push([ev, fn]);
    },
    removeEventListener(ev, fn) {
      removed.push([ev, fn]);
    },
  };
  const fakeDoc = {
    hidden: false,
    hasFocus: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  new Function('window', 'document', 'fetch', `return ${probeExpr};`)(
    fakeWin,
    fakeDoc,
    async () => ({ ok: true })
  );
  assert.equal(added.some(([ev]) => ev === 'focus'), true);
  fakeWin.__agUsageMonitorRouteWatcher.dispose();
  assert.equal(removed.some(([ev]) => ev === 'focus'), true);
});

test('Standby socket resets (ECONNRESET/ETIMEDOUT/INVALID_JSON) never permanently poison DevToolsActivePort probe and Connection: close disables keep-alive pooling', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-standby-probe-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const portFile = path.join(tmpDir, 'Antigravity', 'DevToolsActivePort');
  fs.mkdirSync(path.dirname(portFile), { recursive: true });
  fs.writeFileSync(portFile, '54888\n/devtools/browser/standby-live\n', 'utf8');

  // 1. Previously verified live port encountering ECONNRESET / ETIMEDOUT / INVALID_JSON stays out of negativeCache
  let mode = 'live';
  let probeCalls = 0;
  const liveProber = createDevToolsPortProber({
    timeoutNegativeTtlMs: 15_000,
    fetchVersionFn: async (port) => {
      probeCalls += 1;
      if (mode === 'econnreset') {
        const err = new Error('socket hang up');
        err.code = 'ECONNRESET';
        throw err;
      }
      if (mode === 'etimedout') {
        const err = new Error('connect ETIMEDOUT');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      if (mode === 'invalid_json') {
        throw new Error('INVALID_JSON');
      }
      return {
        Browser: 'Chrome/152.0.7977.167',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/standby-live`,
      };
    },
  });

  const ok1 = await liveProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(ok1.livePorts, [54888]);
  assert.equal(probeCalls, 1);

  for (const transientMode of ['econnreset', 'etimedout', 'invalid_json']) {
    mode = transientMode;
    const miss = await liveProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
    assert.deepEqual(miss.livePorts, []);
    assert.equal(miss.hasTransientTimeout, true, `${transientMode} must report transient miss`);
    assert.equal(miss.stalePortDetected, false, `${transientMode} on verified live port must not trigger stalePortDetected`);
    assert.equal(liveProber.getNegativeCacheSize(), 0, `${transientMode} on verified live port must not poison negativeCache`);
  }

  mode = 'live';
  const recovered = await liveProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(recovered.livePorts, [54888]);
  assert.equal(recovered.stalePortDetected, false);
  assert.equal(probeCalls, 5);

  // 2. Unverified port hitting ECONNRESET expires after timeoutNegativeTtlMs, and ECONNREFUSED expires after refusedNegativeTtlMs
  let fakeNow = 100_000;
  let coldMode = 'econnreset';
  let coldCalls = 0;
  const ttlProber = createDevToolsPortProber({
    timeoutNegativeTtlMs: 15_000,
    refusedNegativeTtlMs: 60_000,
    nowFn: () => fakeNow,
    fetchVersionFn: async (port) => {
      coldCalls += 1;
      if (coldMode === 'econnreset') {
        const err = new Error('read ECONNRESET');
        err.code = 'ECONNRESET';
        throw err;
      }
      if (coldMode === 'refused') {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      }
      if (coldMode === 'mismatch') {
        return {
          Browser: 'Chrome/152.0',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/other-instance`,
        };
      }
      return {
        Browser: 'Chrome/152.0',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/standby-live`,
      };
    },
  });

  const c1 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(c1.livePorts, []);
  assert.equal(c1.stalePortDetected, true);
  assert.equal(coldCalls, 1);

  fakeNow += 5_000;
  const c2 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(c2.livePorts, []);
  assert.equal(coldCalls, 1, 'ECONNRESET cached within 15s TTL');

  coldMode = 'live';
  fakeNow += 11_000;
  const c3 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(c3.livePorts, [54888], 'ECONNRESET negative cache must expire after TTL and self-heal');
  assert.equal(c3.stalePortDetected, false);
  assert.equal(coldCalls, 2);

  // Hard ECONNREFUSED caches immediately, skips short-term polls, then self-heals after refusedNegativeTtlMs
  coldMode = 'refused';
  const r1 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(r1.livePorts, []);
  assert.equal(r1.stalePortDetected, true);
  assert.equal(coldCalls, 3);

  fakeNow += 30_000;
  const r2 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(r2.livePorts, []);
  assert.equal(coldCalls, 3, 'ECONNREFUSED skipped within refusedNegativeTtlMs');

  coldMode = 'live';
  fakeNow += 31_000;
  const r3 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(r3.livePorts, [54888], 'ECONNREFUSED safety-net TTL allows recovery if port returns');
  assert.equal(coldCalls, 4);

  // Permanent browserWsPath identity mismatch stays negative-cached until DevToolsActivePort changes
  coldMode = 'mismatch';
  const m1 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(m1.livePorts, []);
  assert.equal(m1.staleFiles[0]?.reason, 'browser_ws_path_mismatch');
  assert.equal(coldCalls, 5);

  coldMode = 'live';
  fakeNow += 600_000;
  const m2 = await ttlProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(m2.livePorts, []);
  assert.equal(coldCalls, 5, 'Identity mismatch remains cached until file metadata changes');

  // 3. Real HTTP probe sends Connection: close so pooled keep-alive sockets cannot trigger stale ECONNRESET
  const seenConnectionHeaders = [];
  let srvPort = 0;
  const srv = http.createServer((req, res) => {
    seenConnectionHeaders.push(String(req.headers.connection || '').toLowerCase());
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          Browser: 'Chrome/152.0.7977.167',
          webSocketDebuggerUrl: `ws://127.0.0.1:${srvPort}/devtools/browser/no-keepalive`,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(() => resolve())));
  srvPort = srv.address().port;
  fs.writeFileSync(portFile, `${srvPort}\n/devtools/browser/no-keepalive\n`, 'utf8');

  const realProber = createDevToolsPortProber({ timeoutMs: 500 });
  const realRes = await realProber.probeActiveDevToolsPorts({ candidateFiles: [portFile] });
  assert.deepEqual(realRes.livePorts, [srvPort]);
  assert.deepEqual(seenConnectionHeaders, ['close']);
});
