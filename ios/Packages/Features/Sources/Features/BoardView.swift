import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

enum BoardPresentation {
    static let statuses = ["needsYou", "doing", "testing", "blocked", "todo", "failed", "other", "done"]
    static let filters = ["", "needsYou", "blocked", "doing", "testing", "todo", "done", "failed"]

    static func title(_ status: String) -> String { status == "needsYou" ? "Needs you" : status == "doing" ? "Working" : status.capitalized }

    static func lane(_ cards: [Card], status: String) -> [Card] {
        if status == "needsYou" { return cards.filter { $0.status == "failed" } }
        if status == "other" { return cards.filter { !statuses.contains($0.status) } }
        return cards.filter { $0.status == status }
    }

    static func unlinkedDecisions(_ decisions: [DecisionItem], project: String) -> Int {
        // These decision models have no card reference; matching IDs or prose would invent a link.
        decisions.filter { $0.project == project }.count
    }

    static func rows(_ cards: [Card], query: String) -> [Card] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return cards.filter {
            query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
                || "#\($0.id)".contains(query) || $0.assignee.localizedCaseInsensitiveContains(query)
        }.sorted { $0.id < $1.id }
    }
}

struct BoardRequest: Identifiable {
    let id: String
    let title: String
    let kind: String
    let requester: String?

    @MainActor static func pending(project: String, model: AppModel) -> [BoardRequest] {
        let decisions = model.decisions.items.filter { $0.project == project }.map { item in
            let summary = NowDecisionSummary(item: item)
            return BoardRequest(id: item.id, title: summary.title, kind: summary.kind, requester: summary.requester)
        }
        let requests = (model.terminalRequests + model.questionRequests).filter { $0.project == project }
        return decisions + requests.map { BoardRequest(id: $0.id, title: $0.title, kind: $0.kind, requester: nil) }
    }
}

public struct BoardView: View {
    @Environment(AppModel.self) private var model
    let project: String
    var open: ((Card) -> Void)?
    @State private var selectedLane = ""
    @State private var query = ""
    @State private var selectedCard: Card?
    @State private var showsDone = false
    @State private var filtering = false

    public init(project: String, open: ((Card) -> Void)? = nil) {
        self.project = project
        self.open = open
    }

