import SwiftUI
import UIKit

// Palette A, the desktop standard at phone sizes (#14944 boards 40 IosIdentity, 41 IosControls and
// 46 IosLight, mirrored in docs/design/v2/ios/). Every colour in the app comes from this file. Each
// token is a semantic name with a dark and a light value; the value follows the system appearance and
// Increase Contrast, the name never changes. Surfaces are opaque and flat: there is no mint stage and
// no full-screen state wash any more.

extension Color {
    /// An sRGB colour from a 0xRRGGBB literal.
    init(hex: UInt32, opacity: Double = 1) {
        self.init(.sRGB,
                  red: Double((hex >> 16) & 0xff) / 255,
                  green: Double((hex >> 8) & 0xff) / 255,
                  blue: Double(hex & 0xff) / 255,
                  opacity: opacity)
    }
}

extension UIColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(red: CGFloat((hex >> 16) & 0xff) / 255,
                  green: CGFloat((hex >> 8) & 0xff) / 255,
                  blue: CGFloat(hex & 0xff) / 255,
                  alpha: alpha)
    }
}

/// One semantic colour: its dark and light sRGB values (0xRRGGBB), optional Increase Contrast values,
/// and an opacity shared by every variant. `color` and `uiColor` resolve against the current trait
/// collection, so a view keeps the same token in both appearances.
///
/// Use the `Palette` colours in views; reach for a `ColorToken` (through `Tokens`) when you need the
/// raw values, for example to measure a contrast pair with `Contrast.ratio`.
public struct ColorToken: Sendable, Hashable {
    public let dark: UInt32
    public let light: UInt32
    /// Dark value under Increase Contrast; `dark` when nil.
    public let darkHigh: UInt32?
    /// Light value under Increase Contrast; `light` when nil.
    public let lightHigh: UInt32?
    public let opacity: Double

    public init(dark: UInt32, light: UInt32, darkHigh: UInt32? = nil, lightHigh: UInt32? = nil, opacity: Double = 1) {
        self.dark = dark; self.light = light; self.darkHigh = darkHigh; self.lightHigh = lightHigh; self.opacity = opacity
    }

    /// The same value in both appearances.
    public init(_ both: UInt32, opacity: Double = 1) { self.init(dark: both, light: both, opacity: opacity) }

    /// The hex this token resolves to for an appearance.
    public func value(dark isDark: Bool, highContrast: Bool = false) -> UInt32 {
        if isDark { return highContrast ? (darkHigh ?? dark) : dark }
        return highContrast ? (lightHigh ?? light) : light
    }

    /// The same token at another opacity, for tints such as the 14% status pill fill.
    public func opacity(_ value: Double) -> ColorToken {
        ColorToken(dark: dark, light: light, darkHigh: darkHigh, lightHigh: lightHigh, opacity: value)
    }

    public var uiColor: UIColor {
        let token = self
        return UIColor { traits in
            let hex = token.value(dark: traits.userInterfaceStyle == .dark,
                                  highContrast: traits.accessibilityContrast == .high)
            return UIColor(hex: hex, alpha: token.opacity)
        }
    }

    public var color: Color { Color(uiColor: uiColor) }
}

/// The raw Palette A tokens, named as the IosLight token table names them (`--v2-*`). Views use the
/// matching `Palette` colours; tests and contrast checks use these.
public enum Tokens {
    // Surface ladder: five opaque steps, the lightest is the highest. In light the ladder is a tint,
    // not white, so elevation reads as a lighter tint rather than a shadow.
    public static let bg = ColorToken(dark: 0x0A0B10, light: 0xE3E4EC)
    public static let panel = ColorToken(dark: 0x12131A, light: 0xEBECF3)
    public static let panel2 = ColorToken(dark: 0x191A22, light: 0xF4F4F9)
    public static let raised = ColorToken(dark: 0x21222C, light: 0xFAFAFD)
    public static let overlay = ColorToken(dark: 0x2A2C37, light: 0xFDFDFF)
    /// Hairline separators between rows (board 41 list rows).
    public static let separator = ColorToken(dark: 0x21222C, light: 0xD8D9E4)

