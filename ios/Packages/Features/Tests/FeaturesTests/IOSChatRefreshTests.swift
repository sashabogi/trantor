import CryptoKit
import HubClient
import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore
import Vision
import XCTest
@testable import Features

@MainActor
final class IOSChatRefreshTests: XCTestCase {
    func testThirtyPendingAndCompletedPollsKeepVisibleMessageStill() async throws {
        try await checkReadingPosition(type: .large)
    }

    func testThirtyPendingAndCompletedPollsKeepAccessibilityMessageStill() async throws {
        try await checkReadingPosition(type: .accessibility3)
    }

    private func checkReadingPosition(type: DynamicTypeSize) async throws {
        try await withChat(type: type) { store, window, scroll, snapshot in
            scroll.setContentOffset(CGPoint(x: 0, y: self.bottom(scroll) - 500), animated: false)
            try await self.settle(window)
            let viewport = scroll.convert(scroll.bounds, to: window)
            let lines = try self.lines(window)
            let target = try XCTUnwrap(lines.first { line in
                line.0.count > 12 && line.1.midY > viewport.minY + 40 && line.1.midY < viewport.maxY - 40 &&
                    lines.filter { $0.0 == line.0 }.count == 1
            })
            let offset = scroll.contentOffset.y
            @MainActor func check(_ phase: String) throws {
                XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 0.01, phase)
                XCTAssertEqual(scroll.convert(scroll.bounds, to: window), viewport, phase)
                let frame = try XCTUnwrap(try self.lines(window).first { $0.0 == target.0 }?.1)
                XCTAssertEqual(frame.minX, target.1.minX, accuracy: 0.01, phase)
                XCTAssertEqual(frame.minY, target.1.minY, accuracy: 0.01, phase)
                XCTAssertEqual(frame.width, target.1.width, accuracy: 0.01, phase)
                XCTAssertEqual(frame.height, target.1.height, accuracy: 0.01, phase)
            }
            for tick in 1...30 {
                try ChatPollProtocol.configure(snapshot, held: true)
                let refresh = Task { await store.refresh() }
                try await self.settle(window)
                XCTAssertTrue(store.freshness.isLoading)
                try check("tick \(tick) pending")
                ChatPollProtocol.release()
                await refresh.value
                try await self.settle(window)
                XCTAssertFalse(store.freshness.isLoading)
                XCTAssertEqual(store.turns.map(\.id), snapshot.turns.map(\.id))
                try check("tick \(tick) complete")
            }
            var growing = snapshot
            growing.turns[growing.turns.count - 1].blocks[0].text += "\nNew text arrives below the reader."
            try ChatPollProtocol.configure(growing)
            await store.refresh()
            try await self.settle(window)
            try check("stream grows below reader")
        }
    }

    func testPendingPollIsStillAndGrowingLastTurnFollowsBottom() async throws {
        try await withChat(type: .large) { store, window, scroll, snapshot in
            scroll.setContentOffset(CGPoint(x: 0, y: self.bottom(scroll)), animated: false)
            try await self.settle(window)
            var growing = snapshot
            for tick in 1...3 {
                let offset = scroll.contentOffset.y
                let viewport = scroll.convert(scroll.bounds, to: window)
                growing.turns[growing.turns.count - 1].blocks[0].text += "\nStreamed line \(tick)."
                try ChatPollProtocol.configure(growing, held: true)
                let refresh = Task { await store.refresh() }
                try await self.settle(window)
                XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 0.01)
                XCTAssertEqual(scroll.convert(scroll.bounds, to: window), viewport)
                ChatPollProtocol.release()
                await refresh.value
                try await self.settle(window)
                XCTAssertEqual(scroll.contentOffset.y, self.bottom(scroll), accuracy: 1)
            }
        }
    }

    func testFailureAndRetryDoNotResizeTranscript() async throws {
        try await withChat(type: .large) { store, window, scroll, snapshot in
            scroll.setContentOffset(CGPoint(x: 0, y: self.bottom(scroll) - 500), animated: false)
            try await self.settle(window)
            let offset = scroll.contentOffset.y
            let viewport = scroll.convert(scroll.bounds, to: window)
            try ChatPollProtocol.configure(snapshot, status: 503)
            await store.refresh()
            try await self.settle(window)
            XCTAssertNotNil(store.freshness.failure)
            XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 0.01)
            XCTAssertEqual(scroll.convert(scroll.bounds, to: window), viewport)
            try ChatPollProtocol.configure(snapshot)
            await store.refresh()
            try await self.settle(window)
            XCTAssertNil(store.freshness.failure)
            XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 0.01)
            XCTAssertEqual(scroll.convert(scroll.bounds, to: window), viewport)
        }
    }

    private func withChat(type: DynamicTypeSize,
                          run: @MainActor (ChatStore, UIWindow, UIScrollView, ChatSnapshot) async throws -> Void) async throws {
        let snapshot = Self.snapshot()
        try ChatPollProtocol.configure(snapshot)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ChatPollProtocol.self]
        let session = URLSession(configuration: config)
        defer { ChatPollProtocol.release(); session.invalidateAndCancel() }
        let api = HubAPI(baseURL: URL(string: "https://chat-poll.example")!,
                         signer: Signer(privateKey: .init()), session: session)
        let store = ChatStore(project: "poll-regression", api: api)
        await store.refresh()
        let model = AppModel(stub: DemoData.hub(), demo: true)
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = UIHostingController(rootView: ProjectChatView(store: store)
            .environment(model).environment(\.scenePhase, .inactive)
            .environment(\.dynamicTypeSize, type).trantorTheme())
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible(); model.stopFeed() }
        try await settle(window)
        let scroll = try XCTUnwrap(scrolls(window).filter { !($0 is UITextView) }
            .max { $0.contentSize.height < $1.contentSize.height })
        try await run(store, window, scroll, snapshot)
    }

    private func bottom(_ scroll: UIScrollView) -> CGFloat {
        max(-scroll.adjustedContentInset.top, scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
    }
    private func settle(_ window: UIWindow) async throws {
        try await Task.sleep(for: .milliseconds(400))
        window.layoutIfNeeded()
    }
    private func scrolls(_ view: UIView) -> [UIScrollView] {
        ((view as? UIScrollView).map { [$0] } ?? []) + view.subviews.flatMap(scrolls)
    }
    private func lines(_ window: UIWindow) throws -> [(String, CGRect)] {
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        try VNImageRequestHandler(cgImage: XCTUnwrap(image.cgImage)).perform([request])
        return (request.results ?? []).compactMap { result in
            guard let text = result.topCandidates(1).first?.string else { return nil }
            let frame = result.boundingBox
            return (text, CGRect(x: frame.minX * window.bounds.width, y: (1 - frame.maxY) * window.bounds.height,
                width: frame.width * window.bounds.width, height: frame.height * window.bounds.height))
        }
    }

    private static func snapshot() -> ChatSnapshot {
        // Captured poll shape: 200 retained turns, stable absolute indices, mixed block kinds.
        // Only roles and block kinds survive; all text and session/tool identities are synthetic.
        let shape = "ao ao at utii sd ao ao ao ao at ut ao ao ao ut sq ao ao ao at sd ao at ao ao at sd ao at ao ao ao ao at ao ao ao at ao ao ao ao ao ao at ao ao ao ao ah ao ao ao at ao ao at ao ao at ao ao ao at ao ao at ao at ut ao ao ao at uti sd ao ao at ao ao at ut ao ao ao ao ao at ut ao ao ao at ao ao at ao ao ao ao ao at ao ao ao at ao at ut ao ao ao ao ao at ao ao at ao ao ao ao ao ao at ao ao ao at sd ao at ao ao ao at ut ao ao at ut ao at ut ut ao ut sq sq ao ao ao at ao at ut ao at ut ao at ao ao ao ao ao ao ao ao at ut ao ao ao ao ao at ao ao at ao ao ao ao ao at ao ao at sd ao at ao at ut ao ao ao at".split(separator: " ")
        let kinds: [Character: String] = ["t": "text", "o": "tool", "d": "divider", "i": "image", "q": "dequeue", "h": "thinking"]
        let roles: [Character: String] = ["a": "assistant", "u": "user", "s": "system"]
        var turns = shape.enumerated().map { index, item in
            ChatTurn(idx: 604 + index, role: roles[item.first!]!, blocks: item.dropFirst().enumerated().map { part, kind in
                ChatBlock(kind: kinds[kind]!, text: "Synthetic turn \(index), part \(part). A readable message.",
                          tool: kind == "o" ? "Read" : "", toolID: "tool-\(index)-\(part)")
            })
        }
        turns[turns.count - 1].blocks[0].text = (0..<40).map { "Reading line \($0) stays in place." }.joined(separator: "\n\n")
        return ChatSnapshot(session: "captured-shape", total: 804, turns: turns,
                            meta: ChatMeta(working: true), updatedAt: 1234, host: "relay")
    }
}

private final class ChatPollProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var payload = Data()
    nonisolated(unsafe) private static var status = 200
    nonisolated(unsafe) private static var held = false
    nonisolated(unsafe) private static var pending: [ChatPollProtocol] = []

    static func configure(_ snapshot: ChatSnapshot, held: Bool = false, status: Int = 200) throws {
        let data = try JSONEncoder().encode(snapshot)
        lock.lock(); defer { lock.unlock() }
        payload = data; self.held = held; self.status = status
    }
    static func release() {
        lock.lock(); held = false; let requests = pending; pending = []; lock.unlock()
        requests.forEach { $0.finish() }
    }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.lock.lock()
        if Self.held { Self.pending.append(self); Self.lock.unlock() }
        else { Self.lock.unlock(); finish() }
    }
    private func finish() {
        Self.lock.lock(); let data = Self.payload; let status = Self.status; Self.lock.unlock()
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {
        Self.lock.lock(); Self.pending.removeAll { $0 === self }; Self.lock.unlock()
    }
}
