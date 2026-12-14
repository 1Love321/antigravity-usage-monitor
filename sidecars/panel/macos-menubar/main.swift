import AppKit
import Foundation
import WebKit

private struct RuntimeConfig {
    let port: Int
    let pluginRoot: String
    let nodePath: String

    static func resolve() -> RuntimeConfig {
        let env = ProcessInfo.processInfo.environment
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path

        var bundledPort: Int?
        var bundledPluginRoot: String?
        var bundledNodePath: String?

        if let cfgURL = Bundle.main.url(forResource: "menubar-config", withExtension: "json"),
           let data = try? Data(contentsOf: cfgURL),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let p = obj["port"] as? Int, (1024...65535).contains(p) {
                bundledPort = p
            }
            if let root = obj["pluginRoot"] as? String, !root.isEmpty {
                bundledPluginRoot = root
            }
            if let node = obj["nodePath"] as? String, !node.isEmpty {
                bundledNodePath = node
            }
        }

        let envPort = env["USAGE_MONITOR_MENUBAR_PORT"].flatMap { Int($0) }.flatMap { (1024...65535).contains($0) ? $0 : nil }
        let settingsPort = Self.readConfiguredStandalonePort(home: home)
        let resolvedPort = envPort ?? settingsPort ?? bundledPort ?? 8787

        let defaultPluginRoot = "\(home)/.gemini/config/plugins/usage-monitor"
        let envRoot = env["USAGE_MONITOR_PLUGIN_ROOT"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedRoot: String
        if let r = envRoot, !r.isEmpty, fm.fileExists(atPath: r) {
            resolvedRoot = r
        } else if let r = bundledPluginRoot, fm.fileExists(atPath: r) {
            resolvedRoot = r
        } else {
            resolvedRoot = defaultPluginRoot
        }

        let resolvedNode = Self.resolveNodeExecutable(
            explicit: env["USAGE_MONITOR_NODE_PATH"],
            bundled: bundledNodePath,
            home: home,
            fm: fm
        )

        return RuntimeConfig(port: resolvedPort, pluginRoot: resolvedRoot, nodePath: resolvedNode)
    }

    private static func readConfiguredStandalonePort(home: String) -> Int? {
        let candidates = [
            "\(home)/.gemini/antigravity/sidecar_data/usage-monitor/panel/data/settings.json",
            "\(home)/.gemini/antigravity/sidecar_data/usage-monitor/data/settings.json",
            "\(home)/.gemini/antigravity-ide/sidecar_data/usage-monitor/panel/data/settings.json",
            "\(home)/.gemini/antigravity-cli/sidecar_data/usage-monitor/panel/data/settings.json",
        ]
        for path in candidates {
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let port = obj["standalonePort"] as? Int,
                  (1024...65535).contains(port) else {
                continue
            }
            return port
        }
        return nil
    }

    private static func resolveNodeExecutable(explicit: String?, bundled: String?, home: String, fm: FileManager) -> String {
        var candidates: [String] = []
        if let exp = explicit?.trimmingCharacters(in: .whitespacesAndNewlines), !exp.isEmpty {
            candidates.append(exp)
        }
        if let b = bundled?.trimmingCharacters(in: .whitespacesAndNewlines), !b.isEmpty {
            candidates.append(b)
        }
        candidates.append(contentsOf: [
            "\(home)/.local/bin/node",
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.fnm/current/bin/node",
            "\(home)/.asdf/shims/node",
        ])

        let nvmDir = "\(home)/.nvm/versions/node"
        if let entries = try? fm.contentsOfDirectory(atPath: nvmDir) {
            let sorted = entries.sorted().reversed()
            for ver in sorted {
                candidates.append("\(nvmDir)/\(ver)/bin/node")
            }
        }

        for candidate in candidates {
            if fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return ""
    }
}

private enum UILocale {
    case zhCN
    case zhTW
    case enUS