    // Text roles; all four hold 4.5:1 on every surface (faint is not used on overlay in dark).
    // Increase Contrast lifts muted and faint to text-2.
    public static let text = ColorToken(dark: 0xE6E7ED, light: 0x14151C)
    public static let text2 = ColorToken(dark: 0xC9CAD1, light: 0x363846)
    public static let muted = ColorToken(dark: 0xA9AAB3, light: 0x50535F, darkHigh: 0xC9CAD1, lightHigh: 0x363846)
    public static let faint = ColorToken(dark: 0x90929A, light: 0x5F6272, darkHigh: 0xC9CAD1, lightHigh: 0x363846)

    /// Secondary button, field and radio ring; 3:1 on every surface.
    public static let controlEdge = ColorToken(dark: 0x757D8A, light: 0x737A8A, darkHigh: 0xA9AAB3, lightHigh: 0x50535F)

    // Action. Ultraviolet means action and nothing else.
    public static let accentSolid = ColorToken(0x5C58E8)
    public static let onAccent = ColorToken(0xFFFFFF)
    /// Links, Back, the active tab and the focus ring.
    public static let accentText = ColorToken(dark: 0x9BA1FF, light: 0x4540D0)
    public static let accentHover = ColorToken(dark: 0x6560EA, light: 0x4F4BDD)
    public static let accentPressed = ColorToken(dark: 0x4C48D4, light: 0x403CC0)

    // Status: a shape tone (3:1) and a text tone (4.5:1). Dark uses one tone for both.
    public static let workingShape = ColorToken(dark: 0x3FD0E0, light: 0x008CA7)
    public static let workingText = ColorToken(dark: 0x3FD0E0, light: 0x006E87)
    public static let warnShape = ColorToken(dark: 0xF2B544, light: 0xB57100)
    public static let warnText = ColorToken(dark: 0xF2B544, light: 0x935600)
    public static let okShape = ColorToken(dark: 0x7CC49A, light: 0x319154)
    public static let okText = ColorToken(dark: 0x7CC49A, light: 0x16733D)
    public static let badShape = ColorToken(dark: 0xE58A8A, light: 0xE04D4B)
    public static let badText = ColorToken(dark: 0xE58A8A, light: 0xB93334)
    public static let idleShape = ColorToken(dark: 0x9AA0B4, light: 0x737A8A)
    public static let idleText = ColorToken(dark: 0x9AA0B4, light: 0x5E6376)
    public static let proposalShape = ColorToken(dark: 0xCDB1FF, light: 0x9865E2)
    public static let proposalText = ColorToken(dark: 0xCDB1FF, light: 0x7B4BBB)
    /// Information: neutral in dark, blue in light.
    public static let infoText = ColorToken(dark: 0xC9CAD1, light: 0x1861C4)
    /// Bright cyan on light is a glow only (1.5:1), never a signal on its own.
    public static let workingGlow = ColorToken(0x3FD0E0, opacity: 0.6)

    // Destructive. The red fill appears only on a confirmation; the trigger is red text and ring.
    public static let dangerFill = ColorToken(0xC73A3A)
    public static let dangerText = ColorToken(dark: 0xF0A0A0, light: 0xB93334)

    // Selection, badges, segmented control, chips.
    public static let selectedBg = ColorToken(dark: 0x26264A, light: 0xDFDEF7)
    public static let badgeFill = ColorToken(dark: 0xF2B544, light: 0x9A5C08)
    public static let badgeInk = ColorToken(dark: 0x0A0B10, light: 0xFFFFFF)
    public static let segTrack = ColorToken(dark: 0x191A22, light: 0xD8D9E4)
    public static let segPill = ColorToken(dark: 0x3A3C4C, light: 0xFDFDFF)
    public static let segPillInk = ColorToken(dark: 0xFFFFFF, light: 0x14151C)
    /// Neutral 12% tint behind chips and monochrome status pills.
    public static let chipBg = ColorToken(dark: 0xC9CAD1, light: 0x555867, opacity: 0.12)

