import Foundation
import HubClient
import Observation
import TrantorCore

/// Every provider's budget and the last day's work by seat, from the hub's capacity read.
@MainActor @Observable
public final class UsageStore {
    public private(set) var machineBalances: [String: BalancesResponse] = [:]
    public private(set) var machineFailures: [String: String] = [:]
    public private(set) var liveLoading = false
    public private(set) var providers: [UsageProvider] = []
    public private(set) var lastDay: [UsageSeat] = []
    /// When each provider's reading was taken, by provider: the hub's answer time less the age it sent.
    public private(set) var observed: [String: Date] = [:]
    public private(set) var freshness = Freshness()
    /// True when the hub refused the capacity read and the balances read stood in: the budgets are
    /// there, but not the machine each came from, its age, or the last day's work by seat.
    public private(set) var reduced = false
    public var api: HubServing?
    private let cache: StoreCache

    private struct Saved: Codable { var providers: [UsageProvider]; var lastDay: [UsageSeat]; var observed: [String: Date]; var reduced: Bool? }

    public init(api: HubServing? = nil, cache: StoreCache = StoreCache(directory: nil)) {
        self.api = api; self.cache = cache
        if let c = cache.load(Saved.self, name: "usage") {
            providers = c.value.providers; lastDay = c.value.lastDay; observed = c.value.observed; reduced = c.value.reduced ?? false
            freshness.fromCache(savedAt: c.savedAt)
        }
    }

    /// The provider that most needs a look: out before low, then the fullest. Nil when all are fine.
    public func attention(now: Date = Date()) -> UsageProvider? {
        providers.filter { UsageReading.state($0, now: now) != .ok && UsageReading.state($0, now: now) != nil }
            .max { UsageReading.urgency($0, now: now) < UsageReading.urgency($1, now: now) }
    }

    /// Read the desktop endpoint once per machine, even when many seats share its quota.
    public func refreshMachines(_ machines: Set<String>) async {
        guard !liveLoading, let api else { return }
        liveLoading = true
        defer { liveLoading = false }
        for machine in machines.sorted() where !machine.isEmpty {
            guard !Task.isCancelled else { return }
            do {
                machineBalances[machine] = try await api.balances(machine: machine)
                machineFailures.removeValue(forKey: machine)
            } catch {
                machineFailures[machine] = "Usage refresh failed; showing the last reading if available."
            }
        }
    }

    /// The capacity read, or the balances read where a hub does not offer capacity to this device:
    /// the same budgets without the machine names and without the day's work by seat.
    private func capacity(from api: HubServing) async throws -> (CapacityResponse, reduced: Bool) {
        do { return (try await api.capacity(), false) } catch let error as HubError {
            switch error {
            case .forbidden, .notFound: break
            default: throw error
            }
        }
        let balances = try await api.balances(machine: nil)
        // The balances read says when the hub answered, not when each reading was taken, so no age is made of it.
        return (CapacityResponse(ts: balances.ts, providers: balances.entries.map { entry in
            UsageProvider(provider: entry.provider, label: entry.label, kind: entry.kind, plan: entry.plan, ok: entry.ok,
                          remaining: entry.remaining, currency: entry.currency, remainingPct: entry.remainingPct,
                          resetTime: entry.resetTime, windows: entry.windows, low: entry.low)
        }), true)
    }

    public func refresh() async {
        guard !freshness.isLoading else { return }
        guard let api else { freshness.failed(HubError.offline(op: nil)); return }
        freshness.begin(step: "Waiting for hub")
        do {
            let (r, stoodIn) = try await capacity(from: api)
            let sorted = r.providers.sorted { ($0.label.isEmpty ? $0.provider : $0.label).localizedCaseInsensitiveCompare($1.label.isEmpty ? $1.provider : $1.label) == .orderedAscending }
            // Busiest first; the hub's order is kept between equals.
            let seats = r.lastDay.enumerated().sorted { ($1.element.turns, $0.offset) < ($0.element.turns, $1.offset) }.map(\.element)
            // The age the hub sent grows with every poll, so the time each reading was taken is kept
            // instead, and nothing is replaced by a poll that brings the same readings.
            let now = Date()
            var taken: [String: Date] = [:]
            for p in sorted {
                guard let ageMs = p.ageMs else { continue }
                let at = now.addingTimeInterval(-ageMs / 1000)
                if let known = observed[p.provider], abs(known.timeIntervalSince(at)) < 20 { taken[p.provider] = known } else { taken[p.provider] = at }
            }
            if taken != observed { observed = taken }
            if sorted.map(UsageReading.identity) != providers.map(UsageReading.identity) { providers = sorted }
            if seats != lastDay { lastDay = seats }
            if stoodIn != reduced { reduced = stoodIn }
            freshness.fresh(); cache.save(Saved(providers: providers, lastDay: lastDay, observed: observed, reduced: reduced), name: "usage")
        } catch { freshness.failed(error) }
    }
}

public enum UsageState: String, Sendable { case ok = "OK", low = "Low", out = "Out" }

/// What a provider's reading says, in the words the Usage screen and the Now line share.
public enum UsageReading {
    /// A reading older than this is marked as old.
    public static let oldAfter: TimeInterval = 30 * 60

    /// Everything of a reading except its age, so a poll that brings the same numbers changes nothing.
    static func identity(_ p: UsageProvider) -> UsageProvider {
        var copy = p
        // A reading taken at the same moment keeps its place; a newer one replaces it.
        copy.ageMs = nil
        return copy
    }

    public static func name(_ p: UsageProvider) -> String { p.label.isEmpty ? p.provider : p.label }

