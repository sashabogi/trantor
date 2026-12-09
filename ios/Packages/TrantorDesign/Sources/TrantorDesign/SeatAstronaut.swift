import SwiftUI
import UIKit

private struct CalmMotionKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    /// The app's Calm setting: when true, astronaut loops and other decorative motion stop, as they do
    /// for Reduce Motion. Set it once at the root.
    public var trantorCalmMotion: Bool {
        get { self[CalmMotionKey.self] }
        set { self[CalmMotionKey.self] = newValue }
    }
}

/// The seat astronaut (board 40, ported from desktop/src/v2/ui/SeatAstronaut.tsx): one line-art
/// character per seat. The visor wears the vendor (`Vendor.visor`, dark ink mark), the status badge and
/// antenna ball wear the state (`SeatStatus`), the hands show the task pose.
///
/// Sizes:
/// - `.s24`: helmet and visor only, status shape at the lower trailing corner. Dense rows, bylines,
///   the project strip. Tappable only through a 44 x 44pt padded region.
/// - `.s32`: head and shoulders, antenna with the status shape at its tip. List rows.
/// - `.s44`: full figure in its task pose. Seat header, seat detail, empty states.
/// - `.s64`: the full figure larger, for hero and empty states.
///
/// Motion: still by default. Pass `focused: true` only for the one seat open in a detail header; the
/// loop (keys, wave, nod) then runs unless Reduce Motion, Low Power Mode, an inactive scene or the Calm
/// setting (`trantorCalmMotion`) says stop, and the final pose is held.
///
/// VoiceOver reads "<name>, <status word>". Inside a seat row that already reads the name and status,
/// pass `decorative: true` so the avatar is hidden.
public struct SeatAstronaut: View {
    public enum Size: CaseIterable, Sendable {
        case s24, s32, s44, s64
        public var points: CGFloat {
            switch self { case .s24: return 24; case .s32: return 32; case .s44: return 44; case .s64: return 64 }
        }
    }

    /// The figure's pose, derived from status.
    enum Pose: Equatable { case working, needs, waiting, ready, rest, sleeping }

