import XCTest
import HubClient
import TrantorCore
@testable import TrantorStore

/// #15328: the chat poll reads every pending receipt in one request on a schedule, stops at
/// finished rows, and pauses the whole store on a 429 instead of failing each message.
@MainActor
final class ChatReceiptPollTests: XCTestCase {
    private var now = Date(timeIntervalSince1970: 1_800_000_000)

    private func store(_ hub: StubHub, prompt: ChatPrompt? = nil) -> ChatStore {
        hub.chatsData = ["trantor": ChatSnapshot(session: "s1", total: 0, turns: [], prompt: prompt, host: "mac")]
        let store = ChatStore(project: "trantor", api: hub)
        store.mayWrite = { true }
        store.clock = { [unowned self] in self.now }
        store.merge(ChatSnapshot(session: "s1", total: 0, turns: [], prompt: prompt, host: "mac"))
        return store
    }

    /// One minute of follow(): a poll every 3 s.
    private func pollForAMinute(_ store: ChatStore) async {
        for _ in 0..<20 {
            await store.refresh()
            now += 3
        }
    }

    func testTenPendingRowsStayUnderThirtyRequestsAMinute() async throws {
        let hub = StubHub(), store = store(hub)
        for n in 0..<10 { _ = await store.send("message \(n)") }
        let ids = store.outgoing.compactMap(\.promptID)
        XCTAssertEqual(ids.count, 10)
        let before = hub.calls.count
        await pollForAMinute(store)
        let requests = Array(hub.calls.dropFirst(before))
        XCTAssertLessThan(requests.count, 30, "\(requests)")
        XCTAssertFalse(requests.contains { $0.hasPrefix("promptStatus:") }, "never one read per message")
        let batches = requests.filter { $0.hasPrefix("promptStatuses:") }
        XCTAssertEqual(batches.count, 5, "a fresh row is read every 10 s, on the first 3 s poll after (0, 12, 24, 36, 48)")
        XCTAssertEqual(batches.first, "promptStatuses:trantor:" + ids.joined(separator: ","), "every pending row in the one read")
        XCTAssertEqual(store.outgoing.map(\.delivery), Array(repeating: .queued, count: 10))
    }

    func testOldRowsBackOffAndFinishedOrEchoedRowsAreNotRead() async throws {
        let hub = StubHub(), store = store(hub)
        _ = await store.send("first"); _ = await store.send("second"); _ = await store.send("third")
        let ids = store.outgoing.compactMap(\.promptID)
        hub.promptsData = [ids[0]: PromptStatus(id: ids[0], status: "delivered")]
        await store.refreshReceipts()
        XCTAssertEqual(store.outgoing[0].delivery, .delivered)
        // the transcript shows the second one (still marked queued by the Mac)
        let echo = ChatTurn(idx: 0, role: "user", blocks: [ChatBlock(text: "second")], queued: true)
        hub.chatsData = ["trantor": ChatSnapshot(session: "s1", total: 1, turns: [echo], host: "mac")]
        now += 10
        let before = hub.calls.count
        await store.refresh()
        XCTAssertEqual(Array(hub.calls.dropFirst(before)).filter { $0.hasPrefix("promptStatuses:") }, ["promptStatuses:trantor:\(ids[2])"],
                       "delivered and echoed rows are finished for the poll")
        // ten minutes on, the last row is read once a minute
        now += 600
        let start = hub.calls.count
        await pollForAMinute(store)
        XCTAssertEqual(hub.calls.dropFirst(start).filter { $0.hasPrefix("promptStatuses:") }.count, 1)
    }

    func testAPromptChangeReadsHeldRowsAtOnce() async throws {
        let permission = ChatPrompt(id: "prompt_abc", kind: "permission", title: "Allow Bash?", text: "npm test",
                                    options: [.init(id: "allow", label: "Allow once")], answerable: true)
        let hub = StubHub(), store = store(hub, prompt: permission)
        await store.refresh()
        _ = await store.send("Ship it")
        let id = try XCTUnwrap(store.outgoing.first?.promptID)
        hub.promptsData = [id: PromptStatus(id: id, status: "queued", held: true, heldReason: "Allow Bash?")]
        await store.refreshReceipts()
        XCTAssertEqual(store.outgoing.first?.delivery, .held("Allow Bash?"))
        // answered on the Mac: the prompt goes, the hub releases the row
        hub.chatsData = ["trantor": ChatSnapshot(session: "s1", total: 0, turns: [], host: "mac")]
        hub.promptsData = [id: PromptStatus(id: id, status: "queued")]
        now += 3
        await store.refresh()
        XCTAssertEqual(store.outgoing.first?.delivery, .queued, "released without waiting for the schedule")
    }

    func testRateLimitPausesTheWholeStoreWithoutFailingMessages() async throws {
        let hub = StubHub(), store = store(hub)
        for n in 0..<3 { _ = await store.send("message \(n)") }
        hub.readError = .rateLimited(retryAfter: 20)
        await store.refresh()
        XCTAssertEqual(store.backoffUntil, now + 20)
        XCTAssertEqual(store.outgoing.map(\.delivery), [.queued, .queued, .queued], "no per-message error")
        XCTAssertEqual(store.freshness.failure?.message, "The hub is busy. Trying again in 20 s.")
        hub.readError = nil
        let paused = hub.calls.count
        for _ in 0..<6 { now += 3; await store.refresh(); await store.refreshReceipts() }
        XCTAssertEqual(hub.calls.count, paused, "nothing is sent before Retry-After")
        now += 3
        await store.refresh()
        XCTAssertGreaterThan(hub.calls.count, paused, "polling resumes after Retry-After")
        XCTAssertNil(store.backoffUntil)
    }

    func testAHubWithoutTheBatchReadFallsBackToSingleReads() async throws {
        let hub = StubHub(), store = store(hub)
        hub.batchUnsupported = true
        _ = await store.send("one"); _ = await store.send("two")
        let ids = store.outgoing.compactMap(\.promptID)
        hub.promptsData = [ids[0]: PromptStatus(id: ids[0], status: "delivered")]
        await store.refreshReceipts()
        XCTAssertEqual(store.outgoing.map(\.delivery), [.delivered, .queued])
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("promptStatus:") }, ["promptStatus:\(ids[0])", "promptStatus:\(ids[1])"])
    }
}
