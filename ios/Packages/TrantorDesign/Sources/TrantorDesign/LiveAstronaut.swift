import SwiftUI
import UIKit

extension SeatDisplayState {
    /// The exact word shown beside the seat.
    public var word: String {
        switch self {
        case .working: return "Working"
        case .waiting: return "Waiting"
        case .blocked: return "Blocked"
        case .ready: return "Ready"
        case .offline: return "Offline"
        }
    }

    /// The status whose shape and text tones this state wears. Blocked wears the amber attention tone.
    var status: SeatStatus {
        switch self {
        case .working: return .working
        case .waiting: return .waiting
        case .blocked: return .needsYou
        case .ready: return .ready
        case .offline: return .offline
        }
    }

    /// Text tone for the state word: 4.5:1 on every surface in both appearances.
    public var textColor: Color { status.textColor }
}

/// Where the one moving part of a live head is at a moment in its loop. Exactly one field is non-zero
/// for a moving state, and all are zero for a still one.
struct AstronautMotion: Equatable {
    /// Visor code lines scroll up by this many units (working).
    var sweep: CGFloat = 0
    /// Antenna rotation about its base, in degrees (waiting tilts both ways, blocked nods one way).
    var antenna: Double = 0
    /// The head lifts by this many units (ready).
    var lift: CGFloat = 0

    /// Loop length in seconds; nil for a state that does not move.
    static func period(for state: SeatDisplayState) -> Double? {
        switch state {
        case .working, .waiting, .ready: return 1.8
        case .blocked: return 1.6
        case .offline: return nil
        }
    }

    static func at(_ state: SeatDisplayState, time: TimeInterval) -> AstronautMotion {
        guard let period = period(for: state) else { return AstronautMotion() }
        let turn = time.truncatingRemainder(dividingBy: period) / period
        // 0 at the ends of the loop, 1 at its middle, eased both ways.
        let swing = (1 - cos(turn * 2 * .pi)) / 2
        switch state {
        case .working: return AstronautMotion(sweep: CGFloat(turn) * 10)
        case .waiting: return AstronautMotion(antenna: -4 + 8 * swing)
        case .blocked: return AstronautMotion(antenna: 6 * swing)
        case .ready: return AstronautMotion(lift: 0.55 * CGFloat(swing))
        case .offline: return AstronautMotion()
        }
    }

    /// Whether the loop may run. A still head shows its state mark instead.
    static func animates(_ state: SeatDisplayState, reduceMotion: Bool, lowPower: Bool, scenePhase: ScenePhase,
                         calm: Bool) -> Bool {
        period(for: state) != nil && !reduceMotion && !lowPower && scenePhase == .active && !calm
    }

    /// Whether the static state mark is drawn. Blocked, ready and offline always wear theirs; working
    /// and waiting wear one only while their loop is stopped. With `readyMark` false a ready seat
    /// wears none: its state colour alone carries it, for rows too small for a check on every head.
    static func showsMark(_ state: SeatDisplayState, animating: Bool, readyMark: Bool = true) -> Bool {
        switch state {
        case .ready: return readyMark
        case .blocked, .offline: return true
        case .working, .waiting: return !animating
        }
    }
}

