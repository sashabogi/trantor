import SwiftUI
import HubClient
import TrantorCore
import TrantorDesign
import TrantorStore

/// One ask, any number of questions (CONTRACT-ask.md #12912): every question gets its own
/// picks/Other state; one Submit sends an `answers` entry per question once all are answered.
struct ChatQuestionCard: View {
    @Environment(\.duoComposing) private var duoComposing
    let block: ChatBlock
    let store: ChatStore
    @State private var picks: [Set<Int>]
    @State private var writingOther: [Bool]
    @State private var other: [String]
    @FocusState private var composing: Bool

    init(block: ChatBlock, store: ChatStore) {
        self.block = block
        self.store = store
        let count = max(block.ask.count, 1)
        _picks = State(initialValue: Array(repeating: [], count: count))
        _writingOther = State(initialValue: Array(repeating: false, count: count))
        _other = State(initialValue: Array(repeating: "", count: count))
    }

    private var delivery: AnswerDelivery? {
        if let answer = block.answer { return .answered(answer) }
        return store.answers[block.toolID]
    }
    private var disabled: Bool { store.disabledReason != nil || delivery?.preventsSending == true }
    private var answered: Bool { if case .answered = delivery { return true }; return false }
    /// Question-scoped identifiers only when the ask has several questions; a lone question
    /// keeps the long-standing single-question ids.
    private var perQuestion: Bool { block.ask.count > 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            if case .answered(let answer) = delivery {
                Label("You answered", systemImage: "checkmark")
                    .font(.subheadline.bold()).foregroundStyle(Palette.okText)
                Text(block.ask.map(\.question).joined(separator: "\n")).font(.subheadline)
                Text(answer).font(.body.bold())
                    .accessibilityIdentifier("chat.ask.status.\(block.toolID)")
            } else {
                Label("Orchestrator asks", systemImage: "exclamationmark.triangle")
                    .font(.subheadline.bold()).foregroundStyle(Palette.warnText)
                form
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Space.md)
        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
        .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder((answered ? Palette.okText : Palette.warn).opacity(0.65)))
        .onChange(of: block.ask) { _, ask in reseed(ask.count) }
        .onChange(of: composing) { _, focused in duoComposing?.wrappedValue = focused }
        .onDisappear { if composing { duoComposing?.wrappedValue = false } }
    }

    @ViewBuilder private var form: some View {
        if block.ask.isEmpty { Text(block.text).font(.tCallout) }
        ForEach(block.ask.indices, id: \.self) { index in
            choices(block.ask[index], index)
        }
        if block.toolID.isEmpty {
            Label("Answer it on the Mac", systemImage: "desktopcomputer").font(.tCaption).foregroundStyle(Palette.amber)
        } else {
            Button(delivery == .sending ? "Sending…" : "Submit") { submit() }
                .buttonStyle(AuroraButtonStyle(.primary))
                .disabled(disabled || !allAnswered || block.ask.indices.contains { overlong($0) })
                .accessibilityIdentifier("chat.ask.submit.\(block.toolID)")
        }
        if let delivery {
            Text(delivery.label).font(.tCaption).foregroundStyle(statusColor)
                .accessibilityIdentifier("chat.ask.status.\(block.toolID)")
        } else if let reason = store.disabledReason {
            Text(reason).font(.tCaption).foregroundStyle(Palette.textDim)
        }
    }

    private func choices(_ question: ChatQuestion, _ qi: Int) -> some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            if !question.header.isEmpty { Eyebrow(question.header) }
            Text(question.question).font(.headline)
            if block.toolID.isEmpty {
                ForEach(Array(question.options.enumerated()), id: \.offset) { _, option in
                    Text(option.label).font(.tCaption).foregroundStyle(Palette.text2)
                }
            } else {
                ForEach(Array(question.options.enumerated()), id: \.offset) { index, option in
                    Button {
                        if question.multiSelect {
                            if picks[qi].contains(index) { picks[qi].remove(index) } else { picks[qi].insert(index) }
                        } else {
                            picks[qi] = [index]
                            other[qi] = ""
                            writingOther[qi] = false
                        }
                    } label: {
                        HStack(alignment: .top, spacing: Space.sm) {
                            Image(systemName: question.multiSelect
                                  ? (picks[qi].contains(index) ? "checkmark.square.fill" : "square")
                                  : (picks[qi].contains(index) ? "circle.inset.filled" : "circle"))
                                .foregroundStyle(Palette.accent)
                            VStack(alignment: .leading, spacing: Space.xs) {
                                Text(option.label).font(.body)
                                if !option.description.isEmpty { Text(option.description).font(.tCaption).foregroundStyle(Palette.text2) }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(Space.sm).frame(maxWidth: .infinity, alignment: .leading)

                        .contentShape(Rectangle())
                    }
                    .buttonStyle(AuroraButtonStyle())
                    .accessibilityIdentifier(perQuestion ? "chat.ask.option.\(block.toolID).\(qi).\(index)" : "chat.ask.option.\(block.toolID).\(index)")
                    .accessibilityValue(picks[qi].contains(index) ? "Selected" : "Not selected")
                    .disabled(disabled)
                }
                if !answered {
                    Button("Other, type a reply") {
                        writingOther[qi].toggle()
                        if !question.multiSelect { picks[qi].removeAll() }
                        if !writingOther[qi] { other[qi] = "" }
                    }
                        .buttonStyle(AuroraButtonStyle())
                        .disabled(disabled)
                        .accessibilityIdentifier(perQuestion ? "chat.ask.other.\(block.toolID).\(qi)" : "chat.ask.other.\(block.toolID)")
                    if writingOther[qi] {
                        WellField("Your answer", text: $other[qi], axis: .vertical).lineLimit(2...5)
                            .focused($composing)
                            .disabled(disabled)
                            .accessibilityIdentifier(perQuestion ? "chat.ask.field.\(block.toolID).\(qi)" : "chat.ask.field.\(block.toolID)")
                        if overlong(qi) {
                            Text("Keep your answer under 2,000 characters.").font(.tCaption).foregroundStyle(Palette.amber)
                        }
                    }
                }
            }
        }
    }

    private var statusColor: Color {
        switch delivery {
        case .failed, .stale: Palette.amber
        default: Palette.textDim
        }
    }

    private func trimmed(_ qi: Int) -> String { other[qi].trimmingCharacters(in: .whitespacesAndNewlines) }
    private func hasOther(_ qi: Int) -> Bool { !trimmed(qi).isEmpty }
    private func overlong(_ qi: Int) -> Bool { other[qi].utf16.count > 2000 }

    /// Mirrors ChatStore's validation: a multi-select question needs a pick or Other text; a
    /// single-select question exactly one of the two.
    private func questionAnswered(_ qi: Int) -> Bool {
        guard block.ask.indices.contains(qi) else { return false }
        let count = picks[qi].count
        return block.ask[qi].multiSelect ? (count > 0 || hasOther(qi)) : (count + (hasOther(qi) ? 1 : 0) == 1)
    }
    private var allAnswered: Bool { !block.ask.isEmpty && block.ask.indices.allSatisfy { questionAnswered($0) } }

    private func submit() {
        let entries = block.ask.indices.map { qi in
            QuestionAnswer(picks: picks[qi].sorted(), other: hasOther(qi) ? trimmed(qi) : nil)
        }
        Task { await store.answer(toolId: block.toolID, answers: entries) }
    }

    /// A replaced ask under the same tool id must not leave stale per-question state behind.
    private func reseed(_ count: Int) {
        let sized = max(count, 1)
        if picks.count != sized { picks = Array(repeating: [], count: sized) }
        if writingOther.count != sized { writingOther = Array(repeating: false, count: sized) }
        if other.count != sized { other = Array(repeating: "", count: sized) }
    }
}

