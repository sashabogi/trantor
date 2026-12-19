import XCTest
import HubClient
import TrantorCore
@testable import TrantorStore

@MainActor
final class PhoneTruthStoreTests: XCTestCase {
    func testStaleGatesAreVisibleSeparatelyAndReturnWhenHubClearsReason() async {
        let hub = StubHub()
        hub.gatesData = [VerifyGate(id: 1, project: "demo"),
                         VerifyGate(id: 2, project: "paused-demo", stale: GateStaleness(reason: "project paused")),
                         VerifyGate(id: 3, status: "verified", stale: GateStaleness(reason: "card closed"))]
        let store = DecisionsStore(api: hub)
        await store.refresh()
        XCTAssertEqual(store.items.map(\.id), ["gate-1"])
        XCTAssertEqual(store.pendingCount, 1)
        XCTAssertEqual(store.staleGates.map(\.id), [2])
        XCTAssertEqual(hub.gatesData[1].status, "open")
        hub.readError = .offline(op: nil)
        await store.refresh()
        XCTAssertEqual(store.staleGates.map(\.id), [2])
        hub.readError = nil
        hub.gatesData = [VerifyGate(id: 2, project: "paused-demo")]
        await store.refresh()
        XCTAssertEqual(store.items.map(\.id), ["gate-2"])
        XCTAssertTrue(store.staleGates.isEmpty)
        XCTAssertEqual(store.confirmedWriteCount, 0)
    }

    func testStaleGatesSurviveCacheWithoutEnteringNeedsYou() async throws {
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent(".phone-truth-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = StoreCache(directory: directory)
        let hub = StubHub()
        hub.gatesData = [VerifyGate(id: 1, stale: GateStaleness(reason: "no activity for 14 days"))]
        await DecisionsStore(api: hub, cache: cache).refresh()
        let restored = DecisionsStore(cache: cache)
        XCTAssertTrue(restored.items.isEmpty)
        XCTAssertEqual(restored.staleGates.map(\.id), [1])
        XCTAssertTrue(restored.freshness.isStale)
    }

    func testNumberedSeatsShareOneMachineRead() async {
        let hub = StubHub()
        hub.balancesData = [BalanceEntry(provider: "zai", remainingPct: 68)]
        let store = UsageStore(api: hub)
        let peers = ["glm", "glm-2"].map {
            Peer(session: "\($0):demo", online: true, project: "demo", llm: $0, kind: "agent", machine: "linuxbox")
        }
        await store.refreshMachines(Set(peers.map(\.machine)))
        XCTAssertEqual(hub.calls.filter { $0 == "balances" }.count, 1)
        let rows = LiveUsageSeat.ordered(peers: peers, projects: [])
        XCTAssertEqual(rows.compactMap { $0.entry(in: store.machineBalances[$0.peer.machine])?.remainingPct }, [68, 68])
        XCTAssertNil(store.machineBalances["studio-mac"])
    }
}
