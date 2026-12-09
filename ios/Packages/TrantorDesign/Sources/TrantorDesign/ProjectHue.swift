import SwiftUI

/// The project hue ring: 12 slots, the same angles in both appearances (deeper in light, chroma capped).
/// Slots 0, 2, 5 and 6 sit near status colours and are reserved; projects are assigned the other
/// eight. The mapping is the desktop `shellProjectHue` (desktop/src/v2/shell/ProjectFrame.tsx), so a
/// project wears the same hue on the Mac and the phone: "trantor" is pinned to slot 10 (orchid), every
/// other name hashes `h = h * 31 + code unit` over its characters into the assignable slots.
///
/// A hue identifies a project only. It never replaces a selection cue or any status, and two projects
/// with the same hue are told apart by name and monogram (`ProjectTile`).
public enum ProjectHue {
    public static let ring: [ColorToken] = [
        ColorToken(dark: 0xEF7D88, light: 0xAC4150),
        ColorToken(dark: 0xEB8656, light: 0xA84913),
        ColorToken(dark: 0xD79628, light: 0x945700),
        ColorToken(dark: 0xB2A92A, light: 0x716700),
        ColorToken(dark: 0x7DB85A, light: 0x3B730A),
        ColorToken(dark: 0x2DC08E, light: 0x007549),
        ColorToken(dark: 0x00BFC0, light: 0x007174),
        ColorToken(dark: 0x00B6E6, light: 0x006C99),
        ColorToken(dark: 0x65A7FA, light: 0x2466B4),
        ColorToken(dark: 0x9C96F8, light: 0x6359B5),
        ColorToken(dark: 0xC588E0, light: 0x884DA1),
        ColorToken(dark: 0xE17EB9, light: 0xA0447E),
    ]
    public static let reserved: Set<Int> = [0, 2, 5, 6]
    /// The slots a project can be given, in ring order.
    public static let assignable: [Int] = ring.indices.filter { !reserved.contains($0) }
    /// Trantor's own slot.
    public static let trantorSlot = 10

    /// The ring slot for a project name.
    public static func slot(for project: String) -> Int {
        if project == "trantor" { return trantorSlot }
        var hash: UInt32 = 0
        // JS `for (const char of s) char.charCodeAt(0)`: the first UTF-16 unit of each code point.
        for scalar in project.unicodeScalars {
            let unit = UInt32(String(scalar).utf16.first ?? 0)
            hash = hash &* 31 &+ unit
        }
        return assignable[Int(hash % UInt32(assignable.count))]
    }

    public static func token(for project: String) -> ColorToken { ring[slot(for: project)] }
    public static func color(for project: String) -> Color { token(for: project).color }
    public static func color(slot: Int) -> Color { ring[((slot % ring.count) + ring.count) % ring.count].color }
}

/// The 3pt project band on a header edge. It sits in the content layer, never behind text.
public struct ProjectBand: View {
    let project: String
    public init(_ project: String) { self.project = project }
    public var body: some View {
        Rectangle().fill(ProjectHue.color(for: project)).frame(height: 3).accessibilityHidden(true)
    }
}

/// A 32pt project tile: the project monogram in its hue on a raised square with a hue ring. Decorative;
/// the row that holds it carries the name for VoiceOver.
public struct ProjectTile: View {
    let project: String
    let size: CGFloat
    public init(_ project: String, size: CGFloat = 32) { self.project = project; self.size = size }
    public var body: some View {
        let hue = ProjectHue.color(for: project)
        Text(Self.monogram(project))
            .font(.ui(size * 0.47, .bold))
            .foregroundStyle(hue)
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: Radius.tileMark, style: .continuous).fill(Palette.raised))
            .overlay(RoundedRectangle(cornerRadius: Radius.tileMark, style: .continuous).strokeBorder(hue, lineWidth: 1.5))
            .accessibilityHidden(true)
    }

    /// The first letter of a project, uppercased: "trantor" reads T, "docs-site" reads D.
    public static func monogram(_ project: String) -> String {
        project.first(where: { $0.isLetter || $0.isNumber }).map { String($0).uppercased() } ?? "?"
    }
}
