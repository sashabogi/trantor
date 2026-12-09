import SwiftUI

/// The one button hierarchy (board 41, desktop style by operator ruling): 8pt radius, never capsules;
/// 44pt tall; 17pt semibold label; pressed is scale 0.98 with a darker fill and a ring; disabled is 38%
/// with its reason shown beside it (`disabled(because:)`).
///
/// - `.prominent`: ultraviolet fill, white label. One per view.
/// - `.bordered`: neutral card fill with a control-edge ring. Everything else, including Deny.
/// - `.borderless`: accent text, no fill until pressed.
/// - `.destructive`: the trigger (Stop seat, Forget hub): red text and ring, no fill. It must lead to a
///   confirmation. A `Button(role: .destructive)` in `.bordered` style draws this way too.
/// - `.destructiveConfirm`: the red fill, only on the confirmation that actually stops work.
public struct TrantorButtonStyle: ButtonStyle {
    public enum Kind: CaseIterable, Sendable { case prominent, bordered, borderless, destructive, destructiveConfirm }

    let kind: Kind
    let fullWidth: Bool
    @Environment(\.isEnabled) private var isEnabled

    public init(_ kind: Kind = .bordered, fullWidth: Bool = false) { self.kind = kind; self.fullWidth = fullWidth }

    /// The colours for a kind and press state; shared by the style and its tests.
    public struct Look: Equatable, Sendable {
        public let label: ColorToken
        public let fill: ColorToken?
        public let ring: ColorToken?
        public let ringWidth: CGFloat
    }

    public static func look(_ kind: Kind, pressed: Bool) -> Look {
        switch kind {
        case .prominent:
            return Look(label: Tokens.onAccent, fill: pressed ? Tokens.accentPressed : Tokens.accentSolid,
                        ring: pressed ? Tokens.accentText : nil, ringWidth: pressed ? 1.5 : 0)
        case .bordered:
            return Look(label: Tokens.text, fill: pressed ? Tokens.raised : Tokens.panel2,
                        ring: Tokens.controlEdge, ringWidth: pressed ? 1.5 : 1)
        case .borderless:
            return Look(label: Tokens.accentText, fill: pressed ? Tokens.accentText.opacity(0.16) : nil,
                        ring: nil, ringWidth: 0)
        case .destructive:
            return Look(label: Tokens.dangerText, fill: pressed ? Tokens.dangerText.opacity(0.14) : nil,
                        ring: Tokens.dangerText, ringWidth: pressed ? 1.5 : 1)
        case .destructiveConfirm:
            return Look(label: Tokens.onAccent, fill: Tokens.dangerFill,
                        ring: pressed ? Tokens.dangerText : nil, ringWidth: pressed ? 1.5 : 0)
        }
    }

    public func makeBody(configuration: Configuration) -> some View {
        let resolved: Kind = (kind == .bordered && configuration.role == .destructive) ? .destructive : kind
        let look = Self.look(resolved, pressed: configuration.isPressed)
        let shape = RoundedRectangle(cornerRadius: Radius.button, style: .continuous)
        return configuration.label
            .font(.ui(17, .semibold, relativeTo: .body))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 20)
            .padding(.vertical, 10)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: HitTarget.minimum)
            .foregroundStyle(look.label.color)
            .background { if let fill = look.fill { shape.fill(fill.color) } }
            .overlay { if let ring = look.ring { shape.strokeBorder(ring.color, lineWidth: look.ringWidth) } }
            .contentShape(shape)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .opacity(isEnabled ? 1 : 0.38)
    }
}

extension ButtonStyle where Self == TrantorButtonStyle {
    /// Ultraviolet fill: the one prominent action in a view.
    public static var prominent: TrantorButtonStyle { TrantorButtonStyle(.prominent) }
    /// Neutral with a control-edge ring.
    public static var trantorBordered: TrantorButtonStyle { TrantorButtonStyle(.bordered) }
    /// Accent text, no fill.
    public static var trantorBorderless: TrantorButtonStyle { TrantorButtonStyle(.borderless) }
    /// Red text and ring: a trigger that asks to confirm.
    public static var destructiveTrigger: TrantorButtonStyle { TrantorButtonStyle(.destructive) }
    /// Red fill: only on the confirmation.
    public static var destructiveConfirm: TrantorButtonStyle { TrantorButtonStyle(.destructiveConfirm) }
    public static func trantor(_ kind: TrantorButtonStyle.Kind, fullWidth: Bool = false) -> TrantorButtonStyle {
        TrantorButtonStyle(kind, fullWidth: fullWidth)
    }
}

/// Disables a control and shows why, at full opacity beside it ("Pair a hub first."). VoiceOver hears
/// the reason as the hint. A nil reason leaves the control enabled.
public struct DisabledReason: ViewModifier {
    let reason: String?
    public func body(content: Content) -> some View {
        if let reason {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Space.md) { disabled(content); label(reason) }
                VStack(alignment: .leading, spacing: Space.sm) { disabled(content); label(reason) }
            }
        } else {
            content
        }
    }
    private func disabled(_ content: Content) -> some View {
        content.disabled(true).accessibilityHint(reason ?? "")
    }
    private func label(_ text: String) -> some View {
        Text(text).font(.ui(13, relativeTo: .footnote)).foregroundStyle(Palette.muted).accessibilityHidden(true)
    }
}

extension View {
    /// Disables the control when `reason` is non-nil and shows the reason beside it.
    public func disabled(because reason: String?) -> some View { modifier(DisabledReason(reason: reason)) }
}
