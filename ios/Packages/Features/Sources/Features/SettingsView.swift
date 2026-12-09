import HubClient
import SwiftUI
import TrantorDesign
import TrantorStore
import UIKit

public struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var confirmUnpair = false
    @State private var publicHub: URL?
    @State private var switchingHub = false
    @State private var hubSwitchFailed = false
    @State private var editingHub = false
    @State private var hubDraft = ""
    @State private var removing = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @Environment(\.dismiss) private var dismiss

    public init() {}

    /// "Version 0.1.0 (16)" from the main bundle, so a TestFlight build can be told apart.
    static var versionLine: String { versionLine(from: Bundle.main) }
    static func versionLine(from bundle: Bundle) -> String {
        let short = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let build = bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        return "Version \(short) (\(build))"
    }

    private var connectionWord: String {
        if !model.settings.isPaired { return "Not paired" }
        if model.decisions.freshness.isStale { return "Disconnected" }
        return model.decisions.freshness.hasConfirmedData ? "Connected" : "Awaiting hub"
    }

    public var body: some View {
        @Bindable var settings = model.settings
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.md) {
                AppearanceSettings(settings: settings)
                TextSizeSettings(settings: settings)
                Panel("Hub") {
                    VStack(alignment: .leading, spacing: Space.sm) {
                        Eyebrow("Address")
                        Text(settings.hubURL?.absoluteString ?? "Not paired").font(.tData).foregroundStyle(Palette.text2)
                            .textSelection(.enabled).well()
                        if editingHub {
                            WellField("https://hub.example", text: $hubDraft, mono: true)
                                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                                .accessibilityIdentifier("settings.hubField")
                            HStack(spacing: Space.sm) {
                                Button(switchingHub ? "Checking…" : "Connect") {
                                    if let url = SettingsStore.normalizeHub(hubDraft) { Task { await usePublicHub(url) } }
                                    else { hubSwitchFailed = true }
                                }
                                .buttonStyle(.primary).disabled(switchingHub || hubDraft.trimmingCharacters(in: .whitespaces).isEmpty)
                                Button("Cancel") { editingHub = false; hubSwitchFailed = false }.buttonStyle(.ghost)
                            }
                        } else if settings.isPaired {
                            Button("Change address", systemImage: "pencil") {
                                hubDraft = settings.knownPublicHub?.absoluteString ?? ""
                                editingHub = true
                            }
                            .buttonStyle(.action(.quiet, compact: true))
                            .accessibilityIdentifier("settings.changeHub")
                        }
                        if hubSwitchFailed {
                            Text("That address did not answer. Check it, or your connection, and try again.")
                                .font(.tCaption).foregroundStyle(Palette.amber)
                        }
                    }
                    if let publicHub {
                        Hairline()
                        VStack(alignment: .leading, spacing: Space.sm) {
                            Text("This hub also answers on the public internet — no Tailscale needed:")
                                .font(.tCallout).foregroundStyle(Palette.text2)
                            Text(publicHub.absoluteString).font(.tData).foregroundStyle(Palette.text2)
                                .textSelection(.enabled)
                            Button(switchingHub ? "Checking the public address…" : "Use the public address",
                                   systemImage: "network") { Task { await usePublicHub(publicHub) } }
                                .buttonStyle(.ghost).disabled(switchingHub)
                                .accessibilityIdentifier("settings.usePublicHub")
                        }
                    }
                    Hairline()
                    Label(connectionWord, systemImage: connectionWord == "Connected" ? "checkmark.circle" : "network")
                        .font(.tCallout)
                    Eyebrow("This device")
                    SeatLine(seat: settings.identityName.isEmpty ? "Unpaired device" : settings.identityName, verb: "")
                    if let key = settings.publicKeyHex {
                        Detail(label: "Key", text: String(key.prefix(16)) + "…", mono: true)
                    }
                    ForEach(settings.scopes, id: \.self) { scope in
                        HStack {
                            if !scope.project.isEmpty { NameMark(scope.project, size: 22) }
                            Text(scope.project.isEmpty ? "All projects" : scope.project).font(.tData)
                            Spacer()
                            Chip(scope.role, color: Palette.blue)
                        }
                    }
                }
                Panel("Notifications") {
                    Eyebrow("Push")
                    Label(model.push.isHealthy ? "Push registered" : "Push unavailable", systemImage: model.push.isHealthy ? "checkmark.circle" : "exclamationmark.triangle")
                        .font(.tCallout)
                    Text(model.push.summary).font(.tCallout)
                        .foregroundStyle(model.push.isHealthy ? Palette.text2 : Palette.amber)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("settings.pushStatus")
                    if !model.push.isHealthy {
                        Button("Open iOS Settings", systemImage: "arrow.up.forward.app") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                        }.buttonStyle(.action(.quiet))
                    }
                    if let error = settings.systemSurfaceError {
                        Text(error).font(.tCallout).foregroundStyle(Palette.down)
                    }
                    Hairline()
                    Toggle("Private previews", isOn: $settings.privatePreviews)
                    Text("Hide project, seat and request text on system surfaces.").font(.tCaption).foregroundStyle(Palette.text2)
                }
                Panel("Mute projects") {
                    Text("Mutes affect push notifications. Requests remain in Now.")
                        .font(.tCaption).foregroundStyle(Palette.textDim)
                    if model.projects.projects.isEmpty {
                        Text("Your projects will appear here after pairing.").font(.tCallout).foregroundStyle(Palette.textDim)
                    }
                    ForEach(model.projects.projects) { project in
                        Toggle(isOn: Binding(
                            get: { settings.mutedProjects.contains(project.project) },
                            set: { _ in settings.toggleMute(project.project) })) {
                                HStack(spacing: Space.sm) {
                                    NameMark(project.project, size: 26)
                                    Text(project.project).font(.tData)
                                    if settings.mutedProjects.contains(project.project) { Text("Muted").font(.tCaption) }
                                }
                            }
                    }
                }
                Panel("Motion") {
                    Toggle("Calm", isOn: $settings.calmMotion)
                    Label(reduceMotion ? "Reduce Motion on" : "Reduce Motion off", systemImage: "accessibility")
                    Label(lowPower ? "Low Power Mode on" : "Low Power Mode off", systemImage: "battery.25percent")
                    Text(settings.calmMotion || reduceMotion || lowPower ? "Decorative motion is paused." : "Focused activity may animate while the app is active.")
                        .font(.tCaption).foregroundStyle(Palette.text2)
                }
                Panel("Device access") {
                    Toggle("Confirm decisions with Face ID or passcode", isOn: $settings.requireBiometrics)
                    Hairline()
                    Button("Pair again") { model.showPairingSummary = true; dismiss() }
                        .buttonStyle(.action(.ghost))
                    Button(removing ? "Forgetting…" : "Forget hub", role: .destructive) { confirmUnpair = true }
                        .buttonStyle(.destructiveTrigger).disabled(removing)
                        .accessibilityIdentifier("settings.unpair")
                    Text("This deletes the key from this device. The hub keeps the identity until an owner revokes it.")
                        .font(.tCaption).foregroundStyle(Palette.textDim)
                }
                Text(Self.versionLine)
                    .font(.tCaption).foregroundStyle(Palette.textDim)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("settings.version")
            }
            .padding(.horizontal, Space.lg).padding(.bottom, Space.xl)
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        .stage()
        .navigationTitle("Settings")
        .toolbar { ToolbarItem(placement: .confirmationAction) {
            Button("Done") { dismiss() }.accessibilityIdentifier("settings.done")
        } }
        // Applied here as well as at the root, so the screen follows the slider wherever it is shown.
        .appTextSize(usesSystem: settings.textSizeUsesSystem, step: settings.textSizeStep)
        .task {
            // the remembered public address works even when the paired (tailnet) hub can't answer
            if let current = settings.hubURL, HubNetwork.needsTailscale(current), let known = settings.knownPublicHub {
                publicHub = known
            } else {
                publicHub = await model.publicHubURL()
            }
        }
        // an alert, not a confirmation dialog: the dialog did not reliably present inside this sheet
        .alert("Forget this hub?", isPresented: $confirmUnpair) {
            Button("Forget and delete key", role: .destructive) {
                removing = true
                Task {
                    await model.unpair()
                    removing = false
                    dismiss()
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This deletes the signing key from this phone. You can pair again right after.")
        }
    }

    /// Probe the public address first; the pairing only moves when it answers (same key, no re-pair).
    private func usePublicHub(_ url: URL) async {
        switchingHub = true; hubSwitchFailed = false
        defer { switchingHub = false }
        let moved = await model.switchHub(to: url) { try await HubReachability.check($0.absoluteString) }
        if moved {
            if url.scheme == "https" { model.settings.knownPublicHub = url }
            publicHub = nil; editingHub = false
            await model.refreshAll()
        } else { hubSwitchFailed = true }
    }
}