    // System chrome only (navigation and tab bars); content surfaces stay opaque.
    public static let navGlass = ColorToken(dark: 0x0A0B10, light: 0xE3E4EC, opacity: 0.72)
    public static let tabGlass = ColorToken(dark: 0x12131A, light: 0xEBECF3, opacity: 0.78)

    // Astronaut line art.
    public static let astroLine = ColorToken(dark: 0xE7E9EC, light: 0x454859)
    public static let astroKey = ColorToken(dark: 0x6B7380, light: 0x7C8294)
    /// The vendor mark on a visor is dark ink in both appearances, never white.
    public static let astroMarkInk = ColorToken(0x0A0B10)
}

/// The colours views draw with. Every member resolves against the system appearance.
///
/// Surfaces: `bg`, `panel`, `panel2`, `raised`, `overlay`. Text: `text`, `text2`, `muted`, `faint`.
/// Action: `accentSolid` (fills), `accentText` (links, tint), `onAccent`. Status colours live on
/// `SeatStatus` (`shapeColor`, `textColor`); vendor colours on `Vendor`; project hues on `ProjectHue`.
public enum Palette {
    public static let bg = Tokens.bg.color
    public static let panel = Tokens.panel.color
    public static let panel2 = Tokens.panel2.color
    public static let raised = Tokens.raised.color
    public static let overlay = Tokens.overlay.color
    public static let separator = Tokens.separator.color

    public static let text = Tokens.text.color
    public static let text2 = Tokens.text2.color
    public static let muted = Tokens.muted.color
    public static let faint = Tokens.faint.color
    public static let controlEdge = Tokens.controlEdge.color

    public static let accentSolid = Tokens.accentSolid.color
    public static let accentText = Tokens.accentText.color
    public static let accentHover = Tokens.accentHover.color
    public static let accentPressed = Tokens.accentPressed.color
    public static let onAccent = Tokens.onAccent.color

    public static let working = Tokens.workingShape.color
    public static let workingText = Tokens.workingText.color
    public static let warn = Tokens.warnShape.color
    public static let warnText = Tokens.warnText.color
    public static let ok = Tokens.okShape.color
    public static let okText = Tokens.okText.color
    public static let bad = Tokens.badShape.color
    public static let badText = Tokens.badText.color
    public static let idle = Tokens.idleShape.color
    public static let idleText = Tokens.idleText.color
    public static let proposal = Tokens.proposalShape.color
    public static let proposalText = Tokens.proposalText.color
    public static let infoText = Tokens.infoText.color

    public static let dangerFill = Tokens.dangerFill.color
    public static let dangerText = Tokens.dangerText.color
    public static let selectedBg = Tokens.selectedBg.color
    public static let badgeFill = Tokens.badgeFill.color
    public static let badgeInk = Tokens.badgeInk.color
    public static let chipBg = Tokens.chipBg.color

    // MARK: Compatibility names
    // The stage-palette names screens still use. Each now points at its Palette A role, so existing
    // screens pick up the new identity; new code should use the role names above.

