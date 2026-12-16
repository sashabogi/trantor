import HubClient
import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore
import XCTest
@testable import Features

@MainActor
final class PhoneFirstTests: XCTestCase {
    func testProjectsRankFailuresThenRequestsThenRecentActivity() async {
        let model = AppModel(stub: DemoData.hub(), identity: "ios-user", demo: true)
        await model.refreshAll()
        let projects = [
            Project(project: "older", lastActivity: 1),
            Project(project: "trantor"),
            Project(project: "newer", lastActivity: 2),
            Project(project: "failed", counts: ["failed": 1])
        ]
        let rows = projects.map { ConversationSummary($0, model: model) }.sorted(by: ConversationSummary.precedes)
        XCTAssertEqual(rows.map(\.id), ["failed", "trantor", "newer", "older"])
        XCTAssertEqual(rows.map(\.waiting), [0, model.needsYouCount, 0, 0])
        XCTAssertEqual(model.needsYouCount, model.decisions.pendingCount + 1)
        XCTAssertEqual(rows[1].unread, 1)
    }

    func testOpeningAReviewPreservesConversationAndDraft() async throws {
        let model = AppModel(stub: DemoData.hub(), identity: "ios-user", demo: true)
        XCTAssertEqual(model.destination, .projects)
        await model.refreshAll()
        model.open(.project("trantor", section: "chat"))
        let chat = model.chat(project: "trantor")
        chat.draft = "Continue the review"
        let decision = try XCTUnwrap(model.decisions.items.first)
        model.open(.decision(decision.id))
        XCTAssertEqual(model.destination, .now)
        XCTAssertEqual(model.selectedDecision, decision.id)
        model.open(.project("trantor", section: "crew"))
        XCTAssertEqual(model.openProjectSection, "crew")
        XCTAssertEqual(model.chat(project: "trantor").draft, chat.draft)
        XCTAssertEqual(chat.draft, "Continue the review")
    }

    func testQuestionIsSharedBetweenNowAndChatUntilAnswered() async throws {
        let hub = DemoData.hub()
        let model = AppModel(stub: hub, identity: "ios-user", demo: true)
        await model.refreshAll()
        let chat = model.chat(project: "trantor")
        let request = try XCTUnwrap(model.questionRequests.first)
        let block = try XCTUnwrap(chat.pendingQuestions.first)
        XCTAssertEqual(request.title, block.ask.first?.question)
        XCTAssertEqual(request.project, chat.project)
        let board = BoardRequest.pending(project: chat.project, model: model)
        XCTAssertEqual(board.count, model.needsYouCount)
        XCTAssertTrue(board.contains { $0.id == request.id })
        XCTAssertTrue(BoardRequest.pending(project: "other", model: model).isEmpty)
        chat.requiresAuthentication = { false }
        await chat.answer(toolId: block.toolID, answers: [QuestionAnswer(picks: [0])])
        XCTAssertTrue(hub.calls.contains("answer:trantor:demo-orchestrator:\(block.toolID):[0]:"))
        var snapshot = try XCTUnwrap(hub.chatsData[chat.project])
        let turn = try XCTUnwrap(snapshot.turns.firstIndex { $0.blocks.contains(block) })
        let index = try XCTUnwrap(snapshot.turns[turn].blocks.firstIndex(of: block))
        snapshot.turns[turn].blocks[index].answer = "Trantor"
        hub.chatsData[chat.project] = snapshot
        await chat.refresh()
        XCTAssertEqual(chat.answers[block.toolID], .answered("Trantor"))
        XCTAssertTrue(chat.pendingQuestions.isEmpty)
        XCTAssertTrue(model.questionRequests.isEmpty)
        XCTAssertFalse(BoardRequest.pending(project: chat.project, model: model).contains { $0.id == request.id })
        XCTAssertEqual(model.needsYouCount, model.decisions.pendingCount)
    }

    func testCrewShowsRequestersFirstAndProtectsOrchestrator() async throws {
        let model = AppModel(stub: DemoData.hub(), identity: "ios-user", demo: true)
        await model.refreshAll()
        let peers = model.fleet.peers.filter { $0.project == "trantor" }
        let ordered = CrewPresentation.prioritized(peers, cards: [], decisions: model.decisions.items)
        XCTAssertNotNil(model.request(for: try XCTUnwrap(ordered.first)))
        let leader = try XCTUnwrap(ordered.first { $0.kind == "claude" })
        XCTAssertFalse(CrewPresentation.canControl(leader))
        XCTAssertTrue(CrewPresentation.canControl(try XCTUnwrap(ordered.first { $0.kind == "agent" })))
    }

    func testProjectRowExpandsAtAccessibilitySizes() {
        let row = ProjectRow(project: Project(project: "trantor", lastActivity: 1),
                             excerpt: "Choose which project to review next", needsYou: 1, unread: 2)
        let heights = [DynamicTypeSize.large, .xLarge, .accessibility5].map { size in
            let host = UIHostingController(rootView: row.environment(\.dynamicTypeSize, size).trantorTheme())
            let fit = host.sizeThatFits(in: CGSize(width: 320, height: 3000))
            XCTAssertLessThanOrEqual(fit.width, 321)
            XCTAssertGreaterThanOrEqual(fit.height, 44)
            return fit.height
        }
        XCTAssertGreaterThan(heights[2], heights[1])
    }

