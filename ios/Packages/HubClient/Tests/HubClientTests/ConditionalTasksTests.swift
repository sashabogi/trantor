import XCTest
@testable import HubClient

final class ConditionalTasksTests: XCTestCase {
    func testUnchangedAndChangedBoardReads() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let api = HubAPI(baseURL: URL(string: "http://hub:4477")!,
                         signer: try Signer(rawPrivateKey: Data(repeating: 1, count: 32)),
                         session: URLSession(configuration: config))
        StubURLProtocol.reset { request, _ in
            if request.url?.query?.contains("since=one") == true {
                return .init(status: 200, body: #"{"rev":"one","unchanged":true}"#)
            }
            return .init(status: 200, body: #"{"tasks":[{"id":1,"title":"first"}],"rev":"one"}"#)
        }
        let first = try await api.tasks(project: "p")
        let unchanged = try await api.tasks(project: "p")
        XCTAssertEqual(first, unchanged)
        XCTAssertTrue(StubURLProtocol.seen.last?.0.url?.query?.contains("since=one") == true)
        StubURLProtocol.reset { _, _ in .init(status: 200, body: #"{"tasks":[],"rev":"two"}"#) }
        let changed = try await api.tasks(project: "p")
        XCTAssertTrue(changed.isEmpty)
        _ = try await api.tasks(project: "other")
        XCTAssertFalse(StubURLProtocol.seen.last?.0.url?.query?.contains("since=") == true)
    }
}
