import HubClient
import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

struct NowSelection: Equatable {
    private(set) var item: DecisionItem?

    mutating func select(_ id: String?, in items: [DecisionItem]) {
        guard let id else { item = nil; return }
        if let current = items.first(where: { $0.id == id }) { item = current }
        else if item?.id != id { item = nil }
    }

    func current(id: String?, in items: [DecisionItem]) -> DecisionItem? {
        guard let id else { return nil }
        return items.first { $0.id == id } ?? (item?.id == id ? item : nil)
    }
}

enum NowPresentation {
    static func subtitle(current: Int, stale: Int) -> String { "\(current) need you · \(stale) stale" }

    static func working(_ peers: [Peer]) -> [Peer] {
        peers.filter { $0.online && $0.status.hasPrefix("working") && !AuroraStandingState.hasFailed($0) }
    }

    static func allClear(items: [DecisionItem], peers: [Peer], connected: Bool,
                         decisions: Freshness, fleet: Freshness) -> Bool {
        connected && items.isEmpty && working(peers).isEmpty &&
            // A poll in flight over two confirmed reads is still all clear; the panel must not blink.
            [decisions, fleet].allSatisfy { $0.hasConfirmedData && !$0.isStale && $0.failure == nil }
    }
}

struct NowDecisionSummary {
    let item: DecisionItem
    var kind: String {
        switch item.kind { case .hold: return "File hold"; case .gate: return "Verify gate"
        case .proposal: return "Proposal"; case .ask: return "Question" }
    }
    var title: String {
        switch item.kind {
        case .hold(let hold): return "\(hold.session.isEmpty ? "A seat" : hold.session) wants to edit \(hold.file)"
        case .gate(let gate): return gate.claim
        case .proposal(let proposal): return proposal.scope
        case .ask(let ask): return ask.text
        }
    }
    var requester: String {
        switch item.kind { case .hold(let h): return h.session; case .gate(let g): return g.by
        case .proposal(let p): return p.session; case .ask(let a): return a.from }
    }
    func actions(authentication: String?) -> StandardDecisionActions {
        let suffix = authentication.map { " with \($0)" } ?? ""
        switch item.kind {
        case .hold: return StandardDecisionActions(open: "Open", decline: "No-go", affirm: "Go" + suffix)
        case .gate: return StandardDecisionActions(open: "Open", decline: "Failed", affirm: "Verified" + suffix)
        case .proposal: return StandardDecisionActions(open: "Open in project", decline: "Decline", affirm: "Approve" + suffix)
        case .ask: return StandardDecisionActions(open: "Open in project", decline: nil, affirm: "Send reply")
        }
    }
}

