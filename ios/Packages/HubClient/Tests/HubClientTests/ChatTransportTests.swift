import CryptoKit
import XCTest
import TrantorCore
@testable import HubClient

final class ChatTransportTests: XCTestCase {
    func testTargetedPromptKeepsSessionAndUsesANewOperationForResend() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChatURLProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let api: any HubServing = HubAPI(baseURL: URL(string: "https://hub.example")!, signer: Signer(privateKey: Curve25519.Signing.PrivateKey()), session: session)
        ChatURLProtocol.reset()
        let photo = PromptAttachment(name: "photo.jpg", jpegData: Data([1, 2, 3]))
        _ = try await api.sendPrompt(project: "demo", session: "s1", text: "Continue", attachments: [photo])
        _ = try await api.sendPrompt(project: "demo", session: "s2", text: "Continue", attachments: [photo])
        let bodies = try ChatURLProtocol.requests.map { request in
            try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.1)) as? [String: Any])
        }
        XCTAssertEqual(bodies.count, 2)
        XCTAssertEqual(bodies[0]["session"] as? String, "s1")
        XCTAssertEqual(bodies[1]["session"] as? String, "s2")
        XCTAssertEqual(bodies[1]["project"] as? String, "demo")
        XCTAssertEqual(bodies[1]["text"] as? String, "Continue")
        XCTAssertNotEqual(bodies[0]["_op"] as? String, bodies[1]["_op"] as? String)
        let attachments = try XCTUnwrap(bodies[1]["attachments"] as? [[String: String]])
        XCTAssertEqual(attachments.first?["data"], photo.dataBase64)
    }

    func testControlRequestNamesSessionAndDial() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChatURLProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let api = HubAPI(baseURL: URL(string: "https://hub.example")!, signer: Signer(privateKey: Curve25519.Signing.PrivateKey()), session: session)
        ChatURLProtocol.reset()
        let receipt = try await api.changeSessionControl(project: "demo", session: "s1", dial: .permission, value: "auto")
        XCTAssertEqual(receipt.status, "queued")
        let request = try XCTUnwrap(ChatURLProtocol.requests.first)
        XCTAssertEqual(request.0.url?.path, "/session/control")
        XCTAssertEqual(request.0.httpMethod, "POST")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.1)) as? [String: Any])
        XCTAssertEqual(body["project"] as? String, "demo")
        XCTAssertEqual(body["session"] as? String, "s1")
        XCTAssertEqual(body["dial"] as? String, "permission")
        XCTAssertEqual(body["value"] as? String, "auto")
        XCTAssertNil(body["text"])
        XCTAssertNotNil(request.0.value(forHTTPHeaderField: "x-trantor-sig"))
    }

    func testChatAndPromptRoutesSignExactWireAndCreateOperationID() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChatURLProtocol.self]
        let key = Curve25519.Signing.PrivateKey()
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let api = HubAPI(baseURL: URL(string: "https://hub.example")!, signer: Signer(privateKey: key), session: session)
        ChatURLProtocol.reset()
        let chat = try await api.chat(project: "a & b", after: -1)
        XCTAssertEqual(chat.session, "s1")
        let receipt = try await api.sendPrompt(project: "a & b", text: "Please continue")
        XCTAssertEqual(receipt.status, "queued")
        let status = try await api.promptStatus(id: receipt.id)
        XCTAssertEqual(status.status, "delivered")
        _ = try await api.answer(project: "a & b", session: "session-1", toolId: "tool-7", answers: [
            .init(picks: [0, 2], other: "Another idea"),
        ])
        _ = try await api.answer(project: "a & b", session: "session-1", toolId: "tool-8", answers: [
            .init(picks: [1]), .init(picks: [0, 2], other: "Kiwi"), .init(other: "Oslo"),
        ])
        let requests = ChatURLProtocol.requests
        XCTAssertEqual(requests.count, 5)
        XCTAssertEqual(requests[0].0.url?.query, "after=-1&project=a%20%26%20b")
        XCTAssertEqual(requests[1].0.httpMethod, "POST")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(requests[1].1)) as? [String: Any])
        XCTAssertEqual(json["project"] as? String, "a & b")
        XCTAssertEqual(json["text"] as? String, "Please continue")
        XCTAssertNotNil(UUID(uuidString: try XCTUnwrap(json["_op"] as? String)))
        XCTAssertEqual(requests[2].0.url?.query, "id=77")
        XCTAssertEqual(requests[3].0.url?.path, "/session/answer")
        let answer = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(requests[3].1)) as? [String: Any])
        XCTAssertEqual(answer["project"] as? String, "a & b")
        XCTAssertEqual(answer["session"] as? String, "session-1")
        XCTAssertEqual(answer["toolId"] as? String, "tool-7")
        XCTAssertNil(answer["picks"], "the phone posts answers[], never the old top-level picks")
        XCTAssertNil(answer["other"], "the phone posts answers[], never the old top-level other")
        let oneEntry = try XCTUnwrap(answer["answers"] as? [[String: Any]])
        XCTAssertEqual(oneEntry.count, 1)
        XCTAssertEqual(oneEntry[0]["picks"] as? [Int], [0, 2])
        XCTAssertEqual(oneEntry[0]["other"] as? String, "Another idea")
        XCTAssertNotNil(UUID(uuidString: try XCTUnwrap(answer["_op"] as? String)))
        let multi = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(requests[4].1)) as? [String: Any])
        XCTAssertEqual(multi["toolId"] as? String, "tool-8")
        let threeEntries = try XCTUnwrap(multi["answers"] as? [[String: Any]])
        XCTAssertEqual(threeEntries.count, 3)
        XCTAssertEqual(threeEntries[0]["picks"] as? [Int], [1])
        XCTAssertNil(threeEntries[0]["other"])
        XCTAssertEqual(threeEntries[1]["picks"] as? [Int], [0, 2])
        XCTAssertEqual(threeEntries[1]["other"] as? String, "Kiwi")
        XCTAssertEqual(threeEntries[2]["picks"] as? [Int], [])
        XCTAssertEqual(threeEntries[2]["other"] as? String, "Oslo")
        XCTAssertNil(multi["picks"])
        XCTAssertNotEqual(answer["_op"] as? String, multi["_op"] as? String)
        for (request, body) in requests {
            let url = try XCTUnwrap(request.url)
            let path = url.path + (url.query.map { "?" + $0 } ?? "")
            let timestamp = try XCTUnwrap(Int64(try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-ts"))))
            let nonce = try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-nonce"))
            let canonical = Signer.canonicalString(method: request.httpMethod ?? "GET", path: path, hash: Signer.bodyHash(body), ts: timestamp, nonce: nonce)
            let signature = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-sig"))))
            XCTAssertTrue(key.publicKey.isValidSignature(signature, for: Data(canonical.utf8)))
        }
    }

    /// #15142: a prompt choice rides /session/answer with the prompt id as toolId; cancel posts the id.
    func testPromptChoiceAndCancelPostSignedBodies() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChatURLProtocol.self]
        let key = Curve25519.Signing.PrivateKey()
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let api = HubAPI(baseURL: URL(string: "https://hub.example")!, signer: Signer(privateKey: key), session: session)
        ChatURLProtocol.reset()
        let receipt = try await api.answer(project: "a & b", session: "session-1", promptId: "prompt_abc", choice: "deny")
        XCTAssertEqual(receipt.id, "77")
        let cancelled = try await api.cancelPrompt(id: "77")
        XCTAssertEqual(cancelled.id, "77")
        let requests = ChatURLProtocol.requests
        XCTAssertEqual(requests.map { $0.0.url?.path }, ["/session/answer", "/session/prompt/cancel"])
        let answer = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(requests[0].1)) as? [String: Any])
        XCTAssertEqual(answer["project"] as? String, "a & b")
        XCTAssertEqual(answer["session"] as? String, "session-1")
        XCTAssertEqual(answer["toolId"] as? String, "prompt_abc")
        XCTAssertEqual(answer["choice"] as? String, "deny")
        XCTAssertNil(answer["answers"], "a choice never rides with picks")
        XCTAssertNotNil(UUID(uuidString: try XCTUnwrap(answer["_op"] as? String)))
        let cancel = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(requests[1].1)) as? [String: Any])
        XCTAssertEqual(cancel["id"] as? String, "77")
        for (request, body) in requests {
            XCTAssertEqual(request.httpMethod, "POST")
            let path = try XCTUnwrap(request.url).path
            let timestamp = try XCTUnwrap(Int64(try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-ts"))))
            let nonce = try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-nonce"))
            let canonical = Signer.canonicalString(method: "POST", path: path, hash: Signer.bodyHash(body), ts: timestamp, nonce: nonce)
            let signature = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-sig"))))
            XCTAssertTrue(key.publicKey.isValidSignature(signature, for: Data(canonical.utf8)))
        }
    }

    /// #15328: every pending row in one signed GET, and a 429 carries the hub's Retry-After.
    func testBatchedPromptStatusAndRateLimit() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChatURLProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let api = HubAPI(baseURL: URL(string: "https://hub.example")!, signer: Signer(privateKey: Curve25519.Signing.PrivateKey()), session: session)
        ChatURLProtocol.reset()
        let statuses = try await api.promptStatuses(project: "a & b", ids: ["77", "78"])
        XCTAssertEqual(statuses.map(\.id), ["77", "78"])
        XCTAssertEqual(statuses[0].status, "delivered")
        XCTAssertTrue(statuses[1].held)
        XCTAssertEqual(statuses[1].heldReason, "Allow Bash?")
        let requests = ChatURLProtocol.requests
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0].0.httpMethod, "GET")
        XCTAssertEqual(requests[0].0.url?.path, "/session/prompts/status")
        XCTAssertEqual(requests[0].0.url?.query, "ids=77%2C78&project=a%20%26%20b")
        do {
            _ = try await api.chat(project: "busy", after: -1)
            XCTFail("a 429 must throw")
        } catch let error as HubError {
            XCTAssertEqual(error, .rateLimited(retryAfter: 17))
            XCTAssertEqual(error.userMessage, "The hub is busy. Trying again in 17 s.")
        }
    }

    func testRetryAfterReadsSecondsAndDatesAndDefaults() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(HubAPI.retryAfter("12", now: now), 12)
        XCTAssertEqual(HubAPI.retryAfter("0", now: now), 1)
        XCTAssertEqual(HubAPI.retryAfter(nil, now: now), 30)
        XCTAssertEqual(HubAPI.retryAfter("soon", now: now), 30)
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX"); f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        XCTAssertEqual(HubAPI.retryAfter(f.string(from: now + 45), now: now), 45, accuracy: 1)
    }

    func testPromptAttachmentsRideTheSignedJSONBody() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChatURLProtocol.self]
        let key = Curve25519.Signing.PrivateKey()
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let api = HubAPI(baseURL: URL(string: "https://hub.example")!, signer: Signer(privateKey: key), session: session)
        ChatURLProtocol.reset()
        let jpeg = Data([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
        _ = try await api.sendPrompt(project: "trantor", text: "What is in this?", attachments: [
            PromptAttachment(name: "shot.jpg", jpegData: jpeg),
        ])
        let requests = ChatURLProtocol.requests
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0].0.url?.path, "/session/prompt")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(requests[0].1)) as? [String: Any])
        XCTAssertEqual(json["text"] as? String, "What is in this?")
        let attachments = try XCTUnwrap(json["attachments"] as? [[String: Any]])
        XCTAssertEqual(attachments.count, 1)
        XCTAssertEqual(attachments[0]["name"] as? String, "shot.jpg")
        let data = try XCTUnwrap(attachments[0]["data"] as? String)
        XCTAssertEqual(Data(base64Encoded: data), jpeg)
        // the signature still covers the whole body
        let request = requests[0].0
        let body = try XCTUnwrap(requests[0].1)
        let path = try XCTUnwrap(request.url).path
        let timestamp = try XCTUnwrap(Int64(try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-ts"))))
        let nonce = try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-nonce"))
        let canonical = Signer.canonicalString(method: "POST", path: path, hash: Signer.bodyHash(body), ts: timestamp, nonce: nonce)
        let signature = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(request.value(forHTTPHeaderField: "x-trantor-sig"))))
        XCTAssertTrue(key.publicKey.isValidSignature(signature, for: Data(canonical.utf8)))
    }

    func testLiveChatFramesAreSeparateFromFeedEventCursor() {        var parser = SSEParser()
        _ = parser.feed(line: "event: ev")
        _ = parser.feed(line: #"data: {"type":"chat.updated","project":"trantor","total":2,"working":true}"#)
        let frame = parser.feed(line: "")!
        XCTAssertEqual(EventStream.chatSignal(frame), ChatSignal(project: "trantor"))
        _ = parser.feed(line: "event: ev")
        _ = parser.feed(line: #"data: {"type":"chat.prompt","project":"trantor","id":42}"#)
        XCTAssertEqual(EventStream.chatSignal(parser.feed(line: "")!), ChatSignal(project: "trantor", promptID: "42"))
        _ = parser.feed(line: "event: chat.updated")
        _ = parser.feed(line: "data: {}")
        XCTAssertNil(EventStream.chatSignal(parser.feed(line: "")!))
    }
}

private final class ChatURLProtocol: URLProtocol {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var captured: [(URLRequest, Data?)] = []
    static var requests: [(URLRequest, Data?)] { lock.lock(); defer { lock.unlock() }; return captured }
    static func reset() { lock.lock(); captured = []; lock.unlock() }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var body = request.httpBody
        if let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var data = Data(), bytes = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&bytes, maxLength: bytes.count)
                if count <= 0 { break }
                data.append(bytes, count: count)
            }
            body = data
        }
        Self.lock.lock(); Self.captured.append((request, body)); Self.lock.unlock()
        let payload: String
        if request.url?.path == "/session/chat", request.url?.query?.contains("project=busy") == true {
            let limited = HTTPURLResponse(url: request.url!, statusCode: 429, httpVersion: "HTTP/1.1", headerFields: ["Retry-After": "17"])!
            client?.urlProtocol(self, didReceive: limited, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"error":"rate limit exceeded"}"#.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        if request.url?.path == "/session/chat" { payload = #"{"session":"s1","total":0,"turns":[],"host":"mac"}"# }
        else if request.url?.path == "/session/prompts/status" {
            payload = #"{"prompts":[{"id":77,"status":"delivered"},{"id":78,"status":"queued","held":true,"heldReason":"Allow Bash?"}]}"#
        }
        else if request.httpMethod == "POST" { payload = #"{"id":77,"status":"queued"}"# }
        else { payload = #"{"id":77,"status":"delivered"}"# }
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(payload.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
