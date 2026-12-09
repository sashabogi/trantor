import XCTest
import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore
@testable import Features

@MainActor
final class IOSBoardCrewTests: XCTestCase {
    private var longTitle: String { String(String(repeating: "Authorize project scoped access safely. ", count: 4).prefix(140)) }

    private func fixture() -> AppModel {
        let hub = DemoData.hub()
        hub.cardsData = (1...768).map { index in
            Card(id: index, project: "trantor", title: index == 1 ? longTitle : "Card \(index)",
                status: index == 1 ? "failed" : ["doing", "testing", "blocked", "todo", "done", "failed"][index % 6],
                assignee: "codex-\(index % 9 + 1):trantor", updated: Double(index),
                checklist: [.init(text: "Check the result", done: false)],
                log: [.init(ts: 1, by: "codex-1", text: "The newest note stays visible.")])
        }
        hub.peersData = (1...9).map { index in
            Peer(session: "codex-\(index):trantor", online: true,
                status: index < 4 ? "working" : index == 4 ? "waiting" : "ready",
                project: "trantor", model: "GPT-6", kind: "agent", lastSeen: 1_796_700_000_000, machine: "MacBook-Example")
        }
        return AppModel(stub: hub, demo: true)
    }

    func testLargeBoardSearchAndRefreshKeepIdentityAndOrder() async {
        let model = fixture()
        defer { model.stopFeed() }
        await model.board.load(project: "trantor")
        XCTAssertEqual(model.board.cards.count, 768)
        let before = BoardPresentation.rows(model.board.cards, query: "")
        await model.board.load(project: "trantor")
        XCTAssertEqual(BoardPresentation.rows(model.board.cards, query: "").map(\.id), before.map(\.id))
        XCTAssertEqual(BoardPresentation.rows(model.board.cards, query: "Authorize").map(\.id), [1])
        XCTAssertEqual(BoardPresentation.rows(model.board.cards, query: "#768").map(\.id), [768])
        XCTAssertTrue(BoardPresentation.rows(model.board.cards, query: "unmatched").isEmpty)
    }

    func testNeedsYouDoesNotInferLinksFromDecisionIDsOrText() {
        let decisions = [
            DecisionItem(kind: .hold(Hold(id: 10, project: "trantor"))),
            DecisionItem(kind: .gate(VerifyGate(id: 11, project: "trantor", claim: "Review #12"))),
            DecisionItem(kind: .proposal(Proposal(id: 12, project: "trantor"))),
            DecisionItem(kind: .ask(BusMessage(id: 13, text: "Card #12 needs review", project: "trantor", kind: "ask"))),
            DecisionItem(kind: .hold(Hold(id: 14, project: "other")))
        ]
        let cards = [Card(id: 10, status: "blocked"), Card(id: 12, status: "doing"), Card(id: 15, status: "failed")]
        XCTAssertEqual(BoardPresentation.unlinkedDecisions(decisions, project: "trantor"), 4)
        XCTAssertEqual(BoardPresentation.lane(cards, status: "needsYou").map(\.id), [15])
        XCTAssertEqual(BoardPresentation.lane(cards, status: "failed").map(\.id), [15])
        XCTAssertEqual(BoardPresentation.lane([Card(id: 20, status: "future")], status: "other").map(\.id), [20])
    }

    func testBoardRefreshKeepsReaderOffset() async throws {
        let model = fixture()
        await model.board.load(project: "trantor")
        let window = TestWindow.make()
        let previous = TestWindow.keyWindow
        window.rootViewController = UIHostingController(rootView: BoardView(project: "trantor").environment(model).trantorTheme())
        window.makeKeyAndVisible()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        try await Task.sleep(for: .seconds(1))
        window.layoutIfNeeded()
        let scroll = try XCTUnwrap(scrolls(window).first { $0.contentSize.height > $0.bounds.height * 2 })
        scroll.setContentOffset(CGPoint(x: 0, y: 500), animated: false)
        try await Task.sleep(for: .milliseconds(300))
        let offset = scroll.contentOffset.y
        for _ in 0..<3 {
            await model.board.load(project: "trantor")
            try await Task.sleep(for: .milliseconds(300))
            window.layoutIfNeeded()
            XCTAssertEqual(scroll.contentOffset.y, offset, accuracy: 1)
        }
    }

    func testLongCardTitleStaysOneLineAtAllWidthsAndAX3() {
        XCTAssertEqual(longTitle.count, 140)
        for width: CGFloat in [280, 390, 620] {
            for type in [DynamicTypeSize.large, .accessibility3] {
                let short = size(CardRow(card: Card(id: 14998, title: "Short", assignee: "codex-1")), width: width, type: type)
                let long = size(CardRow(card: Card(id: 14998, title: longTitle, assignee: "codex-1")), width: width, type: type)
                XCTAssertEqual(short.height, long.height, accuracy: 1)
                XCTAssertLessThanOrEqual(long.width, width + 1)
                XCTAssertGreaterThanOrEqual(long.height, 44)
            }
        }
    }

