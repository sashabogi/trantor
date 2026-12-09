import XCTest
import HubClient
@testable import TrantorStore

/// #14852: the phone never registered its current APNs token and nothing said so. Registration
/// goes through whatever client the stores use, and every outcome lands in a status line.
@MainActor
final class PushRegistrationTests: XCTestCase {
    private let token = String(repeating: "4f", count: 32)

    func testRegistersThroughTheBoundClientWhateverItIs() async {
        let hub = StubHub()
        let model = AppModel(stub: hub)
        await model.registerPush(token: token, environment: "production", bundleId: "ai.trantor.companion")
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("registerDevice") }, ["registerDevice:\(token):production"],
                       "a non-HubAPI client still registers; the old `as? HubAPI` cast skipped it silently")
        guard case .registered(let registered, _) = model.push.status else {
            return XCTFail("expected registered, got \(model.push.status)")
        }
        XCTAssertEqual(registered, token)
        XCTAssertTrue(model.push.isHealthy)
        XCTAssertTrue(model.push.summary.hasPrefix("Registered token 4f4f4f4f…"), model.push.summary)
    }

    func testAHubRefusalShowsInTheStatus() async {
        let hub = StubHub()
        hub.writeError = .forbidden("no devices for you")
        let model = AppModel(stub: hub)
        await model.registerPush(token: token, environment: "production", bundleId: "ai.trantor.companion")
        guard case .failed(_, let message, _) = model.push.status else {
            return XCTFail("expected failed, got \(model.push.status)")
        }
        XCTAssertEqual(message, "no devices for you")
        XCTAssertFalse(model.push.isHealthy)
        XCTAssertTrue(model.push.summary.contains("failed"), model.push.summary)
    }

    func testANewTokenAfterAFailureRecovers() async {
        let hub = StubHub()
        hub.writeError = .offline(op: nil)
        let model = AppModel(stub: hub)
        await model.registerPush(token: token, environment: "production", bundleId: "b")
        XCTAssertFalse(model.push.isHealthy)
        hub.writeError = nil
        await model.registerPush(token: token, environment: "production", bundleId: "b")
        XCTAssertTrue(model.push.isHealthy, "the next foreground retries and clears the failure")
    }

    func testNoTokenOrNoPairingSaysSo() async {
        let push = PushRegistration()
        await push.register(token: nil, client: StubHub(), hub: nil, environment: "production",
                            bundleId: "b", name: "n", mutedProjects: [])
        XCTAssertEqual(push.status, .waitingForToken)
        await push.register(token: token, client: nil, hub: nil, environment: "production",
                            bundleId: "b", name: "n", mutedProjects: [])
        XCTAssertEqual(push.status, .notPaired)
        push.noteAuthorization(granted: false, hasToken: true)
        XCTAssertEqual(push.status, .notAllowed)
        push.noteTokenFailure("no valid aps-environment entitlement")
        XCTAssertTrue(push.summary.contains("aps-environment"), push.summary)
    }

    func testUnregisterGoesThroughTheBoundClientAfterRegistration() async throws {
        let hub = StubHub()
        let model = AppModel(stub: hub)
        await model.registerPush(token: token, environment: "sandbox", bundleId: "b")
        try await model.unregisterPush(token: token)
        XCTAssertEqual(hub.calls.filter { $0.contains("egisterDevice") },
                       ["registerDevice:\(token):sandbox", "unregisterDevice:\(token)"])
    }

    /// The app target has no unit-test reach into PushRegistrar, so pin the shape that broke.
    func testTheAppRegistrarNeverCastsToAConcreteClient() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("App/PushRegistrar.swift")
        let text = try String(contentsOf: source, encoding: .utf8)
        XCTAssertFalse(text.contains("as? HubAPI"), "registration must work for every HubServing client")
        XCTAssertTrue(text.contains("model.registerPush("), "the app registers through AppModel")
    }
}
