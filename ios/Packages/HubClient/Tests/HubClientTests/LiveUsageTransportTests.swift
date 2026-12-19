import Foundation
import XCTest
@testable import HubClient
import TrantorCore

final class LiveUsageTransportTests: XCTestCase {
    func testDesktopBalanceEndpointIsMachineKeyedAndDecodesEveryWindow() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let signer = try Signer(rawPrivateKey: Data((0..<32).map { UInt8($0) }))
        let api = HubAPI(baseURL: URL(string: "http://127.0.0.1:4477")!, signer: signer,
                         session: URLSession(configuration: config))
        StubURLProtocol.reset { request, _ in
            XCTAssertEqual(request.url?.path, "/balances")
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems
            XCTAssertEqual(query?.first(where: { $0.name == "machine" })?.value, "Mac & Desk")
            return .init(status: 200, body: #"{"ts":200000,"entries":[{"provider":"claude","kind":"windows","windows":[{"name":"5h","usedPct":12,"resetsAt":500000},{"name":"7d","usedPct":49,"resetsAt":900000},{"name":"Fable","usedPct":40,"observedAt":1,"stale":true}]}]}"#)
        }
        let result = try await api.balances(machine: "Mac & Desk")
        XCTAssertEqual(result.ts, 200000)
        XCTAssertEqual(result.entries.first?.windows.map(\.usedPct), [12, 49, 40])
        XCTAssertEqual(result.entries.first?.windows.last?.stale, true)
        XCTAssertEqual(StubURLProtocol.seen.count, 1)
    }

    func testNextReadUsesUpdatedHubSnapshot() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let signer = try Signer(rawPrivateKey: Data((0..<32).map { UInt8($0) }))
        let api = HubAPI(baseURL: URL(string: "http://127.0.0.1:4477")!, signer: signer,
                         session: URLSession(configuration: config))
        StubURLProtocol.reset { _, _ in
            .init(status: 200, body: #"{"ts":1,"entries":[{"provider":"codex","windows":[{"name":"5h","usedPct":10}]}]}"#)
        }
        let first = try await api.balances(machine: "server")
        StubURLProtocol.reset { _, _ in
            .init(status: 200, body: #"{"ts":2,"entries":[{"provider":"codex","windows":[{"name":"5h","usedPct":20}]}]}"#)
        }
        let second = try await api.balances(machine: "server")
        XCTAssertEqual(first.entries.first?.windows.first?.usedPct, 10)
        XCTAssertEqual(second.entries.first?.windows.first?.usedPct, 20)
        XCTAssertEqual(second.ts, 2)
    }
}
