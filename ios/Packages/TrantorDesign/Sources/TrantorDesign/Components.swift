import SwiftUI

// MARK: - Backdrop

/// The flat backdrop behind every screen: Palette A `bg`, opaque, no gradient and no glow.
public struct StageBackground: View {
    public init() {}
    public var body: some View {
        Palette.bg.ignoresSafeArea()
    }
}

extension View {
    /// Puts the backdrop behind a screen and hides the system list background.
    public func stage() -> some View {
        self.scrollContentBackground(.hidden)
            .background(StageBackground())
    }
}

// MARK: - Card

/// An opaque flat card on `panel2`, 16pt radius. `highlighted` adds the 1.5pt accent ring.
public struct CardStyle: ViewModifier {
    var padding: CGFloat
    var highlighted: Bool
    @Environment(\.colorSchemeContrast) private var contrast
    public func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Radius.card, style: .continuous)
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(shape.fill(Palette.panel2))
            .overlay {
                if highlighted {
                    shape.strokeBorder(Palette.accentText, lineWidth: 1.5)
                } else if contrast == .increased {
                    shape.strokeBorder(Palette.controlEdge, lineWidth: 1)
                }
            }
    }
}

extension View {
    public func card(padding: CGFloat = Space.lg, highlighted: Bool = false) -> some View {
        modifier(CardStyle(padding: padding, highlighted: highlighted))
    }

    /// An inset well (inputs, code, ladders) on `panel`.
    public func well(padding: CGFloat = Space.sm + 2) -> some View {
        self.padding(padding)
            .background(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).fill(Palette.panel))
    }
}

/// A titled panel: eyebrow label, optional trailing accessory, content.
public struct Panel<Content: View, Accessory: View>: View {
    let title: String
    let accessory: Accessory
    let content: Content
    public init(_ title: String, @ViewBuilder accessory: () -> Accessory = { EmptyView() }, @ViewBuilder content: () -> Content) {
        self.title = title; self.accessory = accessory(); self.content = content()
    }
    public var body: some View {
        VStack(alignment: .leading, spacing: Space.sm + 2) {
            HStack { Eyebrow(title); Spacer(); accessory }
            content
        }
        .card()
    }
}

// MARK: - Buttons

/// Compatibility tones for `ActionButtonStyle`; new code uses `TrantorButtonStyle.Kind`.
public enum ActionTone { case primary, danger, ghost, quiet }

/// Compatibility: maps the old tones onto the one hierarchy (`TrantorButtonStyle`). primary is
/// prominent, danger the destructive trigger, ghost bordered, quiet borderless. Every size is 44pt.
public struct ActionButtonStyle: ButtonStyle {
    var tone: ActionTone
    var compact: Bool

    public init(_ tone: ActionTone = .primary, compact: Bool = false) { self.tone = tone; self.compact = compact }

    public func makeBody(configuration: Configuration) -> some View {
        TrantorButtonStyle(kind).makeBody(configuration: configuration)
    }

    var kind: TrantorButtonStyle.Kind {
        switch tone {
        case .primary: return .prominent
        case .danger: return .destructive
        case .ghost: return .bordered
        case .quiet: return .borderless
        }
    }
}

extension ButtonStyle where Self == ActionButtonStyle {
    public static var primary: ActionButtonStyle { ActionButtonStyle(.primary) }
    public static var danger: ActionButtonStyle { ActionButtonStyle(.danger) }
    public static var ghost: ActionButtonStyle { ActionButtonStyle(.ghost) }
    public static func action(_ tone: ActionTone, compact: Bool = false) -> ActionButtonStyle { ActionButtonStyle(tone, compact: compact) }
}

// MARK: - Chips, dots, tags

/// A small mono tag ("1m", "ETH", a project name, a status).
public struct Chip: View {
    let text: String
    var color: Color
    var filled: Bool
    public init(_ text: String, color: Color = Palette.text2, filled: Bool = false) {
        self.text = text; self.color = color; self.filled = filled
    }
    public var body: some View {
        Text(text)
            .font(.mono(11, .medium, relativeTo: .caption2))
            .lineLimit(1)
            .padding(.horizontal, 7).padding(.vertical, 3)
            .foregroundStyle(filled ? Palette.text : color)
            .background(RoundedRectangle(cornerRadius: Radius.xs, style: .continuous)
                .fill(filled ? Palette.raised : Palette.chipBg))
    }
}

