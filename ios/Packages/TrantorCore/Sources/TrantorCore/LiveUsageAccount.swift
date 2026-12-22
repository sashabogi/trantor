import Foundation

/// The desktop's account boundary is a provider on a machine, shared by all its seats.
public struct LiveUsageAccount: Identifiable, Sendable {
    public let machine: String
    public let provider: String
    public let seats: [LiveUsageSeat]
    public let snapshot: BalancesResponse?
    public var id: String { machine + "/" + provider }
    public var entry: BalanceEntry? { seats.first?.entry(in: snapshot) }
    public var name: String { entry.map { $0.label.isEmpty ? $0.provider.capitalized : $0.label } ?? provider.capitalized }
    public var subtitle: String {
        [entry?.plan ?? "", machine.isEmpty ? "Machine not reported" : machine, "Shared account"]
            .filter { !$0.isEmpty }.joined(separator: " · ")
    }
    public var seatNames: [String] {
        Array(Set(seats.map { String($0.peer.session.split(separator: ":").first ?? "") })).sorted()
    }
    public func mainWindow(now: Date) -> BalanceWindow? {
        let active = entry?.windows.filter { $0.usedPct != nil && !expired($0, now: now) } ?? []
        return active.first { $0.name.lowercased() == "7d" } ??
            active.first { !$0.name.lowercased().contains("fable") } ?? active.first
    }

    public func expired(_ window: BalanceWindow, now: Date) -> Bool {
        (window.resetsAt ?? .greatestFiniteMagnitude) <= now.timeIntervalSince1970 * 1000
    }

    public func ageLabel(window: BalanceWindow? = nil, now: Date) -> String {
        let age = window?.observedAt.map { now.timeIntervalSince1970 * 1000 - $0 } ?? window?.ageMs
        let snapshotAge = snapshot.flatMap { $0.ts > 0 ? now.timeIntervalSince1970 * 1000 - $0.ts : nil }
        guard let millis = age ?? snapshotAge, millis.isFinite else { return "age unknown" }
        let seconds = max(0, Int(millis / 1000))
        let span = seconds < 60 ? "\(seconds)s" : seconds < 3600 ? "\(seconds / 60)m" : "\(seconds / 3600)h"
        let prefix = age == nil ? "snapshot " : ""
        let stale = isStale(window: window, now: now) ? " · stale" : ""
        return "\(prefix)\(span) ago\(stale)"
    }

    public func isStale(window: BalanceWindow? = nil, now: Date) -> Bool {
        if let observed = window?.observedAt { return now.timeIntervalSince1970 * 1000 - observed > 30 * 60_000 }
        if let age = window?.ageMs { return window?.stale == true || age > 30 * 60_000 }
        return window?.stale == true || snapshot?.stale == true ||
            snapshot.map { $0.ts > 0 && now.timeIntervalSince1970 * 1000 - $0.ts > 30 * 60_000 } == true
    }

    public func pillIsStale(now: Date) -> Bool {
        guard usedPercent(now: now) != nil else { return false }
        return isStale(window: mainWindow(now: now), now: now)
    }

    public func usedPercent(now: Date) -> Double? {
        guard let entry, entry.ok else { return nil }
        if let window = mainWindow(now: now) {
            guard (window.resetsAt ?? .greatestFiniteMagnitude) > now.timeIntervalSince1970 * 1000 else { return nil }
            return window.usedPct
        }
        return entry.remainingPct.map { 100 - $0 }
    }

    public func pill(now: Date) -> String {
        guard let used = usedPercent(now: now) else { return "Usage —" }
        var text = "\(Int(used.rounded()))% · \(ageLabel(window: mainWindow(now: now), now: now))"
        if let fable = entry?.windows.first(where: { $0.name.lowercased().contains("fable") }),
           (fable.resetsAt ?? .greatestFiniteMagnitude) > now.timeIntervalSince1970 * 1000,
           let used = fable.usedPct {
            text += " · F \(Int(used.rounded()))% · \(ageLabel(window: fable, now: now))"
        }
        return text
    }

    public func staleSuffix(now: Date) -> String? {
        let millis = now.timeIntervalSince1970 * 1000
        let snapshotAge = snapshot.flatMap { $0.ts > 0 ? millis - $0.ts : nil }
        let windows = entry?.windows ?? []
        let ages = windows.compactMap { $0.observedAt.map { millis - $0 } ?? $0.ageMs } + (snapshotAge.map { [$0] } ?? [])
        let expired = windows.contains { ($0.resetsAt ?? .greatestFiniteMagnitude) <= millis }
        guard snapshot?.stale == true || windows.contains(where: \.stale) || expired || ages.contains(where: { $0 > 30 * 60_000 }) else { return nil }
        if expired { return "awaiting update" }
        return ages.max().map { "stale · \(max(0, Int($0 / 60_000)))m old" } ?? "stale"
    }

    /// A seat's own machine first; a machine that reports no row for its provider (a hub-hosted seat, or a
    /// seat with no machine) reads the freshest row any machine reports, as the desktop footer does.
    private static func snapshot(for seat: LiveUsageSeat, in snapshots: [String: BalancesResponse]) -> BalancesResponse? {
        if let own = snapshots[seat.peer.machine], seat.entry(in: own) != nil { return own }
        let others = snapshots.values.filter { seat.entry(in: $0) != nil }
        return others.max { $0.ts < $1.ts } ?? snapshots[seat.peer.machine]
    }

    public static func grouped(seats: [LiveUsageSeat], snapshots: [String: BalancesResponse]) -> [Self] {
        let groups = Dictionary(grouping: seats) { $0.peer.machine + "/" + $0.providerID }
        return groups.values.compactMap { seats in
            guard let seat = seats.first else { return nil }
            return Self(machine: seat.peer.machine, provider: seat.providerID,
                        seats: seats.sorted { $0.id < $1.id },
                        snapshot: snapshot(for: seat, in: snapshots))
        }.sorted {
            let left = $0.seats.contains(where: \.orchestrator) ? 0 : 1
            let right = $1.seats.contains(where: \.orchestrator) ? 0 : 1
            return (left, $0.provider, $0.machine) < (right, $1.provider, $1.machine)
        }
    }
}
