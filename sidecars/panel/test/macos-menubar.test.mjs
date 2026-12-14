import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_MENUBAR_PORT,
  MENUBAR_APP_NAME,
  MENUBAR_LAUNCH_AGENT_LABEL,
  SWIFT_SOURCE_PATH,
  buildMenubarInfoPlistXml,
  buildMenubarLaunchAgentPlistXml,
  formatMacosMenubarHelpText,
  getMacosMenubarStatus,
  installMacosMenubarApp,
  parseMacosMenubarCliArgs,
  resolveNodeExecutable,
  uninstallMacosMenubarApp,
} from '../macos-menubar/installer.mjs';

test('parseMacosMenubarCliArgs parses commands, flags, env defaults, and rejects invalid inputs', () => {
  const def = parseMacosMenubarCliArgs([], {});
  assert.equal(def.action, 'install');
  assert.equal(def.port, DEFAULT_MENUBAR_PORT);
  assert.equal(def.portExplicit, false);
  assert.equal(def.loginItem, true);
  assert.equal(def.openAfterInstall, true);
  assert.equal(def.help, false);

  const custom = parseMacosMenubarCliArgs(
    ['install', '--port=9091', '--system', '--no-login-item', '--no-open'],
    {}
  );
  assert.equal(custom.action, 'install');
  assert.equal(custom.port, 9091);
  assert.equal(custom.portExplicit, true);
  assert.equal(custom.appDir, '/Applications');
  assert.equal(custom.loginItem, false);
  assert.equal(custom.openAfterInstall, false);

  const envDriven = parseMacosMenubarCliArgs(['status'], { USAGE_MONITOR_STANDALONE_PORT: '8899' });
  assert.equal(envDriven.action, 'status');
  assert.equal(envDriven.port, 8899);
  assert.equal(envDriven.portExplicit, true);

  const rmCmd = parseMacosMenubarCliArgs(['remove', '--app-dir', '/tmp/custom-apps'], {});
  assert.equal(rmCmd.action, 'uninstall');
  assert.equal(rmCmd.appDir, '/tmp/custom-apps');

  assert.equal(parseMacosMenubarCliArgs(['--help'], {}).help, true);
  assert.match(formatMacosMenubarHelpText(), /macos-menubar\.mjs/);

  assert.throws(() => parseMacosMenubarCliArgs(['--port', '80'], {}), /Invalid port/);
  assert.throws(() => parseMacosMenubarCliArgs(['unknown-cmd'], {}), /Unknown command/);
  assert.throws(() => parseMacosMenubarCliArgs(['--bad-flag'], {}), /Unknown option/);
  assert.throws(() => parseMacosMenubarCliArgs(['--patch-mcp-node'], {}), /Unknown option/);
});

test('Info.plist and LaunchAgent XML builders escape special characters and include macOS ATS & LSUIElement keys', () => {
  const infoXml = buildMenubarInfoPlistXml({
    appName: 'UsageMonitorBar',
    displayName: 'Usage & Speed <Monitor>',
    version: '1.5.8',
  });
  assert.match(infoXml, /Usage &amp; Speed &lt;Monitor&gt;/);
  assert.match(infoXml, /<key>LSUIElement<\/key>\s*<true\/>/);
  assert.match(infoXml, /<key>NSAllowsLocalNetworking<\/key>\s*<true\/>/);

  const agentXml = buildMenubarLaunchAgentPlistXml({
    executablePath: '/Users/test/Applications/UsageMonitorBar.app/Contents/MacOS/UsageMonitorBar',
    port: 8787,
    pluginRoot: '/Users/test/.gemini/config/plugins/usage-monitor',
    nodePath: '/Users/test/.local/bin/node',
  });
  assert.match(agentXml, /<string>local\.usage-monitor\.menubar<\/string>/);
  assert.match(agentXml, /<key>USAGE_MONITOR_MENUBAR_PORT<\/key>\s*<string>8787<\/string>/);
  assert.match(agentXml, /<key>USAGE_MONITOR_NODE_PATH<\/key>\s*<string>\/Users\/test\/\.local\/bin\/node<\/string>/);
});

test('resolveNodeExecutable discovers explicit, nvm, and user-local node binaries', () => {
  const fakeExistSet = new Set([
    '/Users/alice/.nvm/versions/node',
    '/Users/alice/.nvm/versions/node/v22.14.0/bin/node',
    '/Users/alice/.nvm/versions/node/v24.2.0/bin/node',
  ]);
  const resolved = resolveNodeExecutable({
    explicitNodePath: '',
    execPath: '',
    env: {},
    homeDir: '/Users/alice',
    existsSyncFn: (p) => fakeExistSet.has(p),
    readdirSyncFn: () => ['v22.14.0', 'v24.2.0'],
  });
  assert.equal(resolved, '/Users/alice/.nvm/versions/node/v24.2.0/bin/node');
});