    func testDuoLayoutAndComposerAtMeasuredSizes() {
        let closed = CGSize(width: 466, height: 678)
        let open = CGSize(width: 951, height: 669)
        for size in [DynamicTypeSize.large, .xLarge, .accessibility5] {
            XCTAssertFalse(ProjectListLayout.showsSummary(size: closed, regular: true, typeSize: size))
            XCTAssertEqual(ProjectListLayout.showsSummary(size: open, regular: true, typeSize: size), !size.isAccessibilitySize)
            let layout = ProjectPresentation.resolve(shell: .tabs, regular: true, phone: true, size: open, typeSize: size)
            XCTAssertEqual(layout, size.isAccessibilitySize ? .phone : .duo)
        }
        let fold = CGRect(x: open.width / 2, y: 0, width: 0, height: open.height)
        XCTAssertEqual(duoFoldClearInset(width: open.width, divisions: [fold]), 475.5)
        XCTAssertEqual(duoFoldClearInset(width: closed.width, divisions: []), 0)
    }

    func testProjectChatSpansDuo() async throws {
        let model = AppModel(stub: DemoData.hub(), identity: "ios-user", demo: true)
        await model.refreshAll()
        model.open(.project("trantor", section: "chat"))
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        let container = UIViewController()
        window.rootViewController = container
        window.makeKeyAndVisible()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        func scrolls(_ view: UIView) -> [UIScrollView] {
            if let scroll = view as? UIScrollView, !(scroll is UITextView) { return [scroll] }
            return view.subviews.flatMap { scrolls($0) }
        }
        for (width, height) in [(466, 678), (951, 669), (669, 951), (951, 300), (669, 400)] {
            let size = CGSize(width: width, height: height)
            let content = ProjectView(project: "trantor").environment(model)
                .environment(\.dynamicTypeSize, .xLarge)
                .environment(\.horizontalSizeClass, width > 466 ? .regular : .compact)
                .trantorTheme()
            let host = UIHostingController(rootView: content)
            container.addChild(host)
            host.view.frame = CGRect(origin: .zero, size: size)
            container.view.addSubview(host.view)
            host.didMove(toParent: container)
            try await Task.sleep(for: .milliseconds(600))
            host.view.layoutIfNeeded()
            let panes = scrolls(host.view)
            XCTAssertEqual(panes.count, 1, "Only the transcript at \(size)")
            XCTAssertGreaterThan(try XCTUnwrap(panes.first).bounds.width, size.width * 0.9, "\(size)")
            let image = UIGraphicsImageRenderer(bounds: host.view.bounds).image { _ in
                host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
            }
            let attachment = XCTAttachment(image: image)
            attachment.name = "Project \(width)x\(height)"
            attachment.lifetime = .keepAlways
            add(attachment)
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
        }
    }

    /// Exercise the approved content sizes without pretending the host has a physical fold.
    func testHostedContentAtDuoSizes() async throws {
        let model = AppModel(stub: DemoData.hub(), identity: "ios-user", demo: true)
        await model.refreshAll()
        await model.board.load(project: "trantor")
        let window = TestWindow.make()
        let previous = TestWindow.keyWindow
        let container = UIViewController()
        window.rootViewController = container
        window.makeKeyAndVisible()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }

        for size in [CGSize(width: 466, height: 678), CGSize(width: 951, height: 669)] {
            for type in [DynamicTypeSize.xLarge, .accessibility5] {
                let open = size.width > size.height
                model.fallBackToNow()
                let content = DecisionsView().environment(model)
                    .environment(\.dynamicTypeSize, type)
                    .environment(\.horizontalSizeClass, open ? .regular : .compact)
                    .trantorTheme()
                let host = UIHostingController(rootView: content)
                container.addChild(host)
                host.view.frame = CGRect(origin: .zero, size: size)
                container.view.addSubview(host.view)
                host.didMove(toParent: container)
                try await Task.sleep(for: .milliseconds(450))
                host.view.layoutIfNeeded()
                XCTAssertEqual(host.view.bounds.size, size)
                XCTAssertEqual(model.selectedDecision != nil, open && !type.isAccessibilitySize)
                let image = UIGraphicsImageRenderer(bounds: host.view.bounds).image { _ in
                    host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
                }
                let attachment = XCTAttachment(image: image)
                attachment.name = "Now content \(Int(size.width))x\(Int(size.height)) \(type)"
                attachment.lifetime = .keepAlways
                add(attachment)
                host.willMove(toParent: nil)
                host.view.removeFromSuperview()
                host.removeFromParent()
            }
        }
    }

    func testInlineReceiptOnHostedConversation() async throws {
        let hub = DemoData.hub()
        hub.inboxData = []
        var snapshot = try XCTUnwrap(hub.chatsData["trantor"])
        let index = try XCTUnwrap(snapshot.turns.firstIndex { $0.blocks.first?.isQuestion == true })
        snapshot.turns[index].blocks[0].answer = "Trantor"
        hub.chatsData["trantor"] = snapshot
        let model = AppModel(stub: hub, identity: "ios-user", demo: true)
        await model.refreshAll()
        model.open(.project("trantor", section: "chat"))
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        let root = RootView().environment(model).environment(\.dynamicTypeSize, .xLarge).trantorTheme()
        let controller = UIHostingController(rootView: root)
        controller.traitOverrides.preferredContentSizeCategory = .extraLarge
        window.rootViewController = controller
        window.makeKeyAndVisible()
        try await Task.sleep(for: .seconds(1))
        window.layoutIfNeeded()
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = "Inline receipt \(Int(window.bounds.width))x\(Int(window.bounds.height))"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertEqual(model.openProject, "trantor")
        XCTAssertEqual(model.chat(project: "trantor").answers["demo-project-question"], .answered("Trantor"))
    }
}