public struct DecisionsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.shellLayout) private var shellLayout
    @State private var queueAnchor: String?
    @State private var pairedLayout = false
    @State private var showingStale = false
    @State private var receipt: String?
    @State private var selection = NowSelection()
    @AccessibilityFocusState private var focusedDetail: String?

    public init() {}

    private var selectedID: String? { model.selectedDecision }
    private var split: Bool { pairedLayout && shellLayout != .sidebarOverlay && !typeSize.isAccessibilitySize }
    private var overlayDetail: Bool { shellLayout == .sidebarOverlay }
    private var selectedItem: DecisionItem? {
        selection.current(id: selectedID, in: model.decisions.items) ??
            (model.decisions.conflictItem?.id == selectedID ? model.decisions.conflictItem : nil)
    }
    private var working: [Peer] { NowPresentation.working(model.fleet.peers) }
    private var prompts: [ChatStore] { model.promptChats }
    private var needsYouCount: Int { model.needsYouCount }
    private var staleCount: Int { model.decisions.staleQuestions.count + model.decisions.staleGates.count }
    private var orderedIDs: [String] {
        model.terminalRequests.map(\.id) + model.decisions.items.map(\.id) + model.questionRequests.map(\.id)
    }
    private var selectedChat: NowChatRequest? {
        (model.terminalRequests + model.questionRequests).first { $0.id == selectedID }
    }
    private var allClear: Bool {
        selectedID == nil && needsYouCount == 0 && NowPresentation.allClear(items: model.decisions.items, peers: model.fleet.peers, connected: model.isConnected,
                                 decisions: model.decisions.freshness, fleet: model.fleet.freshness)
    }

    public var body: some View {
        let regular = sizeClass == .regular
        return Group {
            if split {
                DuoSplitView { queue.conversationPane(glow: Palette.warn) } detail: {
                    detail.conversationPane()
                        .accessibilityIdentifier("decisions.detail")
                }
            } else if overlayDetail {
                // Only the iPad overlay gets an inspector: on the Duo its container hides the stack's
                // tab-bar visibility from the TabView, so open landscape drew the bar beside the rail.
                queue.inspector(isPresented: Binding(get: { selectedID != nil }, set: { if !$0 { backToNow() } })) {
                    detail.padding(Space.md)
                }
            } else if selectedID != nil {
                detail.conversationPane()
            } else { queue.conversationPane(glow: needsYouCount > 0 ? Palette.warn : Palette.okText) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .stage()
        .onGeometryChange(for: Bool.self) { proxy in
            let pose = DuoPose.read(proxy)
            return pose == .landscape || pose == .portrait || (pose == .single && regular && proxy.size.width >= 700)
        } action: { pairedLayout = $0 }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            SettingsToolbar()
            if selectedID != nil && !split {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Back to Now", action: backToNow)
                        .accessibilityIdentifier("decisions.back")
                }
            }
        }
        .sheet(isPresented: $showingStale) { staleList }
        .refreshable { await refresh() }
        .sensoryFeedback(.success, trigger: model.decisions.confirmedWriteCount)
        .onChange(of: selectedID, initial: true) { _, id in
            selection.select(id, in: model.decisions.items)
            focusedDetail = id
        }
        .onChange(of: model.decisions.notice, initial: true) { _, notice in
            if notice != nil, let item = model.decisions.conflictItem { model.open(.decision(item.id)) }
        }
        .onChange(of: model.decisions.items, initial: true) { _, items in
            selectFirstIfNeeded()
            selection.select(selectedID, in: items)
        }
        .onChange(of: orderedIDs) { old, ids in
            if let selectedID, old.contains(selectedID), !ids.contains(selectedID),
               model.decisions.conflictItem?.id != selectedID {
                model.selectedDecision = nil
            }
            selectFirstIfNeeded()
        }
        .onChange(of: model.decisions.confirmedWriteCount) { _, _ in
            receipt = "Decision recorded"
            selectFirstIfNeeded()
        }
        .onChange(of: model.destination) { _, _ in selectFirstIfNeeded() }
        .onChange(of: split) { _, isSplit in
            if isSplit { selectFirstIfNeeded() }
        }
    }

    private var queue: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Space.sm) {
                    Text("Now").font(.title.bold()).accessibilityAddTraits(.isHeader).id("needs-you")
                    Text(NowPresentation.subtitle(current: needsYouCount, stale: staleCount))
                        .font(.subheadline).foregroundStyle(Palette.muted)
                    if !split, let receipt { Label(receipt, systemImage: "checkmark").foregroundStyle(Palette.okText) }
                    Eyebrow("Needs you").accessibilityAddTraits(.isHeader)
                    ForEach(model.terminalRequests) { request in chatRow(request).id(request.id) }
                    StandardReadState(freshness: model.decisions.freshness, hasContent: !model.decisions.items.isEmpty,
                                      recover: recover) {
                        ForEach(model.decisions.items) { item in
                            if split {
                                NowDecisionRow(item: item, selected: selectedID == item.id) { model.open(.decision(item.id)) }
                                    .id(item.id).readingRow(item.id)
                            } else if case .ask = item.kind {
                                RelayQuestionCard(item: item).readingRow(item.id)
                            } else {
                                NowReviewRow(item: item) { model.open(.decision(item.id)) }.readingRow(item.id)
                            }
                        }
                    } empty: {
                        if !allClear && needsYouCount == 0 { Text("No decisions waiting.").font(.tCallout).foregroundStyle(Palette.text2) }
                    }
                    ForEach(model.questionRequests) { request in chatRow(request).id(request.id) }
                    if staleCount > 0 {
                        Button { showingStale = true } label: {
                            HStack {
                                Text("Stale · \(staleCount)")
                                Spacer()
                                Image(systemName: "chevron.right")
                            }
                            .font(.subheadline).foregroundStyle(Palette.muted)
                            .padding(.horizontal, Space.md).frame(minHeight: HitTarget.minimum)
                            .overlay(RoundedRectangle(cornerRadius: Radius.button)
                                .strokeBorder(Palette.muted.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4])))
                        }
                        .buttonStyle(.plain).accessibilityIdentifier("now.stale")
                    }
                    if allClear {
                        StandardEmptyState(title: "All clear", explanation: confirmedDescription,
                                           actionTitle: "Open a project") { model.selection = .projects }
                        if model.projects.freshness.hasConfirmedData && model.projects.projects.isEmpty {
                            Text("Start a project is not available on this phone yet. Create one on your connected Mac.")
                                .font(.tCallout).foregroundStyle(Palette.muted)
                        }
                    }
                    NowUsageLine()
                    Text(model.fleet.freshness.hasConfirmedData || !working.isEmpty ? "Working · \(working.count)" : "Working").font(.tTitle)
                        .accessibilityAddTraits(.isHeader)
                    StandardReadState(freshness: model.fleet.freshness, hasContent: !working.isEmpty, recover: recover) {
                        ForEach(working) { peer in
                            NowWorkingRow(peer: peer) { openSeat(peer) }.readingRow(peer.id)
                        }
                    } empty: {
                        if !allClear { Text("No seats working.").font(.tCallout).foregroundStyle(Palette.text2) }
                    }
                }
                .padding(Space.md)
                .scrollTargetLayout()
            }
            .scrollPosition(id: $queueAnchor)
            .onChange(of: selectedID) { _, id in
                if let id, orderedIDs.contains(id) {
                    proxy.scrollTo(id == orderedIDs.first ? "needs-you" : id, anchor: .top)
                }
            }
        }
        .stage()
        .accessibilityIdentifier("decisions.queue")
    }

    private var staleList: some View {
        NavigationStack {
            List {
                ForEach(model.decisions.staleGates) { gate in
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text(gate.claim)
                        Text(gate.stale?.reason ?? "No longer waiting").font(.caption).foregroundStyle(Palette.muted)
                    }
                }
                ForEach(model.decisions.staleQuestions) { ask in
                    VStack(alignment: .leading, spacing: Space.xs) {
                        Text(ask.text)
                        Text(ask.inboxQuestion?.reason ?? "No longer waiting").font(.caption).foregroundStyle(Palette.muted)
                    }
                }
            }
            .navigationTitle("Stale · \(staleCount)")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Close") { showingStale = false } } }
        }.trantorTheme()
    }

    @ViewBuilder private func chatRow(_ request: NowChatRequest) -> some View {
        if split {
            StandardRow(selected: selectedID == request.id,
                        accessibilityText: "\(request.project), \(request.kind), \(request.title)",
                        action: { model.open(.decision(request.id)) }) {
                ConversationMark(name: request.project)
                VStack(alignment: .leading) {
                    Text("\(request.kind) · \(request.project)").font(.subheadline).foregroundStyle(Palette.warnText)
                    Text(request.title).font(.headline).lineLimit(1)
                }
            }.clipShape(RoundedRectangle(cornerRadius: Radius.lg)).readingRow(request.id)
        } else { request.card(model: model).readingRow(request.id) }
    }

    /// Says the hub answered, without the time of the answer: a time here would change on every poll.
    private var confirmedDescription: String { "No decisions waiting and no seats working. Connected." }

    private var detail: some View {
        VStack(spacing: 0) {
            if split, let receipt {
                Label(receipt, systemImage: "checkmark").font(.subheadline.bold())
                    .foregroundStyle(Palette.okText).padding(Space.sm)
            }
            decisionBody
        }
    }

    @ViewBuilder private var decisionBody: some View {
        if let request = selectedChat {
            ScrollView { request.card(model: model).padding(Space.md) }.id(request.id)
        } else if let item = selectedItem {
            let state = model.decisions.actions[item.id]
            if case .alreadyDecided(let message) = state {
                outcome(title: "Already decided", message: message, item: item)
            } else if state == .confirmed {
                outcome(title: "Decision recorded", message: "The hub accepted your decision. Refresh to check the queue.", item: item)
            } else if !model.decisions.items.contains(where: { $0.id == item.id }) && state?.isBusy != true {
                outcome(title: "No longer waiting", message: "This request is no longer in the queue.", item: item)
            } else {
                DecisionItemCard(item: item, state: state,
                                 note: Binding(get: { model.decisions.drafts[item.id, default: ""] }, set: { model.decisions.drafts[item.id] = $0 }),
                                 onOpen: { openProject(item.project) }, onBack: nil)
                    .accessibilityFocused($focusedDetail, equals: item.id)
                    .id("detail-\(item.id)")
            }
        } else if selectedID != nil {
            VStack(alignment: .leading, spacing: Space.md) {
                Text("Request unavailable").font(.tTitle)
                Text("Refresh the queue or return to Now.").font(.tBody)
                StandardAction(title: "Back to Now", kind: .prominent, action: backToNow)
            }
        } else {
            // Open, this pane sits beside the list: with a prompt pending it must not say nothing waits.
            Text(prompts.isEmpty ? "No decisions waiting." : Self.promptWaiting).font(.tBody).foregroundStyle(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    static let promptWaiting = "A session is waiting at a prompt. Answer it in the list."

    private func outcome(title: String, message: String, item: DecisionItem) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.lg) {
                Label(title, systemImage: "info.circle").font(.tTitle)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityFocused($focusedDetail, equals: item.id)
                Text(NowDecisionSummary(item: item).title).font(.tHeadline)
                Text(message).font(.tBody).foregroundStyle(Palette.text2)
                if !item.project.isEmpty {
                    StandardAction(title: "Open in project", kind: .borderless) { openProject(item.project) }
                }
                StandardAction(title: "Back to Now", kind: .prominent, action: backToNow)
            }
            .padding(Space.lg)
        }
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.lg))
        .accessibilityIdentifier("decision.outcome")
    }

    private func selectFirstIfNeeded() {
        guard model.destination == .now, split, selectedID == nil,
              let first = orderedIDs.first else { return }
        model.selectedDecision = first
    }

    private func backToNow() {
        if let selectedID { model.decisions.dismissNote(for: selectedID) }
        model.decisions.notice = nil
        model.fallBackToNow()
        if split { selectFirstIfNeeded() }
    }

    private func openProject(_ project: String) {
        if project.isEmpty { model.open(.section(.projects)) }
        else { model.open(.project(project, section: "chat")) }
    }

    private func openSeat(_ peer: Peer) {
        model.open(.seat(peer.session))
    }

    private func recover(_ recovery: FailureRecovery) {
        switch recovery {
        case .retry: Task { await refresh() }
        case .pairAgain: model.showPairingSummary = true
        case .openSettings: model.settingsSelected = true
        case .goBack: backToNow()
        }
    }

    private func refresh() async {
        async let decisions: Void = model.decisions.refresh()
        async let fleet: Void = model.fleet.refresh()
        async let prompts: Void = model.refreshPrompts()
        _ = await (decisions, fleet, prompts)
    }
}