test('install, status, and uninstall lifecycle works cleanly in an isolated sandbox across platforms', (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ag-um-menubar-test-'));
  t.after(() => {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  });

  const homeDir = join(workDir, 'home');
  const pluginRoot = join(workDir, 'plugin');
  const appDir = join(homeDir, 'Applications');
  const geminiDir = join(homeDir, '.gemini');
  mkdirSync(join(pluginRoot, 'sidecars', 'panel'), { recursive: true });
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'usage-monitor', version: '1.5.8' }));
  writeFileSync(
    join(pluginRoot, 'mcp_config.json'),
    JSON.stringify({ mcpServers: { host: { command: 'node', args: ['mcp-entry.mjs'], env: {} } } })
  );
  writeFileSync(
    join(pluginRoot, 'sidecars', 'panel', 'sidecar.json'),
    JSON.stringify({ command: 'node', args: ['main.mjs'] })
  );

  // Guard on non-darwin platforms
  assert.throws(
    () =>
      installMacosMenubarApp({
        platform: 'linux',
        homeDir,
        pluginRoot,
      }),
    /only be built and installed on macOS/
  );

  // Mock swiftc & codesign so full bundle packaging is verified on Linux/Windows/macOS CI alike
  const calls = [];
  const mockExecFileSync = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd.endsWith('swiftc') && args.includes('-o')) {
      const outIdx = args.indexOf('-o');
      writeFileSync(args[outIdx + 1], '#!/bin/sh\necho mock-binary\n', { mode: 0o755 });
    }
    return Buffer.alloc(0);
  };

  const fakeNode = join(homeDir, '.local', 'bin', 'node');
  mkdirSync(join(homeDir, '.local', 'bin'), { recursive: true });
  writeFileSync(fakeNode, '', { mode: 0o755 });

  const installRes = installMacosMenubarApp({
    appDir,
    port: 8799,
    portExplicit: true,
    loginItem: true,
    openAfterInstall: true,
    pluginRoot,
    swiftSourcePath: SWIFT_SOURCE_PATH,
    homeDir,
    env: { ANTIGRAVITY_GEMINI_DIR: geminiDir },
    platform: 'darwin',
    uid: 501,
    execPath: fakeNode,
    execFileSyncFn: mockExecFileSync,
    existsSyncFn: (p) => p === '/usr/bin/swiftc' || existsSync(p),
  });

  assert.equal(installRes.port, 8799);
  assert.equal(installRes.opened, true);
  assert.ok(existsSync(installRes.executablePath));
  assert.ok(existsSync(join(installRes.appBundlePath, 'Contents', 'Info.plist')));

  // Verify launchctl bootstrap was invoked for gui/501
  assert.ok(
    calls.some(
      (c) =>
        c.cmd === 'launchctl' &&
        c.args[0] === 'bootstrap' &&
        c.args[1] === 'gui/501' &&
        c.args[2] === installRes.launchAgentPath
    ),
    'install with loginItem + openAfterInstall must register service via launchctl bootstrap'
  );

  const bundledCfg = JSON.parse(
    readFileSync(join(installRes.appBundlePath, 'Contents', 'Resources', 'menubar-config.json'), 'utf8')
  );
  assert.equal(bundledCfg.port, 8799);
  assert.equal(bundledCfg.nodePath, fakeNode);
  assert.equal(bundledCfg.pluginRoot, pluginRoot);

  // Install never modifies git-tracked mcp_config.json or sidecar.json
  const mcpAfterDefault = JSON.parse(readFileSync(join(pluginRoot, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpAfterDefault.mcpServers.host.command, 'node');
  const sidecarAfterDefault = JSON.parse(readFileSync(join(pluginRoot, 'sidecars', 'panel', 'sidecar.json'), 'utf8'));
  assert.equal(sidecarAfterDefault.command, 'node');

  // Verify status reports installed + LaunchAgent enabled
  const st = getMacosMenubarStatus({
    appDir,
    homeDir,
    env: { ANTIGRAVITY_GEMINI_DIR: geminiDir },
    platform: 'darwin',
    existsSyncFn: (p) => p === '/usr/bin/swiftc' || existsSync(p),
  });
  assert.equal(st.installed, true);
  assert.equal(st.launchAgentEnabled, true);
  assert.equal(st.port, 8799);

  // Uninstall runs launchctl bootout and removes both LaunchAgent and .app bundle
  calls.length = 0;
  const unRes = uninstallMacosMenubarApp({
    appDir,
    homeDir,
    platform: 'darwin',
    uid: 501,
    execFileSyncFn: mockExecFileSync,
  });
  assert.ok(
    calls.some(
      (c) => c.cmd === 'launchctl' && c.args[0] === 'bootout' && c.args[1] === 'gui/501'
    ),
    'uninstall must unload service via launchctl bootout'
  );
  assert.equal(unRes.removedLaunchAgent, true);
  assert.equal(unRes.removedBundles.length, 1);
  assert.equal(existsSync(installRes.appBundlePath), false);
  assert.equal(
    existsSync(join(homeDir, 'Library', 'LaunchAgents', `${MENUBAR_LAUNCH_AGENT_LABEL}.plist`)),
    false
  );
});

test(
  'main.swift compiles cleanly with system swiftc on macOS',
  { skip: process.platform !== 'darwin' || !existsSync('/usr/bin/swiftc') },
  (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'ag-um-swiftc-test-'));
    t.after(() => {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup error
      }
    });

    const outBin = join(workDir, MENUBAR_APP_NAME);
    execFileSync(
      '/usr/bin/swiftc',
      ['-parse-as-library', '-framework', 'AppKit', '-framework', 'WebKit', SWIFT_SOURCE_PATH, '-o', outBin],
      { stdio: 'pipe' }
    );
    assert.ok(existsSync(outBin));
    assert.ok(statSync(outBin).size > 10_000);
  }
);
