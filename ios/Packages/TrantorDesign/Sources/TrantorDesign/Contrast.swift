import Foundation

/// WCAG 2.x contrast, computed from sRGB relative luminance: the formula the IosLight token table
/// uses. Floors: 4.5 for text, 3 for shapes, edges and large glyphs.
public enum Contrast {
    public static let textFloor = 4.5
    public static let shapeFloor = 3.0

    /// Relative luminance of an opaque 0xRRGGBB colour.
    public static func luminance(_ hex: UInt32) -> Double {
        let channels = [16, 8, 0].map { Double((hex >> UInt32($0)) & 0xff) / 255 }
        let linear = channels.map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    }

    /// Contrast ratio of two opaque colours, from 1 to 21.
    public static func ratio(_ a: UInt32, _ b: UInt32) -> Double {
        let la = luminance(a), lb = luminance(b)
        return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
    }

    /// Contrast ratio of two tokens in one appearance.
    public static func ratio(_ a: ColorToken, _ b: ColorToken, dark: Bool, highContrast: Bool = false) -> Double {
        ratio(a.value(dark: dark, highContrast: highContrast), b.value(dark: dark, highContrast: highContrast))
    }
}
