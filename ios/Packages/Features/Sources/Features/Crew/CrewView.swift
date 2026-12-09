import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

struct CrewView: View {
    @Environment(\.duoPane) private var inPane
    @Environment(AppModel.self) private var model
    let store: CrewStore
    var seatsOnly = false
    @State private var picker: CrewPicker?
    @State private var stopCrew = false
    @State private var selectedSeat: Peer?
    /// The tiles in the order last drawn, and whether the reader is at the top of them.
    @State private var drawnOrder: [String] = []
    @State private var atTop = true
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.duoTyping) private var typing

    var body: some View {
        crewList
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Palette.bg)
        .navigationTitle(inPane ? "" : "Crew")
        .navigationBarTitleDisplayMode(.inline)
        .task { await store.refresh(); await store.refreshCommands(); await model.board.load(project: store.project) }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await store.refresh(); await store.refreshCommands() } }
        }
        .refreshable { await store.refresh(); await store.refreshCommands() }
        .sheet(item: $selectedSeat) { peer in
            NavigationStack {
                CrewSeatSheet(peer: peer, store: store)
            }
            .environment(\.duoPane, false)
            .trantorTheme()
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
        }
        .sheet(item: $picker) { selection in
            CrewRosterSheet(store: store, replacing: selection.from)
                .environment(\.duoPane, false)
        }
        .alert("Stop the crew?", isPresented: $stopCrew) {
            Button("Cancel", role: .cancel) {}
            Button("Stop the crew", role: .destructive) { Task { await store.command(.down) } }
        } message: { Text("Stop every crew seat in \(store.project).") }
    }

    private var visibleSeats: [Peer] {
        CrewPresentation.ordered(store.seats + store.fleet.peers.filter {
            $0.project == store.project && $0.kind == "claude"
        }, cards: model.board.cards)
    }

    /// Seats where the reader last saw them: away from the top a seat that arrives takes the cell
    /// after the last one, so no tile changes cells under the reader.
    private var shownSeats: [Peer] { CrewPresentation.held(visibleSeats, order: drawnOrder, atTop: atTop) }

    private var crewList: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.sm) {
                if store.fleet.freshness.hasConfirmedData { Text("\(visibleSeats.count) seats · \(visibleSeats.filter { ProjectCrewDisplay.seat($0, cards: model.board.cards).state == .working }.count) working").font(.tCallout) }
                if typing {
                    let waiting = model.decisions.items.filter { $0.project == store.project }.count
                    if waiting > 0 {
                        Button { model.selection = .decisions } label: { Label { Text("\(waiting) waiting on you") } icon: { Image.trantor(.check) } }
                            .buttonStyle(AuroraButtonStyle())
                    }
                }
                if !typing, !seatsOnly, !store.machines.isEmpty { machinePicker }
                if !typing && !seatsOnly {
                    ViewThatFits(in: .horizontal) {
                        HStack { controls }
                        VStack(alignment: .leading, spacing: Space.sm) { controls }
                    }
                    .disabled(store.busy || store.disabledReason != nil)
                }
                if let reason = store.disabledReason { Text(reason).font(.tCallout).foregroundStyle(Palette.textDim).padding(Space.md).auroraPanel() }
                StandardReadState(freshness: store.freshness, hasContent: true, recover: { recovery in
                    if recovery == .retry { Task { await store.refresh() } }
                    else { model.settingsSelected = true }
                }) { EmptyView() } empty: { EmptyView() }
                if store.fleet.freshness.isStale { FreshnessBanner(freshness: store.fleet.freshness) }
                if let error = store.error { Label { Text(error) } icon: { Image.trantor(.warning) }.foregroundStyle(Palette.down).padding(Space.md).auroraPanel() }
                if store.sending {
                    HStack { ProgressView(); Text("Confirming command…").font(.tCallout) }.padding(Space.md).auroraPanel()
                }
                ForEach(store.commands) { CrewCommandBanner(command: $0) }
                if store.fleet.freshness.hasConfirmedData && store.seats.isEmpty {
                    StageEmpty("No crew seats", systemImage: "person.3", message: "Add seats to work on this project.").padding(Space.md).auroraPanel()
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: typeSize.isAccessibilitySize ? 240 : 140), spacing: Space.sm)], spacing: Space.sm) {
                    ForEach(shownSeats) { peer in
                        Button { selectedSeat = peer } label: {
                            CrewSeatTile(seat: ProjectCrewDisplay.seat(peer, cards: model.board.cards))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("crew.row.\(CrewStore.spec(for: peer))")
                        .readingRow(peer.id)
                    }
                }
                Text("Choose a seat to see its work.").font(.tCallout).foregroundStyle(Palette.text2)
                if !typing && !seatsOnly {
                    Button("Stop the crew…", role: .destructive) { stopCrew = true }
                        .frame(minHeight: HitTarget.minimum)
                        .disabled(store.busy || store.disabledReason != nil)
                        .accessibilityIdentifier("crew.stopAll")
                }
            }
            .padding(.horizontal, Space.lg).padding(.vertical, Space.md)
            .onReaderAtTop { atTop = $0 }
        }
        .onChange(of: shownSeats.map(\.id), initial: true) { _, order in drawnOrder = order }
    }

    /// #13918: the machine the crew commands go to; a machine whose roster went stale is shown
    /// but can't be picked, with the reason.
    private var machinePicker: some View {
        Menu {
            ForEach(store.machines) { machine in
                let stale = store.unavailableReason(machine)
                Button { store.select(machine: machine.machine) } label: {
                    if machine.machine == store.selectedMachine { Label { Text(machine.machine) } icon: { Image.trantor(.check) } }
                    else { Text(machine.machine) }
                    if let stale { Text("Stale · \(stale)") }
                    else { Text("Fresh") }
                    if machine.updatedAt > 0 { Text("Last seen \(Date(timeIntervalSince1970: machine.updatedAt / 1000).formatted(date: .abbreviated, time: .shortened))") }
                }
                // #14923: stale, or unlabelled while another machine answers, can't be a target.
                .disabled(stale != nil)
                .accessibilityIdentifier("crew.machine.\(machine.machine)")
            }
        } label: {
            Label { Text(store.selectedMachine.isEmpty ? "Choose a machine" : "Runs on \(store.selectedMachine)").lineLimit(1) } icon: { Image.trantor(.machines) }
        }
        .buttonStyle(AuroraButtonStyle())
        .disabled(store.busy)
        .accessibilityIdentifier("crew.machine")
    }

    @ViewBuilder private var controls: some View {
        Button { picker = CrewPicker() } label: { Label { Text("Add or swap seat") } icon: { Image.trantor(.add) } }
            .buttonStyle(AuroraButtonStyle(.primary)).accessibilityIdentifier("crew.add")

    }

}

