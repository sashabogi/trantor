import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// Clean iPhone Live view matching the approved drawings: Now, Waits for you, New,
/// one-tap Put away on rows, Tidy up across all projects with Keep + Undo, and closed Done shelf.
public struct LiveView: View {
    @Environment(AppModel.self) private var model
    let projectFilter: String?
    @State private var query = ""
    @State private var showingTidy = false
    @State private var showingDone = false
    @State private var selectedItem: LiveItem?
    @State private var expandedNow = false
    @State private var expandedWaiting = false
    @State private var expandedNew = false

    public init(project: String? = nil) {
        self.projectFilter = project
    }

    private var store: LiveStore { model.live }

    private func matches(_ item: LiveItem) -> Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return true }
        return item.title.localizedCaseInsensitiveContains(q) || item.project.localizedCaseInsensitiveContains(q)
    }

    private var isSearching: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var running: [LiveItem] { store.runningItems.filter(matches) }
    private var waiting: [LiveItem] { store.waitingItems.filter(matches) }
    private var fresh: [LiveItem] { store.newItems.filter(matches) }

    public var body: some View {
        let nowSlice = LiveStore.sectionSlice(running, expanded: expandedNow, searching: isSearching)
        let waitSlice = LiveStore.sectionSlice(waiting, expanded: expandedWaiting, searching: isSearching)
        let newSlice = LiveStore.sectionSlice(fresh, expanded: expandedNew, searching: isSearching)

        List {
            if let err = store.error {
                Text(err).font(.footnote).foregroundStyle(Palette.badText)
                    .listRowBackground(Palette.panel)
            }

            if nowSlice.total > 0 {
                Section {
                    ForEach(nowSlice.shown) { item in
                        Button { selectedItem = item } label: { LiveNowRow(item: item) }
                            .buttonStyle(.plain)
                            .listRowBackground(Palette.raised)
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                if store.tidySupported && item.isWaiting {
                                    Button { Task { await store.putAway(item) } } label: {
                                        Label("Put away", systemImage: "archivebox")
                                    }
                                    .tint(Palette.accentSolid)
                                }
                            }
                    }
                    if nowSlice.more > 0 {
                        moreRow(count: nowSlice.more, id: "live.more.now") { expandedNow = true }
                    }
                } header: {
                    sectionHeader("Now", count: nowSlice.total)
                }
            }

            if waitSlice.total > 0 {
                Section {
                    ForEach(waitSlice.shown) { item in
                        Button { selectedItem = item } label: {
                            LiveWaitingRow(item: item, showPutAway: store.tidySupported) {
                                Task { await store.putAway(item) }
                            }
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(Palette.raised)
                        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                            if store.tidySupported {
                                Button { Task { await store.putAway(item) } } label: {
                                    Label("Put away", systemImage: "archivebox")
                                }
                                .tint(Palette.accentSolid)
                            }
                        }
                    }
                    if waitSlice.more > 0 {
                        moreRow(count: waitSlice.more, id: "live.more.waits") { expandedWaiting = true }
                    }
                } header: {
                    sectionHeader("Waits for you", count: waitSlice.total)
                }
            }

            if newSlice.total > 0 {
                Section {
                    ForEach(newSlice.shown) { item in
                        Button { selectedItem = item } label: {
                            LiveNewRow(item: item, showPutAway: store.tidySupported) {
                                Task { await store.putAway(item) }
                            }
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(Palette.raised)
                        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                            if store.tidySupported {
                                Button { Task { await store.putAway(item) } } label: {
                                    Label("Put away", systemImage: "archivebox")
                                }
                                .tint(Palette.accentSolid)
                            }
                        }
                    }
                    if newSlice.more > 0 {
                        moreRow(count: newSlice.more, id: "live.more.new") { expandedNew = true }
                    }
                } header: {
                    sectionHeader("New", count: newSlice.total)
                }
            }

            if running.isEmpty && waiting.isEmpty && fresh.isEmpty && !store.isLoading {
                Section {
                    Text(store.doneTotal > 0 ? "All tidy. Everything finished is in Done below." : "Nothing in Live right now.")
                        .font(.subheadline)
                        .foregroundStyle(Palette.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, Space.sm)
                        .listRowBackground(Palette.panel)
                }
            }

            if store.tidySupported, let undo = store.lastUndo {
                Section {
                    HStack {
                        Image(systemName: "checkmark")
                            .foregroundStyle(Palette.okText)
                        Text("Moved \(undo.count) \(undo.count == 1 ? "thing" : "things") to Done")
                            .font(.subheadline)
                            .foregroundStyle(Palette.text)
                        Spacer()
                        Button("Undo") { Task { await store.undoTidy() } }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Palette.accentText)
                            .accessibilityIdentifier("live.undo")
                    }
                    .listRowBackground(Palette.raised)
                }
            }

            if store.tidySupported && (store.doneTotal > 0 || store.lastUndo != nil) {
                Section {
                    Button { showingDone = true } label: {
                        HStack(spacing: Space.sm) {
                            Image(systemName: "archivebox")
                                .foregroundStyle(Palette.muted)
                            Text("Done, \(store.doneTotal)")
                                .font(.body.weight(.medium))
                                .foregroundStyle(Palette.text)
                            if store.doneHasNew {
                                Circle()
                                    .fill(Palette.accentText)
                                    .frame(width: 7, height: 7)
                                    .accessibilityLabel("New versions in Done")
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption)
                                .foregroundStyle(Palette.muted)
                        }
                        .frame(minHeight: HitTarget.minimum)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(Palette.raised)
                    .accessibilityIdentifier("live.done.line")
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Palette.bg)
        .searchable(text: $query, prompt: "Find in Live")
        .navigationTitle(projectFilter.map { "Live · \($0)" } ?? "Live")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            if store.tidySupported, let preview = store.tidyPreview, preview.total > 0 {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showingTidy = true } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "sparkles")
                            Text("Tidy up")
                            Text("\(preview.total)")
                                .font(.caption.bold())
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Palette.accentSolid.opacity(0.25), in: Capsule())
                        }
                        .foregroundStyle(Palette.accentText)
                    }
                    .accessibilityIdentifier("live.tidy.open")
                }
            }
        }
        .refreshable { await store.refresh(project: projectFilter) }
        .task(id: projectFilter) { await store.refresh(project: projectFilter) }
        .navigationDestination(isPresented: $showingDone) {
            LiveDoneShelfView(onSelect: { selectedItem = $0 })
        }
        .navigationDestination(item: $selectedItem) { item in
            LiveItemDetailView(initialItem: item)
        }
        .sheet(isPresented: $showingTidy) {
            if let preview = store.tidyPreview {
                NavigationStack {
                    LiveTidySheetView(preview: preview)
                }
                .trantorTheme()
            }
        }
    }

    private func sectionHeader(_ title: String, count: Int) -> some View {
        HStack {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.text)
            Spacer()
            Text("\(count)").font(.caption).foregroundStyle(Palette.muted)
        }
        .textCase(nil)
    }

    private func moreRow(count: Int, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text("\(count) more")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Palette.accentText)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
            }
            .frame(minHeight: HitTarget.minimum)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(Palette.raised)
        .accessibilityIdentifier(id)
    }
}

