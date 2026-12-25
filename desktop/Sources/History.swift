import AppKit

/// Which history folder Quorum opens, and the questions asked before it does.
/// Guarding, backup and upgrade happen in the service; nothing here reads the
/// history itself.
final class History {
    enum Choice {
        case folder(URL)
        /// The person's chosen folder is no longer there.
        case missing(String)
    }

    private let locations: Locations
    /// Set for one launch when the usual history could not be opened.
    var emptyForNow = false
    /// The choices from before the person picked another folder, until that one
    /// has opened.
    private(set) var before: Settings?

    init(_ locations: Locations) {
        self.locations = locations
    }

    var emptyStorage: URL { locations.support.appendingPathComponent("history", isDirectory: true) }

    func choose(in window: NSWindow, done: @escaping (Choice) -> Void) {
        if let folder = locations.stateOverride { return done(.folder(folder)) }
        if emptyForNow { return done(.folder(emptyStorage)) }
        var settings = Settings.load(locations.support)
        if let path = settings.historyPath {
            return done(FileManager.default.fileExists(atPath: path)
                ? .folder(URL(fileURLWithPath: path, isDirectory: true)) : .missing(path))
        }
        guard settings.startedEmpty != true, let duet = locations.duetHistory,
              FileManager.default.fileExists(atPath: duet.appendingPathComponent("collab.sqlite").path)
        else { return done(.folder(emptyStorage)) }

        let alert = NSAlert()
        alert.messageText = "Open your Duet history in Quorum?"
        alert.informativeText =
            "Quorum found it at:\n\(duet.path)\n\nQuit Duet first. Quorum makes a verified backup, "
            + "then opens the history where it is. Afterwards Duet runs with the same "
            + "subscription-only, read-only limits."
        alert.addButton(withTitle: "Back Up and Open")
        alert.addButton(withTitle: "Start Empty")
        alert.addButton(withTitle: "Quit")
        alert.beginSheetModal(for: window) { [locations, emptyStorage] response in
            if response == .alertThirdButtonReturn { return NSApp.terminate(nil) }
            if response == .alertFirstButtonReturn {
                settings.historyPath = duet.path
            } else {
                settings.startedEmpty = true
            }
            // If it cannot be remembered, the question is simply asked again.
            try? settings.save(locations.support)
            let folder = response == .alertFirstButtonReturn ? duet : emptyStorage
            after(0.3) { done(.folder(folder)) }
        }
    }

    /// Lets the person point Quorum at a history kept somewhere else.
    func pick(in window: NSWindow, chosen: @escaping () -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.showsHiddenFiles = true
        panel.prompt = "Choose"
        panel.message = "Choose a Duet or Quorum history folder."
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let folder = panel.url else { return }
            after(0.3) { self?.confirm(folder, in: window, chosen: chosen) }
        }
    }

    func confirm(_ folder: URL, in window: NSWindow, chosen: @escaping () -> Void) {
        let confirm = NSAlert()
        let existing = FileManager.default.fileExists(atPath: folder.appendingPathComponent("collab.sqlite").path)
        confirm.messageText = existing ? "Use this history?" : "Start a new history here?"
        confirm.informativeText = folder.path
            + (existing ? "\n\nQuorum backs it up before first use." : "\n\nThis folder has no history yet.")
        confirm.addButton(withTitle: "Cancel")
        confirm.addButton(withTitle: "Use This Folder")
        confirm.beginSheetModal(for: window) { [weak self, locations] response in
            guard response == .alertSecondButtonReturn else { return }
            var settings = Settings.load(locations.support)
            let earlier = settings
            settings.historyPath = folder.path
            do {
                try settings.save(locations.support)
                self?.before = self?.before ?? earlier
                self?.emptyForNow = false
                after(0.3, chosen)
            } catch {
                let failed = NSAlert()
                failed.messageText = "The choice could not be saved"
                failed.informativeText = error.localizedDescription
                failed.beginSheetModal(for: window)
            }
        }
    }

    /// The chosen folder opened, so there is nothing to go back to.
    func opened() { before = nil }

    /// Returns to the history used before a folder that would not open.
    func goBack() {
        guard let before else { return }
        var settings = Settings.load(locations.support)
        settings.historyPath = before.historyPath
        settings.startedEmpty = before.startedEmpty
        try? settings.save(locations.support)
        self.before = nil
    }
}