    let vendor: Vendor
    let status: SeatStatus
    let size: Size
    let name: String?
    let surface: Color
    let focused: Bool
    let decorative: Bool
    /// Set by the `state:` initialisers: the compact live head with one moving part.
    let live: SeatDisplayState?
    /// False in the crew strip: a ready head there wears no check, only its state colour.
    let readyMark: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityDifferentiateWithoutColor) private var differentiateWithoutColor
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.trantorCalmMotion) private var calm
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled

    /// - Parameters:
    ///   - surface: the colour behind the figure, so its outlines fill to match (the row, card or header).
    ///   - focused: true only for the one seat open in a detail header; enables the loop.
    public init(vendor: Vendor, status: SeatStatus, size: Size = .s32, name: String? = nil,
                surface: Color = Palette.panel2, focused: Bool = false, decorative: Bool = false) {
        self.vendor = vendor; self.status = status; self.size = size; self.name = name
        self.surface = surface; self.focused = focused; self.decorative = decorative; self.live = nil
        self.readyMark = true
    }

    /// The live crew head: the compact helmet at every size with one moving part per state. Working
    /// sweeps the visor, waiting tilts the antenna, blocked nods it, ready breathes, offline is still.
    /// Loops run under two seconds. When Reduce Motion, Low Power Mode, the Calm setting or an inactive
    /// scene stops the loop, a static mark (play, pause, triangle, check, dash) carries the state.
    /// - Parameter showsStateMark: false leaves a ready head without its check, for compact rows where
    ///   the state colour is enough. Blocked and offline heads, and working or waiting heads whose loop
    ///   is stopped, keep their marks: with no motion the mark is what tells them apart.
    public init(vendor: Vendor, state: SeatDisplayState, size: Size = .s32, name: String? = nil,
                surface: Color = Palette.panel2, decorative: Bool = false, showsStateMark: Bool = true) {
        self.vendor = vendor; self.status = state.status; self.size = size; self.name = name
        self.surface = surface; self.focused = false; self.decorative = decorative; self.live = state
        self.readyMark = showsStateMark
    }

    /// The live crew head, resolving the vendor from a seat or session id.
    public init(seat: String, state: SeatDisplayState, size: Size = .s32, name: String? = nil,
                surface: Color = Palette.panel2, decorative: Bool = false, showsStateMark: Bool = true) {
        self.init(vendor: Vendor(seat: seat), state: state, size: size, name: name, surface: surface,
                  decorative: decorative, showsStateMark: showsStateMark)
    }

    /// Resolves the vendor from a seat or session id ("codex-8:trantor").
    public init(seat: String, status: SeatStatus, size: Size = .s32, name: String? = nil,
                surface: Color = Palette.panel2, focused: Bool = false, decorative: Bool = false) {
        self.init(vendor: Vendor(seat: seat), status: status, size: size, name: name, surface: surface,
                  focused: focused, decorative: decorative)
    }

    /// Whether the loop may run. Exposed so screens and tests share one rule.
    public static func animates(focused: Bool, reduceMotion: Bool, lowPower: Bool, scenePhase: ScenePhase, calm: Bool) -> Bool {
        focused && !reduceMotion && !lowPower && scenePhase == .active && !calm
    }

    static func pose(for status: SeatStatus) -> Pose {
        switch status {
        case .working: return .working
        case .needsYou: return .needs
        case .waiting: return .waiting
        case .ready, .done: return .ready
        case .failed: return .rest
        case .idle, .offline: return .sleeping
        }
    }

    /// The accessibility label: "Kimi 10, Needs you".
    public var accessibilityText: String { "\(name ?? vendor.label), \(live?.word ?? status.word)" }

    public var body: some View {
        if let live {
            LiveAstronaut(vendor: vendor, state: live, size: size, surface: surface, readyMark: readyMark)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(accessibilityText)
                .accessibilityAddTraits(.isImage)
                .accessibilityHidden(decorative)
        } else {
            figureBody
        }
    }

    private var figureBody: some View {
        let side = size.points
        let animating = Self.animates(focused: focused, reduceMotion: reduceMotion, lowPower: lowPower,
                                      scenePhase: scenePhase, calm: calm)
        let badge = Self.badgeFrame(size)
        let badgeColor = differentiateWithoutColor ? Palette.text2 : status.shapeColor
        return ZStack(alignment: .topLeading) {
            if animating {
                TimelineView(.animation) { timeline in
                    figure(time: timeline.date.timeIntervalSinceReferenceDate)
                }
            } else {
                figure(time: nil)
            }
            ZStack {
                Circle().fill(surface)
                StatusShape(status, color: badgeColor).frame(width: badge.width * 0.78, height: badge.width * 0.78)
            }
            .frame(width: badge.width, height: badge.height)
            .offset(x: badge.minX, y: badge.minY)
        }
        .frame(width: side, height: side, alignment: .topLeading)
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityAddTraits(.isImage)
        .accessibilityHidden(decorative)
    }

    /// The status badge frame in points, relative to the figure's top-leading corner (board 40 `.bd`).
    static func badgeFrame(_ size: Size) -> CGRect {
        switch size {
        case .s24: return CGRect(x: 16, y: 16, width: 12, height: 12)
        case .s32: return CGRect(x: 16, y: -5, width: 15, height: 15)
        case .s44: return CGRect(x: 22, y: -6, width: 19, height: 19)
        case .s64: return CGRect(x: 32, y: -9, width: 28, height: 28)
        }
    }

    private func figure(time: TimeInterval?) -> some View {
        let palette = AstronautColors(surface: surface, line: Tokens.astroLine.color,
                                      state: differentiateWithoutColor ? Palette.text2 : status.shapeColor,
                                      key: Tokens.astroKey.color, visor: vendor.visor.color,
                                      visorEnd: vendor.visorGradientEnd?.color, ink: vendor.markInk.color)
        let pose = Self.pose(for: status)
        return Canvas { context, canvasSize in
            AstronautDrawing(size: size, pose: pose, vendor: vendor, colors: palette, time: time)
                .draw(in: &context, canvasSize: canvasSize)
        }
        .frame(width: size.points, height: size.points)
    }
}

