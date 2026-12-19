import XCTest
import SwiftUI
import TrantorCore
import TrantorStore
@testable import Features

@MainActor
final class IOSLayoutTests: XCTestCase {
    func testProjectStateCombinesCurrentNeedsAndCardWork() {
        let waiting = ProjectRowState(counts: ["doing": 2, "testing": 1], needsYou: 4)
        XCTAssertEqual(waiting.text, "Needs you 4 · In progress 3")
        XCTAssertEqual(waiting.tone, .needsYou)
        XCTAssertEqual(ProjectRowState(counts: ["needsYou": 3], needsYou: 0).text, "Needs you 3")
        let active = ProjectRowState(counts: ["doing": 1], needsYou: 0, workingSeat: "codex-15")
        XCTAssertEqual(active.text, "Working · codex-15")
        XCTAssertEqual(active.tone, .working)
        XCTAssertEqual(ProjectRowState(counts: ["testing": 2], needsYou: 0).text, "In progress 2")
    }

    func testHistoryAndSeatPresenceDoNotInventCurrentWork() {
        let quiet = ProjectRowState(counts: ["done": 90, "failed": 2], needsYou: 0, workingSeat: "codex-15")
        XCTAssertEqual(quiet.text, "Quiet")
        XCTAssertEqual(quiet.tone, .idle)
    }

    func testNowSubtitleKeepsStaleOutOfNeedsYouCount() {
        XCTAssertEqual(NowPresentation.subtitle(current: 2, stale: 17), "2 need you · 17 stale")
        XCTAssertEqual(NowPresentation.subtitle(current: 0, stale: 3), "0 need you · 3 stale")
    }

    func testUsageRouteOpensFleetUsage() {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        model.selection = .cost
        XCTAssertEqual(model.destination, .fleet)
        XCTAssertEqual(model.fleetSegment, .cost)
    }

    func testCompactHeaderFitsPhoneAndAccessibilityWidths() {
        for width: CGFloat in [280, 390, 620] {
            for type in [DynamicTypeSize.large, .accessibility3] {
                let header = ProjectChatHeader(project: "A long project name", host: "mac",
                    waiting: 2, working: 3, crew: 9, contextFraction: nil, expanded: .constant(false),
                    usage: AnyView(Text("51% · F 78%").font(.system(size: 11, design: .monospaced))))
                let size = UIHostingController(rootView: header.environment(\.dynamicTypeSize, type))
                    .sizeThatFits(in: CGSize(width: width, height: 10_000))
                XCTAssertLessThanOrEqual(size.width, width + 1)
                if type == .large { XCTAssertLessThanOrEqual(size.height, 120) }
            }
        }
    }
}
