import SwiftUI
import TrantorDesign
import TrantorStore

private struct ActivityShellKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    /// True inside the Activity destination, where the heading carries the Events / Messages switch.
    var activityShell: Bool {
        get { self[ActivityShellKey.self] }
        set { self[ActivityShellKey.self] = newValue }
    }
}

/// Activity: what happened. Events and Messages are two segments of one destination; each screen
/// draws the shared heading at the top of its own list, so in landscape the switch stays with the list.
struct ActivityShell: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            switch model.activitySegment {
            case .events: FeedView()
            case .messages: InboxView()
            }
        }
        .environment(\.activityShell, true)
        .toolbar { SettingsToolbar() }
    }
}

/// The Activity heading: the title, one line about what is listed, and the segment switch.
struct ActivityHeader: View {
    @Environment(AppModel.self) private var model
    @Environment(\.activityShell) private var inShell
    let subtitle: String
    var lead: String?
    var leadColor: Color = Palette.okText

    var body: some View {
        @Bindable var model = model
        VStack(alignment: .leading, spacing: Space.md) {
            ScreenHeading("Activity", subtitle: subtitle, lead: lead, leadColor: leadColor)
            if inShell {
                Picker("Activity", selection: $model.activitySegment) {
                    ForEach(ActivitySegment.allCases, id: \.self) { segment in
                        Text(segment.title).tag(segment)
                    }
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("activity.segment")
            }
        }
    }
}

#Preview {
    NavigationStack { ActivityShell() }.environment(DemoData.model()).trantorTheme()
}
