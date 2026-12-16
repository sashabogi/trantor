import XCTest
import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore
@testable import Features

@MainActor
final class IOSChatScrollTests: XCTestCase {
    func testRefreshPreservesReadingPositionAndOnlyNewTextFollowsBottom() async throws {
        try await checkRefreshes(type: .large)
    }

    func testAccessibilityRefreshPreservesReadingPosition() async throws {
        try await checkRefreshes(type: .accessibility3)
    }

    // A table in the history must release its old width when the Duo's system bar appears.
    @available(iOS 18.0, *)
    func testLandscapeTranscriptReflowsWithSystemBarAndKeyboard() async throws {
        let hub = StubHub()
        let model = AppModel(stub: hub, demo: true)
        let store = ChatStore(project: "trantor", api: hub)
        let reply = """
        Try it with the keyboard up in the open landscape pose, the one from your screenshot, and tell me what else needs changing.

        **Status: in progress.** Build 31 is waiting for your feedback, and the disk cleanup fix (#16582) is being built.
        """
        let table = "| Device | Result |\n| --- | --- |\n| Duo | Ready |"
        let code = "```\n" + String(repeating: "abcdef", count: 25) + "\n```"
        let turns = [
            ChatTurn(idx: 0, role: "assistant", blocks: [ChatBlock(text: table + "\n\n" + code)]),
            ChatTurn(idx: 1, role: "user", blocks: [ChatBlock(text: reply)]),
            ChatTurn(idx: 2, role: "assistant", blocks: [ChatBlock(text: reply)])
        ]
        hub.chatsData = [store.project: ChatSnapshot(session: "wrap", total: turns.count, turns: turns, host: "relay")]
        await store.refresh()
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        let container = UIViewController()
        window.rootViewController = container
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible(); model.stopFeed() }

        var lines: [CGRect] = []
        let content = ProjectChatView(store: store).conversationPane()
            .environment(model).environment(\.dynamicTypeSize, .xLarge).trantorTheme()
            .overlayPreferenceValue(Text.LayoutKey.self) { layouts in
                GeometryReader { proxy in
                    let frames = layouts.flatMap { item in
                        let origin = proxy[item.origin]
                        return item.layout.map { $0.typographicBounds.rect.offsetBy(dx: origin.x, dy: origin.y) }
                    }
                    Color.clear.onChange(of: frames, initial: true) { _, value in lines = value }
                }
            }
        let host = UIHostingController(rootView: content)
        host.safeAreaRegions = []
        container.addChild(host)
        host.view.frame = CGRect(x: 0, y: 0, width: 951, height: 669)
        container.view.addSubview(host.view)
        host.didMove(toParent: container)
        try await settle(window)
        // The operator's 951 × 669 capture reserves 84 pt at right and 278 pt below.
        host.view.frame.size = CGSize(width: 951 - 84, height: 669 - 278)
        try await settle(window)
        let scroll = try XCTUnwrap(scrolls(host.view).first { !($0 is UITextView) })
        XCTAssertLessThanOrEqual(scroll.contentSize.width, scroll.bounds.width + 1)
        XCTAssertGreaterThan(lines.filter { $0.width > 500 }.count, 2, "Measure long transcript lines")
        for line in lines {
            XCTAssertGreaterThanOrEqual(line.minX, 2 * Space.sm - 1)
            XCTAssertLessThanOrEqual(line.maxX, host.view.bounds.width - 2 * Space.sm + 1)
        }
        let image = UIGraphicsImageRenderer(bounds: host.view.bounds).image { _ in
            host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = "Landscape transcript"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func checkRefreshes(type: DynamicTypeSize) async throws {
        let hub = StubHub()
        let model = AppModel(stub: hub, demo: true)
        let store = ChatStore(project: "scroll-regression", api: hub)
        var snapshot = ChatSnapshot(session: "stable", total: 30, turns: (0..<30).map {
            ChatTurn(idx: $0, role: "assistant", blocks: [ChatBlock(text: "Message \($0). A stable line the reader can follow.\nA second line of content.")])
        }, host: "relay")
        hub.chatsData = [store.project: snapshot]
        await store.refresh()
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = UIHostingController(rootView: ProjectChatView(store: store)
            .environment(model).environment(\.dynamicTypeSize, type).trantorTheme())
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible(); model.stopFeed() }
        try await settle(window)
        hub.chatsData = [store.project: snapshot]
        await store.refresh()
        try await settle(window)
        let scroll = try XCTUnwrap(scrolls(window).filter { !($0 is UITextView) }.max { $0.contentSize.height < $1.contentSize.height })
        func bottom() -> CGFloat { max(-scroll.adjustedContentInset.top, scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom) }
        scroll.setContentOffset(CGPoint(x: 0, y: bottom()), animated: false)
        try await settle(window)
        for readingHistory in [false, true] {
            if readingHistory {
                let target = bottom() - 600
                scroll.setContentOffset(CGPoint(x: 0, y: target), animated: false)
                try await settle(window)
                XCTAssertEqual(scroll.contentOffset.y, target, accuracy: 2, "Reader can leave the bottom")
            }
            let offset = scroll.contentOffset.y
            for tick in 0..<4 {
                snapshot.updatedAt += 1
                hub.chatsData = [store.project: snapshot]
                await store.refresh()
                try await settle(window)
                XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 2, "Identical refresh \(tick), history=\(readingHistory)")
            }
            // Roster changes must not move the transcript or the reader.
            let viewport = scroll.bounds.height
            for working in [true, false, true] {
                snapshot.meta.working = working
                hub.peersData = working ? [Peer(session: "codex-11:scroll-regression", online: true,
                    status: "working", project: store.project, kind: "agent")] : []
                await model.fleet.refresh()
                hub.chatsData = [store.project: snapshot]
                await store.refresh()
                try await settle(window)
                XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 2, "Status-only refresh, history=\(readingHistory)")
                XCTAssertEqual(scroll.bounds.height, viewport, accuracy: 0.5, "Status-only refresh keeps the transcript's height, history=\(readingHistory)")
            }
            snapshot.turns[29].blocks[0].text += "\nA streamed line arrives."
            hub.chatsData = [store.project: snapshot]
            await store.refresh()
            try await settle(window)
            if readingHistory {
                XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 2, "Streaming below must not move the reader")
            } else {
                XCTAssertEqual(scroll.contentOffset.y, bottom(), accuracy: 2, "New text follows only at bottom")
            }
        }
    }

    private func settle(_ window: UIWindow) async throws {
        try await Task.sleep(for: .milliseconds(400))
        window.layoutIfNeeded()
    }
    private func scrolls(_ view: UIView) -> [UIScrollView] {
        ((view as? UIScrollView).map { [$0] } ?? []) + view.subviews.flatMap(scrolls)
    }
}
