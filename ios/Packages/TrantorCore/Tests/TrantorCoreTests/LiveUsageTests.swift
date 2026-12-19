import XCTest
@testable import TrantorCore

final class LiveUsageTests: XCTestCase {
    func testOAuthResetStringsAreDecodedLikeTheDesktop() throws {
        let data = Data(#"{"name":"7d","usedPct":49,"resetsAt":"2027-01-15T00:00:00Z"}"#.utf8)
        let window = try JSONDecoder().decode(BalanceWindow.self, from: data)
        XCTAssertEqual(window.resetsAt, 1_799_971_200_000)
    }

    private let now = Date(timeIntervalSince1970: 100)

    private func project(expiry: Int = 200_000) throws -> Project {
        try JSONDecoder().decode(Project.self, from: Data("""
        {"project":"trantor","agents":[{"session":"owner:trantor","llm":"claude"}],
         "orchestratorLease":{"state":"held","session":"owner:trantor","machine":"mac",
          "generation":1,"expiresAt":\(expiry)}}
        """.utf8))
    }

    func testOrchestratorFirstLiveSeatsOnlyAndStableOrder() throws {
        let peers = [
            Peer(session: "z:trantor", online: true, project: "trantor", llm: "codex", kind: "agent", machine: "server"),
            Peer(session: "offline", project: "trantor", kind: "agent"),
            Peer(session: "owner:trantor", online: true, project: "trantor", llm: "claude", kind: "agent"),
            Peer(session: "human", online: true, project: "trantor", kind: "human"),
            Peer(session: "a:trantor", online: true, project: "trantor", kind: "agent"),
            Peer(session: "other", online: true, project: "other", kind: "agent")
        ]
        let rows = LiveUsageSeat.ordered(peers: peers, projects: [try project()], project: "trantor", now: now)
        XCTAssertEqual(rows.map(\.peer.session), ["owner:trantor", "a:trantor", "z:trantor"])
        XCTAssertEqual(rows.map(\.orchestrator), [true, false, false])
        XCTAssertEqual(rows.first?.peer.machine, "mac")
        XCTAssertEqual(rows, LiveUsageSeat.ordered(peers: peers.reversed(), projects: [try project()], project: "trantor", now: now))
    }

    func testLeaseWithoutPeerUsesReportedProviderAndExpiredLeaseIsNotCurrent() throws {
        let rows = LiveUsageSeat.ordered(peers: [], projects: [try project()], now: now)
        XCTAssertEqual(rows.first?.peer.llm, "claude")
        XCTAssertEqual(rows.first?.peer.machine, "mac")
        XCTAssertTrue(LiveUsageSeat.ordered(peers: [], projects: [try project(expiry: 99_000)], now: now).isEmpty)
    }

    func testMachineSnapshotWindowsKeepPercentResetAndIndependentFableAge() throws {
        let snapshot = try JSONDecoder().decode(BalancesResponse.self, from: Data(#"{"ts":100000,"entries":[{"provider":"claude","kind":"windows","windows":[{"name":"5h","usedPct":21,"resetsAt":150000,"observedAt":99000,"ageMs":1000},{"name":"7d","usedPct":49,"resetsAt":600000,"observedAt":98000},{"name":"Fable","usedPct":40,"resetsAt":600000,"observedAt":1,"ageMs":2100000,"stale":true}]}]}"#.utf8))
        let row = try XCTUnwrap(LiveUsageSeat.ordered(peers: [], projects: [try project()], now: now).first)
        let entry = try XCTUnwrap(row.entry(in: snapshot))
        XCTAssertEqual(entry.windows.map(\.usedPct), [21, 49, 40])
        XCTAssertEqual(entry.windows.map(\.resetsAt), [150000, 600000, 600000])
        XCTAssertEqual(entry.windows.last?.observedAt, 1)
        XCTAssertEqual(entry.windows.last?.ageMs, 2100000)
        XCTAssertEqual(entry.windows.last?.stale, true)
        XCTAssertNil(row.entry(in: BalancesResponse(entries: [BalanceEntry(provider: "codex")])))
        XCTAssertNil(row.entry(in: nil))
    }

    func testProviderAliasesShareOnlyTheirReportedQuota() throws {
        let peers = [Peer(session: "kimi-1", online: true, llm: "kimi", kind: "agent", machine: "server"),
                     Peer(session: "unknown", online: true, kind: "agent", machine: "server")]
        let rows = LiveUsageSeat.ordered(peers: peers, projects: [], now: now)
        let snapshot = BalancesResponse(entries: [BalanceEntry(provider: "moonshot", remainingPct: 25)])
        XCTAssertEqual(rows.first?.entry(in: snapshot)?.remainingPct, 25)
        XCTAssertNil(rows.last?.entry(in: snapshot))
    }
}