/// The compact helmet with one moving part, drawn in a 32 x 34 unit box.
struct LiveAstronaut: View {
    let vendor: Vendor
    let state: SeatDisplayState
    let size: SeatAstronaut.Size
    let surface: Color
    var readyMark = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityDifferentiateWithoutColor) private var differentiateWithoutColor
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.trantorCalmMotion) private var calm
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled

    var body: some View {
        let animating = AstronautMotion.animates(state, reduceMotion: reduceMotion, lowPower: lowPower,
                                                 scenePhase: scenePhase, calm: calm)
        Group {
            if animating {
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { timeline in
                    canvas(motion: AstronautMotion.at(state, time: timeline.date.timeIntervalSinceReferenceDate),
                           animating: true)
                }
            } else {
                canvas(motion: AstronautMotion(), animating: false)
            }
        }
        .frame(width: size.points, height: size.points)
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
    }

    private func canvas(motion: AstronautMotion, animating: Bool) -> some View {
        let drawing = LiveAstronautDrawing(
            vendor: vendor, state: state, compact: size == .s24, motion: motion,
            sweeps: animating && state == .working,
            mark: AstronautMotion.showsMark(state, animating: animating, readyMark: readyMark),
            colors: AstronautColors(surface: surface, line: Tokens.astroLine.color,
                                    state: differentiateWithoutColor ? Palette.text2 : state.status.shapeColor,
                                    key: Tokens.astroKey.color, visor: vendor.visor.color,
                                    visorEnd: vendor.visorGradientEnd?.color, ink: vendor.markInk.color))
        return Canvas { context, canvasSize in drawing.draw(in: &context, canvasSize: canvasSize) }
    }
}

struct LiveAstronautDrawing {
    static let box = CGRect(x: 0, y: 0, width: 32, height: 34)
    static let visorRect = CGRect(x: 8.4, y: 13.2, width: 15.2, height: 10.4)
    static let antennaBase = CGPoint(x: 19.6, y: 9)

    let vendor: Vendor
    let state: SeatDisplayState
    /// 24pt: the second, finer pair of code lines is left out.
    let compact: Bool
    let motion: AstronautMotion
    let sweeps: Bool
    let mark: Bool
    let colors: AstronautColors

    func draw(in context: inout GraphicsContext, canvasSize: CGSize) {
        let box = Self.box
        let scale = min(canvasSize.width / box.width, canvasSize.height / box.height)
        context.translateBy(x: (canvasSize.width - box.width * scale) / 2, y: (canvasSize.height - box.height * scale) / 2)
        context.scaleBy(x: scale, y: scale)

        var head = context
        head.translateBy(x: 0, y: -motion.lift)
        drawHead(&head)
        if mark { drawMark(&context) }
    }

