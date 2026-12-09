import SwiftUI

/// The one status vocabulary (board 40 section 2). Every state has a shape, an exact word and a
/// colour; the word is never dropped and colour is never the only cue. Waiting is a dependency, Ready
/// is not Done, Offline is presence and not a failed task.
public enum SeatStatus: String, CaseIterable, Sendable {
    case working, needsYou, done, failed, idle, waiting, ready, offline

    /// The exact word shown next to the shape. `waiting` reads "Waiting for <target>" through
    /// `word(waitingFor:)` when the dependency is known.
    public var word: String {
        switch self {
        case .working: return "Working"
        case .needsYou: return "Needs you"
        case .done: return "Done"
        case .failed: return "Failed"
        case .idle: return "Idle"
        case .waiting: return "Waiting"
        case .ready: return "Ready"
        case .offline: return "Offline"
        }
    }

    /// The word with its dependency: `.waiting` and "Codex 8" read "Waiting for Codex 8".
    public func word(waitingFor target: String?) -> String {
        guard self == .waiting, let target, !target.isEmpty else { return word }
        return "Waiting for \(target)"
    }

    /// Shape tone: 3:1 on every surface in both appearances.
    public var shapeToken: ColorToken {
        switch self {
        case .working: return Tokens.workingShape
        case .needsYou: return Tokens.warnShape
        case .done, .ready: return Tokens.okShape
        case .failed: return Tokens.badShape
        case .idle, .offline: return Tokens.idleShape
        case .waiting: return Tokens.proposalShape
        }
    }

    /// Text tone: 4.5:1 on every surface in both appearances.
    public var textToken: ColorToken {
        switch self {
        case .working: return Tokens.workingText
        case .needsYou: return Tokens.warnText
        case .done, .ready: return Tokens.okText
        case .failed: return Tokens.badText
        case .idle, .offline: return Tokens.idleText
        case .waiting: return Tokens.proposalText
        }
    }

    public var shapeColor: Color { shapeToken.color }
    public var textColor: Color { textToken.color }
}

/// The 16-unit status shape alone: ring and dot (Working), triangle (Needs you), check (Done), hollow
/// ring (Ready), X (Failed), pause bars (Idle), clock (Waiting), dashed ring (Offline). Idle and Offline
/// stay apart by shape. Hidden from VoiceOver; pair it with the word.
public struct StatusShape: View {
    let status: SeatStatus
    let color: Color?
    /// - Parameter color: overrides the status shape tone (monochrome renderings pass `text2`).
    public init(_ status: SeatStatus, color: Color? = nil) { self.status = status; self.color = color }

    public var body: some View {
        Canvas { context, size in
            let s = min(size.width, size.height) / 16
            context.translateBy(x: (size.width - 16 * s) / 2, y: (size.height - 16 * s) / 2)
            context.scaleBy(x: s, y: s)
            Self.draw(status, in: &context, color: color ?? status.shapeColor, ink: Tokens.astroMarkInk.color)
        }
        .accessibilityHidden(true)
    }

