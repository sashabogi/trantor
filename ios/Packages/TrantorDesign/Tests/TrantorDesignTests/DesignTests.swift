import SwiftUI
import UIKit
import XCTest
@testable import TrantorDesign

/// Palette A tokens, contrast pairs in both appearances, project hue and buttons.
final class DesignTests: XCTestCase {
    private let surfaces: [(String, ColorToken)] = [
        ("bg", Tokens.bg), ("panel", Tokens.panel), ("panel2", Tokens.panel2),
        ("raised", Tokens.raised), ("overlay", Tokens.overlay),
    ]

    func testBundledFontsRegister() {
        Fonts.register()
        for name in ["Geist-Regular", "Geist-SemiBold", "JetBrainsMono-Regular", "JetBrainsMono-Medium"] {
            XCTAssertNotNil(UIFont(name: name, size: 12), "\(name) did not register")
        }
    }

    // MARK: Token values from the IosLight token table

    func testTokenTableValues() {
        let table: [(ColorToken, UInt32, UInt32)] = [
            (Tokens.bg, 0x0A0B10, 0xE3E4EC), (Tokens.panel, 0x12131A, 0xEBECF3), (Tokens.panel2, 0x191A22, 0xF4F4F9),
            (Tokens.raised, 0x21222C, 0xFAFAFD), (Tokens.overlay, 0x2A2C37, 0xFDFDFF),
            (Tokens.text, 0xE6E7ED, 0x14151C), (Tokens.text2, 0xC9CAD1, 0x363846),
            (Tokens.muted, 0xA9AAB3, 0x50535F), (Tokens.faint, 0x90929A, 0x5F6272),
            (Tokens.controlEdge, 0x757D8A, 0x737A8A), (Tokens.accentSolid, 0x5C58E8, 0x5C58E8),
            (Tokens.accentText, 0x9BA1FF, 0x4540D0), (Tokens.accentPressed, 0x4C48D4, 0x403CC0),
            (Tokens.workingShape, 0x3FD0E0, 0x008CA7), (Tokens.workingText, 0x3FD0E0, 0x006E87),
            (Tokens.warnShape, 0xF2B544, 0xB57100), (Tokens.warnText, 0xF2B544, 0x935600),
            (Tokens.okShape, 0x7CC49A, 0x319154), (Tokens.okText, 0x7CC49A, 0x16733D),
            (Tokens.badShape, 0xE58A8A, 0xE04D4B), (Tokens.badText, 0xE58A8A, 0xB93334),
            (Tokens.idleShape, 0x9AA0B4, 0x737A8A), (Tokens.idleText, 0x9AA0B4, 0x5E6376),
            (Tokens.proposalShape, 0xCDB1FF, 0x9865E2), (Tokens.proposalText, 0xCDB1FF, 0x7B4BBB),
            (Tokens.dangerFill, 0xC73A3A, 0xC73A3A), (Tokens.dangerText, 0xF0A0A0, 0xB93334),
            (Tokens.badgeFill, 0xF2B544, 0x9A5C08), (Tokens.badgeInk, 0x0A0B10, 0xFFFFFF),
            (Tokens.astroLine, 0xE7E9EC, 0x454859), (Tokens.astroMarkInk, 0x0A0B10, 0x0A0B10),
        ]
        for (token, dark, light) in table {
            XCTAssertEqual(token.dark, dark)
            XCTAssertEqual(token.light, light)
        }
    }

    func testMintStagePaletteIsRetired() {
        let mint: UInt32 = 0x3EF0C2
        let tokens = [Tokens.accentText, Tokens.accentSolid, Tokens.accentHover, Tokens.accentPressed,
                      Tokens.workingShape, Tokens.workingText, Tokens.okShape, Tokens.okText] + ProjectHue.ring
        for token in tokens {
            XCTAssertNotEqual(token.dark, mint); XCTAssertNotEqual(token.light, mint)
        }
        XCTAssertEqual(resolved(Palette.accent, .dark), hexRGB(0x9BA1FF), "accent is ultraviolet text now")
    }

