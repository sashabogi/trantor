import XCTest
import HubClient
import TrantorCore
@testable import TrantorStore

@MainActor
final class IOSReadStateTests: XCTestCase {
    func testInboxRejectsOverlappingSendAndReply() async {
        let hub = StubHub()
        hub.inboxData = [BusMessage(id: 7, from: "seat", to: "ios", text: "Question")]
        let store = InboxStore(api: hub, identity: "ios")
        await store.refresh()
        hub.holdWrites()
        let first = Task { await store.send(to: "seat", text: "Answer") }
        for _ in 0..<200 where !hub.calls.contains("send:seat:re=0:Answer") {
            await Task.yield()
        }
        XCTAssertTrue(hub.calls.contains("send:seat:re=0:Answer"))
        // Release the transport while the first call still owns the store's in-flight slot.
        hub.releaseWrites()
        await store.reply(to: store.threads[0], text: "Duplicate")
        await first.value
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("send:") }.count, 1)
        XCTAssertEqual(store.sent.count, 1)
    }

    func testLoadingThresholdsUseElapsedRequestTimeAndReset() {
        let start = Date(timeIntervalSince1970: 100)
        var state = Freshness()
        state.begin(step: "Reading projects", at: start)
        XCTAssertTrue(state.isLoading)
        XCTAssertEqual(state.loadingPresentation(at: start.addingTimeInterval(0.99)), .quiet)
        XCTAssertEqual(state.loadingPresentation(at: start.addingTimeInterval(1)), .indicator)
        XCTAssertEqual(state.loadingPresentation(at: start.addingTimeInterval(3)), .step("Reading projects"))
        XCTAssertEqual(state.loadingPresentation(at: start.addingTimeInterval(10)), .elapsed(seconds: 10, step: "Reading projects"))
        state.fresh(at: start.addingTimeInterval(12))
        XCTAssertFalse(state.isLoading)
        XCTAssertNil(state.failure)
        XCTAssertEqual(state.loadingPresentation(at: start.addingTimeInterval(20)), .quiet)
    }

    func testRecoveryUsesTypedHubError() {
        XCTAssertEqual(StoreFailure(HubError.unauthorized("key")).recovery, .pairAgain)
        XCTAssertEqual(StoreFailure(HubError.forbidden("scope")).recovery, .openSettings)
        XCTAssertEqual(StoreFailure(HubError.offline(op: nil)).recovery, .retry)
        XCTAssertEqual(StoreFailure(HubError.timeout(op: nil)).recovery, .retry)
        XCTAssertEqual(StoreFailure(HubError.conflict("decided")).recovery, .goBack)
    }

    func testCachedProjectsRemainOnUnauthorizedThenRecover() async throws {
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent(".agent-bus-out/14971/cache-\(UUID().uuidString)")
        let cache = StoreCache(directory: directory)
        defer { cache.clear() }
        let saved = Date(timeIntervalSince1970: 100)
        cache.save([Project(project: "trantor")], name: "projects", at: saved)
        let hub = StubHub()
        hub.readError = .unauthorized("key expired")
        let store = ProjectsStore(api: hub, cache: cache)
        XCTAssertEqual(store.freshness.lastUpdated, saved)
        XCTAssertTrue(store.freshness.isStale)
        await store.refresh()
        XCTAssertEqual(store.projects.map(\.project), ["trantor"])
        XCTAssertEqual(store.freshness.failure?.recovery, .pairAgain)
        XCTAssertEqual(store.freshness.lastUpdated, saved)
        XCTAssertFalse(store.freshness.isLoading)
        hub.readError = nil
        hub.projectsData = []
        await store.refresh()
        XCTAssertTrue(store.projects.isEmpty)
        XCTAssertFalse(store.freshness.isStale)
        XCTAssertNil(store.freshness.failure)
    }

    func testFailedSendCanRetryWithoutOptimisticMessage() async {
        let hub = StubHub()
        hub.writeError = .offline(op: nil)
        let store = InboxStore(api: hub, identity: "ios")
        let draft = "Keep this draft"
        await store.send(to: "seat", text: draft)
        XCTAssertTrue(store.sent.isEmpty)
        XCTAssertFalse(store.isSending)
        XCTAssertEqual(store.sendFailure?.recovery, .retry)
        hub.writeError = nil
        await store.send(to: "seat", text: draft)
        XCTAssertEqual(store.sent.map(\.text), [draft])
        XCTAssertEqual(store.sent.first?.id, 1, "use the hub receipt")
        XCTAssertNil(store.sendFailure)
        XCTAssertNil(store.sendError)
    }

    func testCancelRetainsConfirmedDataWithoutFailure() {
        let saved = Date(timeIntervalSince1970: 10)
        var state = Freshness(lastUpdated: saved)
        state.begin(step: "Reading")
        state.failed(CancellationError())
        XCTAssertEqual(state.lastUpdated, saved)
        XCTAssertNil(state.failure)
        XCTAssertFalse(state.isLoading)
    }

    func testMissingHubDoesNotReportConfirmedEmpty() async {
        let store = ProjectsStore()
        await store.refresh()
        XCTAssertFalse(store.freshness.hasConfirmedData)
        XCTAssertEqual(store.freshness.failure?.recovery, .retry)
    }

    func testInvalidSendDoesNotTouchHub() async {
        let hub = StubHub()
        let store = InboxStore(api: hub, identity: "ios")
        await store.send(to: "seat", text: " ")
        await store.send(to: "seat", text: String(repeating: "x", count: 8_001))
        XCTAssertTrue(hub.calls.isEmpty)
        XCTAssertNotNil(store.sendError)
    }
}