/// A relay ask has a sender and message ID but no structured choices. Share the
/// draft and authenticated reply path with Now, including the original reply ID.
struct RelayQuestionCard: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(AppModel.self) private var model
    let item: DecisionItem

    var body: some View {
        if case .ask(let ask) = item.kind {
            let store = model.decisions
            let state = store.actions[item.id]
            let draft = Binding(get: { store.drafts[item.id, default: ""] },
                                set: { store.drafts[item.id] = $0 })
            VStack(alignment: .leading, spacing: Space.sm) {
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                layout {
                    SeatAstronaut(seat: ask.from, status: .needsYou, size: .s24, decorative: true)
                    Text("\(InboxSelection.name(ask.from)) asks").font(.subheadline.bold()).foregroundStyle(Palette.warnText)
                    HStack {
                        ConversationMark(name: item.project)
                        Text(item.project).font(.caption)
                    }
                }
                Text(ask.text).font(.headline).fixedSize(horizontal: false, vertical: true)
                if state == .confirmed {
                    Label("Reply sent", systemImage: "checkmark").foregroundStyle(Palette.okText)
                } else if case .alreadyDecided(let message) = state {
                    Text(message)
                } else {
                    ForEach(ask.options ?? [], id: \.self) { option in
                        Button(option) { Task { await store.reply(to: ask, text: option) } }
                            .disabled(state?.isBusy == true)
                    }
                    TextField("Reply", text: draft, axis: .vertical)
                        .textFieldStyle(.roundedBorder).disabled(state?.isBusy == true)
                        .accessibilityIdentifier("relay.reply.\(ask.id)")
                    if case .failed(let error) = state { Text(error).foregroundStyle(Palette.badText) }
                    Button(state?.isBusy == true ? "Sending…" : "Send reply") {
                        let text = draft.wrappedValue
                        Task { await store.reply(to: ask, text: text) }
                    }
                    .buttonStyle(AuroraButtonStyle(.primary))
                    .disabled(state?.isBusy == true || draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(Space.md)
            .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
            .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.warn.opacity(0.6)))
        }
    }
}
