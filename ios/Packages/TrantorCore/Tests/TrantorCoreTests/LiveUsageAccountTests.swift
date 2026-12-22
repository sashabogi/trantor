import XCTest
@testable import TrantorCore

final class LiveUsageAccountTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 100)

    private func accounts(_ peers: [Peer], entries: [BalanceEntry], ts: Double = 99_000) -> [LiveUsageAccount] {
        LiveUsageAccount.grouped(seats: LiveUsageSeat.ordered(peers: peers, projects: [], now: now),
                                 snapshots: ["mac": BalancesResponse(ts: ts, entries: entries)])
    }

    func testAccountsDeduplicateSeatsAcrossProjectsButKeepMachinesSeparate() {
        let peers = [Peer(session: "glm-2:a", online: true, project: "a", llm: "zai", kind: "agent", machine: "mac"),
                     Peer(session: "glm-2:b", online: true, project: "b", llm: "glm", kind: "agent", machine: "mac"),
                     Peer(session: "glm:a", online: true, project: "a", llm: "z.ai", kind: "agent", machine: "mac"),
                     Peer(session: "glm:c", online: true, project: "c", llm: "glm", kind: "agent", machine: "server")]
        let rows = accounts(peers, entries: [BalanceEntry(provider: "zai-coding-plan", remainingPct: 68)])
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows[0].seatNames, ["glm", "glm-2"])
        XCTAssertEqual(rows[0].seats.count, 3)
        XCTAssertEqual(rows[0].usedPercent(now: now), 32)
        // #17400/#17410: the hub-hosted seat has no snapshot of its own but shares the Z.ai account.
        XCTAssertEqual(rows[1].usedPercent(now: now), 32)
        XCTAssertEqual(accounts([Peer(session: "glm:d", online: true, project: "d", llm: "glm", kind: "agent")],
                                entries: [BalanceEntry(provider: "zai", remainingPct: 68)]).first?.usedPercent(now: now), 32)
        XCTAssertEqual(rows.map(\.id), accounts(peers.reversed(), entries: []).map(\.id))
    }

    func testWeeklyPillUsesFableAndKeepsAllWindowsOnAccount() throws {
        let rows = accounts([Peer(session: "claude:x", online: true, llm: "claude", kind: "agent", machine: "mac")],
                            entries: [BalanceEntry(provider: "claude", windows: [
                                BalanceWindow(name: "5h", usedPct: 20, resetsAt: 200_000),
                                BalanceWindow(name: "7d", usedPct: 51, resetsAt: 900_000),
                                BalanceWindow(name: "Fable", usedPct: 78, resetsAt: 900_000)])])
        let row = try XCTUnwrap(rows.first)
        XCTAssertEqual(row.pill(now: now), "51% · snapshot 1s ago · F 78% · snapshot 1s ago")
        XCTAssertEqual(row.entry?.windows.count, 3)
        XCTAssertNil(row.staleSuffix(now: now))
        XCTAssertEqual(row.pill(now: Date(timeIntervalSince1970: 1000)), "Usage —")
        XCTAssertEqual(row.staleSuffix(now: Date(timeIntervalSince1970: 1000)), "awaiting update")
    }

    func testStaleFableMarksAccountWithoutPerSeatAge() throws {
        let row = try XCTUnwrap(accounts([Peer(session: "claude:x", online: true, llm: "claude", kind: "agent", machine: "mac")],
            entries: [BalanceEntry(provider: "claude", windows: [
                BalanceWindow(name: "7d", usedPct: 51), BalanceWindow(name: "Fable", usedPct: 78, ageMs: 2_100_000, stale: true)])]).first)
        XCTAssertEqual(row.staleSuffix(now: now), "stale · 35m old")
    }

    func testEachFigureKeepsItsObservationAge() throws {
        let row = try XCTUnwrap(accounts([Peer(session: "claude:x", online: true, llm: "claude", kind: "agent", machine: "mac")],
            entries: [BalanceEntry(provider: "claude", windows: [
                BalanceWindow(name: "7d", usedPct: 49, observedAt: 98_000),
                BalanceWindow(name: "Fable", usedPct: 40, ageMs: 2_100_000, stale: true)])]).first)
        XCTAssertEqual(row.ageLabel(window: row.mainWindow(now: now), now: now), "2s ago")
        XCTAssertEqual(row.ageLabel(window: row.entry?.windows.last, now: now), "35m ago · stale")
        XCTAssertEqual(row.pill(now: now), "49% · 2s ago · F 40% · 35m ago · stale")
        XCTAssertFalse(row.pillIsStale(now: now))
        XCTAssertEqual(row.ageLabel(window: row.mainWindow(now: now), now: now.addingTimeInterval(120)), "2m ago")
    }

    func testExpiredWeeklyDoesNotHideFreshSessionInHeader() throws {
        let row = try XCTUnwrap(accounts([Peer(session: "claude:x", online: true, llm: "claude", kind: "agent", machine: "mac")],
            entries: [BalanceEntry(provider: "claude", windows: [
                BalanceWindow(name: "7d", usedPct: 99, resetsAt: 90_000, stale: true),
                BalanceWindow(name: "5h", usedPct: 12, resetsAt: 200_000, observedAt: 99_000)])]).first)
        XCTAssertEqual(row.mainWindow(now: now)?.name, "5h")
        XCTAssertEqual(row.pill(now: now), "12% · 1s ago")
        XCTAssertFalse(row.pillIsStale(now: now))
        XCTAssertEqual(row.pill(now: now.addingTimeInterval(200)), "Usage —")
    }

    func testUnknownAgeIsExplicitAndFreshWindowOverridesOldSnapshot() throws {
        let peer = Peer(session: "claude:x", online: true, llm: "claude", kind: "agent", machine: "mac")
        let unknown = try XCTUnwrap(accounts([peer], entries: [BalanceEntry(provider: "claude", remainingPct: 50)], ts: 0).first)
        XCTAssertEqual(unknown.ageLabel(now: now), "age unknown")
        let row = try XCTUnwrap(accounts([peer], entries: [BalanceEntry(provider: "claude", windows: [
            BalanceWindow(name: "7d", usedPct: 49, observedAt: 98_000, stale: true)])], ts: 1).first)
        XCTAssertEqual(row.ageLabel(window: row.mainWindow(now: now), now: now), "2s ago")
        XCTAssertFalse(row.pillIsStale(now: now))
    }

    func testMissingFailedAndPrepaidAccountsDoNotInventUsagePercent() throws {
        let peer = Peer(session: "codex-15:x", online: true, llm: "codex", kind: "agent", machine: "mac")
        for entries in [[], [BalanceEntry(provider: "codex", ok: false, remainingPct: 99)],
                        [BalanceEntry(provider: "codex", remaining: 2, low: true)]] {
            let row = try XCTUnwrap(accounts([peer], entries: entries).first)
            XCTAssertNil(row.usedPercent(now: now))
            XCTAssertEqual(row.pill(now: now), "Usage —")
        }
        let low = try XCTUnwrap(accounts([peer], entries: [BalanceEntry(provider: "codex", remainingPct: 2, low: true)]).first)
        XCTAssertEqual(low.usedPercent(now: now), 98)
        XCTAssertEqual(low.entry?.remainingPct, 2)
    }
}
