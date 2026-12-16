import SwiftUI
import TrantorDesign

struct ProjectChatHeader: View {
    let project: String
    let host: String
    let waiting: Int
    let working: Int
    let crew: Int
    let contextFraction: Double?
    @Binding var expanded: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            HStack {
                ProjectHeading(project: project).layoutPriority(1)
                if !host.isEmpty {
                    Spacer(minLength: 0)
                    Text(host).font(.subheadline).foregroundStyle(Palette.muted).lineLimit(1)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture { expanded = false }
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
                .font(.subheadline.weight(.semibold))
                .frame(maxWidth: .infinity, minHeight: HitTarget.minimum)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Needs you \(waiting), In progress \(working), Crew \(crew)")
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            .accessibilityIdentifier("project.banner")
            .contextMenu {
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
