import Foundation
import HubClient
import TrantorCore
import XCTest
@testable import TrantorStore

@MainActor
final class TailnetOfflineTests: XCTestCase {
    private let tailnet = URL(string: "http://100.100.10.20:7331")!

    func testFailureKeepsContextThroughRetryAndClearsAfterSuccess() {
        var freshness = Freshness()
        freshness.failed(HubError.offline(op: nil))
        XCTAssertEqual(freshness.failure?.message(forHub: tailnet),
                       "Can't reach the hub. Check that Tailscale is connected.")
        XCTAssertEqual(freshness.failure?.offersTailscale(forHub: tailnet), true)
        XCTAssertEqual(freshness.failure?.recovery, .retry)
        freshness.begin(step: "Retrying")
        XCTAssertEqual(freshness.retryOf?.offersTailscale(forHub: tailnet), true)
        freshness.cancel()
        XCTAssertEqual(freshness.failure?.offersTailscale(forHub: tailnet), true)
        freshness.fresh()
        XCTAssertNil(freshness.failure)
        XCTAssertNil(freshness.retryOf)
    }

    func testOpenTailscaleOnlyForTailnetConnectivityFailures() {
        for error in [HubError.offline(op: nil), .timeout(op: nil)] {
            let failure = StoreFailure(error)
            XCTAssertTrue(failure.offersTailscale(forHub: tailnet))
            XCTAssertFalse(failure.offersTailscale(forHub: URL(string: "https://hub.example")))
            XCTAssertFalse(failure.offersTailscale(forHub: nil))
        }
        let denied = StoreFailure(HubError.unauthorized("Expired"))
        XCTAssertFalse(denied.offersTailscale(forHub: tailnet))
        XCTAssertEqual(denied.recovery, .pairAgain)
        let custom = StoreFailure(message: "Waiting for desktop.")
        XCTAssertFalse(custom.offersTailscale(forHub: tailnet))
        XCTAssertEqual(custom.message(forHub: tailnet), custom.message)
    }

    func testPairedOfflineChatShowsConnectivityBeforeWriteAccess() async {
        let hub = StubHub()
        hub.readError = .offline(op: nil)
        let store = ChatStore(project: "demo", api: hub)
        store.hubURL = tailnet
        await store.refresh()
        XCTAssertEqual(store.disabledReason, "Can't reach the hub. Check that Tailscale is connected.")
        store.hubURL = URL(string: "https://hub.example")
        XCTAssertEqual(store.disabledReason, "Can't reach the hub. Check your internet connection.")
    }

    func testOfflineAfterLiveChatDisablesSendingUntilRetrySucceeds() async {
        let hub = StubHub()
        hub.chatsData = ["demo": ChatSnapshot(session: "session", host: "studio-mac")]
        let store = ChatStore(project: "demo", api: hub)
        store.hubURL = tailnet
        store.mayWrite = { true }
        await store.refresh()
        XCTAssertNil(store.disabledReason)
        hub.readError = .timeout(op: nil)
        await store.refresh()
        XCTAssertEqual(store.disabledReason, "The hub did not answer. Is Tailscale on?")
        hub.readError = nil
        await store.refresh()
        XCTAssertNil(store.disabledReason)
    }

    func testUnpairedChatStillOffersPairing() {
        let store = ChatStore(project: "demo")
        XCTAssertEqual(store.disabledReason, "Pair with your hub to send a message.")
    }
}