struct AstronautColors {
    let surface: Color, line: Color, state: Color, key: Color, visor: Color, visorEnd: Color?, ink: Color
}

/// The figure geometry in the board's SVG units; one draw per frame.
struct AstronautDrawing {
    let size: SeatAstronaut.Size
    let pose: SeatAstronaut.Pose
    let vendor: Vendor
    let colors: AstronautColors
    let time: TimeInterval?

    /// viewBox and stroke width (--sw) per size, from the board.
    var viewBox: CGRect {
        switch size {
        case .s24: return CGRect(x: 1, y: 3.4, width: 30, height: 30)
        case .s32: return CGRect(x: 10, y: 0, width: 76, height: 84)
        case .s44, .s64: return CGRect(x: 0, y: 0, width: 96, height: 96)
        }
    }
    var strokeWidth: CGFloat {
        switch size { case .s24: return 2; case .s32: return 3.6; case .s44: return 3.2; case .s64: return 2.6 }
    }

    func draw(in context: inout GraphicsContext, canvasSize: CGSize) {
        // preserveAspectRatio xMidYMid meet, clipped to the viewBox.
        let box = viewBox
        let scale = min(canvasSize.width / box.width, canvasSize.height / box.height)
        context.translateBy(x: (canvasSize.width - box.width * scale) / 2, y: (canvasSize.height - box.height * scale) / 2)
        context.scaleBy(x: scale, y: scale)
        context.translateBy(x: -box.minX, y: -box.minY)
        context.clip(to: Path(box))

        switch size {
        case .s24: drawCompact(&context)
        case .s32: drawBust(&context)
        case .s44, .s64: drawFull(&context)
        }
    }

    // MARK: Primitives (board 40 classes)

    private func ln(_ c: inout GraphicsContext, _ p: Path, width: CGFloat? = nil) {
        c.fill(p, with: .color(colors.surface))
        c.stroke(p, with: .color(colors.line), style: StrokeStyle(lineWidth: width ?? strokeWidth, lineCap: .round, lineJoin: .round))
    }
    private func st(_ c: inout GraphicsContext, _ p: Path, width: CGFloat? = nil) {
        c.stroke(p, with: .color(colors.line), style: StrokeStyle(lineWidth: width ?? strokeWidth, lineCap: .round, lineJoin: .round))
    }
    private func rr(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) -> Path {
        Path(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerRadius: r)
    }
    private func circle(_ cx: CGFloat, _ cy: CGFloat, _ r: CGFloat) -> Path {
        Path(ellipseIn: CGRect(x: cx - r, y: cy - r, width: 2 * r, height: 2 * r))
    }
    private func ellipse(_ cx: CGFloat, _ cy: CGFloat, _ rx: CGFloat, _ ry: CGFloat) -> Path {
        Path(ellipseIn: CGRect(x: cx - rx, y: cy - ry, width: 2 * rx, height: 2 * ry))
    }

    private func visor(_ c: inout GraphicsContext, _ rect: CGRect, radius: CGFloat, mark: CGRect, monogramSize: CGFloat) {
        let shape = Path(roundedRect: rect, cornerRadius: radius)
        c.fill(shape, with: .color(colors.surface))
        if let end = colors.visorEnd {
            c.fill(shape, with: .linearGradient(Gradient(colors: [colors.visor, end]),
                                                startPoint: CGPoint(x: rect.midX, y: rect.minY),
                                                endPoint: CGPoint(x: rect.midX, y: rect.maxY)))
        } else {
            c.fill(shape, with: .color(colors.visor))
        }
        if let data = vendor.mark {
            var m = c
            m.translateBy(x: mark.minX, y: mark.minY)
            m.scaleBy(x: mark.width / data.viewBox.width, y: mark.height / data.viewBox.height)
            m.translateBy(x: -data.viewBox.minX, y: -data.viewBox.minY)
            for path in AstronautMarkCache.paths(for: vendor) {
                m.fill(path, with: .color(colors.ink), style: FillStyle(eoFill: data.evenOdd))
            }
        } else {
            let text = Text(vendor.monogram).font(.mono(monogramSize, .bold)).foregroundColor(colors.ink)
            c.draw(text, at: CGPoint(x: mark.midX, y: mark.midY))
        }
        c.stroke(shape, with: .color(colors.line), lineWidth: strokeWidth * 0.8)
    }

