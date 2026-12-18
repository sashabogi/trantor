import XCTest
@testable import HubClient

final class SlowLineTimeoutTests: XCTestCase {
    func testBoardAndChatKeepASeparateTransferBudget() throws {
        let api = HubAPI(baseURL: URL(string: "http://hub:4477")!,
                         signer: try Signer(rawPrivateKey: Data(repeating: 1, count: 32)))
        for (method, path) in [("GET", "/tasks"), ("GET", "/session/chat"), ("POST", "/session/chat")] {
            let request = try api.makeRequest(method: method, path: path, query: [("project", "p")], body: nil)
            XCTAssertEqual(request.timeoutInterval, 60)
            XCTAssertNotNil(request.value(forHTTPHeaderField: "x-trantor-sig"))
        }
        for (method, path) in [("POST", "/session/prompt"), ("GET", "/health"), ("POST", "/task/update")] {
            let request = try api.makeRequest(method: method, path: path, query: [], body: nil)
            XCTAssertEqual(request.timeoutInterval, 20)
        }
    }
}
