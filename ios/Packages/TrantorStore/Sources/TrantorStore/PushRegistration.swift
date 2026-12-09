import Foundation
import HubClient
import Observation

/// Whether the hub can push to this phone, and why not when it can't. Every step that can fail
/// (iOS permission, the APNs token, the hub call) lands here so Settings can say it (#14852).
@MainActor @Observable
public final class PushRegistration {
    public enum Status: Equatable, Sendable {
        case idle
        case notAllowed
        case waitingForToken
        case tokenFailed(String)
        case notPaired
        case registering(token: String)
        case registered(token: String, at: Date)
        case failed(token: String, message: String, at: Date)
    }

    public private(set) var status: Status = .idle
    @ObservationIgnored private var inFlight: Task<Void, Never>?

    public init() {}

    public func noteAuthorization(granted: Bool, hasToken: Bool) {
        if !granted { status = .notAllowed }
        else if !hasToken, case .idle = status { status = .waitingForToken }
    }

    public func noteTokenFailure(_ message: String) { status = .tokenFailed(message) }

    /// Register `token` through `client`, one call at a time so a mute change can't overtake a
    /// newer token. Throws nothing: the outcome is the status.
    public func register(token: String?, client: HubServing?, hub: URL?, environment: String,
                         bundleId: String, name: String, mutedProjects: Set<String>,
                         now: @escaping @Sendable () -> Date = { Date() }) async {
        guard let token else { if case .idle = status { status = .waitingForToken }; return }
        guard let client else { status = .notPaired; return }
        let previous = inFlight
        let task = Task { @MainActor [weak self] in
            await previous?.value
            self?.status = .registering(token: token)
            do {
                try await client.registerDevice(apnsToken: token, environment: environment, bundleId: bundleId,
                                                name: name, mutedProjects: mutedProjects)
                self?.status = .registered(token: token, at: now())
            } catch let error as HubError {
                self?.status = .failed(token: token, message: error.userMessage(forHub: hub), at: now())
            } catch {
                self?.status = .failed(token: token, message: error.localizedDescription, at: now())
            }
        }
        inFlight = task
        await task.value
    }

    /// Waits for a registration in flight, so an unregister can't race ahead of it.
    public func settle() async { await inFlight?.value }

    /// One line for Settings, with the token's first 8 characters so it can be matched against
    /// the hub's devices table.
    public var summary: String {
        let time = Date.FormatStyle(date: .abbreviated, time: .shortened)
        switch status {
        case .idle: return "Not registered yet."
        case .notAllowed: return "Notifications are off for Trantor in iOS Settings, so nothing can arrive."
        case .waitingForToken: return "Waiting for iOS to hand over a push token."
        case .tokenFailed(let message): return "iOS gave no push token: \(message)"
        case .notPaired: return "Not paired, so there is no hub to register with."
        case .registering(let token): return "Registering token \(Self.short(token)) with the hub."
        case .registered(let token, let at):
            return "Registered token \(Self.short(token)) with the hub at \(at.formatted(time))."
        case .failed(let token, let message, let at):
            return "Registering token \(Self.short(token)) failed at \(at.formatted(time)): \(message)"
        }
    }

    public var isHealthy: Bool { if case .registered = status { return true } else { return false } }

    static func short(_ token: String) -> String { String(token.prefix(8)) + "…" }
}
