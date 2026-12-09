import XCTest
import HubClient
import TrantorCore
@testable import TrantorStore

/// Slice D of #15026: a message held while the session waits on a terminal prompt, its Cancel,
/// and the prompt answered from the phone with one of its option ids.
@MainActor
final class ChatPromptTests: XCTestCase {
    private let permission = ChatPrompt(id: "prompt_abc", kind: "permission", title: "Allow Bash?", text: "npm test",
        options: [.init(id: "allow", label: "Allow once"), .init(id: "deny", label: "Deny")], answerable: true)

    private func snapshot(prompt: ChatPrompt?, session: String = "s1", turns: [ChatTurn] = []) -> ChatSnapshot {
        ChatSnapshot(session: session, total: turns.count, turns: turns,
                     meta: ChatMeta(blocked: prompt != nil), prompt: prompt, host: "mac")
    }

    private func store(_ hub: StubHub, prompt: ChatPrompt?, auth: PromptAuthenticator? = nil) -> ChatStore {
        let store = ChatStore(project: "trantor", api: hub, authenticator: auth ?? PromptAuthenticator())
        store.mayWrite = { true }
        store.merge(snapshot(prompt: prompt))
        return store
    }

    func testHeldMessageIsNeverAFailureAndIsReleasedWithoutResending() async throws {
        let hub = StubHub(), store = store(hub, prompt: permission)
        let sent = await store.send("Ship it")
        XCTAssertTrue(sent)
        let id = try XCTUnwrap(store.outgoing.first?.promptID)
        hub.promptsData = [id: PromptStatus(id: id, status: "queued", held: true, heldReason: "Allow Bash?")]
        await store.refreshReceipts()
        XCTAssertEqual(store.outgoing.first?.delivery, .held("Allow Bash?"))
        XCTAssertEqual(store.outgoing.first?.delivery.label, "Held until the prompt is answered")
        XCTAssertNil(store.sendError, "held is a state, not an error")
        XCTAssertEqual(store.unmirroredOutgoing.count, 1)
        // A held row keeps being polled: the release is how the phone learns it moved on.
        await store.refreshReceipts()
        XCTAssertEqual(hub.calls.filter { $0 == "promptStatuses:trantor:\(id)" }.count, 2)
        hub.promptsData = [id: PromptStatus(id: id, status: "queued")]
        await store.refreshReceipts()
        XCTAssertEqual(store.outgoing.first?.delivery, .queued)
        hub.promptsData = [id: PromptStatus(id: id, status: "delivered")]
        await store.refreshReceipts()
        XCTAssertEqual(store.outgoing.first?.delivery, .delivered)
        store.merge(snapshot(prompt: nil, turns: [ChatTurn(idx: 0, role: "user", blocks: [ChatBlock(text: "Ship it")])]))
        XCTAssertEqual(store.outgoing.first?.delivery, .seen)
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("prompt:") }.count, 1, "delivered without retyping")
    }

    func testCancelWithdrawsAHeldMessageAndItNeverCountsAsDelivered() async throws {
        let hub = StubHub(), store = store(hub, prompt: permission)
        _ = await store.send("Ship it")
        let local = try XCTUnwrap(store.outgoing.first?.id), id = try XCTUnwrap(store.outgoing.first?.promptID)
        await store.cancel(local)
        XCTAssertFalse(hub.calls.contains("cancelPrompt:\(id)"), "only a held message offers Cancel")
        store.apply(PromptStatus(id: id, status: "queued", held: true, heldReason: "Allow Bash?"))
        await store.cancel(local)
        XCTAssertEqual(hub.calls.filter { $0 == "cancelPrompt:\(id)" }.count, 1)
        XCTAssertEqual(store.outgoing.first?.delivery, .cancelled)
        XCTAssertEqual(store.outgoing.first?.delivery.label, "Cancelled")
        XCTAssertNil(store.sendError)
        XCTAssertTrue(store.cancelling.isEmpty)
        // A late poll answer from before the cancel cannot bring it back.
        store.apply(PromptStatus(id: id, status: "queued", held: true))
        XCTAssertEqual(store.outgoing.first?.delivery, .cancelled)
        let calls = hub.calls.count
        await store.refreshReceipts()
        XCTAssertEqual(hub.calls.count, calls, "a cancelled row is finished and no longer polled")
        // The same words typed later on the Mac are not this message arriving.
        store.merge(snapshot(prompt: nil, turns: [ChatTurn(idx: 0, role: "user", blocks: [ChatBlock(text: "Ship it")])]))
        XCTAssertEqual(store.outgoing.first?.delivery, .cancelled)
        XCTAssertEqual(store.unmirroredOutgoing.map(\.delivery), [.cancelled])
    }

    func testCancelThatLosesTheRaceShowsWhatReallyHappened() async throws {
        let hub = StubHub(), store = store(hub, prompt: permission)
        _ = await store.send("Ship it")
        let local = try XCTUnwrap(store.outgoing.first?.id), id = try XCTUnwrap(store.outgoing.first?.promptID)
        store.apply(PromptStatus(id: id, status: "queued", held: true))
        hub.writeError = .conflict("prompt is claimed; only held or queued prompts can be cancelled")
        hub.promptsData = [id: PromptStatus(id: id, status: "delivered")]
        await store.cancel(local)
        XCTAssertEqual(store.outgoing.first?.delivery, .delivered)
        XCTAssertEqual(store.sendError, "This message was already on its way and could not be cancelled.")
        store.apply(PromptStatus(id: id, status: "queued", held: true))
        XCTAssertEqual(store.outgoing.first?.delivery, .delivered, "a delivered row does not go back to held")
    }

    func testPromptChoiceIsConfirmedThenQueuedOnceAndClearsWhenThePromptGoes() async {
        let hub = StubHub(), auth = PromptAuthenticator()
        let store = store(hub, prompt: permission, auth: auth)
        await store.answer(promptID: "prompt_abc", choice: "allow")
        XCTAssertEqual(auth.calls, 1, "the same confirmation step as every other decision")
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("answer:") }, ["answer:trantor:s1:prompt_abc:choice=allow"])
        XCTAssertEqual(store.answers["prompt_abc"], .sending)
        await store.answer(promptID: "prompt_abc", choice: "deny")
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("answer:") }.count, 1, "one answer per prompt")
        hub.promptsData = ["1": PromptStatus(id: "1", status: "delivered")]
        await store.refreshReceipts()
        XCTAssertEqual(store.answers["prompt_abc"], .delivered)
        store.merge(snapshot(prompt: nil))
        XCTAssertNil(store.answers["prompt_abc"])
        XCTAssertNil(store.snapshot.prompt)
        XCTAssertFalse(store.snapshot.meta.blocked)
    }

    func testDeclinedConfirmationSendsNothingAndCanBeRetried() async {
        let hub = StubHub(), auth = PromptAuthenticator()
        auth.allowed = false
        let store = store(hub, prompt: permission, auth: auth)
        await store.answer(promptID: "prompt_abc", choice: "deny")
        XCTAssertEqual(store.answers["prompt_abc"], .failed("Not confirmed"))
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("answer:") })
        auth.allowed = true
        await store.answer(promptID: "prompt_abc", choice: "deny")
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("answer:") }, ["answer:trantor:s1:prompt_abc:choice=deny"])
    }

    func testUnanswerableUnknownAndReplacedPromptsNeverReachTheHub() async {
        let hub = StubHub()
        let screen = ChatPrompt(id: "screen_1", kind: "unknown", text: "Do you trust the files in this folder?")
        let store = store(hub, prompt: screen)
        await store.answer(promptID: "screen_1", choice: "allow")
        XCTAssertEqual(store.answers["screen_1"], .failed("This prompt can only be answered on the Mac."))
        store.merge(snapshot(prompt: permission))
        await store.answer(promptID: "prompt_abc", choice: "accept")
        XCTAssertEqual(store.answers["prompt_abc"], .failed("This prompt can only be answered on the Mac."),
                       "only an option the Mac offered may be sent")
        await store.answer(promptID: "prompt_old", choice: "allow")
        XCTAssertEqual(store.answers["prompt_old"], .stale("That prompt was already answered or replaced."))
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("answer:") })
    }

    func testStaleAckSaysThePromptWasAlreadyAnswered() async {
        let hub = StubHub(), store = store(hub, prompt: permission)
        await store.answer(promptID: "prompt_abc", choice: "allow")
        hub.promptsData = ["1": PromptStatus(id: "1", status: "failed", outcome: "stale")]
        await store.refreshReceipts()
        XCTAssertEqual(store.answers["prompt_abc"], .stale("That question was already answered or replaced."))
    }

    func testNowListsOnlyProjectsWithALivePendingPrompt() async {
        let hub = StubHub()
        hub.projectsData = [Project(project: "alpha"), Project(project: "beta")]
        hub.chatsData = ["alpha": snapshot(prompt: permission), "beta": snapshot(prompt: nil)]
        let model = AppModel(stub: hub, demo: true)
        XCTAssertTrue(model.promptChats.isEmpty)
        await model.projects.refresh()
        await model.refreshPrompts()
        XCTAssertEqual(model.promptChats.map(\.project), ["alpha"])
        hub.chatsData["alpha"] = snapshot(prompt: nil)
        await model.refreshPrompts()
        XCTAssertTrue(model.promptChats.isEmpty)
    }
}

@MainActor
private final class PromptAuthenticator: Authenticator {
    var allowed = true
    var calls = 0
    func authenticate() async -> Bool { calls += 1; return allowed }
}
