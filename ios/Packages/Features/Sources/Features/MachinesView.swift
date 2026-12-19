import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// Fleet Machines uses the same health reports and live-peer join as desktop Fleet.
struct MachinesView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        MachinesList()
    }
}

/// What a machine card says about load and memory. Every figure is one the machine reported; a
/// machine with no report shows no bars.
enum MachineMeters {
    /// "42%": load as the machine reported it. It can pass 100 on a busy machine.
    static func loadText(_ health: MachineHealth) -> String? {
        health.cpuPct.map { "\(Int($0.rounded()))%" }
    }

    static func loadFraction(_ health: MachineHealth) -> Double? { health.cpuPct.map { $0 / 100 } }

    /// "26 / 32 GB", from bytes.
    static func memoryText(_ health: MachineHealth) -> String? {
        guard let used = health.memUsed, let total = health.memTotal, total > 0 else { return nil }
        func gigabytes(_ bytes: Double) -> String {
            let value = bytes / 1_073_741_824
            return value >= 10 || value == value.rounded() ? String(Int(value.rounded())) : String(format: "%.1f", value)
        }
        return "\(gigabytes(used)) / \(gigabytes(total)) GB"
    }

    static func memoryFraction(_ health: MachineHealth) -> Double? {
        guard let used = health.memUsed, let total = health.memTotal, total > 0 else { return nil }
        return used / total
    }

    static func tone(_ fraction: Double, stale: Bool) -> MeterTone {
        stale ? .stale : fraction >= 0.8 ? .warning : .normal
    }

    /// "Stale since 07:38" from the time the hub last heard from the machine, or "Stale" when the
    /// hub sent no time.
    static func staleText(_ health: MachineHealth) -> String {
        guard let ts = health.ts, ts > 0 else { return "Stale" }
        return "Stale since \(Date(timeIntervalSince1970: ts / 1000).formatted(date: .omitted, time: .shortened))"
    }

    /// "4 seats · trantor, trantor-duty".
    static func seatLine(count: Int, projects: [String]) -> String {
        let seats = count == 1 ? "1 seat" : "\(count) seats"
        return projects.isEmpty ? seats : "\(seats) · \(projects.joined(separator: ", "))"
    }
}

private struct MachinesList: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let store = model.fleet
        TimelineView(.periodic(from: .now, by: 15)) { tick in
            let rows = FleetMachine.rows(peers: store.peers, health: store.machineHealth,
                                         projects: model.projects.projects, now: tick.date)
            StandardReadState(freshness: store.freshness, hasContent: !rows.isEmpty,
                              recover: { FleetActivityRecovery.perform($0, model: model) { await store.refresh() } }) {
                LazyVStack(spacing: Space.md) {
                    ForEach(rows) { row in
                        MachineRow(machine: row.machine, health: row.health, healthStale: row.isStale(now: tick.date),
                                   seats: row.peers.count, projects: row.projects) { project in
                            model.open(.project(project, section: "crew"))
                        }
                        .readingRow(row.id)
                    }
                }
            } empty: {
                StandardEmptyState(title: "No machines",
                                   explanation: "No machine has reported health or a live session yet.",
                                   actionTitle: "Refresh") { Task { await store.refresh() } }
            }
        }
        .task { if !store.freshness.hasConfirmedData { await store.refresh() } }
    }
}

/// One machine: its name, whether it answers, load and memory when it reported them, and its seats.
/// The seat line opens the crew of a project that runs here.
private struct MachineRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let machine: String
    let health: MachineHealth?
    let healthStale: Bool
    let seats: Int
    let projects: [String]
    let openCrew: (String) -> Void

    var body: some View {
        let stateText = healthStale ? MachineMeters.staleText(health ?? MachineHealth(machine: machine))
            : health == nil ? "No health report" : "Answering"
        let seatLine = MachineMeters.seatLine(count: seats, projects: projects)
        VStack(alignment: .leading, spacing: Space.sm) {
            (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.xs)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Space.sm))) {
                Text(machine).font(.tHeadline).foregroundStyle(Palette.text).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(stateText).font(.tCallout.weight(.semibold)).foregroundStyle(healthStale ? Palette.warnText : health == nil ? Palette.muted : Palette.okText)
                    .lineLimit(1).fixedSize()
            }
            if let health {
                if let text = MachineMeters.loadText(health), let fraction = MachineMeters.loadFraction(health) {
                    MeterRow(label: "Load", value: text, fraction: fraction, tone: MachineMeters.tone(fraction, stale: healthStale))
                }
                if let text = MachineMeters.memoryText(health), let fraction = MachineMeters.memoryFraction(health) {
                    MeterRow(label: "Memory", value: text, fraction: fraction, tone: MachineMeters.tone(fraction, stale: healthStale))
                }
            }
            if projects.isEmpty {
                Text(seatLine).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1)
            } else {
                Menu {
                    ForEach(projects, id: \.self) { project in
                        Button("Open \(project) crew") { openCrew(project) }
                    }
                } label: {
                    Text(seatLine)
                        .font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1).truncationMode(.tail)
                        .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .accessibilityIdentifier("machines.crew.\(machine)")
            }
        }
        .padding(.horizontal, Space.lg).padding(.top, Space.lg).padding(.bottom, projects.isEmpty ? Space.lg : Space.xs)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(machine), \(stateText)")
        .accessibilityIdentifier("machines.row.\(machine)")
    }
}
