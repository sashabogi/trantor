import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// Activity Messages: conversations listed like projects (who, last line, when, how many unread), a
/// selected conversation kept in a detail pane on large widths, a reply composer and the New message
/// sheet. The selected thread is `AppModel.selectedThread`, so routes, rotation and folding keep it.
public struct InboxView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var composing = false

    public init() {}

    private var wide: Bool { sizeClass == .regular && !typeSize.isAccessibilitySize }

    public var body: some View {
        Group {
            if wide {
                DuoSplitView {
                    list
                } detail: {
                    if let counterpart = InboxSelection.counterpart(model.selectedThread, in: model.inbox.threads) {
                        ThreadView(counterpart: counterpart).id(counterpart)
                    } else {
                        InboxNoThreadSelected()
                    }
                }
            } else {
                list
            }
        }
        .background(Palette.bg)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: Binding(
            get: { wide ? nil : model.selectedThread },
            set: { model.selectedThread = $0 }
        )) { ThreadView(counterpart: $0) }
        .toolbar {
            newMessageToolbar
        }
        .sheet(isPresented: $composing) { NewMessageSheet().trantorTheme() }
        .refreshable { await model.inbox.refresh() }
    }

    private var newMessageToolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Button { composing = true } label: { Label { Text("New message") } icon: { Image.trantor(.add) } }
                .accessibilityIdentifier("inbox.new")
        }
    }

    private var list: some View {
        let inbox = model.inbox
        let selected = wide ? InboxSelection.counterpart(model.selectedThread, in: inbox.threads) : nil
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.md) {
                ActivityHeader(subtitle: InboxSelection.countLine(threads: inbox.threads.count, unread: inbox.unreadCount))
                    .accessibilityIdentifier("inbox.unreadCount")
                StandardReadState(freshness: inbox.freshness, hasContent: !inbox.threads.isEmpty,
                                  recover: { FleetActivityRecovery.perform($0, model: model) { await inbox.refresh() } }) {
                    ListPanel {
                        ForEach(inbox.threads) { thread in
                            let peer = model.fleet.peers.first { $0.session == thread.counterpart }
                            ThreadListRow(name: InboxSelection.name(thread.counterpart), vendor: thread.counterpart,
                                          state: peer.map(FleetSeatList.state) ?? .offline,
                                          lastLine: InboxSelection.lastLine(thread.last, identity: inbox.identity),
                                          time: thread.last.map { compactAge($0.ts) } ?? "",
                                          unread: InboxSelection.unread(thread, inbox: inbox),
                                          selected: selected == thread.counterpart) {
                                model.selectedThread = thread.counterpart
                            }
                            .accessibilityIdentifier("inbox.thread.\(thread.counterpart)")
                            .readingRow(thread.counterpart)
                            if thread.id != inbox.threads.last?.id { Hairline().padding(.horizontal, Space.sm) }
                        }
                    }
                } empty: {
                    StandardEmptyState(title: "No messages",
                                       explanation: "Messages between this device and your seats appear here.",
                                       actionTitle: "New message") { composing = true }
                }
            }
            .padding(.horizontal, Space.lg).padding(.vertical, Space.md)
        }
    }
}

enum InboxSelection {
    /// The selected thread when it still exists, else (large widths) the newest thread.
    static func counterpart(_ selected: String?, in threads: [InboxThread]) -> String? {
        if let selected, threads.contains(where: { $0.counterpart == selected }) { return selected }
        return threads.first?.counterpart
    }

    @MainActor static func isUnread(_ thread: InboxThread, inbox: InboxStore) -> Bool { unread(thread, inbox: inbox) > 0 }

    /// How many of the thread's messages to this device arrived after the last look.
    @MainActor static func unread(_ thread: InboxThread, inbox: InboxStore) -> Int {
        thread.messages.filter { $0.to == inbox.identity && $0.id > inbox.readUpTo }.count
    }

    /// "7 conversations · 3 unread".
    static func countLine(threads: Int, unread: Int) -> String {
        "\(threads == 1 ? "1 conversation" : "\(threads) conversations") · \(unread) unread"
    }

    /// The seat's short name: "codex-15" for "codex-15:trantor".
    static func name(_ session: String) -> String { String(session.split(separator: ":").first ?? Substring(session)) }

    /// The last message on one line; one this device sent starts with "You:".
    static func lastLine(_ last: BusMessage?, identity: String) -> String {
        guard let last else { return "" }
        let text = last.text.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        return !identity.isEmpty && last.from == identity ? "You: \(text)" : text
    }

