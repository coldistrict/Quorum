import Foundation

/// What the service prints, which is mostly nothing unless something went wrong.
/// A start keeps the logs before it, because the one that explains a crash is
/// the one from before the restart.
enum ServiceLog {
    /// `service.log` and this many older ones, `service.1.log` being the latest.
    static let older = 5
    /// The service limits itself to 2 MB. Larger ones come from older versions.
    private static let limit: UInt64 = 4 << 20

    static func open(in folder: URL) throws -> FileHandle {
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let current = folder.appendingPathComponent("service.log")
        // An empty log says nothing, so ordinary starts push no evidence out.
        if size(current) > 0 { keep(current, in: folder) }
        // Appending, since the app and the service both write to it.
        let descriptor = Darwin.open(current.path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    }

    /// Adds a line of the app's own. A killed service cannot say how it ended.
    static func note(_ text: String, to log: FileHandle?) {
        let line = "\(ISO8601DateFormatter().string(from: Date())) \(text)\n"
        try? log?.write(contentsOf: Data(line.utf8))
    }

    private static func size(_ file: URL) -> UInt64 {
        ((try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? UInt64) ?? 0
    }

    private static func keep(_ current: URL, in folder: URL) {
        let files = FileManager.default
        func old(_ number: Int) -> URL { folder.appendingPathComponent("service.\(number).log") }
        if size(current) > limit, let reader = try? FileHandle(forReadingFrom: current) {
            // How it ended is at the end.
            try? reader.seek(toOffset: size(current) - limit / 4)
            let tail = (try? reader.readToEnd()) ?? Data()
            try? reader.close()
            try? tail.write(to: current)
        }
        try? files.removeItem(at: old(older))
        for number in stride(from: older - 1, through: 1, by: -1) {
            try? files.moveItem(at: old(number), to: old(number + 1))
        }
        try? files.moveItem(at: current, to: old(1))
        try? files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: old(1).path)
    }
}
