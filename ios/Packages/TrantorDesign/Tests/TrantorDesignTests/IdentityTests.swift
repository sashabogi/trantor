import SwiftUI
import UIKit
import XCTest
@testable import TrantorDesign

/// Status glyph, vendor resolution, the astronaut and the mark parser.
final class IdentityTests: XCTestCase {
    func testStatusWordsAreExact() {
        let words = SeatStatus.allCases.map(\.word)
        XCTAssertEqual(words, ["Working", "Needs you", "Done", "Failed", "Idle", "Waiting", "Ready", "Offline"])
        XCTAssertEqual(SeatStatus.waiting.word(waitingFor: "Codex 8"), "Waiting for Codex 8")
        XCTAssertEqual(SeatStatus.working.word(waitingFor: "Codex 8"), "Working")
    }

    func testStatusColourRoles() {
        XCTAssertEqual(SeatStatus.working.shapeToken, Tokens.workingShape)
        XCTAssertEqual(SeatStatus.done.shapeToken, SeatStatus.ready.shapeToken, "Done and Ready share green; shape tells them apart")
        XCTAssertEqual(SeatStatus.idle.shapeToken, SeatStatus.offline.shapeToken, "Idle and Offline share grey; shape tells them apart")
        XCTAssertEqual(SeatStatus.waiting.textToken, Tokens.proposalText)
        let mono = StatusAppearance.resolve(.needsYou, differentiateWithoutColor: true)
        XCTAssertEqual(mono.shape, Tokens.text2)
        XCTAssertEqual(mono.text, Tokens.text2)
        XCTAssertEqual(mono.fill, Tokens.chipBg)
        let colour = StatusAppearance.resolve(.needsYou, differentiateWithoutColor: false)
        XCTAssertEqual(colour.fill, Tokens.warnShape.opacity(0.14))
    }

    /// Every status renders a distinct shape (no two states share a silhouette).
    @MainActor func testStatusShapesAreDistinct() throws {
        var seen: [SeatStatus: [Bool]] = [:]
        for status in SeatStatus.allCases {
            let view = StatusShape(status, color: .white).frame(width: 32, height: 32).background(Color.black)
            let image = try render(view, scale: 1)
            var mask: [Bool] = []
            for y in stride(from: 1, to: 32, by: 2) {
                for x in stride(from: 1, to: 32, by: 2) { mask.append(try pixel(image, x: x, y: y)[0] > 0.5) }
            }
            XCTAssertTrue(mask.contains(true), "\(status) draws something")
            for (other, otherMask) in seen { XCTAssertNotEqual(mask, otherMask, "\(status) and \(other) look the same") }
            seen[status] = mask
        }
    }

    /// The label VoiceOver reads is the word the glyph draws. The hosted accessibility tree is only
    /// built while an assistive technology runs, so the glyph's own label is checked, not the tree.
    @MainActor func testStatusGlyphReadsItsWord() throws {
        XCTAssertEqual(StatusGlyph(.waiting, waitingFor: "Codex 8").spokenWord, "Waiting for Codex 8")
        XCTAssertEqual(StatusGlyph(.waiting).spokenWord, SeatStatus.waiting.word)
        XCTAssertEqual(StatusGlyph(.working, form: .inline, waitingFor: "Codex 8").spokenWord, SeatStatus.working.word)
        for status in SeatStatus.allCases { XCTAssertFalse(StatusGlyph(status).spokenWord.isEmpty, "\(status)") }
    }

    // MARK: Vendor

    func testVendorFromSeat() {
        let cases: [(String, Vendor)] = [
            ("codex-8:trantor", .codex), ("claude-5:trantor", .claude), ("orchestrator", .claude),
            ("glm-5:trantor", .glm), ("zai", .glm), ("kimi-10:trantor", .kimi), ("moonshot", .kimi),
            ("deepseek:example-project-j", .deepseek), ("qwen-2", .qwen), ("MacBook-Example:trantor", .claude),
            ("helper", .helper), ("gemini-3:x", .other("gemini")),
        ]
        for (seat, vendor) in cases { XCTAssertEqual(Vendor(seat: seat), vendor, seat) }
        XCTAssertEqual(Vendor.other("gemini").monogram, "GE")
        XCTAssertEqual(Vendor.known.map(\.monogram), ["CL", "CX", "KM", "GL", "DS", "QW"])
        XCTAssertNil(Vendor.claude.visorGradientEnd)
        XCTAssertEqual(Vendor.claude.visor, ColorToken(dark: 0xD97757, light: 0xC46445))
    }

    // MARK: Mark parser

    func testSVGPathParsesEveryMark() {
        for vendor in Vendor.known {
            let data = vendor.mark!
            let bounds = data.paths.map(SVGPath.parse).reduce(CGRect.null) { $0.union($1.boundingRect) }
            XCTAssertFalse(bounds.isEmpty, vendor.label)
            // Each mark fills most of its viewBox and stays inside it.
            XCTAssertGreaterThan(bounds.width, data.viewBox.width * 0.6, vendor.label)
            XCTAssertTrue(data.viewBox.insetBy(dx: -0.5, dy: -0.5).contains(bounds), "\(vendor.label) \(bounds)")
        }
    }

