import SwiftUI
import TrantorDesign

struct StandardRow<Content: View>: View {
    var selected = false
    let accessibilityText: String
    let action: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: Space.md) {
                content()
                Spacer(minLength: 0)
                if selected { Image(systemName: "checkmark").foregroundStyle(Palette.accentText) }
            }
            .padding(Space.md)
            .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
            .background(selected ? Palette.selectedBg : Palette.panel2)
            .overlay(alignment: .leading) {
                if selected { Rectangle().fill(Palette.accentText).frame(width: 3) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(Palette.text)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct StandardSeatRow: View {
    let name: String
    let project: String
    let vendor: Vendor
    let status: SeatStatus
    let age: String
    var waitingFor: String?
    var selected = false
    let action: () -> Void

    var accessibilityText: String { [name, project, status.word(waitingFor: waitingFor), age].filter { !$0.isEmpty }.joined(separator: ", ") }

    var body: some View {
        StandardRow(selected: selected, accessibilityText: accessibilityText, action: action) {
            SeatAstronaut(vendor: vendor, status: status, surface: selected ? Palette.selectedBg : Palette.panel2, decorative: true)
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(name).font(.ui(17, .semibold))
                Text(project).font(.ui(15)).foregroundStyle(Palette.text2)
                StatusGlyph(status, form: .inline, waitingFor: waitingFor).font(.ui(15))
                Text(age).font(.mono(13)).foregroundStyle(Palette.muted)
            }
        }
    }
}

struct StandardProjectRow: View {
    let name: String
    let summary: String
    var selected = false
    let action: () -> Void

    var body: some View {
        StandardRow(selected: selected, accessibilityText: "\(name), \(summary)", action: action) {
            ProjectTile(name)
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(name).font(.ui(17, .semibold))
                Text(summary).font(.ui(15)).foregroundStyle(Palette.text2)
            }
        }
    }
}

struct StandardCardRow: View {
    let number: Int
    let title: String
    let status: String
    let metadata: String
    var assignee: String?
    var assigneeStatus: SeatStatus?
    var selected = false
    let action: () -> Void

    private var shape: SeatStatus? {
        switch status.lowercased() {
        case "doing": return .working
        case "todo": return .ready
        case "testing", "blocked": return .waiting
        case "failed": return .failed
        case "done": return .done
        default: return nil
        }
    }

    var body: some View {
        StandardRow(selected: selected, accessibilityText: "#\(number), \(title), \(status), \(metadata), \(assignee ?? "Unassigned")", action: action) {
            VStack(alignment: .leading, spacing: Space.xs) {
                HStack {
                    if let shape { StatusShape(shape).frame(width: 16, height: 16) }
                    Text("#\(number) · \(status)").font(.mono(13)).foregroundStyle(Palette.text2)
                }
                Text(title).font(.ui(17, .semibold))
                Text(metadata).font(.mono(13)).foregroundStyle(Palette.muted)
                if let assignee {
                    HStack {
                        if let assigneeStatus {
                            SeatAstronaut(seat: assignee, status: assigneeStatus, size: .s24,
                                          surface: selected ? Palette.selectedBg : Palette.panel2, decorative: true)
                        }
                        Text(assignee).font(.ui(15))
                    }
                }
            }
        }
    }
}
