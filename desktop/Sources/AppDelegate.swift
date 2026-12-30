import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private let locations = Locations.current()
    private var main: MainWindow!
    private var service: Service?
    private var serviceURL: URL?
    private var active = 0
    /// What macOS has been told about the running review.
    private var activity: (working: Bool, token: NSObjectProtocol)?
    private var stopping = false
    /// Set while the service stops so that it can start again with a new choice.
    private var reopening = false
    /// When macOS last said the session is about to end. It may not: any app can
    /// refuse, and nothing says so.
    private var powerOffAt: Date?
    private var stopConfirmed = false
    private var lastRestart: Date?
    /// Said once the service has its window back.
    private var sayWhenReady: (title: String, detail: String)?
    /// A saved choice that waits for the running review.
    private var waitingChoice: String?
    private let notices = Notices()
    private var askedForNotices = false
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
        main.pageLost = { [weak self] in self?.offerReload() }
        main.cameToFront = { [weak self] in self?.notices.clear() }
        notices.opened = { [weak self] run in
            self?.main.show()
            if let run { self?.main.open(run: run) }
        }
        notices.listen()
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
        // Whatever was to be announced did not happen.
        sayWhenReady = nil
        main.showStatus(title, detail)
        main.show()
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        var choices = ["Retry", "Quit"]
        if allowEmpty { choices.insert("Use Empty History", at: 1) }
        if history.before != nil { choices.insert("Use Previous History", at: 1) }
        choices.forEach { alert.addButton(withTitle: $0) }
        // Behind any dialog already there. Without this one there is no way on.
        alert.ask(on: main.window) { [weak self] response in
            let index = response.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
            guard choices.indices.contains(index) else { return }
            switch choices[index] {
            case "Quit":
                NSApp.terminate(nil)
            case let choice:
                self?.history.emptyForNow = choice == "Use Empty History"
                if choice == "Use Previous History" { self?.history.goBack() }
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
        service.onExit = { [weak self, weak service] in
            guard let self, let service, self.service === service else { return }
            self.serviceExited()
        }
        service.onFailure = { [weak self, weak service] error in
            guard let self, let service, self.service === service else { return }
            self.service = nil
            self.main.showStatus("Quorum could not start", error.message)
            self.main.show()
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
        service.start(resources: Bundle.main.resourceURL!, locations: locations, first: config)
    }

    /// Starts the service again so that a saved choice takes effect.
    private func reopen(_ title: String) {
        main.showStatus(title, "Your history will appear in a moment.")
        guard let service, !service.exited else { return openHistory() }
        reopening = true
        service.stop()
    }

    /// Uses a choice at once, unless that would interrupt a review.
    private func apply(_ title: String, _ detail: String, _ progress: String) {
        if active == 0 {
            sayWhenReady = (title, detail)
            reopen(progress)
        } else {
            waitingChoice = progress
            tell("Saved for when the review has finished",
                 "A review is running, so nothing changes yet. Quorum offers to switch once it has finished, "
                 + "and switches by itself the next time it opens.")
        }
    }

    /// The review a saved choice was waiting for is over.
    private func offerWaitingChoice() {
        after(1) { [weak self] in
            guard let self, self.active == 0, !self.stopping, let progress = self.waitingChoice else { return }
            self.waitingChoice = nil
            self.main.onceShown { [weak self] in
                guard let self else { return }
                let alert = NSAlert()
                alert.messageText = "No review is running now. Switch?"
                alert.informativeText =
                    "Your saved choice needs Quorum's service to start again. Nothing is lost. "
                    + "Otherwise it is used the next time Quorum opens."
                alert.addButton(withTitle: "Switch Now")
                alert.addButton(withTitle: "Later")
                alert.ask(on: self.main.window) { [weak self] response in
                    guard let self, response == .alertFirstButtonReturn else { return }
                    // Another review may have started while the question waited.
                    if self.active > 0 { self.waitingChoice = progress } else { after(0.3) { self.reopen(progress) } }
                }
            }
        }
    }

    private func tell(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.ask(on: main.window)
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
            history.opened()
            main.load(url: url, capability: capability)
            if let (title, detail) = sayWhenReady {
                sayWhenReady = nil
                after(0.5) { [weak self] in
                    self?.main.onceShown { self?.tell(title, detail) }
                }
            }
        case "capability":
            if let id = message["id"] as? Int {
                renewals.removeValue(forKey: id)?(message["capability"] as? String)
            }
        case "activity":
            setActive(message["active"] as? Int ?? 0, working: message["working"] as? Bool ?? false)
        case "notice":
            guard let kind = (message["kind"] as? String).flatMap(Notices.Kind.init),
                  let title = message["title"] as? String, !main.isInFront else { return }
            notices.post(kind, title, run: message["runId"] as? String)
        case "pick-folder":
            if let id = message["id"] as? Int { pickFolder(id, for: message["purpose"] as? String) }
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

    private func pickFolder(_ id: Int, for purpose: String?) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.prompt = "Choose"
        switch purpose {
        case "save": panel.message = "Choose where Quorum saves a copy of every finished answer."
        case "build": panel.message = "Choose the folder to build in. Quorum adds the plan as one file."
        default: panel.message = "Choose a project folder. Quorum only reads it."
        }
        main.show()
        panel.beginSheetModal(for: main.window) { [weak self] response in
            let path: Any = response == .OK ? (panel.url?.path as Any? ?? NSNull()) : NSNull()
            self?.service?.send(["type": "picked", "id": id, "path": path])
        }
    }

    private func setActive(_ count: Int, working: Bool = false) {
        // The first review is when being told later starts to matter.
        if count > 0 && !askedForNotices {
            askedForNotices = true
            notices.ask()
        }
        if count == 0 && active > 0 && waitingChoice != nil { offerWaitingChoice() }
        active = count
        NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil
        // A Mac that idles to sleep drops both providers in the middle of their
        // calls. Its screen may sleep, and so may the Mac itself while a review is
        // only held for memory or waits for an answer.
        guard activity?.working != (count > 0 ? working : nil) else { return }
        let earlier = activity
        activity = count == 0 ? nil : (working, ProcessInfo.processInfo.beginActivity(
            options: working ? .userInitiated : .userInitiatedAllowingIdleSystemSleep,
            reason: "A review is running"))
        if let earlier { ProcessInfo.processInfo.endActivity(earlier.token) }
    }

    private func serviceExited() {
        let interrupted = active > 0
        service = nil
        setActive(0)
        renewals.values.forEach { $0(nil) }
        renewals.removeAll()
        if stopping {
            NSApp.reply(toApplicationShouldTerminate: true)
            return
        }
        if reopening {
            reopening = false
            serviceURL = nil
            return openHistory()
        }
        if interrupted && !main.isInFront {
            notices.post(.stopped, "Quorum’s service stopped. Open Quorum to continue.", run: nil)
        }
        // One restart on its own; a second failure soon after waits for the person.
        if serviceURL != nil, let folder = openingFolder, lastRestart.map({ Date().timeIntervalSince($0) > 60 }) ?? true {
            lastRestart = Date()
            sayWhenReady = ("Quorum's service stopped and was restarted",
                            "Saved work is kept and nothing was sent again. "
                            + "A review that was running waits for you to resume it.")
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

    /// The service is fine but its page would not stay open.
    private func offerReload() {
        guard service != nil, !stopping, !reopening else { return }
        main.showStatus("This window stopped working", "Reviews are not affected and continue in the background.")
        main.onceShown { [weak self] in
            guard let self else { return }
            let alert = NSAlert()
            alert.messageText = "This window stopped working"
            alert.informativeText = "Reviews are not affected and continue in the background."
            alert.addButton(withTitle: "Reload")
            alert.ask(on: self.main.window) { [weak self] _ in self?.reloadPage() }
        }
    }

    private func reloadPage() {
        guard let url = serviceURL else { return }
        renew { [weak self] capability in
            guard let self, self.serviceURL == url else { return }
            if let capability { self.main.load(url: url, capability: capability) } else { self.offerReload() }
        }
    }

    // MARK: Application

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if active > 0 && !stopConfirmed && !stopping && !systemIsQuitting() {
            askBeforeStopping()
            return .terminateCancel
        }
        signIn.cancel()
        guard let service, !service.exited else { return .terminateNow }
        // Providers can take a while to stop, so say what the wait is for.
        if active > 0 { main.showStatus("Stopping the review…", "Saved stages are kept. Quorum closes in a moment.") }
        stopping = true
        service.stop()
        return .terminateLater
    }

    /// Whether this quit comes from logging out, restarting or shutting down.
    /// Only macOS's own quit event can say so. Choosing Quit sends none.
    private func systemIsQuitting() -> Bool {
        guard let event = NSAppleEventManager.shared().currentAppleEvent,
              event.eventID == AEEventID(kAEQuitApplication) else { return false }
        // Documented as a parameter, and sent as an attribute.
        let keyword = AEKeyword(kAEQuitReason)
        if let reason = event.attributeDescriptor(forKeyword: keyword) ?? event.paramDescriptor(forKeyword: keyword) {
            return [kAELogOut, kAEReallyLogOut, kAERestart, kAEShowRestartDialog, kAEShutDown, kAEShowShutdownDialog]
                .contains { reason.typeCodeValue == OSType($0) }
        }
        // No reason given, moments after the session was said to be ending.
        return powerOffAt.map { $0.timeIntervalSinceNow > -30 } ?? false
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
        alert.ask(on: main.window) { [weak self] response in
            guard let self else { return }
            if response == .alertSecondButtonReturn {
                self.stopConfirmed = true
                after(0.1) { NSApp.terminate(nil) }
            } else {
                self.main.hide()
            }
        }
    }

    @objc private func willPowerOff() {
        powerOffAt = Date()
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
            "windowInFront": main.isInFront,
            "fullScreen": main.window.styleMask.contains(.fullScreen),
            "servicePID": service.map { Int($0.processIdentifier) } ?? 0,
            "url": serviceURL?.absoluteString ?? "",
            "active": active,
            "notices": notices.recorded,
        ]
    }
    func automationOpenNotice(_ run: String?) { notices.opened?(run) }
    func automationCrashService() -> Bool { service?.crashWhileWriting() ?? false }
    func automationChooseGemini(_ path: String) { useGeminiRuntime(path) }
    func automationChooseHistory(_ folder: URL) {
        history.confirm(folder, in: main.window) { [weak self] in self?.useChosenHistory() }
    }
    /// The test that was driving this copy has gone, so nobody can answer.
    func automationAbandoned() {
        stopConfirmed = true
        NSApp.terminate(nil)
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
        history.pick(in: main.window) { [weak self] in self?.useChosenHistory() }
    }

    private func useChosenHistory() {
        apply("Quorum now uses the history you chose",
              "The earlier one is unchanged. You can return to it the same way.", "Switching history…")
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
            guard response == .OK, let path = panel.url?.path else { return }
            after(0.3) { self?.useGeminiRuntime(path) }
        }
    }

    private func useGeminiRuntime(_ path: String) {
        var settings = Settings.load(locations.support)
        settings.antigravityPath = path
        do {
            try settings.save(locations.support)
            apply("Quorum now uses the Gemini program you chose",
                  "Its version and signature are checked before each Council review.", "Switching the Gemini program…")
        } catch {
            tell("The choice could not be saved", error.localizedDescription)
        }
    }

    @objc private func showAbout() {
        NSApp.orderFrontStandardAboutPanel(options: [.version: buildCommit])
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(exportCurrent):
            return main.showsReview
        case #selector(newBrief), #selector(search), #selector(showGuide):
            return main.showsPage
        case #selector(chooseHistory), #selector(chooseGeminiRuntime), #selector(signInFromMenu(_:)):
            // Each begins with a dialog of its own, on this window.
            return main.window.attachedSheet == nil && !stopping && !reopening
        default:
            return true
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
        let services = NSMenuItem(title: "Services", action: nil, keyEquivalent: "")
        services.submenu = NSMenu(title: "Services")
        NSApp.servicesMenu = services.submenu
        submenu("Quorum", [
            item("About Quorum", #selector(showAbout), "", self),
            .separator(),
            signInItem("Codex", "codex"),
            signInItem("Claude", "claude"),
            signInItem("Gemini", "gemini"),
            item("Choose Gemini Runtime…", #selector(chooseGeminiRuntime), "", self),
            item("Choose History Folder…", #selector(chooseHistory), "", self),
            .separator(),
            services,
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
            item("Paste and Match Style", #selector(NSTextView.pasteAsPlainText(_:)), "v", nil, [.command, .option, .shift]),
            item("Delete", #selector(NSText.delete(_:))),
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
        // AppKit adds the open windows, and its own tiling commands, to this one.
        NSApp.windowsMenu = submenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
            .separator(),
            item("Show Quorum", #selector(showWindow), "1", self),
            .separator(),
            item("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))),
        ])
        NSApp.helpMenu = submenu("Help", [
            item("How Quorum Works", #selector(showGuide), "?", self),
        ])
        return bar
    }
}
