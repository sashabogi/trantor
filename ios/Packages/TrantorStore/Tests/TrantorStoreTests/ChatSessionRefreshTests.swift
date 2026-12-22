import XCTest
import HubClient
import TrantorCore
@testable import TrantorStore

@MainActor
final class ChatSessionRefreshTests: XCTestCase {
    private let refusal = "The session changed; refresh before sending."

    private func snapshot(_ session: String, agent: String = "codex") -> ChatSnapshot {
        ChatSnapshot(session: session, meta: ChatMeta(agent: agent), host: "studio-mac")
    }

    private func setup() -> (StubHub, ChatStore) {
        let hub = StubHub()
        let store = ChatStore(project: "demo", api: hub)
        store.mayWrite = { true }
        store.merge(snapshot("s1"))
        hub.chatsData = ["demo": snapshot("s2")]
        return (hub, store)
    }

    private func reject(_ hub: StubHub, id: String = "1", reason: String? = nil) {
        hub.promptsData = [id: PromptStatus(id: id, status: "failed", outcome: "not_ready", error: reason ?? refusal)]
    }

    func testReceiptRefreshResendsOnceWithOriginalPhotosAndNewSession() async throws {
        let (hub, store) = setup()
        let photo = PromptAttachment(name: "photo.jpg", jpegData: Data([1, 2, 3]))
        let sent = await store.send("Continue", attachments: [photo])
        XCTAssertTrue(sent)
        let localID = try XCTUnwrap(store.outgoing.first?.id)
        reject(hub)
        await store.refreshReceipts()
        XCTAssertEqual(hub.promptSessions, ["s1", "s2"])
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("prompt:") }, ["prompt:demo:Continue:att=1", "prompt:demo:Continue:att=1"])
        XCTAssertEqual(store.outgoing.count, 1)
        XCTAssertEqual(store.outgoing.first?.id, localID)
        XCTAssertEqual(store.outgoing.first?.attachments, [photo])
        XCTAssertEqual(store.outgoing.first?.promptID, "2")
        XCTAssertEqual(store.outgoing.first?.delivery, .queued)
        reject(hub, id: "2")
        await store.refreshReceipts()
        await store.refreshReceipts()
        XCTAssertEqual(hub.promptSessions.count, 2, "a second refusal must stop")
        XCTAssertEqual(store.outgoing.first?.delivery, .failed(refusal))
    }

    func testChangedAgentWaitsForExplicitConfirmation() async throws {
        let (hub, store) = setup()
        _ = await store.send("Continue")
        hub.chatsData = ["demo": snapshot("s2", agent: "claude")]
        reject(hub)
        await store.refreshReceipts()
        XCTAssertEqual(hub.promptSessions, ["s1"])
        XCTAssertEqual(store.outgoing.first?.delivery, .confirmAgent("claude"))
        await store.refreshReceipts()
        XCTAssertEqual(hub.promptSessions.count, 1)
        await store.confirmAgentChange(try XCTUnwrap(store.outgoing.first?.id))
        XCTAssertEqual(hub.promptSessions, ["s1", "s2"])
        XCTAssertEqual(store.outgoing.first?.delivery, .queued)
    }

    func testCancelledAgentChangeNeverSends() async throws {
        let (hub, store) = setup()
        _ = await store.send("Continue")
        hub.chatsData = ["demo": snapshot("s2", agent: "claude")]
        reject(hub)
        await store.refreshReceipts()
        let id = try XCTUnwrap(store.outgoing.first?.id)
        store.cancelAgentChange(id)
        await store.confirmAgentChange(id)
        XCTAssertEqual(hub.promptSessions, ["s1"])
        XCTAssertEqual(store.outgoing.first?.delivery, .cancelled)
    }

    func testConfirmationCannotFollowAnotherSessionChange() async throws {
        let (hub, store) = setup()
        _ = await store.send("Continue")
        hub.chatsData = ["demo": snapshot("s2", agent: "claude")]
        reject(hub)
        await store.refreshReceipts()
        store.merge(snapshot("s3", agent: "claude"))
        await store.confirmAgentChange(try XCTUnwrap(store.outgoing.first?.id))
        XCTAssertEqual(hub.promptSessions, ["s1"])
        guard case .failed = store.outgoing.first?.delivery else { return XCTFail("changed target must fail") }
    }

    func testOtherNotReadyFailuresNeverResend() async {
        let (hub, store) = setup()
        _ = await store.send("Continue")
        reject(hub, reason: "The terminal is not ready.")
        await store.refreshReceipts()
        XCTAssertEqual(hub.promptSessions, ["s1"])
        XCTAssertEqual(store.outgoing.first?.delivery, .failed("The terminal is not ready."))
    }

    func testUnconfirmedIdentityNeverResends() async {
        let (hub, store) = setup()
        _ = await store.send("Continue")
        hub.chatsData = ["demo": snapshot("s2", agent: "")]
        reject(hub)
        await store.refreshReceipts()
        XCTAssertEqual(hub.promptSessions, ["s1"])
        guard case .failed = store.outgoing.first?.delivery else { return XCTFail("missing agent must fail") }
    }

    func testImmediateConflictRefreshesAndRetriesOnlyOnce() async {
        let (hub, store) = setup()
        hub.writeError = .conflict(refusal)
        let sent = await store.send("Continue")
        XCTAssertFalse(sent)
        XCTAssertEqual(hub.promptSessions, ["s1", "s2"])
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("chat:") }.count, 1)
        XCTAssertEqual(store.outgoing.first?.delivery, .failed(refusal))
    }

    func testImmediateRefusalCanRecoverSuccessfully() async {
        let (hub, store) = setup()
        hub.writeError = .conflict(refusal)
        hub.holdReads()
        let pending = Task { await store.send("Continue") }
        for _ in 0..<1000 {
            if hub.heldReads > 0 { break }
            await Task.yield()
        }
        XCTAssertGreaterThan(hub.heldReads, 0)
        hub.writeError = nil
        hub.releaseReads()
        let sent = await pending.value
        XCTAssertTrue(sent)
        XCTAssertEqual(hub.promptSessions, ["s1", "s2"])
        XCTAssertEqual(store.outgoing.first?.delivery, .queued)
    }

    func testRevokedPermissionDuringRefreshPreventsRetry() async {
        let (hub, store) = setup()
        hub.writeError = .conflict(refusal)
        hub.holdReads()
        let pending = Task { await store.send("Continue") }
        for _ in 0..<1000 {
            if hub.heldReads > 0 { break }
            await Task.yield()
        }
        XCTAssertGreaterThan(hub.heldReads, 0)
        store.mayWrite = { false }
        hub.releaseReads()
        let sent = await pending.value
        XCTAssertFalse(sent)
        XCTAssertEqual(hub.promptSessions, ["s1"])
    }

    func testFailedRefreshDoesNotResend() async {
        let (hub, store) = setup()
        hub.writeError = .conflict(refusal)
        hub.readError = .offline(op: nil)
        let sent = await store.send("Continue")
        XCTAssertFalse(sent)
        XCTAssertEqual(hub.promptSessions, ["s1"])
    }

    func testDisconnectDuringRefreshCannotSendToAnotherHub() async {
        let (hub, store) = setup()
        hub.writeError = .conflict(refusal)
        hub.holdReads()
        let pending = Task { await store.send("Continue") }
        for _ in 0..<1000 {
            if hub.heldReads > 0 { break }
            await Task.yield()
        }
        XCTAssertGreaterThan(hub.heldReads, 0)
        store.disconnect()
        hub.releaseReads()
        let sent = await pending.value
        XCTAssertFalse(sent)
        XCTAssertEqual(hub.promptSessions, ["s1"])
        XCTAssertTrue(store.outgoing.isEmpty)
    }

    func testTimeoutNeverTriggersAutomaticResend() async {
        let (hub, store) = setup()
        hub.writeError = .timeout(op: nil)
        let sent = await store.send("Continue")
        XCTAssertFalse(sent)
        XCTAssertEqual(hub.promptSessions, ["s1"])
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("chat:") })
    }
}