    public var body: some View {
        let board = model.board
        let cards = board.project == project ? board.cards : []
        let notification = board.notificationCard.flatMap { request in
            request.project == project ? cards.first { $0.id == request.id } : nil
        }
        let rows = BoardPresentation.rows(cards, query: query)
        let requests = BoardRequest.pending(project: project, model: model)
        let decisions = requests.count
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.sm) {
                HStack { ConversationMark(name: project); Text(project).font(.subheadline) }
                Text("Board").font(.title.bold())
                let waiting = decisions + BoardPresentation.lane(cards, status: "needsYou").count
                if waiting > 0 {
                    Label("\(waiting) need you", systemImage: "exclamationmark.triangle")
                        .font(.subheadline.bold()).foregroundStyle(Palette.warnText)
                }
                if filtering {
                    BoardSummary(cards: cards, decisions: decisions)
                    BoardLanePicker(options: filters(cards), selection: $selectedLane)
                    HStack(spacing: Space.sm) {
                        Image.trantor(.search).accessibilityHidden(true)
                        TextField("Search cards", text: $query)
                            .font(.body).autocorrectionDisabled().textInputAutocapitalization(.never)
                            .accessibilityIdentifier("board.search")
                    }
                    .padding(Space.sm).frame(minHeight: HitTarget.minimum)
                    .background(Palette.raised, in: Capsule())
                }
                if board.freshness.isStale { FreshnessBanner(freshness: board.freshness) }
                if let error = board.writeError { Text(error).font(.tCallout).foregroundStyle(Palette.down) }
                // Stale covers a failure and its retry, so the panel does not leave while the retry is in flight.
                if board.cards.isEmpty || board.freshness.isStale {
                    StandardReadState(freshness: board.freshness, hasContent: !board.cards.isEmpty, recover: { recovery in
                        if recovery == .retry { Task { await board.load(project: project) } }
                        else { model.settingsSelected = true }
                    }, showsStaleLine: false) { EmptyView() } empty: {
                        StandardEmptyState(title: "No cards", explanation: "Cards published by your hub appear here.", actionTitle: "Refresh") {
                            Task { await board.load(project: project) }
                        }
                    }
                }
                ForEach(BoardPresentation.statuses, id: \.self) { status in
                    let lane = BoardPresentation.lane(rows, status: status)
                    if (!lane.isEmpty || (status == "needsYou" && decisions > 0))
                        && (selectedLane == status || (selectedLane.isEmpty && status != "failed")) {
                        Section {
                            if status == "needsYou" && decisions > 0 {
                                ForEach(requests) { item in
                                    Button {
                                        model.openProjectSection = nil
                                        model.open(.decision(item.id))
                                    } label: {
                                        HStack {
                                            if let requester = item.requester {
                                                SeatAstronaut(seat: requester, status: .needsYou, size: .s32, decorative: true)
                                            } else {
                                                Image(systemName: "questionmark.bubble").foregroundStyle(Palette.warnText)
                                            }
                                            VStack(alignment: .leading) {
                                                Text(item.title).font(.headline)
                                                Text(item.kind).font(.footnote).foregroundStyle(Palette.muted)
                                            }.frame(maxWidth: .infinity, alignment: .leading)
                                        }
                                        .padding(.horizontal, Space.md).padding(.vertical, Space.sm)
                                        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
                                    }.buttonStyle(.plain).accessibilityIdentifier("board.decisions.\(item.id)")
                                }
                            }
                            if status != "done" || showsDone || selectedLane == "done" {
                                ForEach(lane) { card in
                                    Button {
                                        if let open { open(card) } else { selectedCard = card }
                                    } label: { CardRow(card: card) }
                                    .buttonStyle(.plain)
                                    .readingRow(card.id)
                                }
                            }
                        } header: {
                            if status == "done" && selectedLane.isEmpty {
                                Button { showsDone.toggle() } label: {
                                    HStack {
                                        Text("Done · \(lane.count)")
                                        Spacer()
                                        Text(showsDone ? "Hide" : "Show")
                                    }.font(.tCallout).frame(minHeight: HitTarget.minimum)
                                }.buttonStyle(.plain).accessibilityIdentifier("board.done.toggle")
                            } else {
                                Text("\(BoardPresentation.title(status)) · \(lane.count + (status == "needsYou" ? decisions : 0))").font(.tHeadline)
                                    .foregroundStyle(laneColor(status)).accessibilityAddTraits(.isHeader)
                            }
                        }
                    }
                }
                if !board.cards.isEmpty && (selectedLane.isEmpty ? rows : BoardPresentation.lane(rows, status: selectedLane)).isEmpty && !(selectedLane == "needsYou" && decisions > 0) {
                    StandardEmptyState(title: "cards", explanation: "No cards match this search and filter.", actionTitle: "Clear filters", action: {
                        query = ""; selectedLane = ""
                    }, filtered: true)
                }
            }
            .padding(Space.md)
        }
        .background(Palette.bg)
        .navigationTitle("")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    filtering.toggle()
                    if !filtering { selectedLane = ""; query = "" }
                } label: { Label("Search and filter", systemImage: "line.3.horizontal.decrease.circle") }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $selectedCard) { card in
            NavigationStack { CardDetailView(card: card) }
                .environment(\.duoPane, false).trantorTheme()
                .presentationDetents([.large]).presentationDragIndicator(.visible)
        }
        .refreshable { await board.load(project: project) }
        .task(id: project) { await board.load(project: project) }
        .onChange(of: board.notificationCard?.id) { _, id in
            if id != nil, board.notificationCard?.project == project {
                Task { await board.load(project: project) }
            }
        }
        .onChange(of: notification, initial: true) { _, card in
            guard let card else { return }
            board.notificationCard = nil
            if let open { open(card) } else { selectedCard = card }
        }
        .accessibilityIdentifier("board.list")
    }

    private func filters(_ cards: [Card]) -> [(String, String)] {
        var options = BoardPresentation.filters.map { ($0, $0.isEmpty ? "All" : BoardPresentation.title($0)) }
        if cards.contains(where: { !BoardPresentation.statuses.contains($0.status) }) {
            options.append(("other", "Other"))
        }
        return options
    }
}