private struct LiveNowRow: View {
    let item: LiveItem

    var body: some View {
        HStack(spacing: Space.sm) {
            ProjectBandDot(project: item.project)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title).font(.body.weight(.semibold)).foregroundStyle(Palette.text).lineLimit(2)
                Text(item.step.isEmpty ? "Being made" : item.step)
                    .font(.caption).foregroundStyle(Palette.workingText).lineLimit(1)
                Text(item.project).font(.caption).foregroundStyle(Palette.muted)
            }
            Spacer()
            if let progress = item.progress {
                Text("\(Int((progress * 100).rounded()))%")
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(Palette.workingText)
            }
        }
        .padding(.vertical, Space.xs)
    }
}

private struct LiveWaitingRow: View {
    let item: LiveItem
    let showPutAway: Bool
    let onPutAway: () -> Void

    var body: some View {
        HStack(spacing: Space.sm) {
            ProjectBandDot(project: item.project)
            VStack(alignment: .leading, spacing: 3) {
                Text(item.title).font(.body.weight(.semibold)).foregroundStyle(Palette.text).lineLimit(2)
                if !item.waitReason.isEmpty {
                    Text(item.waitReason)
                        .font(.caption)
                        .foregroundStyle(Palette.warnText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Text("\(item.project) · \(LiveTimeFormat.clock(item.updatedAt))")
                    .font(.caption).foregroundStyle(Palette.muted)
            }
            Spacer()
            Text("Look")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Palette.text)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .overlay(RoundedRectangle(cornerRadius: Radius.button).strokeBorder(Palette.accentText))
        }
        .padding(.vertical, Space.xs)
        .contextMenu {
            if showPutAway {
                Button("Put away", systemImage: "archivebox", action: onPutAway)
            }
        }
    }
}

private struct LiveNewRow: View {
    let item: LiveItem
    let showPutAway: Bool
    let onPutAway: () -> Void

