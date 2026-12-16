import SwiftUI
import UIKit
import TrantorCore
import TrantorDesign
import TrantorStore

/// The system adapts the four destinations to the current display.
public struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase

    public init() {}

    public var body: some View {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-gallery") {
            AuroraGallery()
        } else {
            applicationRoot
        }
        #else
        applicationRoot
        #endif
    }

    private var applicationRoot: some View {
        Group {
            if !model.isReady || model.showPairingSummary {
                NavigationStack { PairingView() }
            } else {
                TabRoot()
            }
        }
        .appTextSize(usesSystem: model.settings.textSizeUsesSystem, step: model.settings.textSizeStep)
        .onChange(of: model.isReady) { _, ready in if ready && !model.resumePendingTarget() { model.destination = .projects } }
        .onChange(of: model.pendingLink) { _, link in
            if link != nil && model.settings.isPaired { model.showPairingSummary = true }
        }
        .task(id: model.isReady) {
            guard model.isReady else { return }
            if !model.isConnected { model.connect() }
            await model.refreshAll()
            model.startFeed()
        }
        .onChange(of: scenePhase) { _, phase in
            guard model.isReady else { return }
            if phase == .active {
                Task { await model.refreshAll(); model.startFeed() }
            } else if phase == .background {
                model.stopFeed()
            }
        }
    }
}

/// Content-width hints for screens; the system owns tab and toolbar placement.
public enum ShellLayout: Equatable, Sendable {
    case tabs, sidebar, sidebarOverlay

    public static func resolve(idiom: UIUserInterfaceIdiom, horizontal: UserInterfaceSizeClass?, size: CGSize) -> ShellLayout {
        guard idiom == .pad, horizontal == .regular, size.width >= 700 else { return .tabs }
        return size.width >= 1000 ? .sidebar : .sidebarOverlay
    }

    public var showsInspector: Bool { self == .sidebar }
}

private struct ShellLayoutKey: EnvironmentKey { static let defaultValue = ShellLayout.tabs }

extension EnvironmentValues {
    public var shellLayout: ShellLayout {
        get { self[ShellLayoutKey.self] }
        set { self[ShellLayoutKey.self] = newValue }
    }
}

struct TabRoot: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var activityPath: [String] = []

    /// Wide, Messages keeps the thread beside its list, the same rule the list itself uses.
    private var threadBesideList: Bool { sizeClass == .regular && !typeSize.isAccessibilitySize }

    var body: some View {
        @Bindable var model = model
        GeometryReader { geometry in
            tabs
            .environment(\.symbolVariants, .none)
            .environment(\.shellLayout, ShellLayout.resolve(idiom: UIDevice.current.userInterfaceIdiom,
                horizontal: sizeClass, size: geometry.size))
            .sheet(isPresented: $model.settingsSelected) {
                NavigationStack { SettingsView().stage() }.trantorTheme()
            }
        }
        .onChange(of: model.selectedThread) { _, thread in
            activityPath = ActivityPath.next(activityPath, thread: thread, beside: threadBesideList)
        }
        .onChange(of: threadBesideList) { _, beside in
            activityPath = ActivityPath.next(activityPath, thread: model.selectedThread, beside: beside)
        }
    }

    @ViewBuilder private var tabs: some View {
        @Bindable var model = model
        if #available(iOS 18.0, *) {
            TabView(selection: $model.destination) {
                ForEach(AppDestination.allCases) { destination in
                    Tab(value: destination) {
                        stack(destination)
                    } label: {
                        Label { Text(destination.title) } icon: { destinationIcon(destination) }
                    }
                    .badge(destination.badge(needsYou: model.needsYouCount))
                    .accessibilityIdentifier("shell.tab.\(destination.rawValue)")
                }
            }
        } else {
            TabView(selection: $model.destination) {
                ForEach(AppDestination.allCases) { destination in
                    stack(destination)
                        .tabItem { Label { Text(destination.title) } icon: { destinationIcon(destination) } }
                        .badge(destination.badge(needsYou: model.needsYouCount))
                        .tag(destination)
                }
            }
        }
    }

    private func destinationIcon(_ destination: AppDestination) -> Image {
        switch destination {
        case .now: Image(systemName: "exclamationmark.triangle")
        case .projects: Image(systemName: "text.bubble")
        case .fleet: Image.trantor(.fleet)
        case .activity: Image.trantor(.activity)
        }
    }

    @ViewBuilder private func stack(_ destination: AppDestination) -> some View {
        if destination == .projects {
            DestinationView(destination: destination)
        } else if destination == .activity {
            NavigationStack(path: $activityPath) { root(destination) }
        } else {
            NavigationStack { root(destination) }
        }
    }

    private func root(_ destination: AppDestination) -> some View {
        DestinationView(destination: destination)

    }
}