    static func accessibilityText(_ thread: InboxThread, unread: Bool, now: Date = Date()) -> String {
        [thread.counterpart, unread ? "Unread" : "Read", ActivityAge.text(millis: thread.last?.ts ?? 0, now: now),
         thread.last?.text ?? "", thread.last?.project ?? ""]
            .filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

private struct InboxNoThreadSelected: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            SeatAstronaut(vendor: .other(""), status: .idle, size: .s64, decorative: true)
            Text("No conversation selected").font(.tTitle.weight(.semibold))
            Text("Choose a conversation to read and reply.").font(.tBody).foregroundStyle(Palette.text2)
        }
        .padding(Space.lg)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

/// A conversation with one seat: who it is and what it is on, the messages, and the composer. The
/// messages and composer look like the project chat.
struct ThreadView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.duoPane) private var inPane
    let counterpart: String

    var body: some View {
        let inbox = model.inbox
        let thread = inbox.threads.first { $0.counterpart == counterpart }
        let peer = model.fleet.peers.first { $0.session == counterpart }
        let name = InboxSelection.name(counterpart)
        VStack(spacing: 0) {
            SeatHeaderPanel(session: counterpart, name: name, state: peer.map(FleetSeatList.state) ?? .offline,
                            status: peer.map(FleetSeatPresentation.status) ?? .offline,
                            project: peer?.project ?? "",
                            line: [peer?.project ?? "", peer.flatMap { FleetSeatList.cardLine($0, cards: model.board.cards) } ?? ""]
                                .filter { !$0.isEmpty }.joined(separator: " · "))
                .padding(.horizontal, Space.lg).padding(.top, Space.md).padding(.bottom, Space.sm)
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: Space.md) {
                        if thread == nil {
                            Text("No messages with \(name) on this device yet.")
                                .font(.tBody).foregroundStyle(Palette.text2)
                        }
                        ForEach(thread?.messages ?? []) { message in
                            ThreadMessage(message: message, mine: message.from == inbox.identity)
                                .id(message.id)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Space.lg).padding(.vertical, Space.sm)
                }
                .scrollDismissesKeyboard(.interactively)
                .onAppear { if let last = thread?.last { proxy.scrollTo(last.id, anchor: .bottom) } }
                .onChange(of: thread?.last?.id) { _, last in if let last { proxy.scrollTo(last, anchor: .bottom) } }
            }
            ActivityMessageComposer(draftKey: "activity.reply.\(counterpart)", recipient: counterpart) { text in
                if let thread { await inbox.reply(to: thread, text: text) } else { await inbox.send(to: counterpart, text: text) }
            }
            .id(counterpart)
            .modifier(DuoFoldClear())
        }
        .background(Palette.bg)
        .navigationTitle(inPane ? "" : name)
        .navigationBarTitleDisplayMode(.inline)
        .task { await inbox.markRead() }
    }
}

/// One message. The seat's sits in a panel under its name; this device's is a tinted bubble on the
/// trailing side, as in the project chat.
private struct ThreadMessage: View {
    let message: BusMessage
    let mine: Bool

    static func time(_ message: BusMessage) -> String {
        Date(timeIntervalSince1970: message.ts / 1000).formatted(date: .omitted, time: .shortened)
    }

