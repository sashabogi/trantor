import XCTest
import HubClient
import TrantorCore
@testable import TrantorStore

@MainActor
private final class StubAuthenticator: Authenticator {
    var confirmed: Bool
    var calls = 0
    init(confirmed: Bool = true) { self.confirmed = confirmed }
    func authenticate() async -> Bool { calls += 1; return confirmed }
}


@MainActor
private final class WaitingDecisionAuthenticator: Authenticator {
    var continuation: CheckedContinuation<Bool, Never>?
    func authenticate() async -> Bool {
        await withCheckedContinuation { continuation = $0 }
    }
}

private final class DecisionsInboxFailureProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url?.path ?? ""
        let status = path == "/inbox" ? 403 : 200
        let body: String
        switch path {
        case "/inbox": body = #"{"error":"mailbox unavailable"}"#
        case "/holds": body = #"{"holds":[{"id":7,"file":"new.swift","status":"pending"}]}"#
        case "/verify-gates": body = #"{"gates":[]}"#
        case "/proposals": body = #"{"proposals":[]}"#
        default: body = "{}"
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@MainActor
final class DecisionsStoreTests: XCTestCase {
    private func seededHub() -> StubHub {
        let hub = StubHub()
        hub.holdsData = [Hold(id: 2, project: "trantor", file: "b.mjs", session: "kimi", other: "codex", status: "pending", ts: 200),
                         Hold(id: 1, project: "trantor", file: "a.mjs", session: "glm", other: "codex", status: "pending", ts: 100),
                         Hold(id: 3, project: "trantor", file: "old.mjs", status: "go", ts: 50)]
        hub.gatesData = [VerifyGate(id: 9, project: "crm", claim: "coefficients", status: "open", ts: 10),
                         VerifyGate(id: 8, project: "crm", claim: "done one", status: "verified", ts: 5)]
        hub.proposalsData = [Proposal(id: 4, session: "codex", project: "trantor", scope: "reap", status: "pending", ts: 5),
                             Proposal(id: 5, session: "codex", project: "trantor", scope: "x", status: "approved", ts: 6)]
        hub.inboxData = [BusMessage(id: 30, ts: 300, from: "claude:trantor", to: "person:operator", text: "ship it?", project: "trantor", kind: "ask"),
                         BusMessage(id: 31, ts: 310, from: "codex", to: "person:operator", text: "fyi", kind: "")]
        return hub
    }

    func testRefusedAuthenticationKeepsAllDecisionsAndSendsNoWrites() async {
        let hub = seededHub()
        let auth = StubAuthenticator(confirmed: false)
        let store = DecisionsStore(api: hub, authenticator: auth)
        await store.refresh()
        let original = store.items
        let callsBefore = hub.calls
        store.drafts["ask-30"] = "Keep on cancellation"
        await store.decideHold(Hold(id: 1), go: true)
        await store.decideProposal(Proposal(id: 4), approve: true)
        await store.resolveGate(VerifyGate(id: 9, project: "crm"), as: .verified)
        await store.reply(to: BusMessage(id: 30, kind: "ask"), text: "yes")
        XCTAssertEqual(auth.calls, 4)
        XCTAssertEqual(hub.calls, callsBefore)
        XCTAssertEqual(store.items, original)
        XCTAssertEqual(store.confirmedWriteCount, 0)
        XCTAssertEqual(store.drafts["ask-30"], "Keep on cancellation")
        for id in ["hold-1", "proposal-4", "gate-9", "ask-30"] {
            XCTAssertEqual(store.actions[id], .failed("Not confirmed"))
        }
    }

    func testConfirmedAuthenticationAllowsWritesAndPreferenceCanDisableIt() async {
        let hub = seededHub()
        let auth = StubAuthenticator()
        let store = DecisionsStore(api: hub, authenticator: auth)
        await store.decideHold(Hold(id: 1), go: true)
        XCTAssertEqual(auth.calls, 1)
        XCTAssertTrue(hub.calls.contains("decideHold:1:go"))
        auth.confirmed = false
        store.requiresAuthentication = { false }
        await store.resolveGate(VerifyGate(id: 9, project: "crm"), as: .failed)
        XCTAssertEqual(auth.calls, 1)
        XCTAssertTrue(hub.calls.contains("resolveGate:9:failed"))
    }

    func testBiometricPreferencePersistsAndModelReadsCurrentSetting() async {
        let defaults = UserDefaults(suiteName: "auth-test-\(UUID().uuidString)")!
        let hub = seededHub()
        let keys = InMemoryKeyStore()
        let settings = SettingsStore(defaults: defaults, keyStore: keys, makeAPI: { _, _ in hub })
        XCTAssertEqual(settings.requireBiometrics, SettingsStore.defaultRequireBiometrics)
        settings.requireBiometrics = true
        XCTAssertTrue(SettingsStore(defaults: defaults, keyStore: keys).requireBiometrics)
        await settings.pair(hub: "http://hub.local", token: "invite", deviceName: "ios-test")
        let auth = StubAuthenticator(confirmed: false)
        let model = AppModel(settings: settings, cache: StoreCache(directory: nil), authenticator: auth)
        await model.decisions.decideHold(Hold(id: 1), go: true)
        XCTAssertEqual(model.decisions.actions["hold-1"], .failed("Not confirmed"))
        settings.requireBiometrics = false
        await model.decisions.decideHold(Hold(id: 1), go: true)
        XCTAssertEqual(auth.calls, 1)
        XCTAssertTrue(hub.calls.contains("decideHold:1:go"))
    }

    func testUnpairUnregistersFirstAndStillForgetsAnUnreachableHub() async throws {
        let hub = seededHub()
        let keys = InMemoryKeyStore()
        let settings = SettingsStore(defaults: UserDefaults(suiteName: "unpair-\(UUID().uuidString)")!,
                                     keyStore: keys, makeAPI: { _, _ in hub })
        await settings.pair(hub: "http://hub.local", token: "invite", deviceName: "ios-test")
        let model = AppModel(settings: settings, cache: StoreCache(directory: nil))
        var unregistered = false
        model.unregisterDevice = {
            XCTAssertNotNil(settings.signer(), "unregister is signed, so it runs before the key goes")
            unregistered = true
            throw HubError.offline(op: nil)
        }
        await model.unpair()
        XCTAssertTrue(unregistered)
        XCTAssertFalse(settings.isPaired, "a dead hub must never trap the phone in a pairing")
        XCTAssertNil(settings.signer())
        XCTAssertFalse(model.isUnpairing)
    }

    func testMergeKeepsOnlyOpenItemsAndOrdersByKindThenAge() {
        let items = DecisionsStore.merge(
            holds: [Hold(id: 2, ts: 200), Hold(id: 1, ts: 100), Hold(id: 3, status: "go", ts: 1)],
            proposals: [Proposal(id: 4, status: "pending", ts: 5), Proposal(id: 5, status: "denied", ts: 6)],
            gates: [VerifyGate(id: 9, status: "open", ts: 10), VerifyGate(id: 8, status: "waived", ts: 5)],
            asks: [BusMessage(id: 30, ts: 300, to: "owner", kind: "ask"), BusMessage(id: 31, ts: 310, to: "owner", kind: "ask"), BusMessage(id: 32, ts: 1, kind: "")],
            answeredAsks: [31])
        XCTAssertEqual(items.map(\.id), ["hold-1", "hold-2", "proposal-4", "ask-30"])
    }

    func testRefreshBuildsOnlyOperatorNeedsYouQueue() async {
        let store = DecisionsStore(api: seededHub(), identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        XCTAssertEqual(store.items.map(\.id), ["hold-1", "hold-2", "proposal-4", "ask-30"])
        XCTAssertEqual(store.pendingCount, 4)
        XCTAssertNotNil(store.freshness.lastUpdated)
        XCTAssertFalse(store.freshness.isStale)
    }

    func testPhoneDrillKeepsRoutedQuestionsAndProposalWithoutVerifyGates() async {
        let hub = StubHub()
        hub.gatesData = (1...4).map { VerifyGate(id: $0, project: "trantor", status: "open") }
        hub.proposalsData = [Proposal(id: 5, project: "trantor", status: "pending")]
        hub.inboxData = [
            BusMessage(id: 6, from: "seat:trantor", to: "owner", text: "Which release?", kind: "ask",
                       options: ["Preview", "Production"], inboxQuestion: InboxQuestionState(state: "open")),
            BusMessage(id: 7, to: "person:operator", text: "Which project?", kind: "ask",
                       inboxQuestion: InboxQuestionState(state: "open")),
            BusMessage(id: 8, to: "orch:trantor", text: "Review?", kind: "ask"),
            BusMessage(id: 9, to: "owner", text: "HOLLOW: evidence?", kind: "alert"),
            BusMessage(id: 10, to: "owner", text: "Checked", kind: "delivery"),
            BusMessage(id: 11, to: "all", text: "Choose?", kind: "ask"),
        ]
        let store = DecisionsStore(api: hub, identity: "iphone:operator", authenticator: StubAuthenticator())
        await store.refresh()
        XCTAssertEqual(store.items.map(\.id), ["proposal-5", "ask-6", "ask-7"])
        XCTAssertEqual(store.pendingCount, 3)
        let questions = store.items.compactMap { item -> BusMessage? in
            if case .ask(let message) = item.kind { return message }
            return nil
        }
        XCTAssertEqual(questions.first?.options, ["Preview", "Production"])
        XCTAssertNil(questions.last?.options)
        XCTAssertFalse(store.freshness.isStale)

        await store.reply(to: hub.inboxData[0], text: "Preview")
        XCTAssertTrue(hub.calls.contains("send:seat:trantor:re=6:Preview"))
    }

    func testHubLifecycleClearsRoutedQuestionsAndSeparatesStale() async {
        let hub = StubHub()
        hub.inboxData = (1...3).map {
            BusMessage(id: $0, to: "owner", kind: "ask", inboxQuestion: InboxQuestionState(state: "open"))
        }
        let store = DecisionsStore(api: hub, identity: "iphone:operator")
        await store.refresh()
        XCTAssertEqual(store.pendingCount, 3)
        hub.inboxData[0].inboxQuestion = InboxQuestionState(state: "resolved", reason: "Card moved")
        hub.inboxData[1].inboxQuestion = InboxQuestionState(state: "stale", reason: "No answerable subject")
        hub.inboxData[2].inboxQuestion = InboxQuestionState(state: "excluded")
        await store.refresh()
        XCTAssertTrue(store.items.isEmpty)
        XCTAssertEqual(store.staleQuestions.map(\.id), [2])
        hub.inboxData = []
        await store.refresh()
        XCTAssertTrue(store.staleQuestions.isEmpty)
    }

    func testLegacyCachedVerifyGatesNeverEnterNeedsYou() throws {
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent(".agent-bus-out/17386/cache-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = StoreCache(directory: directory)
        let rows = [DecisionItem(kind: .gate(VerifyGate(id: 1, status: "open"))),
                    DecisionItem(kind: .proposal(Proposal(id: 2, status: "pending"))),
                    DecisionItem(kind: .ask(BusMessage(id: 3, to: "owner", kind: "ask")))]
        cache.save(rows.map(DecisionCacheRow.init), name: "decisions")
        let store = DecisionsStore(identity: "iphone:operator", cache: cache)
        XCTAssertEqual(store.items.map(\.id), ["proposal-2", "ask-3"])
        XCTAssertTrue(store.freshness.isStale)
    }

    func testAnsweredAskLeavesTheQueue() async {
        let hub = seededHub()
        hub.inboxData.append(BusMessage(id: 40, ts: 400, from: "person:operator", to: "claude:trantor", text: "yes", re: 30))
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        XCTAssertFalse(store.items.contains { $0.id == "ask-30" })
    }

    func testDecideIsNotOptimisticItStaysPendingUntilTheHubAnswers() async throws {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        let hold = try XCTUnwrap(store.items.compactMap { item -> Hold? in
            if case .hold(let h) = item.kind, h.id == 1 { return h } else { return nil } }.first)

        hub.holdWrites()
        let task = Task { await store.decideHold(hold, go: true) }
        // Wait until the write has reached the hub.
        for _ in 0..<200 where !hub.calls.contains("decideHold:1:go") { try await Task.sleep(nanoseconds: 5_000_000) }

        XCTAssertEqual(store.actions["hold-1"], .pending)
        XCTAssertTrue(store.items.contains { $0.id == "hold-1" }, "still in the queue while the hub has not answered")

        // The hub accepts and drops the hold from its list; only then does it leave the queue.
        hub.holdsData = hub.holdsData.filter { $0.id != 1 }
        hub.releaseWrites()
        await task.value
        XCTAssertNil(store.actions["hold-1"])
        XCTAssertFalse(store.items.contains { $0.id == "hold-1" })
    }

    func testSecondTapWhilePendingDoesNothing() async throws {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        let hold = Hold(id: 1)
        hub.holdWrites()
        let first = Task { await store.decideHold(hold, go: true) }
        for _ in 0..<200 where store.actions["hold-1"] != .pending { try await Task.sleep(nanoseconds: 5_000_000) }
        await store.decideHold(hold, go: false)
        hub.releaseWrites()
        await first.value
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("decideHold") }, ["decideHold:1:go"])
    }

    func testConflictMeansAlreadyDecidedAndRefreshes() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        hub.writeError = .conflict("hold already decided")
        hub.holdsData = hub.holdsData.filter { $0.id != 1 }       // the Mac decided it first
        let callsBefore = hub.calls.filter { $0 == "holds" }.count

        await store.decideHold(Hold(id: 1), go: true)

        XCTAssertEqual(store.actions["hold-1"], .alreadyDecided("hold already decided"), "conflict survives the queue refresh until dismissed")
        XCTAssertNotNil(store.notice)
        XCTAssertEqual(store.conflictItem?.id, "hold-1")
        XCTAssertFalse(store.items.contains { $0.id == "hold-1" })
        XCTAssertGreaterThan(hub.calls.filter { $0 == "holds" }.count, callsBefore, "refreshed after the 409")
    }

    func testFailureKeepsTheItemAndShowsTheReason() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        hub.writeError = .forbidden("operator permission required")
        await store.decideHold(Hold(id: 1), go: true)
        XCTAssertEqual(store.actions["hold-1"], .failed("operator permission required"))
        XCTAssertTrue(store.items.contains { $0.id == "hold-1" })
    }

    func testDroppedConnectionReconcilesBeforeReportingFailure() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        hub.writeError = .timeout(op: "op-1")
        hub.outcome = OpOutcome(status: "committed", code: 200)
        hub.holdsData = hub.holdsData.filter { $0.id != 1 }
        await store.decideHold(Hold(id: 1), go: true)
        XCTAssertTrue(hub.calls.contains("reconcile:op-1"))
        XCTAssertNil(store.actions["hold-1"], "the decision landed, so no error is shown")
        XCTAssertFalse(store.items.contains { $0.id == "hold-1" })
    }

    func testDroppedConnectionWithUnknownOutcomeIsAnHonestFailure() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        hub.writeError = .offline(op: "op-2")
        await store.decideHold(Hold(id: 1), go: false)
        guard case .failed(let msg)? = store.actions["hold-1"] else { return XCTFail("expected failure") }
        XCTAssertTrue(msg.contains("No answer"))
        XCTAssertTrue(store.items.contains { $0.id == "hold-1" })
    }

    func testProposalGateAndReplyCallTheRightEndpoints() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        await store.decideProposal(Proposal(id: 4), approve: false, note: "too broad")
        await store.resolveGate(VerifyGate(id: 9, project: "crm"), as: .waived, note: "n/a")
        await store.reply(to: BusMessage(id: 30, from: "claude:trantor", project: "trantor", kind: "ask"), text: "go")
        XCTAssertTrue(hub.calls.contains("decideProposal:4:denied:too broad"))
        XCTAssertTrue(hub.calls.contains("resolveGate:9:waived"))
        XCTAssertTrue(hub.calls.contains("send:claude:trantor:re=30:go"))
    }

    func testFailedRefreshKeepsDataAndMarksItStale() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, identity: "person:operator", authenticator: StubAuthenticator())
        await store.refresh()
        let count = store.items.count
        hub.readError = .offline(op: nil)
        await store.refresh()
        XCTAssertEqual(store.items.count, count)
        XCTAssertTrue(store.freshness.isStale)
        XCTAssertNotNil(store.freshness.staleSince)
    }

    func testAuthorizationFailureKeepsTypedRecovery() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, authenticator: StubAuthenticator())
        await store.refresh()
        hub.readError = .unauthorized("key expired")
        await store.refresh()
        XCTAssertEqual(store.freshness.failure?.recovery, .pairAgain)
        XCTAssertFalse(store.items.isEmpty)
    }

    func testFailedWriteSurvivesPollingAndCanRetry() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, authenticator: StubAuthenticator())
        await store.refresh()
        hub.writeError = .forbidden("operator permission required")
        await store.decideHold(Hold(id: 1), go: true)
        await store.refresh()
        XCTAssertEqual(store.actions["hold-1"], .failed("operator permission required"))
        hub.writeError = nil
        hub.holdsData.removeAll { $0.id == 1 }
        await store.decideHold(Hold(id: 1), go: true)
        XCTAssertFalse(store.items.contains { $0.id == "hold-1" })
        XCTAssertNil(store.actions["hold-1"])
    }

    func testWhitespaceReplyDoesNotAuthenticateOrWrite() async {
        let hub = seededHub()
        let auth = StubAuthenticator()
        let store = DecisionsStore(api: hub, authenticator: auth)
        await store.reply(to: BusMessage(id: 30, kind: "ask"), text: " \n\t ")
        XCTAssertEqual(auth.calls, 0)
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("send:") })
    }

    func testAuthenticatingNamesMethodAndBlocksAnotherTapBeforeAnyWrite() async {
        let hub = seededHub()
        let auth = WaitingDecisionAuthenticator()
        let store = DecisionsStore(api: hub, authenticator: auth)
        store.authenticationMethod = { "Face ID" }
        let first = Task { await store.decideHold(Hold(id: 1), go: true) }
        for _ in 0..<200 where auth.continuation == nil { await Task.yield() }
        XCTAssertNotNil(auth.continuation)
        XCTAssertEqual(store.actions["hold-1"], .authenticating("Face ID"))
        await store.decideHold(Hold(id: 1), go: false)
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("decideHold") })
        auth.continuation?.resume(returning: false)
        await first.value
        XCTAssertEqual(store.actions["hold-1"], .failed("Not confirmed"))
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("decideHold") })
    }

    func testConflictDoesNotPermitRepeatedAffirmativeWrite() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, authenticator: StubAuthenticator())
        hub.writeError = .conflict("decided on Mac")
        await store.decideHold(Hold(id: 1), go: true)
        await store.decideHold(Hold(id: 1), go: true)
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("decideHold") }.count, 1)
        XCTAssertEqual(store.actions["hold-1"], .alreadyDecided("decided on Mac"))
        store.dismissNote(for: "hold-1")
        XCTAssertEqual(store.actions["hold-1"], .alreadyDecided("decided on Mac"))
        hub.holdsData.removeAll { $0.id == 1 }
        await store.refresh()
        store.dismissNote(for: "hold-1")
        XCTAssertNil(store.actions["hold-1"])
        XCTAssertEqual(store.confirmedWriteCount, 0)
    }

    func testAcceptedWriteWithFailedRefreshCannotBeSentAgain() async {
        let hub = seededHub()
        let store = DecisionsStore(api: hub, authenticator: StubAuthenticator())
        await store.refresh()
        hub.readError = .offline(op: nil)
        await store.decideHold(Hold(id: 1), go: true)
        XCTAssertTrue(store.freshness.isStale)
        XCTAssertEqual(store.actions["hold-1"], .confirmed)
        XCTAssertEqual(store.confirmedWriteCount, 1)
        store.dismissNote(for: "hold-1")
        XCTAssertEqual(store.actions["hold-1"], .confirmed)
        await store.decideHold(Hold(id: 1), go: true)
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("decideHold") }.count, 1)
    }

    func testInboxFailureRetainsCachedQuestionsAndNewHoldsWithoutClaimingFresh() async throws {
        let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent(".agent-bus-out/14972/partial-\(UUID().uuidString)")
        let cache = StoreCache(directory: dir)
        defer { cache.clear() }
        let saved = Date(timeIntervalSince1970: 100)
        cache.save([DecisionCacheRow(DecisionItem(kind: .ask(BusMessage(id: 30, to: "owner", text: "Keep question", kind: "ask"))))],
                   name: "decisions", at: saved)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [DecisionsInboxFailureProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let signer = try Signer(rawPrivateKey: Data((0..<32).map { UInt8($0) }))
        let api = HubAPI(baseURL: URL(string: "https://decisions.invalid")!, signer: signer, session: session)
        let store = DecisionsStore(api: api, cache: cache, authenticator: StubAuthenticator())
        await store.refresh()
        XCTAssertEqual(store.items.map(\.id), ["hold-7", "ask-30"])
        XCTAssertTrue(store.freshness.isStale)
        XCTAssertEqual(store.freshness.lastUpdated, saved)
        XCTAssertEqual(store.freshness.failure?.recovery, .openSettings)
    }

    func testCacheRestoresLastQueueMarkedStale() async throws {
        let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent(".agent-bus-out/14972/cache-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = StoreCache(directory: dir)
        let first = DecisionsStore(api: seededHub(), identity: "person:operator", cache: cache, authenticator: StubAuthenticator())
        await first.refresh()

        let second = DecisionsStore(api: nil, identity: "person:operator", cache: cache, authenticator: StubAuthenticator())
        XCTAssertEqual(second.items.map(\.id), first.items.map(\.id))
        XCTAssertTrue(second.freshness.isStale, "cached data is unconfirmed until the hub answers")
        XCTAssertNotNil(second.freshness.staleSince)
    }
}
