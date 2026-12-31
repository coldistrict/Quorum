import AppKit
import UserNotifications

/// Tells someone who is elsewhere that a review finished, needs them or stopped.
/// Refusing permission changes nothing else: the review is in history as usual.
final class Notices: NSObject {
    enum Kind: String {
        case finished, stopped, waiting
        case needsInput = "needs_input"

        var headline: String {
            switch self {
            case .finished: return "Review finished"
            case .needsInput: return "Review needs your input"
            case .waiting: return "Review still working · Check progress"
            case .stopped: return "Review stopped"
            }
        }
    }

    /// The person clicked a notice, about this review if it named one.
    var opened: ((String?) -> Void)?

    #if AUTOMATION
    /// The test copy writes down what it would have done and never asks macOS.
    private(set) var recorded: [[String: Any]] = []

    func listen() {}
    func ask() { recorded.append(["asked": true]) }
    func post(_ kind: Kind, _ title: String, run: String?) {
        recorded.append(["headline": kind.headline, "title": title, "runId": run ?? ""])
    }
    func clear() { recorded.append(["cleared": true]) }
    #else
    private var center: UNUserNotificationCenter { .current() }

    /// Called while launching, so that the click that opened the app arrives.
    func listen() { center.delegate = self }

    /// macOS shows its question once and remembers the answer.
    func ask() {
        center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    /// The banner can appear on a locked screen, so it holds a short title only.
    func post(_ kind: Kind, _ title: String, run: String?) {
        let content = UNMutableNotificationContent()
        content.title = kind.headline
        content.body = title
        content.sound = .default
        if let run { content.userInfo = ["runId": run] }
        // News about the same review replaces what was there.
        center.add(UNNotificationRequest(identifier: run ?? "service", content: content, trigger: nil)) { _ in }
    }

    /// The window is in front, so there is nothing left to announce.
    func clear() { center.removeAllDeliveredNotifications() }
    #endif
}

#if !AUTOMATION
extension Notices: UNUserNotificationCenterDelegate {
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler done: @escaping () -> Void) {
        let run = response.notification.request.content.userInfo["runId"] as? String
        onMain { [weak self] in
            self?.opened?(run)
            done()
        }
    }

    // Quorum can be the active app with its window closed.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound])
    }
}
#endif
