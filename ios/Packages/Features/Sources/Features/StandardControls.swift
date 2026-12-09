import SwiftUI
import UIKit
import TrantorDesign

struct StandardActionState: Equatable {
    var busyLabel: String?
    var disabledReason: String?
    var reason: String? { busyLabel ?? disabledReason }
    var isEnabled: Bool { reason == nil }
}

struct StandardAction: View {
    let title: String
    var kind: TrantorButtonStyle.Kind = .bordered
    var state = StandardActionState()
    let action: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Button {
                guard state.isEnabled else { return }
                action()
            } label: {
                HStack {
                    if state.busyLabel != nil { ProgressView().tint(Palette.text) }
                    Text(state.busyLabel ?? title).fixedSize(horizontal: false, vertical: true)
                }
                .frame(minWidth: HitTarget.minimum)
            }
            .buttonStyle(TrantorButtonStyle(kind, fullWidth: true))
            .disabled(!state.isEnabled)
            .accessibilityHint(state.reason ?? "")
            if let reason = state.disabledReason, state.busyLabel == nil {
                Text(reason).font(.ui(13, relativeTo: .footnote)).foregroundStyle(Palette.muted)
            }
        }
    }
}

struct StandardSegments<Value: Hashable>: View {
    let options: [(Value, String)]
    @Binding var selection: Value
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: Space.xs)) : AnyLayout(HStackLayout(spacing: Space.xs))
        layout {
            ForEach(options, id: \.0) { value, label in
                Button { selection = value } label: {
                    Text(label).font(.ui(15, .semibold, relativeTo: .subheadline))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, minHeight: HitTarget.minimum)
                        .padding(.horizontal, Space.sm)
                        .foregroundStyle(selection == value ? Tokens.segPillInk.color : Palette.text2)
                        .background(selection == value ? Tokens.segPill.color : .clear, in: RoundedRectangle(cornerRadius: Radius.button))
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selection == value ? .isSelected : [])
            }
        }
        .padding(Space.xs)
        .background(Tokens.segTrack.color, in: RoundedRectangle(cornerRadius: Radius.button))
    }
}

struct SheetDismissalState: Equatable {
    var asksToDiscard = false
    mutating func request(dirty: Bool, busy: Bool) -> Bool {
        guard !busy else { return false }
        asksToDiscard = dirty
        return !dirty
    }
}

struct StandardSheet<Content: View>: View {
    let title: String
    let primaryTitle: String
    let dirty: Bool
    var actionState = StandardActionState()
    var detents: Set<PresentationDetent> = [.large]
    let onCancel: () -> Void
    let onSubmit: () -> Void
    @ViewBuilder let content: () -> Content
    @State private var dismissal = SheetDismissalState()

    private func requestDismissal() {
        if dismissal.request(dirty: dirty, busy: actionState.busyLabel != nil) { onCancel() }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.lg) {
                    content()
                    if let reason = actionState.reason {
                        Text(reason).font(.ui(15)).foregroundStyle(Palette.text2)
                    }
                }
                .padding(Space.lg)
            }
            .background(Palette.panel)
            .navigationTitle(title)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: requestDismissal)
                        .frame(minWidth: HitTarget.minimum, minHeight: HitTarget.minimum)
                        .disabled(actionState.busyLabel != nil)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(actionState.busyLabel ?? primaryTitle) {
                        guard actionState.isEnabled else { return }
                        onSubmit()
                    }
                    .frame(minWidth: HitTarget.minimum, minHeight: HitTarget.minimum)
                    .buttonStyle(TrantorButtonStyle(.prominent))
                    .disabled(!actionState.isEnabled)
                    .accessibilityHint(actionState.reason ?? "")
                }
            }
        }
        .presentationDragIndicator(.visible)
        .presentationDetents(detents)
        .background(SheetDismissalObserver(blocked: dirty || actionState.busyLabel != nil, attempted: requestDismissal))
        .confirmationDialog("Discard changes?", isPresented: $dismissal.asksToDiscard, titleVisibility: .visible) {
            Button("Keep editing", role: .cancel) {}
            Button("Discard changes", role: .destructive, action: onCancel)
        }
    }
}

// SwiftUI's interactiveDismissDisabled cannot report an attempted swipe to ask about a dirty form.
struct SheetDismissalObserver: UIViewControllerRepresentable {
    let blocked: Bool
    let attempted: () -> Void

    final class Controller: UIViewController, UIAdaptivePresentationControllerDelegate {
        var blocked = false
        var attempted: () -> Void = {}
        override func viewDidAppear(_ animated: Bool) { super.viewDidAppear(animated); install() }
        func install() {
            var controller: UIViewController? = self
            while let current = controller {
                if let presentation = current.presentationController { presentation.delegate = self }
                controller = current.parent
            }
        }
        func presentationControllerShouldDismiss(_ presentationController: UIPresentationController) -> Bool { !blocked }
        func presentationControllerDidAttemptToDismiss(_ presentationController: UIPresentationController) { attempted() }
    }
    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.blocked = blocked; controller.attempted = attempted
        controller.install()
    }
}