    var body: some View {
        let name = InboxSelection.name(message.from)
        HStack(alignment: .top, spacing: 0) {
            if mine { Spacer(minLength: Space.xl) }
            VStack(alignment: mine ? .trailing : .leading, spacing: Space.sm) {
                if mine {
                    Text("You · \(Self.time(message))").font(.tCaption).foregroundStyle(Palette.text2)
                    Text(message.text).font(.tBody).foregroundStyle(Palette.text).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(Space.sm)
                        .background(Palette.selectedBg, in: RoundedRectangle(cornerRadius: Radius.card))
                } else {
                    HStack(spacing: Space.sm) {
                        SeatAstronaut(seat: message.from, status: .idle, size: .s24, decorative: true)
                        Text(name).font(.tCaption.weight(.semibold)).foregroundStyle(Palette.accentText).lineLimit(1)
                        Spacer(minLength: Space.sm)
                        Text(Self.time(message)).font(.tDataSmall).foregroundStyle(Palette.muted)
                    }
                    Text(message.text).font(.tBody).foregroundStyle(Palette.text).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(mine ? 0 : Space.md)
            .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
            .background(mine ? Color.clear : Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
            if !mine { Spacer(minLength: Space.xl) }
        }
        .accessibilityElement(children: .combine)
    }
}

/// One composer's send: blocks a second send while one is in flight (including a double tap before
/// the store's own `isSending` flips), and keeps its own failure so another composer's error is not
/// shown here.
@MainActor @Observable
final class ActivitySendAttempt {
    private(set) var submitting = false
    private(set) var failure: StoreFailure?
    private(set) var confirmation: String?

    func begin(inbox: InboxStore) -> Bool {
        guard !submitting, !inbox.isSending else { return false }
        submitting = true
        failure = nil
        confirmation = nil
        return true
    }

    /// Records the outcome; true when the hub accepted the message.
    @discardableResult
    func complete(inbox: InboxStore, recipient: String) -> Bool {
        submitting = false
        if let failure = inbox.sendFailure {
            self.failure = failure
            return false
        }
        confirmation = "Sent to \(recipient)"
        return true
    }

    func dismissFailure() { failure = nil }
}

/// Unsent composer text by thread or seat. It outlives the composer views, which rotation, folding
/// and switching Activity segments rebuild, so a draft (and a failed send's text) stays put.
@MainActor @Observable
final class ActivityDrafts {
    static let shared = ActivityDrafts()
    private var texts: [String: String] = [:]

    subscript(key: String) -> String {
        get { texts[key] ?? "" }
        set { texts[key] = newValue.isEmpty ? nil : newValue }
    }

    /// Brings back the text of a send that failed, unless something else was typed meanwhile.
    func restore(_ key: String, failed sent: String) {
        if self[key].isEmpty { self[key] = sent }
    }
}

/// The reply/message composer for a thread or a seat.
struct ActivityMessageComposer: View {
    @Environment(AppModel.self) private var model
    let draftKey: String
    let recipient: String
    let deliver: (String) async -> Void
    @State private var attempt = ActivitySendAttempt()
    private let drafts = ActivityDrafts.shared

    init(draftKey: String, recipient: String, deliver: @escaping (String) async -> Void) {
        self.draftKey = draftKey
        self.recipient = recipient
        self.deliver = deliver
    }

    private var draft: Binding<String> {
        Binding(get: { drafts[draftKey] }, set: { drafts[draftKey] = $0 })
    }

    private var unavailable: String? { model.inbox.identity.isEmpty ? "Pair this device to send messages." : nil }

    var body: some View {
        let busy = attempt.submitting || model.inbox.isSending
        let reason = StandardComposerPolicy.disabledReason(text: drafts[draftKey], hasAttachments: false,
                                                           preparing: false, unavailable: unavailable)
        VStack(alignment: .leading, spacing: Space.sm) {
            if let confirmation = attempt.confirmation {
                Label { Text(confirmation) } icon: { Image.trantor(.check) }
                    .font(.tCaption).foregroundStyle(Palette.okText)
                    .accessibilityIdentifier("composer.sent")
            }
            if let failure = attempt.failure { StandardFailurePanel(failure: failure, recover: recover) }
            HStack(alignment: .bottom, spacing: Space.sm) {
                TextField("Message \(InboxSelection.name(recipient))…", text: draft, axis: .vertical)
                    .font(.tBody).foregroundStyle(Palette.text).tint(Palette.accent)
                    .lineLimit(1...5)
                    .padding(.horizontal, Space.md).padding(.vertical, Space.sm)
                    .frame(minHeight: HitTarget.minimum)
                    .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.button))
                    // Never disabled while sending: a disabled field gives up the keyboard.
                    .accessibilityLabel("Message \(InboxSelection.name(recipient))")
                Button {
                    guard !busy, reason == nil else { return }
                    send()
                } label: {
                    Group {
                        if busy { ProgressView().tint(Palette.onAccent) } else { Image.trantor(.send) }
                    }
                    .frame(width: HitTarget.minimum, height: HitTarget.minimum)
                    .foregroundStyle(reason == nil || busy ? Palette.onAccent : Palette.muted)
                    .background(reason == nil || busy ? Palette.accentSolid : Palette.raised, in: RoundedRectangle(cornerRadius: Radius.button))
                }
                .buttonStyle(.plain)
                .disabled(busy || reason != nil)
                .accessibilityLabel(busy ? "Sending" : "Send")
                .accessibilityHint(reason ?? "")
            }
            if let unavailable { Text(unavailable).font(.tCaption).foregroundStyle(Palette.muted) }
            if drafts[draftKey].count > StandardComposerPolicy.characterLimit {
                Text("\(drafts[draftKey].count) / 8,000 characters").font(.tDataSmall).foregroundStyle(Palette.badText)
            }
        }
        .padding(.horizontal, Space.lg).padding(.vertical, Space.md)
        .background(Palette.panel)
        .overlay(alignment: .top) { Hairline() }
        .accessibilityIdentifier("composer.\(recipient)")
    }

    private func send() {
        ComposerField.commit()
        let text = drafts[draftKey]
        guard StandardComposerPolicy.disabledReason(text: text, hasAttachments: false, preparing: false, unavailable: unavailable) == nil,
              attempt.begin(inbox: model.inbox) else { return }
        // The field empties with the tap and keeps the keyboard; a send that fails brings the text back.
        let key = draftKey, drafts = drafts
        drafts[key] = ""
        ComposerField.empty(showing: text) { drafts[key].isEmpty }
        Task {
            await deliver(text)
            if !attempt.complete(inbox: model.inbox, recipient: recipient) { drafts.restore(key, failed: text) }
        }
    }

    private func recover(_ recovery: FailureRecovery) {
        switch recovery {
        case .retry: send()
        case .pairAgain, .openSettings: model.selection = .settings
        case .goBack: attempt.dismissFailure()
        }
    }
}

/// New message: recipient field or an online seat, the selected recipient, the message, Cancel/Send.
struct NewMessageSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var recipient = ""
    @State private var text = ""
    @State private var attempt = ActivitySendAttempt()

