import XCTest
@testable import TrantorCore

final class PhoneTruthTests: XCTestCase {
    func testExplicitNoCardDoesNotReviveAnOldBoardAssignment() throws {
        let data = Data(#"{"session":"glm:demo","project":"demo","currentCard":null}"#.utf8)
        let peer = try JSONDecoder().decode(Peer.self, from: data)
        let stale = Card(id: 42, project: "demo", status: "doing", assignee: "glm:demo")
        XCTAssertNil(peer.assignedCard(in: [stale]))
        let cached = try JSONDecoder().decode(Peer.self, from: JSONEncoder().encode(peer))
        XCTAssertNil(cached.assignedCard(in: [stale]))
    }

    func testGateStalenessSurvivesDecodingAndCacheRoundTrip() throws {
        let data = Data(#"{"id":9,"status":"open","stale":{"reason":"project paused"}}"#.utf8)
        let gate = try JSONDecoder().decode(VerifyGate.self, from: data)
        XCTAssertEqual(gate.status, "open")
        XCTAssertEqual(gate.stale?.reason, "project paused")
        XCTAssertEqual(try JSONDecoder().decode(VerifyGate.self, from: JSONEncoder().encode(gate)), gate)
        XCTAssertNil(try JSONDecoder().decode(VerifyGate.self, from: Data(#"{"id":1,"status":"open"}"#.utf8)).stale)
    }

    func testPeerReadsActualCardAndProviderFromHub() throws {
        let data = Data(#"{"session":"glm-2:demo","project":"demo","llm":"opencode","provider":"glm","status":"active in demo","currentCard":{"id":7,"project":"demo","assignee":"glm-2:demo","title":"Verify build","status":"testing"}}"#.utf8)
        let peer = try JSONDecoder().decode(Peer.self, from: data)
        XCTAssertEqual(peer.assignedCard(in: [])?.title, "Verify build")
        XCTAssertEqual(LiveUsageSeat(peer: peer, orchestrator: false).entry(in:
            BalancesResponse(entries: [BalanceEntry(provider: "zai", remainingPct: 68)]))?.remainingPct, 68)
        XCTAssertEqual(try JSONDecoder().decode(Peer.self, from: JSONEncoder().encode(peer)), peer)
    }

    func testCardFallbackRejectsStatusTextOtherProjectsAndClosedCards() {
        let peer = Peer(session: "glm:demo", status: "active in demo", project: "demo")
        XCTAssertNil(peer.assignedCard(in: []))
        let cards = [Card(id: 1, project: "other", status: "doing", assignee: peer.session),
                     Card(id: 2, project: "demo", status: "done", assignee: peer.session),
                     Card(id: 3, project: "demo", status: "testing", assignee: peer.session, updated: 30),
                     Card(id: 4, project: "demo", status: "doing", assignee: peer.session, updated: 20)]
        XCTAssertEqual(peer.assignedCard(in: cards)?.id, 3)
    }

    func testNumberedGLMSeatsUseTheSameMachineQuota() {
        let snapshot = BalancesResponse(entries: [BalanceEntry(provider: "zai", remainingPct: 68)])
        for name in ["glm", "glm-2"] {
            let peer = Peer(session: "\(name):demo", online: true, project: "demo", llm: name,
                            kind: "agent", machine: "linuxbox")
            let row = LiveUsageSeat.ordered(peers: [peer], projects: []).first
            XCTAssertEqual(row?.entry(in: snapshot)?.remainingPct, 68, name)
        }
    }

    func testSeatNameSuppliesProviderWhenLLMIsAbsent() {
        let peer = Peer(session: "glm-2:demo", online: true, project: "demo", kind: "agent", machine: "linuxbox")
        let row = LiveUsageSeat.ordered(peers: [peer], projects: []).first
        XCTAssertEqual(row?.entry(in: BalancesResponse(entries: [BalanceEntry(provider: "zai", remainingPct: 68)]))?.remainingPct, 68)
    }
}
