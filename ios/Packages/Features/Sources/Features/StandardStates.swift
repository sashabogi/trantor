import SwiftUI
import TrantorDesign
import TrantorStore

struct StandardEmptyState: View {
    let title: String
    let explanation: String
    let actionTitle: String
    let action: () -> Void
    var filtered = false

    var body: some View {
        VStack(alignment: .leading, spacing: Space.lg) {
            SeatAstronaut(vendor: .other(""), status: .idle, size: .s64, decorative: true)
            Text(filtered ? "No matching \(title)" : title).font(.ui(22, .semibold, relativeTo: .title2))
            Text(explanation).font(.ui(17)).foregroundStyle(Palette.text2)
            StandardAction(title: filtered ? "Clear filters" : actionTitle, kind: .prominent, action: action)
        }
        .padding(Space.lg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.lg))
    }
}

struct StandardFailurePanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    let failure: StoreFailure
    var lastConfirmed: Date?
    /// The retry is in flight: the action waits, and the panel keeps its size.
    var retrying = false
    let recover: (FailureRecovery) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            Label(failure.message(forHub: model.settings.hubURL), systemImage: "exclamationmark.triangle").font(.ui(15)).foregroundStyle(Palette.text)
            if let lastConfirmed {
                Text("Last confirmed \(lastConfirmed.formatted(date: .abbreviated, time: .standard))")
                    .font(.mono(13)).foregroundStyle(Palette.muted)
            }
            if failure.offersTailscale(forHub: model.settings.hubURL) {
                StandardAction(title: "Open Tailscale") {
                    openURL(URL(string: "tailscale://")!) { accepted in
                        if !accepted {
                            openURL(URL(string: "https://apps.apple.com/app/tailscale/id1470499037")!)
                        }
                    }
                }
            }
            StandardAction(title: failure.recovery.label) { recover(failure.recovery) }
                .disabled(retrying).opacity(retrying ? 0.5 : 1)
        }
        .padding(Space.md)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.lg))
    }
}

enum StandardReadPresentation: Equatable {
    case content, pending, empty, failure
    static func resolve(hasContent: Bool, freshness: Freshness) -> Self {
        if hasContent { return .content }
        // A failure stays the failure while its retry is in flight.
        if freshness.failure != nil || freshness.retryOf != nil { return .failure }
        // A confirmed, current read stays what it is while the next poll is in flight.
        if freshness.isStale || !freshness.hasConfirmedData { return .pending }
        return .empty
    }
}

/// Rows from the hub, with their first-load, stale and failure states.
///
/// A poll over confirmed, current data adds and removes nothing: no "Refreshing" line and no
/// loading row, so the rows below never move while the hub answers. Only a first load, stale data
/// and a failure are shown, and a failure stays in place while its retry is in flight.
struct StandardReadState<Content: View, Empty: View>: View {
    let freshness: Freshness
    let hasContent: Bool
    let recover: (FailureRecovery) -> Void
    var cancel: (() -> Void)?
    /// False where the screen already says it is offline in its own words.
    var showsStaleLine = true
    @ViewBuilder let content: () -> Content
    @ViewBuilder let empty: () -> Empty

    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            if let failure = freshness.failure ?? freshness.retryOf {
                StandardFailurePanel(failure: failure, lastConfirmed: freshness.lastUpdated, retrying: freshness.isLoading, recover: recover)
            } else if showsStaleLine, let confirmed = freshness.lastUpdated, freshness.isStale {
                Text("Stale · Last confirmed \(confirmed.formatted(date: .abbreviated, time: .standard))")
                    .font(.mono(13)).foregroundStyle(Palette.muted)
            }
            switch StandardReadPresentation.resolve(hasContent: hasContent, freshness: freshness) {
            case .content: content()
            case .empty: empty()
            case .pending, .failure: EmptyView()
            }
            if StandardReadRule.showsLoading(hasContent: hasContent, freshness: freshness) {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    StandardLoadingState(presentation: freshness.loadingPresentation(at: context.date), cancel: cancel)
                }
            }
        }
    }
}

enum StandardReadRule {
    /// The loading row belongs to a screen that has nothing to show yet. Rows already on screen
    /// are refreshed in silence, whether they are current or stale.
    static func showsLoading(hasContent: Bool, freshness: Freshness) -> Bool {
        freshness.isLoading && !hasContent && freshness.retryOf == nil && (freshness.isStale || !freshness.hasConfirmedData)
    }
}

struct StandardLoadingState: View {
    let presentation: LoadingPresentation
    var cancel: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            switch presentation {
            case .quiet: EmptyView()
            case .indicator: ProgressView("Loading").font(.ui(15))
            case .step(let step): ProgressView(step).font(.ui(15))
            case .elapsed(let seconds, let step):
                ProgressView(step).font(.ui(15))
                Text("\(seconds) seconds elapsed").font(.mono(13)).foregroundStyle(Palette.muted)
                if let cancel { StandardAction(title: "Cancel", action: cancel) }
            }
        }
    }
}
