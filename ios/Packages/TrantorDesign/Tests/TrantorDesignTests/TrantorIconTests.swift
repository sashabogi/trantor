import SwiftUI
import UIKit
import XCTest
@testable import TrantorDesign

/// The outline icons: all of them draw inside the 24-unit box as strokes, never as filled shapes.
final class TrantorIconTests: XCTestCase {
    func testEveryIconIsItsDesktopGlyph() {
        XCTAssertEqual(TrantorIcon.allCases.map(\.rawValue),
                       ["now", "projects", "fleet", "activity", "board", "crew", "account", "settings", "expand", "back", "search",
                        "add", "send", "photo", "machines", "cost", "events", "messages", "filter", "close", "more", "check",
                        "square", "checkSquare", "warning", "message", "hold", "gate", "proposal"])
        XCTAssertEqual(TrantorIcon.allCases.map(\.lucideName),
                       ["inbox", "folder-open", "bot", "rss", "columns-3", "users", "circle-user", "settings", "maximize-2",
                        "chevron-left", "search", "plus", "arrow-up", "image", "server", "gauge", "rss", "messages-square",
                        "list-filter", "x", "ellipsis", "check", "square", "square-check", "triangle-alert", "message-square", "hand",
                        "shield-check", "file-plus"])
    }

    func testOutlinesStayInsideTheBoxWithTheirStroke() {
        for icon in TrantorIcon.allCases {
            let bounds = icon.outline.boundingRect
            XCTAssertFalse(bounds.isEmpty && bounds.width == 0 && bounds.height == 0, "\(icon) draws something")
            let inked = bounds.insetBy(dx: -TrantorIcon.strokeWidth / 2, dy: -TrantorIcon.strokeWidth / 2)
            XCTAssertTrue(TrantorIcon.box.insetBy(dx: -0.01, dy: -0.01).contains(inked), "\(icon) \(inked) stays in the box")
            XCTAssertGreaterThan(max(bounds.width, bounds.height), 11, "\(icon) fills the box like its neighbours")
        }
    }

    /// Outline only: the middle of each closed shape is empty, and the ink is a thin share of the box.
    func testImagesAreOutlinesNotFilledShapes() throws {
        for icon in TrantorIcon.allCases {
            let image = icon.image()
            XCTAssertEqual(image.size, CGSize(width: 24, height: 24), "\(icon)")
            XCTAssertEqual(image.renderingMode, .alwaysTemplate, "\(icon) takes the tint of its bar")
            let alpha = try alphas(image)
            let inked = Double(alpha.filter { $0 > 127 }.count) / Double(alpha.count)
            XCTAssertGreaterThan(inked, 0.02, "\(icon) is drawn")
            // The server glyph is two outlined boxes, the most ink any outline here carries.
            XCTAssertLessThan(inked, 0.40, "\(icon) is an outline, not a filled glyph")
        }
        // The hollow of the board, the photo frame and the account ring.
        for (icon, point) in [(TrantorIcon.board, CGPoint(x: 6, y: 12)), (.photo, CGPoint(x: 16, y: 7)),
                              (.account, CGPoint(x: 5, y: 12)), (.now, CGPoint(x: 12, y: 8)),
                              (.machines, CGPoint(x: 14, y: 6)), (.machines, CGPoint(x: 14, y: 18))] {
            let image = icon.image()
            let cg = try XCTUnwrap(image.cgImage)
            let alpha = try alphas(image)
            let scale = cg.width / 24
            XCTAssertLessThan(alpha[Int(point.y) * scale * cg.width + Int(point.x) * scale], 20, "\(icon) is hollow at \(point)")
        }
    }

    @MainActor func testImageAndShapeDraw() throws {
        let row = HStack(spacing: 8) {
            ForEach(TrantorIcon.allCases, id: \.self) { icon in
                VStack(spacing: 8) {
                    Image.trantor(icon)
                    TrantorIconShape(icon).frame(width: 32, height: 32)
                }
            }
        }
        .foregroundStyle(Palette.text).padding(12).background(Palette.bg).environment(\.colorScheme, .dark)
        let image = try render(row, scale: 3)
        XCTAssertGreaterThan(image.size.width, 13 * 24)
        guard let dir = ProcessInfo.processInfo.environment["CREW_RENDER_DIR"], let data = image.pngData() else { return }
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try data.write(to: URL(fileURLWithPath: dir).appendingPathComponent("icons.png"))
    }

    private func alphas(_ image: UIImage) throws -> [UInt8] {
        let cg = try XCTUnwrap(image.cgImage)
        var bytes = [UInt8](repeating: 0, count: cg.width * cg.height * 4)
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try XCTUnwrap(CGContext(data: &bytes, width: cg.width, height: cg.height, bitsPerComponent: 8,
                                              bytesPerRow: cg.width * 4, space: space,
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
        return stride(from: 3, to: bytes.count, by: 4).map { bytes[$0] }
    }
}
