import Foundation
import XCTest
@testable import HubClient

final class TailnetErrorTests: XCTestCase {
    func testTailnetConnectivityMessages() {
        let hub = URL(string: "http://100.100.10.20:7331")!
        XCTAssertEqual(HubError.offline(op: nil).userMessage(forHub: hub),
                       "Can't reach the hub. Check that Tailscale is connected.")
        XCTAssertEqual(HubError.timeout(op: nil).userMessage(forHub: hub),
                       "The hub did not answer. Is Tailscale on?")
    }

    func testPublicAndUnknownHubsDoNotMentionTailscale() {
        for hub in [URL(string: "https://hub.example"), URL(string: "http://192.168.1.2"), nil] {
            XCTAssertFalse(HubError.offline(op: nil).userMessage(forHub: hub).contains("Tailscale"))
            XCTAssertFalse(HubError.timeout(op: nil).userMessage(forHub: hub).contains("Tailscale"))
        }
    }

    func testNonConnectivityErrorKeepsItsMessage() {
        let error = HubError.forbidden("Write access required.")
        XCTAssertEqual(error.userMessage(forHub: URL(string: "http://100.100.10.20")), error.userMessage)
    }
}
