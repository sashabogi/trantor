import SwiftUI
import UIKit
import XCTest
@testable import TrantorDesign

/// The Aurora compatibility layer now draws Palette A: flat backdrop, opaque surfaces, no washes.
final class AuroraTests: XCTestCase {
    func testStandingStatePrecedence() {
        XCTAssertEqual(AuroraState(hasWaiting: false, hasFailed: false), .clear)
        XCTAssertEqual(AuroraState(hasWaiting: true, hasFailed: false), .waiting)
        XCTAssertEqual(AuroraState(hasWaiting: false, hasFailed: true), .failed)
        XCTAssertEqual(AuroraState(hasWaiting: true, hasFailed: true), .failed)
    }

    /// No full-screen state wash: every standing state draws the same flat backdrop, top to bottom.
    @MainActor func testBackgroundIsFlatForEveryState() throws {
        for scheme in [ColorScheme.dark, .light] {
            let expected = hexRGB(scheme == .dark ? 0x0A0B10 : 0xE3E4EC)
            for state in AuroraState.allCases {
                let view = AuroraBackground(state: state).frame(width: 120, height: 200).environment(\.colorScheme, scheme)
                let image = try render(view, scale: 1)
                for (x, y) in [(0, 0), (60, 90), (119, 199)] {
                    XCTAssertEqual(try pixel(image, x: x, y: y), expected, accuracy: 0.01, "\(state) \(scheme) at \(x),\(y)")
                }
            }
        }
    }

    /// Surfaces are opaque panel-2 in both appearances, with and without Reduce Transparency, and text
    /// on them holds 4.5:1.
    @MainActor func testSurfacesAreOpaqueAndReadable() throws {
        for scheme in [ColorScheme.dark, .light] {
            let dark = scheme == .dark
            for reduced in [false, true] {
                let view = ZStack {
                    Color.red
                    AuroraSurface(shape: Rectangle())
                    HStack { Spacer(); Rectangle().fill(Palette.text2).frame(width: 24) }
                }
                .frame(width: 200, height: 80)
                .environment(\.colorScheme, scheme)
                .environment(\.auroraReduceTransparency, reduced)
                let image = try render(view, scale: 1)
                let surface = try pixel(image, x: 8, y: 8)
                XCTAssertEqual(surface, hexRGB(Tokens.panel2.value(dark: dark)), accuracy: 0.01, "opaque \(scheme) reduced \(reduced)")
                let text = try pixel(image, x: 190, y: 40)
                XCTAssertEqual(text, hexRGB(Tokens.text2.value(dark: dark)), accuracy: 0.01)
                XCTAssertGreaterThanOrEqual(Contrast.ratio(Tokens.text2, Tokens.panel2, dark: dark), Contrast.textFloor)
            }
        }
    }

    func testWashStopsAreFlat() {
        for state in AuroraState.allCases {
            let stops = StateWash.stops(state)
            for scheme in [ColorScheme.dark, .light] {
                let colours = stops.map { resolved($0.color, scheme) }
                XCTAssertEqual(Set(colours.map { $0.map { Int($0 * 255) } }).count, 1, "\(state) \(scheme)")
            }
        }
    }
}
