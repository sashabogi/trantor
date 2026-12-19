import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// Fleet: who is working, on which machine, at what cost. Large widths keep the selected seat in a
/// detail pane; phones push it. Selection lives in `AppModel.selectedSeat`, so a route, a rotation or a
/// fold lands on the same seat.
public struct FleetView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize

    public init() {}

    private var wide: Bool { sizeClass == .regular && !typeSize.isAccessibilitySize }

    public var body: some View {
        @Bindable var model = model
        let ordered = FleetSeatList.ordered(model.fleet.peers)
        Group {
            if wide && model.fleetSegment == .seats {
                DuoSplitView {
                    list
                } detail: {
                    if let peer = FleetSelection.peer(model.selectedSeat, in: ordered) {
                        FleetSeatDetail(peer: peer).id(peer.id)
                    } else {
                        FleetNoSeatSelected()
                    }
                }
            } else {
                list
            }
        }
        .background(Palette.bg)
        .toolbar { SettingsToolbar() }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: Binding(
            get: { wide ? nil : model.fleet.peers.first { $0.session == model.selectedSeat } },
            set: { model.selectedSeat = $0?.session }
        )) { FleetSeatDetail(peer: $0) }
        .refreshable { await refresh(model.fleetSegment) }
        .task(id: model.fleetSegment) {
            if model.fleetSegment == .cost, !model.usage.freshness.hasConfirmedData { await model.usage.refresh() }
            if model.fleetSegment != .cost, !model.fleet.freshness.hasConfirmedData { await model.fleet.refresh() }
        }
    }

    private var list: some View {
        @Bindable var model = model
        let ordered = FleetSeatList.ordered(model.fleet.peers)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.md) {
                ScreenHeading("Fleet", subtitle: FleetSeatList.summary(peers: model.fleet.peers, health: model.fleet.machineHealth, projects: model.projects.projects))
                    .accessibilityIdentifier("fleet.counts")
                Picker("Fleet", selection: $model.fleetSegment) {
                    Text("Seats").tag(FleetSegment.seats)
                    Text("Machines").tag(FleetSegment.machines)
                    Text("Usage").tag(FleetSegment.cost)
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("fleet.segment")
                if model.fleetSegment != .cost {
                    LiveUsageView(orchestratorOnly: true)
                }
                switch model.fleetSegment {
                case .seats: FleetSeatsList(selected: wide ? FleetSelection.peer(model.selectedSeat, in: ordered)?.id : nil)
                case .machines: MachinesView()
                case .cost: UsageContent()
                }
            }
            .padding(.horizontal, Space.lg).padding(.vertical, Space.md)
        }
        .accessibilityIdentifier("fleet.sessions")
    }

    private func refresh(_ segment: FleetSegment) async {
        switch segment {
        case .seats, .machines: await model.fleet.refresh()
        case .cost: await model.usage.refresh()
        }
    }
}

/// One project's seats in the Seats list.
struct FleetSeatGroup: Identifiable, Equatable {
    let project: String
    let peers: [Peer]
    var id: String { project }
    var title: String { project.isEmpty ? "No project" : project }
    var detail: String {
        let working = peers.filter { FleetSeatList.state($0) == .working }.count
        if working > 0 { return "\(working) working" }
        return peers.count == 1 ? "1 seat" : "\(peers.count) seats"
    }
}

/// How the Seats list reads the fleet: seats grouped by project, working seats first, and one line
/// per seat. Nothing here is estimated: a seat with no reported card says so.
enum FleetSeatList {
    static func state(_ peer: Peer) -> SeatDisplayState {
        switch FleetSeatPresentation.status(peer) {
        case .working: return .working
        case .waiting: return .waiting
        case .failed, .needsYou: return .blocked
        case .offline: return .offline
        case .ready, .idle, .done: return .ready
        }
    }

    /// Projects in name order (seats without a project last); inside a project, working seats first,
    /// then waiting and blocked, ready, offline, each by name. The order only changes when a seat's
    /// state does, so a refresh leaves the list where it was.
    static func groups(_ peers: [Peer]) -> [FleetSeatGroup] {
        Dictionary(grouping: peers, by: \.project)
            .map { project, seats in
                FleetSeatGroup(project: project, peers: seats.sorted {
                    (state($0).rank, $0.session) < (state($1).rank, $1.session)
                })
            }
            .sorted { ($0.project.isEmpty ? 1 : 0, $0.project) < ($1.project.isEmpty ? 1 : 0, $1.project) }
    }

