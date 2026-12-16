import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

enum ProjectFilter: String, CaseIterable {
    case all = "All", needsYou = "Needs you", working = "Working"
}

enum ProjectListLayout {
    static func ordered(_ projects: [Project]) -> [Project] {
        projects.sorted { $0.project.localizedStandardCompare($1.project) == .orderedAscending }
    }

    static func showsSummary(size: CGSize, regular: Bool, typeSize: DynamicTypeSize) -> Bool {
        regular && size.width >= 700 && size.width > size.height && !typeSize.isAccessibilitySize
    }

    static func excerpt(_ turns: [ChatTurn]) -> String {
        guard let text = turns.last(where: { $0.role == "assistant" && !$0.text.isEmpty })?.text else {
            return "No conversation yet"
        }
        let firstLine = text.split(separator: "\n").first.map(String.init) ?? text
        let attributed = try? AttributedString(markdown: firstLine, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
        return attributed.map { String($0.characters) } ?? firstLine
    }

    static func matches(_ project: Project, query: String, filter: ProjectFilter, needsYou: Int, working: Bool) -> Bool {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.isEmpty || project.project.localizedCaseInsensitiveContains(query) else { return false }
        switch filter {
        case .all: return true
        case .needsYou: return needsYou > 0
        case .working: return working
        }
    }
}

public struct ProjectsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var query = ""
    @State private var filter = ProjectFilter.all
    @State private var listSelection: String?
    @State private var searching = false
    @State private var composing = false
    @State private var expanded = false
    @State private var order: [String] = []
    @State private var atTop = true

    public init() {}

    private var conversations: [ConversationSummary] {
        model.projects.projects.map { ConversationSummary($0, model: model) }
            .sorted(by: ConversationSummary.precedes)
    }

    public var body: some View {
        @Bindable var model = model
        GeometryReader { geometry in
            let pose = DuoPose.read(geometry)
            let split = !typeSize.isAccessibilitySize && (pose == .landscape ||
                (pose == .single && ProjectListLayout.showsSummary(size: geometry.size, regular: sizeClass == .regular, typeSize: typeSize)))
            let rows = conversations
            let besideList = split && !expanded && (model.openProject == nil || model.openProject == listSelection)
            NavigationStack {
                Group {
                    if besideList {
                        DuoSplitView {
                            projectList(rows, split: true)
                        } detail: {
                            if let project = model.openProject {
                                ProjectView(project: project, besideList: true).id(project)
                            } else if let selected = rows.first(where: { $0.id == listSelection }) {
                                ProjectOverview(project: selected.id, open: { open(selected.id, split: true) })
                                    .id(selected.id).conversationPane()
                            } else {
                                ContentUnavailableView("Select a conversation", systemImage: "text.bubble")
                                    .conversationPane()
                            }
                        }
                    } else {
                        projectList(rows, split: false)
                    }
                }
                .navigationTitle("")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            searching.toggle()
                            if !searching { query = ""; filter = .all }
                        } label: { Label("Search", systemImage: "magnifyingglass") }
                    }
                    if !besideList || model.openProject == nil {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button { composing = true } label: { Label("New conversation", systemImage: "plus") }
                        }
                    } else {
                        ToolbarItem(placement: .topBarLeading) {
                            Button { expanded = true } label: { Label("Expand conversation", systemImage: "arrow.up.left.and.arrow.down.right") }
                        }
                    }
                }
                .navigationDestination(item: Binding(
                    get: { besideList ? nil : model.openProject },
                    set: { value in
                        if !besideList {
                            model.openProject = value
                            if value == nil { expanded = false; model.openProjectSection = nil }
                        }
                    }
                )) { ProjectView(project: $0).id($0) }
            }
            .sheet(isPresented: $composing) {
                NavigationStack {
                    List(rows) { row in
                        Button {
                            composing = false
                            open(row.id, split: split)
                        } label: { ProjectHeading(project: row.id) }
                    }
                    .overlay {
                        if rows.isEmpty {
                            ContentUnavailableView("No projects", systemImage: "text.bubble",
                                                   description: Text("Start a project on a connected Mac."))
                        }
                    }
                    .navigationTitle("New conversation")
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { composing = false } } }
                }.trantorTheme()
            }
        }
        .background(Palette.bg)
    }

    private func open(_ name: String, split: Bool) {
        listSelection = split ? name : nil
        expanded = false
        model.open(.project(name, section: "chat"))
    }

    private func select(_ name: String, split: Bool) {
        if split && listSelection != name {
            model.openProject = nil
            model.openProjectSection = nil
            listSelection = name
        } else { open(name, split: split) }
    }

    private var search: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            TextField("Search projects", text: $query)
                .textFieldStyle(.roundedBorder).autocorrectionDisabled().textInputAutocapitalization(.never)
                .accessibilityIdentifier("projects.search")
            ScrollView(.horizontal, showsIndicators: false) {
                HStack {
                    ForEach(ProjectFilter.allCases, id: \.self) { option in
                        Button { filter = option } label: {
                            Text(option.rawValue).font(.subheadline).fixedSize()
                                .padding(.horizontal, Space.md).frame(minHeight: 44)
                                .background(filter == option ? Palette.selectedBg : Palette.raised, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(filter == option ? .isSelected : [])
                    }
                }
            }
        }
    }

    @ViewBuilder private func headline(_ rows: [ConversationSummary]) -> some View {
        if let row = rows.first, row.failed {
            let name = row.failure.map { CrewStore.spec(for: $0) } ?? "Card"
            Label("\(name) failed on \(row.id)", systemImage: "xmark").foregroundStyle(Palette.badText)
        } else if model.needsYouCount > 0 {
            Label("\(model.needsYouCount) need you", systemImage: "exclamationmark.triangle").foregroundStyle(Palette.warnText)
        } else if model.decisions.freshness.hasConfirmedData && !model.decisions.freshness.isStale &&
                    model.projects.freshness.hasConfirmedData && !model.projects.freshness.isStale {
            Label("All clear. Nothing waits on you.", systemImage: "checkmark").foregroundStyle(Palette.okText)
        } else {
            Text("Checking for requests…").foregroundStyle(Palette.muted)
        }
    }

    private func projectList(_ rows: [ConversationSummary], split: Bool) -> some View {
        let store = model.projects
        let sorted = rows.filter {
            ProjectListLayout.matches($0.project, query: query, filter: filter, needsYou: $0.waiting, working: $0.working)
        }
        let visible = atTop ? sorted : sorted.sorted {
            (order.firstIndex(of: $0.id) ?? Int.max) < (order.firstIndex(of: $1.id) ?? Int.max)
        }
        let glow = rows.first?.failed == true ? Palette.badText : model.needsYouCount > 0 ? Palette.warnText : Palette.okText
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.sm) {
                VStack(alignment: .leading, spacing: Space.xs) {
                    Text("Projects").font(.title.bold()).foregroundStyle(Palette.text).accessibilityAddTraits(.isHeader)
                    headline(rows).font(.subheadline.weight(.semibold))
                    if searching { search }
                }.padding(Space.sm)
                if store.projects.isEmpty || store.freshness.isStale {
                    StandardReadState(freshness: store.freshness, hasContent: !store.projects.isEmpty, recover: { recovery in
                        if recovery == .retry { Task { await store.refresh() } }
                        else { model.settingsSelected = true }
                    }) { EmptyView() } empty: {
                        StandardEmptyState(title: "No projects", explanation: "Projects appear when a connected host publishes them.", actionTitle: "Refresh") {
                            Task { await store.refresh() }
                        }
                    }
                }
                ForEach(visible) { row in
                    let selected = split && listSelection == row.id
                    Button { select(row.id, split: split) } label: {
                        ProjectRow(project: row.project, excerpt: row.excerpt, needsYou: row.waiting, working: row.working,
                                   failed: row.failed, unread: row.unread, updated: row.updated)
                            .background(selected ? Palette.selectedBg : Palette.raised)
                            .overlay(alignment: .leading) { if selected { Rectangle().fill(Palette.accentText).frame(width: 3) } }
                            .clipShape(RoundedRectangle(cornerRadius: Radius.lg))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("projects.row.\(row.id)")
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .readingRow(row.id)
                }
                if visible.isEmpty && !store.projects.isEmpty {
                    ContentUnavailableView("No matching conversations", systemImage: "magnifyingglass")
                }
            }
            .padding(Space.md)
            .onReaderAtTop { atTop = $0 }
        }
        .onChange(of: visible.map(\.id), initial: true) { _, ids in order = ids }
        .conversationPane(glow: glow)
        .refreshable { await store.refresh(); await model.refreshPrompts(); await model.decisions.refresh() }
    }
}