/// Compatibility presence dot, still by default: a solid dot while `live`, a hollow faint ring
/// otherwise. Prefer `StatusGlyph`, which adds the shape and word.
public struct StatusDot: View {
    var color: Color
    var live: Bool
    public init(_ color: Color = Palette.working, live: Bool = true) { self.color = color; self.live = live }
    public var body: some View {
        Group {
            if live { Circle().fill(color) } else { Circle().strokeBorder(Palette.faint, lineWidth: 1) }
        }
        .frame(width: 8, height: 8)
        .accessibilityHidden(true)
    }
}

/// A count badge: amber with ink when it needs attention (`badgeFill`), neutral otherwise. Give the
/// row an accessibility label that says what the number counts ("3 need you"), never just "3".
public struct CountBadge: View {
    let count: Int
    var hot: Bool
    public init(_ count: Int, hot: Bool = true) { self.count = count; self.hot = hot }
    public var body: some View {
        Text("\(count)")
            .font(.mono(11, .semibold, relativeTo: .caption2)).monospacedDigit()
            .padding(.horizontal, 6).padding(.vertical, 1.5)
            .foregroundStyle(hot ? Palette.badgeInk : Palette.text2)
            .background(Capsule().fill(hot ? Palette.badgeFill : Palette.raised))
    }
}

/// A seat or project avatar: initials on its stable hue.
public struct NameMark: View {
    let name: String
    var size: CGFloat
    public init(_ name: String, size: CGFloat = 28) { self.name = name; self.size = size }
    public var body: some View {
        let hue = Palette.hue(for: name)
        Text(initials)
            .font(.mono(size * 0.38, .semibold))
            .foregroundStyle(hue)
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: Radius.sm, style: .continuous).fill(Palette.raised))
            .overlay(RoundedRectangle(cornerRadius: Radius.sm, style: .continuous).strokeBorder(hue, lineWidth: 1))
            .accessibilityHidden(true)
    }
    private var initials: String {
        let base = name.split(separator: ":").first.map(String.init) ?? name
        let parts = base.split(whereSeparator: { $0 == "-" || $0 == "_" || $0 == " " || $0 == "@" })
        if parts.count >= 2 { return String(parts[0].prefix(1) + parts[1].prefix(1)).uppercased() }
        return String(base.prefix(2)).uppercased()
    }
}

/// A 1pt row separator.
public struct Hairline: View {
    public init() {}
    public var body: some View { Rectangle().fill(Palette.separator).frame(height: 1) }
}

/// A text field in an inset well.
public struct WellField: View {
    let placeholder: String
    @Binding var text: String
    var mono: Bool
    var axis: Axis
    public init(_ placeholder: String, text: Binding<String>, mono: Bool = false, axis: Axis = .horizontal) {
        self.placeholder = placeholder; self._text = text; self.mono = mono; self.axis = axis
    }
    public var body: some View {
        TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(Palette.faint), axis: axis)
            .font(mono ? .tData : .tBody)
            .foregroundStyle(Palette.text)
            .tint(Palette.accentText)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .frame(minHeight: HitTarget.minimum)
            .background(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).fill(Palette.raised))
            .overlay(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).strokeBorder(Palette.controlEdge))
    }
}

/// The empty state: a still icon on a raised circle, a title and a line of explanation.
public struct StageEmpty: View {
    let title: String
    let systemImage: String
    var message: String
    public init(_ title: String, systemImage: String, message: String = "") {
        self.title = title; self.systemImage = systemImage; self.message = message
    }
    public var body: some View {
        VStack(spacing: Space.md) {
            Image(systemName: systemImage)
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(Palette.muted)
                .frame(width: 64, height: 64)
                .background(Circle().fill(Palette.raised))
            Text(title).font(.tHeadline).foregroundStyle(Palette.text)
            if !message.isEmpty {
                Text(message).font(.tCallout).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, Space.xl * 2)
        .padding(.horizontal, Space.xl)
    }
}
