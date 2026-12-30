import XCTest
@testable import TrantorCore

final class FleetMachineTests: XCTestCase {
    func testThreeReportedMachinesReplaceTheRosterIdentity() {
        let health = ["Kitchen-Mac", "linuxbox", "Garden-Mac-mini"].map {
            MachineHealth(machine: $0, cpuPct: 42, memUsed: 8, memTotal: 16, ts: 100_000)
        }
        let peers = [
            Peer(session: "codex-15:trantor", online: true, project: "trantor", kind: "agent", machine: "linuxbox"),
            Peer(session: "codex-17:trantor", online: true, project: "trantor", kind: "agent", machine: "linuxbox"),
            Peer(session: "Kitchen-Mac:trantor", online: true, project: "trantor", kind: "claude"),
            Peer(session: "identity", online: true, kind: "tool", machine: "sasha@mac")
        ]
        let rows = FleetMachine.rows(peers: peers, health: health)
        XCTAssertEqual(rows.map(\.machine), ["Garden-Mac-mini", "Kitchen-Mac", "linuxbox"])
        XCTAssertEqual(rows.map { $0.peers.count }, [0, 1, 2])
        XCTAssertEqual(rows.last?.projects, ["trantor"])
        XCTAssertEqual(rows.last?.health?.cpuPct, 42)
    }

    func testCaseVariantsJoinAndOfflineSeatsDoNotInflateCounts() {
        let peers = [
            Peer(session: "a", online: true, machine: "LINUXBOX"),
            Peer(session: "b", online: false, machine: "linuxbox"),
            Peer(session: "c", online: false, machine: "retired"),
            Peer(session: "tool", online: true, kind: "tool", machine: "linuxbox")
        ]
        let rows = FleetMachine.rows(peers: peers, health: [MachineHealth(machine: "linuxbox")])
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows.first?.machine, "linuxbox")
        XCTAssertEqual(rows.first?.peers.map(\.session), ["a"])
    }

    func testPeerOnlyMachineHasNoInventedLoadAndUnknownSessionIsNotAHost() {
        let peers = [Peer(session: "worker", online: true, machine: "server"),
                     Peer(session: "sasha@mac:trantor", online: true),
                     Peer(session: "unknown:trantor", online: true)]
        let rows = FleetMachine.rows(peers: peers, health: [])
        XCTAssertEqual(rows.map(\.machine), ["server"])
        XCTAssertNil(rows.first?.health)
    }

    func testHealthThresholdAgesOnTheClockAndUsesHubThreshold() throws {
        let response = try JSONDecoder().decode(MachinesHealthResponse.self, from: Data(#"{"staleAfterMs":60000,"machines":[{"machine":"mac","cpuPct":20,"ts":100000,"stale":false}]}"#.utf8))
        let row = try XCTUnwrap(FleetMachine.rows(peers: [], health: response.machines).first)
        XCTAssertEqual(row.health?.staleAfterMs, 60_000)
        XCTAssertFalse(row.isStale(now: Date(timeIntervalSince1970: 159)))
        XCTAssertTrue(row.isStale(now: Date(timeIntervalSince1970: 161)))
    }

    func testHeldLeaseSuppliesDesktopHostWithoutHeartbeat() throws {
        let project = try JSONDecoder().decode(Project.self, from: Data(#"{"project":"trantor","orchestratorLease":{"state":"held","machine":"Kitchen-Mac","session":"Kitchen-Mac:trantor","expiresAt":200000,"generation":1}}"#.utf8))
        let rows = FleetMachine.rows(peers: [], health: [], projects: [project], now: Date(timeIntervalSince1970: 100))
        XCTAssertEqual(rows.map(\.machine), ["Kitchen-Mac"])
        XCTAssertNil(rows.first?.health)
        XCTAssertTrue(FleetMachine.rows(peers: [], health: [], projects: [project], now: Date(timeIntervalSince1970: 201)).isEmpty)
    }
}