    private func outline(_ c: inout GraphicsContext, _ p: Path) {
        c.fill(p, with: .color(colors.surface))
        c.stroke(p, with: .color(colors.line), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
    }

    private func drawHead(_ c: inout GraphicsContext) {
        var antenna = c
        let base = Self.antennaBase
        antenna.translateBy(x: base.x, y: base.y)
        antenna.rotate(by: .degrees(motion.antenna))
        antenna.translateBy(x: -base.x, y: -base.y)
        var mast = Path(); mast.move(to: base); mast.addLine(to: CGPoint(x: 21.6, y: 4.4))
        antenna.stroke(mast, with: .color(colors.line), style: StrokeStyle(lineWidth: 2, lineCap: .round))
        let ball = Path(ellipseIn: CGRect(x: 19.5, y: 1.1, width: 5, height: 5))
        antenna.fill(ball, with: .color(colors.state))
        antenna.stroke(ball, with: .color(colors.line), lineWidth: 1.5)

        outline(&c, Path(roundedRect: CGRect(x: 3.4, y: 14, width: 5, height: 8.5), cornerRadius: 2.5))
        outline(&c, Path(roundedRect: CGRect(x: 23.6, y: 14, width: 5, height: 8.5), cornerRadius: 2.5))
        outline(&c, Path(ellipseIn: CGRect(x: 5.2, y: 8.4, width: 21.6, height: 19.6)))

        let visor = Path(roundedRect: Self.visorRect, cornerRadius: 5.2)
        c.fill(visor, with: .color(colors.surface))
        var fill = c
        // An offline seat's visor is dimmed, as a switched-off screen.
        if state == .offline { fill.opacity = 0.55 }
        if let end = colors.visorEnd {
            fill.fill(visor, with: .linearGradient(Gradient(colors: [colors.visor, end]),
                                                   startPoint: CGPoint(x: Self.visorRect.midX, y: Self.visorRect.minY),
                                                   endPoint: CGPoint(x: Self.visorRect.midX, y: Self.visorRect.maxY)))
        } else {
            fill.fill(visor, with: .color(colors.visor))
        }
        if sweeps {
            var lines = c
            lines.clip(to: visor)
            lines.translateBy(x: 0, y: -motion.sweep)
            lines.opacity = 0.4
            var code = Path()
            for y in [16.0, 26.0, 36.0] { code.move(to: CGPoint(x: 10, y: y)); code.addLine(to: CGPoint(x: 19, y: y)) }
            if !compact {
                for y in [19.0, 29.0, 39.0] { code.move(to: CGPoint(x: 12, y: y)); code.addLine(to: CGPoint(x: 21, y: y)) }
            }
            lines.stroke(code, with: .color(.white), style: StrokeStyle(lineWidth: 1, lineCap: .round))
        }
        let markRect = CGRect(x: 12.2, y: 14.4, width: 7.6, height: 7.6)
        if let data = vendor.mark {
            var m = c
            m.translateBy(x: markRect.minX, y: markRect.minY)
            m.scaleBy(x: markRect.width / data.viewBox.width, y: markRect.height / data.viewBox.height)
            m.translateBy(x: -data.viewBox.minX, y: -data.viewBox.minY)
            for path in AstronautMarkCache.paths(for: vendor) {
                m.fill(path, with: .color(colors.ink), style: FillStyle(eoFill: data.evenOdd))
            }
        } else {
            c.draw(Text(vendor.monogram).font(.mono(5, .bold)).foregroundColor(colors.ink),
                   at: CGPoint(x: markRect.midX, y: markRect.midY))
        }
        c.stroke(visor, with: .color(colors.line), lineWidth: 1.6)
    }

    /// The static state mark at the lower trailing corner, on a halo of the surface so it reads over
    /// the helmet.
    static func markPath(_ state: SeatDisplayState) -> Path {
        var p = Path()
        switch state {
        case .working:
            p.move(to: CGPoint(x: 24, y: 25)); p.addLine(to: CGPoint(x: 29, y: 28)); p.addLine(to: CGPoint(x: 24, y: 31))
            p.closeSubpath()
        case .waiting:
            p.move(to: CGPoint(x: 24, y: 25)); p.addLine(to: CGPoint(x: 24, y: 31))
            p.move(to: CGPoint(x: 28, y: 25)); p.addLine(to: CGPoint(x: 28, y: 31))
        case .blocked:
            p.move(to: CGPoint(x: 26, y: 23)); p.addLine(to: CGPoint(x: 31, y: 31)); p.addLine(to: CGPoint(x: 21, y: 31))
            p.closeSubpath()
        case .ready:
            p.move(to: CGPoint(x: 22, y: 28)); p.addLine(to: CGPoint(x: 25, y: 31)); p.addLine(to: CGPoint(x: 31, y: 24))
        case .offline:
            p.move(to: CGPoint(x: 23, y: 28)); p.addLine(to: CGPoint(x: 30, y: 28))
        }
        return p
    }

    private func drawMark(_ c: inout GraphicsContext) {
        let path = Self.markPath(state)
        // The closed shapes (play, warning triangle) are solid so they read at 24pt.
        let filled = state == .blocked || state == .working
        let width: CGFloat = filled ? 1 : 1.8
        let round = StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
        c.stroke(path, with: .color(colors.surface), style: StrokeStyle(lineWidth: width + 2.4, lineCap: .round, lineJoin: .round))
        if filled { c.fill(path, with: .color(colors.state)) }
        c.stroke(path, with: .color(colors.state), style: round)
        if state == .blocked {
            var bang = Path()
            bang.move(to: CGPoint(x: 26, y: 26)); bang.addLine(to: CGPoint(x: 26, y: 28))
            bang.move(to: CGPoint(x: 26, y: 29)); bang.addLine(to: CGPoint(x: 26, y: 29.4))
            c.stroke(bang, with: .color(Tokens.astroMarkInk.color), style: StrokeStyle(lineWidth: 1.3, lineCap: .round))
        }
    }
}