    static func detect(preferredTag: String? = nil) -> UILocale {
        let raw = (preferredTag ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !raw.isEmpty && raw != "auto" && raw != "host" {
            if raw.hasPrefix("zh-tw") || raw.hasPrefix("zh-hk") || raw.hasPrefix("zh-hant") {
                return .zhTW
            }
            if raw.hasPrefix("zh") {
                return .zhCN
            }
            return .enUS
        }
        let sys = (Locale.preferredLanguages.first ?? "en").lowercased()
        if sys.hasPrefix("zh-hant") || sys.hasPrefix("zh-tw") || sys.hasPrefix("zh-hk") {
            return .zhTW
        }
        if sys.hasPrefix("zh") {
            return .zhCN
        }
        return .enUS
    }

    var appTitle: String {
        switch self {
        case .zhCN: return "用量监控"
        case .zhTW: return "用量監控"
        case .enUS: return "Usage Monitor"
        }
    }

    var sizeLabels: [String] {
        switch self {
        case .zhCN: return ["紧凑", "标准", "宽屏"]
        case .zhTW: return ["緊湊", "標準", "寬螢幕"]
        case .enUS: return ["S", "M", "L"]
        }
    }

    var sizePresetMenuTitles: (compact: String, standard: String, wide: String) {
        switch self {
        case .zhCN: return ("紧凑 (484 × 706)", "标准 (568 × 748)", "宽屏 (836 × 800)")
        case .zhTW: return ("緊湊 (484 × 706)", "標準 (568 × 748)", "寬螢幕 (836 × 800)")
        case .enUS: return ("Compact (484 × 706)", "Standard (568 × 748)", "Wide (836 × 800)")
        }
    }

    var reloadTitle: String {
        switch self {
        case .zhCN: return "刷新监控面板"
        case .zhTW: return "重新整理面板"
        case .enUS: return "Reload Panel"
        }
    }

    var closePopoverTitle: String {
        switch self {
        case .zhCN: return "关闭弹窗"
        case .zhTW: return "關閉視窗"
        case .enUS: return "Close Popover"
        }
    }

    var openInBrowserTitle: String {
        switch self {
        case .zhCN: return "在默认浏览器中打开"
        case .zhTW: return "在預設瀏覽器中開啟"
        case .enUS: return "Open in Browser"
        }
    }

    var sizeSectionTitle: String {
        switch self {
        case .zhCN: return "面板尺寸"
        case .zhTW: return "面板尺寸"
        case .enUS: return "Panel Size"
        }
    }

    var showBarTextTitle: String {
        switch self {
        case .zhCN: return "菜单栏显示实时配额与速率"
        case .zhTW: return "選單列顯示即時配額與速率"
        case .enUS: return "Show Live Quota & Speed in Menu Bar"
        }
    }

    var launchAtLoginTitle: String {
        switch self {
        case .zhCN: return "开机自动启动"
        case .zhTW: return "登入時自動啟動"
        case .enUS: return "Launch at Login"
        }
    }

    var quitTitle: String {
        switch self {
        case .zhCN: return "退出用量监控"
        case .zhTW: return "結束用量監控"
        case .enUS: return "Quit Usage Monitor"
        }
    }

    var pinTooltip: String {
        switch self {
        case .zhCN: return "固定悬浮窗（点击外部不收起）"
        case .zhTW: return "固定懸浮窗（點擊外部不收起）"
        case .enUS: return "Pin Popover (Stay Open on Outside Click)"
        }
    }

    var moreTooltip: String {
        switch self {
        case .zhCN: return "更多选项"
        case .zhTW: return "更多選項"
        case .enUS: return "More Options"
        }
    }

    var connectingSubtitle: String {
        switch self {
        case .zhCN: return "正在连接本地服务…"
        case .zhTW: return "正在連線本機服務…"
        case .enUS: return "Connecting to local service…"
        }
    }

    func portOccupiedSubtitle(port: Int) -> String {
        switch self {
        case .zhCN: return "端口 \(port) 被其他服务占用"
        case .zhTW: return "連接埠 \(port) 被其他服務佔用"
        case .enUS: return "Port \(port) occupied by another service"
        }
    }

    var footerHint: String {
        switch self {
        case .zhCN: return "左键打开面板 · 右键切换尺寸与设置"
        case .zhTW: return "左鍵開啟面板 · 右鍵切換尺寸與設定"
        case .enUS: return "Left-click to toggle · Right-click for options"
        }
    }

    func formatPoolTooltip(name: String, rem5h: Int?, remWeek: Int?) -> String {
        switch self {
        case .zhCN:
            if let r5 = rem5h, let rw = remWeek { return "\(name): 5h 剩余 \(r5)% · 周剩余 \(rw)%" }
            if let r5 = rem5h { return "\(name): 剩余 \(r5)%" }
            return name
        case .zhTW:
            if let r5 = rem5h, let rw = remWeek { return "\(name): 5h 剩餘 \(r5)% · 週剩餘 \(rw)%" }
            if let r5 = rem5h { return "\(name): 剩餘 \(r5)%" }
            return name
        case .enUS:
            if let r5 = rem5h, let rw = remWeek { return "\(name): 5h \(r5)% left · Weekly \(rw)% left" }
            if let r5 = rem5h { return "\(name): \(r5)% left" }
            return name
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private static let launchAgentLabel = "local.usage-monitor.menubar"
    private let config = RuntimeConfig.resolve()
    private let headerHeight: CGFloat = 38

    private var panelURL: URL {
        URL(string: "http://127.0.0.1:\(config.port)/?menubar=1")!
    }

    private var browserURL: URL {
        URL(string: "http://127.0.0.1:\(config.port)/")!
    }

    private var telemetryURL: URL {
        URL(string: "http://127.0.0.1:\(config.port)/api/telemetry")!
    }

    private var uiLocale: UILocale = UILocale.detect()
    private var statusItem: NSStatusItem!
    private let popover = NSPopover()
    private var rootEffectView: NSVisualEffectView!
    private var headerView: NSView!
    private var headerDotLayer: CALayer!
    private var headerTitleField: NSTextField!
    private var headerSubtitleField: NSTextField!
    private var sizeSegmented: NSSegmentedControl!
    private var pinButton: NSButton!
    private var refreshButton: NSButton!
    private var moreButton: NSButton!
    private var separatorBox: NSBox!
    private var webView: WKWebView!

    private var eventMonitor: Any?
    private var pollTimer: Timer?
    private var fallbackBackendProcess: Process?
    private var fallbackStdinPipe: Pipe?
    private var lastBackendSpawnAttempt: Date = .distantPast
    private var hasLoadedPanelOnce = false
    private var isVerifiedBackend = false
    private var isFetchingTelemetry = false
    private var isPinned = false

    private enum SizePreset: String, CaseIterable {
        case compact = "compact"
        case standard = "standard"
        case wide = "wide"

        var size: NSSize {
            switch self {
            case .compact: return NSSize(width: 484, height: 706)
            case .standard: return NSSize(width: 568, height: 748)
            case .wide: return NSSize(width: 836, height: 800)
            }
        }

        var segmentIndex: Int {
            switch self {
            case .compact: return 0
            case .standard: return 1
            case .wide: return 2
            }
        }

        static func fromSegment(_ idx: Int) -> SizePreset {
            switch idx {
            case 0: return .compact
            case 2: return .wide
            default: return .standard
            }
        }
    }

    private var currentPreset: SizePreset {
        get {
            let raw = UserDefaults.standard.string(forKey: "panelSizePreset") ?? SizePreset.standard.rawValue
            return SizePreset(rawValue: raw) ?? .standard
        }
        set {
            UserDefaults.standard.set(newValue.rawValue, forKey: "panelSizePreset")
            applyPopoverSize(animated: true)
            sizeSegmented?.selectedSegment = newValue.segmentIndex
        }
    }

    private var showBarText: Bool {
        get {
            if UserDefaults.standard.object(forKey: "showBarText") == nil {
                return true
            }
            return UserDefaults.standard.bool(forKey: "showBarText")
        }
        set {
            UserDefaults.standard.set(newValue, forKey: "showBarText")
        }
    }

    private var launchAgentURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(Self.launchAgentLabel).plist")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupStandardEditShortcutsMenu()
        setupWebViewAndPopover()
        setupStatusItem()
        applyLocalizedHeaderCopy()
        startTelemetryPolling(interval: 5.0)
        Task {
            await pollTelemetry()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        pollTimer?.invalidate()
        if let monitor = eventMonitor {
            NSEvent.removeMonitor(monitor)
        }
        stopFallbackBackendIfNeeded()
        if !FileManager.default.fileExists(atPath: launchAgentURL.path) {
            runLaunchctl(["bootout", "gui/\(getuid())/\(Self.launchAgentLabel)"])
        }
    }

    // MARK: - Edit Menu (enables Cmd+C / Cmd+V / Cmd+A inside WKWebView)

    private func setupStandardEditShortcutsMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: uiLocale.reloadTitle, action: #selector(reloadPanel), keyEquivalent: "r")
        appMenu.addItem(withTitle: uiLocale.closePopoverTitle, action: #selector(closePopoverAction), keyEquivalent: "w")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: uiLocale.quitTitle, action: #selector(quitApp), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        NSApp.mainMenu = mainMenu
    }

    // MARK: - Custom Retina Ring Gauge for macOS Menu Bar

    private func makeRingGaugeImage(fraction: Double?, isRunning: Bool) -> NSImage {
        let size = NSSize(width: 16, height: 16)
        let pct = max(0.0, min(1.0, fraction ?? 1.0))
        let isLow = (fraction != nil) && pct < 0.25
        let useColor = isRunning || isLow

        let image = NSImage(size: size, flipped: false) { rect in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            ctx.setShouldAntialias(true)
            ctx.setAllowsAntialiasing(true)

            let center = CGPoint(x: rect.midX, y: rect.midY)
            let radius: CGFloat = 6.1
            let lineWidth: CGFloat = 2.0

            let baseColor: NSColor
            if isRunning {
                baseColor = NSColor.systemCyan
            } else if pct < 0.12 {
                baseColor = NSColor.systemRed
            } else if pct < 0.25 {
                baseColor = NSColor.systemOrange
            } else {
                baseColor = NSColor.black
            }

            ctx.setStrokeColor(baseColor.withAlphaComponent(useColor ? 0.25 : 0.24).cgColor)
            ctx.setLineWidth(lineWidth)
            ctx.addArc(center: center, radius: radius, startAngle: 0, endAngle: .pi * 2, clockwise: false)
            ctx.strokePath()

            if fraction != nil && pct > 0.01 {
                let startAngle: CGFloat = .pi / 2
                let endAngle: CGFloat = startAngle - CGFloat(pct) * (.pi * 2)
                ctx.setStrokeColor(baseColor.withAlphaComponent(useColor ? 0.96 : 0.92).cgColor)
                ctx.setLineWidth(lineWidth)
                ctx.setLineCap(.round)
                ctx.addArc(center: center, radius: radius, startAngle: startAngle, endAngle: endAngle, clockwise: true)
                ctx.strokePath()
            }

            let dotRadius: CGFloat = isRunning ? 2.3 : 1.55
            let dotAlpha: CGFloat = isRunning ? 1.0 : (fraction == nil ? 0.35 : 0.72)
            ctx.setFillColor(baseColor.withAlphaComponent(dotAlpha).cgColor)
            ctx.fillEllipse(in: CGRect(
                x: center.x - dotRadius,
                y: center.y - dotRadius,
                width: dotRadius * 2,
                height: dotRadius * 2
            ))

            return true
        }
        image.isTemplate = !useColor
        return image
    }

    // MARK: - Status Item & Popover Setup

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        guard let button = statusItem.button else { return }

        button.image = makeRingGaugeImage(fraction: nil, isRunning: false)
        button.imagePosition = .imageLeading
        button.font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        button.toolTip = "\(uiLocale.appTitle)\n\(uiLocale.footerHint)"
        button.target = self
        button.action = #selector(handleStatusButtonClick(_:))
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    }

    private func makeHeaderIconButton(symbol: String, tooltip: String, action: Selector) -> NSButton {
        let btn = NSButton(frame: NSRect(x: 0, y: 0, width: 24, height: 24))
        btn.bezelStyle = .texturedRounded
        btn.isBordered = false
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 6
        if let img = NSImage(systemSymbolName: symbol, accessibilityDescription: tooltip) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .medium)
            btn.image = img.withSymbolConfiguration(cfg) ?? img
        }
        btn.contentTintColor = .secondaryLabelColor
        btn.toolTip = tooltip
        btn.target = self
        btn.action = action
        return btn
    }

