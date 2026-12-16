import PhotosUI
import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

enum ProjectPresentation: Equatable {
    case phone, duo

    static func resolve(shell: ShellLayout, regular: Bool, phone: Bool, size: CGSize, typeSize: DynamicTypeSize = .large) -> Self {
        regular && size.width >= 700 && size.width > size.height && !typeSize.isAccessibilitySize ? .duo : .phone
    }
}

enum ProjectPanel: String, Identifiable {
    case board, crew, seats, actions, settings
    var id: String { rawValue }
}

@MainActor
enum ProjectCrewDisplay {
    static func seat(_ peer: Peer, cards: [Card]) -> CrewSeatDisplay {
        let status = peer.status.lowercased()
        let card = cards.first { $0.assignee == peer.session && ["doing", "blocked"].contains($0.status) }
        let state: SeatDisplayState
        if !peer.online { state = .offline }
        else if card?.status == "blocked" || status.hasPrefix("blocked") { state = .blocked }
        else if card?.status == "doing" || status.hasPrefix("working") { state = .working }
        else if status.hasPrefix("waiting") { state = .waiting }
        else { state = .ready }
        let line = card.map { "#\($0.id) \($0.title)" }
        return CrewSeatDisplay(id: peer.session, name: CrewStore.spec(for: peer),
            vendor: peer.session, state: state, cardLine: line)
    }

    static func ordered(_ seats: [CrewSeatDisplay]) -> [CrewSeatDisplay] {
        func rank(_ state: SeatDisplayState) -> Int {
            switch state {
            case .working: 0
            case .waiting, .blocked: 1
            case .ready: 2
            case .offline: 3
            }
        }
        return seats.sorted {
            let left = rank($0.state), right = rank($1.state)
            return left == right ? $0.id < $1.id : left < right
        }
    }

    static let blockedLine = "Blocked on a prompt"

    static func leaderLine(seats: [CrewSeatDisplay], orchestratorWorking: Bool, blocked: Bool = false, includeTitle: Bool = true) -> String {
        // A session stopped at a prompt needs the operator before anything else moves (#15026).
        if blocked { return blockedLine }
        let working = seats.filter { $0.state == .working }
        if let first = working.first {
            let count = "\(working.count) working"
            guard let title = first.cardLine, !title.isEmpty else { return count }
            let card = includeTitle ? title : String(title.split(separator: " ").first ?? "")
            return "\(count) · \(first.name) on \(card)"
        }
        if orchestratorWorking { return "Orchestrator is working" }
        return seats.isEmpty ? "No crew connected" : "Crew is ready"
    }
}

struct ProjectView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.shellLayout) private var shell
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    let project: String
    var besideList = false
    private var panel: Binding<ProjectPanel?> {
        Binding(get: { model.openProjectSection.flatMap(ProjectPanel.init(rawValue:)) },
                set: { model.openProjectSection = $0?.rawValue })
    }
    @State private var photos = ChatAttachmentQueue()

    private var cards: [Card] { model.board.project == project ? model.board.cards : [] }
    private var peers: [Peer] { model.crew(project: project).seats.sorted { $0.session < $1.session } }
    private var seats: [CrewSeatDisplay] {
        ProjectCrewDisplay.ordered(peers.map { ProjectCrewDisplay.seat($0, cards: cards) })
    }
    private var chat: ChatStore { model.chat(project: project) }
    private var leaderLine: String {
        ProjectCrewDisplay.leaderLine(seats: seats, orchestratorWorking: chat.snapshot.meta.working,
                                     blocked: chat.snapshot.meta.blocked, includeTitle: false)
    }

    var body: some View {
        GeometryReader { geometry in
            let pose = DuoPose.read(geometry)
            let wide = ProjectPresentation.resolve(shell: shell, regular: sizeClass == .regular,
                phone: UIDevice.current.userInterfaceIdiom == .phone, size: geometry.size, typeSize: typeSize) == .duo
            if !besideList && !typeSize.isAccessibilitySize &&
                (pose == .landscape || pose == .portrait || (pose == .single && wide)) {
                DuoSplitView {
                    // A live preview can occupy this pane when the hub advertises one.
                    ProjectOverview(project: project).conversationPane(glow: Palette.warnText)
                } detail: {
                    conversation
                }
            } else {
                conversation
            }
        }
        .background(Palette.bg)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { panel.wrappedValue = .actions } label: { Label("Project actions", systemImage: "ellipsis") }
                    .accessibilityIdentifier("project.actions")
            }
        }
        .sheet(item: panel) { selected in
            ProjectSheet(project: project, selected: selected, panel: panel)
                .environment(\.duoPane, false)
                .trantorTheme()
        }
        .task(id: project) {
            await model.crew(project: project).refresh()
            await model.board.load(project: project)
        }
        .onAppear {
            let saved = model.chat(project: project).draftAttachments
            if photos.pending.isEmpty && !saved.isEmpty {
                photos.pending = saved.map { attachment in
                    PreparedAttachment(id: UUID(), attachment: attachment,
                        thumbnail: Data(base64Encoded: attachment.dataBase64).flatMap { UIImage(data: $0) })
                }
            }
        }
        .onChange(of: photos.pending) { _, pending in
            model.chat(project: project).draftAttachments = pending.map(\.attachment)
        }
        .onChange(of: model.chat(project: project).focusedToolID, initial: true) { _, target in
            if target != nil { panel.wrappedValue = nil }
        }
    }

    private var conversation: some View {
        ProjectChatView(store: chat, photos: photos, seats: seats, leaderLine: leaderLine,
                        onOpenCrew: { panel.wrappedValue = .crew })
            .conversationPane(glow: chat.pendingQuestions.isEmpty && chat.snapshot.prompt == nil ? Palette.working : Palette.warn)
    }
}