    func testColorsFollowTheSystemAppearance() {
        XCTAssertEqual(resolved(Palette.bg, .dark), hexRGB(0x0A0B10))
        XCTAssertEqual(resolved(Palette.bg, .light), hexRGB(0xE3E4EC))
        XCTAssertEqual(resolved(Palette.text, .light), hexRGB(0x14151C))
        XCTAssertEqual(resolved(SeatStatus.needsYou.textColor, .light), hexRGB(0x935600))
        XCTAssertEqual(resolved(SeatStatus.needsYou.shapeColor, .light), hexRGB(0xB57100))
    }

    func testIncreaseContrastLiftsSecondaryText() {
        let high = UITraitCollection { traits in
            traits.userInterfaceStyle = .dark
            traits.accessibilityContrast = .high
        }
        XCTAssertEqual(rgb(Tokens.faint.uiColor.resolvedColor(with: high)), hexRGB(0xC9CAD1))
        XCTAssertEqual(rgb(Tokens.muted.uiColor.resolvedColor(with: high)), hexRGB(0xC9CAD1))
        XCTAssertEqual(rgb(Tokens.text.uiColor.resolvedColor(with: high)), hexRGB(0xE6E7ED))
    }

    // MARK: Contrast pairs, both appearances (>= 4.5 text, >= 3 shapes)

    func testTextRolesOnEverySurface() {
        for dark in [true, false] {
            for high in [false, true] {
                for (role, token) in [("text", Tokens.text), ("text2", Tokens.text2), ("muted", Tokens.muted), ("faint", Tokens.faint)] {
                    for (name, surface) in surfaces {
                        // Board 46: faint is not used on overlay in dark.
                        if dark && !high && role == "faint" && name == "overlay" { continue }
                        assertPair(token, surface, dark: dark, high: high, floor: Contrast.textFloor, "\(role) on \(name)")
                    }
                }
            }
        }
    }

    func testStatusTonesOnEverySurface() {
        for dark in [true, false] {
            for status in SeatStatus.allCases {
                for (name, surface) in surfaces {
                    assertPair(status.textToken, surface, dark: dark, floor: Contrast.textFloor, "\(status) text on \(name)")
                    assertPair(status.shapeToken, surface, dark: dark, floor: Contrast.shapeFloor, "\(status) shape on \(name)")
                }
            }
        }
    }

    func testActionPairs() {
        for dark in [true, false] {
            for fill in [Tokens.accentSolid, Tokens.accentHover, Tokens.accentPressed, Tokens.dangerFill] {
                assertPair(Tokens.onAccent, fill, dark: dark, floor: Contrast.textFloor, "label on \(String(format: "%06X", fill.value(dark: dark)))")
            }
            assertPair(Tokens.badgeInk, Tokens.badgeFill, dark: dark, floor: Contrast.textFloor, "badge")
            assertPair(Tokens.text, Tokens.selectedBg, dark: dark, floor: Contrast.textFloor, "selected row text")
            assertPair(Tokens.segPillInk, Tokens.segPill, dark: dark, floor: Contrast.textFloor, "segment pill")
            for (name, surface) in surfaces {
                assertPair(Tokens.accentText, surface, dark: dark, floor: Contrast.textFloor, "accent text on \(name)")
                assertPair(Tokens.controlEdge, surface, dark: dark, floor: Contrast.shapeFloor, "control edge on \(name)")
                assertPair(Tokens.astroLine, surface, dark: dark, floor: Contrast.shapeFloor, "astronaut line on \(name)")
                if !dark { assertPair(Tokens.accentSolid, surface, dark: dark, floor: Contrast.shapeFloor, "primary fill edge on \(name)") }
            }
            assertPair(Tokens.dangerText, Tokens.raised, dark: dark, floor: Contrast.textFloor, "destructive text on raised")
            assertPair(Tokens.dangerText, Tokens.panel2, dark: dark, floor: Contrast.textFloor, "destructive text on card")
        }
    }

    func testVendorVisors() {
        for vendor in Vendor.known {
            for dark in [true, false] {
                assertPair(vendor.markInk, vendor.visor, dark: dark, floor: Contrast.textFloor, "\(vendor.label) ink on visor")
                for (name, surface) in surfaces.prefix(3) {
                    assertPair(vendor.visor, surface, dark: dark, floor: Contrast.shapeFloor, "\(vendor.label) visor on \(name)")
                }
            }
        }
        if let end = Vendor.codex.visorGradientEnd {
            for dark in [true, false] { assertPair(Tokens.astroMarkInk, end, dark: dark, floor: Contrast.textFloor, "codex stop 2") }
        } else {
            XCTFail("Codex visor is a gradient")
        }
    }