    /// "Max · Subscription", "API · metered", "Quota"; an unknown kind is shown as the hub sent it.
    public static func plan(_ p: UsageProvider) -> String {
        let kind: String
        switch p.kind.lowercased() {
        case "windows", "subscription": kind = "Subscription"
        case "quota": kind = "Quota"
        case "prepaid", "api": kind = "API · metered"
        default: kind = p.kind
        }
        return [p.plan, kind].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// Windows whose reset has not passed; a window that has reset says nothing about now.
    static func active(_ p: UsageProvider, now: Date) -> [BalanceWindow] {
        p.windows.filter { window in
            guard window.usedPct != nil else { return false }
            guard let reset = window.resetsAt, reset > 0 else { return true }
            return reset > now.timeIntervalSince1970 * 1000
        }
    }

    /// The window nearest its limit.
    static func binding(_ p: UsageProvider, now: Date) -> BalanceWindow? {
        active(p, now: now).max { ($0.usedPct ?? 0) < ($1.usedPct ?? 0) }
    }

    /// Percent used, 0 to 100, when the hub has a percentage of any kind.
    public static func usedPercent(_ p: UsageProvider, now: Date = Date()) -> Double? {
        if let window = binding(p, now: now), let used = window.usedPct { return min(100, max(0, used)) }
        if let left = p.remainingPct { return min(100, max(0, 100 - left)) }
        return nil
    }

    public static func hasReading(_ p: UsageProvider, now: Date = Date()) -> Bool {
        usedPercent(p, now: now) != nil || p.remaining != nil || p.unlimited
    }

    /// "87% used", "$17.25 left", "Unlimited". A provider the hub has a number for never reads as
    /// unavailable; one with no number at all says there is no data.
    public static func headline(_ p: UsageProvider, now: Date = Date()) -> String {
        if let used = usedPercent(p, now: now) { return "\(Int(used.rounded()))% used" }
        if p.unlimited { return "Unlimited" }
        if let remaining = p.remaining {
            return remaining.formatted(.currency(code: p.currency.isEmpty ? "USD" : p.currency)) + " left"
        }
        if !p.windows.isEmpty { return "No active window" }
        return "No data from this machine yet"
    }

    /// OK, Low or Out; nil when there is no reading to judge.
    public static func state(_ p: UsageProvider, now: Date = Date()) -> UsageState? {
        guard hasReading(p, now: now) else { return nil }
        if let used = usedPercent(p, now: now), used >= 100 { return .out }
        if usedPercent(p, now: now) == nil, !p.unlimited, let remaining = p.remaining, remaining <= 0 { return .out }
        return p.low ? .low : .ok
    }

    static func urgency(_ p: UsageProvider, now: Date) -> Double {
        (state(p, now: now) == .out ? 1000 : 0) + (usedPercent(p, now: now) ?? 100)
    }

    public static func reset(_ p: UsageProvider, now: Date = Date()) -> Date? {
        let millis = binding(p, now: now)?.resetsAt ?? p.resetTime
        guard let millis, millis > now.timeIntervalSince1970 * 1000 else { return nil }
        return Date(timeIntervalSince1970: millis / 1000)
    }

    /// "resets in 44h": minutes under an hour and a half, hours under two days, then days.
    public static func resetText(_ p: UsageProvider, now: Date = Date()) -> String? {
        guard let date = reset(p, now: now) else { return nil }
        return "resets in " + span(date.timeIntervalSince(now))
    }

    static func span(_ seconds: TimeInterval) -> String {
        let minutes = max(1, Int((seconds / 60).rounded()))
        if minutes < 90 { return "\(minutes)m" }
        let hours = Int((Double(minutes) / 60).rounded())
        return hours < 48 ? "\(hours)h" : "\(Int((Double(hours) / 24).rounded()))d"
    }

    /// The other windows, as "5h 12%".
    public static func otherWindows(_ p: UsageProvider, now: Date = Date()) -> String {
        let lead = binding(p, now: now)
        return active(p, now: now).filter { $0 != lead }
            .map { "\($0.name) \(Int(($0.usedPct ?? 0).rounded()))%" }.joined(separator: " · ")
    }

    /// How old the reading is, from when it was taken.
    public static func age(takenAt: Date?, now: Date = Date()) -> TimeInterval? {
        takenAt.map { max(0, now.timeIntervalSince($0)) }
    }

    public static func isOld(takenAt: Date?, now: Date = Date()) -> Bool {
        (age(takenAt: takenAt, now: now) ?? 0) > oldAfter
    }

    /// "From MacBook-Example · 4m old"; whichever part the hub sent.
    public static func source(_ p: UsageProvider, takenAt: Date?, now: Date = Date()) -> String {
        let age = age(takenAt: takenAt, now: now).map { $0 < 60 ? "just now" : "\(span($0)) old" }
        return [p.machine.isEmpty ? nil : "From \(p.machine)", age].compactMap { $0 }.joined(separator: " · ")
    }

    /// The Now line: "Codex 87% used · resets in 44h".
    public static func line(_ p: UsageProvider, now: Date = Date()) -> String {
        [name(p) + " " + headline(p, now: now), resetText(p, now: now)].compactMap { $0 }.joined(separator: " · ")
    }

    /// "1.2M", "48k", "950".
    public static func tokens(_ value: Double) -> String {
        if value >= 1_000_000 { return String(format: "%.1fM", value / 1_000_000) }
        if value >= 1_000 { return "\(Int((value / 1_000).rounded()))k" }
        return "\(Int(value))"
    }
}