struct ProjectChatView: View {
    // Bindable so the composer can hold `$store.draft`: the draft lives on the per-project
    // ChatStore, so it survives switching Chat/Board/Crew and leaving the project.
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.duoComposing) private var duoComposing
    @Bindable var store: ChatStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var followingBottom = true
    @State private var unreadBelow = false
    @State private var contentFrame = CGRect.zero
    @State private var pickedPhotos: [PhotosPickerItem] = []
    var photos = ChatAttachmentQueue()
    var seats: [CrewSeatDisplay] = []
    var leaderLine = ""
    var onOpenCrew: () -> Void = {}
    // The keyboard belongs to a deliberate tap on the composer: nothing here ever sets `composing`
    // programmatically (no autofocus on appear); a transcript tap or drag ends it.
    @FocusState private var composing: Bool

    private var requests: [DecisionItem] {
        model.decisions.items.filter { $0.project == store.project }
    }
    private var relayAsks: [DecisionItem] {
        requests.filter { if case .ask = $0.kind { return true }; return false }
    }

    var body: some View {
        VStack(spacing: 0) {
            if !typeSize.isAccessibilitySize { header }
            GeometryReader { viewport in
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: Space.md) {
                            if typeSize.isAccessibilitySize { header }
                            if store.freshness.hasConfirmedData && store.turns.isEmpty && store.outgoing.isEmpty {
                                StageEmpty("Your project conversation", systemImage: "bubble.left.and.bubble.right",
                                           message: store.snapshot.host.isEmpty ? "Open this project in Trantor on your Mac to see the session here." : "Send a message to your orchestrator.")
                            }
                            ForEach(store.turns) { turn in
                                ChatTurnRow(turn: turn, delivery: store.delivery(for: turn), store: store)
                                    .id(turn.idx)
                            }
                            // The pending prompt sits where the session stopped: after what it
                            // has said, before the messages that wait on it.
                            if let prompt = store.snapshot.prompt {
                                ChatPromptCard(prompt: prompt, store: store).id("prompt-\(prompt.id)")
                            }
                            ForEach(store.unmirroredOutgoing) { prompt in
                                ChatOutgoingRow(prompt: prompt, store: store)
                            }
                            ForEach(relayAsks) { item in
                                RelayQuestionCard(item: item).id(item.id)
                            }
                            Color.clear.frame(height: 1).padding(.bottom, Space.sm).id("chat-bottom")
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .frame(minHeight: max(0, viewport.size.height - Space.sm), alignment: .bottom)
                        .padding([.horizontal, .top], Space.sm)
                        .onGeometryChange(for: CGRect.self) { geometry in
                            geometry.frame(in: .named("chat-scroll"))
                        } action: { frame in
                            let previous = contentFrame
                            contentFrame = frame
                            // A size change is layout, not a reader's scroll gesture.
                            if abs(previous.height - frame.height) < 1 {
                                followingBottom = frame.maxY <= viewport.size.height + 16
                                if followingBottom { unreadBelow = false }
                            }
                        }
                    }
                    .coordinateSpace(name: "chat-scroll")
                    .accessibilityIdentifier("chat.transcript")
                    .clipped()
                    .defaultScrollAnchor(.bottom)
                    .scrollDismissesKeyboard(.interactively)
                    .onTapGesture { composing = false }
                    .onChange(of: store.focusedToolID, initial: true) { _, _ in scrollToQuestion(proxy) }
                    .task(id: transcriptText) {
                        if store.focusedToolID != nil { scrollToQuestion(proxy) }
                        else if followingBottom {
                            // Wait for the new text to lay out before choosing the bottom offset.
                            await Task.yield()
                            guard !Task.isCancelled, followingBottom else { return }
                            proxy.scrollTo("chat-bottom", anchor: .bottom)
                        } else { unreadBelow = true }
                    }
                    // The keyboard takes the lower part of the transcript. A reader at the newest
                    // message stays there; a reader further up keeps their place. Only while the
                    // composer has the keyboard: any other change of height leaves the lines still.
                    .onChange(of: viewport.size.height) { _, _ in
                        guard composing, followingBottom else { return }
                        Task { @MainActor in
                            await Task.yield()
                            proxy.scrollTo("chat-bottom", anchor: .bottom)
                        }
                    }
                    // A message this reader just sent is shown, wherever they were reading.
                    .onChange(of: store.outgoing.last?.id) { _, sent in
                        guard sent != nil else { return }
                        Task { @MainActor in
                            await Task.yield()
                            proxy.scrollTo("chat-bottom", anchor: .bottom)
                        }
                    }
                    .refreshable { await store.refresh() }
                    .overlay(alignment: .bottomTrailing) {
                        if !followingBottom {
                            Button {
                                followingBottom = true
                                unreadBelow = false
                                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("chat-bottom", anchor: .bottom) }
                            } label: {
                                Image(systemName: "arrow.down")
                                    .font(.tHeadline)
                                    .frame(width: 44, height: 44)
                                    .background(Palette.raised, in: Circle())
                                    .overlay(alignment: .topTrailing) {
                                        if unreadBelow { Circle().fill(Palette.accent).frame(width: 8, height: 8) }
                                    }
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Jump to latest")
                            .accessibilityValue(unreadBelow ? "New messages below" : "")
                            .accessibilityIdentifier("chat.latest")
                            .padding(Space.sm)
                        }
                    }
                }
            }
            .overlay(alignment: .top) {
                // Routine polls must not move or cover the conversation. Initial loading and
                // stale/error recovery remain visible without changing the transcript's frame.
                if !store.freshness.hasConfirmedData || store.freshness.isStale || store.freshness.failure != nil {
                    StandardReadState(freshness: store.freshness, hasContent: true, recover: { recovery in
                        if recovery == .retry { Task { await store.refresh() } }
                        else { model.settingsSelected = true }
                    }) { EmptyView() } empty: { EmptyView() }
                    .background(Palette.panel)
                    .padding(.horizontal, Space.lg)
                }
            }
            Divider()
            composer.modifier(DuoFoldClear(includeInactive: typeSize.isAccessibilitySize))
        }
        .background(Palette.panel)
        // A destination can appear before the scene becomes active; load its first snapshot on appearance.
        .task { await store.refresh() }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await store.follow()
        }
        // Leaving the chat (section switch or nav pop) drops the keyboard, so returning can't restore focus.
        .onDisappear { composing = false }
        .onChange(of: composing) { _, focused in duoComposing?.wrappedValue = focused }
    }

    // Delivery receipts and polling timestamps do not count as new transcript text.
    private var transcriptText: [String] {
        store.turns.map { turn in
            "\(turn.idx):\(turn.role):" + turn.blocks.map { block in
                [block.kind, block.tool, block.text, block.answer ?? ""].joined(separator: "\n") +
                    block.ask.map { question in
                        question.question + question.options.map { $0.label + $0.description }.joined(separator: "\n")
                    }.joined(separator: "\n")
            }.joined(separator: "\n")
        } + store.unmirroredOutgoing.map { $0.text + $0.delivery.label }
            + relayAsks.map(\.id)
            + (store.snapshot.prompt.map { [$0.id, $0.title, $0.text] } ?? [])
    }

    private func scrollToQuestion(_ proxy: ScrollViewProxy) {
        guard let toolID = store.focusedToolID else { return }
        if store.snapshot.prompt?.id == toolID {
            followingBottom = false
            proxy.scrollTo("prompt-\(toolID)", anchor: .top)
            store.focusedToolID = nil
            return
        }
        if relayAsks.contains(where: { $0.id == toolID }) {
            followingBottom = false
            proxy.scrollTo(toolID, anchor: .top)
            store.focusedToolID = nil
            return
        }
        guard let turn = store.turns.first(where: { $0.blocks.contains { $0.toolID == toolID } }) else { return }
        followingBottom = false
        proxy.scrollTo(turn.idx, anchor: .top)
        store.focusedToolID = nil
    }

    private var header: some View {
        ProjectChatHeader(project: store.project, seats: seats,
            leaderLine: store.snapshot.meta.blocked ? ProjectCrewDisplay.blockedLine : leaderLine,
            orchestratorWorking: store.snapshot.meta.working,
            contextFraction: store.snapshot.meta.context.fraction, host: store.snapshot.host,
            waiting: requests.count + store.pendingQuestions.count + (store.snapshot.prompt == nil ? 0 : 1),
            onOpenCrew: onOpenCrew)
    }

    private var canSend: Bool {
        store.disabledReason == nil && photos.readyToSend && !store.sending &&
            !store.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && store.draft.utf16.count <= 8000
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            if !photos.pending.isEmpty { attachmentChips }
            if let error = photos.error { Text(error).font(.tCaption).foregroundStyle(Palette.down) }
            if !photos.readyToSend {
                ProgressView("Preparing photos…").font(.tCaption)
            }
            if let reason = store.disabledReason {
                Text(reason).font(.tCaption).foregroundStyle(Palette.textDim)
            } else if let error = store.sendError {
                Text(error).font(.tCaption).foregroundStyle(Palette.down)
            }
            if store.draft.utf16.count > 8000 {
                Text("Keep your message under 8,000 characters.").font(.tCaption).foregroundStyle(Palette.amber)
            }
            if typeSize.isAccessibilitySize {
                field
                HStack { photoButton; Spacer(); sendButton }
            } else {
                HStack(alignment: .bottom, spacing: Space.sm) {
                    photoButton
                    field
                    sendButton
                }
            }
        }
        .padding(Space.sm)
        .onChange(of: pickedPhotos) { _, items in
            guard !items.isEmpty else { return }
            let count = photos.beginPreparation(count: items.count)
            Task { await attach(Array(items.prefix(count))) }
        }
    }

    private var field: some View {
        TextField("Message", text: $store.draft, axis: .vertical)
            .font(.body).foregroundStyle(Palette.text).tint(Palette.accent)
            .lineLimit(1...(typeSize.isAccessibilitySize ? 2 : 5)).focused($composing)
            .accessibilityLabel("Message your orchestrator")
            .padding(Space.sm)
            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum)
            .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.button))
            .overlay(RoundedRectangle(cornerRadius: Radius.button).strokeBorder(Palette.controlEdge.opacity(0.6)))
            .accessibilityIdentifier("chat.composer")
    }

    private var photoButton: some View {
        PhotosPicker(selection: $pickedPhotos,
                     maxSelectionCount: max(1, ChatAttachment.maxCount - photos.pending.count),
                     matching: .images) {
            Image.trantor(.photo)
                .font(.tBody)
                .foregroundStyle(Palette.text2)
                .frame(minWidth: 44, minHeight: 44)
        }
        .accessibilityLabel("Attach photo")
        .accessibilityIdentifier("chat.attach")
        .disabled(store.disabledReason != nil || !photos.readyToSend || photos.pending.count >= ChatAttachment.maxCount)
    }

    private var sendButton: some View {
        Button {
            ComposerField.commit()
            guard canSend else { return }
            let text = store.draft
            let pending = photos.pending
            // The field empties with the tap and keeps the keyboard; the message is already
            // in the transcript as Sending. Only a send that fails brings the text back.
            store.draft = ""
            photos.pending = []
            ComposerField.empty(showing: text) { store.draft.isEmpty }
            followingBottom = true
            unreadBelow = false
            Task {
                if await store.send(text, attachments: pending.map(\.attachment)) { return }
                if store.draft.isEmpty { store.draft = text }
                if photos.pending.isEmpty { photos.pending = pending }
            }
        } label: {
            Group {
                if store.sending { ProgressView().tint(Palette.onAccent) }
                else { Image.trantor(.send) }
            }
            .frame(width: 44, height: 44)
            .foregroundStyle(Palette.onAccent)
            .background(Palette.accentSolid, in: RoundedRectangle(cornerRadius: Radius.button))
            .opacity(store.sending || canSend ? 1 : 0.35)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(store.sending ? "Sending message" : "Send message")
        .accessibilityIdentifier("chat.send")
        .disabled(!canSend)
    }

    /// Downscale the picked library photos in order; the picker selection clears once consumed
    /// so picking the same photo again still fires the change.
    private func attach(_ items: [PhotosPickerItem]) async {
        for item in items {
            let data = try? await item.loadTransferable(type: Data.self)
            await photos.finishPreparation(data)
        }
        pickedPhotos = []
    }

    private var attachmentChips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Space.sm) {
                ForEach(photos.pending) { prepared in
                    VStack(spacing: Space.xs) {
                        if let thumbnail = prepared.thumbnail {
                            Image(uiImage: thumbnail)
                                .resizable().scaledToFill()
                                .frame(width: 56, height: 56)
                                .clipShape(RoundedRectangle(cornerRadius: Radius.sm))
                        } else {
                            Image.trantor(.photo)
                                .frame(width: 56, height: 56)
                                .background(Palette.raise, in: RoundedRectangle(cornerRadius: Radius.sm))
                        }
                        Text(prepared.name).font(.tCaption).lineLimit(1).frame(maxWidth: 56)
                    }
                    .overlay(alignment: .topTrailing) {
                        Button {
                            photos.pending.removeAll { $0.id == prepared.id }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.tCallout)
                                .foregroundStyle(Palette.text2)
                                .frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Remove \(prepared.name)")
                    }
                }
            }
        }
    }
}

