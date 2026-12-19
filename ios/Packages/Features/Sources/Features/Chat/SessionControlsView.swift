import SwiftUI
import TrantorCore
import TrantorStore
import TrantorDesign

struct SessionControlsView: View {
    @Bindable var store: ChatStore
    var body: some View {
        if let controls = store.snapshot.meta.controls {
            VStack(alignment: .leading, spacing: Space.sm) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Space.xs) { menus(controls) }
                    VStack(alignment: .leading) { menus(controls) }
                }
                if let status = store.controlStatus {
                    Text(status).font(.tCaption).foregroundStyle(Palette.textDim)
                        .accessibilityIdentifier("chat.controls.status")
                }
            }
            .disabled(!store.mayControl() || store.disabledReason != nil || store.changingControl)
        }
    }
    @ViewBuilder private func menus(_ controls: SessionControls) -> some View {
        choiceMenu("Model", current: controls.models.first { $0.value == store.snapshot.meta.model }?.label
                   ?? (store.snapshot.meta.model.isEmpty ? "Unknown" : store.snapshot.meta.model),
                   choices: controls.models, dial: .model)
        choiceMenu("Mode", current: label(controls.mode, choices: controls.modes), choices: controls.modes, dial: .mode)
        choiceMenu("Permissions", current: label(controls.permission, choices: controls.permissions),
                   choices: controls.permissions, dial: .permission)
    }
    private func label(_ value: String?, choices: [SessionControlChoice]) -> String {
        choices.first { $0.value == value }?.label ?? "Unknown"
    }
    @ViewBuilder private func choiceMenu(_ title: String, current: String, choices: [SessionControlChoice], dial: SessionControlDial) -> some View {
        if !choices.isEmpty {
            Menu {
                ForEach(choices) { choice in
                    Button(choice.label) { Task { await store.changeControl(dial, value: choice.value) } }
                }
                if dial == .permission {
                    Text("Ask before acting and Act without asking apply on the next launch. Full auto also switches the live mode and enables automatic handoffs.")
                }
            } label: {
                HStack(spacing: 3) {
                    Text(current).lineLimit(1)
                    Image(systemName: "chevron.down").font(.system(size: 8))
                }
                .font(.system(size: 11)).foregroundStyle(Palette.text2)
                .padding(.horizontal, Space.sm).padding(.vertical, Space.xs)
                .background(Palette.panel2, in: Capsule())
                .frame(minHeight: HitTarget.minimum)
            }
            .accessibilityLabel("\(title): \(current)")
            .accessibilityIdentifier("chat.controls.\(dial.rawValue)")
        }
    }
}