struct NowReviewRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let item: DecisionItem
    let action: () -> Void

    var body: some View {
        let summary = NowDecisionSummary(item: item)
        VStack(alignment: .leading, spacing: Space.sm) {
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: Space.sm))
            layout {
                Label(summary.kind, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(Palette.warnText)
                HStack(spacing: Space.sm) {
                    ConversationMark(name: item.project)
                    Text(item.project).foregroundStyle(Palette.muted)
                    SeatAstronaut(seat: summary.requester, status: .needsYou, size: .s24, decorative: true)
                }
            }.font(.subheadline)
            Text(summary.title).font(.headline).fixedSize(horizontal: false, vertical: true)
            StandardAction(title: item.kind.reviewLabel, action: action)
                .accessibilityIdentifier("decisions.select.\(item.id)")
        }
        .padding(Space.md)
        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
    }
}

private extension DecisionKind {
    var reviewLabel: String {
        switch self {
        case .proposal: "Review and approve"
        case .gate: "Review verification"
        case .hold: "Review file hold"
        case .ask: "Reply"
        }
    }
}

struct NowDecisionRow: View {
    let item: DecisionItem
    let selected: Bool
    let action: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            let summary = NowDecisionSummary(item: item)
            let age = compactAge(item.ts, now: context.date)
            StandardRow(selected: selected,
                        accessibilityText: "\(summary.kind), \(item.project), \(summary.title), \(age)", action: action) {
                SeatAstronaut(seat: summary.requester, status: .needsYou, size: .s32, decorative: true)
                VStack(alignment: .leading, spacing: Space.xs) {
                    Text("\(summary.kind) · \(item.project)").font(.tCallout)
                        .foregroundStyle(Palette.text2).lineLimit(1)
                    Text(summary.title).font(.tHeadline).lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .accessibilityIdentifier("decisions.select.\(item.id)")
            .accessibilityHint("Open decision")
            .clipShape(RoundedRectangle(cornerRadius: Radius.lg))
        }
    }
}