struct ChatTurnPart: Identifiable {
    let id: Int
    var blocks: [ChatBlock]
    var tools: Bool { blocks.first.map { $0.kind == "tool" && !$0.isQuestion } ?? false }

    static func grouped(_ blocks: [ChatBlock]) -> [Self] {
        var parts: [Self] = []
        for (index, block) in blocks.enumerated() {
            if block.kind == "tool", !block.isQuestion, parts.last?.tools == true {
                parts[parts.count - 1].blocks.append(block)
            } else { parts.append(Self(id: index, blocks: [block])) }
        }
        return parts
    }
}

struct ChatTurnRow: View {
    let turn: ChatTurn
    let delivery: PromptDelivery?
    let store: ChatStore
    private var mine: Bool { turn.role == "user" }

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            if mine { Spacer(minLength: Space.lg) }
            VStack(alignment: mine ? .trailing : .leading, spacing: Space.sm) {
                if !mine && !turn.blocks.allSatisfy(\.isQuestion) {
                    HStack(spacing: Space.xs) {
                        SeatAstronaut(seat: store.snapshot.meta.model, state: .ready, size: .s24, decorative: true, showsStateMark: false)
                        Text("Orchestrator").font(.subheadline.bold())
                    }
                }
                ForEach(ChatTurnPart.grouped(turn.blocks)) { part in
                    if part.tools {
                        DisclosureGroup {
                            ForEach(Array(part.blocks.enumerated()), id: \.offset) { _, block in
                                VStack(alignment: .leading, spacing: Space.xs) {
                                    Text(block.tool.isEmpty ? "Command" : block.tool).font(.tCaption)
                                    Text(block.text).font(.tDataSmall).textSelection(.enabled)
                                        .fixedSize(horizontal: false, vertical: true)
                                }.frame(maxWidth: .infinity, alignment: .leading)
                            }
                        } label: {
                            Label("Ran \(part.blocks.count) \(part.blocks.count == 1 ? "command" : "commands")", systemImage: "terminal")
                        }
                        .font(.tCallout).foregroundStyle(Palette.text2)
                        .padding(Space.sm)
                        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.sm))
                    } else if let block = part.blocks.first {
                        if block.isQuestion {
                            ChatQuestionCard(block: block, store: store).id(block.toolID)
                        } else if block.kind == "text" || block.kind == "thinking" {
                            if mine {
                                ProjectMessageBubble(message: AttributedString(block.text), mine: true).textSelection(.enabled)
                            } else {
                                ChatMarkdown(source: block.text)
                            }
                        } else if !block.text.isEmpty {
                            Text(block.text).font(.tCallout).foregroundStyle(Palette.textDim)
                        }
                    }
                }
                if mine && (delivery != nil || turn.queued) {
                    Text(delivery?.label ?? "Queued").font(.tCaption).foregroundStyle(Palette.textDim)
                }
            }
            .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        }
    }
}

struct ProjectMessageBubble: View {
    let message: AttributedString
    let mine: Bool

    var body: some View {
        Text(message).font(.body).foregroundStyle(Palette.text)
            .fixedSize(horizontal: false, vertical: true)
            .padding(Space.sm)
            .background(mine ? Palette.selectedBg : Palette.panel2,
                        in: RoundedRectangle(cornerRadius: Radius.card))
    }
}
