import SwiftUI
import TrantorDesign
import TrantorStore
import UIKit

/// The text field the reader is typing in, so a Send can empty it while it keeps the keyboard.
@MainActor
enum ComposerField {
    private static weak var found: UIResponder?

    static var focused: UIResponder? {
        found = nil
        UIApplication.shared.sendAction(#selector(UIResponder.reportToComposerField(_:)), to: nil, from: nil, for: nil)
        return found
    }

    fileprivate static func report(_ responder: UIResponder) { found = responder }

    /// Ends a word the keyboard is still composing (autocorrection, dictation, an input method), so
    /// the draft holds every character on screen and the field accepts being emptied.
    static func commit() { (focused as? UITextInput)?.unmarkText() }

    /// A focused field can keep showing the sent text after its draft was emptied. Once the draft
    /// is known to be empty, the field is emptied to match.
    static func empty(showing sent: String, while draftIsEmpty: @escaping @MainActor () -> Bool) {
        DispatchQueue.main.async {
            guard draftIsEmpty() else { return }
            switch focused {
            case let view as UITextView where view.text == sent: view.text = ""
            case let field as UITextField where field.text == sent: field.text = ""
            default: break
            }
        }
    }
}

extension UIResponder {
    @objc fileprivate func reportToComposerField(_ sender: Any?) { ComposerField.report(self) }
}

struct StandardComposerPolicy {
    static let characterLimit = 8_000
    static func disabledReason(text: String, hasAttachments: Bool, preparing: Bool, unavailable: String?) -> String? {
        if let unavailable { return unavailable }
        if preparing { return "Preparing photos…" }
        if text.count > characterLimit { return "Keep the message to 8,000 characters." }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !hasAttachments { return "Enter a message." }
        return nil
    }
}

struct StandardComposer<Attachments: View>: View {
    @Binding var text: String
    var hasAttachments = false
    var preparing = false
    var busy = false
    var unavailable: String?
    var failure: StoreFailure?
    var addPhoto: (() -> Void)?
    let send: () -> Void
    let recover: (FailureRecovery) -> Void
    @ViewBuilder let attachments: () -> Attachments

    var reason: String? {
        StandardComposerPolicy.disabledReason(text: text, hasAttachments: hasAttachments, preparing: preparing, unavailable: unavailable)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            attachments()
            if let failure { StandardFailurePanel(failure: failure, recover: recover) }
            HStack(alignment: .bottom, spacing: Space.sm) {
                if let addPhoto {
                    Button(action: addPhoto) { Image(systemName: "photo").frame(width: HitTarget.minimum, height: HitTarget.minimum) }
                        .buttonStyle(.plain).accessibilityLabel("Add photo").disabled(busy || preparing)
                }
                TextField("Message", text: $text, axis: .vertical)
                    .font(.ui(17)).lineLimit(1...6)
                    .padding(Space.sm)
                    .frame(minHeight: HitTarget.minimum)
                    .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.button))
                    .overlay(RoundedRectangle(cornerRadius: Radius.button).strokeBorder(Palette.controlEdge))
                    .disabled(busy)
                Button {
                    guard !busy, reason == nil else { return }
                    send()
                } label: {
                    Group {
                        if busy { ProgressView().tint(Palette.onAccent) }
                        else { Image(systemName: "arrow.up").font(.ui(17, .semibold)) }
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
            if busy { Text("Sending · Waiting for hub").font(.ui(13)).foregroundStyle(Palette.text2) }
            else if let reason { Text(reason).font(.ui(13)).foregroundStyle(Palette.muted) }
            if text.count > StandardComposerPolicy.characterLimit {
                Text("\(text.count) / 8,000 characters").font(.mono(13)).foregroundStyle(Palette.badText)
            }
        }
        .padding(Space.md)
        .background(Palette.panel)
    }
}

struct StandardRemovePhoto: View {
    let name: String
    var disabled = false
    let remove: () -> Void
    var body: some View {
        Button(action: remove) { Image(systemName: "xmark").frame(width: HitTarget.minimum, height: HitTarget.minimum) }
            .buttonStyle(.plain).background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.button))
            .accessibilityLabel("Remove \(name)").disabled(disabled)
    }
}