    /// Draws the shape in a 16 x 16 unit box (the board's symbol geometry).
    static func draw(_ status: SeatStatus, in context: inout GraphicsContext, color: Color, ink: Color) {
        let shading = GraphicsContext.Shading.color(color)
        let round = StrokeStyle(lineWidth: 2.3, lineCap: .round, lineJoin: .round)
        func ring(_ r: CGFloat, width: CGFloat, dash: [CGFloat] = []) {
            context.stroke(Path(ellipseIn: CGRect(x: 8 - r, y: 8 - r, width: 2 * r, height: 2 * r)), with: shading,
                           style: StrokeStyle(lineWidth: width, dash: dash))
        }
        switch status {
        case .working:
            ring(5.6, width: 2)
            context.fill(Path(ellipseIn: CGRect(x: 8 - 2.1, y: 8 - 2.1, width: 4.2, height: 4.2)), with: shading)
        case .needsYou:
            var tri = Path()
            tri.move(to: CGPoint(x: 8, y: 2.2)); tri.addLine(to: CGPoint(x: 14.4, y: 13.4))
            tri.addLine(to: CGPoint(x: 1.6, y: 13.4)); tri.closeSubpath()
            context.fill(tri, with: shading)
            context.stroke(tri, with: shading, style: StrokeStyle(lineWidth: 1.6, lineJoin: .round))
            var bar = Path(); bar.move(to: CGPoint(x: 8, y: 6.4)); bar.addLine(to: CGPoint(x: 8, y: 9.6))
            context.stroke(bar, with: .color(ink), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
            context.fill(Path(ellipseIn: CGRect(x: 7, y: 10.6, width: 2, height: 2)), with: .color(ink))
        case .done:
            var check = Path()
            check.move(to: CGPoint(x: 3, y: 8.6)); check.addLine(to: CGPoint(x: 6.6, y: 12)); check.addLine(to: CGPoint(x: 13, y: 4.4))
            context.stroke(check, with: shading, style: round)
        case .failed:
            var x = Path()
            x.move(to: CGPoint(x: 3.6, y: 3.6)); x.addLine(to: CGPoint(x: 12.4, y: 12.4))
            x.move(to: CGPoint(x: 12.4, y: 3.6)); x.addLine(to: CGPoint(x: 3.6, y: 12.4))
            context.stroke(x, with: shading, style: round)
        case .idle:
            context.fill(Path(roundedRect: CGRect(x: 3.6, y: 3, width: 3.2, height: 10), cornerRadius: 1.1), with: shading)
            context.fill(Path(roundedRect: CGRect(x: 9.2, y: 3, width: 3.2, height: 10), cornerRadius: 1.1), with: shading)
        case .waiting:
            ring(5.6, width: 2)
            var hands = Path()
            hands.move(to: CGPoint(x: 8, y: 4.8)); hands.addLine(to: CGPoint(x: 8, y: 8)); hands.addLine(to: CGPoint(x: 10.3, y: 9.4))
            context.stroke(hands, with: shading, style: StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round))
        case .ready:
            ring(5.4, width: 2.2)
        case .offline:
            ring(5.6, width: 2, dash: [3, 2.4])
        }
    }
}

/// How a status renders: full colour, or the Differentiate Without Color form where colour drops to
/// text-2 on a neutral tint and shape plus word carry the state alone (also the Lock Screen vibrant form).
public struct StatusAppearance: Equatable, Sendable {
    public let shape: ColorToken
    public let text: ColorToken
    public let fill: ColorToken

    public static func resolve(_ status: SeatStatus, differentiateWithoutColor: Bool) -> StatusAppearance {
        if differentiateWithoutColor {
            return StatusAppearance(shape: Tokens.text2, text: Tokens.text2, fill: Tokens.chipBg)
        }
        return StatusAppearance(shape: status.shapeToken, text: status.textToken, fill: status.shapeToken.opacity(0.14))
    }
}

/// Status as shape, exact word and colour (board 40). Two forms:
/// - `.pill`: passive, 24pt tall, 6pt radius, 14% tint, no border and no tab stop.
/// - `.inline`: a 16pt shape and the word, sitting in a line of text.
///
/// VoiceOver reads the word ("Needs you", "Waiting for Codex 8"); the shape is decoration. When the
/// system asks to Differentiate Without Color the colour drops to text-2 and the shape and word remain.
public struct StatusGlyph: View {
    public enum Form: Sendable { case pill, inline }

    let status: SeatStatus
    let form: Form
    let waitingFor: String?
    @Environment(\.accessibilityDifferentiateWithoutColor) private var differentiateWithoutColor

    public init(_ status: SeatStatus, form: Form = .pill, waitingFor: String? = nil) {
        self.status = status; self.form = form; self.waitingFor = waitingFor
    }

    /// What the glyph shows and what VoiceOver reads: the state word, naming who a waiting seat waits for.
    var spokenWord: String { status.word(waitingFor: waitingFor) }

    public var body: some View {
        let look = StatusAppearance.resolve(status, differentiateWithoutColor: differentiateWithoutColor)
        let word = spokenWord
        Group {
            switch form {
            case .pill:
                HStack(spacing: 5) {
                    StatusShape(status, color: look.shape.color).frame(width: 14, height: 14)
                    Text(word).font(.ui(12, .semibold, relativeTo: .caption)).lineLimit(1)
                }
                .foregroundStyle(look.text.color)
                .padding(.leading, 6).padding(.trailing, 9)
                .frame(minHeight: 24)
                .background(RoundedRectangle(cornerRadius: Radius.pill, style: .continuous).fill(look.fill.color))
            case .inline:
                HStack(spacing: 6) {
                    StatusShape(status, color: look.shape.color).frame(width: 16, height: 16)
                    Text(word)
                }
                .foregroundStyle(look.text.color)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(word)
    }
}