    var body: some View {
        HStack(spacing: Space.sm) {
            ProjectBandDot(project: item.project)
            VStack(alignment: .leading, spacing: 3) {
                Text(item.title).font(.body.weight(.semibold)).foregroundStyle(Palette.text).lineLimit(2)
                Text("\(item.project) · \(item.files) \(item.files == 1 ? "file" : "files")")
                    .font(.caption).foregroundStyle(Palette.muted)
            }
            Spacer()
            if showPutAway {
                Button("Put away", action: onPutAway)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Palette.muted)
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Put away \(item.title)")
            }
        }
        .padding(.vertical, Space.xs)
    }
}

private struct ProjectBandDot: View {
    let project: String
    var body: some View {
        RoundedRectangle(cornerRadius: 2)
            .fill(ProjectHue.color(for: project))
            .frame(width: 4, height: 34)
            .accessibilityHidden(true)
    }
}

/// Screen 2: Searchable Done shelf across all projects with Bring back. Nothing is deleted.
public struct LiveDoneShelfView: View {
    @Environment(AppModel.self) private var model
    let onSelect: (LiveItem) -> Void
    @State private var query = ""

    private var store: LiveStore { model.live }

    public var body: some View {
        List {
            Section {
                Text("Everything finished or put away stays here. Nothing is deleted.")
                    .font(.footnote)
                    .foregroundStyle(Palette.muted)
                    .listRowBackground(Color.clear)
            }
            Section {
                ForEach(store.doneItems) { item in
                    HStack(spacing: Space.sm) {
                        Button { onSelect(item) } label: {
                            HStack(spacing: Space.sm) {
                                ProjectBandDot(project: item.project)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(item.title)
                                        .font(.body.weight(.semibold))
                                        .foregroundStyle(Palette.text)
                                        .lineLimit(2)
                                    if let pa = item.putAway {
                                        let ts = pa.reason == .approved ? (item.markAt ?? pa.at)
                                            : pa.reason == .chat ? (item.chatAnswer?.at ?? pa.at)
                                            : pa.at
                                        Text(pa.reason.doneLine(at: ts))
                                            .font(.caption)
                                            .foregroundStyle(Palette.muted)
                                    }
                                    if item.newSinceApproval > 0 {
                                        Text("\(item.newSinceApproval) new \(item.newSinceApproval == 1 ? "picture" : "pictures") since your yes")
                                            .font(.caption)
                                            .foregroundStyle(Palette.accentText)
                                    } else if item.newSincePutAway > 0 {
                                        Text("\(item.newSincePutAway) new \(item.newSincePutAway == 1 ? "version" : "versions") since you put it away")
                                            .font(.caption)
                                            .foregroundStyle(Palette.accentText)
                                    }
                                    Text(item.project)
                                        .font(.caption2)
                                        .foregroundStyle(Palette.muted)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        .buttonStyle(.plain)

                        Button("Bring back") {
                            Task { await store.bringBack(item) }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Palette.text)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .overlay(RoundedRectangle(cornerRadius: Radius.button).strokeBorder(Palette.line2))
                        .buttonStyle(.plain)
                        .accessibilityLabel("Bring back \(item.title)")
                    }
                    .padding(.vertical, Space.xs)
                    .listRowBackground(Palette.raised)
                }
                let shownTotal = query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? store.doneTotal : store.doneFilteredTotal
                if store.doneItems.count < shownTotal {
                    Text("Showing \(store.doneItems.count) of \(shownTotal). Search to find older things.")
                        .font(.footnote)
                        .foregroundStyle(Palette.muted)
                        .listRowBackground(Color.clear)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Palette.bg)
        .searchable(text: $query, prompt: "Search done things")
        .navigationTitle("Done, \(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? store.doneTotal : store.doneFilteredTotal)")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: query) { await store.searchDone(query: query) }
    }
}

/// Screen 5: Tidy up all projects with plain reasons and a quiet Keep toggle per row.
public struct LiveTidySheetView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let preview: LiveTidyPreview
    @State private var keptKeys: Set<String> = []
    @State private var busy = false

    private var groupedProjects: [String] {
        Array(Set(preview.items.map(\.project))).sorted()
    }

    private func rows(in project: String) -> [LiveTidyItem] {
        preview.items.filter { $0.project == project }
    }

    private var movingCount: Int {
        preview.items.filter { !keptKeys.contains($0.uniqueKey) }.count
    }

    public var body: some View {
        List {
            Section {
                Text("\(preview.total) \(preview.total == 1 ? "thing" : "things") across \(preview.projects) \(preview.projects == 1 ? "project" : "projects") will move to Done. Nothing is deleted.")
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
                    .listRowBackground(Color.clear)
            }
            ForEach(groupedProjects, id: \.self) { project in
                let list = rows(in: project)
                Section {
                    ForEach(list) { item in
                        let isKept = keptKeys.contains(item.uniqueKey)
                        HStack(spacing: Space.sm) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title)
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(isKept ? Palette.muted : Palette.text)
                                Text(item.reason.tidyLine(at: item.reasonAt))
                                    .font(.caption)
                                    .foregroundStyle(Palette.muted)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            Button(isKept ? "Keeping" : "Keep") {
                                if isKept { keptKeys.remove(item.uniqueKey) }
                                else { keptKeys.insert(item.uniqueKey) }
                            }
                            .font(.caption.weight(.medium))
                            .foregroundStyle(isKept ? Palette.text : Palette.muted)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(isKept ? Palette.panel : Color.clear, in: RoundedRectangle(cornerRadius: Radius.button))
                            .overlay(RoundedRectangle(cornerRadius: Radius.button).strokeBorder(isKept ? Palette.accentText : Color.clear))
                            .buttonStyle(.plain)
                            .accessibilityLabel("Keep \(item.title)")
                        }
                        .opacity(isKept ? 0.55 : 1)
                        .listRowBackground(Palette.raised)
                    }
                } header: {
                    HStack(spacing: Space.xs) {
                        RoundedRectangle(cornerRadius: 2)
                            .fill(ProjectHue.color(for: project))
                            .frame(width: 4, height: 16)
                        Text(project).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.text)
                        Spacer()
                        Text("\(list.count)").font(.caption).foregroundStyle(Palette.muted)
                    }
                    .textCase(nil)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Palette.bg)
        .navigationTitle("Tidy up all projects")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") { dismiss() }
            }
        }
        .safeAreaInset(edge: .bottom) {
            Button {
                busy = true
                let keepList = preview.items.filter { keptKeys.contains($0.uniqueKey) }.map { ($0.project, $0.id) }
                Task {
                    _ = await model.live.applyTidy(keep: keepList)
                    busy = false
                    dismiss()
                }
            } label: {
                HStack(spacing: Space.xs) {
                    Image(systemName: "sparkles")
                    Text(movingCount == 1 ? "Move 1 thing to Done" : "Move all \(movingCount) to Done")
                        .fontWeight(.semibold)
                }
                .foregroundStyle(Palette.onAccent)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(Palette.accentSolid, in: RoundedRectangle(cornerRadius: Radius.lg))
            }
            .disabled(busy || movingCount == 0)
            .padding(Space.md)
            .background(Palette.panel)
            .accessibilityIdentifier("live.tidy.apply")
        }
    }
}

