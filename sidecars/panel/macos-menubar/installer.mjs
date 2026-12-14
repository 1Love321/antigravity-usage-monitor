/**
 * @fileoverview Native macOS Menu Bar companion app builder, installer, and uninstaller (`macos-menubar/installer.mjs`).
 *
 * Compiles `macos-menubar/main.swift` locally using macOS Command Line Tools (`swiftc`)
 * into a lightweight Apple Silicon / Intel native `UsageMonitorBar.app` (`LSUIElement = true`),
 * avoiding prebuilt binaries in git while providing a native Menu Bar ring gauge and frosted
 * Liquid Glass popover for macOS native `Gemini.app`, Antigravity Desktop/IDE, VS Code, and CLI users.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix as pathPosix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PANEL_DIR = resolve(__dirname, '..');
export const DEFAULT_PLUGIN_ROOT = resolve(DEFAULT_PANEL_DIR, '..', '..');
export const SWIFT_SOURCE_PATH = join(__dirname, 'main.swift');

export const MENUBAR_APP_NAME = 'UsageMonitorBar';
export const MENUBAR_BUNDLE_ID = 'local.yuhuan.usage-monitor-bar';
export const MENUBAR_LAUNCH_AGENT_LABEL = 'local.usage-monitor.menubar';
export const DEFAULT_MENUBAR_PORT = 8787;

export function escapePlistXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function normalizeMenubarPort(raw, fallback = DEFAULT_MENUBAR_PORT) {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1024 && n <= 65535) {
    return n;
  }
  return fallback;
}

/**
 * Parses CLI arguments for `macos-menubar.mjs`.
 *
 * @param {string[]} [argv=[]]
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function parseMacosMenubarCliArgs(argv = [], env = process.env) {
  let action = 'install';
  let actionExplicit = false;
  let appDir = '';
  let port = normalizeMenubarPort(env?.USAGE_MONITOR_MENUBAR_PORT || env?.USAGE_MONITOR_STANDALONE_PORT, 0);
  let portExplicit = Boolean(port > 0);
  let loginItem = true;
  let openAfterInstall = true;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i] || '').trim();
    if (!raw) continue;

    if (raw === '-h' || raw === '--help' || raw === 'help') {
      help = true;
      continue;
    }

    if (!raw.startsWith('-') && !actionExplicit) {
      const cmd = raw.toLowerCase();
      if (cmd === 'install' || cmd === 'uninstall' || cmd === 'remove' || cmd === 'status') {
        action = cmd === 'remove' ? 'uninstall' : cmd;
        actionExplicit = true;
        continue;
      }
      throw new Error(`Unknown command "${raw}". Expected install, uninstall, or status.`);
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const readVal = () => {
      if (eqIdx > 0) return raw.slice(eqIdx + 1).trim();
      if (i + 1 < argv.length) {
        i += 1;
        return String(argv[i] || '').trim();
      }
      throw new Error(`Missing value for ${flag}`);
    };

    if (flag === '--app-dir') {
      appDir = readVal();
    } else if (flag === '--system') {
      appDir = '/Applications';
    } else if (flag === '-p' || flag === '--port') {
      const val = readVal();
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
        throw new Error(`Invalid port "${val}". Expected an integer between 1024 and 65535.`);
      }
      port = parsed;
      portExplicit = true;
    } else if (flag === '--no-login-item') {
      loginItem = false;
    } else if (flag === '--login-item') {
      loginItem = true;
    } else if (flag === '--no-open') {
      openAfterInstall = false;
    } else if (flag === '--open') {
      openAfterInstall = true;
    } else {
      throw new Error(`Unknown option "${flag}". Run with --help for usage.`);
    }
  }

  return {
    action,
    appDir,
    port: port > 0 ? port : DEFAULT_MENUBAR_PORT,
    portExplicit,
    loginItem,
    openAfterInstall,
    help,
  };
}

export function formatMacosMenubarHelpText() {
  return [
    'Antigravity Usage Monitor — Native macOS Menu Bar Companion',
    '',
    'Usage:',
    '  node sidecars/panel/macos-menubar.mjs [install|uninstall|status] [options]',
    '',
    'Commands:',
    '  install                Compile and install UsageMonitorBar.app (default)',
    '  uninstall              Stop app, remove LaunchAgent, and delete app bundle',
    '  status                 Show current installation, port, and LaunchAgent status',
    '',
    'Options:',
    '  -p, --port <port>      Local web backend port (default: settings.standalonePort or 8787)',
    '      --app-dir <dir>    Target Applications directory (default: ~/Applications)',
    '      --system           Install into /Applications instead of ~/Applications',
    '      --no-login-item    Do not register LaunchAgent auto-start at login',
    '      --no-open          Build and install without launching immediately',
    '  -h, --help             Show this help message',
    '',
    'Examples:',
    '  node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/macos-menubar.mjs install',
    '  node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/macos-menubar.mjs uninstall',
  ].join('\n');
}

/**
 * Resolves an absolute Node.js binary path suitable for GUI LaunchServices environments
 * where `$PATH` is stripped to `/usr/bin:/bin:/usr/sbin:/sbin`.
 */
