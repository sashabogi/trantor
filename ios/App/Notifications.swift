import Foundation
import HubClient
import TrantorCore
import TrantorStore
import UserNotifications
import UIKit

/// Category and action identifiers. The hub's push payload sets `aps.category` to one of the
/// categories and carries `{"kind": "hold" | "proposal" | "gate", "id": <number>}` beside `aps`.
enum NotificationIDs {
    static let gateCategory = "GATE"
    static let gateVerified = "GATE_VERIFIED"
    static let gateFailed = "GATE_FAILED"
    static let holdCategory = "HOLD"
    static let proposalCategory = "PROPOSAL"
    static let holdGo = "HOLD_GO"
    static let holdNoGo = "HOLD_NOGO"
    static let proposalApprove = "PROPOSAL_APPROVE"
    static let proposalDeny = "PROPOSAL_DENY"
}

enum NotificationCommand: Equatable {
    case hold(id: Int, go: Bool)
    case proposal(id: Int, approve: Bool)
    case gate(id: Int, project: String, status: GateResolution)
    /// A plain tap: open the app on Decisions.
    case open
    case target(NotificationTarget)
    case resolve(ref: String, action: String)
    case ask(project: String, toolId: String)
}

enum NotificationRouter {
    static func categories() -> Set<UNNotificationCategory> {
        let hold = UNNotificationCategory(
            identifier: NotificationIDs.holdCategory,
            actions: [
                UNNotificationAction(identifier: NotificationIDs.holdNoGo, title: "No-go", options: [.authenticationRequired, .foreground]),
                UNNotificationAction(identifier: NotificationIDs.holdGo, title: "Go", options: [.authenticationRequired, .foreground]),
            ],
            intentIdentifiers: [], options: [])
        let proposal = UNNotificationCategory(
            identifier: NotificationIDs.proposalCategory,
            actions: [
                UNNotificationAction(identifier: NotificationIDs.proposalDeny, title: "Deny", options: [.authenticationRequired, .foreground]),
                UNNotificationAction(identifier: NotificationIDs.proposalApprove, title: "Approve", options: [.authenticationRequired, .foreground]),
            ],
            intentIdentifiers: [], options: [])
        let gate = UNNotificationCategory(
            identifier: NotificationIDs.gateCategory,
            actions: [
                UNNotificationAction(identifier: NotificationIDs.gateFailed, title: "Failed", options: [.authenticationRequired, .foreground]),
                UNNotificationAction(identifier: NotificationIDs.gateVerified, title: "Verified", options: [.authenticationRequired, .foreground]),
            ], intentIdentifiers: [], options: [])
        return [hold, proposal, gate]
    }

    static func command(actionIdentifier: String, userInfo: [AnyHashable: Any]) -> NotificationCommand? {
        if userInfo["v"] as? Int == 2, let ref = userInfo["ref"] as? String, !ref.isEmpty {
            let allowed = [UNNotificationDefaultActionIdentifier, NotificationIDs.holdGo, NotificationIDs.holdNoGo,
                           NotificationIDs.proposalApprove, NotificationIDs.proposalDeny,
                           NotificationIDs.gateVerified, NotificationIDs.gateFailed]
            return allowed.contains(actionIdentifier) ? .resolve(ref: ref, action: actionIdentifier) : nil
        }
        let id = (userInfo["id"] as? Int) ?? (userInfo["id"] as? String).flatMap(Int.init)
        switch actionIdentifier {
        case NotificationIDs.holdGo: return id.map { .hold(id: $0, go: true) }
        case NotificationIDs.holdNoGo: return id.map { .hold(id: $0, go: false) }
        case NotificationIDs.proposalApprove: return id.map { .proposal(id: $0, approve: true) }
        case NotificationIDs.proposalDeny: return id.map { .proposal(id: $0, approve: false) }
        case NotificationIDs.gateVerified, NotificationIDs.gateFailed:
            guard let id, let project = userInfo["project"] as? String, !project.isEmpty else { return nil }
            return .gate(id: id, project: project,
                         status: actionIdentifier == NotificationIDs.gateVerified ? .verified : .failed)
        case UNNotificationDefaultActionIdentifier:
            if userInfo["kind"] as? String == "ask" {
                guard let project = userInfo["project"] as? String, !project.isEmpty,
                      let toolId = userInfo["toolId"] as? String, !toolId.isEmpty else { return nil }
                return .ask(project: project, toolId: toolId)
            }
            if let kind = userInfo["kind"] as? String, let id {
                guard !kind.hasPrefix("capture.") else { return nil }
                return .target(NotificationTarget(kind: kind, id: String(id), project: userInfo["project"] as? String ?? ""))
            }
            return .open
        default: return nil
        }
    }
}