    func testProjectHueRing() {
        XCTAssertEqual(ProjectHue.ring.count, 12)
        XCTAssertEqual(ProjectHue.assignable, [1, 3, 4, 7, 8, 9, 10, 11])
        for (slot, token) in ProjectHue.ring.enumerated() {
            for (name, surface) in surfaces.prefix(4) {
                assertPair(token, surface, dark: false, floor: Contrast.textFloor, "hue \(slot) on \(name)")
                assertPair(token, surface, dark: true, floor: Contrast.shapeFloor, "hue \(slot) on \(name)")
            }
        }
    }

    // MARK: Project hue mapping (desktop shellProjectHue)

    func testProjectHueMatchesDesktop() {
        XCTAssertEqual(ProjectHue.slot(for: "trantor"), 10)
        // Expected slots computed with the desktop formula: h = (h * 31 + charCode) >>> 0 over the
        // assignable ring [1, 3, 4, 7, 8, 9, 10, 11].
        let expected: [(String, Int)] = [("example-project-e", Self.desktopSlot("example-project-e")), ("example-project-j", Self.desktopSlot("example-project-j")),
                                         ("docs-site", Self.desktopSlot("docs-site")), ("billing-api", Self.desktopSlot("billing-api"))]
        for (name, slot) in expected {
            XCTAssertEqual(ProjectHue.slot(for: name), slot, name)
            XCTAssertFalse(ProjectHue.reserved.contains(ProjectHue.slot(for: name)))
        }
        // Spot values worked by hand: "a" = 97, 97 % 8 = 1 -> slot 3; "ab" = 97*31+98 = 3105, % 8 = 1 -> slot 3.
        XCTAssertEqual(ProjectHue.slot(for: "a"), 3)
        XCTAssertEqual(ProjectHue.slot(for: "ab"), 3)
        XCTAssertEqual(ProjectHue.slot(for: "b"), 4) // 98 % 8 = 2 -> slot 4
    }

    /// Independent restatement of the desktop hash in Double arithmetic, as JS computes it.
    private static func desktopSlot(_ name: String) -> Int {
        var h: Double = 0
        for scalar in name.unicodeScalars {
            h = (h * 31 + Double(String(scalar).utf16.first!)).truncatingRemainder(dividingBy: 4_294_967_296)
        }
        return [1, 3, 4, 7, 8, 9, 10, 11][Int(h) % 8]
    }

    func testCompatibilityHueUsesTheRing() {
        XCTAssertEqual(resolved(Palette.hue(for: "trantor"), .dark), hexRGB(0xC588E0))
        XCTAssertEqual(resolved(Palette.hue(for: "trantor"), .light), hexRGB(0x884DA1))
    }

    // MARK: Buttons

    func testButtonHierarchy() {
        let prominent = TrantorButtonStyle.look(.prominent, pressed: false)
        XCTAssertEqual(prominent.fill, Tokens.accentSolid)
        XCTAssertEqual(prominent.label, Tokens.onAccent)
        XCTAssertEqual(TrantorButtonStyle.look(.prominent, pressed: true).fill, Tokens.accentPressed)
        XCTAssertEqual(TrantorButtonStyle.look(.prominent, pressed: true).ring, Tokens.accentText)
        XCTAssertEqual(TrantorButtonStyle.look(.bordered, pressed: false).ring, Tokens.controlEdge)
        XCTAssertNil(TrantorButtonStyle.look(.borderless, pressed: false).fill)
        let trigger = TrantorButtonStyle.look(.destructive, pressed: false)
        XCTAssertNil(trigger.fill, "red fill appears only on the confirmation")
        XCTAssertEqual(trigger.label, Tokens.dangerText)
        XCTAssertEqual(TrantorButtonStyle.look(.destructiveConfirm, pressed: false).fill, Tokens.dangerFill)
        XCTAssertEqual(Radius.button, 8)
        XCTAssertEqual(HitTarget.minimum, 44)
        XCTAssertEqual(ActionButtonStyle(.primary).kind, .prominent)
        XCTAssertEqual(ActionButtonStyle(.danger).kind, .destructive)
    }