extension AppAppearance {
    /// What the root asks the window for: dark, light, or nil to follow the phone.
    public var colorScheme: ColorScheme? {
        switch self {
        case .dark: return .dark
        case .light: return .light
        case .system: return nil
        }
    }

    var name: String {
        switch self {
        case .dark: return "Dark"
        case .light: return "Light"
        case .system: return "System"
        }
    }

    var symbol: String {
        switch self {
        case .dark: return "moon"
        case .light: return "sun.max"
        case .system: return "circle.lefthalf.filled"
        }
    }
}

/// The Appearance panel: dark, light or the phone's own. The choice is written as it is tapped and the
/// whole app, sheets and bars included, changes with it.
struct AppearanceSettings: View {
    @Bindable var settings: SettingsStore
    @Environment(\.dynamicTypeSize) private var typeSize

    static func note(for appearance: AppAppearance) -> String {
        switch appearance {
        case .dark: return "Trantor stays dark, whatever your phone is set to."
        case .light: return "Trantor stays light, whatever your phone is set to."
        case .system: return "Trantor follows your phone's appearance."
        }
    }

    var body: some View {
        Panel("Appearance") {
            let row = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: Space.xs))
                                                   : AnyLayout(HStackLayout(spacing: Space.xs))
            row {
                ForEach(AppAppearance.allCases) { choice in
                    let selected = settings.appearance == choice
                    Button { settings.appearance = choice } label: {
                        Label(choice.name, systemImage: choice.symbol)
                            .font(.tCallout.weight(selected ? .semibold : .regular))
                            .foregroundStyle(selected ? Tokens.segPillInk.color : Palette.text2)
                            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum)
                            .background(RoundedRectangle(cornerRadius: Radius.sm, style: .continuous)
                                .fill(selected ? Tokens.segPill.color : .clear))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? [.isSelected] : [])
                    .accessibilityIdentifier("settings.appearance.\(choice.rawValue)")
                }
            }
            .padding(3)
            .background(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).fill(Tokens.segTrack.color))
            Text(Self.note(for: settings.appearance)).font(.tCaption).foregroundStyle(Palette.textDim)
                .accessibilityIdentifier("settings.appearance.note")
        }
    }
}

