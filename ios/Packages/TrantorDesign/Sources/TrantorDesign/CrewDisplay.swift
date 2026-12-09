import SwiftUI

/// What a seat is doing, as the crew views show it.
public enum SeatDisplayState: String, CaseIterable, Sendable {
    case working, waiting, blocked, ready, offline
}

/// One seat as the crew strip and the crew stage draw it: plain data, no store types.
public struct CrewSeatDisplay: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    /// The vendor or seat id the visor resolves from ("claude", "codex-15:trantor").
    public let vendor: String
    public let state: SeatDisplayState
    /// The card the seat is on ("#14994 · Shell"), when it has one.
    public let cardLine: String?

    public init(id: String, name: String, vendor: String, state: SeatDisplayState, cardLine: String? = nil) {
        self.id = id; self.name = name; self.vendor = vendor; self.state = state; self.cardLine = cardLine
    }
}

extension SeatDisplayState {
    /// Where a seat sits in the crew views: working first, then waiting and blocked, then ready, then
    /// offline.
    var crewRank: Int {
        switch self {
        case .working: return 0
        case .waiting, .blocked: return 1
        case .ready: return 2
        case .offline: return 3
        }
    }
}

extension CrewSeatDisplay {
    /// Seats in the order the strip and the stage draw them. Seats of one rank keep the order given.
    public static func crewOrder(_ seats: [CrewSeatDisplay]) -> [CrewSeatDisplay] {
        seats.enumerated()
            .sorted { ($0.element.state.crewRank, $0.offset) < ($1.element.state.crewRank, $1.offset) }
            .map(\.element)
    }
}

/// The crew strip: up to four live heads and a line saying what the crew is doing. At each text size
/// the strip is one height whatever the line says, so a poll that changes the line never moves the chat
/// above it (#15170): one line at the standard sizes; at the accessibility sizes two lines, reserved
/// whether the line needs one or two. A line too long for that ends in an ellipsis. It sits above the
/// chat composer and opens the crew when tapped.
public struct CrewStrip: View {
    /// Heads drawn before the rest fold into a "+N" count.
    public static let maxHeads = 4

    let seats: [CrewSeatDisplay]
    let leaderLine: String
    let onOpen: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(seats: [CrewSeatDisplay], leaderLine: String, onOpen: @escaping () -> Void) {
        self.seats = seats; self.leaderLine = leaderLine; self.onOpen = onOpen
    }

    /// The seats drawn as heads, in crew order, and how many are left over.
    static func shown(_ seats: [CrewSeatDisplay]) -> (heads: [CrewSeatDisplay], more: Int) {
        CrewHeads.shown(seats, limit: maxHeads)
    }

    private var chevron: some View {
        Image(systemName: "chevron.right").font(.tCaption).foregroundStyle(Palette.muted)
    }

    /// The standard sizes: heads, one line, chevron.
    private var oneLine: some View {
        HStack(spacing: Space.sm) {
            CrewHeads(seats: seats)
            Text(leaderLine).font(.tCallout).foregroundStyle(Palette.text)
                .lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
            chevron
        }
    }

    /// The accessibility sizes: the text always takes two lines of room, with the heads and the
    /// chevron beside the first.
    private var twoLines: some View {
        HStack(alignment: .top, spacing: Space.sm) {
            if !seats.isEmpty { besideFirstLine { CrewHeads(seats: seats) } }
            Text(leaderLine).font(.tCallout).foregroundStyle(Palette.text)
                .lineLimit(2, reservesSpace: true).truncationMode(.tail)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            besideFirstLine { chevron }
        }
    }

    /// Centres a view on the text's first line by sharing a box with one hidden line of that text. A
    /// view taller than the line starts at the line's top and runs into the second line's room.
    private func besideFirstLine(@ViewBuilder _ content: () -> some View) -> some View {
        ZStack {
            Text(" ").font(.tCallout).lineLimit(1).hidden()
            content()
        }
    }

    /// What VoiceOver reads for the whole strip: the whole line, then each seat with its state.
    static func summary(seats: [CrewSeatDisplay], leaderLine: String) -> String {
        let each = CrewSeatDisplay.crewOrder(seats).map { "\($0.name) \($0.state.word.lowercased())" }
        return ([leaderLine] + each).filter { !$0.isEmpty }.joined(separator: ", ")
    }

