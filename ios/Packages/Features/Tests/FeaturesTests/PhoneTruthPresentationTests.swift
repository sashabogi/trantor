import XCTest
import TrantorCore
import TrantorStore
@testable import Features

@MainActor
final class PhoneTruthPresentationTests: XCTestCase {
    func testProjectsUseCardsInsteadOfSeatFailuresOrWorkingStatus() async {
        let hub = StubHub()
        let quiet = Project(project: "demo", counts: ["done": 10])
        hub.projectsData = [quiet]
        hub.peersData = [Peer(session: "glm:demo", online: true, status: "working", health: "failed", project: "demo")]
        let model = AppModel(stub: hub, demo: true)
        await model.refreshAll()
        let summary = ConversationSummary(quiet, model: model)
        XCTAssertFalse(summary.failed)
        XCTAssertFalse(summary.working)
        XCTAssertEqual(summary.excerpt, "No conversation yet")
        XCTAssertTrue(ConversationSummary(Project(project: "demo", counts: ["failed": 1]), model: model).failed)
        XCTAssertTrue(ConversationSummary(Project(project: "demo", counts: ["testing": 1]), model: model).working)
    }

    func testPreviewRemovesBlockAndInlineMarkdown() {
        for (text, expected) in [
            ("## Why the 2D version feels slow", "Why the 2D version feels slow"),
            ("**Latest** [update](https://example.test)\nSecond line", "Latest update"),
            ("> Quoted `code`", "Quoted code"),
            ("- Install **complete**", "Install complete")
        ] {
            XCTAssertEqual(ProjectListLayout.plainText(text), expected)
        }
    }

    func testSeatCardNeverUsesReportedStatus() {
        var peer = Peer(session: "glm:demo", status: "active in demo", project: "demo")
        XCTAssertNil(FleetSeatList.cardLine(peer, cards: []))
        peer.currentCard = Card(id: 42, project: "demo", title: "Verify build", status: "testing", assignee: peer.session)
        XCTAssertEqual(FleetSeatList.cardLine(peer, cards: []), "#42 Verify build")
        XCTAssertEqual(ProjectCrewDisplay.seat(peer, cards: []).cardLine, "#42 Verify build")
    }
}