    /// The prominent button renders an 8pt rounded rectangle, 44pt tall, in ultraviolet, in both appearances.
    @MainActor func testProminentButtonRendersDesktopShape() throws {
        for scheme in [ColorScheme.dark, .light] {
            let view = ZStack(alignment: .topLeading) {
                Palette.bg
                Button("Add seats") {}.buttonStyle(.trantor(.prominent, fullWidth: true)).frame(width: 200)
            }
            .frame(width: 200, height: 60, alignment: .topLeading)
            .environment(\.colorScheme, scheme)
            let image = try render(view, scale: 1)
            XCTAssertEqual(try pixel(image, x: 12, y: 22), hexRGB(0x5C58E8), accuracy: 0.01, "fill \(scheme)")
            // Inside an 8pt corner but outside a 22pt capsule corner: proves this is not a capsule.
            XCTAssertEqual(try pixel(image, x: 3, y: 6), hexRGB(0x5C58E8), accuracy: 0.03, "corner \(scheme)")
            // Below the 44pt hit height is backdrop.
            let bg: UInt32 = scheme == .dark ? 0x0A0B10 : 0xE3E4EC
            XCTAssertEqual(try pixel(image, x: 100, y: 50), hexRGB(bg), accuracy: 0.01, "height \(scheme)")
            XCTAssertEqual(try pixel(image, x: 100, y: 42), hexRGB(0x5C58E8), accuracy: 0.01, "44pt tall \(scheme)")
            XCTAssertEqual(try pixel(image, x: 100, y: 45), hexRGB(bg), accuracy: 0.01, "not taller than 44pt \(scheme)")
        }
    }

    // MARK: Helpers

    private func assertPair(_ fg: ColorToken, _ bg: ColorToken, dark: Bool, high: Bool = false, floor: Double, _ what: String,
                            file: StaticString = #filePath, line: UInt = #line) {
        let ratio = Contrast.ratio(fg, bg, dark: dark, highContrast: high)
        XCTAssertGreaterThanOrEqual(ratio, floor, "\(what) \(dark ? "dark" : "light")\(high ? " high" : ""): \(String(format: "%.2f", ratio)):1",
                                    file: file, line: line)
    }
}

// Shared rendering helpers for the package tests.

func hexRGB(_ hex: UInt32) -> [Double] { [16, 8, 0].map { Double((hex >> UInt32($0)) & 0xff) / 255 } }

func rgb(_ color: UIColor) -> [Double] {
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
    color.getRed(&r, green: &g, blue: &b, alpha: &a)
    return [r, g, b].map { (Double($0) * 255).rounded() / 255 }
}

func resolved(_ color: Color, _ scheme: ColorScheme) -> [Double] {
    let traits = UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
    return rgb(UIColor(color).resolvedColor(with: traits))
}

func XCTAssertEqual(_ a: [Double], _ b: [Double], accuracy: Double, _ message: String = "",
                    file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertEqual(a.count, b.count, message, file: file, line: line)
    for (x, y) in zip(a, b) { XCTAssertEqual(x, y, accuracy: accuracy, "\(message): \(a) vs \(b)", file: file, line: line) }
}

@MainActor func render<V: View>(_ view: V, scale: CGFloat) throws -> UIImage {
    let renderer = ImageRenderer(content: view)
    renderer.scale = scale
    return try XCTUnwrap(renderer.uiImage)
}

func pixel(_ image: UIImage, x: Int, y: Int) throws -> [Double] {
    let cg = try XCTUnwrap(image.cgImage)
    var bytes = [UInt8](repeating: 0, count: cg.width * cg.height * 4)
    let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
    let context = try XCTUnwrap(CGContext(data: &bytes, width: cg.width, height: cg.height,
                                          bitsPerComponent: 8, bytesPerRow: cg.width * 4, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    context.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
    let offset = (y * cg.width + x) * 4
    return (0..<3).map { Double(bytes[offset + $0]) / 255 }
}