struct NowWorkingRow: View {
    let peer: Peer
    let action: () -> Void

    func accessibilityText(age: String) -> String {
        [peer.session, peer.project, "Working", peer.status, peer.machine, age].filter { !$0.isEmpty }.joined(separator: ", ")
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            let age = peer.lastSeen > 0 ? "Last seen \(compactAge(peer.lastSeen, now: context.date))" : "Last seen unavailable"
            StandardRow(accessibilityText: accessibilityText(age: age), action: action) {
                SeatAstronaut(seat: peer.llm.isEmpty ? peer.session : peer.llm, status: .working,
                              size: .s32, surface: Palette.panel2, decorative: true)
                VStack(alignment: .leading, spacing: Space.xs) {
                    Text("\(CrewStore.spec(for: peer))  \(Text("Working").foregroundStyle(Palette.workingText))").font(.headline)
                    Text([peer.project, peer.machine].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.subheadline).foregroundStyle(Palette.muted)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: Radius.lg))
            .accessibilityIdentifier("now.seat.\(peer.id)")
        }
    }
}

struct DecisionActionBounds: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] { [:] }
    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue(), uniquingKeysWith: { _, next in next })
    }
}

struct DecisionItemCard: View {
    @Environment(AppModel.self) private var model
    @Environment(\.duoComposing) private var duoComposing
    @Environment(\.dynamicTypeSize) private var typeSize
    let item: DecisionItem
    let state: DecisionActionState?
    @Binding var note: String
    let onOpen: () -> Void
    var onBack: (() -> Void)?
    @FocusState private var composing: Bool
    @State private var confirmWaive = false