func laneColor(_ status: String) -> Color {
    switch status {
    case "doing": return Palette.accent
    case "testing": return Palette.accent
    case "done": return Palette.up
    case "blocked": return Palette.text2
    case "failed", "needsYou": return Palette.down
    case "todo": return Palette.textFaint
    default: return Palette.textDim
    }
}

struct ProjectRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let project: Project
    var excerpt = "No conversation yet"
    var needsYou = 0
    var working = false

    var failed = false
    var unread = 0
    var updated: Double?

    private var state: (String, String, Color) {
        if failed { return ("Failed", "xmark", Palette.badText) }
        if needsYou > 0 { return ("Needs you", "exclamationmark.triangle", Palette.warnText) }
        if working { return ("Working", "dot.circle", Palette.workingText) }
        if project.counts["blocked", default: 0] > 0 { return ("Blocked", "pause", Palette.warnText) }
        if project.counts["done", default: 0] > 0 && !project.counts.contains(where: { $0.key != "done" && $0.value > 0 }) {
            return ("Done", "checkmark", Palette.okText)
        }
        return (project.idle ? "Idle" : "Ready", project.idle ? "pause" : "circle", Palette.muted)
    }

    var body: some View {
        HStack(spacing: Space.md) {
            ConversationMark(name: project.project)
            VStack(alignment: .leading, spacing: Space.xs) {
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
                layout {
                    Text(project.project).font(.headline).foregroundStyle(Palette.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if (updated ?? project.lastActivity) > 0 { TimeAgo(millis: updated ?? project.lastActivity) }
                }
                Text("\(Image(systemName: state.1)) \(state.0)  \(Text(excerpt).foregroundStyle(Palette.muted).fontWeight(.regular))")
                    .font(.subheadline.weight(.semibold)).foregroundStyle(state.2)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            if unread > 0 {
                Text("\(unread)").font(.caption.bold()).foregroundStyle(Palette.onAccent)
                    .padding(Space.xs).frame(minWidth: 22).background(Palette.accentSolid, in: Capsule())
                    .accessibilityLabel("\(unread) unread messages")
            }
        }
        .padding(Space.md)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

#Preview("Projects") {
    NavigationStack { ProjectsView() }.environment(DemoData.model()).trantorTheme()
}
