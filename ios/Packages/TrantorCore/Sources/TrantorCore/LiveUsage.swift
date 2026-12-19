import Foundation

/// A seat's reference to the same machine/provider balance shown by the desktop.
public struct LiveUsageSeat: Identifiable, Equatable, Sendable {
    public let peer: Peer
    public let orchestrator: Bool
    public var id: String { peer.project + "/" + peer.session }

    public var providerID: String {
        let reported = peer.provider.isEmpty ? (peer.llm.isEmpty ? String(peer.session.split(separator: ":").first ?? "") : peer.llm) : peer.provider
        return Self.provider(reported)
    }

    public func entry(in snapshot: BalancesResponse?) -> BalanceEntry? {
        guard !providerID.isEmpty else { return nil }
        return snapshot?.entries.first { Self.provider($0.provider) == providerID }
    }

    private static func provider(_ value: String) -> String {
        let base = value.lowercased().trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: #"-\d+$"#, with: "", options: .regularExpression)
        switch base {
        case "moonshot": return "kimi"
        case "zhipu", "zai", "z.ai", "glm (z.ai)", "zai-coding-plan": return "glm"
        default: return base
        }
    }

    public static func ordered(peers: [Peer], projects: [Project], project: String? = nil,
                               now: Date = Date()) -> [LiveUsageSeat] {
        var rows: [LiveUsageSeat] = []
        for item in projects where project == nil || item.project == project {
            guard let lease = item.orchestratorLease, lease.state == "held",
                  let expiry = lease.expiresAt, expiry > now.timeIntervalSince1970 * 1000,
                  let session = lease.session else { continue }
            var peer = peers.first { $0.session == session && $0.project == item.project }
                ?? Peer(session: session, project: item.project,
                        llm: item.agents.first { $0.session == session }?.llm ?? "")
            if let machine = lease.machine, !machine.isEmpty { peer.machine = machine }
            rows.append(LiveUsageSeat(peer: peer, orchestrator: true))
        }
        for peer in peers where peer.online && peer.kind == "agent" && (project == nil || peer.project == project) {
            guard !rows.contains(where: { $0.peer.session == peer.session && $0.peer.project == peer.project }) else { continue }
            rows.append(LiveUsageSeat(peer: peer, orchestrator: false))
        }
        return rows.sorted {
            ($0.orchestrator ? 0 : 1, $0.peer.project, $0.peer.session) <
                ($1.orchestrator ? 0 : 1, $1.peer.project, $1.peer.session)
        }
    }
}
