import SwiftUI
import TrantorDesign

struct ProjectChatHeader: View {
    @Environment(\.dismiss) private var dismiss
    let project: String
    let host: String
    let waiting: Int
    let working: Int
    let crew: Int
    let contextFraction: Double?
    @Binding var expanded: Bool
    var usage: AnyView = AnyView(EmptyView())
    var actions: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            HStack(spacing: Space.sm) {
                Button { dismiss() } label: {
                    Image(systemName: "chevron.left").frame(minWidth: 32, minHeight: HitTarget.minimum)
                }.accessibilityLabel("Back to Projects")
                Button { actions?() } label: {
                    HStack(spacing: Space.sm) {
                        ConversationMark(name: project)
                        Text(project).font(.headline).foregroundStyle(Palette.text).lineLimit(1)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(project), project actions")
                .accessibilityIdentifier("project.actions")
                usage.fixedSize()
            }
            Button { expanded.toggle() } label: {
                HStack(spacing: Space.xs) {
                    ViewThatFits(in: .horizontal) {
                        counts(labels: true)
                        counts(labels: false)
                        counts(labels: false, stacked: true)
                    }
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.bold()).foregroundStyle(Palette.muted)
                }
                .font(.caption.weight(.semibold))
                .frame(maxWidth: .infinity, minHeight: HitTarget.minimum)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Needs you \(waiting), In progress \(working), Crew \(crew)")
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            .accessibilityIdentifier("project.banner")
            .contextMenu {
                if let actions { Button("Project actions", action: actions) }
                if let fraction = contextFraction {
                    Text("Context use \(min(1, max(0, fraction)), format: .percent.precision(.fractionLength(0)))")
                }
            }
        }
        .padding(.horizontal, Space.md).padding(.top, Space.sm)
    }

    private func counts(labels: Bool, stacked: Bool = false) -> some View {
        HStack(spacing: Space.xs) {
            chip("Needs you", "exclamationmark.triangle", waiting, Palette.warnText, labels, stacked)
            chip("In progress", "dot.circle", working, Palette.workingText, labels, stacked)
            chip("Crew", "person.2", crew, Palette.accentText, labels, stacked)
        }
    }

    private func chip(_ title: String, _ symbol: String, _ count: Int, _ color: Color,
                      _ labels: Bool, _ stacked: Bool) -> some View {
        let tint = count > 0 ? color : Palette.muted
        let layout = stacked ? AnyLayout(VStackLayout(spacing: 0)) : AnyLayout(HStackLayout(spacing: Space.xs))
        return layout {
            Image(systemName: symbol).imageScale(stacked ? .small : .medium)
            if labels { Text(title) }
            Text("\(count)").monospacedDigit()
        }
        .fixedSize(horizontal: !stacked, vertical: true)
        .padding(.vertical, Space.xs)
        .padding(.horizontal, stacked ? 0 : Space.xs)
        .frame(maxWidth: .infinity)
        .foregroundStyle(tint)
        .background(tint.opacity(0.12), in: RoundedRectangle(cornerRadius: Radius.button))
    }
}
