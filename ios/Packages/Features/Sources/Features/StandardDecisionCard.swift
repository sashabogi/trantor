import SwiftUI
import TrantorDesign

struct StandardDecisionActions: Equatable {
    let open: String
    let decline: String?
    let affirm: String
    enum Role: Hashable { case open, decline, affirm }
    struct Action: Identifiable, Equatable {
        let id: Role
        let title: String
    }
    var ordered: [Action] {
        [Action(id: .open, title: open)] + (decline.map { [Action(id: .decline, title: $0)] } ?? []) + [Action(id: .affirm, title: affirm)]
    }
    var orderedLabels: [String] { ordered.map(\.title) }
}

struct StandardDecisionCard<Detail: View>: View {
    let title: String
    let project: String
    let context: String
    let actions: StandardDecisionActions
    var actionState = StandardActionState()
    var error: String?
    let onOpen: () -> Void
    let onDecline: () -> Void
    let onAffirm: () -> Void
    @ViewBuilder let detail: () -> Detail
    @Environment(\.dynamicTypeSize) private var typeSize

    static func stacksActions(at size: DynamicTypeSize) -> Bool { size.isAccessibilitySize }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.lg) {
            HStack {
                ProjectTile(project)
                Text(project).font(.ui(15, .semibold))
                Spacer()
                StatusGlyph(.needsYou, form: .inline).font(.ui(15))
            }
            Text(title).font(.ui(22, .semibold, relativeTo: .title2)).fixedSize(horizontal: false, vertical: true)
            Text(context).font(.mono(13)).foregroundStyle(Palette.muted)
            detail()
            if let error { Text(error).font(.ui(15)).foregroundStyle(Palette.badText) }
            if Self.stacksActions(at: typeSize) {
                VStack(spacing: Space.sm) { buttons }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: Space.sm) { buttons }
                    VStack(spacing: Space.sm) { buttons }
                }
            }
        }
        .padding(Space.lg)
        .foregroundStyle(Palette.text)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.lg))
    }

    @ViewBuilder private var buttons: some View {
        ForEach(actions.ordered) { action in
            switch action.id {
            case .open:
                StandardAction(title: action.title, kind: .borderless, action: onOpen)
            case .decline:
                StandardAction(title: action.title, state: StandardActionState(disabledReason: actionState.reason), action: onDecline)
            case .affirm:
                StandardAction(title: action.title, kind: .prominent, state: actionState, action: onAffirm)
            }
        }
    }
}
