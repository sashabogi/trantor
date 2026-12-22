import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

struct LiveUsageView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { tick in
            let seats = LiveUsageSeat.ordered(peers: model.fleet.peers, projects: model.projects.projects, now: tick.date)
            let accounts = LiveUsageAccount.grouped(seats: seats, snapshots: model.usage.machineBalances)
            VStack(alignment: .leading, spacing: Space.md) {
                if let seat = seats.first(where: \.orchestrator) {
                    let name = seat.entry(in: model.usage.machineBalances[seat.peer.machine])
                        .map { $0.label.isEmpty ? $0.provider.capitalized : $0.label } ?? seat.providerID.capitalized
                    Label("Orchestrator on \(name) · \(seat.peer.machine)", systemImage: "circle.fill")
                        .font(.caption).foregroundStyle(Palette.muted).lineLimit(1)
                        .accessibilityIdentifier("usage.orchestrator")
                }
                if accounts.isEmpty {
                    Text("No live agents reporting usage").font(.footnote).foregroundStyle(Palette.muted)
                }
                ForEach(accounts) { account in
                    LiveUsageAccountCard(account: account, now: tick.date,
                                         failure: model.usage.machineFailures[account.machine])
                }
            }
        }
        .modifier(LiveUsageRefresh())
    }
}

struct LiveUsageRefresh: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content.task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await model.refreshLiveUsage()
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }
}

struct ProjectUsagePill: View {
    @Environment(AppModel.self) private var model
    let project: String

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { tick in
            let seats = LiveUsageSeat.ordered(peers: model.fleet.peers, projects: model.projects.projects,
                                             project: project, now: tick.date).filter(\.orchestrator)
            let account = LiveUsageAccount.grouped(seats: seats, snapshots: model.usage.machineBalances).first
            let stale = account?.pillIsStale(now: tick.date) == true
            Button { model.selection = .cost } label: {
                HStack(spacing: 4) {
                    Circle().fill(stale || account?.usedPercent(now: tick.date) == nil ? Palette.muted : Palette.working)
                        .frame(width: 5, height: 5)
                    Text(account?.pill(now: tick.date) ?? "Usage —")
                        .font(.system(size: 11, design: .monospaced)).lineLimit(2)
                }
                .foregroundStyle(Palette.text2).padding(.horizontal, Space.sm).padding(.vertical, Space.xs)
                .background(Palette.panel2, in: Capsule())
                .frame(minHeight: HitTarget.minimum)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Orchestrator usage, \(account?.pill(now: tick.date) ?? "unavailable")\(stale ? ", stale" : "")")
            .accessibilityHint("Opens Fleet Usage")
            .accessibilityIdentifier("project.usage")
        }
        .modifier(LiveUsageRefresh())
    }
}

private struct LiveUsageAccountCard: View {
    let account: LiveUsageAccount
    let now: Date
    let failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            Text(account.name).font(.headline).foregroundStyle(Palette.text)
            Text(account.subtitle).font(.caption).foregroundStyle(Palette.muted)
            if let entry = account.entry {
                if !entry.ok {
                    Text("Provider usage unavailable").foregroundStyle(Palette.warnText)
                } else if account.mainWindow(now: now) == nil, let balance = entry.remaining {
                    Text("\(balance.formatted(.currency(code: entry.currency.isEmpty ? "USD" : entry.currency))) remaining")
                        .foregroundStyle(entry.low ? Palette.warnText : Palette.text2)
                    Text(account.ageLabel(now: now)).foregroundStyle(Palette.muted)
                } else if let used = account.usedPercent(now: now) {
                    let low = entry.low || used >= 90
                    let stale = account.isStale(window: account.mainWindow(now: now), now: now)
                    HStack {
                        Text(account.mainWindow(now: now)?.name ?? "Quota")
                        Spacer()
                        Text(entry.low && entry.remainingPct != nil
                             ? "\(Int((entry.remainingPct ?? 0).rounded()))% left" : "\(Int(used.rounded()))% used")
                    }
                    .foregroundStyle(stale ? Palette.muted : low ? Palette.warnText : Palette.text2)
                    Text(account.ageLabel(window: account.mainWindow(now: now), now: now)).foregroundStyle(Palette.muted)
                    MeterBar(fraction: min(1, max(0, used / 100)), tone: stale ? .stale : low ? .warning : .normal)
                } else {
                    Text("Usage unavailable").foregroundStyle(Palette.muted)
                }
                if let reset = account.mainWindow(now: now)?.resetsAt ?? entry.resetTime {
                    Text("Resets \(Date(timeIntervalSince1970: reset / 1000).formatted(date: .abbreviated, time: .shortened))")
                        .foregroundStyle(Palette.muted)
                }
                ForEach(Array(entry.windows.filter { $0 != account.mainWindow(now: now) }.enumerated()), id: \.offset) { _, window in
                    let expired = account.expired(window, now: now)
                    Text("\(window.name) · \(expired ? "awaiting update" : window.usedPct.map { "\(Int($0.rounded()))% used" } ?? "unavailable") · \(account.ageLabel(window: window, now: now))")
                        .foregroundStyle(Palette.muted)
                }
            } else {
                Text("Usage not reported for this account").foregroundStyle(Palette.muted)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Space.xs) { seatChips }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 80))], alignment: .leading, spacing: Space.xs) { seatChips }
            }
            if let failure { Text(failure).foregroundStyle(Palette.warnText) }
            if let suffix = account.staleSuffix(now: now) {
                Text(suffix).foregroundStyle(Palette.muted)
            }
        }
        .font(.caption)
        .padding(Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("usage.account.\(account.id)")
    }

    private var seatChips: some View {
        ForEach(account.seatNames, id: \.self) { name in
            Text(name).font(.caption2).lineLimit(1)
                .padding(.horizontal, Space.sm).padding(.vertical, Space.xs)
                .background(Palette.panel, in: Capsule())
        }
    }
}