/// Screens 3, 4, 7, 8: Item detail with Looks good / Say what to change / quiet Put away,
/// Put away only for unasked things, Approved + new since yes banner, and Chat-settled banner.
public struct LiveItemDetailView: View {
    @Environment(AppModel.self) private var model
    let initialItem: LiveItem
    @State private var item: LiveItem
    @State private var busy = false

    public init(initialItem: LiveItem) {
        self.initialItem = initialItem
        self._item = State(initialValue: initialItem)
    }

    private var store: LiveStore { model.live }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.md) {
                HStack(spacing: Space.xs) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(ProjectHue.color(for: item.project))
                        .frame(width: 4, height: 16)
                    Text("\(item.project) · Finished \(LiveTimeFormat.dayClock(item.endedAt ?? item.updatedAt))")
                        .font(.caption)
                        .foregroundStyle(Palette.muted)
                    Spacer()
                    statusBadge
                }

                Text(item.title)
                    .font(.title2.bold())
                    .foregroundStyle(Palette.text)

                if !item.note.isEmpty {
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text(item.isWaiting ? "What changed" : "Shared for your view")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Palette.muted)
                        Text(item.note)
                            .font(.body)
                            .foregroundStyle(Palette.text2)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Space.md)
                    .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
                }

                if !item.waitReason.isEmpty && item.isWaiting {
                    Text("Asked again: \(item.waitReason)")
                        .font(.subheadline)
                        .foregroundStyle(Palette.warnText)
                        .padding(Space.md)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
                }

                settlementAndActions
            }
            .padding(Space.md)
        }
        .background(Palette.bg)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: initialItem.id) {
            if let fresh = await store.detail(project: initialItem.project, id: initialItem.id) {
                item = fresh
            }
            if !item.isRunning && !item.seen {
                await store.markSeen(item)
            }
        }
    }

    @ViewBuilder private var statusBadge: some View {
        if item.putAway != nil {
            Label("Done", systemImage: "checkmark")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Palette.okText)
        } else if item.isWaiting {
            Label("Waits for you", systemImage: "hand.raised")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Palette.warnText)
        } else if store.tidySupported {
            Text("No answer asked")
                .font(.caption)
                .foregroundStyle(Palette.muted)
        }
    }

    @ViewBuilder private var settlementAndActions: some View {
        if !item.isWaiting, let chat = item.chatAnswer {
            VStack(alignment: .leading, spacing: Space.sm) {
                Label("You answered in the chat, \(LiveTimeFormat.clock(chat.at))", systemImage: "message")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.okText)
                Text("“\(chat.text)”")
                    .font(.subheadline)
                    .foregroundStyle(Palette.text)
                    .padding(Space.sm)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.panel, in: RoundedRectangle(cornerRadius: Radius.md))
                Text("Settled from your reply")
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
            }
            .padding(Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.okText.opacity(0.12), in: RoundedRectangle(cornerRadius: Radius.lg))
            .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.okText.opacity(0.35)))

            settledButtons
        } else if item.isApproved {
            VStack(alignment: .leading, spacing: Space.xs) {
                Label("Done, you said yes\(item.markAt.map { " at \(LiveTimeFormat.clock($0))" } ?? "")", systemImage: "checkmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.okText)
                if item.newSinceApproval > 0 {
                    Text("Stayed done when new pictures arrived. Does not wait for you again.")
                        .font(.caption)
                        .foregroundStyle(Palette.text2)
                }
            }
            .padding(Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.okText.opacity(0.12), in: RoundedRectangle(cornerRadius: Radius.lg))
            .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.okText.opacity(0.35)))

            if item.newSinceApproval > 0 {
                HStack {
                    Image(systemName: "photo.on.rectangle")
                        .foregroundStyle(Palette.muted)
                    Text("\(item.newSinceApproval) new \(item.newSinceApproval == 1 ? "picture" : "pictures") since your yes")
                        .font(.subheadline)
                        .foregroundStyle(Palette.text2)
                    Spacer()
                }
                .padding(Space.md)
                .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
            }

            settledButtons
        } else if let pa = item.putAway {
            VStack(alignment: .leading, spacing: Space.xs) {
                Label(pa.reason.doneLine(at: pa.at), systemImage: "archivebox")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.okText)
                Text(item.newSincePutAway > 0 ? "Stayed in Done when a newer version arrived. Does not wait for you again." : "Stored in Done. Nothing is deleted.")
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
            }
            .padding(Space.md)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))

            if item.newSincePutAway > 0 {
                HStack {
                    Image(systemName: "photo.on.rectangle")
                        .foregroundStyle(Palette.muted)
                    Text("\(item.newSincePutAway) new \(item.newSincePutAway == 1 ? "version" : "versions") since you put it away")
                        .font(.subheadline)
                        .foregroundStyle(Palette.text2)
                    Spacer()
                }
                .padding(Space.md)
                .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
            }

            settledButtons
        } else if item.isWaiting || !store.tidySupported {
            // Waiting thing (or old hub): Looks good + Say what to change + quiet Put away.
            VStack(spacing: Space.sm) {
                Button {
                    busy = true
                    Task {
                        if let updated = await store.approve(item) { item = updated }
                        busy = false
                    }
                } label: {
                    Label("Looks good", systemImage: "checkmark")
                        .fontWeight(.semibold)
                        .foregroundStyle(Palette.onAccent)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(Palette.accentSolid, in: RoundedRectangle(cornerRadius: Radius.lg))
                }
                .disabled(busy)

                HStack(spacing: Space.sm) {
                    Button {
                        model.open(.project(item.project, section: "chat"))
                    } label: {
                        Label("Say what to change", systemImage: "pencil")
                            .font(.subheadline)
                            .foregroundStyle(Palette.text)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.line2))
                    }
                    .disabled(busy)

                    if store.tidySupported {
                        Button {
                            busy = true
                            Task {
                                if let updated = await store.putAway(item) { item = updated }
                                busy = false
                            }
                        } label: {
                            Label("Put away", systemImage: "archivebox")
                                .font(.subheadline)
                                .foregroundStyle(Palette.text)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.line2))
                        }
                        .disabled(busy)
                    }
                }

                if store.tidySupported {
                    Text("Put away sends no message and disturbs no agent.")
                        .font(.caption)
                        .foregroundStyle(Palette.muted)
                        .frame(maxWidth: .infinity, alignment: .center)
                }
            }
        } else {
            // Unasked thing on new hub: Put away only (no Looks good), plus quiet Write about this.
            VStack(spacing: Space.sm) {
                Button {
                    busy = true
                    Task {
                        if let updated = await store.putAway(item) { item = updated }
                        busy = false
                    }
                } label: {
                    Label("Put away", systemImage: "archivebox")
                        .fontWeight(.semibold)
                        .foregroundStyle(Palette.text)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
                        .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.line2))
                }
                .disabled(busy)

                Text("Moves to Done. Nothing is deleted and no message is sent.")
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity, alignment: .center)

                Button("Write about this") {
                    model.open(.project(item.project, section: "chat"))
                }
                .font(.footnote)
                .foregroundStyle(Palette.accentText)
                .padding(.top, Space.xs)
            }
        }
    }

    private var settledButtons: some View {
        HStack(spacing: Space.sm) {
            if item.putAway != nil {
                Button {
                    busy = true
                    Task {
                        if let updated = await store.bringBack(item) { item = updated }
                        busy = false
                    }
                } label: {
                    Label("Bring back", systemImage: "arrow.uturn.backward")
                        .font(.subheadline)
                        .foregroundStyle(Palette.text)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.line2))
                }
                .disabled(busy)
            } else if store.tidySupported {
                Button {
                    busy = true
                    Task {
                        if let updated = await store.putAway(item) { item = updated }
                        busy = false
                    }
                } label: {
                    Label("Put away", systemImage: "archivebox")
                        .font(.subheadline)
                        .foregroundStyle(Palette.text)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.line2))
                }
                .disabled(busy)
            }

            Button {
                model.open(.project(item.project, section: "chat"))
            } label: {
                Label("Say what to change", systemImage: "pencil")
                    .font(.subheadline)
                    .foregroundStyle(Palette.text)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.line2))
            }
            .disabled(busy)
        }
    }
}