    public var body: some View {
        Button(action: onOpen) {
            Group {
                if typeSize.isAccessibilitySize { twoLines } else { oneLine }
            }
            .padding(.horizontal, Space.md).padding(.vertical, Space.sm + 2)
            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
            .background(Palette.raised)
            .overlay(alignment: .top) { Rectangle().fill(Palette.controlEdge.opacity(0.5)).frame(height: 1) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Crew at work")
        .accessibilityValue(Self.summary(seats: seats, leaderLine: leaderLine))
        .accessibilityHint("Opens the crew")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("crew.strip")
    }
}

/// A cluster of small heads: at most `limit`, overlapping, then the rest as a "+N" chip of its own
/// beside them. A ready head wears no check here. `still` stops the loops, for a summary of seats that
/// are not doing anything.
struct CrewHeads: View {
    let seats: [CrewSeatDisplay]
    var limit = CrewStrip.maxHeads
    var surface = Palette.raised
    var still = false
    @Environment(\.trantorCalmMotion) private var calm

    /// The seats drawn as heads, in crew order, and how many are left over.
    static func shown(_ seats: [CrewSeatDisplay], limit: Int) -> (heads: [CrewSeatDisplay], more: Int) {
        (Array(CrewSeatDisplay.crewOrder(seats).prefix(limit)), max(0, seats.count - limit))
    }

    var body: some View {
        let shown = Self.shown(seats, limit: limit)
        if !shown.heads.isEmpty {
            HStack(spacing: Space.xs) {
                HStack(spacing: -6) {
                    ForEach(shown.heads) { seat in
                        SeatAstronaut(seat: seat.vendor, state: seat.state, size: .s24, name: seat.name,
                                      surface: surface, decorative: true, showsStateMark: false)
                    }
                    // As tall as the count chip, so the cluster is one height with or without it.
                    Text("+0").font(.tCaption).lineLimit(1).padding(.vertical, 2).frame(width: 0).hidden()
                        .padding(.leading, 6).accessibilityHidden(true)
                }
                if shown.more > 0 {
                    Text("+\(shown.more)").font(.tCaption).monospacedDigit().foregroundStyle(Palette.text2)
                        .lineLimit(1)
                        .padding(.horizontal, Space.xs + 2).padding(.vertical, 2)
                        .background(Capsule().fill(Palette.panel))
                        .overlay(Capsule().strokeBorder(Palette.controlEdge.opacity(0.5), lineWidth: 1))
                }
            }
            .fixedSize()
            .environment(\.trantorCalmMotion, calm || still)
        }
    }
}

/// The live crew stage: one list. Seats with something going on come first, working then waiting and
/// blocked, each a row of the same height: the moving head, the name and state on one line, the card on
/// one truncated line under it. Ready and offline seats share one last row of small still heads and a
/// count; tapping it lists them as compact rows.
public struct CrewStage: View {
    /// Small heads drawn in the ready row before the rest fold into a "+N" count.
    public static let maxRestHeads = 5

    let seats: [CrewSeatDisplay]
    let onSelect: (String) -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var showsRest = false

    public init(seats: [CrewSeatDisplay], onSelect: @escaping (String) -> Void) {
        self.seats = seats; self.onSelect = onSelect
    }

    /// Every seat in the order the stage lists them: the strip's order.
    static func ordered(_ seats: [CrewSeatDisplay]) -> [CrewSeatDisplay] { CrewSeatDisplay.crewOrder(seats) }

    /// The seats that get a full row: working, then waiting and blocked.
    static func active(_ seats: [CrewSeatDisplay]) -> [CrewSeatDisplay] {
        ordered(seats).filter { $0.state.crewRank < SeatDisplayState.ready.crewRank }
    }

    /// The seats folded into the last row: ready, then offline.
    static func rest(_ seats: [CrewSeatDisplay]) -> [CrewSeatDisplay] {
        ordered(seats).filter { $0.state.crewRank >= SeatDisplayState.ready.crewRank }
    }

    /// "2 working", or nil when nobody is.
    static func countLine(_ seats: [CrewSeatDisplay]) -> String? {
        let working = seats.filter { $0.state == .working }.count
        return working == 0 ? nil : "\(working) working"
    }

    /// Shown in place of the count when nobody is working.
    static let quietLine = "Nobody is working"

    /// "6 ready", "6 ready · 1 offline" or "1 offline" for the last row.
    static func restLine(_ seats: [CrewSeatDisplay]) -> String {
        let ready = seats.filter { $0.state == .ready }.count
        let offline = seats.filter { $0.state == .offline }.count
        return [ready > 0 ? "\(ready) ready" : "", offline > 0 ? "\(offline) offline" : ""]
            .filter { !$0.isEmpty }.joined(separator: " · ")
    }

    public var body: some View {
        let active = Self.active(seats), rest = Self.rest(seats)
        VStack(alignment: .leading, spacing: Space.sm) {
            let title = Text("Crew at work").font(.tHeadline).foregroundStyle(Palette.text)
                .accessibilityAddTraits(.isHeader)
            let count = Text(Self.countLine(seats) ?? "").font(.tCallout).foregroundStyle(Palette.muted).lineLimit(1)
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 2) { title; if Self.countLine(seats) != nil { count } }
            } else {
                HStack(alignment: .firstTextBaseline) { title; Spacer(minLength: Space.sm); count }
            }
            if seats.isEmpty {
                Text("No seats are running.").font(.tCallout).foregroundStyle(Palette.muted)
            } else {
                if Self.countLine(seats) == nil {
                    Text(Self.quietLine).font(.tCallout).foregroundStyle(Palette.muted)
                        .accessibilityIdentifier("crew.stage.quiet")
                }
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(active) { seat in
                        row(seat)
                        if seat.id != active.last?.id || !rest.isEmpty { Hairline() }
                    }
                    if !rest.isEmpty {
                        restRow(rest)
                        if showsRest {
                            ForEach(rest) { seat in
                                Hairline()
                                compactRow(seat)
                            }
                        }
                    }
                }
            }
        }
        .card()
        .accessibilityIdentifier("crew.stage")
    }

    /// One working, waiting or blocked seat. Both text lines are always laid out, so a seat with no
    /// card is as tall as one with a card.
    private func row(_ seat: CrewSeatDisplay) -> some View {
        let card = seat.cardLine ?? ""
        return Button { onSelect(seat.id) } label: {
            HStack(spacing: Space.md) {
                SeatAstronaut(seat: seat.vendor, state: seat.state, size: .s44, name: seat.name,
                              surface: Palette.panel2, decorative: true, showsStateMark: false)
                VStack(alignment: .leading, spacing: 2) {
                    let name = Text(seat.name).font(.tHeadline).foregroundStyle(Palette.text).lineLimit(1)
                    let state = Text(seat.state.word).font(.tCallout).foregroundStyle(seat.state.textColor).lineLimit(1)
                    if typeSize.isAccessibilitySize {
                        name; state
                    } else {
                        HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                            name.layoutPriority(0)
                            state.fixedSize().layoutPriority(1)
                        }
                    }
                    Text(card.isEmpty ? " " : card).font(.tCallout).foregroundStyle(Palette.muted)
                        .lineLimit(1).truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, Space.sm)
            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([seat.name, seat.state.word, card].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("crew.stage.\(seat.id)")
    }

    /// Every ready and offline seat as one row: still heads, a count, and a chevron that opens them.
    private func restRow(_ rest: [CrewSeatDisplay]) -> some View {
        Button { withAnimation(Motion.ease) { showsRest.toggle() } } label: {
            HStack(spacing: Space.sm) {
                let heads = CrewHeads(seats: rest, limit: Self.maxRestHeads, surface: Palette.panel2, still: true)
                let line = Text(Self.restLine(rest)).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1)
                // At accessibility sizes the count goes under the heads, so it is read whole.
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 2) { heads; line }
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    heads
                    line.frame(maxWidth: .infinity, alignment: .leading)
                }
                Image(systemName: showsRest ? "chevron.up" : "chevron.down").font(.tCaption).foregroundStyle(Palette.muted)
            }
            .padding(.vertical, Space.sm)
            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Self.restLine(rest).replacingOccurrences(of: " · ", with: ", "))
        .accessibilityValue(showsRest ? "Expanded" : "Collapsed")
        .accessibilityHint(showsRest ? "Hides these seats" : "Lists these seats")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("crew.stage.rest")
    }

    /// A ready or offline seat once the last row is open: a small still head, the name, the state.
    private func compactRow(_ seat: CrewSeatDisplay) -> some View {
        Button { onSelect(seat.id) } label: {
            HStack(spacing: Space.sm) {
                SeatAstronaut(seat: seat.vendor, state: seat.state, size: .s24, name: seat.name,
                              surface: Palette.panel2, decorative: true, showsStateMark: false)
                    .environment(\.trantorCalmMotion, true)
                Text(seat.name).font(.tCallout).foregroundStyle(Palette.text).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(seat.state.word).font(.tCallout).foregroundStyle(seat.state.textColor).lineLimit(1).fixedSize()
            }
            .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(seat.name), \(seat.state.word)")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("crew.stage.\(seat.id)")
    }
}