    private static let liquidGlassUserCSS: String = """
    /* macOS Native Menu Bar Host: Liquid Glass & Bento Refinement Layer (v1.6+) */
    :root {
      --radius-sm: 14px !important;
      --radius-xs: 9px !important;
    }

    /* Hide Electron CDP debug-port banner inside native macOS Menu Bar host */
    .app-bridge-banner-slot {
      display: none !important;
    }

    html,
    body,
    #app-root,
    html[data-standalone="true"] #app-root,
    .app-shell {
      background: transparent !important;
    }

    .app-shell {
      padding: 10px 13px 13px !important;
      gap: 9px !important;
    }

    /* Light Mode Liquid Glass Tokens */
    :root,
    :root[data-color-scheme="light"] {
      --modern-canvas-bg: transparent !important;
      --modern-surface-card: rgba(255, 255, 255, 0.68) !important;
      --panel-bg: rgba(255, 255, 255, 0.68) !important;
      --modern-surface-subtle: rgba(15, 23, 42, 0.045) !important;
      --modern-surface-hover: rgba(15, 23, 42, 0.075) !important;
      --modern-pill-select-bg: rgba(15, 23, 42, 0.052) !important;
      --modern-pill-select-hover: rgba(15, 23, 42, 0.085) !important;
      --modern-card-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.92),
        0 0 0 0.5px rgba(15, 23, 42, 0.068),
        0 4px 14px rgba(15, 23, 42, 0.042),
        0 1px 2px rgba(15, 23, 42, 0.025) !important;
      --panel-shadow: var(--modern-card-shadow) !important;
      --modern-nav-track-bg: rgba(15, 23, 42, 0.058) !important;
      --modern-glider-bg: rgba(255, 255, 255, 0.95) !important;
      --modern-glider-shadow:
        0 2px 6px rgba(15, 23, 42, 0.09),
        0 0.5px 1.5px rgba(15, 23, 42, 0.06) !important;
      --modern-progress-track: rgba(15, 23, 42, 0.075) !important;
      --popover-bg: rgba(255, 255, 255, 0.92) !important;
    }

    /* Dark Mode Liquid Glass Tokens */
    @media (prefers-color-scheme: dark) {
      :root[data-standalone="true"]:not([data-color-scheme="light"]) {
        --modern-canvas-bg: transparent !important;
        --modern-surface-card: rgba(28, 33, 46, 0.56) !important;
        --panel-bg: rgba(28, 33, 46, 0.56) !important;
        --modern-surface-subtle: rgba(255, 255, 255, 0.058) !important;
        --modern-surface-hover: rgba(255, 255, 255, 0.095) !important;
        --modern-pill-select-bg: rgba(255, 255, 255, 0.072) !important;
        --modern-pill-select-hover: rgba(255, 255, 255, 0.115) !important;
        --modern-card-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.095),
          0 0 0 0.5px rgba(255, 255, 255, 0.075),
          0 8px 22px rgba(0, 0, 0, 0.26),
          0 1px 3px rgba(0, 0, 0, 0.16) !important;
        --panel-shadow: var(--modern-card-shadow) !important;
        --modern-nav-track-bg: rgba(255, 255, 255, 0.068) !important;
        --modern-glider-bg: rgba(255, 255, 255, 0.145) !important;
        --modern-glider-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.15),
          0 2px 8px rgba(0, 0, 0, 0.34) !important;
        --modern-progress-track: rgba(255, 255, 255, 0.095) !important;
        --popover-bg: rgba(24, 28, 38, 0.92) !important;
      }
    }

    :root[data-color-scheme="dark"] {
      --modern-canvas-bg: transparent !important;
      --modern-surface-card: rgba(28, 33, 46, 0.56) !important;
      --panel-bg: rgba(28, 33, 46, 0.56) !important;
      --modern-surface-subtle: rgba(255, 255, 255, 0.058) !important;
      --modern-surface-hover: rgba(255, 255, 255, 0.095) !important;
      --modern-pill-select-bg: rgba(255, 255, 255, 0.072) !important;
      --modern-pill-select-hover: rgba(255, 255, 255, 0.115) !important;
      --modern-card-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.095),
        0 0 0 0.5px rgba(255, 255, 255, 0.075),
        0 8px 22px rgba(0, 0, 0, 0.26),
        0 1px 3px rgba(0, 0, 0, 0.16) !important;
      --panel-shadow: var(--modern-card-shadow) !important;
      --modern-nav-track-bg: rgba(255, 255, 255, 0.068) !important;
      --modern-glider-bg: rgba(255, 255, 255, 0.145) !important;
      --modern-glider-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.15),
        0 2px 8px rgba(0, 0, 0, 0.34) !important;
      --modern-progress-track: rgba(255, 255, 255, 0.095) !important;
      --popover-bg: rgba(24, 28, 38, 0.92) !important;
    }

    .panel {
      border-radius: 14px !important;
      padding: 12px 14px !important;
    }

    .session-header {
      border-radius: 12px !important;
      padding: 6px 10px !important;
    }

    .long-pill-nav {
      border-radius: 12px !important;
      padding: 3px !important;
      box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.04) !important;
    }

    .pill-glider {
      border-radius: 9px !important;
    }

    .pill-tab {
      font-weight: 560 !important;
      letter-spacing: -0.01em !important;
    }

    .telemetry-matrix {
      --matrix-gap: 8px !important;
      gap: 8px !important;
    }

    .telemetry-matrix > .matrix-cell {
      border-radius: 13px !important;
      padding: 9px 12px !important;
      transition:
        transform 180ms cubic-bezier(0.22, 1, 0.36, 1),
        background-color 180ms ease,
        box-shadow 180ms ease !important;
    }

    .telemetry-matrix > .matrix-cell:hover {
      transform: translateY(-1px);
    }

    .cell-value,
    .cell-trend-num {
      letter-spacing: -0.03em !important;
      font-weight: 700 !important;
    }

    .progress-track,
    .progress-track.ctx-segment-meter {
      height: 7.5px !important;
      border-radius: 999px !important;
      box-shadow: inset 0 1px 1.5px rgba(0, 0, 0, 0.06);
    }

    .progress-fill,
    .progress-seg {
      background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.25) 0%, rgba(255, 255, 255, 0) 100%);
    }

    .select-menu,
    .action-menu-popover,
    .app-toast,
    .dt-popover,
    .sstep-tooltip,
    .trend-tooltip,
    .cons-breakdown-popover,
    .turn-prompt-tip,
    .step-anomaly-tip,
    .quota-rate-popover,
    .safety-help-popover {
      backdrop-filter: blur(26px) saturate(185%) !important;
      -webkit-backdrop-filter: blur(26px) saturate(185%) !important;
      background: var(--popover-bg) !important;
      border: 0.5px solid rgba(15, 23, 42, 0.09) !important;
      border-radius: 12px !important;
    }

    @media (prefers-color-scheme: dark) {
      :root:not([data-color-scheme="light"]) .select-menu,
      :root:not([data-color-scheme="light"]) .action-menu-popover,
      :root:not([data-color-scheme="light"]) .app-toast,
      :root:not([data-color-scheme="light"]) .dt-popover,
      :root:not([data-color-scheme="light"]) .sstep-tooltip,
      :root:not([data-color-scheme="light"]) .trend-tooltip,
      :root:not([data-color-scheme="light"]) .cons-breakdown-popover,
      :root:not([data-color-scheme="light"]) .turn-prompt-tip,
      :root:not([data-color-scheme="light"]) .step-anomaly-tip,
      :root:not([data-color-scheme="light"]) .quota-rate-popover,
      :root:not([data-color-scheme="light"]) .safety-help-popover {
        border: 0.5px solid rgba(255, 255, 255, 0.12) !important;
      }
    }

    :root[data-color-scheme="dark"] .select-menu,
    :root[data-color-scheme="dark"] .action-menu-popover,
    :root[data-color-scheme="dark"] .app-toast,
    :root[data-color-scheme="dark"] .dt-popover,
    :root[data-color-scheme="dark"] .sstep-tooltip,
    :root[data-color-scheme="dark"] .trend-tooltip,
    :root[data-color-scheme="dark"] .cons-breakdown-popover,
    :root[data-color-scheme="dark"] .turn-prompt-tip,
    :root[data-color-scheme="dark"] .step-anomaly-tip,
    :root[data-color-scheme="dark"] .quota-rate-popover,
    :root[data-color-scheme="dark"] .safety-help-popover {
      border: 0.5px solid rgba(255, 255, 255, 0.12) !important;
    }

    .data-table th {
      backdrop-filter: blur(18px) saturate(165%) !important;
      -webkit-backdrop-filter: blur(18px) saturate(165%) !important;
      background: rgba(255, 255, 255, 0.86) !important;
    }

    @media (prefers-color-scheme: dark) {
      :root:not([data-color-scheme="light"]) .data-table th {
        background: rgba(28, 33, 46, 0.86) !important;
      }
    }

    :root[data-color-scheme="dark"] .data-table th {
      background: rgba(28, 33, 46, 0.86) !important;
    }
    """

