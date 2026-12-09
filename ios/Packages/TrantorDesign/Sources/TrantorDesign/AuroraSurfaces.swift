import SwiftUI

private struct AuroraReduceTransparencyKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// Compatibility: surfaces are opaque now, so this only remains for galleries that still set it.
    public var auroraReduceTransparency: Bool {
        get { self[AuroraReduceTransparencyKey.self] }
        set { self[AuroraReduceTransparencyKey.self] = newValue }
    }
}

public enum AuroraState: String, CaseIterable, Sendable {
    case clear, waiting, failed

    public init(hasWaiting: Bool, hasFailed: Bool) {
        self = hasFailed ? .failed : hasWaiting ? .waiting : .clear
    }

    public var label: String {
        switch self {
        case .clear: return "All clear"
        case .waiting: return "Waiting for you"
        case .failed: return "Failed"
        }
    }
}

/// Compatibility: the retired Aurora wash. The backdrop is now the flat `bg` whatever the standing
/// state; state reads from `StatusGlyph`, never from a tinted screen.
public struct AuroraBackground: View {
    let state: AuroraState
    public init(state: AuroraState) { self.state = state }

    public var body: some View {
        Palette.bg
            .ignoresSafeArea()
            .accessibilityHidden(true)
    }
}

/// An opaque flat surface: `panel2` (or `fill`), with an edge only when one is asked for or Increase
/// Contrast is on. Reduce Transparency changes nothing because nothing here is translucent.
public struct AuroraSurface<S: InsettableShape>: View {
    let shape: S
    let glass: Glass
    let fill: Color?
    let stroke: Color?
    @Environment(\.colorSchemeContrast) private var contrast

    public init(shape: S, glass: Glass = .panel, fill: Color? = nil, stroke: Color? = nil, shadow: Color? = nil) {
        self.shape = shape; self.glass = glass; self.fill = fill; self.stroke = stroke
    }

    public var body: some View {
        ZStack {
            shape.fill(fill ?? glass.fill)
            if contrast == .increased {
                shape.strokeBorder(Glass.contrastStroke, lineWidth: 1)
            } else if let stroke {
                shape.strokeBorder(stroke, lineWidth: 1)
            }
        }
    }
}

extension View {
    public func auroraPanel(radius: CGFloat = Radius.card, stroke: Color? = nil, shadow: Color? = nil) -> some View {
        background(AuroraSurface(shape: RoundedRectangle(cornerRadius: radius, style: .continuous), stroke: stroke))
    }
}

/// Compatibility: the Aurora button on the one hierarchy (`TrantorButtonStyle` colours, 8pt radius,
/// opaque). Narrower padding so icon buttons stay 44 x 44pt.
public struct AuroraButtonStyle: ButtonStyle {
    public enum Tone { case primary, standard, destructive }
    let tone: Tone
    @Environment(\.isEnabled) private var enabled
    public init(_ tone: Tone = .standard) { self.tone = tone }

    public func makeBody(configuration: Configuration) -> some View {
        let kind: TrantorButtonStyle.Kind = tone == .primary ? .prominent : tone == .destructive ? .destructive : .bordered
        let look = TrantorButtonStyle.look(kind, pressed: configuration.isPressed)
        let shape = RoundedRectangle(cornerRadius: Radius.button, style: .continuous)
        return configuration.label
            .font(.ui(17, .semibold))
            .padding(.horizontal, 12)
            .frame(minWidth: HitTarget.minimum, minHeight: HitTarget.minimum)
            .foregroundStyle(look.label.color)
            .background { if let fill = look.fill { shape.fill(fill.color) } }
            .overlay { if let ring = look.ring { shape.strokeBorder(ring.color, lineWidth: look.ringWidth) } }
            .contentShape(shape)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .opacity(enabled ? 1 : 0.38)
    }
}

public struct StatusHeadline: View {
    let eyebrow: String?
    let headline: String
    let keyboardVisible: Bool
    @Environment(\.colorSchemeContrast) private var contrast
    public init(_ headline: String, eyebrow: String? = nil, keyboardVisible: Bool = false) {
        self.eyebrow = eyebrow; self.headline = headline; self.keyboardVisible = keyboardVisible
    }
    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let eyebrow {
                Text(eyebrow.uppercased()).font(.mono(12, relativeTo: .caption)).tracking(2)
                    .foregroundStyle(contrast == .increased ? Palette.text : Palette.text2)
            }
            Text(headline).font(.ui(26, .semibold, relativeTo: .largeTitle)).tracking(-0.4)
                .lineLimit(1).truncationMode(.tail)
                .foregroundStyle(Palette.text)
        }
        .accessibilityAddTraits(.isHeader)
    }
}