    static func disabledReason(recipient: String, text: String, paired: Bool) -> String? {
        if !paired { return "Pair this device to send messages." }
        if recipient.trimmingCharacters(in: .whitespaces).isEmpty { return "Choose a recipient." }
        return StandardComposerPolicy.disabledReason(text: text, hasAttachments: false, preparing: false, unavailable: nil)
    }

    var body: some View {
        let busy = attempt.submitting || model.inbox.isSending
        let seat = recipient.trimmingCharacters(in: .whitespaces)
        StandardSheet(title: "New message", primaryTitle: "Send",
                      dirty: !recipient.isEmpty || !text.isEmpty,
                      actionState: StandardActionState(busyLabel: busy ? "Sending" : nil,
                                                       disabledReason: Self.disabledReason(recipient: recipient, text: text,
                                                                                           paired: !model.inbox.identity.isEmpty)),
                      onCancel: { dismiss() },
                      onSubmit: send) {
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("To").font(.tCallout.weight(.semibold)).foregroundStyle(Palette.text2)
                TextField("Seat name", text: $recipient)
                    .font(.tData)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .padding(Space.sm)
                    .frame(minHeight: HitTarget.minimum)
                    .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.button))
                    .overlay(RoundedRectangle(cornerRadius: Radius.button).strokeBorder(Palette.controlEdge))
                    .disabled(busy)
                    .accessibilityIdentifier("compose.recipient")
                if !model.fleet.online.isEmpty {
                    Menu {
                        ForEach(model.fleet.online) { peer in
                            Button(peer.session) { recipient = peer.session }
                        }
                    } label: {
                        Label { Text("Choose an online seat") } icon: { Image.trantor(.crew) }
                    }
                    .buttonStyle(TrantorButtonStyle(.bordered))
                    .disabled(busy)
                }
                if !seat.isEmpty {
                    HStack(spacing: Space.sm) {
                        SeatAstronaut(seat: seat, status: model.fleet.peers.first { $0.session == seat }.map(FleetSeatPresentation.status) ?? .offline,
                                      size: .s24, decorative: true)
                        Text("To \(seat)").font(.tCallout).foregroundStyle(Palette.text)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("compose.selected")
                }
            }
            VStack(alignment: .leading, spacing: Space.sm) {
                Text("Message").font(.tCallout.weight(.semibold)).foregroundStyle(Palette.text2)
                TextField("Message", text: $text, axis: .vertical)
                    .font(.tBody).lineLimit(3...10)
                    .padding(Space.sm)
                    .frame(minHeight: HitTarget.minimum)
                    .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.button))
                    .overlay(RoundedRectangle(cornerRadius: Radius.button).strokeBorder(Palette.controlEdge))
                    .disabled(busy)
                    .accessibilityIdentifier("compose.message")
            }
            if let failure = attempt.failure {
                StandardFailurePanel(failure: failure) { recovery in
                    switch recovery {
                    case .retry: send()
                    case .pairAgain, .openSettings: dismiss(); model.selection = .settings
                    case .goBack: attempt.dismissFailure()
                    }
                }
            }
        }
    }

    private func send() {
        guard Self.disabledReason(recipient: recipient, text: text, paired: !model.inbox.identity.isEmpty) == nil,
              attempt.begin(inbox: model.inbox) else { return }
        let seat = recipient.trimmingCharacters(in: .whitespaces)
        let body = text
        Task {
            await model.inbox.send(to: seat, text: body)
            if attempt.complete(inbox: model.inbox, recipient: seat) {
                model.selectedThread = seat
                dismiss()
            }
        }
    }
}

#Preview("Messages") {
    NavigationStack { InboxView() }.environment(DemoData.model()).trantorTheme()
}
