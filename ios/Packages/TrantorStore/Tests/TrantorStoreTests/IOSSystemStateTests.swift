import HubClient
import TrantorCore
import XCTest
@testable import TrantorStore

@MainActor
final class IOSSystemStateTests: XCTestCase {
    func testActivityDecodesHubEpochAndNullablePrivateState() throws {
        let payload = #"{"schemaVersion":1,"state":"needs-you","workingCount":null,"needsYouCount":1,"additionalWorkingCount":null,"startedAt":1796680000,"confirmedAt":1796680010,"targetRef":"opaque","project":null,"seat":null,"vendor":null}"#
        let state = try JSONDecoder().decode(FleetActivityState.self, from: Data(payload.utf8))
        XCTAssertEqual(state.word, "Needs you")
        XCTAssertNil(state.workingCount)
        XCTAssertEqual(state.startedAt, 1796680000)
        XCTAssertEqual(state.destinationURL?.absoluteString, "trantor://notification?ref=opaque")
        XCTAssertNil(state.project)
    }

    func testUnknownNeverEndsAndConfirmedIdleEnds() {
        let fresh = Freshness(lastUpdated: Date())
        XCTAssertEqual(FleetActivityState.derive(peers: [], decisions: [], fleet: Freshness(), queue: fresh, privatePreviews: false).state, "unavailable")
        let idle = FleetActivityState.derive(peers: [], decisions: [], fleet: fresh, queue: fresh, privatePreviews: false)
        XCTAssertEqual(idle.state, "ended")
        XCTAssertEqual(idle.workingCount, 0)
        var stale = fresh
        stale.failed("Offline")
        let unknown = FleetActivityState.derive(peers: [], decisions: [], fleet: stale, queue: fresh, privatePreviews: false)
        XCTAssertEqual(unknown.word, "Unavailable")
        XCTAssertNil(unknown.workingCount)
    }

    func testNeedsYouWinsAndPrivacyRemovesIdentity() throws {
        let fresh = Freshness(lastUpdated: Date())
        let peer = Peer(session: "secret-seat", online: true, status: "working", project: "secret-project", llm: "codex")
        let decision = DecisionItem(kind: .hold(Hold(id: 8, project: "secret-project", file: "secret-file")))
        let state = FleetActivityState.derive(peers: [peer], decisions: [decision], fleet: fresh, queue: fresh, privatePreviews: true)
        XCTAssertEqual(state.state, "needs-you")
        XCTAssertEqual(state.needsYouCount, 1)
        XCTAssertNil(state.seat)
        XCTAssertNil(state.project)
        XCTAssertNil(state.vendor)
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(state), as: UTF8.self).contains("secret"))
        var later = state
        later.confirmedAt += 30
        XCTAssertTrue(later.hasSamePresentation(as: state))
        later.needsYouCount = 2
        XCTAssertFalse(later.hasSamePresentation(as: state))
    }

    func testPreferencesPersistAndInvalidHubDoesNotNormalize() {
        let name = "i7-settings-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let store = SettingsStore(defaults: defaults, keyStore: InMemoryKeyStore())
        XCTAssertTrue(store.privatePreviews)
        store.calmMotion = true
        store.privatePreviews = false
        store.notifyHolds = false
        store.toggleMute("project")
        let restored = SettingsStore(defaults: defaults, keyStore: InMemoryKeyStore())
        XCTAssertTrue(restored.calmMotion)
        XCTAssertFalse(restored.privatePreviews)
        XCTAssertFalse(restored.notifyHolds)
        XCTAssertEqual(restored.mutedProjects, ["project"])
        XCTAssertNil(SettingsStore.normalizeHub("file:///tmp/hub"))
        XCTAssertNil(SettingsStore.normalizeHub("https://user:password@hub.example"))
        XCTAssertEqual(SettingsStore.normalizeHub(" hub.example/ ")?.absoluteString, "http://hub.example")
    }

    func testFailedPairPreservesCredentialsAndForgetClearsRememberedHub() async {
        let name = "i7-pair-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let hub = StubHub()
        let store = SettingsStore(defaults: defaults, keyStore: InMemoryKeyStore(), makeAPI: { _, _ in hub })
        await store.pair(hub: "https://hub.example", token: "invite", deviceName: "phone")
        XCTAssertTrue(store.isPaired)
        let key = store.publicKeyHex
        hub.writeError = .forbidden("Invite expired")
        await store.pair(hub: "https://other.example", token: "expired", deviceName: "new")
        XCTAssertEqual(store.publicKeyHex, key)
        XCTAssertEqual(store.hubURL?.host, "hub.example")
        if case .failed(let message) = store.pairing { XCTAssertTrue(message.contains("Invite expired")) }
        else { XCTFail("Expired invite must stay a failure") }
        store.knownPublicHub = URL(string: "https://remembered.example")
        store.unpair()
        XCTAssertNil(store.knownPublicHub)
        XCTAssertNil(store.publicKeyHex)
    }
}