    private func setupWebViewAndPopover() {
        let size = currentPreset.size

        rootEffectView = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        rootEffectView.material = .popover
        rootEffectView.blendingMode = .behindWindow
        rootEffectView.state = .active
        rootEffectView.autoresizingMask = [.width, .height]

        headerView = NSView(frame: NSRect(x: 0, y: size.height - headerHeight, width: size.width, height: headerHeight))
        headerView.translatesAutoresizingMaskIntoConstraints = false
        rootEffectView.addSubview(headerView)

        let dotContainer = NSView(frame: NSRect(x: 0, y: 0, width: 8, height: 8))
        dotContainer.wantsLayer = true
        dotContainer.translatesAutoresizingMaskIntoConstraints = false
        let dot = CALayer()
        dot.frame = CGRect(x: 0, y: 0, width: 8, height: 8)
        dot.cornerRadius = 4
        dot.backgroundColor = NSColor.systemGreen.cgColor
        dotContainer.layer?.addSublayer(dot)
        headerDotLayer = dot

        headerTitleField = NSTextField(labelWithString: uiLocale.appTitle)
        headerTitleField.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        headerTitleField.textColor = .labelColor
        headerTitleField.translatesAutoresizingMaskIntoConstraints = false

        headerSubtitleField = NSTextField(labelWithString: "")
        headerSubtitleField.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        headerSubtitleField.textColor = .secondaryLabelColor
        headerSubtitleField.lineBreakMode = .byTruncatingTail
        headerSubtitleField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        headerSubtitleField.translatesAutoresizingMaskIntoConstraints = false

        sizeSegmented = NSSegmentedControl(
            labels: uiLocale.sizeLabels,
            trackingMode: .selectOne,
            target: self,
            action: #selector(handleSizeSegmentChanged(_:))
        )
        sizeSegmented.controlSize = .small
        sizeSegmented.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
        sizeSegmented.selectedSegment = currentPreset.segmentIndex
        sizeSegmented.translatesAutoresizingMaskIntoConstraints = false

        pinButton = makeHeaderIconButton(symbol: "pin", tooltip: uiLocale.pinTooltip, action: #selector(togglePin))
        pinButton.translatesAutoresizingMaskIntoConstraints = false

        refreshButton = makeHeaderIconButton(symbol: "arrow.clockwise", tooltip: "\(uiLocale.reloadTitle) (⌘R)", action: #selector(reloadPanel))
        refreshButton.translatesAutoresizingMaskIntoConstraints = false

        moreButton = makeHeaderIconButton(symbol: "ellipsis.circle", tooltip: uiLocale.moreTooltip, action: #selector(showHeaderMenu(_:)))
        moreButton.translatesAutoresizingMaskIntoConstraints = false

        headerView.addSubview(dotContainer)
        headerView.addSubview(headerTitleField)
        headerView.addSubview(headerSubtitleField)
        headerView.addSubview(sizeSegmented)
        headerView.addSubview(pinButton)
        headerView.addSubview(refreshButton)
        headerView.addSubview(moreButton)

        separatorBox = NSBox()
        separatorBox.boxType = .separator
        separatorBox.translatesAutoresizingMaskIntoConstraints = false
        rootEffectView.addSubview(separatorBox)

        let contentController = WKUserContentController()
        let cssJsonData = try? JSONSerialization.data(withJSONObject: [Self.liquidGlassUserCSS])
        let cssArrayLiteral = cssJsonData.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
        let injectJS = """
        (function() {
          const css = \(cssArrayLiteral)[0];
          const apply = () => {
            document.documentElement.dataset.menubarHost = 'true';
            if (document.getElementById('ag-macos-liquid-glass')) return;
            const style = document.createElement('style');
            style.id = 'ag-macos-liquid-glass';
            style.textContent = css;
            (document.head || document.documentElement).appendChild(style);
          };
          apply();
          document.addEventListener('DOMContentLoaded', apply, { once: true });
        })();
        """
        let userScript = WKUserScript(source: injectJS, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        contentController.addUserScript(userScript)

        let wkConfig = WKWebViewConfiguration()
        wkConfig.websiteDataStore = .default()
        wkConfig.userContentController = contentController
        wkConfig.preferences.setValue(true, forKey: "developerExtrasEnabled")

        webView = WKWebView(frame: .zero, configuration: wkConfig)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsMagnification = false
        webView.setValue(false, forKey: "drawsBackground")
        webView.translatesAutoresizingMaskIntoConstraints = false
        rootEffectView.addSubview(webView)

        NSLayoutConstraint.activate([
            headerView.topAnchor.constraint(equalTo: rootEffectView.topAnchor),
            headerView.leadingAnchor.constraint(equalTo: rootEffectView.leadingAnchor),
            headerView.trailingAnchor.constraint(equalTo: rootEffectView.trailingAnchor),
            headerView.heightAnchor.constraint(equalToConstant: headerHeight),

            dotContainer.leadingAnchor.constraint(equalTo: headerView.leadingAnchor, constant: 14),
            dotContainer.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
            dotContainer.widthAnchor.constraint(equalToConstant: 8),
            dotContainer.heightAnchor.constraint(equalToConstant: 8),

            headerTitleField.leadingAnchor.constraint(equalTo: dotContainer.trailingAnchor, constant: 7),
            headerTitleField.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),

            headerSubtitleField.leadingAnchor.constraint(equalTo: headerTitleField.trailingAnchor, constant: 8),
            headerSubtitleField.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
            headerSubtitleField.trailingAnchor.constraint(lessThanOrEqualTo: sizeSegmented.leadingAnchor, constant: -8),

            moreButton.trailingAnchor.constraint(equalTo: headerView.trailingAnchor, constant: -10),
            moreButton.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
            moreButton.widthAnchor.constraint(equalToConstant: 24),
            moreButton.heightAnchor.constraint(equalToConstant: 24),

            refreshButton.trailingAnchor.constraint(equalTo: moreButton.leadingAnchor, constant: -3),
            refreshButton.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
            refreshButton.widthAnchor.constraint(equalToConstant: 24),
            refreshButton.heightAnchor.constraint(equalToConstant: 24),

            pinButton.trailingAnchor.constraint(equalTo: refreshButton.leadingAnchor, constant: -3),
            pinButton.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
            pinButton.widthAnchor.constraint(equalToConstant: 24),
            pinButton.heightAnchor.constraint(equalToConstant: 24),

            sizeSegmented.trailingAnchor.constraint(equalTo: pinButton.leadingAnchor, constant: -7),
            sizeSegmented.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),

            separatorBox.topAnchor.constraint(equalTo: headerView.bottomAnchor),
            separatorBox.leadingAnchor.constraint(equalTo: rootEffectView.leadingAnchor, constant: 12),
            separatorBox.trailingAnchor.constraint(equalTo: rootEffectView.trailingAnchor, constant: -12),

            webView.topAnchor.constraint(equalTo: separatorBox.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: rootEffectView.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: rootEffectView.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: rootEffectView.bottomAnchor),
        ])

        let vc = NSViewController()
        vc.view = rootEffectView

        popover.contentViewController = vc
        popover.contentSize = size
        popover.behavior = .transient
        popover.animates = true
    }

    private func applyLocalizedHeaderCopy() {
        headerTitleField?.stringValue = uiLocale.appTitle
        let labels = uiLocale.sizeLabels
        for (idx, lbl) in labels.enumerated() where idx < (sizeSegmented?.segmentCount ?? 0) {
            sizeSegmented.setLabel(lbl, forSegment: idx)
        }
        sizeSegmented?.toolTip = uiLocale.sizeSectionTitle
        pinButton?.toolTip = uiLocale.pinTooltip
        refreshButton?.toolTip = "\(uiLocale.reloadTitle) (⌘R)"
        moreButton?.toolTip = uiLocale.moreTooltip
    }

    private func applyPopoverSize(animated: Bool = false) {
        let size = currentPreset.size
        if animated && popover.isShown {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.popover.contentSize = size
            }
        } else {
            popover.contentSize = size
        }
    }

    @objc private func handleSizeSegmentChanged(_ sender: NSSegmentedControl) {
        currentPreset = SizePreset.fromSegment(sender.selectedSegment)
    }

    @objc private func togglePin() {
        isPinned.toggle()
        popover.behavior = isPinned ? .applicationDefined : .transient
        let symbolName = isPinned ? "pin.fill" : "pin"
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: uiLocale.pinTooltip) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .medium)
            pinButton.image = img.withSymbolConfiguration(cfg) ?? img
        }
        pinButton.contentTintColor = isPinned ? .controlAccentColor : .secondaryLabelColor
        pinButton.layer?.backgroundColor = isPinned
            ? NSColor.controlAccentColor.withAlphaComponent(0.14).cgColor
            : NSColor.clear.cgColor
    }

    @objc private func handleStatusButtonClick(_ sender: NSStatusBarButton) {
        guard let event = NSApp.currentEvent else {
            togglePopover(sender)
            return
        }
        let isRightClick = event.type == .rightMouseUp || event.modifierFlags.contains(.control)
        if isRightClick {
            showStatusContextMenu()
        } else {
            togglePopover(sender)
        }
    }

    private func togglePopover(_ sender: NSStatusBarButton) {
        if popover.isShown {
            closePopover()
        } else {
            showPopover(sender)
        }
    }

    private func showPopover(_ sender: NSStatusBarButton) {
        if isVerifiedBackend && (!hasLoadedPanelOnce || webView.url == nil) {
            webView.load(URLRequest(url: panelURL))
        }
        applyPopoverSize(animated: false)
        NSApp.activate(ignoringOtherApps: true)
        popover.show(relativeTo: sender.bounds, of: sender, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()

        startTelemetryPolling(interval: 2.5)

        if eventMonitor == nil {
            eventMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
                Task { @MainActor in
                    guard let self = self, self.popover.isShown, !self.isPinned else { return }
                    self.closePopover()
                }
            }
        }

        Task {
            await pollTelemetry()
        }
    }

    private func closePopover() {
        popover.performClose(nil)
        if let monitor = eventMonitor {
            NSEvent.removeMonitor(monitor)
            eventMonitor = nil
        }
        startTelemetryPolling(interval: 5.0)
    }

    @objc private func closePopoverAction() {
        closePopover()
    }

    // MARK: - Context Menu

    private func buildMenu() -> NSMenu {
        let menu = NSMenu()

        let reloadItem = NSMenuItem(title: uiLocale.reloadTitle, action: #selector(reloadPanel), keyEquivalent: "r")
        reloadItem.target = self
        menu.addItem(reloadItem)

        let openBrowserItem = NSMenuItem(title: uiLocale.openInBrowserTitle, action: #selector(openInBrowser), keyEquivalent: "")
        openBrowserItem.target = self
        menu.addItem(openBrowserItem)

        menu.addItem(.separator())

        let sizeHeader = NSMenuItem(title: uiLocale.sizeSectionTitle, action: nil, keyEquivalent: "")
        sizeHeader.isEnabled = false
        menu.addItem(sizeHeader)

        let titles = uiLocale.sizePresetMenuTitles
        let presets: [(String, SizePreset)] = [
            (titles.compact, .compact),
            (titles.standard, .standard),
            (titles.wide, .wide),
        ]
        for (label, preset) in presets {
            let item = NSMenuItem(title: label, action: #selector(selectSizePreset(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = preset.rawValue
            item.state = (currentPreset == preset) ? .on : .off
            menu.addItem(item)
        }

        menu.addItem(.separator())

        let toggleTextItem = NSMenuItem(title: uiLocale.showBarTextTitle, action: #selector(toggleBarText), keyEquivalent: "")
        toggleTextItem.target = self
        toggleTextItem.state = showBarText ? .on : .off
        menu.addItem(toggleTextItem)

        let loginItem = NSMenuItem(title: uiLocale.launchAtLoginTitle, action: #selector(toggleLaunchAtLogin), keyEquivalent: "")
        loginItem.target = self
        loginItem.state = FileManager.default.fileExists(atPath: launchAgentURL.path) ? .on : .off
        menu.addItem(loginItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: uiLocale.quitTitle, action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        return menu
    }

    private func showStatusContextMenu() {
        let menu = buildMenu()
        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }

    @objc private func showHeaderMenu(_ sender: NSButton) {
        let menu = buildMenu()
        let pt = NSPoint(x: 0, y: sender.bounds.height + 4)
        menu.popUp(positioning: nil, at: pt, in: sender)
    }

    @objc private func reloadPanel() {
        hasLoadedPanelOnce = false
        Task {
            await pollTelemetry(forceReloadWebView: true)
        }
    }

    @objc private func openInBrowser() {
        NSWorkspace.shared.open(browserURL)
    }

    @objc private func selectSizePreset(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String,
              let preset = SizePreset(rawValue: raw) else { return }
        currentPreset = preset
    }

    @objc private func toggleBarText() {
        showBarText.toggle()
        if !showBarText {
            statusItem.button?.title = ""
        } else {
            Task {
                await pollTelemetry()
            }
        }
    }

    private func runLaunchctl(_ args: [String]) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        proc.arguments = args
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            proc.waitUntilExit()
        } catch {
            // ignore launchctl failures in non-GUI sessions
        }
    }

    @objc private func toggleLaunchAtLogin() {
        let fm = FileManager.default
        let domain = "gui/\(getuid())"
        let serviceTarget = "\(domain)/\(Self.launchAgentLabel)"
        let isRunningUnderLaunchdJob = ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"] == Self.launchAgentLabel

        if fm.fileExists(atPath: launchAgentURL.path) {
            runLaunchctl(["disable", serviceTarget])
            if !isRunningUnderLaunchdJob {
                runLaunchctl(["bootout", domain, launchAgentURL.path])
                runLaunchctl(["bootout", serviceTarget])
            }
            try? fm.removeItem(at: launchAgentURL)
        } else {
            writeLaunchAgentPlist()
            runLaunchctl(["enable", serviceTarget])
            if !isRunningUnderLaunchdJob {
                runLaunchctl(["bootout", serviceTarget])
                runLaunchctl(["bootstrap", domain, launchAgentURL.path])
            }
        }
    }

    private func writeLaunchAgentPlist() {
        guard let execPath = Bundle.main.executablePath else { return }
        let dir = launchAgentURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var envVars: [String: String] = [
            "USAGE_MONITOR_MENUBAR_PORT": "\(config.port)",
            "USAGE_MONITOR_PLUGIN_ROOT": config.pluginRoot,
        ]
        if !config.nodePath.isEmpty {
            envVars["USAGE_MONITOR_NODE_PATH"] = config.nodePath
        }
        let plist: [String: Any] = [
            "Label": Self.launchAgentLabel,
            "ProgramArguments": [execPath],
            "EnvironmentVariables": envVars,
            "RunAtLoad": true,
            "KeepAlive": false,
        ]
        if let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0) {
            try? data.write(to: launchAgentURL, options: .atomic)
        }
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    // MARK: - Telemetry Polling & Self-Healing Backend

    private func startTelemetryPolling(interval: TimeInterval) {
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            Task { @MainActor in
                await self?.pollTelemetry()
            }
        }
    }

    private static func parseVerifiedTelemetry(_ data: Data, response: URLResponse) -> [String: Any]? {
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { return nil }
        if let ct = http.value(forHTTPHeaderField: "Content-Type")?.lowercased(),
           !ct.isEmpty && !ct.contains("json") {
            return nil
        }
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        guard root["settings"] is [String: Any],
              root["quotas"] is [String: Any],
              root["conversations"] is [Any],
              (root["uiBundleVersion"] is String || root["hostPlatform"] is String) else {
            return nil
        }
        return root
    }

    private func pollTelemetry(forceReloadWebView: Bool = false) async {
        if isFetchingTelemetry { return }
        isFetchingTelemetry = true
        defer { isFetchingTelemetry = false }

        var req = URLRequest(url: telemetryURL)
        req.timeoutInterval = 2.5
        req.cachePolicy = .reloadIgnoringLocalCacheData

        do {
            let (data, response) = try await URLSession.shared.data(for: req)
            guard let root = Self.parseVerifiedTelemetry(data, response: response) else {
                isVerifiedBackend = false
                if hasLoadedPanelOnce || webView.url != nil {
                    hasLoadedPanelOnce = false
                    webView.loadHTMLString("", baseURL: nil)
                }
                let conflictMsg = uiLocale.portOccupiedSubtitle(port: config.port)
                statusItem.button?.image = makeRingGaugeImage(fraction: nil, isRunning: false)
                if showBarText {
                    statusItem.button?.title = " !"
                }
                headerDotLayer?.backgroundColor = NSColor.systemRed.cgColor
                headerSubtitleField?.stringValue = conflictMsg
                statusItem.button?.toolTip = "\(conflictMsg) (127.0.0.1:\(config.port))"
                return
            }
            isVerifiedBackend = true
            updateStatusDisplay(with: root)
            if !hasLoadedPanelOnce || forceReloadWebView || webView.url == nil {
                let policy: URLRequest.CachePolicy = forceReloadWebView ? .reloadIgnoringLocalCacheData : .useProtocolCachePolicy
                webView.load(URLRequest(url: panelURL, cachePolicy: policy, timeoutInterval: 10))
            }
        } catch {
            isVerifiedBackend = false
            statusItem.button?.image = makeRingGaugeImage(fraction: nil, isRunning: false)
            if showBarText {
                statusItem.button?.title = " --"
            }
            headerDotLayer?.backgroundColor = NSColor.systemOrange.cgColor
            headerSubtitleField?.stringValue = uiLocale.connectingSubtitle
            statusItem.button?.toolTip = "\(uiLocale.connectingSubtitle) (127.0.0.1:\(config.port))"
            ensureFallbackBackendRunning()
        }
    }

    private func updateStatusDisplay(with root: [String: Any]) {

        if let settings = root["settings"] as? [String: Any],
           let lang = settings["language"] as? String {
            let detected = UILocale.detect(preferredTag: lang)
            if detected != uiLocale {
                uiLocale = detected
                applyLocalizedHeaderCopy()
            }
        }

        let quotas = root["quotas"] as? [String: Any]
        let pools = quotas?["pools"] as? [[String: Any]] ?? []
        let activePool = quotas?["activePool"] as? [String: Any]

        var displayPct: Int?
        var displayFraction: Double?
        if let rem = activePool?["remainingIntPct"] as? Int {
            displayPct = rem
            displayFraction = (activePool?["remainingFraction"] as? Double) ?? (Double(rem) / 100.0)
        } else {
            for p in pools {
                if let rem = p["remainingIntPct"] as? Int {
                    if displayPct == nil || rem < displayPct! {
                        displayPct = rem
                        displayFraction = (p["remainingFraction"] as? Double) ?? (Double(rem) / 100.0)
                    }
                }
            }
        }

        let runningConvs = root["runningConversations"] as? [[String: Any]] ?? []
        let isRunning = !runningConvs.isEmpty

        let convs = root["conversations"] as? [[String: Any]] ?? []
        var latestTps: Double?
        if isRunning, let firstConv = convs.first {
            if let tps = firstConv["latestTokPerSec"] as? Double, tps > 0 {
                latestTps = tps
            }
        }

        statusItem.button?.image = makeRingGaugeImage(fraction: displayFraction, isRunning: isRunning)
        if showBarText {
            var parts: [String] = []
            if isRunning, let tps = latestTps {
                parts.append(String(format: "%.0ft/s", tps))
            }
            if let pct = displayPct {
                parts.append("\(pct)%")
            }
            statusItem.button?.title = parts.isEmpty ? "" : " " + parts.joined(separator: " · ")
        } else {
            statusItem.button?.title = ""
        }

        if isRunning {
            headerDotLayer?.backgroundColor = NSColor.systemCyan.cgColor
        } else if let pct = displayPct, pct < 20 {
            headerDotLayer?.backgroundColor = NSColor.systemOrange.cgColor
        } else {
            headerDotLayer?.backgroundColor = NSColor.systemGreen.cgColor
        }

        var headerChips: [String] = []
        for p in pools.prefix(2) {
            let rawName = (p["poolLabel"] as? String) ?? (p["poolKey"] as? String) ?? ""
            let shortName = rawName == "Claude & GPT" ? "Claude" : rawName
            if let r5 = p["remainingIntPct"] as? Int {
                headerChips.append("\(shortName) \(r5)%")
            }
        }
        headerSubtitleField?.stringValue = headerChips.joined(separator: " · ")

        var tipLines: [String] = ["Antigravity \(uiLocale.appTitle)"]
        for p in pools {
            let name = (p["poolLabel"] as? String) ?? (p["poolKey"] as? String) ?? "Pool"
            let r5 = p["remainingIntPct"] as? Int
            let rw = p["weeklyRemainingIntPct"] as? Int
            tipLines.append(uiLocale.formatPoolTooltip(name: name, rem5h: r5, remWeek: rw))
        }
        tipLines.append(uiLocale.footerHint)
        statusItem.button?.toolTip = tipLines.joined(separator: "\n")
    }

    private static let fallbackWatchdogScript: String = """
    import { pathToFileURL } from 'node:url';
    const ppid = Number(process.env.USAGE_MONITOR_PARENT_PID || 0);
    const entry = process.env.USAGE_MONITOR_STANDALONE_ENTRY || '';
    const port = process.env.USAGE_MONITOR_MENUBAR_PORT || '8787';
    const shutdown = () => process.exit(0);
    process.stdin.resume();
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    if (ppid > 0) {
      setInterval(() => {
        if (process.ppid !== ppid) {
          try { process.kill(ppid, 0); } catch (e) { if (e && e.code !== 'EPERM') shutdown(); }
        }
      }, 4000).unref();
    }
    const mod = await import(pathToFileURL(entry).href);
    await mod.runStandaloneCli(['--port', String(port)]);
    """

    private func ensureFallbackBackendRunning() {
        let now = Date()
        guard now.timeIntervalSince(lastBackendSpawnAttempt) > 8.0 else { return }
        if let proc = fallbackBackendProcess, proc.isRunning { return }
        lastBackendSpawnAttempt = now

        guard !config.nodePath.isEmpty else { return }
        let scriptPath = "\(config.pluginRoot)/sidecars/panel/standalone.mjs"
        guard FileManager.default.fileExists(atPath: scriptPath) else { return }

        stopFallbackBackendIfNeeded()

        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let nodeBinDir = (config.nodePath as NSString).deletingLastPathComponent
        let stdinPipe = Pipe()
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: config.nodePath)
        proc.arguments = ["--input-type=module", "-e", Self.fallbackWatchdogScript]
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "\(nodeBinDir):\(home)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["USAGE_MONITOR_PARENT_PID"] = "\(ProcessInfo.processInfo.processIdentifier)"
        env["USAGE_MONITOR_STANDALONE_ENTRY"] = scriptPath
        env["USAGE_MONITOR_MENUBAR_PORT"] = "\(config.port)"
        proc.environment = env
        proc.standardInput = stdinPipe
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice

        do {
            try proc.run()
            fallbackStdinPipe = stdinPipe
            fallbackBackendProcess = proc
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 800_000_000)
                await self.pollTelemetry()
            }
        } catch {
            try? stdinPipe.fileHandleForWriting.close()
            fallbackStdinPipe = nil
            fallbackBackendProcess = nil
        }
    }

    private func stopFallbackBackendIfNeeded() {
        if let pipe = fallbackStdinPipe {
            try? pipe.fileHandleForWriting.close()
        }
        fallbackStdinPipe = nil
        if let proc = fallbackBackendProcess, proc.isRunning {
            proc.terminate()
        }
        fallbackBackendProcess = nil
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate & WKDownloadDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        hasLoadedPanelOnce = true
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        hasLoadedPanelOnce = false
        if isVerifiedBackend {
            webView.load(URLRequest(url: panelURL))
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = (url.scheme ?? "").lowercased()
        if scheme == "blob" || scheme == "data" || scheme == "about" {
            decisionHandler(.allow)
            return
        }
        let host = (url.host ?? "").lowercased()
        if (scheme == "http" || scheme == "https") && host != "127.0.0.1" && host != "localhost" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void
    ) {
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition"),
           disposition.lowercased().contains("attachment") {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    private static func sanitizeDownloadFilename(_ raw: String) -> String {
        let normalized = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        var base = (normalized as NSString).lastPathComponent
            .trimmingCharacters(in: .whitespacesAndNewlines)
        base = base.unicodeScalars
            .filter { $0.value >= 32 && $0 != "/" && $0 != "\\" && $0 != ":" }
            .map(String.init)
            .joined()
        while base.hasPrefix(".") {
            base.removeFirst()
        }
        base = base.trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty || base == "." || base == ".." {
            return "usage-monitor-export"
        }
        return base
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping @MainActor @Sendable (URL?) -> Void
    ) {
        let downloadsDir = (FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads"))
            .standardizedFileURL
        let safeFilename = Self.sanitizeDownloadFilename(suggestedFilename)
        var dest = downloadsDir.appendingPathComponent(safeFilename)
        let ext = dest.pathExtension
        let stem = dest.deletingPathExtension().lastPathComponent
        var counter = 1
        while FileManager.default.fileExists(atPath: dest.path) {
            let nextName = ext.isEmpty ? "\(stem) (\(counter))" : "\(stem) (\(counter)).\(ext)"
            dest = downloadsDir.appendingPathComponent(nextName)
            counter += 1
        }
        let resolvedDest = dest.standardizedFileURL
        let allowedPrefix = downloadsDir.path.hasSuffix("/") ? downloadsDir.path : downloadsDir.path + "/"
        guard resolvedDest.path.hasPrefix(allowedPrefix) else {
            completionHandler(nil)
            return
        }
        completionHandler(resolvedDest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        // Downloads land directly in ~/Downloads
    }
}

@main
struct UsageMonitorBarMain {
    static func main() {
        if let bundleId = Bundle.main.bundleIdentifier {
            let myPid = ProcessInfo.processInfo.processIdentifier
            let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
                .filter { $0.processIdentifier != myPid }
            if !others.isEmpty {
                return
            }
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }
}