    func testNineSeatGridOrderAndControlEligibility() {
        let peers = (1...9).map {
            Peer(session: "codex-\($0):trantor", online: $0 != 9,
                status: $0 == 7 ? "working" : $0 == 6 ? "waiting" : $0 == 8 ? "blocked" : "ready", kind: "agent")
        }
        XCTAssertEqual(CrewPresentation.ordered(peers, cards: []).map(\.session),
            [7, 6, 8, 1, 2, 3, 4, 5, 9].map { "codex-\($0):trantor" })
        XCTAssertFalse(CrewPresentation.canControl(Peer(session: "claude:trantor", kind: "claude")))
        XCTAssertTrue(CrewPresentation.canControl(peers[0]))
        for type in [DynamicTypeSize.large, .accessibility3] {
            let tile = CrewSeatTile(seat: ProjectCrewDisplay.seat(peers[0], cards: []))
            let measured = size(tile, width: type.isAccessibilitySize ? 280 : 150, type: type)
            XCTAssertLessThanOrEqual(measured.width, type.isAccessibilitySize ? 281 : 151)
            XCTAssertGreaterThanOrEqual(measured.height, 156)
        }
    }

    func testLandscapePanelsKeepChatAndDraftInPlace() async throws {
        let model = fixture()
        await model.refreshAll()
        model.chat(project: "trantor").draft = "Keep this draft beside the board"
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = UIHostingController(rootView: NavigationStack { ProjectView(project: "trantor") }
            .environment(model).environment(\.horizontalSizeClass, .regular)
            .environment(\.dynamicTypeSize, .large).frame(width: 951, height: 669).trantorTheme())
        window.makeKeyAndVisible()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        try await Task.sleep(for: .seconds(1))
        for section in ["board", "crew"] {
            model.openProjectSection = section
            try await Task.sleep(for: .seconds(1))
            XCTAssertNil(window.rootViewController?.presentedViewController, "Landscape keeps \(section) beside chat")
            XCTAssertTrue(editors(window).contains { $0.text == "Keep this draft beside the board" })
            XCTAssertEqual(model.chat(project: "trantor").draft, "Keep this draft beside the board")
        }
    }

    func testBoardAndCrewCaptures() async throws {
        try await capture()
    }

    func testPortraitBoardAndCrewCaptures() async throws {
        try await capture(portrait: true)
    }

    private func capture(portrait: Bool = false) async throws {
        let model = fixture()
        model.settings.textSizeUsesSystem = true
        await model.refreshAll()
        await model.board.load(project: "trantor")
        let crew = model.crew(project: "trantor")
        await crew.refresh()
        XCTAssertEqual(model.board.cards.count, 768)
        XCTAssertEqual(crew.seats.count, 9)
        let window = try XCTUnwrap(TestWindow.keyWindow)
        let previous = window.rootViewController
        let style = window.overrideUserInterfaceStyle
        let categoryBeforeCapture = window.windowScene?.traitCollection.preferredContentSizeCategory ?? .large
        window.overrideUserInterfaceStyle = .light
        defer {
            model.stopFeed()
            window.rootViewController = previous
            window.overrideUserInterfaceStyle = style
            window.windowScene?.traitOverrides.preferredContentSizeCategory = categoryBeforeCapture
            window.makeKeyAndVisible()
        }
        for (type, label) in [(DynamicTypeSize.large, "default"), (.accessibility3, "ax3")] {
            for screen in ["board", "crew", "card", "seat"] {
                let card = try XCTUnwrap(model.board.cards.first)
                let peer = try XCTUnwrap(crew.seats.first)
                model.destination = .projects
                model.openProject = "trantor"
                model.openProjectSection = nil
                let view = Group {
                    switch screen {
                    case "board", "crew": RootView()
                    case "card": NavigationStack { CardDetailView(card: card) }
                    default: NavigationStack { CrewSeatSheet(peer: peer, store: crew) }
                    }
                }
                window.rootViewController = nil
                let root = view.environment(model).environment(\.dynamicTypeSize, type)
                    .trantorTheme().trantorAppearance(model.settings.appearance.colorScheme)
                window.rootViewController = UIHostingController(rootView: root)
                let category: UIContentSizeCategory = type.isAccessibilitySize ? .accessibilityExtraExtraLarge : .large
                window.windowScene?.traitOverrides.preferredContentSizeCategory = category
                window.rootViewController?.traitOverrides.preferredContentSizeCategory = category
                window.makeKeyAndVisible()
                try await Task.sleep(for: .seconds(1))
                if portrait {
                    for _ in 0..<4 where window.bounds.width >= window.bounds.height {
                        print("DUO_ROTATE")
                        try await Task.sleep(for: .seconds(4))
                        window.layoutIfNeeded()
                    }
                    guard window.bounds.width < window.bounds.height else {
                        return XCTFail("Device Hub did not put the app window in portrait")
                    }
                }
                if screen == "board" || screen == "crew" { model.openProjectSection = screen }
                try await Task.sleep(for: .seconds(2))
                window.layoutIfNeeded()
                let visibleController = window.rootViewController?.presentedViewController ?? window.rootViewController
                XCTAssertEqual(visibleController?.traitCollection.preferredContentSizeCategory, category)
                if portrait { XCTAssertLessThan(window.bounds.width, window.bounds.height) }
                let name = "\(screen)-\(label)-\(Int(window.bounds.width))x\(Int(window.bounds.height))"
                let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                })
                attachment.name = name
                attachment.lifetime = .keepAlways
                add(attachment)
            }
        }
    }

    private func editors(_ view: UIView) -> [UITextView] {
        ((view as? UITextView).map { [$0] } ?? []) + view.subviews.flatMap(editors)
    }

    private func scrolls(_ view: UIView) -> [UIScrollView] {
        ((view as? UIScrollView).map { [$0] } ?? []) + view.subviews.flatMap(scrolls)
    }

    private func size<V: View>(_ view: V, width: CGFloat, type: DynamicTypeSize) -> CGSize {
        UIHostingController(rootView: view.environment(\.dynamicTypeSize, type))
            .sizeThatFits(in: CGSize(width: width, height: 10_000))
    }
}