struct BoardSummary: View {
    let cards: [Card]
    var decisions = 0
    @Environment(\.dynamicTypeSize) private var typeSize
    private var counts: [(String, Int)] {
        ["needsYou", "doing", "testing", "blocked", "done"].map { status in
            (status, BoardPresentation.lane(cards, status: status).count + (status == "needsYou" ? decisions : 0))
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            Text("\(cards.count) cards").font(.tTitle)
            GeometryReader { geometry in
                HStack(spacing: 2) {
                    ForEach(counts, id: \.0) { status, count in
                        if count > 0 {
                            laneColor(status).frame(width: max(0, geometry.size.width - CGFloat(max(0, counts.filter { $0.1 > 0 }.count - 1)) * 2) * CGFloat(count) / CGFloat(max(1, counts.reduce(0) { $0 + $1.1 })))
                        }
                    }
                }
            }.frame(height: 8).clipShape(Capsule()).accessibilityHidden(true)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: typeSize.isAccessibilitySize ? 210 : 100))], alignment: .leading, spacing: Space.sm) {
                ForEach(counts, id: \.0) { status, count in
                    HStack(spacing: Space.xs) {
                        Circle().fill(laneColor(status)).frame(width: 6, height: 6)
                        Text(BoardPresentation.title(status)).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: Space.xs)
                        Text("\(count)").monospacedDigit()
                    }.font(.tCaption).accessibilityElement(children: .combine)
                }
            }
        }.padding(Space.md).background(Palette.panel, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityIdentifier("board.summary")
    }
}

private struct ProjectAssignee: View {
    @Environment(AppModel.self) private var model
    let name: String

    private var status: SeatStatus {
        guard let peer = model.fleet.peers.first(where: { $0.session == name }) else { return .idle }
        if !peer.online { return .offline }
        if peer.status.hasPrefix("working") { return .working }
        return .idle
    }

    var body: some View {
        HStack(spacing: Space.sm) {
            SeatAstronaut(seat: name, status: status, size: .s24, decorative: true)
            Text(name).font(.tDataSmall).foregroundStyle(Palette.text2)
        }.accessibilityElement(children: .combine)
    }
}

struct BoardLanePicker: View {
    let options: [(String, String)]
    @Binding var selection: String

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Space.xs) {
                ForEach(options, id: \.0) { value, title in
                    Button { selection = value } label: {
                        Text(title).font(.tCallout).fixedSize()
                            .padding(.horizontal, Space.sm).frame(minHeight: 44)
                            .background(selection == value ? Palette.raised : Palette.panel,
                                        in: Capsule())
                    }.buttonStyle(.plain)
                        .accessibilityAddTraits(selection == value ? .isSelected : [])
                        .accessibilityIdentifier("board.filter.\(value.isEmpty ? "all" : value)")
                }
            }
        }.accessibilityIdentifier("board.filters")
    }
}