    private var summary: NowDecisionSummary { NowDecisionSummary(item: item) }
    private var actionState: StandardActionState {
        switch state {
        case .authenticating(let method): return StandardActionState(busyLabel: "Confirm with \(method)")
        case .pending: return StandardActionState(busyLabel: "Waiting for hub")
        default:
            if case .ask = item.kind, note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return StandardActionState(disabledReason: "Enter a reply.")
            }
            return StandardActionState()
        }
    }
    private var error: String? {
        if case .failed(let message) = state { return message }
        return nil
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: Space.md) {
                        if let onBack {
                            StandardAction(title: "Back to Now", kind: .borderless, action: onBack)
                        }
                        VStack(alignment: .leading, spacing: Space.sm) {
                            projectHeader
                            StatusGlyph(.needsYou, form: .inline).font(.tCallout)
                        }
                        Text(summary.title).font(.title2.bold())
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityAddTraits(.isHeader)
                        Text("\(summary.kind) · \(compactAge(item.ts, now: context.date))")
                            .font(.tData).foregroundStyle(Palette.muted)
                        evidence
                        if let error { Text(error).font(.tBody).foregroundStyle(Palette.badText) }
                        StandardAction(title: "Open in chat", kind: .borderless, action: onOpen)
                        if model.decisions.requiresAuthentication() {
                            Text("Confirm with \(model.decisions.authenticationMethod())")
                                .font(.tCaption).foregroundStyle(Palette.muted)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Space.md)
                }
                .accessibilityIdentifier("decision.body")
                Divider()
                actionFooter
                    .padding(Space.sm)
                    .background(Palette.panel2)
            }
            .foregroundStyle(Palette.text)
            .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.lg))
        }
        .onChange(of: composing) { _, focused in duoComposing?.wrappedValue = focused }
        .onDisappear { duoComposing?.wrappedValue = false }
        .confirmationDialog("Waive verification?", isPresented: $confirmWaive, titleVisibility: .visible) {
            Button("Waive") {
                guard case .gate(let gate) = item.kind else { return }
                Task { await model.decisions.resolveGate(gate, as: .waived, note: note) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Waive closes this gate without claiming the evidence was verified.")
        }
        .accessibilityIdentifier("decision.card.\(item.id)")
        .transformAnchorPreference(key: DecisionActionBounds.self, value: .bounds) { $0["card"] = $1 }
    }

    private var projectHeader: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Space.sm) {
                ProjectTile(item.project)
                Text(item.project).font(.tHeadline).fixedSize()
            }
            VStack(alignment: .leading, spacing: Space.sm) {
                ProjectTile(item.project)
                ScrollView(.horizontal) {
                    Text(item.project).font(.tHeadline).fixedSize()
                }
            }
        }
    }

    private var actionFooter: some View {
        let actions = summary.actions(authentication: nil)
        let spoken = summary.actions(authentication: model.decisions.requiresAuthentication() ? model.decisions.authenticationMethod() : nil)
        return VStack(spacing: Space.sm) {
            if let decline = actions.decline {
                StandardAction(title: decline) { decide(affirm: false) }
                    .disabled(!actionState.isEnabled)
                    .accessibilityHint(actionState.reason ?? "")
                    .accessibilityIdentifier("decision.decline")
                    .anchorPreference(key: DecisionActionBounds.self, value: .bounds) { ["decision.decline": $0] }
            }
            StandardAction(title: typeSize.isAccessibilitySize ? actions.affirm : spoken.affirm, kind: .prominent, state: actionState) { decide(affirm: true) }
                .accessibilityLabel(spoken.affirm)
                .accessibilityIdentifier("decision.affirm")
                .anchorPreference(key: DecisionActionBounds.self, value: .bounds) { ["decision.affirm": $0] }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var evidence: some View {
        if !summary.requester.isEmpty {
            HStack(alignment: .top, spacing: Space.sm) {
                SeatAstronaut(seat: summary.requester, status: .needsYou, size: .s44, decorative: true)
                Text(summary.requester).font(.tHeadline).fixedSize(horizontal: false, vertical: true)
            }
        }
        switch item.kind {
        case .hold(let hold):
            NowEvidenceLine(label: "File", text: hold.file, mono: true)
            if !hold.other.isEmpty { NowEvidenceLine(label: "Conflict", text: "\(hold.other) is also working on this file.") }
        case .gate(let gate):
            if !gate.why.isEmpty { NowEvidenceLine(label: "Why", text: gate.why) }
            if !gate.howToVerify.isEmpty { NowEvidenceLine(label: "How", text: gate.howToVerify, mono: true) }
            noteField("Note (optional)")
            StandardAction(title: "Waive", kind: .borderless,
                           state: StandardActionState(disabledReason: state?.isBusy == true ? "Wait for this decision." : nil)) {
                confirmWaive = true
            }
            Text("Waive closes the gate without verifying the claim.").font(.tCaption).foregroundStyle(Palette.muted)
        case .proposal(let proposal):
            if !proposal.condition.isEmpty { NowEvidenceLine(label: "When", text: proposal.condition) }
            if !proposal.exclusions.isEmpty { NowEvidenceLine(label: "Excludes", text: proposal.exclusions) }
            noteField("Note (optional)")
        case .ask(let ask):
            ForEach(ask.options ?? [], id: \.self) { option in
                Button(option) { note = option; decide(affirm: true) }
                    .disabled(state?.isBusy == true)
            }
            noteField("Reply")
        }
    }

    private func noteField(_ label: String) -> some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Text(label).font(.tHeadline)
            WellField(label, text: $note, axis: .vertical)
                .accessibilityLabel(label)
                .accessibilityIdentifier("decision.note")
                .focused($composing)
                .disabled(state?.isBusy == true)
        }
    }

    private func decide(affirm: Bool) {
        let draft = note
        Task {
            let store = model.decisions
            switch item.kind {
            case .hold(let hold): await store.decideHold(hold, go: affirm)
            case .gate(let gate): await store.resolveGate(gate, as: affirm ? .verified : .failed, note: draft)
            case .proposal(let proposal): await store.decideProposal(proposal, approve: affirm, note: draft)
            case .ask(let ask): await store.reply(to: ask, text: draft)
            }
        }
    }
}

