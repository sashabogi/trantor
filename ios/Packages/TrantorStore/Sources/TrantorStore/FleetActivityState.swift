import Foundation
import TrantorCore
#if os(iOS) && canImport(ActivityKit)
import ActivityKit
#endif

/// Wire schema 1 from #14979. Dates remain Unix seconds: ActivityKit's decoder uses its own
/// default Date strategy, so Date properties would silently interpret the hub's epoch incorrectly.
public struct FleetActivityState: Codable, Hashable, Sendable {
    public var schemaVersion: Int = 1
    public var state: String
    public var workingCount: Int?
    public var needsYouCount: Int?
    public var additionalWorkingCount: Int?
    public var startedAt: Double?
    public var confirmedAt: Double
    public var targetRef: String?
    public var project: String?
    public var seat: String?
    public var vendor: String?

    public init(state: String, workingCount: Int? = nil, needsYouCount: Int? = nil,
                additionalWorkingCount: Int? = nil, startedAt: Double? = nil, confirmedAt: Double,
                targetRef: String? = nil, project: String? = nil, seat: String? = nil, vendor: String? = nil) {
        self.state = state; self.workingCount = workingCount; self.needsYouCount = needsYouCount
        self.additionalWorkingCount = additionalWorkingCount; self.startedAt = startedAt
        self.confirmedAt = confirmedAt; self.targetRef = targetRef
        self.project = project; self.seat = seat; self.vendor = vendor
    }

    public var word: String {
        switch state {
        case "working": return "Working"
        case "needs-you": return "Needs you"
        case "ended": return "Ended"
        default: return "Unavailable"
        }
    }

    public var destinationURL: URL? {
        guard let targetRef else { return URL(string: "trantor://now") }
        var parts = URLComponents(string: "trantor://notification")!
        parts.queryItems = [URLQueryItem(name: "ref", value: targetRef)]
        return parts.url
    }

    public func redacted() -> Self {
        var copy = self
        copy.project = nil; copy.seat = nil; copy.vendor = nil
        return copy
    }

    /// A foreground bootstrap only; the hub's initial push replaces it with an authoritative ref
    /// and start time. Unknown reads never end an activity or turn missing counts into zero.
    public static func derive(peers: [Peer], decisions: [DecisionItem], fleet: Freshness,
                              queue: Freshness, privatePreviews: Bool) -> Self {
        let confirmation = min(fleet.lastUpdated ?? .distantPast, queue.lastUpdated ?? .distantPast)
        let queueKnown = queue.hasConfirmedData && !queue.isStale
        let fleetKnown = fleet.hasConfirmedData && !fleet.isStale && peers.allSatisfy {
            $0.online && ["working", "idle", "parked"].contains($0.phase)
        }
        let working = (fleet.hasConfirmedData && !fleet.isStale ? peers : []).filter { $0.online && $0.phase == "working" && $0.health != "failed" }
            .sorted { $0.session < $1.session }
        guard queueKnown, fleetKnown || !decisions.isEmpty || !working.isEmpty else {
            return Self(state: "unavailable", confirmedAt: max(0, confirmation.timeIntervalSince1970))
        }
        let first = working.first
        let state = !decisions.isEmpty ? "needs-you" : working.isEmpty ? "ended" : "working"
        let result = Self(state: state, workingCount: fleetKnown ? working.count : nil, needsYouCount: decisions.count,
                          additionalWorkingCount: fleetKnown ? max(0, working.count - (decisions.isEmpty ? 1 : 0)) : nil, confirmedAt: confirmation.timeIntervalSince1970,
                          project: decisions.first?.project ?? first?.project, seat: first?.session, vendor: first?.llm)
        return privatePreviews ? result.redacted() : result
    }

    /// Confirmation timestamps alone are not a state-change episode.
    public func hasSamePresentation(as other: Self) -> Bool {
        var lhs = self, rhs = other
        lhs.confirmedAt = 0; rhs.confirmedAt = 0
        return lhs == rhs
    }
}

#if os(iOS) && canImport(ActivityKit)
public struct FleetActivityAttributes: ActivityAttributes {
    public typealias ContentState = FleetActivityState
    /// An opaque per-pairing key identifier, not the hub's address or a project name.
    public var hubID: String
    public init(hubID: String) { self.hubID = hubID }
}
#endif
