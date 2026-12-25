#if AUTOMATION
import AppKit
import WebKit

/// Compiled only into the test copy of the app, which has its own bundle
/// identifier. A test drives the real window over the app's stdin and stdout.
/// The shipped app contains none of this.
final class Automation {
    private let window: MainWindow
    private unowned let delegate: AppDelegate
    private var buffer = Data()

    init(window: MainWindow, delegate: AppDelegate) {
        self.window = window
        self.delegate = delegate
        // A test can end at any moment. That must not look like a crash here.
        _ = fcntl(STDOUT_FILENO, F_SETNOSIGPIPE, 1)
        var info = stat()
        fstat(STDIN_FILENO, &info)
        let driven = [S_IFIFO, S_IFSOCK].contains(info.st_mode & S_IFMT)
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                // Nobody is left to quit it, or to answer what it asks.
                if driven { onMain { self?.delegate.automationAbandoned() } }
                return
            }
            onMain { self?.receive(data) }
        }
    }

    /// WebKit's helpers belong to launchd, so only WebKit can say which are ours.
    private func webProcesses() -> [String: Int] {
        func pid(_ object: NSObject, _ name: String) -> Int {
            object.responds(to: NSSelectorFromString(name)) ? object.value(forKey: name) as? Int ?? 0 : 0
        }
        return ["page": pid(window.webView, "_webProcessIdentifier"), "gpu": pid(window.webView, "_gpuProcessIdentifier"),
                "network": pid(window.webView.configuration.websiteDataStore, "_networkProcessIdentifier")]
    }

    private func views<View: NSView>(of type: View.Type, in window: NSWindow?) -> [View] {
        var found: [View] = []
        func walk(_ view: NSView) {
            if let match = view as? View { found.append(match) }
            view.subviews.forEach(walk)
        }
        if let content = window?.contentView { walk(content) }
        return found
    }

    func observe(_ message: [String: Any]) {
        // Credentials are not repeated, even to tests.
        var copy = message
        copy.removeValue(forKey: "capability")
        reply(["event": copy])
    }

    private func reply(_ value: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: value) else { return }
        data.append(0x0A)
        try? FileHandle.standardOutput.write(contentsOf: data)
    }

    private func receive(_ data: Data) {
        buffer.append(data)
        while let end = buffer.firstIndex(of: 0x0A) {
            let line = buffer.subdata(in: buffer.startIndex..<end)
            buffer.removeSubrange(buffer.startIndex...end)
            if let message = try? JSONSerialization.jsonObject(with: line) as? [String: Any] { run(message) }
        }
    }

    private func run(_ message: [String: Any]) {
        let id = message["id"] as? Int ?? 0
        switch message["cmd"] as? String {
        case "eval":
            window.webView.callAsyncJavaScript(
                message["js"] as? String ?? "", arguments: [:], in: nil, in: .page
            ) { [weak self] result in
                switch result {
                case .success(let value):
                    self?.reply(["id": id, "result": value is NSNull ? NSNull() : value])
                case .failure(let error):
                    let detail = (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String
                    self?.reply(["id": id, "error": detail ?? error.localizedDescription])
                }
            }
        case "snapshot":
            window.webView.takeSnapshot(with: nil) { [weak self] image, error in
                guard let image, let tiff = image.tiffRepresentation,
                      let bitmap = NSBitmapImageRep(data: tiff),
                      let png = bitmap.representation(using: .png, properties: [:]),
                      let path = message["path"] as? String,
                      (try? png.write(to: URL(fileURLWithPath: path))) != nil
                else { self?.reply(["id": id, "error": error?.localizedDescription ?? "snapshot failed"]); return }
                self?.reply(["id": id, "result": path])
            }
        case "resize":
            window.window.setContentSize(NSSize(
                width: message["width"] as? Double ?? 1180, height: message["height"] as? Double ?? 820))
            reply(["id": id, "result": true])
        case "sheet":
            // What a dialog attached to the window says, and its buttons.
            let sheet = window.window.attachedSheet
            reply(["id": id, "result": [
                "open": sheet != nil,
                "text": views(of: NSTextField.self, in: sheet).map(\.stringValue).filter { !$0.isEmpty },
                "buttons": views(of: NSButton.self, in: sheet).filter { !$0.isHidden }.map(\.title),
            ] as [String: Any]])
        case "press":
            let title = message["button"] as? String ?? ""
            let button = views(of: NSButton.self, in: window.window.attachedSheet).first { $0.title == title }
            reply(["id": id, "result": button != nil])
            button?.performClick(nil)
        case "signin":
            delegate.automationSignIn(message["provider"] as? String ?? "")
            reply(["id": id, "result": true])
        case "load":
            // Point the window at a test's own service on this machine.
            if let url = (message["url"] as? String).flatMap(URL.init(string:)), url.host == "127.0.0.1" {
                window.load(url: url, capability: message["capability"] as? String ?? "")
            }
            reply(["id": id, "result": true])
        case "system":
            // Stand-ins for notices only macOS can send.
            let name = message["notice"] as? String == "power-off"
                ? NSWorkspace.willPowerOffNotification : NSWorkspace.didWakeNotification
            NSWorkspace.shared.notificationCenter.post(name: name, object: NSWorkspace.shared)
            reply(["id": id, "result": true])
        case "state":
            var state = delegate.automationState
            state["processes"] = webProcesses()
            state["windowUncovered"] = window.window.occlusionState.contains(.visible)
            reply(["id": id, "result": state])
        case "menu":
            // Chooses a menu item as a click would, by "Menu/Item" title.
            let path = (message["item"] as? String ?? "").split(separator: "/").map(String.init)
            let menu = path.count == 2 ? NSApp.mainMenu?.items.first { $0.submenu?.title == path[0] }?.submenu : nil
            menu?.update()
            let item = menu?.item(withTitle: path.last ?? "")
            let index = menu.map { $0.indexOfItem(withTitle: path[1]) } ?? -1
            // A person cannot choose one that is dimmed, and may only look.
            let enabled = item?.isEnabled == true
            if enabled && message["look"] == nil { menu?.performActionForItem(at: index) }
            reply(["id": id, "result": item == nil ? NSNull()
                : ["enabled": enabled, "zoom": Double(window.webView.pageZoom)] as [String: Any]])
        case "close-window":
            window.window.performClose(nil)
            reply(["id": id, "result": true])
        case "reopen":
            delegate.automationReopen()
            reply(["id": id, "result": true])
        case "quit":
            reply(["id": id, "result": true])
            guard let reason = message["event"] as? String else { return NSApp.terminate(nil) }
            // As macOS asks: by an event, which says why when the session ends.
            let event = NSAppleEventDescriptor.appleEvent(
                withEventClass: AEEventClass(kCoreEventClass), eventID: AEEventID(kAEQuitApplication),
                targetDescriptor: .currentProcess(), returnID: AEReturnID(kAutoGenerateReturnID),
                transactionID: AETransactionID(kAnyTransactionID))
            if reason == "log-out" {
                event.setAttribute(NSAppleEventDescriptor(enumCode: OSType(kAEReallyLogOut)), forKeyword: AEKeyword(kAEQuitReason))
            }
            _ = try? event.sendEvent(options: .noReply, timeout: 1)
        case "notice":
            // Clicks a notice about a review.
            delegate.automationOpenNotice(message["runId"] as? String)
            reply(["id": id, "result": true])
        case "crash-service":
            reply(["id": id, "result": delegate.automationCrashService()])
        case "choose-history":
            reply(["id": id, "result": true])
            delegate.automationChooseHistory(URL(fileURLWithPath: message["path"] as? String ?? "", isDirectory: true))
        case "choose-gemini":
            reply(["id": id, "result": true])
            delegate.automationChooseGemini(message["path"] as? String ?? "")
        case "float":
            // Keeps the window drawn, whatever else is open on this Mac.
            window.window.level = .floating
            window.show()
            reply(["id": id, "result": true])
        case "full-screen":
            window.window.toggleFullScreen(nil)
            reply(["id": id, "result": true])
        default:
            reply(["id": id, "error": "unknown command"])
        }
    }
}
#endif