    // MARK: 24pt: helmet and visor

    private func drawCompact(_ c: inout GraphicsContext) {
        ln(&c, rr(3.4, 14, 5, 8.5, 2.5))
        ln(&c, rr(23.6, 14, 5, 8.5, 2.5))
        ln(&c, ellipse(16, 18.2, 10.8, 9.8))
        visor(&c, CGRect(x: 8.4, y: 13.2, width: 15.2, height: 10.4), radius: 5.2,
              mark: CGRect(x: 11.6, y: 14, width: 8.8, height: 8.8), monogramSize: 5.5)
    }

    // MARK: 32pt: head and shoulders

    private func shoulders(_ c: inout GraphicsContext) {
        var body = Path()
        body.move(to: CGPoint(x: 26, y: 100))
        body.addCurve(to: CGPoint(x: 48, y: 67), control1: CGPoint(x: 26, y: 80), control2: CGPoint(x: 34, y: 67))
        body.addCurve(to: CGPoint(x: 70, y: 100), control1: CGPoint(x: 62, y: 67), control2: CGPoint(x: 70, y: 80))
        ln(&c, body)
        ln(&c, rr(36, 59, 24, 9, 4.5))
    }

    private func head(_ c: inout GraphicsContext, markRect: CGRect) {
        var antenna = Path(); antenna.move(to: CGPoint(x: 57, y: 17)); antenna.addLine(to: CGPoint(x: 61.5, y: 7))
        st(&c, antenna)
        ln(&c, rr(17, 30, 9, 16, 4.5))
        ln(&c, rr(70, 30, 9, 16, 4.5))
        ln(&c, ellipse(48, 38, 27, 24))
        visor(&c, CGRect(x: 28, y: 26, width: 40, height: 25), radius: 12.5, mark: markRect, monogramSize: 13)
        let ball = circle(61.8, 6, 3.6)
        c.fill(ball, with: .color(colors.state))
        c.stroke(ball, with: .color(colors.line), lineWidth: strokeWidth * 0.66)
    }

    private func drawBust(_ c: inout GraphicsContext) {
        shoulders(&c)
        head(&c, markRect: CGRect(x: 38, y: 28.5, width: 20, height: 20))
    }

    // MARK: 44 and 64pt: full figure in its task pose

    private var phase: Double { time ?? 0 }