export function resolveNodeExecutable({
  explicitNodePath = '',
  execPath = process.execPath,
  env = process.env,
  homeDir = homedir(),
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
} = {}) {
  const candidates = [];
  if (explicitNodePath) candidates.push(String(explicitNodePath).trim());
  if (env?.USAGE_MONITOR_NODE_PATH) candidates.push(String(env.USAGE_MONITOR_NODE_PATH).trim());
  if (execPath) candidates.push(String(execPath).trim());

  const joinHome = homeDir.startsWith('/') ? pathPosix.join : join;
  candidates.push(
    joinHome(homeDir, '.local', 'bin', 'node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    joinHome(homeDir, '.volta', 'bin', 'node'),
    joinHome(homeDir, '.fnm', 'current', 'bin', 'node'),
    joinHome(homeDir, '.asdf', 'shims', 'node')
  );

  const nvmDir = joinHome(homeDir, '.nvm', 'versions', 'node');
  try {
    if (existsSyncFn(nvmDir)) {
      const vers = readdirSyncFn(nvmDir).sort().reverse();
      for (const ver of vers) {
        candidates.push(joinHome(nvmDir, String(ver), 'bin', 'node'));
      }
    }
  } catch {
    // ignore nvm directory read errors
  }

  for (const candidate of candidates) {
    if (candidate && existsSyncFn(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function buildMenubarInfoPlistXml({
  appName = MENUBAR_APP_NAME,
  displayName = 'Usage Monitor',
  bundleId = MENUBAR_BUNDLE_ID,
  version = '1.0.0',
} = {}) {
  const safeApp = escapePlistXml(appName);
  const safeDisplay = escapePlistXml(displayName);
  const safeBundleId = escapePlistXml(bundleId);
  const safeVer = escapePlistXml(version);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>en</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${safeDisplay}</string>`,
    '  <key>CFBundleExecutable</key>',
    `  <string>${safeApp}</string>`,
    '  <key>CFBundleIconFile</key>',
    '  <string>AppIcon</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${safeBundleId}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${safeDisplay}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${safeVer}</string>`,
    '  <key>CFBundleVersion</key>',
    '  <string>1</string>',
    '  <key>LSMinimumSystemVersion</key>',
    '  <string>13.0</string>',
    '  <key>LSUIElement</key>',
    '  <true/>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '  <key>NSAppTransportSecurity</key>',
    '  <dict>',
    '    <key>NSAllowsArbitraryLoads</key>',
    '    <true/>',
    '    <key>NSAllowsLocalNetworking</key>',
    '    <true/>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function buildMenubarLaunchAgentPlistXml({
  label = MENUBAR_LAUNCH_AGENT_LABEL,
  executablePath,
  port = DEFAULT_MENUBAR_PORT,
  pluginRoot = '',
  nodePath = '',
}) {
  const safeLabel = escapePlistXml(label);
  const safeExec = escapePlistXml(executablePath);
  const safePort = escapePlistXml(String(normalizeMenubarPort(port)));
  const envLines = [
    '    <key>USAGE_MONITOR_MENUBAR_PORT</key>',
    `    <string>${safePort}</string>`,
  ];
  if (pluginRoot) {
    envLines.push(
      '    <key>USAGE_MONITOR_PLUGIN_ROOT</key>',
      `    <string>${escapePlistXml(pluginRoot)}</string>`
    );
  }
  if (nodePath) {
    envLines.push(
      '    <key>USAGE_MONITOR_NODE_PATH</key>',
      `    <string>${escapePlistXml(nodePath)}</string>`
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${safeLabel}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${safeExec}</string>`,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envLines,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <false/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function resolveSidecarSettingsPaths(homeDir, env = process.env) {
  const geminiBase = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homeDir, '.gemini');
  return [
    join(geminiBase, 'antigravity', 'sidecar_data', 'usage-monitor', 'panel', 'data', 'settings.json'),
    join(geminiBase, 'antigravity', 'sidecar_data', 'usage-monitor', 'data', 'settings.json'),
    join(geminiBase, 'antigravity-ide', 'sidecar_data', 'usage-monitor', 'panel', 'data', 'settings.json'),
    join(geminiBase, 'antigravity-cli', 'sidecar_data', 'usage-monitor', 'panel', 'data', 'settings.json'),
  ];
}

function readExistingStandalonePort(homeDir, env = process.env, existsSyncFn = existsSync) {
  for (const p of resolveSidecarSettingsPaths(homeDir, env)) {
    try {
      if (!existsSyncFn(p)) continue;
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      const port = Number(parsed?.standalonePort);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
        return { port, settingsPath: p };
      }
    } catch {
      // ignore malformed settings
    }
  }
  return { port: 0, settingsPath: '' };
}

function ensureStandalonePortPersisted({
  port,
  portExplicit = false,
  homeDir = homedir(),
  env = process.env,
  existsSyncFn = existsSync,
}) {
  const candidates = resolveSidecarSettingsPaths(homeDir, env);
  const existingPath = candidates.find((p) => existsSyncFn(p)) || candidates[0];
  let obj = {};
  try {
    if (existsSyncFn(existingPath)) {
      obj = JSON.parse(readFileSync(existingPath, 'utf8')) || {};
    }
  } catch {
    obj = {};
  }
  const currentPort = Number(obj.standalonePort);
  const hasValidCurrent =
    Number.isInteger(currentPort) && currentPort >= 1024 && currentPort <= 65535;
  const targetPort = !portExplicit && hasValidCurrent ? currentPort : normalizeMenubarPort(port);
  if (obj.standalonePort !== targetPort) {
    obj.standalonePort = targetPort;
    mkdirSync(dirname(existingPath), { recursive: true });
    writeFileSync(existingPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  }
  return { port: targetPort, settingsPath: existingPath };
}

function resolveGuiDomainUid(uid) {
  if (Number.isInteger(uid) && uid >= 0) return uid;
  if (typeof process.getuid === 'function') return process.getuid();
  return 501;
}

function bootoutLaunchAgent({
  launchAgentPath = '',
  label = MENUBAR_LAUNCH_AGENT_LABEL,
  uid,
  execFileSyncFn = execFileSync,
} = {}) {
  const domain = `gui/${resolveGuiDomainUid(uid)}`;
  if (launchAgentPath) {
    try {
      execFileSyncFn('launchctl', ['bootout', domain, launchAgentPath], { stdio: 'ignore' });
    } catch {
      // ignore when not currently loaded from path
    }
  }
  try {
    execFileSyncFn('launchctl', ['bootout', `${domain}/${label}`], { stdio: 'ignore' });
  } catch {
    // ignore when service is not loaded
  }
}

function bootstrapLaunchAgent({
  launchAgentPath,
  label = MENUBAR_LAUNCH_AGENT_LABEL,
  uid,
  execFileSyncFn = execFileSync,
} = {}) {
  const domain = `gui/${resolveGuiDomainUid(uid)}`;
  try {
    execFileSyncFn('launchctl', ['enable', `${domain}/${label}`], { stdio: 'ignore' });
  } catch {
    // ignore enable failure on non-GUI session
  }
  try {
    execFileSyncFn('launchctl', ['bootstrap', domain, launchAgentPath], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function tryBuildAppIconIcns({
  svgPath,
  outIcnsPath,
  execFileSyncFn = execFileSync,
  existsSyncFn = existsSync,
}) {
  if (!svgPath || !existsSyncFn(svgPath)) return false;
  const workDir = mkdtempSync(join(tmpdir(), 'ag-um-icon-'));
  try {
    execFileSyncFn('qlmanage', ['-t', '-s', '1024', '-o', workDir, svgPath], { stdio: 'ignore' });
    const basePng = join(workDir, 'logo.svg.png');
    if (!existsSyncFn(basePng)) return false;
    const iconsetDir = join(workDir, 'AppIcon.iconset');
    mkdirSync(iconsetDir, { recursive: true });
    for (const sz of [16, 32, 128, 256, 512]) {
      execFileSyncFn(
        'sips',
        ['-z', String(sz), String(sz), basePng, '--out', join(iconsetDir, `icon_${sz}x${sz}.png`)],
        { stdio: 'ignore' }
      );
      const dbl = sz * 2;
      execFileSyncFn(
        'sips',
        ['-z', String(dbl), String(dbl), basePng, '--out', join(iconsetDir, `icon_${sz}x${sz}@2x.png`)],
        { stdio: 'ignore' }
      );
    }
    execFileSyncFn('iconutil', ['-c', 'icns', iconsetDir, '-o', outIcnsPath], { stdio: 'ignore' });
    return existsSyncFn(outIcnsPath);
  } catch {
    return false;
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export function getMacosMenubarStatus({
  appDir = '',
  homeDir = homedir(),
  env = process.env,
  platform = process.platform,
  existsSyncFn = existsSync,
} = {}) {
  const candidates = appDir
    ? [join(resolve(appDir), `${MENUBAR_APP_NAME}.app`)]
    : [
        join(homeDir, 'Applications', `${MENUBAR_APP_NAME}.app`),
        join('/Applications', `${MENUBAR_APP_NAME}.app`),
      ];
  const installedBundle = candidates.find((p) => existsSyncFn(p)) || '';
  const launchAgentPath = join(
    homeDir,
    'Library',
    'LaunchAgents',
    `${MENUBAR_LAUNCH_AGENT_LABEL}.plist`
  );
  const { port: configuredPort } = readExistingStandalonePort(homeDir, env, existsSyncFn);
  const swiftcPath = '/usr/bin/swiftc';

  return {
    supported: platform === 'darwin',
    installed: Boolean(installedBundle),
    appBundlePath: installedBundle,
    launchAgentPath,
    launchAgentEnabled: existsSyncFn(launchAgentPath),
    port: configuredPort || DEFAULT_MENUBAR_PORT,
    swiftcAvailable: platform === 'darwin' && existsSyncFn(swiftcPath),
  };
}

export function installMacosMenubarApp({
  appDir = '',
  port = DEFAULT_MENUBAR_PORT,
  portExplicit = false,
  loginItem = true,
  openAfterInstall = true,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  swiftSourcePath = SWIFT_SOURCE_PATH,
  homeDir = homedir(),
  env = process.env,
  platform = process.platform,
  uid,
  execPath = process.execPath,
  execFileSyncFn = execFileSync,
  existsSyncFn = existsSync,
} = {}) {
  if (platform !== 'darwin') {
    throw new Error('macOS Menu Bar companion app can only be built and installed on macOS (darwin).');
  }
  if (!existsSyncFn(swiftSourcePath)) {
    throw new Error(`Swift source file not found: ${swiftSourcePath}`);
  }

  const swiftcBin = existsSyncFn('/usr/bin/swiftc') ? '/usr/bin/swiftc' : 'swiftc';
  try {
    execFileSyncFn(swiftcBin, ['--version'], { stdio: 'ignore' });
  } catch {
    throw new Error(
      'Xcode Command Line Tools (swiftc) not found. Run `xcode-select --install` first.'
    );
  }

  const resolvedAppDir = appDir ? resolve(appDir) : join(homeDir, 'Applications');
  const appBundlePath = join(resolvedAppDir, `${MENUBAR_APP_NAME}.app`);
  const contentsDir = join(appBundlePath, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  const resourcesDir = join(contentsDir, 'Resources');
  const executablePath = join(macosDir, MENUBAR_APP_NAME);

  const persisted = ensureStandalonePortPersisted({
    port,
    portExplicit,
    homeDir,
    env,
    existsSyncFn,
  });
  const effectivePort = persisted.port;

  const nodePath = resolveNodeExecutable({
    execPath,
    env,
    homeDir,
    existsSyncFn,
  });

  const launchAgentPath = join(
    homeDir,
    'Library',
    'LaunchAgents',
    `${MENUBAR_LAUNCH_AGENT_LABEL}.plist`
  );

  // Unload existing LaunchAgent job & stop running instance before replacing bundle
  bootoutLaunchAgent({
    launchAgentPath: existsSyncFn(launchAgentPath) ? launchAgentPath : '',
    label: MENUBAR_LAUNCH_AGENT_LABEL,
    uid,
    execFileSyncFn,
  });
  try {
    execFileSyncFn('pkill', ['-x', MENUBAR_APP_NAME], { stdio: 'ignore' });
  } catch {
    // not currently running
  }

  rmSync(appBundlePath, { recursive: true, force: true });
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesDir, { recursive: true });

  execFileSyncFn(
    swiftcBin,
    [
      '-O',
      '-parse-as-library',
      '-framework',
      'AppKit',
      '-framework',
      'WebKit',
      swiftSourcePath,
      '-o',
      executablePath,
    ],
    { stdio: 'pipe' }
  );

  let pluginVersion = '1.0.0';
  try {
    const manifestPath = join(pluginRoot, 'plugin.json');
    if (existsSyncFn(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (manifest?.version) pluginVersion = String(manifest.version);
    }
  } catch {
    // ignore manifest read error
  }

  const iconCreated = tryBuildAppIconIcns({
    svgPath: join(pluginRoot, 'assets', 'logo.svg'),
    outIcnsPath: join(resourcesDir, 'AppIcon.icns'),
    execFileSyncFn,
    existsSyncFn,
  });

  const bundledConfig = {
    port: effectivePort,
    pluginRoot,
    nodePath,
  };
  writeFileSync(
    join(resourcesDir, 'menubar-config.json'),
    `${JSON.stringify(bundledConfig, null, 2)}\n`,
    'utf8'
  );

  const infoPlistXml = buildMenubarInfoPlistXml({
    appName: MENUBAR_APP_NAME,
    displayName: 'Usage Monitor',
    bundleId: MENUBAR_BUNDLE_ID,
    version: pluginVersion,
  });
  writeFileSync(join(contentsDir, 'Info.plist'), infoPlistXml, 'utf8');

  execFileSyncFn('codesign', ['--force', '--deep', '--sign', '-', appBundlePath], {
    stdio: 'pipe',
  });

  let launchedViaBootstrap = false;
  if (loginItem) {
    mkdirSync(dirname(launchAgentPath), { recursive: true });
    const agentXml = buildMenubarLaunchAgentPlistXml({
      label: MENUBAR_LAUNCH_AGENT_LABEL,
      executablePath,
      port: effectivePort,
      pluginRoot,
      nodePath,
    });
    writeFileSync(launchAgentPath, agentXml, { encoding: 'utf8', mode: 0o600 });
    if (openAfterInstall) {
      launchedViaBootstrap = bootstrapLaunchAgent({
        launchAgentPath,
        label: MENUBAR_LAUNCH_AGENT_LABEL,
        uid,
        execFileSyncFn,
      });
    }
  } else if (existsSyncFn(launchAgentPath)) {
    rmSync(launchAgentPath, { force: true });
  }

  if (openAfterInstall && !launchedViaBootstrap) {
    execFileSyncFn('open', [appBundlePath], { stdio: 'ignore' });
  }

  const binSize = existsSyncFn(executablePath) ? statSync(executablePath).size : 0;

  return {
    appBundlePath,
    executablePath,
    binaryBytes: binSize,
    iconCreated,
    port: effectivePort,
    settingsPath: persisted.settingsPath,
    launchAgentPath: loginItem ? launchAgentPath : '',
    loginItemEnabled: Boolean(loginItem),
    opened: Boolean(openAfterInstall),
  };
}

export function uninstallMacosMenubarApp({
  appDir = '',
  homeDir = homedir(),
  platform = process.platform,
  uid,
  execFileSyncFn = execFileSync,
  existsSyncFn = existsSync,
} = {}) {
  const launchAgentPath = join(
    homeDir,
    'Library',
    'LaunchAgents',
    `${MENUBAR_LAUNCH_AGENT_LABEL}.plist`
  );
  if (platform === 'darwin') {
    bootoutLaunchAgent({
      launchAgentPath: existsSyncFn(launchAgentPath) ? launchAgentPath : '',
      label: MENUBAR_LAUNCH_AGENT_LABEL,
      uid,
      execFileSyncFn,
    });
    try {
      execFileSyncFn('pkill', ['-x', MENUBAR_APP_NAME], { stdio: 'ignore' });
    } catch {
      // ignore if not running
    }
  }

  let removedLaunchAgent = false;
  if (existsSyncFn(launchAgentPath)) {
    rmSync(launchAgentPath, { force: true });
    removedLaunchAgent = true;
  }

  const bundleTargets = appDir
    ? [join(resolve(appDir), `${MENUBAR_APP_NAME}.app`)]
    : [
        join(homeDir, 'Applications', `${MENUBAR_APP_NAME}.app`),
        join('/Applications', `${MENUBAR_APP_NAME}.app`),
      ];

  const removedBundles = [];
  for (const target of bundleTargets) {
    if (existsSyncFn(target)) {
      rmSync(target, { recursive: true, force: true });
      removedBundles.push(target);
    }
  }

  return {
    removedBundles,
    removedLaunchAgent,
  };
}