    /// Compatibility: the backdrop, `bg`.
    public static let ground = bg
    /// Compatibility: the backdrop, `bg`.
    public static let stage = bg
    /// Compatibility: the backdrop, `bg`.
    public static let auroraGround = bg
    /// Compatibility: an inset well, `panel`.
    public static let ink = panel
    /// Compatibility: a raised control, `raised`.
    public static let raise = raised
    /// Compatibility: navigation chrome.
    public static let chrome = Tokens.navGlass.color
    /// Compatibility: a separator.
    public static let hairline = separator
    /// Compatibility: a separator.
    public static let line2 = separator
    /// Compatibility: a control edge.
    public static let line3 = controlEdge
    /// Compatibility: `muted`.
    public static let textDim = muted
    /// Compatibility: `faint`.
    public static let textFaint = faint
    /// Compatibility: action text and tint, `accentText`. The mint #3EF0C2 is retired.
    public static let accent = accentText
    /// Compatibility: a 14% accent tint.
    public static let accentSoft = Tokens.accentText.opacity(0.14).color
    /// Compatibility: label on a red confirmation fill.
    public static let onDown = onAccent
    /// Compatibility: a positive delta, `okText`.
    public static let up = okText
    /// Compatibility: a negative delta or failure, `badText`.
    public static let down = badText
    /// Compatibility: needs you, `warnText`.
    public static let amber = warnText
    /// Compatibility: live presence, `workingText`.
    public static let live = workingText
    /// Compatibility: neutral information, `infoText`.
    public static let window = infoText
    /// Compatibility: neutral information, `infoText`.
    public static let vwap = infoText
    /// Compatibility: project ring slots for the old link-group hues.
    public static let red = ProjectHue.color(slot: 0)
    public static let orange = ProjectHue.color(slot: 1)
    public static let yellow = ProjectHue.color(slot: 3)
    public static let green = ProjectHue.color(slot: 4)
    public static let blue = ProjectHue.color(slot: 8)
    public static let purple = ProjectHue.color(slot: 9)

    /// Compatibility: a stable hue for a name, now the project ring (`ProjectHue.color(for:)`).
    public static func hue(for name: String) -> Color { ProjectHue.color(for: name) }
}

public enum Space {
    public static let xs: CGFloat = 4
    public static let sm: CGFloat = 8
    public static let md: CGFloat = 12
    public static let lg: CGFloat = 16
    public static let xl: CGFloat = 24
}

/// Corner radii. Buttons are 8 (desktop style, never capsules); status pills 6; cards and grouped
/// lists 16; project tiles 9.
public enum Radius {
    public static let xs: CGFloat = 4
    public static let sm: CGFloat = 6
    public static let md: CGFloat = 8
    public static let tileMark: CGFloat = 9
    public static let lg: CGFloat = 12
    public static let card: CGFloat = 16
    public static let tile: CGFloat = 12
    public static let bubble: CGFloat = 18
    public static let tail: CGFloat = 6
    public static let button: CGFloat = 8
    public static let pill: CGFloat = 6
}

/// Minimum hit target for anything tappable.
public enum HitTarget {
    public static let minimum: CGFloat = 44
}

public enum Motion {
    /// cubic-bezier(0.2, 0.7, 0.3, 1), 220ms: row arrival and state changes.
    public static let ease = Animation.timingCurve(0.2, 0.7, 0.3, 1, duration: 0.22)
    public static let flash = Animation.easeOut(duration: 0.6)
}

/// Compatibility: the retired Aurora screen washes. Every stop is now the flat `bg`; state is shown
/// by `StatusGlyph`, never by tinting a whole screen.
public enum StateWash {
    public static func top(_ state: AuroraState) -> Color { Palette.bg }
    public static func middle(_ state: AuroraState) -> Color { Palette.bg }
    public static func stops(_ state: AuroraState) -> [Gradient.Stop] {
        [.init(color: Palette.bg, location: 0), .init(color: Palette.bg, location: 1)]
    }
}

/// Compatibility: the retired glass fills. Content surfaces are opaque (`AuroraSurface` draws
/// `panel2`); these keep old call sites compiling with Palette A colours.
public struct Glass: Sendable {
    public let fill: Color
    public let stroke: Color
    public static let panel = Glass(fill: Palette.panel2, stroke: .clear)
    public static let control = Glass(fill: Palette.raised, stroke: .clear)
    public static let selected = Glass(fill: Palette.selectedBg, stroke: .clear)
    /// Edge drawn on surfaces under Increase Contrast.
    public static let contrastStroke = Palette.controlEdge
    public static let operatorFill = Palette.raised
    public static let operatorStroke = Color.clear
    public static let waitingStroke = Palette.warn
    public static let waitingShadow = Color.clear
    public static let focusStroke = Palette.accentText
    public static let transparent = Color.clear
    public static let orbHighlight = Palette.text
}
