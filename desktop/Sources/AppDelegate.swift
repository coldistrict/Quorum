import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let locations = Locations.current()
    private var main: MainWindow!
    private var service: Service?
    private var serviceURL: URL?
    private var active = 0
    private var activity: NSObjectProtocol?
    private var stopping = false
    /// Set when the Mac is logging out or shutting down: nothing to ask then.
    private var sessionEnding = false
    private var stopConfirmed = false
    private var lastRestart: Date?
    /// Said once the restarted service has its window back.
    private var restarted = false
    private var renewals: [Int: (String?) -> Void] = [:]
    private var renewalID = 0
    private let signIn = SignIn()
    private lazy var history = History(locations)
    /// The folder the running service was asked to open.
    private var openingFolder: URL?
    #if AUTOMATION
    private var automation: Automation?
    #endif

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let other = otherInstance() {
            other.activate()
            exit(0)
        }
        main = MainWindow()
        setZoom(Settings.load(locations.support).zoom ?? 1)
        main.renewSession = { [weak self] done in self?.renew(done) }
        main.startSignIn = { [weak self] id in self?.beginSignIn(id) }
        NSApp.mainMenu = makeMenu()
        main.showStatus("Opening Quorum…", "Your history will appear in a moment.")
        main.show()
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(didWake), name: NSWorkspace.didWakeNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(willPowerOff), name: NSWorkspace.willPowerOffNotification, object: nil)
        #if AUTOMATION
        automation = Automation(window: main, delegate: self)
        #endif
        openHistory()
    }

    private func openHistory() {
        main.showStatus("Opening Quorum…", "Your history will appear in a moment.")
        history.choose(in: main.window) { [weak self] choice in
            switch choice {
            case .folder(let folder):
                self?.startService(folder)
            case .missing(let path):
                self?.offerRecovery("Your history folder is missing", path, allowEmpty: true)
            }
        }
    }

    /// Preserve the original and let the person decide what happens next.
    private func offerRecovery(_ title: String, _ detail: String, allowEmpty: Bool) {
        main.showStatus(title, detail)
        main.show()
        guard main.window.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        var choices = ["Retry", "Use Empty History", "Quit"]
        if !allowEmpty { choices.remove(at: 1) }
        choices.forEach { alert.addButton(withTitle: $0) }
        alert.beginSheetModal(for: main.window) { [weak self] response in
            let index = response.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
            guard choices.indices.contains(index) else { return }
            switch choices[index] {
            case "Quit":
                NSApp.terminate(nil)
            case let choice:
                self?.history.emptyForNow = choice == "Use Empty History"
                after(0.3) { self?.openHistory() }
            }
        }
    }

    private func otherInstance() -> NSRunningApplication? {
        guard let identifier = Bundle.main.bundleIdentifier else { return nil }
        let own = ProcessInfo.processInfo.processIdentifier
        return NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
            .first { $0.processIdentifier != own && !$0.isTerminated && !locations.isolated }
    }

    // MARK: Service

    private func startService(_ folder: URL) {
        openingFolder = folder
        let service = Service()
        self.service = service
        service.onMessage = { [weak self] in self?.receive($0) }
        service.onExit = { [weak self, weak service] status in
            guard let self, let service, self.service === service else { return }
            self.serviceExited(status)
        }
        do {
            try FileManager.default.createDirectory(
                at: locations.support, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try service.start(resources: Bundle.main.resourceURL!, locations: locations)
        } catch {
            self.service = nil
            let message = (error as? ServiceError)?.message ?? error.localizedDescription
            main.showStatus("Quorum could not start", message)
            return
        }
        var config: [String: Any] = [
            "type": "start", "stateDir": folder.path, "supportDir": locations.support.path,
            "simulate": locations.simulate,
        ]
        if let runtime = Settings.load(locations.support).geminiRuntime(locations.support) {
            config["antigravity"] = runtime
        }
        if let delay = ProcessInfo.processInfo.environment["QUORUM_SIMULATE_DELAY_MS"].flatMap(Int.init) {
            config["delayMs"] = delay
        }
        #if AUTOMATION
        if let lifetime = ProcessInfo.processInfo.environment["QUORUM_SESSION_MS"].flatMap(Int.init) {
            config["sessionLifetimeMs"] = lifetime
        }
        #endif
        service.send(config)
    }

    private func receive(_ message: [String: Any]) {
        #if AUTOMATION
        automation?.observe(message)
        #endif
        switch message["type"] as? String {
        case "ready":
            guard let text = message["url"] as? String, let url = URL(string: text),
                  url.host == "127.0.0.1", let capability = message["capability"] as? String else { return }
            serviceURL = url
            main.load(url: url, capability: capability)
            if restarted {
                restarted = false
                after(0.5) { [weak self] in self?.reportRestart() }
            }
        case "capability":
            if let id = message["id"] as? Int {
                renewals.removeValue(forKey: id)?(message["capability"] as? String)
            }
        case "activity":
            setActive(message["active"] as? Int ?? 0)
        case "pick-folder":
            if let id = message["id"] as? Int { pickFolder(id) }
        case "blocked":
            // The service ends itself. Its exit is expected from here on.
            service = nil
            offerRecovery("Quorum could not open your history",
                          message["reason"] as? String ?? "The service did not start.",
                          allowEmpty: openingFolder?.path != history.emptyStorage.path)
        case "focus":
            main.show()
        default:
            break
        }
    }

    private func renew(_ done: @escaping (String?) -> Void) {
        guard let service, !service.exited else { return done(nil) }
        renewalID += 1
        let id = renewalID
        renewals[id] = done
        service.send(["type": "renew", "id": id])
        after(5) { [weak self] in
            self?.renewals.removeValue(forKey: id)?(nil)
        }
    }

    private func beginSignIn(_ id: String) {
        guard let provider = SignIn.provider(id, resources: Bundle.main.resourceURL!, support: locations.support)
        else { return }
        main.show()
        signIn.begin(provider, in: main.window)
    }

    @objc private func signInFromMenu(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String { beginSignIn(id) }
    }

    private func pickFolder(_ id: Int) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.prompt = "Choose"
        panel.message = "Choose a project folder. Quorum only reads it."
        main.show()
        panel.beginSheetModal(for: main.window) { [weak self] response in
            let path: Any = response == .OK ? (panel.url?.path as Any? ?? NSNull()) : NSNull()
            self?.service?.send(["type": "picked", "id": id, "path": path])
        }
    }

    private func setActive(_ count: Int) {
        active = count
        NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil
        if count > 0 && activity == nil {
            activity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiatedAllowingIdleSystemSleep], reason: "A review is running")
        } else if count == 0, let current = activity {
            ProcessInfo.processInfo.endActivity(current)
            activity = nil
        }
    }

    private func serviceExited(_ status: Int32) {
        service = nil
        setActive(0)
        renewals.values.forEach { $0(nil) }
        renewals.removeAll()
        if stopping {
            NSApp.reply(toApplicationShouldTerminate: true)
            return
        }
        // One restart on its own; a second failure soon after waits for the person.
        if serviceURL != nil, let folder = openingFolder, lastRestart.map({ Date().timeIntervalSince($0) > 60 }) ?? true {
            lastRestart = Date()
            restarted = true
            serviceURL = nil
            main.showStatus("Restarting Quorum's service…", "Saved work is kept. Nothing is sent again on its own.")
            // The new service first ends any provider process the old one left.
            startService(folder)
            return
        }
        serviceURL = nil
        offerRecovery("Quorum's service stopped",
                      "Saved work is kept, and nothing will be sent again on its own.", allowEmpty: false)
    }

    private func reportRestart() {
        guard main.window.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.messageText = "Quorum's service stopped and was restarted"
        alert.informativeText =
            "Saved work is kept and nothing was sent again. A review that was running waits for you to resume it."
        alert.beginSheetModal(for: main.window)
    }

    // MARK: Application

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if active > 0 && !stopConfirmed && !sessionEnding && !systemIsQuitting() {
            askBeforeStopping()
            return .terminateCancel
        }
        signIn.cancel()
        guard let service, !service.exited else { return .terminateNow }
        stopping = true
        service.send(["type": "stop"])
        after(25) { [weak service] in service?.kill() }
        return .terminateLater
    }

    /// Logout, restart and shutdown say why in the quit event.
    private func systemIsQuitting() -> Bool {
        let reason = NSAppleEventManager.shared().currentAppleEvent?
            .attributeDescriptor(forKeyword: AEKeyword(kAEQuitReason))?.typeCodeValue
        return [kAELogOut, kAEReallyLogOut, kAERestart, kAEShowRestartDialog, kAEShutDown, kAEShowShutdownDialog]
            .contains { reason == OSType($0) }
    }

    private func askBeforeStopping() {
        main.show()
        guard main.window.attachedSheet == nil else { return NSSound.beep() }
        let alert = NSAlert()
        alert.messageText = active == 1 ? "A review is still running" : "\(active) reviews are still running"
        alert.informativeText =
            "Keep running closes the window and lets it finish. Stopping interrupts it; saved stages are kept "
            + "and nothing is sent again unless you resume."
        alert.addButton(withTitle: "Keep Running")
        alert.addButton(withTitle: "Stop and Quit")
        alert.beginSheetModal(for: main.window) { [weak self] response in
            guard let self else { return }
            if response == .alertSecondButtonReturn {
                self.stopConfirmed = true
                after(0.1) { NSApp.terminate(nil) }
            } else {
                self.main.window.orderOut(nil)
            }
        }
    }

    @objc private func willPowerOff() {
        sessionEnding = true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        main.show()
        return true
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    @objc private func didWake() {
        main.dispatch("wake")
    }

    #if AUTOMATION
    var automationState: [String: Any] {
        [
            "windowVisible": main.window.isVisible,
            "badge": NSApp.dockTile.badgeLabel ?? "",
            "servicePID": service.map { Int($0.processIdentifier) } ?? 0,
            "url": serviceURL?.absoluteString ?? "",
            "active": active,
        ]
    }
    func automationSignIn(_ id: String) { beginSignIn(id) }
    func automationReopen() { _ = applicationShouldHandleReopen(NSApp, hasVisibleWindows: false) }
    #endif

    // MARK: Menu

    @objc private func newBrief() {
        main.show()
        main.dispatch("new")
    }

    @objc private func search() {
        main.show()
        main.dispatch("search")
    }

    @objc private func showWindow() {
        main.show()
    }

    @objc private func exportCurrent() {
        main.show()
        main.dispatch("export")
    }

    @objc private func showGuide() {
        main.show()
        main.dispatch("guide")
    }

    // MARK: Zoom

    private func setZoom(_ value: Double) {
        main.webView.pageZoom = CGFloat(min(1.6, max(0.8, (value * 10).rounded() / 10)))
    }

    /// Applies a size the person chose and keeps it for the next launch.
    private func chooseZoom(_ value: Double) {
        setZoom(value)
        var settings = Settings.load(locations.support)
        settings.zoom = Double(main.webView.pageZoom)
        // A size that cannot be saved still applies until Quorum quits.
        try? settings.save(locations.support)
    }

    @objc private func zoomIn() { chooseZoom(Double(main.webView.pageZoom) + 0.1) }
    @objc private func zoomOut() { chooseZoom(Double(main.webView.pageZoom) - 0.1) }
    @objc private func actualSize() { chooseZoom(1) }

    @objc private func chooseHistory() {
        main.show()
        history.pick(in: main.window)
    }

    @objc private func chooseGeminiRuntime() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.showsHiddenFiles = true
        panel.treatsFilePackagesAsDirectories = true
        panel.prompt = "Choose"
        panel.message = "Choose your installed Antigravity 1.6.4 program (agy). Quorum checks it before use."
        main.show()
        panel.beginSheetModal(for: main.window) { [weak self] response in
            guard let self, response == .OK, let path = panel.url?.path else { return }
            var settings = Settings.load(self.locations.support)
            settings.antigravityPath = path
            let alert = NSAlert()
            do {
                try settings.save(self.locations.support)
                alert.messageText = "Gemini runtime saved"
                alert.informativeText = "Quit and reopen Quorum to use it."
            } catch {
                alert.messageText = "The choice could not be saved"
                alert.informativeText = error.localizedDescription
            }
            alert.beginSheetModal(for: self.main.window)
        }
    }

    private func makeMenu() -> NSMenu {
        let bar = NSMenu()
        @discardableResult
        func submenu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
            let item = NSMenuItem()
            let menu = NSMenu(title: title)
            items.forEach(menu.addItem)
            item.submenu = menu
            bar.addItem(item)
            return menu
        }
        func item(_ title: String, _ action: Selector?, _ key: String = "",
                  _ target: AnyObject? = nil, _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            item.target = target
            return item
        }
        func signInItem(_ name: String, _ id: String) -> NSMenuItem {
            let entry = item("Sign In to \(name)…", #selector(signInFromMenu(_:)), "", self)
            entry.representedObject = id
            return entry
        }
        submenu("Quorum", [
            item("About Quorum", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
            .separator(),
            signInItem("Codex", "codex"),
            signInItem("Claude", "claude"),
            signInItem("Gemini", "gemini"),
            item("Choose Gemini Runtime…", #selector(chooseGeminiRuntime), "", self),
            item("Choose History Folder…", #selector(chooseHistory), "", self),
            .separator(),
            item("Hide Quorum", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", nil, [.command, .option]),
            item("Show All", #selector(NSApplication.unhideAllApplications(_:))),
            .separator(),
            item("Quit Quorum", #selector(NSApplication.terminate(_:)), "q"),
        ])
        submenu("File", [
            item("New Collaboration", #selector(newBrief), "n", self),
            item("Export Markdown", #selector(exportCurrent), "e", self),
            .separator(),
            item("Close Window", #selector(NSWindow.performClose(_:)), "w"),
        ])
        submenu("Edit", [
            item("Undo", Selector(("undo:")), "z"),
            item("Redo", Selector(("redo:")), "z", nil, [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
            .separator(),
            item("Search History", #selector(search), "f", self),
        ])
        // Command-= zooms in too, so Shift is not needed.
        let zoomInUnshifted = item("Zoom In", #selector(zoomIn), "=", self)
        zoomInUnshifted.isHidden = true
        zoomInUnshifted.allowsKeyEquivalentWhenHidden = true
        submenu("View", [
            item("Actual Size", #selector(actualSize), "0", self),
            item("Zoom In", #selector(zoomIn), "+", self),
            zoomInUnshifted,
            item("Zoom Out", #selector(zoomOut), "-", self),
            .separator(),
            item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", nil, [.command, .control]),
        ])
        submenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
            .separator(),
            item("Show Quorum", #selector(showWindow), "1", self),
        ])
        NSApp.helpMenu = submenu("Help", [
            item("How Quorum Works", #selector(showGuide), "?", self),
        ])
        return bar
    }
}