    static func ordered(_ peers: [Peer]) -> [Peer] { groups(peers).flatMap(\.peers) }

    /// "#14998 Board and card sheet" from the open board when it holds the seat's card, else what the
    /// seat itself reports beyond its state word, else nil.
    static func cardLine(_ peer: Peer, cards: [Card]) -> String? {
        if let card = cards.first(where: {
            $0.project == peer.project && $0.assignee == peer.session && ["doing", "blocked"].contains($0.status)
        }) {
            return "#\(card.id) \(card.title)"
        }
        let reported = peer.status.trimmingCharacters(in: .whitespaces)
        let lowered = reported.lowercased()
        for word in ["working", "waiting", "blocked", "ready", "idle", "done", "offline", "stale"] where lowered.hasPrefix(word) {
            let rest = reported.dropFirst(word.count).trimmingCharacters(in: CharacterSet(charactersIn: " ·:-"))
            let line = rest.lowercased().hasPrefix("on ") ? String(rest.dropFirst(3)) : rest
            return line.isEmpty ? nil : line
        }
        return reported.isEmpty ? nil : reported
    }

    @MainActor static func display(_ peer: Peer, cards: [Card]) -> CrewSeatDisplay {
        CrewSeatDisplay(id: peer.session, name: CrewStore.spec(for: peer), vendor: peer.session,
                        state: state(peer), cardLine: cardLine(peer, cards: cards))
    }

