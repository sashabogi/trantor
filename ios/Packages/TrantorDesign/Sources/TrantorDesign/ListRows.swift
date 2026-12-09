import SwiftUI

/// A screen's own heading: the title and one line saying what is on it.
public struct ScreenHeading: View {
    let title: String
    let subtitle: String
    let lead: String?
    let leadColor: Color

    /// - Parameter lead: a short state word drawn before the subtitle in `leadColor` ("Live").
    public init(_ title: String, subtitle: String, lead: String? = nil, leadColor: Color = Palette.okText) {
        self.title = title; self.subtitle = subtitle; self.lead = lead; self.leadColor = leadColor
    }

    /// The line under the title as VoiceOver reads it.
    static func spoken(lead: String?, subtitle: String) -> String {
        [lead ?? "", subtitle].filter { !$0.isEmpty }.joined(separator: ", ")
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.tTitle).foregroundStyle(Palette.text).lineLimit(1)
                .accessibilityAddTraits(.isHeader)
            HStack(spacing: Space.xs) {
                if let lead {
                    Circle().fill(leadColor).frame(width: 7, height: 7).accessibilityHidden(true)
                    Text(lead).foregroundStyle(leadColor).fixedSize()
                    if !subtitle.isEmpty { Text("·").foregroundStyle(Palette.muted).accessibilityHidden(true) }
                }
                Text(subtitle).foregroundStyle(Palette.text2).lineLimit(1).truncationMode(.tail)
            }
            .font(.tCallout)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Self.spoken(lead: lead, subtitle: subtitle))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The panel a list of rows sits in.
public struct ListPanel<Content: View>: View {
    @ViewBuilder let content: () -> Content

    public init(@ViewBuilder content: @escaping () -> Content) { self.content = content }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) { content() }
            .padding(.horizontal, Space.sm).padding(.vertical, Space.xs)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
    }
}

/// A project's colour as a small upright mark.
public struct ProjectMark: View {
    let project: String
    public init(_ project: String) { self.project = project }
    public var body: some View {
        Capsule().fill(ProjectHue.color(for: project)).frame(width: 4, height: 18).accessibilityHidden(true)
    }
}

/// The header of one project's group in a list: its colour mark, its name and a short count.
public struct ProjectGroupHeader: View {
    let project: String
    let detail: String

    public init(project: String, detail: String) { self.project = project; self.detail = detail }

    public var body: some View {
        HStack(spacing: Space.sm) {
            ProjectMark(project)
            Text(project).font(.tCallout.weight(.semibold)).foregroundStyle(Palette.text).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text(detail).font(.tCallout).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
        }
        .padding(.horizontal, Space.sm).padding(.top, Space.md).padding(.bottom, Space.xs)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(project), \(detail)")
        .accessibilityAddTraits(.isHeader)
    }
}

/// One seat in a list: its live head, its name and state word on one line, and one truncated line
/// under them. Every row is the same height whether or not the seat has a card.
public struct SeatListRow: View {
    let seat: CrewSeatDisplay
    let trailing: String
    let selected: Bool
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    /// - Parameter trailing: a short word at the row's end, such as the machine the seat runs on.
    public init(seat: CrewSeatDisplay, trailing: String = "", selected: Bool = false, action: @escaping () -> Void) {
        self.seat = seat; self.trailing = trailing; self.selected = selected; self.action = action
    }

    /// Shown under the name when the seat has no card.
    public static let noCardLine = "No card"

    static func spoken(_ seat: CrewSeatDisplay, trailing: String) -> String {
        [seat.name, seat.state.word, seat.cardLine ?? noCardLine, trailing].filter { !$0.isEmpty }.joined(separator: ", ")
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: Space.md) {
                SeatAstronaut(seat: seat.vendor, state: seat.state, size: .s44, name: seat.name,
                              surface: selected ? Palette.selectedBg : Palette.panel2, decorative: true,
                              showsStateMark: false)
                VStack(alignment: .leading, spacing: 2) {
                    let name = Text(seat.name).font(.tHeadline).foregroundStyle(Palette.text).lineLimit(1)
                    let state = Text(seat.state.word).font(.tCallout).foregroundStyle(seat.state.textColor).lineLimit(1)
                    let place = Text(trailing).font(.tCallout).foregroundStyle(Palette.muted).lineLimit(1)
                    if typeSize.isAccessibilitySize {
                        name; state
                    } else {
                        HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                            name.layoutPriority(0)
                            state.fixedSize().layoutPriority(1)
                            Spacer(minLength: Space.xs)
                            if !trailing.isEmpty { place.layoutPriority(0) }
                        }
                    }
                    Text(seat.cardLine ?? Self.noCardLine).font(.tCallout).foregroundStyle(Palette.muted)
                        .lineLimit(1).truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, Space.sm).padding(.vertical, Space.sm)
            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
            .background(selected ? Palette.selectedBg : .clear, in: RoundedRectangle(cornerRadius: Radius.lg))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Self.spoken(seat, trailing: trailing))
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
    }
}

/// How full a meter reads.
public enum MeterTone: Sendable {
    case normal, warning, critical, stale

    var color: Color {
        switch self {
        case .normal: return Palette.accentText
        case .warning: return Palette.warn
        case .critical: return Palette.bad
        case .stale: return Palette.idle
        }
    }
}

/// A thin horizontal meter. The fraction is clamped to the track; the number beside it carries the
/// exact value.
public struct MeterBar: View {
    let fraction: Double
    let tone: MeterTone

