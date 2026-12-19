import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

struct LiveUsageView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    var project: String? = nil
    var orchestratorOnly = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { tick in
            let rows = LiveUsageSeat.ordered(peers: model.fleet.peers, projects: model.projects.projects,
                                             project: project, now: tick.date)
                .filter { !orchestratorOnly || $0.orchestrator }
            VStack(alignment: .leading, spacing: Space.sm) {
                if rows.isEmpty {
                    Text(orchestratorOnly ? "Orchestrator usage unavailable" : "No live agents reporting usage")
                        .font(.footnote).foregroundStyle(Palette.muted)
                }
                ForEach(rows) { row in
                    let snapshot = model.usage.machineBalances[row.peer.machine]
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text(row.orchestrator ? "Orchestrator · \(row.peer.session)" : row.peer.session)
                            .font(.subheadline.weight(.semibold))
                        if let entry = row.entry(in: snapshot) {
                            if !entry.ok {
                                Text("Provider usage unavailable").foregroundStyle(Palette.warnText)
                            } else if entry.kind == "windows" || !entry.windows.isEmpty {
                                ForEach(Array(entry.windows.enumerated()), id: \.offset) { _, window in
                                    windowLine(window, now: tick.date)
                                }
                                if entry.windows.isEmpty { Text("No usage windows reported") }
                            } else if let left = entry.remainingPct {
                                Text("Quota · \(Int((100 - left).rounded()))% used")
                                resetLine(entry.resetTime)
                            } else if let left = entry.remaining {
                                Text("\(left.formatted(.currency(code: entry.currency))) remaining")
                            } else {
                                Text("No usage figures reported")
                            }
                            Text("\(entry.label.isEmpty ? entry.provider : entry.label) · \(row.peer.machine) · shared quota")
                                .foregroundStyle(Palette.muted)
                        } else {
                            Text(model.usage.liveLoading ? "Loading usage…" : "Usage not reported for this agent")
                                .foregroundStyle(Palette.muted)
                        }
                        if let failure = model.usage.machineFailures[row.peer.machine] {
                            Text(failure).foregroundStyle(Palette.warnText)
                        }
                        if let snapshot, snapshot.ts > 0,
                           snapshot.stale || tick.date.timeIntervalSince1970 * 1000 - snapshot.ts > 30 * 60_000 {
                            Text("Snapshot older than 30 minutes").foregroundStyle(Palette.warnText)
                        }
                    }
                    .font(.footnote)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("usage.live.\(row.id)")
                }
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await model.refreshLiveUsage()
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }

    @ViewBuilder private func windowLine(_ window: BalanceWindow, now: Date) -> some View {
        let expired = (window.resetsAt ?? .greatestFiniteMagnitude) <= now.timeIntervalSince1970 * 1000
        let age = window.observedAt.map { now.timeIntervalSince1970 * 1000 - $0 } ?? window.ageMs
        let stale = window.stale || (age ?? 0) > 30 * 60_000
        VStack(alignment: .leading, spacing: 2) {
            if orchestratorOnly {
                Text(compactWindow(window, expired: expired, stale: stale))
            } else {
                if expired {
                    Text("\(window.name) · awaiting a new window")
                } else if let used = window.usedPct {
                    Text("\(window.name) · \(Int(used.rounded()))% used")
                } else {
                    Text("\(window.name) · usage unavailable")
                }
                resetLine(window.resetsAt)
                if let age {
                    Text("\(max(0, Int(age / 60_000)))m old\(stale ? " · stale" : "")")
                }
            }
        }
        .foregroundStyle(stale || expired ? Palette.muted : Palette.text)
    }

    private func compactWindow(_ window: BalanceWindow, expired: Bool, stale: Bool) -> String {
        let value = expired ? "awaiting update" : window.usedPct.map { "\(Int($0.rounded()))% used" } ?? "unavailable"
        let reset = window.resetsAt.map {
            "resets " + Date(timeIntervalSince1970: $0 / 1000).formatted(date: .abbreviated, time: .shortened)
        } ?? "reset not reported"
        return "\(window.name) · \(value) · \(reset)\(stale ? " · stale" : "")"
    }

    @ViewBuilder private func resetLine(_ millis: Double?) -> some View {
        if let millis, millis > 0 {
            Text("Resets \(Date(timeIntervalSince1970: millis / 1000).formatted(date: .abbreviated, time: .shortened))")
                .foregroundStyle(Palette.muted)
        } else {
            Text("Reset time not reported").foregroundStyle(Palette.muted)
        }
    }
}
