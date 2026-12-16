import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

struct ProjectSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    let project: String
    let selected: ProjectPanel
    @Binding var panel: ProjectPanel?
    @State private var detent: PresentationDetent = .medium

    private var compact: Bool {
        !typeSize.isAccessibilitySize && (selected == .actions || selected == .crew || selected == .seats)
    }

    var body: some View {
        NavigationStack {
            Group {
                switch selected {
                case .actions: actions
                case .board: BoardView(project: project)
                case .crew, .seats:
                    CrewView(store: model.crew(project: project), seatsOnly: selected == .seats,
                             expanded: !compact || detent == .large)
                case .settings: SettingsView().stage()
                }
            }
            .toolbar {
                if selected != .settings {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { panel = nil } }
                }
            }
        }
        .presentationDetents(compact ? [.medium, .large] : [.large], selection: compact ? $detent : .constant(.large))
        .presentationDragIndicator(.visible)
    }

    private var actions: some View {
        let seats = model.crew(project: project).seats.count
        let failed = model.board.project == project ? BoardPresentation.lane(model.board.cards, status: "needsYou").count : 0
        let waiting = BoardRequest.pending(project: project, model: model).count + failed
        return List {
            // These routes require the hub's file and diff capabilities.
            Label("Changes", systemImage: "plusminus").foregroundStyle(.secondary).accessibilityValue("Unavailable")
            Label("Files", systemImage: "doc").foregroundStyle(.secondary).accessibilityValue("Unavailable")
            action(.board, "Board", "text.alignleft", waiting > 0 ? "\(waiting) need you" : "")
            action(.crew, "Crew", "person.2", "\(seats) seats")
            action(.settings, "Settings", "gearshape", "")
        }
        .listStyle(.plain)
        .navigationTitle(project)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func action(_ target: ProjectPanel, _ title: String, _ symbol: String, _ detail: String) -> some View {
        Button { panel = target } label: {
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
            layout {
                Label(title, systemImage: symbol).frame(maxWidth: .infinity, alignment: .leading)
                if !detail.isEmpty { Text(detail).font(.subheadline).foregroundStyle(Palette.muted) }
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(Palette.muted)
            }
            .frame(minHeight: HitTarget.minimum)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("project.\(target.rawValue)")
    }
}

struct ProjectOverview: View {
    @Environment(AppModel.self) private var model
    let project: String
    var open: (() -> Void)?
    @State private var selectedCard: Card?
    @State private var selectedSeat: Peer?
    private var store: CrewStore { model.crew(project: project) }
    private var chat: ChatStore { model.chat(project: project) }
    private var cards: [Card] { model.board.project == project ? model.board.cards : [] }

    var body: some View {
        let working = cards.filter { $0.status == "doing" }
        let decisions = model.decisions.items.filter { $0.project == project }
        let peers = CrewPresentation.prioritized(store.seats, cards: cards, decisions: decisions)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.sm) {
                if open != nil {
                    ProjectHeading(project: project)
                    HStack {
                        if !chat.snapshot.host.isEmpty { Text(chat.snapshot.host) }
                        Text("\(peers.count) seats")
                        if chat.snapshot.updatedAt > 0 { TimeAgo(millis: chat.snapshot.updatedAt) }
                    }.font(.caption).foregroundStyle(Palette.muted)
                } else {
                    Text("At a glance").font(.title2.bold())
                    Text(project).font(.subheadline).foregroundStyle(Palette.muted)
                }
                requests(decisions)
                if open == nil {
                    Label("In progress \(working.count)", systemImage: "dot.circle").font(.subheadline.bold())
                    ForEach(working) { card in
                        Button { selectedCard = card } label: { CardRow(card: card) }.buttonStyle(.plain)
                    }
                }
                Label("Crew · \(peers.count) seats", systemImage: "person.2").font(.subheadline.bold())
                ForEach(peers) { peer in
                    CrewRow(peer: peer, store: store) { selectedSeat = peer }
                }
                if open != nil {
                    Label("Last message", systemImage: "text.bubble").font(.subheadline.bold())
                    Text(ProjectListLayout.excerpt(chat.turns)).font(.body).foregroundStyle(Palette.text2)
                }
            }.padding(Space.lg)
        }
        .safeAreaInset(edge: .bottom) {
            if let open {
                StandardAction(title: "Open \(project)", kind: .prominent, action: open)
                    .padding(Space.md).background(Palette.panel)
                    .accessibilityIdentifier("project.summary.open")
            }
        }
        .accessibilityIdentifier("project.glance")
        .task(id: project) {
            if open != nil { await store.refresh(); await model.board.load(project: project) }
        }
        .sheet(item: $selectedCard) { card in
            NavigationStack { CardDetailView(card: card) }.trantorTheme()
        }
        .sheet(item: $selectedSeat) { peer in
            NavigationStack { CrewSeatSheet(peer: peer, store: store) }.trantorTheme()
        }
    }

    @ViewBuilder private func requests(_ items: [DecisionItem]) -> some View {
        let questions = chat.pendingQuestions
        let prompt = chat.hasLiveSnapshot ? chat.snapshot.prompt : nil
        let count = items.count + questions.count + (prompt == nil ? 0 : 1)
        if count > 0 {
            VStack(alignment: .leading, spacing: Space.sm) {
                Label("Needs you · \(count)", systemImage: "exclamationmark.triangle")
                    .font(.subheadline.bold()).foregroundStyle(Palette.warnText)
                if let prompt {
                    Button(prompt.title.isEmpty ? prompt.text : prompt.title) {
                        chat.focusedToolID = prompt.id
                        open?()
                    }.frame(minHeight: HitTarget.minimum)
                }
                ForEach(questions, id: \.toolID) { block in
                    Text(block.ask.first?.question ?? block.text)
                    Button("Answer in chat") {
                        chat.focusedToolID = block.toolID
                        open?()
                    }.frame(minHeight: HitTarget.minimum)
                }
                ForEach(items) { item in
                    Button { model.open(.decision(item.id)) } label: {
                        Text(NowDecisionSummary(item: item).title).foregroundStyle(Palette.text)
                            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Space.md)
            .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
            .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.warn.opacity(0.6)))
        }
    }
}