/// What the Activity stack holds for a selected thread.
enum ActivityPath {
    /// Narrow, the selected thread is pushed over the list. Wide, it shows beside the list, so nothing
    /// is pushed and anything pushed earlier comes off.
    static func next(_ path: [String], thread: String?, beside: Bool) -> [String] {
        if beside { return [] }
        guard let thread, path.last != thread else { return path }
        return [thread]
    }
}

/// The wordmark: mint diamond and the name in mono caps.
struct BrandMark: View {
    var body: some View {
        HStack(spacing: Space.sm) {
            Image(systemName: "diamond.fill")
                .font(.caption.bold())
                .foregroundStyle(Palette.accent)
                .shadow(color: Palette.accent.opacity(0.6), radius: 8)
            Text("TRANTOR").font(.caption.monospaced().weight(.semibold)).tracking(2.6).foregroundStyle(Palette.text)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Trantor")
    }
}

/// "Connected 103 ms" pill from the example-project-e top bar: live dot plus the hub's state.
struct ConnectionPill: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let stale = model.decisions.freshness.isStale
        HStack(spacing: Space.sm) {
            StatusDot(stale ? Palette.amber : Palette.live, live: !stale)
            Text(model.isDemo ? "Demo" : stale ? "Reconnecting" : "Connected").font(.caption.weight(.medium))
                .foregroundStyle(Palette.text)
            Text(model.isDemo ? "no hub" : (model.settings.hubURL?.host ?? "")).font(.tDataSmall).foregroundStyle(Palette.textDim)
                .lineLimit(1)
        }
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(Capsule().fill(Palette.panel.opacity(0.8)))
        .overlay(Capsule().strokeBorder(Palette.line2))
        .accessibilityElement(children: .combine)
    }
}

/// One destination's root screen. Activity wraps the existing Events and Messages screens.
struct DestinationView: View {
    let destination: AppDestination
    var body: some View {
        Group {
            switch destination {
            case .now: DecisionsView()
            case .projects: ProjectsView()
            case .fleet: FleetView()
            case .activity: ActivityShell()
            }
        }
    }
}

/// Any route's screen on its own, for previews and tests that show one section.
struct SectionView: View {
    let section: AppSection
    var body: some View {
        switch section {
        case .settings: SettingsView()
        case .cost: CostView()
        case .feed: FeedView()
        case .inbox: InboxView()
        default: DestinationView(destination: section.destination)
        }
    }
}

// MARK: - Shared pieces

/// "Last confirmed 3 minutes ago" when the hub has not confirmed what is on screen.
struct FreshnessBanner: View {
    let freshness: Freshness

    var body: some View {
        if let since = freshness.staleSince {
            HStack(spacing: Space.sm) {
                StatusDot(Palette.amber, live: false)
                Text("Offline. Last confirmed").font(.tCaption).foregroundStyle(Palette.text2)
                Text(since, style: .relative).font(.tDataSmall).monospacedDigit().foregroundStyle(Palette.amber)
                Text("ago").font(.tCaption).foregroundStyle(Palette.text2)
                Spacer()
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).fill(Palette.amber.opacity(0.08)))
            .overlay(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).strokeBorder(Palette.amber.opacity(0.25)))
            .accessibilityElement(children: .combine)
        }
    }
}

struct EmptyState: View {
    let title: String
    let systemImage: String
    var message: String = ""

    var body: some View {
        StageEmpty(title, systemImage: systemImage, message: message)
    }
}


/// "4m", "2h", "3d": compact age in mono.
struct TimeAgo: View {
    let millis: Double
    var color: Color = Palette.textDim
    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            Text(millis > 0 ? compactAge(millis, now: ctx.date) : "")
                .font(.tDataSmall).monospacedDigit().foregroundStyle(color)
        }
    }
}

func compactAge(_ millis: Double, now: Date = .now) -> String {
    let s = max(0, now.timeIntervalSince1970 - millis / 1000)
    if s < 60 { return "now" }
    if s < 3600 { return "\(Int(s / 60))m" }
    if s < 86400 { return "\(Int(s / 3600))h" }
    return "\(Int(s / 86400))d"
}
