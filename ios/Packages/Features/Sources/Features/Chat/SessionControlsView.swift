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
                    HStack { menus(controls) }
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
        choiceMenu("Model", current: store.snapshot.meta.model.isEmpty ? "Unknown" : store.snapshot.meta.model,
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
                Text("\(title): \(current)").font(.tCaption).lineLimit(2)
            }
            .accessibilityIdentifier("chat.controls.\(dial.rawValue)")
        }
    }
}