    public init(fraction: Double, tone: MeterTone = .normal) { self.fraction = fraction; self.tone = tone }

    /// The drawn share of the track, 0 to 1. A value that is not a number draws nothing.
    public static func clamped(_ fraction: Double) -> Double {
        fraction.isFinite ? min(1, max(0, fraction)) : 0
    }

    public var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                Capsule().fill(Palette.raised)
                Capsule().fill(tone.color).frame(width: max(0, geometry.size.width * Self.clamped(fraction)))
            }
        }
        .frame(height: 5)
        .accessibilityHidden(true)
    }
}

/// One labelled meter line: the label, the bar and the exact value in figures.
public struct MeterRow: View {
    let label: String
    let value: String
    let fraction: Double
    let tone: MeterTone
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(label: String, value: String, fraction: Double, tone: MeterTone = .normal) {
        self.label = label; self.value = value; self.fraction = fraction; self.tone = tone
    }

    public var body: some View {
        let name = Text(label).font(.tCallout).foregroundStyle(tone == .stale ? Palette.muted : Palette.text2).lineLimit(1)
        let figure = Text(value).font(.tData).foregroundStyle(tone == .stale ? Palette.muted : Palette.text2).lineLimit(1)
        Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: Space.xs) {
                    HStack { name; Spacer(minLength: Space.sm); figure.fixedSize() }
                    MeterBar(fraction: fraction, tone: tone)
                }
            } else {
                HStack(spacing: Space.md) {
                    name.frame(width: 64, alignment: .leading)
                    MeterBar(fraction: fraction, tone: tone)
                    figure.fixedSize().frame(minWidth: 84, alignment: .trailing)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(label), \(value)")
    }
}

/// One event in a list: what kind it is, whose project it belongs to, what happened and when, all on
/// one line.
public struct EventListRow: View {
    let icon: TrantorIcon
    let project: String
    let text: String
    let time: String
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(icon: TrantorIcon, project: String, text: String, time: String) {
        self.icon = icon; self.project = project; self.text = text; self.time = time
    }

    public var body: some View {
        HStack(spacing: Space.sm) {
            TrantorIconShape(icon).frame(width: 18, height: 18).foregroundStyle(Palette.muted)
            if project.isEmpty {
                Capsule().fill(Palette.separator).frame(width: 4, height: 18).accessibilityHidden(true)
            } else {
                ProjectMark(project)
            }
            Text(text).font(.tCallout).foregroundStyle(Palette.text).lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
            if !typeSize.isAccessibilitySize {
                Text(time).font(.tDataSmall).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
            }
        }
        .padding(.horizontal, Space.sm)
        .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// One conversation in a list: who it is with, its last line, when, and how many are unread.
public struct ThreadListRow: View {
    let name: String
    let vendor: String
    let state: SeatDisplayState
    let lastLine: String
    let time: String
    let unread: Int
    let selected: Bool
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(name: String, vendor: String, state: SeatDisplayState, lastLine: String, time: String,
                unread: Int = 0, selected: Bool = false, action: @escaping () -> Void) {
        self.name = name; self.vendor = vendor; self.state = state; self.lastLine = lastLine
        self.time = time; self.unread = unread; self.selected = selected; self.action = action
    }

    public static func unreadWord(_ unread: Int) -> String {
        unread == 0 ? "Read" : unread == 1 ? "1 unread" : "\(unread) unread"
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: Space.md) {
                SeatAstronaut(seat: vendor, state: state, size: .s44, name: name,
                              surface: selected ? Palette.selectedBg : Palette.panel2, decorative: true)
                    .environment(\.trantorCalmMotion, true)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                        Text(name).font(unread > 0 ? .tHeadline.weight(.bold) : .tHeadline).foregroundStyle(Palette.text)
                            .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                        if !typeSize.isAccessibilitySize {
                            Text(time).font(.tDataSmall).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
                        }
                    }
                    HStack(spacing: Space.sm) {
                        Text(lastLine.isEmpty ? " " : lastLine).font(.tCallout).foregroundStyle(Palette.text2)
                            .lineLimit(1).truncationMode(.tail).frame(maxWidth: .infinity, alignment: .leading)
                        // A hidden badge keeps a read thread as tall as an unread one.
                        CountBadge(1).hidden().frame(width: 0).accessibilityHidden(true)
                        if unread > 0 { CountBadge(unread) }
                    }
                }
            }
            .padding(.horizontal, Space.sm).padding(.vertical, Space.sm)
            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
            .background(selected ? Palette.selectedBg : .clear, in: RoundedRectangle(cornerRadius: Radius.lg))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([name, Self.unreadWord(unread), time, lastLine].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
    }
}

/// A filter chip in a row that scrolls sideways. The selected trait and the tint carry the state.
public struct FilterChip: View {
    let label: String
    let icon: TrantorIcon?
    let selected: Bool
    let action: () -> Void

    public init(_ label: String, icon: TrantorIcon? = nil, selected: Bool, action: @escaping () -> Void) {
        self.label = label; self.icon = icon; self.selected = selected; self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: Space.xs) {
                if let icon { TrantorIconShape(icon).frame(width: 16, height: 16) }
                Text(label).font(.tCallout).lineLimit(1)
            }
            .fixedSize()
            .padding(.horizontal, Space.md)
            .frame(minHeight: HitTarget.minimum)
            .foregroundStyle(selected ? Palette.accentText : Palette.text2)
            .background(selected ? Palette.selectedBg : Palette.panel2, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