private struct NowEvidenceLine: View {
    let label: String
    let text: String
    var mono = false

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Text(label).font(.tCaption).foregroundStyle(Palette.textDim)
            Text(text).font(mono ? .tData : .tCallout).foregroundStyle(Palette.text2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}

/// "kimi-8 · wants to edit": the seat's mark, name and what it wants.
struct SeatLine: View {
    let seat: String
    let verb: String
    var body: some View {
        HStack(spacing: Space.sm) {
            SeatOrb(seat, size: 28)
            Text(seat).font(.footnote.monospaced().weight(.medium)).foregroundStyle(Palette.text).lineLimit(1)
            Text(verb).font(.tCallout).foregroundStyle(Palette.textDim)
        }
        .accessibilityElement(children: .combine)
    }
}

/// A labelled detail line: dim mono label, text beside it.
struct Detail: View {
    let label: String
    let text: String
    var mono = false
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
            Text(label.uppercased()).font(.tEyebrow).tracking(1.4).foregroundStyle(Palette.textDim)
                .frame(width: 58, alignment: .leading)
            Text(text).font(mono ? .tData : .tCallout).foregroundStyle(Palette.text2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}

#Preview("Decisions") {
    NavigationStack { DecisionsView().stage() }.environment(DemoData.model()).trantorTheme()
}