    /// "8 seats · 3 working · 3 machines". Machines are the ones seats and health reports name.
    static func summary(peers: [Peer], health: [MachineHealth], projects: [Project] = []) -> String {
        let working = peers.filter { state($0) == .working }.count
        let machines = FleetMachine.rows(peers: peers, health: health, projects: projects).count
        return [peers.count == 1 ? "1 seat" : "\(peers.count) seats",
                "\(working) working",
                machines == 0 ? "" : machines == 1 ? "1 machine" : "\(machines) machines"]
            .filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

private extension SeatDisplayState {
    var rank: Int {
        switch self {
        case .working: return 0
        case .waiting, .blocked: return 1
        case .ready: return 2
        case .offline: return 3
        }
    }
}

/// The seat a selection names, else (large widths) the first seat so the pane is never blank.
enum FleetSelection {
    static func peer(_ selected: String?, in peers: [Peer]) -> Peer? {
        if let selected, let peer = peers.first(where: { $0.session == selected }) { return peer }
        return peers.first
    }
}

/// The status vocabulary for a seat. Presence and task state stay apart: an offline seat reads
/// Offline (not Failed), a failed health reads Failed whether or not the seat is still connected.
enum FleetSeatPresentation {
    static func status(_ peer: Peer) -> SeatStatus {
        if AuroraStandingState.hasFailed(peer) { return .failed }
        guard peer.online else { return .offline }
        let status = peer.status.lowercased()
        if status.hasPrefix("working") { return .working }
        if status.hasPrefix("waiting") || status.hasPrefix("blocked") { return .waiting }
        if status.hasPrefix("done") { return .done }
        if status.hasPrefix("ready") { return .ready }
        return .idle
    }

    static func presence(_ peer: Peer) -> String { peer.online ? "Online" : "Offline" }

    static func modelName(_ peer: Peer) -> String { peer.model.isEmpty ? peer.llm : peer.model }

    static func lastSeen(_ peer: Peer, now: Date = Date()) -> String {
        guard peer.lastSeen > 0 else { return "Last seen not reported" }
        return "Seen \(ActivityAge.text(millis: peer.lastSeen, now: now))"
    }

    static func collisionText(_ collision: JSONValue) -> String {
        let file = collision["file"]?.stringValue ?? "A file"
        let who: String
        if case .array(let names)? = collision["sessions"] {
            who = names.compactMap(\.stringValue).joined(separator: ", ")
        } else {
            who = ""
        }
        return who.isEmpty ? file : "\(file): \(who)"
    }
}

private struct FleetSeatsList: View {
    @Environment(AppModel.self) private var model
    let selected: String?

    var body: some View {
        let fleet = model.fleet
        VStack(alignment: .leading, spacing: Space.md) {
            if !fleet.collisions.isEmpty { FleetCollisionWarning(collisions: fleet.collisions) }
            StandardReadState(freshness: fleet.freshness, hasContent: !fleet.peers.isEmpty,
                              recover: { FleetActivityRecovery.perform($0, model: model) { await fleet.refresh() } }) {
                ListPanel {
                    ForEach(FleetSeatList.groups(fleet.peers)) { group in
                        ProjectGroupHeader(project: group.title, detail: group.detail)
                        ForEach(group.peers) { peer in
                            SeatListRow(seat: FleetSeatList.display(peer, cards: model.board.cards),
                                        trailing: peer.machine, selected: selected == peer.id) {
                                model.selectedSeat = peer.session
                            }
                            .accessibilityIdentifier("fleet.select.\(peer.id)")
                            .readingRow(peer.id)
                            if peer.id != group.peers.last?.id { Hairline().padding(.horizontal, Space.sm) }
                        }
                    }
                }
            } empty: {
                StandardEmptyState(title: "No seats", explanation: "Seats appear here when a project's crew is running.",
                                   actionTitle: "Open Projects") { model.destination = .projects }
            }
        }
    }
}

enum FleetSeatActions {
    @MainActor static func canControl(_ peer: Peer, host: String) -> Bool {
        let spec = CrewStore.spec(for: peer)
        return peer.kind == "agent" && !peer.project.isEmpty && peer.session != host &&
            spec != "orchestrator" && CrewStore.validSpec(spec)
    }
}

/// Swap and Stop for one seat. Stop is last and asks first; a seat the crew controls cannot act on
/// (an orchestrator, the host, a seat with no project) gets neither.
private struct FleetSeatControls: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    let peer: Peer
    @State private var stopping = false
    @State private var swapping = false

    var body: some View {
        let store = model.crew(project: peer.project)
        let machine = store.machines.first { $0.machine == peer.machine }
        let unavailable = machine.map { store.unavailableReason($0) } ?? "This seat's machine is not in the roster."
        let reason = unavailable ?? store.disabledReason
        let blocked = store.busy || reason != nil
        VStack(alignment: .leading, spacing: Space.sm) {
            (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: Space.sm)) : AnyLayout(HStackLayout(spacing: Space.sm))) {
                Button("Swap") {
                    store.select(machine: peer.machine)
                    swapping = store.selectedMachine == peer.machine
                }
                .buttonStyle(TrantorButtonStyle(.bordered, fullWidth: true))
                .disabled(blocked)
                .accessibilityIdentifier("fleet.swap")
                Button("Stop", role: .destructive) { stopping = true }
                    .buttonStyle(TrantorButtonStyle(.bordered, fullWidth: true))
                    .disabled(blocked)
                    .accessibilityIdentifier("fleet.stop")
            }
            if let reason { Text(reason).font(.tCaption).foregroundStyle(Palette.muted) }
            if let error = store.error { Text(error).font(.tCaption).foregroundStyle(Palette.badText) }
        }
        .sheet(isPresented: $swapping) {
            CrewRosterSheet(store: store, replacing: CrewStore.spec(for: peer))
        }
        .confirmationDialog("Stop \(CrewStore.spec(for: peer))?", isPresented: $stopping, titleVisibility: .visible) {
            Button("Cancel", role: .cancel) {}
            Button("Stop seat", role: .destructive) {
                Task {
                    store.select(machine: peer.machine)
                    guard store.selectedMachine == peer.machine else { return }
                    await store.command(.down, seats: [CrewStore.spec(for: peer)])
                }
            }
        } message: { Text("Stop this seat in \(peer.project) on \(peer.machine).") }
        .task { if !store.freshness.hasConfirmedData { await store.refresh() } }
    }
}

/// File collisions stay visible above the seats: two seats editing one file is a fleet-wide risk.
private struct FleetCollisionWarning: View {
    let collisions: [JSONValue]

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            Label { Text(collisions.count == 1 ? "1 file collision" : "\(collisions.count) file collisions") }
                icon: { Image.trantor(.warning) }
                .font(.tBody.weight(.semibold))
            ForEach(Array(collisions.enumerated()), id: \.offset) { _, collision in
                Text(FleetSeatPresentation.collisionText(collision)).font(.tDataSmall)
            }
        }
        .foregroundStyle(Palette.warnText)
        .padding(Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("fleet.collisions")
    }
}

