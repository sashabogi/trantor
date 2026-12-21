import XCTest
@testable import TrantorCore

final class ChatDecodingTests: XCTestCase {
    func testOrchestratorBrandFollowsAgentAndFallsBackForOlderMirrors() throws {
        for agent in ["claude", "codex"] {
            let data = try JSONSerialization.data(withJSONObject: ["agent": agent, "model": "old-model"])
            let meta = try JSONDecoder().decode(ChatMeta.self, from: data)
            XCTAssertEqual(meta.orchestratorIdentity, agent)
            XCTAssertEqual(try JSONDecoder().decode(ChatMeta.self, from: JSONEncoder().encode(meta)), meta)
        }
        let old = try JSONDecoder().decode(ChatMeta.self, from: Data(#"{"model":"gpt-6.3-astra"}"#.utf8))
        XCTAssertEqual(old.orchestratorIdentity, "gpt-6.3-astra")
        let missing = try JSONDecoder().decode(ChatMeta.self, from: Data(#"{"agent":null}"#.utf8))
        XCTAssertEqual(missing.orchestratorIdentity, "")
    }

    func testDesktopMirrorFixtureToleratesExtraAndMissingFields() throws {
        let fixture = #"{"session":"s1","total":"2","host":"mac","updatedAt":"1234","meta":{"working":1,"model":"Claude","context":{"tokens":"42000","window":200000,"frac":0.21}},"turns":[{"idx":"0","role":"user","blocks":[{"kind":"text","text":"hello"}],"queued":true},{"idx":1,"role":"assistant","blocks":[{"kind":"tool","tool":"AskUserQuestion","ask":[{"question":"Which project?","options":[{"label":"Trantor","description":"Continue"}],"multiSelect":false}],"extra":"ignored"},42,{"kind":"text","text":"Ready"}]}],"unknown":true}"#
        let chat = try JSONDecoder().decode(ChatSnapshot.self, from: Data(fixture.utf8))
        XCTAssertEqual(chat.total, 2)
        XCTAssertEqual(chat.host, "mac")
        XCTAssertTrue(chat.meta.working)
        XCTAssertEqual(chat.meta.context.fraction, 0.21)
        XCTAssertTrue(chat.turns[0].queued)
        XCTAssertEqual(chat.turns[1].blocks.count, 2)
        XCTAssertTrue(chat.turns[1].blocks[0].isQuestion)
        XCTAssertEqual(chat.turns[1].blocks[0].ask[0].options[0].label, "Trantor")
        XCTAssertEqual(chat.turns[1].text, "Ready")
    }

    func testBadTurnDoesNotReplaceZeroAndAbsentContextIsUnknown() throws {
        let fixture = #"{"turns":[null,{}, {"idx":-1},{"idx":"bad"},{"idx":0,"role":"user","blocks":null}],"meta":{"context":{"frac":null}}}"#
        let chat = try JSONDecoder().decode(ChatSnapshot.self, from: Data(fixture.utf8))
        XCTAssertEqual(chat.turns.map(\.idx), [0])
        XCTAssertNil(chat.meta.context.fraction)
        XCTAssertEqual(chat.host, "")
        XCTAssertFalse(chat.meta.working)
    }

    func testPromptFixturePreservesFailureReasonAndScalarID() throws {
        let receipt = try JSONDecoder().decode(PromptStatus.self, from: Data(#"{"id":42,"status":"failed","outcome":"blocked","error":"Answer the question on your Mac"}"#.utf8))
        XCTAssertEqual(receipt.id, "42")
        XCTAssertEqual(receipt.failureReason, "Answer the question on your Mac")
        XCTAssertTrue(PromptStatus(status: "expired").failureReason.contains("Is the Trantor app open?"))
    }

    func testAskWireFieldsAndCacheRoundTrip() throws {
        let fixture = #"{"kind":"ask","tool_id":"tool-7","questions":[{"header":"Scope","question":"Which?","multiSelect":1,"options":[{"label":"A","description":"First"},null,{"label":"B"}]}],"answer":"A, B"}"#
        let block = try JSONDecoder().decode(ChatBlock.self, from: Data(fixture.utf8))
        XCTAssertTrue(block.isQuestion)
        XCTAssertEqual(block.toolID, "tool-7")
        XCTAssertEqual(block.answer, "A, B")
        XCTAssertEqual(block.ask.first?.header, "Scope")
        XCTAssertEqual(block.ask.first?.multiSelect, true)
        XCTAssertEqual(block.ask.first?.options.map(\.label), ["A", "B"])
        XCTAssertEqual(try JSONDecoder().decode(ChatBlock.self, from: JSONEncoder().encode(block)), block)
        let absent = try JSONDecoder().decode(ChatBlock.self, from: Data(#"{"kind":"ask","questions":null,"answer":null}"#.utf8))
        XCTAssertNil(absent.answer)
        XCTAssertTrue(absent.ask.isEmpty)
        let empty = try JSONDecoder().decode(ChatBlock.self, from: Data(#"{"kind":"ask","answer":""}"#.utf8))
        XCTAssertEqual(empty.answer, "")
        XCTAssertEqual(PromptStatus(status: "failed", outcome: "stale").failureReason, "That question was already answered or replaced.")
    }

    /// #15142 wire: prompt and meta.blocked ride GET /session/chat; an older hub sends neither.
    func testPromptAndBlockedDecodeLenientlyAndAreAbsentOnOldHubs() throws {
        let old = try JSONDecoder().decode(ChatSnapshot.self, from: Data(#"{"session":"s1","total":0,"turns":[],"meta":{"working":true},"host":"mac"}"#.utf8))
        XCTAssertNil(old.prompt)
        XCTAssertFalse(old.meta.blocked)
        XCTAssertTrue(old.meta.working)
        let none = try JSONDecoder().decode(ChatSnapshot.self, from: Data(#"{"session":"s1","meta":{"blocked":false},"prompt":null}"#.utf8))
        XCTAssertNil(none.prompt)
        let json = #"{"session":"s1","meta":{"blocked":true},"prompt":{"id":"prompt_abc","kind":"permission","title":"Allow Bash?","text":"npm test","options":[{"id":"allow","label":"Allow once"},{"id":"deny","label":"Deny"},{"label":"no id"}],"answerable":true,"since":1700000000000}}"#
        let live = try JSONDecoder().decode(ChatSnapshot.self, from: Data(json.utf8))
        XCTAssertTrue(live.meta.blocked)
        let prompt = try XCTUnwrap(live.prompt)
        XCTAssertEqual(prompt.id, "prompt_abc")
        XCTAssertEqual(prompt.kind, "permission")
        XCTAssertEqual(prompt.title, "Allow Bash?")
        XCTAssertEqual(prompt.text, "npm test")
        XCTAssertEqual(prompt.options, [.init(id: "allow", label: "Allow once"), .init(id: "deny", label: "Deny")])
        XCTAssertTrue(prompt.canAnswer)
        XCTAssertEqual(prompt.since, 1_700_000_000_000)
        XCTAssertEqual(try JSONDecoder().decode(ChatSnapshot.self, from: JSONEncoder().encode(live)), live)
        // Kind "unknown" is the screen text alone: never answerable, whatever else it carries.
        let screen = try JSONDecoder().decode(ChatPrompt.self, from: Data(#"{"id":7,"kind":"unknown","text":"Do you trust this folder?","answerable":false,"options":"none"}"#.utf8))
        XCTAssertEqual(screen.id, "7")
        XCTAssertFalse(screen.canAnswer)
        XCTAssertTrue(screen.options.isEmpty)
        XCTAssertFalse(ChatPrompt(id: "p", answerable: true).canAnswer, "answerable without options offers no button")
        let malformed = try JSONDecoder().decode(ChatSnapshot.self, from: Data(#"{"session":"s1","prompt":"soon","meta":{"blocked":"yes"}}"#.utf8))
        XCTAssertNil(malformed.prompt)
        let noID = try JSONDecoder().decode(ChatSnapshot.self, from: Data(#"{"session":"s1","prompt":{"title":"x"}}"#.utf8))
        XCTAssertNil(noID.prompt, "a prompt without an id cannot be answered or tracked")
    }

    /// A held row answers status "queued" plus held:true and heldReason (#15142).
    func testPromptStatusDecodesHeldAndReason() throws {
        let held = try JSONDecoder().decode(PromptStatus.self, from: Data(#"{"id":12,"status":"queued","outcome":"","error":"","held":true,"heldReason":"Allow Bash?"}"#.utf8))
        XCTAssertEqual(held.status, "queued")
        XCTAssertTrue(held.held)
        XCTAssertEqual(held.heldReason, "Allow Bash?")
        let plain = try JSONDecoder().decode(PromptStatus.self, from: Data(#"{"id":12,"status":"queued"}"#.utf8))
        XCTAssertFalse(plain.held)
        XCTAssertEqual(plain.heldReason, "")
        XCTAssertEqual(try JSONDecoder().decode(PromptStatus.self, from: JSONEncoder().encode(held)), held)
    }

    func testContextDerivesOnlyFromKnownUsage() {
        XCTAssertEqual(ChatContext(tokens: 200, window: 1000).fraction, 0.2)
        XCTAssertNil(ChatContext(tokens: 200, window: 0).fraction)
        XCTAssertNil(ChatContext(frac: .infinity).fraction)
    }
}
