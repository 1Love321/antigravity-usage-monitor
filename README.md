<div align="center">

<img src="assets/logo.svg" alt="Antigravity Usage & Speed Monitor Logo" width="84" />

# Antigravity Usage & Speed Monitor

Local usage, speed, context, and quota monitor for Google Antigravity 2.0, Antigravity IDE, VS Code (official extension), and Antigravity CLI, with no external npm dependencies.

[![Release](https://img.shields.io/github/v/release/yuhuan-dev/antigravity-usage-monitor?style=flat-square&color=2A5E76&label=release)](https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/yuhuan-dev/antigravity-usage-monitor/total?style=flat-square&color=0ea5e9)](https://github.com/yuhuan-dev/antigravity-usage-monitor/releases)
[![Stars](https://img.shields.io/github/stars/yuhuan-dev/antigravity-usage-monitor?style=flat-square&color=f59e0b)](https://github.com/yuhuan-dev/antigravity-usage-monitor/stargazers)
[![License](https://img.shields.io/github/license/yuhuan-dev/antigravity-usage-monitor?style=flat-square&color=3b82f6)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm%20packages-10b981?style=flat-square)](#local-development)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20WSL-6366f1?style=flat-square)](#client-support)
[![Clients](https://img.shields.io/badge/clients-Antigravity%20App%20%7C%20IDE%20%7C%20CLI%20%7C%20VS%20Code%20%7C%20SSH-8b5cf6?style=flat-square)](#client-support)

English · [简体中文](README.zh-CN.md)

[Features](#features) · [Screenshots](#screenshots) · [Client Support](#client-support) · [Installation](#installation) · [Usage](#usage) · [Development](#local-development)

<br />

<img src="assets/preview.png" alt="Antigravity Usage Monitor Preview" width="100%" />

<br />

[Latest Release](https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest) · [Download ZIP (`usage-monitor.zip`)](https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip)

</div>

---

## Features

### Live Monitoring & Diagnostics

- **Live Metrics & Layout Customization**: Tracks output speed (`tok/s`), streaming speed, time-to-first-token (`TTFT`), session average speed, step/session cost, cache hit rate, session tokens, context usage, and tightest remaining quota (10 metrics, 4 shown by default, up to 8); supports 12-column Bento drag resizing, section & sub-element controls, built-in and custom layout presets, and multi-stage threshold color rules.
- **10-Category Context Breakdown**: Breaks down the latest request across assistant replies, tool results, user messages, subagent notifications, compaction summaries, system prompts, system tools, MCP tools, skills, and user rules, with main/subagent/Swarm switching, 5-channel injection hover details, and 1/2-column layouts.
- **Quota Pools, Lease Reservation & Burn-Rate Reference**: Tracks 5-hour and weekly usage, relative/exact reset timers, cycle consumption, and Ultra `5x / 20x` tier badges across available pools such as `Gemini` and `Claude & GPT` (auto-hiding unentitled pools); includes lease reservation and safety-review segments, optional pace markers and depletion forecasts, an account-isolated burn-rate / equivalent full-pool cost popover (`?`), and stale cache fallback when upstream is unavailable.
- **Main/Subagents, Swarm & Remote Isolation**: Merges main agent, subagent, and Native Swarm worker steps chronologically (or filters by agent), supports optional turn rails and inline expansion of running tasks, and isolates trajectory caches and quotas per SSH Remote / Remote-WSL endpoint.
- **Call Details, Timing Breakdown & Anomaly Filters**: Includes **Steps** and **Analytics (Summary)** views (with multi-model LOESS throughput/TTFT fit charts), clickable sorting, hover TTFT/duration stage breakdowns, compaction highlighting, optional safety-review markers and rationales, live search, and a 9-category anomaly/slow-TTFT/low-cache filter bar; supports 2–15 configurable columns and custom token DSL (`context:in:cache`).

### Analytics, Exports & Sessions

- **Historical Usage, Workspace Attribution & Heatmap**: Summarizes tokens, cache savings, thinking/output split, background safety-review stats, smooth hourly/daily curves (switching automatically to a daily calendar heatmap over `>90` days), **Model / Project (Workspace) / Session** rankings, client sources (`App / IDE / CLI`), and monthly stacked bars with pointer-following hover cards across `Today`, `1d`, `7d`, `14d`, `30d`, `All`, or custom date/time ranges.
- **Native `.xlsx` / Markdown Exports & Config Backup**: Exports multi-sheet localized Excel (`.xlsx`) workbooks or copies Markdown summaries for Usage Statistics and Call Details directly to `~/Downloads` with a reveal toast, plus portable JSON preference backup/import.
- **Session Hub & Cross-Client Migration**: Provides a virtualized Session Hub and opt-in migration tool (`Controls → Sessions`) to move or clone conversations across `CLI ↔ Desktop App / IDE` and `Legacy IDE (.db)` with isolated UUID rewriting to prevent mirror deletions or double billing.

### Multi-Client Integration

- **Multi-Client Capsules, CLI `statusLine` & Terminal Usage CLI**: Integrates as a titlebar/composer capsule (per-slot ring/bar/text modes, slot-focused interactive hover preview, main-agent context lock) and right sidebar in Antigravity 2.0, a titlebar/composer capsule in Antigravity IDE, a single-line 24-bit ANSI `statusLine` in Antigravity CLI (`agy`), a zero-daemon/zero-quota terminal usage CLI (`cli-usage.mjs` plus opt-in `#usage` local hooks), and a standalone local web UI.
- **VS Code Extension, Remote-SSH & Remote-WSL**: Auto-provisions `~/.vscode/argv.json` (respecting launch auto-configure) and mounts inside the chat input box by default (switchable to Top Bar independently of Desktop); supports local, Remote-SSH, and Windows Remote-WSL per-host/distro endpoint isolation, live session tracking, and local/remote `agy` CLI Top Bar mounting while silently skipping environments without Antigravity plugins.

### Appearance, Network & Advanced Capabilities

- **Localization, Appearance, App Proxy & Cloud Updates**: Supports 10 panel languages, 6 Host UI translation packs (including the Swarm board), and 20 display currencies; features a borderless Modern UI synced to host theme variables, `sm / md / lg / xl` font scaling, host-matched plus 6 theme accents, a built-in application proxy (`off` / `system` / `manual` HTTP/HTTPS/SOCKS5), GitHub [`pricing-catalog.json`](pricing-catalog.json) sync, and in-panel updates (`manual` / `auto` / `off`).
- **No `app.asar` Modification & Auto-Provisioning**: Titlebar/composer injection and context hooks run purely in memory over local CDP; automatically provisions Desktop `2.33.0+` user shortcuts/launchers (with one-click relaunch) and `~/.antigravity-ide/argv.json` without touching installation binaries or `app.asar`.
- **Per-Model Context Limits (Main & Subagents/Swarm)**: Unlocked under **Controls → Other** after enabling High-Risk Features and acknowledging the risk notice; sets context window limits per model series or follows host defaults, with independent toggles for the main agent (CDP request hook) and subagents / Swarm workers (local loopback CloudCode proxy), and `AGY_CLI_AUTO_COMPACT_OVERRIDE` on CLI.
- **Multi-Account Sign-In, Switching & Auto-Switch**: Uses a cross-platform encrypted credential vault (Windows / macOS / Linux) under **Controls → Account** (unlocked after enabling High-Risk Features under **Controls → Other**) to sign in with Google or import refresh tokens / OAuth JSON, syncs local host quotas per saved account, switches and relaunches the App and newer IDE sharing its sign-in (save your work before switching), and offers opt-in risk-gated threshold auto-switching (`95%` / `98%`).

---

## Screenshots

### IDE & CLI

<table>
  <tr>
    <td align="center">
      <img src="assets/ide-preview.png" alt="Antigravity IDE Titlebar Capsule and Hover Overview" width="100%" />
      <br />
      <b>Antigravity IDE</b>
    </td>
  </tr>
  <tr>
    <td align="center">
      <img src="assets/cli-preview.png" alt="Antigravity CLI Native statusLine Capsule" width="100%" />
      <br />
      <b>Antigravity CLI (<code>agy</code>)</b>
    </td>
  </tr>
</table>

### Panel Tabs

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/context.png" alt="Live Overview and Quotas" />
      <br />
      <b>Live Overview</b>
    </td>
    <td align="center" width="50%">
      <img src="assets/analytics.png" alt="Usage Statistics" />
      <br />
      <b>Usage Statistics</b>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/subagents.png" alt="Call Details and Subagents" />
      <br />
      <b>Call Details</b>
    </td>
    <td align="center" width="50%">
      <img src="assets/summary.png" alt="Session Trend, LOESS Model Fit, and Model Overview" />
      <br />
      <b>Summary</b>
    </td>
  </tr>
</table>

### Customizable Widgets

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/widget-context.png" alt="Context Window Breakdown with Agent Switcher" />
      <br />
      <b>Context Window</b>
    </td>
    <td align="center" width="50%">
      <img src="assets/widget-live-tasks.png" alt="Live Swarm Workers and Subagents Activity Card" />
      <br />
      <b>Swarm &amp; Subagent Live Tasks</b>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/widget-quota.png" alt="Quota Pools with Lease Reservation, Safety Review, and Pace Markers" />
      <br />
      <b>Quota Pools</b>
    </td>
    <td align="center" width="50%">
      <img src="assets/widget-capsules.png" alt="Multi-Style Titlebar and Input Box Capsules" />
      <br />
      <b>Multi-Style Capsules</b>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/widget-bento-metrics.png" alt="Bento Metric Matrix with 2x2, 2x1, and 1x1 Cards" />
      <br />
      <b>Bento Metrics</b>
    </td>
    <td align="center" width="50%">
      <img src="assets/widget-heatmap.png" alt="Daily Calendar Heatmap for Ranges Over 90 Days" />
      <br />
      <b>Calendar Heatmap (&gt;90d)</b>
    </td>
  </tr>
</table>

---

## Client Support

| Client | Status Capsule / Bar | Panel UI | Per-Model Context Limit |
| :--- | :---: | :---: | :---: |
| **Antigravity 2.0 (Desktop)** | Titlebar / Composer | Popover + Right Sidebar | CDP Hook + Local CloudCode Proxy |
| **Antigravity IDE** | Titlebar / Composer | Capsule Popover | CDP Hook + Local CloudCode Proxy |
| **VS Code (Extension / Remote-SSH / Remote-WSL)** | Input Box (Default) / Top Bar | Capsule Popover | Per-Host / Distro Endpoint |
| **Antigravity CLI (`agy`)** | Native ANSI `statusLine` | Standalone Web (`--port`) | `AGY_CLI_AUTO_COMPACT_OVERRIDE` |
| **macOS Native (`Gemini.app` / Menu Bar)** | macOS System Menu Bar Ring | Frosted Glass Popover (`S/M/L` + Pin) | Local CloudCode Proxy / CLI Env |
| **SSH Remote / Headless Linux** | Per-Endpoint Capsule / ANSI `statusLine` | SSH Overlay / `--token` Web | Per-Endpoint Hook / Env |

> [!NOTE]
> - **No `app.asar` Modification**: All clients operate purely via local CDP memory injection or native configuration—host binaries and `app.asar` are never modified.
> - **Offline SQLite & Log Reading**: All clients support offline reading of local SQLite + WAL (`node:sqlite`), `annotations/*.pbtxt`, `transcript.jsonl`, and `.deep_stats_cache.json`, allowing usage inspection even when the host is closed and switching seamlessly to live data once running.
> - **Auto-Provisioning**: On **Antigravity Desktop 2.33.0+** and **Antigravity IDE**, enabling the plugin automatically provisions user launch shortcuts or `~/.antigravity-ide/argv.json` with `"remote-debugging-port": "0"` via a zero-tool MCP keep-alive entry (`0` context tokens). On Desktop `2.33.0+` you can click **One-Click Relaunch** directly inside the panel banner; on IDE, restart once after first activation so the titlebar capsule can attach.

---

## Installation

Keep the folder name as `usage-monitor`. **No `npm install` is needed.**

### Option 1: Release ZIP

Download [`usage-monitor.zip`](https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip) and extract it into `~/.gemini/config/plugins/` so the directory path is `~/.gemini/config/plugins/usage-monitor`.

<details>
<summary>Windows PowerShell command for ZIP installation</summary>

```powershell
$pluginsDir = "$env:USERPROFILE\.gemini\config\plugins"
New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
Invoke-WebRequest -Uri "https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip" -OutFile "$env:TEMP\usage-monitor.zip"
Expand-Archive -Path "$env:TEMP\usage-monitor.zip" -DestinationPath $pluginsDir -Force
```

</details>

### Option 2: Git Clone

```powershell
# Windows (PowerShell)
git clone --filter=blob:none --single-branch https://github.com/yuhuan-dev/antigravity-usage-monitor.git "$env:USERPROFILE\.gemini\config\plugins\usage-monitor"
```

```bash
# macOS / Linux
git clone --filter=blob:none --single-branch https://github.com/yuhuan-dev/antigravity-usage-monitor.git ~/.gemini/config/plugins/usage-monitor
```

Or ask Antigravity directly:

```text
Clone https://github.com/yuhuan-dev/antigravity-usage-monitor with --filter=blob:none --single-branch to ~/.gemini/config/plugins/usage-monitor and enable the plugin
```

---

## Usage

1. Open **Customizations → Installed** in the left sidebar and enable `usage-monitor`.
2. **Antigravity 2.0 (Desktop)**:
   - Mounts a capsule in the top-right titlebar (**hover** for summary, **click** for the 4-tab popover, **right-click** to refresh), alongside the right auxiliary sidebar pane.
3. **Antigravity IDE**:
   - **Restart Antigravity IDE once** after enabling for the first time. Keep **Mount Mode** on **Top Bar** (also keeps the sidebar) and click the top-bar capsule to open the panel.
4. **VS Code (Extension / Remote-SSH / Remote-WSL)**:
   - **Restart VS Code once** after first activation (`~/.vscode/argv.json` is auto-configured when `autoConfigureLaunch` is enabled). Mounts inside the chat **Input Box** by default (switchable to **Top Bar**, independent of Desktop's mount setting). Remote-SSH and Windows Remote-WSL windows isolate endpoints per host/distro and follow conversations automatically; hosts/distros with only the `agy` CLI `usage-monitor` plugin mount on the Top Bar automatically, while hosts/distros with neither plugin are skipped.
   - **WSL-only deployment (without Windows Antigravity Desktop running)**: Because VS Code's UI runs on Windows while WSL2 NAT isolates Linux processes from Windows `127.0.0.1` CDP ports, run `node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/bridge-daemon.mjs --standalone` on Windows to host VS Code Remote-WSL overlays lightly in the background.
5. **Antigravity CLI (`agy`) — `statusLine`, Standalone CLI Viewer & `#usage` Hook**:
   - **Bottom `statusLine`**: When `~/.gemini/antigravity-cli` exists, `statusLine` in `settings.json` is configured automatically (existing third-party `statusLine.command` entries are left untouched) to render a single-line ANSI bar (`● 1 active   38.1 t/s | 0.85s | ◎ 17%`). Toggle or customize slots via `/statusline` in `agy` or **Controls → Structure → Mount & Bar** (**CLI Bottom Capsule**).
   - **Standalone Terminal Usage & History CLI (`cli-usage.mjs`)**: Zero daemon required and zero quota consumed—reads the local SQLite ledger, CLI/App/IDE session DBs, and cached quota snapshots directly from any shell:

```bash
# macOS / Linux (replace path with "$env:USERPROFILE\.gemini\..." on Windows PowerShell)
# 1. Overview (current/latest session + Today/7d/30d/All totals + 14d sparkline + models + quotas)
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs

# 2. Historical sessions across CLI / App / IDE / SSH
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs history -n 15
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs history --source cli --search refactor

# 3. Per-model breakdown / single-session step details (UUID or short prefix) / quota pools
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs models --range 30d
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs --session <id-or-8char-prefix>
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs quota

# 4. Live auto-refresh (--watch) or structured JSON (--json)
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs overview --watch 3
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs overview --json
```

<details>
<summary>Opt-in in-CLI <code>#usage</code> / <code>#history</code> / <code>#models</code> / <code>#steps</code> / <code>#quota</code> zero-quota Hook</summary>

- **How to enable**: Disabled by default because `PreInvocation` runs globally via `~/.gemini/config/hooks.json`. Once Antigravity CLI (`~/.gemini/antigravity-cli`) is detected, toggle **Enable `#usage` CLI Hook** under **Controls → Other → Runtime Settings** (or run `node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/cli-usage.mjs --install-hook` in a shell, and `--uninstall-hook` to remove cleanly without touching other hooks).
- **Restart `agy` once** after enabling, then type any trigger inside an `agy` chat prompt for an instant local read-only reply (**0 model calls, 0 quota consumed**):
  - `#usage` / `#u` (`#usage 30d`, `#usage cli`, `#usage en`) — overview report
  - `#history` / `#h` (`#history 10`, `#history cli 8`) — recent sessions
  - `#models` (`#models 30d`) — per-model token, cache, TPS & cost breakdown
  - `#steps` (`#steps 15`) — current session step-by-step metrics
  - `#quota` — cached 5h & weekly quota pools
- **Safety isolation**: Only matches strict 1–3 token trigger syntax inside `antigravity-cli` sessions; normal prompts like `#usage of Promise.all`, tool-loop sub-invocations (`invocationNum > 0`), and Desktop App / IDE sessions pass straight through untouched.

</details>
6. **Optional macOS Native Menu Bar Companion (`UsageMonitorBar.app`)**:
   - Ideal for **macOS native `Gemini.app`** (Swift UI without Electron CDP) or any macOS user who prefers a persistent top-right Menu Bar ring gauge without `--remote-debugging-port` flags. Compiles locally from source via Xcode Command Line Tools (`swiftc`):

```bash
# Build, install to ~/Applications/UsageMonitorBar.app, enable Launch at Login, and open:
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/macos-menubar.mjs install

# Uninstall cleanly (stops app, removes LaunchAgent, deletes bundle):
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/macos-menubar.mjs uninstall
```

7. **Standalone Web Server (Headless / Remote)**:

```bash
# 1. Start on the host (listens on 127.0.0.1:8787 by default)
node ~/.gemini/config/plugins/usage-monitor/sidecars/panel/standalone.mjs --port 8787

# 2. Forward the port locally and open http://localhost:8787
ssh -L 8787:127.0.0.1:8787 user@your-server
```

<details>
<summary>Standalone CLI flags, background auto-start, and non-loopback token auth</summary>

- **Auto-start with `agy`**: Set `USAGE_MONITOR_STANDALONE_PORT=8787` or `"standalonePort": 8787` in `~/.gemini/antigravity-cli/sidecar_data/usage-monitor/panel/data/settings.json` to start the web UI together with the MCP sidecar supervisor.
- **Non-loopback auth**: Binding to `0.0.0.0` or a LAN address requires `--token <secret>` (or `USAGE_MONITOR_STANDALONE_TOKEN`); starting on a non-loopback address without a token is rejected.
- **Overrides**: Supports `--data-dir`, `--app-data-dir`, `--gemini-dir`, `--ls-addr`, and `--csrf-token`.
- **Offline fallback**: When `agy` is not running, the backend reads `~/.gemini/antigravity-cli` (`conversation_summaries.db`, `conversations/*.db`, `annotations/*.pbtxt`, and `transcript.jsonl`) and switches to live RPC once `agy` starts.

</details>

---

## Configuration & Calculation Notes

<details>
<summary>UI options: mount mode, capsule slots, token formats, model IDs, and context limits</summary>

- **Mount Mode & Width**: Switch between **Top Bar** (also keeps the sidebar), **Input Box**, and **Sidebar Only** (VS Code has its own independent **Input Box / Top Bar** toggle). Popover width defaults to **Auto Fit** (expands within window bounds for wide tables) or a fixed width (`440–1080 px`).
- **Capsule Slots & Hover View**: Choose 1–5 metric slots and reorder them (default: Output Speed, TTFT, Context Usage), with per-slot display/visual styles, multi-stage color rules, an active-session indicator toggle, and full-overview or per-slot hover previews.
- **Call Details Table & Token Format**: Under **Controls → Structure → Step Table**, toggle agent badges, turn rail (off by default), and speed color grading (off by default). Choose `Ctx / Think / Reply`, `In / Out / Cache` (with per-item USD tooltips), or custom format strings like `context:new:cache` or `in:out:cache`.
- **Model Name Format**: Choose **Compact short alias** (`argon-4-high`), **Full raw ID**, or **Trimmed raw ID** (strips `gemini-` / `claude-` / `gpt-` prefixes while keeping `·compact` suffixes intact).
- **Per-Model Context Limits**: After enabling Developer Mode and High-Risk Features under **Controls → Other**, configure limits per model across thinking levels or follow host defaults under **Model Context Settings**. App/IDE applies saved rules at startup; CLI sets `AGY_CLI_AUTO_COMPACT_OVERRIDE`.

</details>

<details>
<summary>Model identification, compaction inference, and cost estimation rules</summary>

- **Model Resolution**: Read from each step's raw usage payload or matching generator metadata; explicit models are never overwritten. When an automatic compaction step omits the model field, it is inferred from adjacent steps in the same conversation (checking prior steps first, then following steps, preferring the same provider) for display and estimation, or shown as unknown compaction if none exist.
- **Cost Calculation**: If a model or price entry cannot be resolved, step cost is shown as pending while tokens still count toward totals; session totals sum all resolved steps. USD numbers are estimated from public per-million-token API pricing in [`pricing-catalog.json`](pricing-catalog.json) for reference only and do **not** reflect subscription quota consumption.
- **Cache & Speed Averages**: Upgrading re-checks cached entries against raw trajectory data while preserving token counts and valid timings. Compaction steps display request TPS in step tables but are excluded from session speed and TTFT averages.

</details>

<details>
<summary>Updating and data directory</summary>

- **In-Panel Update**: When a new GitHub release is available, a version badge appears next to the capsule and in the panel header. Git updates stage and verify files before writing `plugin.json` last so host restarts do not interrupt an update. Update mode (`Manual` / `Auto` / `Off`), price catalog sync, and FX rates can be configured under **Controls → General**.
- **Manual Git Update**:
  - Windows: `git -C "$env:USERPROFILE\.gemini\config\plugins\usage-monitor" pull --ff-only`
  - macOS / Linux: `git -C ~/.gemini/config/plugins/usage-monitor pull --ff-only`
  - Toggle the plugin off and back on in **Customizations → Installed**.
- **Data Persistence**: Settings and parsed caches live in `~/.gemini/antigravity/sidecar_data/usage-monitor/` (or `sidecars/panel/.data/` in standalone mode), so updates keep existing history intact.

</details>

---

## Local Development

All backend and frontend modules use pure Node.js ESM and a lightweight custom reactive component & incremental DOM patch engine (`defineComponent` + `domPatch`, with Shadow DOM isolation for host overlays) and **no external npm dependencies** (Node.js 22.5+ is recommended for built-in `node:sqlite`).

```bash
cd sidecars/panel

# Rebuild app.js and styles.css after modifying src/
npm run build

# Run unit and integration tests
npm test
```

## Contributing & License

Issues and pull requests are welcome. If you modify files under `sidecars/panel/src/`, please rebuild via `npm run build` and make sure `npm test` passes.

Licensed under the [GNU General Public License v3.0](LICENSE).

## Star History

<a href="https://www.star-history.com/#yuhuan-dev/antigravity-usage-monitor&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=yuhuan-dev/antigravity-usage-monitor&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=yuhuan-dev/antigravity-usage-monitor&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=yuhuan-dev/antigravity-usage-monitor&type=Date" />
  </picture>
</a>
