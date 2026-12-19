import XCTest
import HubClient
import TrantorCore
@testable import TrantorStore

@MainActor
final class LiveUsageStoreTests: XCTestCase {
    func testRefreshDeduplicatesMachinesAndReplacesReadings() async {
        let hub = StubHub()
        let store = UsageStore(api: hub)
        hub.balancesData = [BalanceEntry(provider: "codex", windows: [BalanceWindow(name: "5h", usedPct: 10)])]
        await store.refreshMachines(Set(["mac", "mac", "server", ""]))
        XCTAssertEqual(hub.calls.filter { $0 == "balances" }.count, 2)
        XCTAssertEqual(Set(store.machineBalances.keys), Set(["mac", "server"]))
        hub.balancesData = [BalanceEntry(provider: "codex", windows: [BalanceWindow(name: "5h", usedPct: 20)])]
        await store.refreshMachines(["mac"])
        XCTAssertEqual(store.machineBalances["mac"]?.entries.first?.windows.first?.usedPct, 20)
        XCTAssertEqual(store.machineBalances["server"]?.entries.first?.windows.first?.usedPct, 10)
    }

    func testFailureKeepsLastReadingWithWarningAndRecoveryClearsWarning() async {
        let hub = StubHub()
        let store = UsageStore(api: hub)
        hub.balancesData = [BalanceEntry(provider: "claude", windows: [BalanceWindow(name: "7d", usedPct: 49)])]
        await store.refreshMachines(["mac"])
        hub.readError = .offline(op: nil)
        await store.refreshMachines(["mac"])
        XCTAssertEqual(store.machineBalances["mac"]?.entries.first?.windows.first?.usedPct, 49)
        XCTAssertNotNil(store.machineFailures["mac"])
        XCTAssertFalse(store.liveLoading)
        hub.readError = nil
        await store.refreshMachines(["mac"])
        XCTAssertNil(store.machineFailures["mac"])
    }
}
