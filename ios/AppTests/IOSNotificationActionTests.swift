import CryptoKit
import Foundation
import HubClient
import TrantorCore
import TrantorStore
import UserNotifications
import XCTest
@testable import Trantor

final class SystemURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: (URLRequest, Data?) -> (Int, String) = { _, _ in (200, "{}") }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var requestBody = request.httpBody
        if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var bytes = Data(), buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                bytes.append(buffer, count: count)
            }
            requestBody = bytes
        }
        let (status, body) = Self.handler(request, requestBody)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
    static func api() -> HubAPI {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Self.self]
        return HubAPI(baseURL: URL(string: "https://fixture.invalid")!, signer: Signer(privateKey: Curve25519.Signing.PrivateKey()),
                      session: URLSession(configuration: config))
    }
}

@MainActor
final class IOSNotificationActionTests: XCTestCase {
    func testCancelledAuthenticationSendsNothing() async {
        let hub = StubHub()
        let model = AppModel(stub: hub, demo: true, authenticator: ActionAuth(allowed: false))
        model.settings.requireBiometrics = true
        let coordinator = NotificationCoordinator()
        coordinator.model = model
        await coordinator.handle(.hold(id: 7, go: true))
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("decideHold") })
        XCTAssertEqual(model.decisions.actions["hold-7"], .failed("Not confirmed"))
    }

    func testApprovedActionWritesOnceAndConflictIsSafe() async {
        let hub = StubHub()
        let model = AppModel(stub: hub, demo: true, authenticator: ActionAuth(allowed: true))
        model.settings.requireBiometrics = true
        let coordinator = NotificationCoordinator()
        coordinator.model = model
        await coordinator.handle(.hold(id: 7, go: true))
        await coordinator.handle(.hold(id: 7, go: true))
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("decideHold:7") }.count, 1)
        hub.writeError = .conflict("Already approved on Mac")
        await coordinator.handle(.proposal(id: 8, approve: true))
        XCTAssertEqual(model.decisions.actions["proposal-8"], .alreadyDecided("Already approved on Mac"))
        XCTAssertEqual(model.selectedDecision, "proposal-8")
        XCTAssertEqual(model.decisions.confirmedWriteCount, 1)
    }

    func testForegroundHasNoDuplicateBannerAndDeclineIsNotDestructive() {
        XCTAssertTrue(NotificationCoordinator.foregroundPresentation.isEmpty)
        for category in NotificationRouter.categories() {
            XCTAssertTrue(category.actions.allSatisfy { $0.options.contains(.authenticationRequired) })
            XCTAssertTrue(category.actions.allSatisfy { $0.options.contains(.foreground) })
            XCTAssertFalse(category.actions.contains { $0.options.contains(.destructive) })
        }
    }

    func testPrivateTapAuthenticatesBeforeResolvingAndRoutesExactItem() async {
        let model = AppModel(stub: StubHub(), demo: true)
        model.decisions.api = SystemURLProtocol.api()
        let coordinator = NotificationCoordinator()
        coordinator.model = model
        let calls = RequestLog()
        SystemURLProtocol.handler = { request, body in
            calls.append(request.url!.path)
            return (200, #"{"kind":"gate","id":42,"project":"p"}"#)
        }
        coordinator.authenticate = { false }
        await coordinator.handle(.resolve(ref: "private", action: UNNotificationDefaultActionIdentifier))
        XCTAssertTrue(calls.values.isEmpty)
        coordinator.authenticate = { true }
        await coordinator.handle(.resolve(ref: "private", action: UNNotificationDefaultActionIdentifier))
        XCTAssertEqual(calls.values.first, "/notification/resolve")
        XCTAssertEqual(model.selectedDecision, "gate-42")
    }

    func testPrivateGateActionUsesResolvedProject() async {
        let model = AppModel(stub: StubHub(), demo: true, authenticator: ActionAuth(allowed: true))
        model.decisions.api = SystemURLProtocol.api()
        let coordinator = NotificationCoordinator()
        coordinator.model = model
        coordinator.authenticate = { true }
        let calls = RequestLog()
        SystemURLProtocol.handler = { request, body in
            calls.append(request.url!.path)
            if request.url?.path == "/notification/resolve" { return (200, #"{"kind":"gate","id":9,"project":"resolved-project"}"#) }
            if request.url?.path == "/verify-gate", let body {
                let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
                calls.append(json?["project"] as? String ?? "missing-project")
            }
            return (200, "{}")
        }
        let command = NotificationRouter.command(actionIdentifier: "GATE_VERIFIED", userInfo: ["v": 2, "ref": "opaque", "kind": "gate", "id": 9])!
        await coordinator.handle(command)
        XCTAssertTrue(calls.values.contains("/verify-gate"))
        XCTAssertTrue(calls.values.contains("resolved-project"))
        XCTAssertEqual(model.selectedDecision, "gate-9")
    }

    func testSuspendedActionWaitsForActiveSceneBeforeAuthentication() async {
        let hub = StubHub()
        let model = AppModel(stub: hub, demo: true, authenticator: ActionAuth(allowed: true))
        let coordinator = NotificationCoordinator()
        coordinator.model = model
        await coordinator.receive(.hold(id: 12, go: false), active: false)
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("decideHold") })
        XCTAssertNotNil(coordinator.pending)
        await coordinator.resumePending()
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("decideHold:12") }.count, 1)
        XCTAssertNil(coordinator.pending)
    }

    func testPendingTargetSurvivesPairingAndPrivateClearMatchesReference() async {
        let model = AppModel(stub: StubHub())
        let coordinator = NotificationCoordinator()
        coordinator.model = model
        await coordinator.handle(.target(NotificationTarget(kind: "hold", id: "18", project: "p")))
        XCTAssertNotNil(coordinator.pending)
        let ready = AppModel(stub: StubHub(), demo: true)
        coordinator.model = ready
        await coordinator.resumePending()
        XCTAssertEqual(ready.selectedDecision, "hold-18")
        XCTAssertNil(coordinator.pending)
        let clear = NotificationClear(userInfo: ["aps": ["content-available": 1], "kind": "ask", "ref": "ref-one"])
        XCTAssertEqual(clear?.matches(["kind": "ask", "ref": "ref-one"]), true)
        XCTAssertEqual(clear?.matches(["kind": "ask", "ref": "ref-two"]), false)
    }
}

struct ActionAuth: Authenticator {
    let allowed: Bool
    func authenticate() async -> Bool { allowed }
}

final class RequestLog: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String] = []
    func append(_ value: String) { lock.lock(); defer { lock.unlock() }; entries.append(value) }
    var values: [String] { lock.lock(); defer { lock.unlock() }; return entries }
}
