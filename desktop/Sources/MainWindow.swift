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
    private var origin: URL?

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
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    func load(url: URL, capability: String) {
        origin = url
        var target = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        target.path = "/"
        target.fragment = capability
        webView.load(URLRequest(url: target.url!))
    }

    func showStatus(_ title: String, _ detail: String) {
        origin = nil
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
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('quorum-command', {detail: '\(name)'}))")
    }

    func matchesOrigin(_ url: URL) -> Bool {
        guard let origin else { return false }
        return url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port
    }

    // MARK: Window

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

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
        // The page's session is gone with its process. Ask for a new one.
        guard let origin else { return }
        renewSession? { [weak self] capability in
            if let capability { self?.load(url: origin, capability: capability) }
        }
    }

    // Popups are never created. A link the person clicked may go to the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.navigationType == .linkActivated, let url = action.request.url {
            if matchesOrigin(url) { webView.load(action.request) } else { offerExternal(url) }
        }
        return nil
    }

    private func offerExternal(_ url: URL) {
        guard url.scheme == "https" || url.scheme == "http",
              url.host != "127.0.0.1", url.host != "localhost" else { return }
        let alert = NSAlert()
        alert.messageText = "Open this link in your browser?"
        alert.informativeText = String(url.absoluteString.prefix(600))
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Open")
        alert.beginSheetModal(for: window) { response in
            if response == .alertSecondButtonReturn { NSWorkspace.shared.open(url) }
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertSecondButtonReturn) }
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
