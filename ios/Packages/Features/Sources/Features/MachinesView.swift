import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// Fleet Machines: one card per machine in the crew roster, with the load and memory it last
/// reported. The roster is read through an existing project's crew store (the roster is the same for
/// every project) and each machine links to its projects' crew; nothing here starts a seat.
struct MachinesView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let project = MachinesSource.project(projects: model.projects.projects, peers: model.fleet.peers) {
            MachinesList(store: model.crew(project: project))
        } else {
            StandardEmptyState(title: "No projects yet",
                               explanation: "Machines report through a project's crew. Open Projects to choose one.",
                               actionTitle: "Open Projects") { model.destination = .projects }
        }
    }
}

enum MachinesSource {
    /// The project whose crew store reads the roster: the first known project, else a seat's project.
    static func project(projects: [Project], peers: [Peer]) -> String? {
        projects.first(where: { !$0.project.isEmpty })?.project ?? peers.first(where: { !$0.project.isEmpty })?.project
    }

    /// Projects with a seat on this machine, so the row can open each project's crew.
    static func projects(on machine: String, peers: [Peer]) -> [String] {
        Array(Set(peers.filter { $0.machine == machine && !$0.project.isEmpty }.map(\.project))).sorted()
    }

    /// "Answering · roster 3 min ago", or the store's stale reason. Never claims a fresh roster the
    /// machine did not report.
    static func freshness(_ machine: CrewRosterMachine, staleReason: String?, now: Date = Date()) -> (fresh: Bool, text: String) {
        if let staleReason { return (false, "Stale · \(staleReason)") }
        return (true, "Answering · roster \(ActivityAge.text(millis: machine.updatedAt, now: now))")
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
    let store: CrewStore

    var body: some View {
        StandardReadState(freshness: store.freshness, hasContent: !store.machines.isEmpty,
                          recover: { FleetActivityRecovery.perform($0, model: model) { await store.refresh() } }) {
            LazyVStack(spacing: Space.md) {
                ForEach(store.machines) { machine in
                    MachineRow(machine: machine, staleReason: store.staleReason(machine),
                               health: model.fleet.machineHealth.first { $0.machine == machine.machine },
                               seats: model.fleet.peers.filter { $0.machine == machine.machine }.count,
                               projects: MachinesSource.projects(on: machine.machine, peers: model.fleet.peers)) { project in
                        model.open(.project(project, section: "crew"))
                    }
                    .readingRow(machine.id)
                }
            }
        } empty: {
            StandardEmptyState(title: "No machines",
                               explanation: "No machine has reported a crew roster. Open Trantor on your Mac or turn on the crew relay.",
                               actionTitle: "Refresh") { Task { await store.refresh() } }
        }
        .task { if !store.freshness.hasConfirmedData { await store.refresh() } }
    }
}

/// One machine: its name, whether it answers, load and memory when it reported them, and its seats.
/// The seat line opens the crew of a project that runs here.
private struct MachineRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let machine: CrewRosterMachine
    let staleReason: String?
    let health: MachineHealth?
    let seats: Int
    let projects: [String]
    let openCrew: (String) -> Void

    var body: some View {
        let healthStale = health?.stale == true
        let stale = staleReason != nil || healthStale
        let stateText = healthStale ? MachineMeters.staleText(health ?? MachineHealth(machine: machine.machine))
            : staleReason != nil ? "Stale" : "Answering"
        let seatLine = MachineMeters.seatLine(count: seats, projects: projects)
        VStack(alignment: .leading, spacing: Space.sm) {
            (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.xs)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Space.sm))) {
                Text(machine.machine).font(.tHeadline).foregroundStyle(Palette.text).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(stateText).font(.tCallout.weight(.semibold)).foregroundStyle(stale ? Palette.warnText : Palette.okText)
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
            if let staleReason, !healthStale {
                Text(staleReason).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1)
            }
            if projects.isEmpty {
                Text(seatLine).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1)
            } else {
                Menu {
                    ForEach(projects, id: \.self) { project in
                        Button("Open \(project) crew") { openCrew(project) }
                    }
                } label: {
                    Text(healthStale ? "\(seatLine) · numbers are the last it reported" : seatLine)
                        .font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1).truncationMode(.tail)
                        .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .accessibilityIdentifier("machines.crew.\(machine.machine)")
            }
        }
        .padding(.horizontal, Space.lg).padding(.top, Space.lg).padding(.bottom, projects.isEmpty ? Space.lg : Space.xs)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(machine.machine), \(stateText)")
        .accessibilityIdentifier("machines.row.\(machine.machine)")
    }
}
