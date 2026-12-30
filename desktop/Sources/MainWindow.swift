import AppKit
import WebKit

/// The one window. It will only ever show the origin the service announced, and
/// keeps cookies and storage in memory so no session outlives the app.
final class MainWindow: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate,
    WKScriptMessageHandlerWithReply
{
    let window: NSWindow
    let webView: WKWebView
    var startSignIn: ((String) -> Void)?
    /// Asks the service to replace this window's session.
    var renewSession: ((@escaping (String?) -> Void) -> Void)?
    /// The page is gone and could not be brought back without help.
    var pageLost: (() -> Void)?
    var cameToFront: (() -> Void)?
    private var origin: URL?
    /// What the window says while it shows no page.
    private var status = ("", "")
    private var pageEnded: [Date] = []
    /// The review a notice asked for, until the page shows it.
    private var requestedRun: String?
    private var hideAfterFullScreen = false
    private var whenShown: [() -> Void] = []

    override init() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1180, height: 820), configuration: configuration)
        window = NSWindow(
            contentRect: webView.frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        super.init()
        webView.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "quorum")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsMagnification = true
        window.title = "Quorum"
        window.minSize = NSSize(width: 720, height: 520)
        window.contentView = webView
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("QuorumMain")
    }

    func show() {
        hideAfterFullScreen = false
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        let waiting = whenShown
        whenShown = []
        waiting.forEach { $0() }
    }

    /// A window in full screen has a Space of its own, which stays behind, empty
    /// and black, unless the window leaves it first.
    func hide() {
        if window.styleMask.contains(.fullScreen) {
            hideAfterFullScreen = true
            window.toggleFullScreen(nil)
        } else {
            window.orderOut(nil)
        }
    }

    /// Runs now, or when the window is next opened if it is closed.
    func onceShown(_ work: @escaping () -> Void) {
        if window.isVisible || window.isMiniaturized { work() } else { whenShown.append(work) }
    }

    /// Whether the person can be looking at this window, or at a dialog on it.
    /// Behind a locked or sleeping screen it stays key, but is not drawn.
    var isInFront: Bool {
        NSApp.isActive && window.isVisible && window.occlusionState.contains(.visible)
            && (window.isKeyWindow || window.attachedSheet?.isKeyWindow == true)
    }

    var showsPage: Bool { origin != nil }

    /// The page keeps the open review in its address.
    var showsReview: Bool {
        guard showsPage, let url = webView.url else { return false }
        return URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?.contains { $0.name == "run" } ?? false
    }

    func load(url: URL, capability: String) {
        origin = url
        var target = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        target.path = "/"
        if let run = requestedRun { target.queryItems = [URLQueryItem(name: "run", value: run)] }
        requestedRun = nil
        target.fragment = capability
        webView.load(URLRequest(url: target.url!))
    }

    func showStatus(_ title: String, _ detail: String) {
        origin = nil
        status = (title, detail)
        func escape(_ value: String) -> String {
            value.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
        }
        webView.loadHTMLString(
            """
            <!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">
            <body style="font: 15px -apple-system; margin: 18% auto; max-width: 30em; text-align: center">
            <h1 style="font-size: 20px">\(escape(title))</h1><p>\(escape(detail))</p></body>
            """, baseURL: nil)
    }

    /// Tells the page about a menu command or a wake from sleep.
    func dispatch(_ name: String) {
        guard showsPage else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('quorum-command', {detail: '\(name)'}))")
    }

    /// Opens one review. The page cancels the event to say that it has. A page
    /// that does not is loaded again on that review, with its draft as saved.
    func open(run: String) {
        requestedRun = run
        // Loading the page, or finishing to, comes back to it.
        guard showsPage, !webView.isLoading else { return }
        webView.callAsyncJavaScript(
            "return !window.dispatchEvent(new CustomEvent('quorum-open-run', {detail: {runId}, cancelable: true}))",
            arguments: ["runId": run], in: nil, in: .page
        ) { [weak self] result in
            guard let self, self.requestedRun == run else { return }
            if case .success(let opened) = result, opened as? Bool == true { self.requestedRun = nil } else { self.reload() }
        }
    }

    func matchesOrigin(_ url: URL) -> Bool {
        guard let origin else { return false }
        return url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port
    }

    // MARK: Window

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hide()
        return false
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        if hideAfterFullScreen { window.orderOut(nil) }
        hideAfterFullScreen = false
    }

    func windowDidBecomeKey(_ notification: Notification) { if isInFront { cameToFront?() } }
    // Unlocking the screen, or uncovering a window that was key all along.
    func windowDidChangeOcclusionState(_ notification: Notification) { if isInFront { cameToFront?() } }

    // MARK: Navigation

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if origin == nil && url.absoluteString == "about:blank" { return decisionHandler(.allow) }
        // A new-window link to the app's own origin continues to the popup rule below.
        let inWindow = action.targetFrame?.isMainFrame == true || action.targetFrame == nil
        if matchesOrigin(url) && inWindow { return decisionHandler(.allow) }
        decisionHandler(.cancel)
        // Cancelling here also stops the popup rule, so new-window links are offered here.
        if action.navigationType == .linkActivated { offerExternal(url) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // One that keeps ending would only be started over and over.
        pageEnded = pageEnded.filter { $0.timeIntervalSinceNow > -60 } + [Date()]
        let again = pageEnded.count <= 3
        if showsPage {
            if again { reload() } else { pageLost?() }
        } else if again {
            showStatus(status.0, status.1)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let run = requestedRun { open(run: run) }
    }

    /// The page's session is gone with its process, so this asks for a new one.
    func reload() {
        guard let origin else { return }
        renewSession? { [weak self] capability in
            // The service may have been replaced while it was asked.
            guard let self, self.origin == origin else { return }
            if let capability { self.load(url: origin, capability: capability) } else { self.pageLost?() }
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // Refusing to leave the page counts as a failure too, but nothing is lost.
        let failure = error as NSError
        guard showsPage, failure.code != NSURLErrorCancelled, failure.domain != WKErrorDomain,
              failure.domain != "WebKitErrorDomain" else { return }
        pageLost?()
    }

    // Popups are never created. A link the person clicked may go to the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.navigationType == .linkActivated, let url = action.request.url {
            if matchesOrigin(url) { webView.load(action.request) } else { offerExternal(url) }
        }
        return nil
    }

    /// A page has no file chooser of its own. It reads the file it is given.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.message = "Choose a text file. Quorum reads it and leaves it unchanged."
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    private func offerExternal(_ url: URL) {
        guard url.scheme == "https" || url.scheme == "http",
              url.host != "127.0.0.1", url.host != "localhost" else { return }
        let alert = NSAlert()
        alert.messageText = "Open this link in your browser?"
        alert.informativeText = String(url.absoluteString.prefix(600))
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Open")
        alert.ask(on: window) { response in
            if response == .alertSecondButtonReturn { NSWorkspace.shared.open(url) }
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "OK")
        alert.ask(on: window) { completionHandler($0 == .alertSecondButtonReturn) }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    // MARK: Page messages

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let security = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, let origin, security.host == origin.host,
              security.port == origin.port ?? 0 else { return replyHandler(nil, "ORIGIN_REJECTED") }
        guard let body = message.body as? [String: Any] else { return replyHandler(nil, "UNSUPPORTED") }
        if body["type"] as? String == "signin", let provider = body["provider"] as? String, let startSignIn {
            // The app asks the person before anything runs.
            startSignIn(provider)
            return replyHandler(true, nil)
        }
        guard body["type"] as? String == "renew", let renewSession else { return replyHandler(nil, "UNSUPPORTED") }
        renewSession { capability in
            if let capability { replyHandler(["capability": capability], nil) }
            else { replyHandler(nil, "RENEWAL_UNAVAILABLE") }
        }
    }
}
