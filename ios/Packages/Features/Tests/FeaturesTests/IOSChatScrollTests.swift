import XCTest
import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore
@testable import Features

@MainActor
final class IOSChatScrollTests: XCTestCase {
    @Observable final class CrewFixture {
        var seats: [CrewSeatDisplay] = []
    }
    private struct ChatFixture: View {
        let store: ChatStore
        let crew: CrewFixture
        var body: some View {
            ProjectChatView(store: store, seats: crew.seats, leaderLine: "Crew is working")
        }
    }

    func testRefreshPreservesReadingPositionAndOnlyNewTextFollowsBottom() async throws {
        try await checkRefreshes(type: .large)
    }

    func testAccessibilityRefreshPreservesReadingPosition() async throws {
        try await checkRefreshes(type: .accessibility3)
    }

    private func checkRefreshes(type: DynamicTypeSize) async throws {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        let hub = StubHub()
        let store = ChatStore(project: "scroll-regression", api: hub)
        let crew = CrewFixture()
        var snapshot = ChatSnapshot(session: "stable", total: 30, turns: (0..<30).map {
            ChatTurn(idx: $0, role: "assistant", blocks: [ChatBlock(text: "Message \($0). A stable line the reader can follow.\nA second line of content.")])
        }, host: "relay")
        hub.chatsData = [store.project: snapshot]
        await store.refresh()
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = UIHostingController(rootView: ChatFixture(store: store, crew: crew)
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
            // The row above the message box goes from a short line ("No crew connected") to one too
            // long for a line at AX3 and back; the transcript keeps its height and the reader's place.
            let viewport = scroll.bounds.height
            for working in [true, false, true] {
                snapshot.meta.working = working
                crew.seats = working ? [CrewSeatDisplay(id: "codex", name: "codex-11:trantor", vendor: "codex", state: .working, cardLine: "#15170 Current work")] : []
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