    private func drawFull(_ c: inout GraphicsContext) {
        shoulders(&c)
        var h = c
        if time != nil, pose != .working, pose != .needs {
            // Nod: a slow 3° rock about the neck.
            let angle = sin(phase * 2 * .pi / 2.4) * 3
            h.translateBy(x: 48, y: 62); h.rotate(by: .degrees(angle)); h.translateBy(x: -48, y: -62)
        }
        head(&h, markRect: CGRect(x: 40, y: 30.5, width: 16, height: 16))

        switch pose {
        case .working: working(&c)
        case .waiting:
            restArm(&c)
            st(&c, curve(63, 72, 68, 75, 69, 77, 67, 79))
            ln(&c, rr(66, 61, 5.4, 13, 2.7))
            ln(&c, circle(67.5, 78, 5.4))
            st(&c, SVGPath.parse("M62.5 57 A7.5 7.5 0 0 1 76 57"))
            st(&c, SVGPath.parse("M59 53.5 A11.5 11.5 0 0 1 79.5 53.5"))
        case .needs:
            restArm(&c)
            var w = c
            if time != nil {
                let angle = sin(phase * 2 * .pi / 1.2) * 10
                w.translateBy(x: 63, y: 71); w.rotate(by: .degrees(angle)); w.translateBy(x: -63, y: -71)
            }
            st(&w, curve(63, 71, 76, 67, 82, 53, 83, 37))
            ln(&w, circle(88.4, 33.5, 2.5))
            ln(&w, circle(83, 31, 5.8))
        case .ready:
            restArm(&c)
            st(&c, curve(63, 72, 67, 76, 66, 80, 63, 81))
            ln(&c, rr(63.6, 57, 6.4, 16, 3.2))
            ln(&c, rr(59, 69.5, 15.5, 12.5, 4.5))
            var lines = Path()
            lines.move(to: CGPoint(x: 60, y: 74)); lines.addLine(to: CGPoint(x: 66.5, y: 74))
            lines.move(to: CGPoint(x: 60, y: 77.6)); lines.addLine(to: CGPoint(x: 66.5, y: 77.6))
            st(&c, lines, width: strokeWidth * 0.66)
            c.fill(SVGPath.parse("M18 12 Q19 17 24 18 Q19 19 18 24 Q17 19 12 18 Q17 17 18 12Z"), with: .color(colors.state))
        case .rest:
            restArm(&c)
            st(&c, curve(63, 72, 67, 80, 66, 87, 63, 91))
            ln(&c, circle(62.5, 91, 4.6))
        case .sleeping:
            restArm(&c)
            st(&c, curve(63, 72, 67, 80, 66, 87, 63, 91))
            ln(&c, circle(62.5, 91, 4.6))
            let z = Text("z").font(.ui(9, .semibold)).foregroundColor(colors.line)
            c.draw(z, at: CGPoint(x: 66, y: 15))
            c.draw(Text("z").font(.ui(7, .semibold)).foregroundColor(colors.line), at: CGPoint(x: 73.5, y: 8))
        }
    }

    private func curve(_ x0: CGFloat, _ y0: CGFloat, _ x1: CGFloat, _ y1: CGFloat, _ x2: CGFloat, _ y2: CGFloat,
                       _ x3: CGFloat, _ y3: CGFloat) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: x0, y: y0))
        p.addCurve(to: CGPoint(x: x3, y: y3), control1: CGPoint(x: x1, y: y1), control2: CGPoint(x: x2, y: y2))
        return p
    }

    /// The left arm hanging at rest.
    private func restArm(_ c: inout GraphicsContext) {
        st(&c, curve(33, 72, 29, 80, 30, 87, 33, 91))
        ln(&c, circle(33.5, 91, 4.6))
    }

    /// Lit keys: two keys three apart; the loop walks them along the row.
    func litKeys() -> [Int] {
        guard time != nil else { return [1, 4] }
        let step = Int(phase / 0.18) % 6
        return [step, (step + 3) % 6]
    }

    private func working(_ c: inout GraphicsContext) {
        ln(&c, rr(22, 83, 52, 12, 3.5))
        let lit = litKeys()
        for i in 0..<6 {
            let key = rr(27 + CGFloat(i) * 7, 86.5, 5, 3, 1)
            c.fill(key, with: .color(lit.contains(i) ? colors.state : colors.key))
        }
        c.fill(rr(37, 91, 22, 2, 1), with: .color(colors.key))
        st(&c, curve(33, 72, 28, 78, 30, 84, 36, 84.5))
        st(&c, curve(63, 72, 68, 78, 66, 84, 60, 84.5))
        ln(&c, circle(37, 84, 4.6))
        ln(&c, circle(59, 84, 4.6))
    }
}

/// Parsed vendor mark paths, built once.
enum AstronautMarkCache {
    private static let parsed: [String: [Path]] = {
        var out: [String: [Path]] = [:]
        for vendor in Vendor.known {
            out[vendor.label] = vendor.mark?.paths.map(SVGPath.parse) ?? []
        }
        return out
    }()

    static func paths(for vendor: Vendor) -> [Path] { parsed[vendor.label] ?? [] }
}