    func testSVGPathCompactNumbersAndArcFlags() {
        // Relative moves with packed numbers, then an arc whose flags have no separators (Kimi mark).
        let path = SVGPath.parse("M21.846 0a1.923 1.923 0 110 3.846H20.15z")
        let box = path.boundingRect
        XCTAssertEqual(box.minY, 0, accuracy: 0.01)
        XCTAssertEqual(box.maxY, 3.846, accuracy: 0.01)
        XCTAssertEqual(box.maxX, 21.846 + 1.923, accuracy: 0.02, "the arc bulges right by its radius")
        let packed = SVGPath.parse("M0 0l4.72-2.647.08-.23")
        XCTAssertEqual(packed.boundingRect.maxX, 4.8, accuracy: 0.001)
        XCTAssertEqual(packed.boundingRect.minY, -2.877, accuracy: 0.001)
    }

    // MARK: Astronaut

    func testAstronautMotionRule() {
        XCTAssertTrue(SeatAstronaut.animates(focused: true, reduceMotion: false, lowPower: false, scenePhase: .active, calm: false))
        XCTAssertFalse(SeatAstronaut.animates(focused: false, reduceMotion: false, lowPower: false, scenePhase: .active, calm: false),
                       "list rows never animate")
        XCTAssertFalse(SeatAstronaut.animates(focused: true, reduceMotion: true, lowPower: false, scenePhase: .active, calm: false))
        XCTAssertFalse(SeatAstronaut.animates(focused: true, reduceMotion: false, lowPower: true, scenePhase: .active, calm: false))
        XCTAssertFalse(SeatAstronaut.animates(focused: true, reduceMotion: false, lowPower: false, scenePhase: .inactive, calm: false))
        XCTAssertFalse(SeatAstronaut.animates(focused: true, reduceMotion: false, lowPower: false, scenePhase: .background, calm: false))
        XCTAssertFalse(SeatAstronaut.animates(focused: true, reduceMotion: false, lowPower: false, scenePhase: .active, calm: true))
    }

    func testAstronautPosesAndLabel() {
        XCTAssertEqual(SeatAstronaut.pose(for: .working), .working)
        XCTAssertEqual(SeatAstronaut.pose(for: .needsYou), .needs)
        XCTAssertEqual(SeatAstronaut.pose(for: .done), .ready)
        XCTAssertEqual(SeatAstronaut.pose(for: .offline), .sleeping)
        XCTAssertEqual(SeatAstronaut(seat: "kimi-10:trantor", status: .needsYou, name: "Kimi 10").accessibilityText, "Kimi 10, Needs you")
        XCTAssertEqual(SeatAstronaut(vendor: .qwen, status: .idle).accessibilityText, "Qwen, Idle")
        XCTAssertEqual(SeatAstronaut.Size.allCases.map(\.points), [24, 32, 44, 64])
        let drawing = AstronautDrawing(size: .s44, pose: .working, vendor: .claude,
                                       colors: AstronautColors(surface: .black, line: .white, state: .white, key: .gray,
                                                               visor: .orange, visorEnd: nil, ink: .black), time: nil)
        XCTAssertEqual(drawing.litKeys(), [1, 4], "the still pose holds the board's lit keys")
    }

    /// The visor wears the vendor colour and the badge the status colour, in both appearances and at
    /// every size.
    @MainActor func testAstronautRendersVendorVisorAndStatusBadge() throws {
        for scheme in [ColorScheme.dark, .light] {
            let dark = scheme == .dark
            for vendor in Vendor.known where vendor != .codex {
                let view = SeatAstronaut(vendor: vendor, status: .needsYou, size: .s44, surface: Palette.panel2)
                    .padding(10).background(Palette.panel2).environment(\.colorScheme, scheme)
                let image = try render(view, scale: 4)
                // Visor interior left of the mark: (31, 38.5) in the 96-unit box, 44pt figure, 10pt inset, 4x.
                let vx = Int((10 + 31.0 / 96 * 44) * 4), vy = Int((10 + 38.5 / 96 * 44) * 4)
                XCTAssertEqual(try pixel(image, x: vx, y: vy), hexRGB(vendor.visor.value(dark: dark)), accuracy: 0.02,
                               "\(vendor.label) visor \(scheme)")
                // A point in the needs-you triangle body clear of its ink: (5.5, 11.5) in the 16-unit shape,
                // which is drawn at 78% of the badge, centred.
                let badge = SeatAstronaut.badgeFrame(.s44)
                let side = badge.width * 0.78
                let bx = Int((10 + badge.minX + (badge.width - side) / 2 + 5.5 / 16 * side) * 4)
                let by = Int((10 + badge.minY + (badge.height - side) / 2 + 11.5 / 16 * side) * 4)
                XCTAssertEqual(try pixel(image, x: bx, y: by), hexRGB(Tokens.warnShape.value(dark: dark)), accuracy: 0.03,
                               "\(vendor.label) badge \(scheme)")
            }
        }
    }

    @MainActor func testAstronautDrawsAtEverySize() throws {
        for size in SeatAstronaut.Size.allCases {
            let view = SeatAstronaut(vendor: .codex, status: .working, size: size).environment(\.colorScheme, .dark)
            let image = try render(view, scale: 2)
            XCTAssertEqual(image.size.width, size.points, accuracy: 0.5, "\(size)")
            var lit = 0
            let cg = try XCTUnwrap(image.cgImage)
            for y in stride(from: 0, to: cg.height, by: 2) {
                for x in stride(from: 0, to: cg.width, by: 2) where try pixel(image, x: x, y: y).reduce(0, +) > 1.5 { lit += 1 }
            }
            XCTAssertGreaterThan(lit, 4, "\(size) draws line art")
        }
    }

    // MARK: Project tile

    func testProjectTileMonogram() {
        XCTAssertEqual(ProjectTile.monogram("trantor"), "T")
        XCTAssertEqual(ProjectTile.monogram("docs-site"), "D")
        XCTAssertEqual(ProjectTile.monogram("-"), "?")
    }
}
