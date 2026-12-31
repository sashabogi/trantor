import CryptoKit
import XCTest
import TrantorCore
@testable import HubClient

final class LiveTransportTests: XCTestCase {
    private func makeAPI() -> HubAPI {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [StubURLProtocol.self]
        let session = URLSession(configuration: cfg)
        let signer = Signer(privateKey: Curve25519.Signing.PrivateKey())
        return HubAPI(baseURL: URL(string: "http://127.0.0.1:4199")!, signer: signer, session: session)
    }

    override func tearDown() {
        StubURLProtocol.handler = nil
        StubURLProtocol.seen = []
        super.tearDown()
    }

    func testPutAwayBringBackDoneTidyAndUndoHitExpectedRoutes() async throws {
        let api = makeAPI()
        StubURLProtocol.reset { req, _ in
            let path = req.url?.path ?? ""
            switch path {
            case "/live/done":
                return .init(status: 200, body: #"{"items":[{"id":"i1","project":"alpha","title":"Shot","state":"done","putAway":{"by":"phone","at":1000,"reason":"put_away","detail":""}}],"total":1}"#)
            case "/live/tidy":
                if req.httpMethod == "GET" {
                    return .init(status: 200, body: ##"{"items":[{"project":"alpha","id":"i2","title":"Old","reason":"card_done","detail":"#42"}],"total":1,"projects":1}"##)
                }
                return .init(status: 200, body: #"{"ok":true,"batchId":"b-1","count":1}"#)
            case "/live/tidy/undo":
                return .init(status: 200, body: #"{"ok":true,"batchId":"b-1","count":1}"#)
            case "/live/put-away":
                return .init(status: 200, body: #"{"item":{"id":"i1","project":"alpha","title":"Shot","state":"done","putAway":{"by":"phone","at":1000,"reason":"put_away","detail":""}}}"#)
            case "/live/bring-back":
                return .init(status: 200, body: #"{"item":{"id":"i1","project":"alpha","title":"Shot","state":"done","putAway":null}}"#)
            default:
                return .init(status: 200, body: "{}")
            }
        }

        let done = try await api.liveDone(query: "shot")
        XCTAssertEqual(done?.total, 1)
        XCTAssertEqual(done?.items.first?.putAway?.reason, .putAway)

        let preview = try await api.liveTidyPreview()
        XCTAssertEqual(preview?.total, 1)
        XCTAssertEqual(preview?.items.first?.reason, .cardDone)

        let put = try await api.livePutAway(project: "alpha", id: "i1", reason: .putAway)
        XCTAssertEqual(put?.putAway?.reason, .putAway)

        let back = try await api.liveBringBack(project: "alpha", id: "i1")
        XCTAssertNil(back?.putAway)

        let applied = try await api.liveTidyApply(keep: [(project: "beta", id: "keep-me")])
        XCTAssertEqual(applied?.batchId, "b-1")
        XCTAssertEqual(applied?.count, 1)

        let undone = try await api.liveTidyUndo(batchId: "b-1")
        XCTAssertEqual(undone?.count, 1)
    }

    func testOldHub404ReturnsNilGracefully() async throws {
        let api = makeAPI()
        StubURLProtocol.reset { _, _ in
            .init(status: 404, body: #"{"error":"not found"}"#)
        }
        let done = try await api.liveDone(query: "")
        let tidy = try await api.liveTidyPreview()
        let put = try await api.livePutAway(project: "alpha", id: "i1", reason: .putAway)
        XCTAssertNil(done)
        XCTAssertNil(tidy)
        XCTAssertNil(put)
    }
}
