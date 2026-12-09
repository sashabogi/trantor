import SwiftUI
import UIKit
import XCTest
import TrantorDesign
import TrantorStore
@testable import Features

@MainActor
final class DuoNavigationTests: XCTestCase {
    @Observable final class Pose {
        var sizeClass: UserInterfaceSizeClass = .compact
    }

    private struct Harness: View {
        let model: AppModel
        let pose: Pose
        var body: some View {
            RootView().environment(model)
                .environment(\.horizontalSizeClass, pose.sizeClass)
                .trantorTheme()
        }
    }

    func testChatAndDraftSurviveCompactRegularCompact() async throws {
        let previous = TestWindow.keyWindow
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        model.selection = .projects
        let pose = Pose()
        let host = UIHostingController(rootView: Harness(model: model, pose: pose))
        let window = TestWindow.make()
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        try await settle(window)
        model.openProject = "trantor"
        model.openProjectSection = "chat"
        try await settle(window)
        let draft = "Keep this project draft through both display changes."
        let editor = try XCTUnwrap(descendants(window).compactMap { $0 as? UITextView }.first)
        editor.text = draft
        editor.delegate?.textViewDidChange?(editor)
        try await settle(window)
        XCTAssertEqual(model.chat(project: "trantor").draft, draft)
        let navigation = try XCTUnwrap(controllers(host).compactMap { $0 as? UINavigationController }
            .first { $0.viewIfLoaded?.window != nil && $0.viewControllers.count > 1 })
        let destination = try XCTUnwrap(navigation.topViewController)

        for sizeClass: UserInterfaceSizeClass in [.regular, .compact] {
            pose.sizeClass = sizeClass
            try await settle(window)
            XCTAssertEqual(model.selection, .projects)
            XCTAssertEqual(model.openProject, "trantor")
            XCTAssertEqual(model.chat(project: "trantor").draft, draft)
            XCTAssertTrue(controllers(host).contains { $0 === destination }, "The displayed chat must survive, not be reconstructed")
            XCTAssertTrue(destination.viewIfLoaded?.window === window)
            XCTAssertTrue(descendants(window).compactMap { $0 as? UITextView }.contains { $0.text == draft },
                          "The draft must remain visible in the composer")
            let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            })
            attachment.name = sizeClass == .regular ? "chat-open-size-class" : "chat-closed-size-class"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }

    // #13059: opened in landscape on the open Duo, the chat showed nothing until a pull-down.
    // The project's chat store is never loaded before the project opens, so opening it must load it.
    func testLandscapeProjectChatShowsLatestMessagesWithoutPull() async throws {
        let previous = TestWindow.keyWindow
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        model.selection = .projects
        let pose = Pose()
        pose.sizeClass = .regular
        let host = UIHostingController(rootView: Harness(model: model, pose: pose))
        let window = TestWindow.make()
        let screen = TestWindow.bounds
        let landscape = CGRect(x: 0, y: 0, width: max(screen.width, screen.height), height: min(screen.width, screen.height))
        let portrait = CGRect(x: 0, y: 0, width: landscape.height, height: landscape.width)
        window.frame = landscape
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        try await settle(window)
        XCTAssertTrue(model.chat(project: "trantor").turns.isEmpty, "The chat must not be preloaded, or the test proves nothing")
        model.openProject = "trantor"
        let chat = model.chat(project: "trantor")
        let opened = Date()
        while !showsLatest(chat: chat, in: window) && Date().timeIntervalSince(opened) < 2 {
            try await Task.sleep(for: .milliseconds(100))
            window.layoutIfNeeded()
        }
        attach(window, "chat-landscape-on-open")
        XCTAssertTrue(showsLatest(chat: chat, in: window), "The latest messages must show within 2 s of opening, with no pull-down")

        for (frame, sizeClass, name) in [(portrait, UserInterfaceSizeClass.compact, "portrait"), (landscape, .regular, "landscape-again")] {
            window.frame = frame
            pose.sizeClass = sizeClass
            try await settle(window)
            attach(window, "chat-\(name)")
            XCTAssertTrue(showsLatest(chat: chat, in: window), "The latest messages must stay shown in \(name)")
        }
    }

    /// The transcript is loaded and its scroll view shows the bottom of the rendered turns. A blank pane is
    /// either no turns or content parked out of view; both fail here. Hosted tests get no in-process
    /// accessibility tree from SwiftUI, so the check reads the chat's scroll view rather than its text.
    private func showsLatest(chat: ChatStore, in window: UIWindow) -> Bool {
        guard chat.turns.count == 4,
              let scroll = descendants(window).compactMap({ $0 as? UIScrollView })
                .filter({ $0.window != nil && !$0.isHidden && $0.contentSize.width <= $0.bounds.width + 1 })
                .max(by: { $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height }) else { return false }
        let visibleBottom = scroll.contentOffset.y + scroll.bounds.height - scroll.adjustedContentInset.bottom
        // Four demo turns with a question card render well past 300 pt; the empty state is far shorter.
        return scroll.contentSize.height > 300 && visibleBottom >= scroll.contentSize.height - 2
    }

    private func attach(_ window: UIWindow, _ name: String) {
        let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        })
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testReplyInsetClearsOnlyAVerticalFoldItCrosses() {
        let vertical = CGRect(x: 390, y: 0, width: 20, height: 600)
        XCTAssertEqual(duoFoldClearInset(width: 800, divisions: [vertical]), 410)
        XCTAssertEqual(duoFoldClearInset(width: 800, divisions: [CGRect(x: 0, y: 290, width: 800, height: 20)]), 0)
        XCTAssertEqual(duoFoldClearInset(width: 800, divisions: []), 0)
        XCTAssertEqual(duoFoldClearInset(width: 300, divisions: [vertical]), 0)
    }

    private func settle(_ window: UIWindow) async throws {
        try await Task.sleep(for: .seconds(1))
        window.layoutIfNeeded()
    }

    private func descendants(_ view: UIView) -> [UIView] {
        [view] + view.subviews.flatMap(descendants)
    }

    private func controllers(_ controller: UIViewController) -> [UIViewController] {
        [controller] + controller.children.flatMap(controllers)
    }
}