private struct FleetNoSeatSelected: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            SeatAstronaut(vendor: .other(""), status: .idle, size: .s64, decorative: true)
            Text("No seat selected").font(.tTitle.weight(.semibold))
            Text("Choose a seat to see its state and message it.").font(.tBody).foregroundStyle(Palette.text2)
        }
        .padding(Space.lg)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct FleetSeatDetail: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.duoPane) private var inPane
    @Environment(AppModel.self) private var model
    let peer: Peer

    /// "trantor · MacBook-Example": where the seat is, leaving out what the hub did not report.
    static func placeLine(_ peer: Peer) -> String {
        [peer.project, peer.machine].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// The facts under the card, in reading order; an unreported fact is left out.
    static func facts(_ peer: Peer) -> [(label: String, value: String)] {
        [("Machine", peer.machine), ("Model", FleetSeatPresentation.modelName(peer)),
         ("Phase", peer.phase), ("Health", peer.health)].filter { !$0.1.isEmpty }
    }

    var body: some View {
        let status = FleetSeatPresentation.status(peer)
        let seat = FleetSeatList.display(peer, cards: model.board.cards)
        let host = model.crew(project: peer.project).host
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.md) {
                    SeatHeaderPanel(session: peer.session, name: seat.name, state: seat.state, status: status,
                                    project: peer.project, line: Self.placeLine(peer), titleIdentifier: "fleet.detail.title")
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Eyebrow(seat.state == .working ? "Working on" : "Card")
                        Text(seat.cardLine ?? SeatListRow.noCardLine).font(.tHeadline).foregroundStyle(Palette.text)
                            .fixedSize(horizontal: false, vertical: true)
                        Text(FleetSeatPresentation.lastSeen(peer)).font(.tCallout).foregroundStyle(Palette.text2)
                    }
                    .padding(Space.lg)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
                    let facts = Self.facts(peer)
                    if !facts.isEmpty {
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: Space.md, alignment: .topLeading),
                                                 count: typeSize.isAccessibilitySize ? 1 : 2),
                                  alignment: .leading, spacing: Space.md) {
                            ForEach(facts, id: \.label) { fact in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(fact.label).font(.tCaption).foregroundStyle(Palette.muted)
                                    Text(fact.value).font(.tBody).foregroundStyle(Palette.text).lineLimit(1).truncationMode(.middle)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityElement(children: .combine)
                            }
                        }
                        .padding(Space.lg)
                        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
                    }
                    if FleetSeatActions.canControl(peer, host: host) { FleetSeatControls(peer: peer) }
                }
                .padding(Space.lg)
            }
            .scrollDismissesKeyboard(.interactively)
            ActivityMessageComposer(draftKey: "fleet.draft.\(peer.session)", recipient: peer.session) { text in
                await model.inbox.send(to: peer.session, text: text, project: peer.project.isEmpty ? nil : peer.project)
            }
            .id(peer.session)
            .modifier(DuoFoldClear())
        }
        .background(Palette.bg)
        // Beside the list the header card already names the seat; a bar title would sit over the list.
        .navigationTitle(inPane ? "" : seat.name)
        .navigationBarTitleDisplayMode(.inline)
    }

}

/// Who a detail pane is about: the live head, the name, where the seat is and its state.
struct SeatHeaderPanel: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let session: String
    let name: String
    let state: SeatDisplayState
    let status: SeatStatus
    let project: String
    let line: String
    var titleIdentifier = "seat.header.title"

    var body: some View {
        (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.sm)) : AnyLayout(HStackLayout(alignment: .center, spacing: Space.md))) {
            SeatAstronaut(seat: session, state: state, size: .s44, name: name,
                          surface: Palette.panel2, decorative: true, showsStateMark: false)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.tTitle).foregroundStyle(Palette.text).lineLimit(1)
                    .accessibilityIdentifier(titleIdentifier)
                if !line.isEmpty {
                    HStack(spacing: Space.sm) {
                        if !project.isEmpty { ProjectMark(project) }
                        Text(line).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1).truncationMode(.tail)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            StatusGlyph(status)
        }
        .padding(Space.lg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
    }
}

