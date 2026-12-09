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
    @State private var columns = NavigationSplitViewVisibility.automatic

    public init() {}

    public var body: some View {
        @Bindable var model = model
        GeometryReader { geometry in
            let split = ProjectListLayout.showsSummary(size: geometry.size, regular: sizeClass == .regular, typeSize: typeSize)
            if split && (columns == .detailOnly || columns == .automatic), let project = model.openProject {
                NavigationStack { projectDetail(project) }
            } else if split {
                NavigationSplitView(columnVisibility: $columns) {
                    projectList(split: true)
                } detail: {
                    NavigationStack {
                        if let project = model.openProject {
                            projectDetail(project)
                        } else {
                            ContentUnavailableView("Select a conversation", systemImage: "bubble.left.and.bubble.right")
                        }
                    }
                }
                .navigationSplitViewStyle(.balanced)
                .toolbar(removing: .sidebarToggle)
            } else {
                NavigationStack {
                    projectList(split: false)
                        .navigationDestination(item: $model.openProject) { ProjectView(project: $0) }
                }
            }
        }
        .background(Palette.bg)
        .onChange(of: model.openProject, initial: true) { _, project in
            columns = project != nil && project != listSelection ? .detailOnly : .all
        }
    }

    private func projectDetail(_ project: String) -> some View {
        ProjectView(project: project)
            .id(project)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { columns = columns == .detailOnly ? .all : .detailOnly } label: {
                        Label { Text(columns == .detailOnly ? "Show conversations" : "Expand conversation") } icon: { Image.trantor(.expand) }
                    }
                }
            }
    }

    private func needsYou(_ project: Project) -> Int {
        model.decisions.items.filter { $0.project == project.project }.count
    }

    private func working(_ project: Project) -> Bool {
        (project.counts["doing"] ?? 0) > 0 || model.chat(project: project.project).snapshot.meta.working
    }

    private var visibleProjects: [Project] {
        ProjectListLayout.ordered(model.projects.projects).filter {
            ProjectListLayout.matches($0, query: query, filter: filter, needsYou: needsYou($0), working: working($0))
        }
    }

    private func projectList(split: Bool) -> some View {
        let store = model.projects
        return List {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("Projects").font(.tTitle).foregroundStyle(Palette.text)
                Text("\(store.projects.count) conversations").font(.tCallout).foregroundStyle(Palette.text2)
                HStack(spacing: Space.sm) {
                    Image.trantor(.search).accessibilityHidden(true)
                    TextField("Search projects", text: $query).font(.tBody)
                        .autocorrectionDisabled().textInputAutocapitalization(.never)
                        .accessibilityIdentifier("projects.search")
                }
                .padding(Space.sm).frame(minHeight: 44)
                .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.button))
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Space.sm) {
                        ForEach(ProjectFilter.allCases, id: \.self) { option in
                            Button { filter = option } label: {
                                Text(option.rawValue).font(.tCallout).fixedSize()
                                    .padding(.horizontal, Space.md).frame(minHeight: 44)
                                    .background(filter == option ? Palette.selectedBg : Palette.raised, in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(filter == option ? .isSelected : [])
                        }
                    }
                }
            }
            .listRowInsets(EdgeInsets(top: Space.sm, leading: Space.sm, bottom: Space.sm, trailing: Space.sm))
            .listRowSeparator(.hidden)
            .listRowBackground(Palette.bg)
            // Present for an empty, stale or failed read only: a routine poll must not add a row.
            if store.projects.isEmpty || store.freshness.isStale {
            StandardReadState(freshness: store.freshness, hasContent: !store.projects.isEmpty, recover: { recovery in
                if recovery == .retry { Task { await store.refresh() } }
                else { model.settingsSelected = true }
            }) { EmptyView() } empty: {
                StandardEmptyState(title: "No projects", explanation: "Projects appear when a connected host publishes them.", actionTitle: "Refresh") {
                    Task { await store.refresh() }
                }
            }.listRowBackground(Palette.bg)
            }
            ForEach(visibleProjects) { project in
                Button {
                    listSelection = split ? project.project : nil
                    model.openProject = project.project
                } label: {
                    ProjectRow(project: project,
                        excerpt: ProjectListLayout.excerpt(model.chat(project: project.project).turns),
                        needsYou: needsYou(project), working: working(project))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("projects.row.\(project.project)")
                .accessibilityAddTraits(split && model.openProject == project.project ? .isSelected : [])
                .listRowInsets(EdgeInsets(top: 0, leading: Space.md, bottom: 0, trailing: Space.md))
                .listRowBackground(split && model.openProject == project.project ? Palette.selectedBg : Palette.bg)
                .task(id: project.lastActivity) { await model.chat(project: project.project).refresh() }
                .readingRow(project.project)
            }
            if visibleProjects.isEmpty && !store.projects.isEmpty {
                ContentUnavailableView("No matching conversations", systemImage: "magnifyingglass")
                    .listRowBackground(Palette.bg)
            }
        }
        .listStyle(.plain)
        .contentMargins(.top, 0, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .background(Palette.bg)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { SettingsToolbar() }
        .refreshable { await store.refresh() }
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

    private var state: String {
        if working { return "Working" }
        if (project.counts["blocked"] ?? 0) > 0 { return "Blocked" }
        return project.idle ? "Idle" : "Ready"
    }

    var body: some View {
        HStack(alignment: .top, spacing: Space.sm) {
            Capsule().fill(ProjectHue.color(for: project.project)).frame(width: 6, height: 28)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Space.xs) {
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
                layout {
                    Text(project.project).font(.tHeadline).foregroundStyle(Palette.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if project.lastActivity > 0 { TimeAgo(millis: project.lastActivity) }
                }
                Text(excerpt).font(.tCallout).foregroundStyle(Palette.text2)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                Text(needsYou > 0 ? "\(needsYou) need you" : state)
                    .font(.tCaption).foregroundStyle(needsYou > 0 ? Palette.amber : Palette.textDim)
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, Space.sm)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

#Preview("Projects") {
    NavigationStack { ProjectsView() }.environment(DemoData.model()).trantorTheme()
}