@MainActor
enum CrewPresentation {
    static func canControl(_ peer: Peer) -> Bool {
        peer.kind == "agent" && CrewStore.validSpec(CrewStore.spec(for: peer))
    }

    /// `sorted` as a reader away from the top keeps seeing it: seats already drawn keep their order,
    /// seats that arrived follow them. At the top, or before anything is drawn, the sorted order stands.
    static func held(_ sorted: [Peer], order: [String], atTop: Bool) -> [Peer] {
        guard !atTop, !order.isEmpty else { return sorted }
        let byID = Dictionary(sorted.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let drawn = Set(order)
        return order.compactMap { byID[$0] } + sorted.filter { !drawn.contains($0.id) }
    }

    static func ordered(_ peers: [Peer], cards: [Card]) -> [Peer] {
        let ids = ProjectCrewDisplay.ordered(peers.map { ProjectCrewDisplay.seat($0, cards: cards) }).map(\.id)
        let byID = Dictionary(peers.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return ids.compactMap { byID[$0] }
    }
}

private struct CrewPicker: Identifiable {
    var from: String?
    var id: String { from ?? "add" }
}

private struct CrewCommandBanner: View {
    let command: CrewCommandStatus
    @State private var expanded = false
    private var color: Color {
        switch command.status {
        case "done": Palette.up
        case "failed", "expired": Palette.down
        default: Palette.text2
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            HStack {
                if !command.isFinal { ProgressView() }
                Chip(command.label, color: color)
                Spacer()
                Mono("#\(command.id)", color: Palette.textDim)
            }
            if !command.error.isEmpty { Text(command.error).font(.tCallout).foregroundStyle(Palette.down) }
            if command.status == "expired", command.error.isEmpty {
                Text("No Mac picked up this command. Open Trantor on your Mac.").font(.tCallout).foregroundStyle(Palette.textDim)
            }
            if !command.output.isEmpty {
                DisclosureGroup("CLI output", isExpanded: $expanded) {
                    WellField("Output", text: .constant(command.output), mono: true, axis: .vertical)
                        .allowsHitTesting(false)
                        .accessibilityLabel("CLI output: \(command.output)")
                }.font(.tCallout).tint(Palette.accent)
            }
        }.padding(Space.md).auroraPanel()
    }
}

struct CrewRosterSheet: View {
    @Environment(AppModel.self) private var model
    let store: CrewStore
    let replacing: String?
    @State private var selected: Set<String> = []
    @State private var confirmCost = false
    @State private var confirmDiscard = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Space.md) {
                    if let replacing { Text("Replace \(replacing) with a seat from this Mac.").font(.tCallout).foregroundStyle(Palette.textDim) }
                    if store.freshness.isStale { FreshnessBanner(freshness: store.freshness) }
                    if let error = store.error { Text(error).font(.tCallout).foregroundStyle(Palette.down).padding(Space.md).auroraPanel() }
                    if store.roster.isEmpty {
                        StageEmpty("No roster available", systemImage: "person.3", message: "Open Trantor on your Mac to publish its available seats.").padding(Space.md).auroraPanel()
                    }
                    ForEach(store.roster) { seat in
                        Button { toggle(seat.launchSpec) } label: { rosterRow(seat) }
                            .buttonStyle(.plain).accessibilityIdentifier("crew.roster.\(seat.agent)")
                            .disabled(!seat.available || seat.agent == replacing || store.busy ||
                                      (replacing == nil && selected.count >= 6 && !selected.contains(seat.launchSpec)))
                            .accessibilityAddTraits(selected.contains(seat.launchSpec) ? .isSelected : [])
                    }
                }.padding(Space.lg)
            }
            .auroraScreen(model.standingState(for: store).wash)
            .navigationTitle(replacing == nil ? "Add seats" : "Swap seat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                cancelToolbarItem
            }
            .safeAreaInset(edge: .bottom) {
                Button(replacing == nil ? "Add selected seats" : "Swap seat") {
                    if store.needsCostConfirmation(seats: Array(selected)) { confirmCost = true }
                    else { submit(costConfirmed: false) }
                }
                .buttonStyle(AuroraButtonStyle(.primary)).accessibilityIdentifier("crew.submit")
                .disabled(selected.isEmpty || store.busy || store.disabledReason != nil)
                .padding(Space.lg)
                .frame(maxWidth: .infinity)
                .background(AuroraSurface(shape: Rectangle()))
            }
            .task { await store.refresh() }
            .refreshable { await store.refresh() }
            .alert("This seat costs money per token", isPresented: $confirmCost) {
                Button("Confirm cost and continue") { submit(costConfirmed: true) }
                Button("Cancel", role: .cancel) {}
            } message: { Text("\(selectedLabels) includes a metered seat. Usage is billed to its API plan.") }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(!selected.isEmpty || store.busy)
        .confirmationDialog("Discard seat selection?", isPresented: $confirmDiscard) {
            Button("Keep editing", role: .cancel) {}
            Button("Discard selection", role: .destructive) { dismiss() }
        }
    }

    private var cancelToolbarItem: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("Cancel") {
                if selected.isEmpty { dismiss() } else { confirmDiscard = true }
            }
        }
    }

    private func rosterRow(_ seat: RosterSeat) -> some View {
        HStack(spacing: Space.md) {
            Image.trantor(selected.contains(seat.launchSpec) ? .checkSquare : .square).foregroundStyle(Palette.accent)
            SeatAstronaut(seat: seat.agent, status: seat.available ? .ready : .offline, decorative: true)
            VStack(alignment: .leading, spacing: Space.sm) {
                Text(seat.label.isEmpty ? seat.agent : seat.label).font(.tHeadline).foregroundStyle(Palette.text)
                if !seat.plan.isEmpty { Text(seat.plan).font(.tCallout).foregroundStyle(Palette.textDim) }
                if !seat.available {
                    Text(seat.reason.isEmpty ? "Unavailable on this Mac" : seat.reason).font(.tCaption).foregroundStyle(Palette.amber)
                }
            }
            Spacer()
            if seat.metered { Chip("$", color: Palette.text2).accessibilityLabel("Metered, costs money per token") }
        }.padding(Space.md).auroraPanel()
    }

    private var selectedLabels: String {
        store.roster.filter { selected.contains($0.launchSpec) }
            .map { $0.label.isEmpty ? $0.agent : $0.label }.joined(separator: ", ")
    }

    private func toggle(_ spec: String) {
        if selected.contains(spec) { selected.remove(spec) }
        else if replacing != nil { selected = [spec] }
        else if selected.count < 6 { selected.insert(spec) }
    }

    private func submit(costConfirmed: Bool) {
        Task {
            let sent: Bool
            if let replacing {
                sent = await store.command(.swap, from: replacing, to: selected.first, costConfirmed: costConfirmed)
            } else {
                sent = await store.command(.up, seats: selected.sorted(), costConfirmed: costConfirmed)
            }
            if sent { dismiss() }
        }
    }
}