/// Cost on its own, for the old `cost` route's preview and tests.
public struct CostView: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        ScrollView {
            CostContent().padding(.horizontal, Space.lg).padding(.vertical, Space.md)
        }
        .background(Palette.bg)
        .navigationTitle("Cost")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.cost.refresh() }
    }
}

/// Provider balance text. A failed or missing amount is Unavailable, never zero; a subscription
/// without a reported balance says so instead of showing a number.
enum CostAmount {
    static func isSubscription(_ entry: BalanceEntry) -> Bool {
        [entry.plan, entry.kind].contains { $0.lowercased().contains("subscription") }
    }

    static func text(_ entry: BalanceEntry) -> String {
        if !entry.ok { return "Unavailable" }
        if let remaining = entry.remaining {
            return remaining.formatted(.currency(code: entry.currency.isEmpty ? "USD" : entry.currency))
        }
        if let percent = entry.remainingPct { return "\(Int(percent.rounded()))% left" }
        return isSubscription(entry) ? "Subscription" : "Unavailable"
    }

    static func state(_ entry: BalanceEntry) -> String? {
        if !entry.ok { return "The balance could not be read" }
        if entry.low { return "Low balance" }
        if entry.remaining == nil && entry.remainingPct == nil && !isSubscription(entry) { return "No amount reported" }
        return nil
    }

    /// The share of the plan already used, 0 to 1, from the reported percentage or the fullest usage
    /// window. Nil when the hub reported neither: no bar is drawn then.
    static func usedFraction(_ entry: BalanceEntry) -> Double? {
        guard entry.ok else { return nil }
        if let left = entry.remainingPct { return min(1, max(0, (100 - left) / 100)) }
        guard let used = entry.windows.compactMap(\.usedPct).max() else { return nil }
        return min(1, max(0, used / 100))
    }

    /// The headline figure: what `text` says, or the share left of the fullest window when only
    /// windows were reported.
    static func headline(_ entry: BalanceEntry) -> String {
        if entry.ok, entry.remaining == nil, entry.remainingPct == nil, let used = usedFraction(entry) {
            return "\(Int(((1 - used) * 100).rounded()))% left"
        }
        return text(entry)
    }

    static func tone(_ entry: BalanceEntry) -> MeterTone {
        if !entry.ok { return .critical }
        if let used = usedFraction(entry), used >= 1 { return .critical }
        return entry.low ? .warning : .normal
    }

    /// When the plan resets, when the hub says: the entry's own time, else the fullest window's.
    static func reset(_ entry: BalanceEntry) -> Date? {
        let millis = entry.resetTime ?? entry.windows.filter { $0.usedPct != nil }
            .max { ($0.usedPct ?? 0) < ($1.usedPct ?? 0) }?.resetsAt
        guard let millis, millis > 0 else { return nil }
        return Date(timeIntervalSince1970: millis / 1000)
    }

    /// "resets in 38 hours", "resets in 2 days"; nil once the time has passed.
    static func resetText(_ date: Date, now: Date = Date()) -> String? {
        let seconds = date.timeIntervalSince(now)
        guard seconds > 0 else { return nil }
        if seconds < 3600 { return "resets in \(max(1, Int(seconds / 60))) min" }
        if seconds < 48 * 3600 {
            let hours = Int((seconds / 3600).rounded())
            return hours == 1 ? "resets in 1 hour" : "resets in \(hours) hours"
        }
        return "resets in \(Int((seconds / 86400).rounded())) days"
    }

    /// The word that leads the last line when the plan needs attention.
    static func alert(_ entry: BalanceEntry) -> String? {
        if !entry.ok { return nil }
        if let used = usedFraction(entry), used >= 1 { return "Used up" }
        return entry.low ? "Low" : nil
    }

    /// The rest of the last line: the reset when one is reported, else what kind of balance this is.
    static func note(_ entry: BalanceEntry, now: Date = Date()) -> String {
        if let state = state(entry), alert(entry) == nil, !entry.ok || usedFraction(entry) == nil { return state }
        if let date = reset(entry), let text = resetText(date, now: now) { return text }
        if entry.remaining != nil { return "Prepaid credit" }
        return ""
    }

