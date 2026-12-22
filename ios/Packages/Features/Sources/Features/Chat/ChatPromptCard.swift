import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// What the card says for one pending terminal prompt. Kept apart from the view so the copy
/// can be tested without a window.
struct ChatPromptCopy: Equatable {
    let prompt: ChatPrompt

    var eyebrow: String {
        switch prompt.kind {
        case "permission": "Permission"
        case "elicitation": "Question from a tool"
        default: "Waiting in the terminal"
        }
    }

    var title: String {
        if !prompt.title.isEmpty { return prompt.title }
        return prompt.canAnswer ? "The session is asking" : "The session is waiting at a prompt"
    }

    /// Denying a permission ends the session's turn, exactly as it does in the terminal, so the
    /// button says so before it is pressed.
    func label(for option: ChatPromptOption) -> String {
        if prompt.kind == "permission" && option.id == "deny" { return "Deny and stop this turn" }
        return option.label.isEmpty ? option.id.capitalized : option.label
    }

    func affirms(_ option: ChatPromptOption) -> Bool { option.id == "allow" || option.id == "accept" }

    static let needsMac = "This prompt needs the Mac. Answer it in the session's terminal there."
}

/// A session stopped at a terminal prompt (#15026): its title, what it asks, and its options as
/// buttons. A prompt the Mac could only read from the screen shows its text and no buttons.
/// Used inline in the project's chat and, with the project named, in Now.
struct ChatPromptCard: View {
    let prompt: ChatPrompt
    let store: ChatStore
    var showsProject = false
    var onOpenProject: (() -> Void)?

    private var copy: ChatPromptCopy { ChatPromptCopy(prompt: prompt) }
    private var delivery: AnswerDelivery? { store.answers[prompt.id] }
    private var disabled: Bool { store.disabledReason != nil || delivery?.preventsSending == true }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            VStack(alignment: .leading, spacing: Space.sm) {
                Eyebrow(showsProject ? "\(copy.eyebrow) · \(store.project)" : copy.eyebrow)
                Text(copy.title).font(.tHeadline).foregroundStyle(Palette.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                if !prompt.text.isEmpty {
                    Text(prompt.text).font(.tCallout).foregroundStyle(Palette.text2)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("chat.prompt.text.\(prompt.id)")
                }
            }
            if prompt.canAnswer {
                // Side by side while both labels fit; one above the other at large text sizes.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Space.sm) { options }
                    VStack(alignment: .leading, spacing: Space.sm) { options }
                }
            } else {
                Label(ChatPromptCopy.needsMac, systemImage: "desktopcomputer")
                    .font(.tCallout).foregroundStyle(Palette.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("chat.prompt.needsMac.\(prompt.id)")
            }
            if let delivery {
                Text(delivery.label).font(.tCaption).foregroundStyle(statusColor)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("chat.prompt.status.\(prompt.id)")
            } else if prompt.canAnswer, let reason = store.disabledReason {
                Text(reason).font(.tCaption).foregroundStyle(Palette.textDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let onOpenProject {
                Button("Open in project", action: onOpenProject)
                    .font(.tCallout).foregroundStyle(Palette.accentText)
                    .frame(minHeight: HitTarget.minimum)
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("chat.prompt.open.\(prompt.id)")
            }
        }
        .padding(Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .auroraPanel(stroke: Glass.waitingStroke, shadow: Glass.waitingShadow)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.prompt.\(prompt.id)")
    }

    @ViewBuilder private var options: some View {
        ForEach(prompt.options) { option in
            Button {
                Task { await store.answer(promptID: prompt.id, choice: option.id) }
            } label: {
                Text(copy.label(for: option))
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, Space.xs)
            }
            .buttonStyle(AuroraButtonStyle(copy.affirms(option) ? .primary : .standard))
            .disabled(disabled)
            .accessibilityIdentifier("chat.prompt.option.\(prompt.id).\(option.id)")
        }
    }

    private var statusColor: Color {
        switch delivery {
        case .failed, .stale: Palette.amber
        default: Palette.textDim
        }
    }
}

/// One outgoing message the transcript has not echoed yet: its bubble, its delivery line, and
/// Cancel while the hub is holding it for a prompt. Held and cancelled are states, not failures.
struct ChatOutgoingRow: View {
    let prompt: OutgoingPrompt
    let store: ChatStore

    var body: some View {
        HStack {
            Spacer(minLength: Space.lg)
            VStack(alignment: .trailing, spacing: Space.sm) {
                ProjectMessageBubble(message: AttributedString(prompt.text), mine: true).textSelection(.enabled)
                    .opacity(prompt.delivery == .cancelled ? 0.6 : 1)
                Text(prompt.delivery.label).font(.tCaption).foregroundStyle(Self.color(prompt.delivery))
                    .multilineTextAlignment(.trailing)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("chat.outgoing.status")
                if case .confirmAgent = prompt.delivery {
                    HStack {
                        Button("Cancel") { store.cancelAgentChange(prompt.id) }
                        Button("Send to this agent") {
                            Task { await store.confirmAgentChange(prompt.id) }
                        }
                        .disabled(store.sending || store.disabledReason != nil)
                    }
                    .buttonStyle(AuroraButtonStyle())
                    .accessibilityIdentifier("chat.outgoing.confirmAgent")
                }
                if prompt.delivery.isHeld {
                    Button(store.cancelling.contains(prompt.id) ? "Cancelling…" : "Cancel") {
                        Task { await store.cancel(prompt.id) }
                    }
                    .buttonStyle(AuroraButtonStyle())
                    .disabled(store.cancelling.contains(prompt.id))
                    .accessibilityLabel("Cancel held message")
                    .accessibilityIdentifier("chat.outgoing.cancel")
                }
            }
        }
    }

    static func color(_ delivery: PromptDelivery) -> Color {
        switch delivery {
        case .failed: Palette.down
        case .held: Palette.text2
        default: Palette.textDim
        }
    }
}
