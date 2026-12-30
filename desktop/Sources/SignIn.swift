import AppKit

/// Runs a provider's own sign-in command. The command opens the default browser
/// and stores the credential where it always does. Quorum never sees it, and
/// keeps none of the command's output, which can contain one-time links.
final class SignIn {
    struct Provider {
        let name: String
        let program: String?
        let arguments: [String]
        var environment: [String: String] = [:]
    }

    static func provider(_ id: String, resources: URL, support: URL) -> Provider? {
        let pins = (try? Data(contentsOf: resources.appendingPathComponent("app/pin-manifest.json")))
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        var result: Provider
        switch id {
        case "codex":
            result = Provider(name: "Codex", program: (pins?["codex"] as? [String: Any])?["binary"] as? String,
                              arguments: ["login"])
        case "claude":
            let cli = resources.appendingPathComponent(
                "app/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude")
            // Subscription sign-in only. The Console option bills API usage.
            result = Provider(name: "Claude", program: cli.path, arguments: ["auth", "login", "--claudeai"])
        case "gemini":
            result = Provider(name: "Gemini", program: Settings.load(support).geminiRuntime(support),
                              arguments: ["login"],
                              // Otherwise it replaces itself with a version that Quorum does not accept.
                              environment: ["AGY_CLI_DISABLE_AUTO_UPDATE": "true"])
        default:
            return nil
        }
        #if AUTOMATION
        // Tests stand in a harmless script for the provider's program.
        if let fake = ProcessInfo.processInfo.environment["QUORUM_LOGIN_PROGRAM"] {
            result = Provider(name: result.name, program: fake, arguments: result.arguments,
                              environment: result.environment)
        }
        #endif
        return result
    }

    private var process: Process?

    func begin(_ provider: Provider, in window: NSWindow) {
        guard process == nil, window.attachedSheet == nil else { return NSSound.beep() }
        let consent = NSAlert()
        consent.messageText = "Sign in to \(provider.name)?"
        consent.informativeText =
            "Quorum runs \(provider.name)’s own sign-in, which opens your browser. Use your subscription account. "
            + "This changes the sign-in that \(provider.name) uses elsewhere on this Mac."
        consent.addButton(withTitle: "Cancel")
        consent.addButton(withTitle: "Continue")
        consent.ask(on: window) { [weak self] response in
            guard response == .alertSecondButtonReturn else { return }
            // Let the first sheet leave before the next one appears.
            after(0.3) { self?.run(provider, in: window) }
        }
    }

    private func run(_ provider: Provider, in window: NSWindow) {
        guard let program = provider.program, FileManager.default.isExecutableFile(atPath: program) else {
            return report("\(provider.name) is not installed",
                          "Quorum could not find \(provider.name)’s program on this Mac.", in: window)
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: program)
        process.arguments = provider.arguments
        process.environment = Service.environment().merging(provider.environment) { $1 }
        process.currentDirectoryURL = URL(fileURLWithPath: NSTemporaryDirectory())
        let input = Pipe()
        process.standardInput = input
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice

        let waiting = NSAlert()
        waiting.messageText = "Finish signing in to \(provider.name) in your browser"
        waiting.informativeText = "This window updates when \(provider.name) reports that it is done."
        waiting.addButton(withTitle: "Cancel Sign-In")
        var cancelled = false

        process.terminationHandler = { [weak self] process in
            let status = process.terminationStatus
            onMain {
                self?.process = nil
                if window.attachedSheet === waiting.window { window.endSheet(waiting.window) }
                if cancelled { return }
                after(0.3) {
                    if status == 0 {
                        self?.report("\(provider.name) reports it is signed in",
                                     "Press Retry on the review to check your subscription.", in: window)
                    } else {
                        let command = (provider.environment.map { "\($0)=\($1)" } + ([program] + provider.arguments)
                            .map { "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'" })
                            .joined(separator: " ")
                        self?.report("\(provider.name) did not finish signing in",
                                     "Nothing was changed by Quorum. You can run its sign-in yourself:\n\n\(command)",
                                     in: window)
                    }
                }
            }
        }
        do {
            try process.run()
        } catch {
            return report("\(provider.name)’s sign-in could not start", error.localizedDescription, in: window)
        }
        self.process = process
        waiting.ask(on: window) { [weak self] response in
            guard response == .alertFirstButtonReturn else { return }
            cancelled = true
            self?.cancel()
        }
    }

    private func report(_ title: String, _ detail: String, in window: NSWindow) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.ask(on: window)
    }

    /// Also called on quit, so no sign-in command is left waiting.
    func cancel() {
        guard let process, process.isRunning else { return }
        process.terminate()
        after(3) { if process.isRunning { kill(process.processIdentifier, SIGKILL) } }
    }
}
