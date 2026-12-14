#!/usr/bin/env node
/**
 * @fileoverview CLI entrypoint for the native macOS Menu Bar companion app (`macos-menubar.mjs`).
 *
 * Usage:
 * - `node sidecars/panel/macos-menubar.mjs install`
 * - `node sidecars/panel/macos-menubar.mjs status`
 * - `node sidecars/panel/macos-menubar.mjs uninstall`
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatMacosMenubarHelpText,
  getMacosMenubarStatus,
  installMacosMenubarApp,
  parseMacosMenubarCliArgs,
  uninstallMacosMenubarApp,
} from './macos-menubar/installer.mjs';

export async function runMacosMenubarCli(argv = process.argv.slice(2), options = {}) {
  let parsed;
  try {
    parsed = parseMacosMenubarCliArgs(argv, options.env || process.env);
  } catch (err) {
    console.error(`[usage-monitor] ${err.message}`);
    process.exitCode = 1;
    return null;
  }

  if (parsed.help) {
    console.log(formatMacosMenubarHelpText());
    return null;
  }

  try {
    if (parsed.action === 'status') {
      const st = getMacosMenubarStatus({
        appDir: parsed.appDir,
        ...options,
      });
      console.log(`[usage-monitor] Platform supported: ${st.supported ? 'yes (macOS)' : 'no'}`);
      console.log(`[usage-monitor] Installed: ${st.installed ? st.appBundlePath : 'no'}`);
      console.log(`[usage-monitor] Launch at login: ${st.launchAgentEnabled ? st.launchAgentPath : 'disabled'}`);
      console.log(`[usage-monitor] Local backend port: ${st.port}`);
      console.log(`[usage-monitor] Swift compiler (swiftc): ${st.swiftcAvailable ? 'available' : 'missing'}`);
      return st;
    }

    if (parsed.action === 'uninstall') {
      const res = uninstallMacosMenubarApp({
        appDir: parsed.appDir,
        ...options,
      });
      if (res.removedBundles.length > 0) {
        for (const p of res.removedBundles) {
          console.log(`[usage-monitor] Removed app bundle: ${p}`);
        }
      } else {
        console.log('[usage-monitor] No installed UsageMonitorBar.app bundle found.');
      }
      if (res.removedLaunchAgent) {
        console.log('[usage-monitor] Removed LaunchAgent login item.');
      }
      return res;
    }

    const res = installMacosMenubarApp({
      appDir: parsed.appDir,
      port: parsed.port,
      portExplicit: parsed.portExplicit,
      loginItem: parsed.loginItem,
      openAfterInstall: parsed.openAfterInstall,
      ...options,
    });
    console.log(
      `[usage-monitor] Built and installed ${res.appBundlePath} (${(res.binaryBytes / 1024).toFixed(1)} KB native binary)`
    );
    console.log(`[usage-monitor] Local web panel port: http://127.0.0.1:${res.port}/`);
    if (res.launchAgentPath) {
      console.log(`[usage-monitor] Launch at login enabled: ${res.launchAgentPath}`);
    }
    if (res.opened) {
      console.log('[usage-monitor] Launched UsageMonitorBar in the macOS top-right menu bar.');
    }
    return res;
  } catch (err) {
    console.error(`[usage-monitor] ${err.message}`);
    process.exitCode = 1;
    return null;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  void runMacosMenubarCli();
}
