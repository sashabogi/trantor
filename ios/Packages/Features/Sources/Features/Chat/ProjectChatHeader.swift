import SwiftUI
import TrantorDesign

struct ProjectChatHeader: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let project: String
    let seats: [CrewSeatDisplay]
    let leaderLine: String
    let orchestratorWorking: Bool
    let contextFraction: Double?
    var onOpenCrew: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .center, spacing: Space.sm) { projectName; heads }
                VStack(alignment: .leading, spacing: Space.sm) { projectName; heads }
            }
            if typeSize.isAccessibilitySize {
                statusLine
                contextLabel
            } else {
                HStack(spacing: Space.sm) {
                    statusLine
                    contextLabel
                }
            }

        }
        .padding(Space.md)
        .background(ProjectHue.color(for: project).opacity(0.12), in: RoundedRectangle(cornerRadius: Radius.card))
        .padding(Space.sm)
    }

    private var statusLine: some View {
        Text(leaderLine.isEmpty ? (orchestratorWorking ? "Orchestrator is working" : "Project conversation") : leaderLine)
            .font(.tCallout).foregroundStyle(Palette.text2)
            .lineLimit(1).truncationMode(.tail)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("project.header.status")
    }

    @ViewBuilder private var contextLabel: some View {
        if let fraction = contextFraction {
            let percent = Int((min(fraction, 1) * 100).rounded())
            Text("context \(percent)%")
                .font(.tDataSmall).foregroundStyle(Palette.text2)
                .fixedSize()
                .accessibilityLabel("Context use")
                .accessibilityValue("\(percent) percent")
        }
    }

    private var projectName: some View {
        HStack(spacing: Space.sm) {
            Capsule().fill(ProjectHue.color(for: project)).frame(width: 6, height: 28)
            Text(project).font(.tTitle).foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private var heads: some View {
        Button(action: onOpenCrew) {
            HStack(spacing: Space.sm) {
                HStack(spacing: -4) {
                    ForEach(seats.prefix(3)) { seat in
                        SeatAstronaut(seat: seat.vendor, state: seat.state, size: .s32, decorative: true, showsStateMark: false)
                    }
                }
                if seats.count > 3 {
                    Text("+\(seats.count - 3)").font(.tCaption)
                        .padding(.horizontal, Space.xs).padding(.vertical, 2)
                        .background(Palette.panel2, in: Capsule())
                }
            }.fixedSize().frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open crew, \(seats.count) seats")
        .disabled(seats.isEmpty)
    }

}
