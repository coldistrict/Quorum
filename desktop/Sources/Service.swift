import CryptoKit
import AppKit

/// Where this copy of the app keeps its own files. Overrides exist so tests can
/// run against throwaway folders without touching the person's history.
struct Locations {
    let support: URL
    let stateOverride: URL?
    /// Where Duet keeps its history, offered once for adoption.
    let duetHistory: URL?
    let simulate: Bool
    /// True when a test has redirected any storage.
    let isolated: Bool

    static func current(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> Locations {
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let support = environment["QUORUM_SUPPORT_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? folder.appendingPathComponent("Quorum", isDirectory: true)
        let state = environment["QUORUM_STATE_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        #if AUTOMATION
        // The test copy never looks for real history, only for a fixture.
        let duet = environment["QUORUM_DUET_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        #else
        let duet: URL? = folder.appendingPathComponent("Collaboration", isDirectory: true)
        #endif
        let isolated = environment["QUORUM_SUPPORT_DIR"] != nil || environment["QUORUM_STATE_DIR"] != nil
        // An isolated run of the released app leaves Duet's history alone too.
        return Locations(support: support, stateOverride: state, duetHistory: isolated && state != nil ? nil : duet,
                         simulate: environment["QUORUM_SIMULATE"] == "1", isolated: isolated)
    }
}

/// Runs on the main thread in every run loop mode. The main dispatch queue is
/// not serviced while AppKit waits to quit from inside a queued block, and
/// these callbacks are what let it finish quitting.
func onMain(_ work: @escaping () -> Void) {
    CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue, work)
    CFRunLoopWakeUp(CFRunLoopGetMain())
}

func after(_ seconds: TimeInterval, _ work: @escaping () -> Void) {
    RunLoop.main.add(Timer(timeInterval: seconds, repeats: false) { _ in work() }, forMode: .common)
}

extension NSAlert {
    /// Asks on a window, after any dialog already there. AppKit would otherwise
    /// refuse to quit while a question is open, without a word, and so block a
    /// log-out as well.
    func ask(on window: NSWindow, answer: ((NSApplication.ModalResponse) -> Void)? = nil) {
        self.window.preventsApplicationTerminationWhenModal = false
        beginSheetModal(for: window, completionHandler: answer)
    }
}

/// The few choices the app itself remembers.
struct Settings: Codable {
    /// The Gemini runtime the person picked, if not the one beside the app.
    var antigravityPath: String?
    /// The history folder the person agreed to open.
    var historyPath: String?
    /// Set when the person chose not to open Duet's history.
    var startedEmpty: Bool?
    /// The page size chosen from the View menu.
    var zoom: Double?

    private static func file(_ support: URL) -> URL { support.appendingPathComponent("settings.json") }

    static func load(_ support: URL) -> Settings {
        guard let data = try? Data(contentsOf: file(support)),
              let settings = try? JSONDecoder().decode(Settings.self, from: data) else { return Settings() }
        return settings
    }

    func save(_ support: URL) throws {
        // The first choice can come before the service has created this folder.
        try FileManager.default.createDirectory(
            at: support, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try JSONEncoder().encode(self).write(to: Settings.file(support), options: .atomic)
    }

    /// The service checks version, hash and signing team before any use.
    func geminiRuntime(_ support: URL) -> String? {
        let installed = support.appendingPathComponent("runtime/antigravity/agy").path
        return [antigravityPath, installed].compactMap { $0 }.first { FileManager.default.fileExists(atPath: $0) }
    }
}

enum ServiceError: Error {
    case runtimeChanged
    case cannotStart(String)

    var message: String {
        switch self {
        case .runtimeChanged:
            return "Part of this app has changed since it was built. Rebuild or reinstall Quorum. Your history has not been touched."
        case .cannotStart(let reason):
            return reason
        }
    }
}

/// Runs the bundled Node service and speaks its line protocol. Callbacks arrive
/// on the main queue. The child gets a small environment so that nothing from a
/// shell profile can reroute a provider to paid API access.
final class Service {
    var onMessage: (([String: Any]) -> Void)?
    var onExit: (() -> Void)?
    var onFailure: ((ServiceError) -> Void)?

    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var log: FileHandle?
    private var buffer = Data()
    private(set) var exited = false
    /// Set once this service's end is wanted or explained.
    private var ending = false

    var processIdentifier: Int32 { process.isRunning ? process.processIdentifier : 0 }

    init() {
        // The service can die between any check and a write to it. That has to
        // be an error here, not a signal that ends the app. Set on this pipe
        // alone, because children would inherit a process-wide setting.
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
    }

    static func environment(_ source: [String: String] = ProcessInfo.processInfo.environment) -> [String: String] {
        var result = [
            "HOME": NSHomeDirectory(),
            "USER": NSUserName(),
            "LOGNAME": NSUserName(),
            "TMPDIR": NSTemporaryDirectory(),
            "LANG": source["LANG"] ?? "en_US.UTF-8",
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "SHELL": "/bin/zsh",
        ]
        #if AUTOMATION
        // The test copy runs with a throwaway home so real sign-ins stay unread.
        if let home = source["HOME"] { result["HOME"] = home }
        #endif
        return result
    }

    private static func digest(of url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hash = SHA256()
        while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty { hash.update(data: chunk) }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// Checks the bundled runtime, starts it and sends `first`. The check reads
    /// 100 MB, so it happens away from the main thread, before anything runs.
    func start(resources: URL, locations: Locations, first: [String: Any]) {
        let node = resources.appendingPathComponent("runtime/node")
        let app = resources.appendingPathComponent("app")
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let pins = (try? Data(contentsOf: app.appendingPathComponent("pin-manifest.json")))
                .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let expected = (pins?["desktopNode"] as? [String: Any])?["sha256"] as? String
            let genuine = expected != nil && (try? Service.digest(of: node)) == expected
            onMain {
                // Stopped while it was being checked: it never ran.
                guard let self, !self.exited else { return }
                do {
                    guard genuine else { throw ServiceError.runtimeChanged }
                    try self.run(node, app, locations)
                    self.send(first)
                } catch {
                    self.exited = true
                    self.onFailure?(error as? ServiceError ?? .cannotStart(error.localizedDescription))
                }
            }
        }
    }

    private func run(_ node: URL, _ app: URL, _ locations: Locations) throws {
        let log = try ServiceLog.open(in: locations.support.appendingPathComponent("logs", isDirectory: true))
        self.log = log
        process.executableURL = node
        // Its storage is Node's own SQLite, which announces itself at every start.
        process.arguments = ["--disable-warning=ExperimentalWarning",
                             app.appendingPathComponent("packages/service/src/desktop-entry.js").path]
        #if AUTOMATION
        // A packaged check may add stand-in provider processes of its own.
        if let preload = ProcessInfo.processInfo.environment["QUORUM_SERVICE_PRELOAD"] {
            process.arguments = ["--import", URL(fileURLWithPath: preload).absoluteString] + process.arguments!
        }
        #endif
        process.environment = Service.environment()
        process.currentDirectoryURL = locations.support
        process.standardInput = input
        process.standardOutput = output
        process.standardError = log

        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            onMain { self?.receive(data) }
        }
        process.terminationHandler = { [weak self] process in
            let signalled = process.terminationReason == .uncaughtSignal
            let how = (signalled ? "signal " : "code ") + String(process.terminationStatus)
            // Let the last lines be delivered before reporting the exit.
            onMain {
                after(0.1) {
                    guard let self else { return }
                    self.exited = true
                    if !self.ending {
                        ServiceLog.note("The service ended unexpectedly (\(how)). Quorum build \(buildCommit).", to: self.log)
                    }
                    self.onExit?()
                }
            }
        }
        try process.run()
    }

    private func receive(_ data: Data) {
        buffer.append(data)
        while let end = buffer.firstIndex(of: 0x0A) {
            let line = buffer.subdata(in: buffer.startIndex..<end)
            buffer.removeSubrange(buffer.startIndex...end)
            if let message = try? JSONSerialization.jsonObject(with: line) as? [String: Any] {
                // It explains itself, then ends.
                if message["type"] as? String == "blocked" { ending = true }
                onMessage?(message)
            }
        }
    }

    func send(_ message: [String: Any]) {
        guard !exited, process.isRunning,
              var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(0x0A)
        try? input.fileHandleForWriting.write(contentsOf: data)
    }

    /// Asks the service to end its providers and itself. After 25 seconds it is
    /// ended anyway. `onExit` follows either way.
    func stop() {
        guard !exited, !ending else { return }
        ending = true
        guard process.isRunning else {
            // Still being checked, or its exit is already on the way.
            if process.executableURL == nil {
                exited = true
                onMain { self.onExit?() }
            }
            return
        }
        send(["type": "stop"])
        after(25) { [weak self] in self?.kill() }
    }

    private func kill() {
        if process.isRunning { Foundation.kill(process.processIdentifier, SIGKILL) }
    }

    #if AUTOMATION
    /// Ends the service and goes on writing to it, as the app does when it has
    /// something to say in the moment before macOS reports the exit.
    func crashWhileWriting() -> Bool {
        guard process.isRunning else { return false }
        Foundation.kill(process.processIdentifier, SIGKILL)
        var writes = 0
        while process.isRunning && writes < 200_000 {
            send(["type": "noop"])
            writes += 1
        }
        return true
    }
    #endif
}

/// The commit this copy was built from, as the build recorded it.
let buildCommit = Bundle.main.object(forInfoDictionaryKey: "QuorumCommit") as? String ?? "unknown"
