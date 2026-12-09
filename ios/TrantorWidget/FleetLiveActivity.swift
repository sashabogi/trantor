import ActivityKit
import SwiftUI
import TrantorDesign
import TrantorStore
import WidgetKit

struct FleetLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: FleetActivityAttributes.self) { context in
            FleetActivityView(state: context.state, stale: context.isStale)
                .padding(Space.md)
                .activityBackgroundTint(Palette.panel)
                .activitySystemActionForegroundColor(Palette.text)
                .widgetURL(context.state.destinationURL)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    StatusShape(status(context.state)).frame(width: 20, height: 20)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(context.state.word).font(.tCaption)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    FleetActivityView(state: context.state, stale: context.isStale)
                }
            } compactLeading: {
                StatusShape(status(context.state)).frame(width: 16, height: 16)
            } compactTrailing: {
                Text(count(context.state)).font(.tData)
            } minimal: {
                StatusShape(status(context.state)).frame(width: 16, height: 16)
            }
            .widgetURL(context.state.destinationURL)
            .keylineTint(Palette.accent)
        }
    }

    private func count(_ state: FleetActivityState) -> String {
        (state.state == "needs-you" ? state.needsYouCount : state.workingCount).map(String.init) ?? "?"
    }

    private func status(_ state: FleetActivityState) -> SeatStatus {
        switch state.state {
        case "working": return .working
        case "needs-you": return .needsYou
        case "ended": return .done
        default: return .offline
        }
    }
}

struct FleetActivityView: View {
    let state: FleetActivityState
    let stale: Bool
    @Environment(\.isLuminanceReduced) private var dimmed

    var body: some View {
        HStack(spacing: Space.sm) {
            SeatAstronaut(seat: state.vendor ?? "", status: state.state == "needs-you" ? .needsYou : state.state == "working" ? .working : state.state == "ended" ? .done : .offline,
                          size: .s32, surface: Palette.panel, decorative: true)
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(stale ? "Stale · \(state.word)" : state.word).font(.tHeadline)
                if let seat = state.seat { Text(seat).font(.tData).lineLimit(1).privacySensitive() }
                if let project = state.project { Text(project).font(.tCaption).privacySensitive() }
                if let count = state.additionalWorkingCount, count > 0 {
                    Text("+\(count) working").font(.tCaption)
                }
                if state.confirmedAt > 0 {
                    Text("Confirmed \(Date(timeIntervalSince1970: state.confirmedAt), style: .relative) ago")
                        .font(.tCaption).foregroundStyle(Palette.text2)
                }
            }
            Spacer(minLength: 0)
            if let start = state.startedAt, state.state == "working", !stale, !dimmed {
                Text(Date(timeIntervalSince1970: start), style: .timer).font(.tData).monospacedDigit()
            }
        }
        .foregroundStyle(Palette.text)
        .environment(\.trantorCalmMotion, true)
    }
}
