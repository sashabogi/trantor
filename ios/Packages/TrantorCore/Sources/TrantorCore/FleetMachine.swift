import Foundation

/// The desktop Fleet join: health-report machines plus machines named by live peers.
public struct FleetMachine: Identifiable, Equatable, Sendable {
    public var machine: String
    public var health: MachineHealth?
    public var peers: [Peer]
    public var id: String { machine.lowercased() }
    public var projects: [String] { Array(Set(peers.map(\.project).filter { !$0.isEmpty })).sorted() }

    public func isStale(now: Date = Date()) -> Bool {
        guard let health else { return false }
        guard let ts = health.ts else { return true }
        return health.stale || now.timeIntervalSince1970 * 1000 - ts > health.staleAfterMs
    }

    public static func rows(peers: [Peer], health: [MachineHealth], projects: [Project] = [],
                            now: Date = Date()) -> [FleetMachine] {
        var rows: [String: FleetMachine] = [:]
        func validName(_ name: String) -> Bool {
            name.range(of: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$", options: .regularExpression) != nil
        }
        func insert(_ name: String) {
            guard validName(name), rows[name.lowercased()] == nil else { return }
            rows[name.lowercased()] = FleetMachine(machine: name, health: nil, peers: [])
        }
        for report in health where validName(report.machine) {
            insert(report.machine)
            let key = report.machine.lowercased()
            if (rows[key]?.health?.ts ?? -.infinity) <= (report.ts ?? 0) { rows[key]?.health = report }
        }
        // A phone has no local desktop host; confirmed leases identify the orchestrator hosts.
        for project in projects {
            guard let lease = project.orchestratorLease, lease.state == "held",
                  (lease.expiresAt ?? 0) > now.timeIntervalSince1970 * 1000,
                  let machine = lease.machine else { continue }
            insert(machine)
        }
        let live = peers.filter { $0.online && $0.kind != "tool" }
        for peer in live { insert(peer.machine) }
        for peer in live {
            let key: String
            if validName(peer.machine) { key = peer.machine.lowercased() }
            else {
                // Only resolve a session prefix against a host the hub already named.
                key = String(peer.session.split(separator: ":").first ?? "").lowercased()
            }
            guard rows[key] != nil else { continue }
            if rows[key]?.peers.contains(where: { $0.session == peer.session }) == false {
                rows[key]?.peers.append(peer)
            }
        }
        return rows.values.sorted { $0.id < $1.id }
    }
}