/// Receives notification taps and action buttons. Actions call the same non-optimistic decide
/// methods the Decisions screen uses.
final class NotificationCoordinator: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    @MainActor weak var model: AppModel?
    @MainActor var authenticate: () async -> Bool = { await DeviceAuthenticator().authenticate() }
    @MainActor private(set) var pending: NotificationCommand?
    @MainActor private var inFlight = Set<String>()
    @MainActor private var confirmed = Set<String>()
    @MainActor private var pairingKey: String?

    static let foregroundPresentation: UNNotificationPresentationOptions = []

    @MainActor func install() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(NotificationRouter.categories())
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        await refreshForeground()
        return Self.foregroundPresentation
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let command = NotificationRouter.command(actionIdentifier: response.actionIdentifier,
                                                 userInfo: response.notification.request.content.userInfo)
        guard let command else { return }
        await receive(command)
    }

    @MainActor func receive(_ command: NotificationCommand, active: Bool = UIApplication.shared.applicationState == .active) async {
        // Foreground actions may arrive during launch. Wait for the active-scene callback before
        // LocalAuthentication, and retain the same command through pairing if necessary.
        guard active else { pending = command; return }
        await handle(command)
    }

    @MainActor private func refreshForeground() async {
        guard let model else { return }
        let before = Set(model.decisions.items.map(\.id))
        await model.decisions.refresh()
        if !Set(model.decisions.items.map(\.id)).subtracting(before).isEmpty {
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        }
    }

    @MainActor func resumePending() async {
        guard let pending else { return }
        self.pending = nil
        await handle(pending)
    }

    @MainActor func openURL(_ url: URL) async {
        guard url.scheme == "trantor" else { return }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        if url.host == "notification", let ref = query.first(where: { $0.name == "ref" })?.value {
            await handle(.resolve(ref: ref, action: UNNotificationDefaultActionIdentifier))
        } else if ["decisions", "now"].contains(url.host ?? ""), let id = query.first(where: { $0.name == "id" })?.value {
            model?.open(.decision(id))
        } else if let host = url.host, let section = AppSection(rawValue: host) {
            model?.open(.section(section))
        }
    }

    @MainActor func handle(_ command: NotificationCommand) async {
        guard let model else { pending = command; return }
        guard model.isReady, model.isConnected else { pending = command; return }
        if pairingKey != model.settings.publicKeyHex {
            pairingKey = model.settings.publicKeyHex
            confirmed.removeAll()
        }
        switch command {
        case .open:
            model.open(.section(.now))
        case .target(let target):
            await open(target)
        case .resolve(let ref, let action):
            let key = ref + ":" + action
            guard !inFlight.contains(key), !confirmed.contains(key) else { return }
            inFlight.insert(key)
            defer { inFlight.remove(key) }
            guard await authenticate() else { return }
            do {
                guard let api = model.decisions.api else { pending = command; return }
                let target = try await api.resolveNotification(ref: ref)
                if action == UNNotificationDefaultActionIdentifier { await open(target); return }
                // Use resolved identity/kind/project, never untrusted auxiliary APNs fields.
                var info: [AnyHashable: Any] = ["kind": target.kind, "id": target.id, "project": target.project]
                info["toolId"] = target.toolId
                let expected: String
                switch action {
                case NotificationIDs.holdGo, NotificationIDs.holdNoGo: expected = "hold"
                case NotificationIDs.gateVerified, NotificationIDs.gateFailed: expected = "gate"
                default: expected = "proposal"
                }
                guard target.kind == expected, let resolved = NotificationRouter.command(actionIdentifier: action, userInfo: info) else { return }
                let before = model.decisions.confirmedWriteCount
                await handle(resolved)
                if model.decisions.confirmedWriteCount > before { confirmed.insert(key) }
            } catch let error as HubError {
                switch error {
                case .notFound:
                    model.fallBackToNow()
                    model.settings.systemSurfaceError = "This notification is no longer available. Open Now for current requests."
                default:
                    pending = command
                    model.settings.systemSurfaceError = error.userMessage
                }
            } catch {
                pending = command
                model.settings.systemSurfaceError = error.localizedDescription
            }
        case .ask(let project, let toolId):
            model.chat(project: project).focusedToolID = toolId
            model.open(.project(project, section: "chat"))
        case .hold(let id, let go):
            await decide(key: "hold-\(id)") { await model.decisions.decideHold(Hold(id: id), go: go) }
        case .gate(let id, let project, let status):
            await decide(key: "gate-\(id)") { await model.decisions.resolveGate(VerifyGate(id: id, project: project), as: status) }
        case .proposal(let id, let approve):
            await decide(key: "proposal-\(id)") { await model.decisions.decideProposal(Proposal(id: id), approve: approve) }
        }
    }

    @MainActor private func decide(key: String, write: () async -> Void) async {
        guard let model, !inFlight.contains(key), !confirmed.contains(key) else { return }
        inFlight.insert(key)
        defer { inFlight.remove(key) }
        model.open(.decision(key))
        let before = model.decisions.confirmedWriteCount
        await write()
        if model.decisions.confirmedWriteCount > before { confirmed.insert(key) }
    }

    @MainActor private func open(_ target: NotificationTarget) async {
        guard let model else { return }
        switch target.kind {
        case "hold", "gate", "proposal":
            model.open(.decision(target.kind + "-" + target.id))
            await model.decisions.refresh()
        case "ask":
            if let tool = target.toolId { await handle(.ask(project: target.project, toolId: tool)) }
            else { model.open(.decision("ask-" + target.id)) }
        case "seat": model.open(.seat(target.session ?? target.id))
        case "message":
            await model.inbox.refresh()
            if let message = model.inbox.received.first(where: { String($0.id) == target.id }) {
                model.open(.thread(message.from))
            } else { model.open(.section(.inbox)) }
        case "capture.new", "capture.approved", "capture.picked_up", "capture.stuck", "capture.done":
            guard let card = Int(target.id), !target.project.isEmpty else { return }
            model.board.notificationCard = (target.project, card)
            model.open(.project(target.project, section: "board"))
        case "presence": model.open(.project(target.project, section: "crew"))
        default: model.fallBackToNow()
        }
    }

}

