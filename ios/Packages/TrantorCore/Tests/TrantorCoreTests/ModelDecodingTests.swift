import XCTest
@testable import TrantorCore

final class ModelDecodingTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    func testHealthDecodesThePublicUrlWhenPresent() throws {
        let withUrl = try decode(HealthInfo.self, #"{"ok":true,"authMode":"enforce","peers":3,"messages":9,"publicUrl":"https://hub.example"}"#)
        XCTAssertTrue(withUrl.ok)
        XCTAssertEqual(withUrl.publicUrl, "https://hub.example")
        // Hubs before RELAY_PUBLIC_URL have no such field; an empty one means "no public address".
        XCTAssertNil(try decode(HealthInfo.self, #"{"ok":true,"authMode":"enforce"}"#).publicUrl)
        XCTAssertNil(try decode(HealthInfo.self, #"{"ok":true,"publicUrl":""}"#).publicUrl)
    }

    func testProjectsResponseFromHubShape() throws {
        let json = #"""
        {"projects":[{"project":"trantor","brief":"the bus","agents":[
          {"session":"claude:trantor","online":true,"status":"working","health":"ok","llm":"claude","model":"opus","hookVersion":"0.18.109","staleHooks":false}],
         "tasks":{"todo":2,"doing":1,"testing":0,"failed":1,"done":40,"blocked":3},
         "doingTitles":["ios scaffold"],"lastActivity":1760000000000,"idle":false,"phase":"building: ios scaffold","newField":{"x":1}}]}
        """#
        let r = try decode(ProjectsResponse.self, json)
        XCTAssertEqual(r.projects.count, 1)
        let p = r.projects[0]
        XCTAssertEqual(p.id, "trantor")
        XCTAssertEqual(p.counts["done"], 40)
        XCTAssertEqual(p.agents.first?.model, "opus")
        XCTAssertEqual(p.openDecisionsHint, 4)
    }

    func testSlimCardAndFullCard() throws {
        let slim = try decode(TasksResponse.self, #"{"tasks":[{"id":12079,"project":"trantor","title":"ios","status":"doing","assignee":"claude:trantor","difficulty":"hard","logCount":7}],"fields":"slim"}"#)
        XCTAssertEqual(slim.tasks[0].logCount, 7)
        XCTAssertTrue(slim.tasks[0].log.isEmpty)

        let full = try decode(Card.self, #"""
        {"id":5,"title":"t","status":"testing","drill":"open the app","checklist":[{"text":"a","done":true},"junk",{"text":"b"}],
         "log":[{"ts":1,"by":"me","text":"started"},{"ts":"2","by":"you","text":"ok"}]}
        """#)
        XCTAssertEqual(full.checklist.count, 2)
        XCTAssertTrue(full.checklist[0].done)
        XCTAssertFalse(full.checklist[1].done)
        XCTAssertEqual(full.log.count, 2)
        XCTAssertEqual(full.log[1].ts, 2)
        XCTAssertEqual(full.logCount, 2)
        XCTAssertEqual(full.project, "")
    }

    func testEventIsFlatAndKeepsPayload() throws {
        let e = try decode(HubEvent.self, #"{"id":9,"ts":1760000000000,"type":"verify.gate.opened","project":"trantor","by":"codex","gateId":3,"claim":"signing matches","taskId":"41"}"#)
        XCTAssertEqual(e.id, 9)
        XCTAssertEqual(e.type, "verify.gate.opened")
        XCTAssertEqual(e.payload["gateId"]?.intValue, 3)
        XCTAssertEqual(e.summary, "signing matches")
        XCTAssertNil(e.taskId, "string taskId is not coerced; the row still decodes")
    }

    func testEventsResponseSkipsBadRows() throws {
        let r = try decode(EventsResponse.self, #"{"events":[{"id":1,"type":"a"},17,{"id":2,"type":"b"}],"cursor":2,"latest":5}"#)
        XCTAssertEqual(r.events.map(\.id), [1, 2])
        XCTAssertEqual(r.latest, 5)
    }

    func testHoldsProposalsGates() throws {
        let h = try decode(HoldsResponse.self, #"{"holds":[{"id":4,"project":"trantor","file":"hub.mjs","session":"kimi","other":"codex","status":"pending","ts":1}]}"#)
        XCTAssertTrue(h.holds[0].isPending)
        XCTAssertEqual(h.holds[0].other, "codex")

        let p = try decode(ProposalsResponse.self, #"{"proposals":[{"id":2,"session":"glm","project":"trantor","scope":"reap orphans","condition":"idle 1h","exclusions":"live seats","key":"patrol.reap","status":"pending","ts":9,"decidedTs":0,"decidedBy":"","note":""}],"pendingCount":1}"#)
        XCTAssertEqual(p.proposals[0].key, "patrol.reap")
        XCTAssertEqual(p.pendingCount, 1)

        let g = try decode(GatesResponse.self, #"{"gates":[{"id":1,"project":"trantor","claim":"c","why":"w","howToVerify":"run it","status":"open","by":"x","ts":3}]}"#)
        XCTAssertEqual(g.gates[0].howToVerify, "run it")
    }

    func testPeersAndBalances() throws {
        let peers = try decode(PeersResponse.self, #"{"hubVersion":"0.18.109","authMode":"enforce","peers":[{"session":"claude:trantor","lastSeen":5,"online":true,"status":"idle","health":"ok","project":"trantor","phase":"","phaseSince":0,"pubkey":"ab","identity":null,"authWarning":"","kind":"claude","llm":"claude","model":"opus","hookVersion":"x","staleHooks":false}]}"#)
        XCTAssertEqual(peers.peers[0].kind, "claude")
        XCTAssertEqual(peers.hubVersion, "0.18.109")
        XCTAssertEqual(peers.peers[0].machine, "", "A hub that sends no machine leaves the label empty")
        let seat = try decode(Peer.self, #"{"session":"codex-8:trantor","machine":"remotehost"}"#)
        XCTAssertEqual(seat.machine, "remotehost")

        let b = try decode(BalancesResponse.self, #"{"ts":1,"by":"mac","thresholds":{"USD":5},"entries":[{"provider":"deepseek","label":"DeepSeek","ok":true,"remaining":3.2,"currency":"USD","low":true},{"provider":"glm","kind":"subscription","plan":"max","ok":true,"remaining":null,"low":false}],"lowCount":1,"stale":false}"#)
        XCTAssertEqual(b.entries.count, 2)
        XCTAssertEqual(b.entries[0].remaining, 3.2)
        XCTAssertNil(b.entries[1].remaining)
        XCTAssertEqual(b.lowCount, 1)
    }

    func testInboxAndBusMessage() throws {
        let r = try decode(InboxResponse.self, #"{"messages":[{"id":10,"ts":1,"from":"codex","to":"ios-iphone","text":"approve?","project":"trantor","re":0,"kind":"ask"}],"cursor":10}"#)
        XCTAssertTrue(r.messages[0].isAsk)
        XCTAssertEqual(r.cursor, 10)
    }

    func testEnrollAndOverseer() throws {
        let e = try decode(EnrollResult.self, #"{"ok":true,"identity":{"name":"ios-iphone","kind":"human","pubkey":"ab"},"scopes":[{"project":"*","role":"owner"}]}"#)
        XCTAssertEqual(e.name, "ios-iphone")
        XCTAssertEqual(e.scopes.first?.role, "owner")
        let o = try decode(OverseerStatus.self, #"{"engine":true,"dutySession":"claude:trantor-duty","watching":{"sessions":3},"warnings":[{"file":"a.mjs","since":0}],"standing":1}"#)
        XCTAssertEqual(o.warnings.count, 1)
        XCTAssertEqual(o.standing, 1)
    }

    func testEmptyObjectsDecodeToDefaults() throws {
        XCTAssertEqual(try decode(Hold.self, "{}").id, 0)
        XCTAssertEqual(try decode(Peer.self, "{}").session, "")
        XCTAssertEqual(try decode(OpOutcome.self, "{}").isUnknown, true)
        XCTAssertEqual(try decode(OpOutcome.self, #"{"status":"rejected","code":409,"body":{}}"#).code, 409)
    }

    func testJSONValueRoundTrip() throws {
        let v = try decode(JSONValue.self, #"{"a":[1,"x",null,true],"b":{"c":2.5}}"#)
        let data = try JSONEncoder().encode(v)
        XCTAssertEqual(try JSONDecoder().decode(JSONValue.self, from: data), v)
        XCTAssertEqual(v["b"]?["c"]?.doubleValue, 2.5)
    }

    func testMachineHealthKeepsMissingValuesNil() throws {
        let json = #"{"machines":[{"machine":"studio","cpuPct":42,"memUsed":27917287424,"memTotal":34359738368,"ts":1800000000000,"stale":false},{"machine":"attic","cpuPct":"n/a","stale":true},{"cpuPct":3},"junk"],"staleAfterMs":90000}"#
        let response = try JSONDecoder().decode(MachinesHealthResponse.self, from: Data(json.utf8))
        XCTAssertEqual(response.machines.map(\.machine), ["studio", "attic"], "A row with no machine name is dropped")
        XCTAssertEqual(response.machines[0].cpuPct, 42)
        XCTAssertEqual(response.machines[0].memTotal, 34_359_738_368)
        XCTAssertEqual(response.machines[0].ts, 1_800_000_000_000)
        XCTAssertFalse(response.machines[0].stale)
        XCTAssertNil(response.machines[1].cpuPct, "A value that is not a number stays unknown")
        XCTAssertNil(response.machines[1].memUsed)
        XCTAssertNil(response.machines[1].ts)
        XCTAssertTrue(response.machines[1].stale)
        XCTAssertTrue(try JSONDecoder().decode(MachinesHealthResponse.self, from: Data("{}".utf8)).machines.isEmpty)
    }

    func testBalanceResetAndWindowsAreOptional() throws {
        let json = #"{"entries":[{"provider":"glm","kind":"quota","plan":"coding pro","ok":true,"remainingPct":0,"resetTime":1800000000000},{"provider":"claude","kind":"windows","ok":true,"windows":[{"name":"5h","usedPct":62,"resetsAt":1800000360000,"observedAt":1799999820000,"ageMs":180000,"stale":false},{"name":"weekly","usedPct":40,"resetsAt":"2027-01-15T00:00:00Z"},{"name":"Fable","usedPct":40,"resetsAt":1800000360000,"observedAt":1799997300000,"ageMs":2700000,"stale":true},{"name":"broken"}]},{"provider":"kimi","ok":true,"remaining":41.2,"resetTime":"tomorrow"}]}"#
        let entries = try JSONDecoder().decode(BalancesResponse.self, from: Data(json.utf8)).entries
        XCTAssertEqual(entries[0].resetTime, 1_800_000_000_000)
        XCTAssertTrue(entries[0].windows.isEmpty)
        XCTAssertNil(entries[1].resetTime)
        XCTAssertEqual(entries[1].windows.map(\.name), ["5h", "weekly", "Fable", "broken"])
        XCTAssertEqual(entries[1].windows[0].usedPct, 62)
        XCTAssertEqual(entries[1].windows[0].resetsAt, 1_800_000_360_000)
        XCTAssertEqual(entries[1].windows[0].observedAt, 1_799_999_820_000)
        XCTAssertEqual(entries[1].windows[0].ageMs, 180_000)
        XCTAssertFalse(entries[1].windows[0].stale)
        XCTAssertEqual(entries[1].windows[1].resetsAt, 1_799_971_200_000, "OAuth ISO reset dates match the desktop")
        XCTAssertNil(entries[1].windows[1].observedAt)
        XCTAssertNil(entries[1].windows[1].ageMs)
        XCTAssertFalse(entries[1].windows[1].stale)
        XCTAssertEqual(entries[1].windows[2].observedAt, 1_799_997_300_000)
        XCTAssertEqual(entries[1].windows[2].ageMs, 2_700_000)
        XCTAssertTrue(entries[1].windows[2].stale)
        XCTAssertNil(entries[1].windows[3].usedPct)
        XCTAssertNil(entries[2].resetTime)
        let again = try JSONDecoder().decode(BalanceEntry.self, from: JSONEncoder().encode(entries[1]))
        XCTAssertEqual(again, entries[1], "The cache keeps windows, resets and per-window age")
    }
}