struct CardRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let card: Card

    var body: some View {
        HStack(spacing: Space.md) {
            if !card.assignee.isEmpty {
                SeatAstronaut(seat: card.assignee, state: card.status == "doing" ? .working : .ready,
                              size: typeSize.isAccessibilitySize ? .s44 : .s32, decorative: true, showsStateMark: false)
            }
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(card.title).font(.headline).foregroundStyle(Palette.text)
                    .fixedSize(horizontal: false, vertical: true)
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                layout {
                    Text(verbatim: "#\(card.id)").font(.footnote.monospacedDigit())
                    if card.updated > 0 { TimeAgo(millis: card.updated) }
                }.foregroundStyle(Palette.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
        .padding(.horizontal, Space.md).padding(.vertical, Space.sm)
        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("#\(card.id), \(card.title), \(card.status), \(card.assignee)")
        .accessibilityIdentifier("board.card.\(card.id)")
    }
}

struct CardDetailView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    @State private var note = ""
    @State private var drill = ""
    @State private var askDone = false
    @State private var discardNote = false
    @State private var recipient: Peer?
    @Environment(\.dismiss) private var dismiss

    private var current: Card { model.board.detail?.task?.id == card.id ? (model.board.detail?.task ?? card) : card }

    var body: some View {
        let board = model.board
        let c = current
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.md) {
                VStack(alignment: .leading, spacing: Space.md) {
                    HStack {
                        Mono("#\(c.id)", color: Palette.textDim)
                        Spacer()
                        Chip(c.status, color: laneColor(c.status))
                        if !c.difficulty.isEmpty { Chip(c.difficulty) }
                    }
                    Text(c.title).font(.tTitle)
                    if !c.assignee.isEmpty { ProjectAssignee(name: c.assignee) }
                }.padding(Space.md).auroraPanel()
                if let error = board.writeError { Label { Text(error) } icon: { Image.trantor(.warning) }.foregroundStyle(Palette.down).padding(Space.md).auroraPanel() }
                if !c.checklist.isEmpty {
                    AuroraSection("Checklist") {
                        ForEach(Array(c.checklist.enumerated()), id: \.offset) { i, item in
                            Button { Task { await board.toggle(c, index: i, done: !item.done) } } label: {
                                HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                                    Image.trantor(item.done ? .checkSquare : .square)
                                        .foregroundStyle(item.done ? Palette.accent : Palette.textDim)
                                    Text(item.text).font(.tBody).foregroundStyle(item.done ? Palette.text2 : Palette.text)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }.padding(.vertical, Space.sm)
                            }.buttonStyle(.plain).disabled(board.busy)
                                .accessibilityLabel("\(item.text), \(item.done ? "complete" : "incomplete")")
                        }
                    }
                }
                if !c.drill.isEmpty {
                    AuroraSection("Drill") { Text(c.drill).font(.body) }
                }
                if !c.assignee.isEmpty {
                    StandardAction(title: "Message \(InboxSelection.name(c.assignee))", kind: .prominent) {
                        recipient = model.fleet.peers.first { $0.session == c.assignee }
                            ?? Peer(session: c.assignee, project: c.project.isEmpty ? board.project : c.project)
                    }
                }
                AuroraSection("Move to") {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 100))], alignment: .leading, spacing: Space.sm) {
                        ForEach(["todo", "doing", "testing", "blocked", "failed", "done"].filter { $0 != c.status }, id: \.self) { status in
                            Button(status.capitalized) {
                                if status == "done" { askDone = true } else { Task { await board.move(c, to: status) } }
                            }
                            .buttonStyle(AuroraButtonStyle()).disabled(board.busy)
                        }
                    }
                }
                AuroraSection("Add a note") {
                    WellField("Note", text: $note, axis: .vertical)
                    Button(board.busy ? "Posting…" : "Post note") {
                        let text = note
                        Task {
                            await board.addNote(c, text)
                            if board.writeError == nil && note == text { note = "" }
                        }
                    }.buttonStyle(AuroraButtonStyle(.primary)).disabled(note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || board.busy)
                }
                if !c.log.isEmpty {
                    AuroraSection("Log") {
                        ForEach(Array(c.log.sorted { $0.ts > $1.ts }.enumerated()), id: \.offset) { i, entry in
                            if i > 0 { Hairline() }
                            VStack(alignment: .leading, spacing: Space.sm) {
                                HStack { SeatLine(seat: entry.by, verb: ""); Spacer(); TimeAgo(millis: entry.ts) }
                                Text(entry.text).font(.tBody).foregroundStyle(Palette.text2)
                            }
                        }
                    }
                }
                if board.detail?.task?.id == card.id, let messages = board.detail?.messages, !messages.isEmpty {
                    AuroraSection("Messages") {
                        ForEach(messages) { message in
                            VStack(alignment: .leading, spacing: Space.sm) {
                                SeatLine(seat: message.from, verb: "to \(message.to)")
                                Text(message.text).font(.tBody).foregroundStyle(Palette.text2).lineLimit(6)
                            }.well()
                        }
                    }
                }
            }
            .padding(.horizontal, Space.lg).padding(.bottom, Space.xl)
        }
        .background(Palette.bg)
        .navigationTitle("Card")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Done") {
                    if note.isEmpty { dismiss() } else { discardNote = true }
                }.disabled(board.busy).accessibilityIdentifier("card.close")
            }
        }
        .sheet(item: $recipient) { peer in
            NavigationStack { CrewSeatMessage(peer: peer) }.trantorTheme()
        }
        .interactiveDismissDisabled(!note.isEmpty || board.busy)
        .confirmationDialog("Discard this note?", isPresented: $discardNote) {
            Button("Keep editing", role: .cancel) {}
            Button("Discard note", role: .destructive) { dismiss() }
        }
        .task(id: card.id) { await board.open(card: card.id) }
        .refreshable { await board.open(card: card.id) }
        .alert("Close this card", isPresented: $askDone) {
            TextField("Drill: what you did and saw", text: $drill)
            Button("Mark done") { Task { await board.move(c, to: "done", drill: drill.isEmpty ? c.drill : drill) } }
                .disabled(drill.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && c.drill.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("Cancel", role: .cancel) {}
        } message: { Text("The hub needs a drill line to close a card.") }
    }
}