struct NotificationClear: Equatable {
    let kind: String
    let ref: String?
    let id: Int?
    let project: String?
    let toolId: String?

    init?(userInfo: [AnyHashable: Any]) {
        guard let aps = userInfo["aps"] as? [String: Any],
              aps["content-available"] as? Int == 1,
              let kind = userInfo["kind"] as? String, !kind.isEmpty else { return nil }
        self.kind = kind
        ref = userInfo["ref"] as? String
        if let ref, !ref.isEmpty { id = nil; project = nil; toolId = nil; return }
        if kind == "ask" {
            guard let project = userInfo["project"] as? String, !project.isEmpty,
                  let toolId = userInfo["toolId"] as? String, !toolId.isEmpty else { return nil }
            self.project = project; self.toolId = toolId; id = nil
        } else {
            guard let id = Self.itemID(userInfo) else { return nil }
            self.id = id; project = nil; toolId = nil
        }
    }

    func matches(_ userInfo: [AnyHashable: Any]) -> Bool {
        guard userInfo["kind"] as? String == kind else { return false }
        if let ref { return userInfo["ref"] as? String == ref }
        if kind == "ask" { return userInfo["project"] as? String == project && userInfo["toolId"] as? String == toolId }
        return Self.itemID(userInfo) == id
    }

    private static func itemID(_ userInfo: [AnyHashable: Any]) -> Int? {
        (userInfo["id"] as? Int) ?? (userInfo["id"] as? String).flatMap(Int.init)
    }
}