/// The Text size panel: follow the system size, or move the app's text up to two steps either way.
/// The slider writes each step to the store as it moves, so the text changes under the finger.
struct TextSizeSettings: View {
    @Bindable var settings: SettingsStore

    static let stepNames = ["Smaller", "Small", "Default", "Large", "Larger"]

    /// "Default" for step 0, "Larger" for +2; a step outside the range reads as its nearest end.
    static func name(forStep step: Int) -> String {
        stepNames[SettingsStore.clampTextSizeStep(step) - SettingsStore.textSizeSteps.lowerBound]
    }

    /// The slider's value. Every change while dragging lands in the store at once.
    static func sliderValue(_ settings: SettingsStore) -> Binding<Double> {
        Binding(get: { Double(settings.textSizeStep) },
                set: { value in
                    let step = SettingsStore.clampTextSizeStep(Int(value.rounded()))
                    if step != settings.textSizeStep { settings.textSizeStep = step }
                })
    }

    var body: some View {
        Panel("Text size", accessory: {
            Text("Aa").font(.tHeadline).foregroundStyle(Palette.accentText).accessibilityHidden(true)
        }) {
            Toggle("Use system size", isOn: $settings.textSizeUsesSystem)
                .accessibilityIdentifier("settings.textSize.system")
            if settings.textSizeUsesSystem {
                Text("Following your system text size.").font(.tCallout).foregroundStyle(Palette.text2)
            } else {
                Text("Adjust Trantor").font(.tCaption).foregroundStyle(Palette.text2)
                Slider(value: Self.sliderValue(settings),
                       in: Double(SettingsStore.textSizeSteps.lowerBound)...Double(SettingsStore.textSizeSteps.upperBound),
                       step: 1) { Text("App text size") }
                    .accessibilityValue(Self.name(forStep: settings.textSizeStep))
                    .accessibilityIdentifier("settings.textSize.slider")
                HStack {
                    Text("Smaller"); Spacer(); Text("Larger")
                }
                .font(.tCaption).foregroundStyle(Palette.text2).accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: Space.xs) {
                Eyebrow("Live preview")
                Text("Messages, projects and decisions are drawn at this size.")
                    .font(.tBody).foregroundStyle(Palette.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("settings.textSize.preview")
            }
            .well()
            Text("Your choice scales the app's text on top of your system setting.")
                .font(.tCaption).foregroundStyle(Palette.textDim)
        }
    }
}

#Preview("Settings") {
    NavigationStack { SettingsView() }.environment(DemoData.model()).trantorTheme()
}

struct SettingsToolbar: ToolbarContent {
    @Environment(AppModel.self) private var model
    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Button { model.settingsSelected = true } label: {
                Label { Text("Settings") } icon: { Image.trantor(.settings) }
            }
            .accessibilityIdentifier("shell.settings")
        }
    }
}
