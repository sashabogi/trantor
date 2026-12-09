import HubClient
import XCTest
@testable import Trantor

@MainActor
final class IOSFleetActivityLifecycleTests: XCTestCase {
    func testTokenRotationAndUnregisterUseLatestToken() async {
        let suite = "i7-activity-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let lifecycle = FleetActivityRegistration(defaults: defaults)
        let requests = RequestLog()
        SystemURLProtocol.handler = { request, _ in requests.append(request.url!.path); return (200, "{}") }
        let api = SystemURLProtocol.api()
        await lifecycle.register(id: "one", token: "first", api: api)
        await lifecycle.register(id: "one", token: "first", api: api)
        await lifecycle.register(id: "one", token: "rotated", api: api)
        XCTAssertEqual(lifecycle.tokens, ["one": "rotated"])
        await lifecycle.unregister(id: "one", api: api)
        XCTAssertTrue(lifecycle.tokens.isEmpty)
        XCTAssertEqual(requests.values, ["/device/live-activity/register", "/device/live-activity/register", "/device/live-activity/unregister"])
    }

    func testFailedRegistrationPersistsForRelaunchAndForgetClearsLocalState() async {
        let suite = "i7-activity-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let lifecycle = FleetActivityRegistration(defaults: defaults)
        var reported = ""
        lifecycle.report = { reported = $0 }
        SystemURLProtocol.handler = { _, _ in (409, #"{"error":"APNs not configured"}"#) }
        await lifecycle.register(id: "one", token: "token", api: SystemURLProtocol.api())
        XCTAssertFalse(reported.isEmpty)
        let relaunched = FleetActivityRegistration(defaults: defaults)
        XCTAssertEqual(relaunched.tokens, ["one": "token"])
        relaunched.clearLocal()
        XCTAssertTrue(relaunched.tokens.isEmpty)
    }
}
