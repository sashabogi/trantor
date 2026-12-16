import SwiftUI
import TrantorDesign

struct ProjectChatHeader: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let project: String
    let seats: [CrewSeatDisplay]
    let leaderLine: String
    let orchestratorWorking: Bool
    let contextFraction: Double?
    var host = ""
    var waiting = 0
    var onOpenCrew: () -> Void = {}

    private var working: Bool { orchestratorWorking || seats.contains { $0.state == .working } }
    private var status: String {
        if waiting > 0 { return waiting == 1 ? "1 waits on you" : "\(waiting) wait on you" }
        if leaderLine == ProjectCrewDisplay.blockedLine { return leaderLine }
        if let first = seats.first(where: { $0.state == .working }) { return "\(first.name) is working" }
        return leaderLine.isEmpty ? (working ? "Orchestrator is working" : "Crew") : leaderLine
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            ProjectHeading(project: project)
            if !host.isEmpty {
                Text(host).font(.subheadline).foregroundStyle(Palette.muted)
            }
            Button(action: onOpenCrew) {
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                layout {
                    HStack(spacing: -3) {
                        ForEach(seats.prefix(3)) { seat in
                            SeatAstronaut(seat: seat.vendor, state: seat.state, size: typeSize.isAccessibilitySize ? .s44 : .s24,
                                          decorative: true, showsStateMark: false)
                        }
                        if seats.isEmpty { Image(systemName: "person.2") }
                    }
                    .fixedSize(horizontal: true, vertical: false)
                    if !typeSize.isAccessibilitySize { Spacer(minLength: Space.sm) }
                    Label(status, systemImage: waiting > 0 ? "exclamationmark.triangle" : working ? "dot.circle" : "circle")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(waiting > 0 ? Palette.warnText : working ? Palette.workingText : Palette.text2)
                        .fixedSize(horizontal: false, vertical: true)
                        .layoutPriority(1)
                        .accessibilityIdentifier("project.header.status")
                }
                .padding(.horizontal, Space.sm)
                .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
                .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.button))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open crew, \(seats.count) seats, \(status)")
            .accessibilityIdentifier("project.crew")
            .contextMenu {
                if let fraction = contextFraction {
                    Text("Context use \(min(1, max(0, fraction)), format: .percent.precision(.fractionLength(0)))")
                }
                Button("Open crew", action: onOpenCrew)
            }
        }
        .padding(.horizontal, Space.lg).padding(.vertical, Space.sm)
    }
}