    static func accessibilityText(_ entry: BalanceEntry, now: Date = Date()) -> String {
        let name = entry.label.isEmpty ? entry.provider : entry.label
        let plan = entry.plan.isEmpty ? entry.kind : entry.plan
        return [name, plan, headline(entry), alert(entry) ?? "", note(entry, now: now)]
            .reduce(into: [String]()) { if !$1.isEmpty && !$0.contains($1) { $0.append($1) } }
            .joined(separator: ", ")
    }
}

struct CostContent: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let cost = model.cost
        VStack(alignment: .leading, spacing: Space.md) {
            if cost.lowCount > 0 {
                Label { Text(cost.lowCount == 1 ? "1 provider running low" : "\(cost.lowCount) providers running low") }
                    icon: { Image.trantor(.warning) }
                    .font(.tCallout)
                    .foregroundStyle(Palette.warnText)
                    .accessibilityIdentifier("cost.low")
            }
            StandardReadState(freshness: cost.freshness, hasContent: !cost.entries.isEmpty,
                              recover: { FleetActivityRecovery.perform($0, model: model) { await cost.refresh() } }) {
                LazyVStack(spacing: Space.md) {
                    ForEach(cost.entries) { CostRow(entry: $0).readingRow($0.id) }
                }
            } empty: {
                StandardEmptyState(title: "No balances",
                                   explanation: "The hub has no provider balances yet. A Mac running Trantor sends them.",
                                   actionTitle: "Refresh") { Task { await cost.refresh() } }
            }
        }
    }
}

/// One provider: its name and plan, what is left, how much is used, and when it resets.
private struct CostRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let entry: BalanceEntry

    var body: some View {
        let plan = entry.plan.isEmpty ? entry.kind : entry.plan
        let tone = CostAmount.tone(entry)
        let inkColor: Color = tone == .critical ? Palette.badText : tone == .warning ? Palette.warnText : Palette.text
        VStack(alignment: .leading, spacing: Space.sm) {
            (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.xs)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Space.sm))) {
                Text(entry.label.isEmpty ? entry.provider : entry.label).font(.tHeadline).foregroundStyle(Palette.text).lineLimit(1)
                Text(plan).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(CostAmount.headline(entry)).font(.tHeadline).foregroundStyle(inkColor).lineLimit(1).fixedSize()
            }
            if let used = CostAmount.usedFraction(entry) {
                MeterRow(label: "Used", value: "\(Int((used * 100).rounded()))%", fraction: used, tone: tone)
            }
            let alert = CostAmount.alert(entry), note = CostAmount.note(entry)
            if alert != nil || !note.isEmpty {
                HStack(spacing: Space.xs) {
                    if let alert {
                        Text(alert).foregroundStyle(inkColor)
                        if !note.isEmpty { Text("·").accessibilityHidden(true) }
                    }
                    Text(note).lineLimit(1)
                }
                .font(.tCallout).foregroundStyle(Palette.text2)
            }
        }
        .padding(Space.lg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(CostAmount.accessibilityText(entry))
        .accessibilityIdentifier("cost.row.\(entry.provider)")
    }
}

/// What a read failure's recovery does here: Retry reads again; pairing and access problems open
/// Settings instead of repeating a doomed request.
enum FleetActivityRecovery {
    @MainActor static func perform(_ recovery: FailureRecovery, model: AppModel, retry: @escaping @MainActor () async -> Void) {
        switch recovery {
        case .retry: Task { await retry() }
        case .pairAgain, .openSettings: model.selection = .settings
        case .goBack: break
        }
    }
}

/// "3 min ago" from hub milliseconds or a date.
enum ActivityAge {
    static func text(millis: Double, now: Date = Date()) -> String {
        text(date: Date(timeIntervalSince1970: millis / 1000), now: now)
    }

    static func text(date: Date, now: Date = Date()) -> String {
        if abs(now.timeIntervalSince(date)) < 60 { return "just now" }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: date, relativeTo: now)
    }
}

#Preview("Fleet") {
    NavigationStack { FleetView() }.environment(DemoData.model()).trantorTheme()
}

#Preview("Cost") {
    NavigationStack { CostView() }.environment(DemoData.model()).trantorTheme()
}
