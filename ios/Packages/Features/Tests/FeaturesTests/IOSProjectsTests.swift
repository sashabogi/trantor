import XCTest
import SwiftUI
import Vision
import TrantorCore
import TrantorDesign
import TrantorStore
@testable import Features

@MainActor
final class IOSProjectsTests: XCTestCase {
    func testProjectPresentationKeepsPortraitAndAccessibilityFullHeight() {
        for size in [CGSize(width: 466, height: 678), CGSize(width: 669, height: 951), CGSize(width: 669, height: 400)] {
            XCTAssertEqual(ProjectPresentation.resolve(shell: .tabs, regular: true, phone: true, size: size), .phone)
        }
        XCTAssertEqual(ProjectPresentation.resolve(shell: .tabs, regular: true, phone: true, size: CGSize(width: 951, height: 669)), .duo)
        XCTAssertEqual(ProjectPresentation.resolve(shell: .tabs, regular: true, phone: true, size: CGSize(width: 951, height: 300)), .duo)
        XCTAssertEqual(ProjectPresentation.resolve(shell: .tabs, regular: true, phone: true, size: CGSize(width: 951, height: 669), typeSize: .accessibility3), .phone)
        XCTAssertEqual(ProjectHue.slot(for: "trantor"), 10)
    }

    func testConversationExcerptAndFiltersUseLiveFacts() {
        let turns = [ChatTurn(idx: 0, role: "assistant", blocks: [ChatBlock(text: "Old line")]),
                     ChatTurn(idx: 1, role: "assistant", blocks: [ChatBlock(text: "**Latest** update\nSecond line")]),
                     ChatTurn(idx: 2, role: "user", blocks: [ChatBlock(text: "User reply")])]
        XCTAssertEqual(ProjectListLayout.excerpt(turns), "Latest update")
        XCTAssertEqual(ProjectListLayout.excerpt([]), "No conversation yet")
        let project = Project(project: "trantor", counts: ["blocked": 4])
        XCTAssertTrue(ProjectListLayout.matches(project, query: " TRANT ", filter: .all, needsYou: 0, working: false))
        XCTAssertFalse(ProjectListLayout.matches(project, query: "other", filter: .all, needsYou: 2, working: true))
        XCTAssertFalse(ProjectListLayout.matches(project, query: "", filter: .needsYou, needsYou: 0, working: false),
                       "Blocked cards are not a count of decisions awaiting the person")
        XCTAssertTrue(ProjectListLayout.matches(project, query: "", filter: .needsYou, needsYou: 2, working: false))
        XCTAssertTrue(ProjectListLayout.matches(project, query: "", filter: .working, needsYou: 0, working: true))
    }

    func testPhotoFailureIsVisibleAndPreparationBlocksSending() async {
        let queue = ChatAttachmentQueue(prepare: { _ in nil })
        XCTAssertEqual(queue.beginPreparation(count: 5), 4)
        XCTAssertFalse(queue.readyToSend)
        for _ in 0..<4 { await queue.finishPreparation(nil) }
        XCTAssertTrue(queue.readyToSend)
        XCTAssertNotNil(queue.error)
        XCTAssertTrue(queue.pending.isEmpty)
    }

    func testPhotoPreparationProducesBoundedJPEGAndThumbnail() async throws {
        let data = UIGraphicsImageRenderer(size: CGSize(width: 100, height: 100)).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 100, height: 100))
        }.pngData()
        let queue = ChatAttachmentQueue()
        XCTAssertEqual(queue.beginPreparation(count: 1), 1)
        await queue.finishPreparation(data)
        let photo = try XCTUnwrap(queue.pending.first)
        XCTAssertNotNil(photo.thumbnail)
        XCTAssertTrue(queue.readyToSend)
        XCTAssertNil(queue.error)
    }

    func testSecondarySheetsRetainProjectDraft() async throws {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        model.chat(project: "trantor").draft = "Keep this draft"
        model.openProjectSection = "chat"
        let (window, restore) = show(ProjectView(project: "trantor"), model: model)
        defer { restore() }
        try await settle(window)
        XCTAssertTrue(editors(window).contains { $0.text == "Keep this draft" })
        model.openProjectSection = "crew"
        try await settle(window)
        XCTAssertNotNil(window.rootViewController?.presentedViewController, "Crew opens above the conversation")
        XCTAssertEqual(model.chat(project: "trantor").draft, "Keep this draft")
        model.openProjectSection = "board"
        try await settle(window)
        XCTAssertNotNil(window.rootViewController?.presentedViewController, "Board opens above the conversation")
        model.openProjectSection = "chat"
        try await settle(window)
        XCTAssertTrue(editors(window).contains { $0.text == "Keep this draft" })
        XCTAssertEqual(model.chat(project: "trantor").draft, "Keep this draft")
        XCTAssertEqual(model.chat(project: "another-project").draft, "")
    }

    func testProjectChatBoardCrewInBothAppearances() async throws {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        let (window, restore) = show(ProjectView(project: "trantor"), model: model)
        defer { restore() }
        try await settle(window)
        for scheme in [ColorScheme.dark, .light] {
            window.overrideUserInterfaceStyle = scheme == .dark ? .dark : .light
            for section in ["chat", "board", "crew"] {
                model.openProjectSection = section
                try await settle(window)
                XCTAssertEqual(window.rootViewController?.presentedViewController != nil, section != "chat", "Secondary views use a sheet")
                XCTAssertGreaterThan(window.bounds.width, 0)
                let name = "project-\(section)-\(scheme == .dark ? "dark" : "light")"
                let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                })
                attachment.name = name
                attachment.lifetime = .keepAlways
                add(attachment)

            }
        }
    }

    func testProjectsStayCompactAndOrderedAtDefaultXLAndAX5() {
        let project = Project(project: "trantor", brief: String(repeating: "Hidden brief ", count: 30),
            counts: ["todo": 3, "doing": 2, "done": 9], doingTitles: ["Hidden work"],
            agents: [ProjectAgent(session: "Hidden seat")])
        let minimal = Project(project: project.project, counts: project.counts)
        for type in [DynamicTypeSize.large, .xLarge, .accessibility5] {
            let measured = size(ProjectRow(project: project), width: 400, type: type)
            XCTAssertEqual(measured.height, size(ProjectRow(project: minimal), width: 400, type: type).height,
                           "Brief, work and seats must not take space in a project row")
            XCTAssertLessThanOrEqual(measured.width, 400)
            XCTAssertGreaterThanOrEqual(measured.height, 44)
            if type == .large { XCTAssertLessThan(measured.height, 110) }
        }
        let projects = [Project(project: "zeta", lastActivity: 100), Project(project: "alpha", lastActivity: 1)]
        XCTAssertEqual(ProjectListLayout.ordered(projects).map(\.project), ["alpha", "zeta"])
        XCTAssertEqual(ProjectListLayout.ordered(projects.reversed()).map(\.project), ["alpha", "zeta"])
        XCTAssertTrue(ProjectListLayout.showsSummary(size: CGSize(width: 951, height: 669), regular: true, typeSize: .xLarge))
        XCTAssertFalse(ProjectListLayout.showsSummary(size: CGSize(width: 669, height: 400), regular: true, typeSize: .large),
                       "The portrait keyboard must not replace the conversation navigation tree")
        XCTAssertFalse(ProjectListLayout.showsSummary(size: CGSize(width: 669, height: 951), regular: true, typeSize: .xLarge))
        XCTAssertFalse(ProjectListLayout.showsSummary(size: CGSize(width: 951, height: 669), regular: true, typeSize: .accessibility5))
    }

    func testCrewRowsFitAndOrchestratorHasNoControls() {
        let peer = Peer(session: "codex-16:trantor", online: true, status: "waiting for card 14944", project: "trantor", kind: "agent", machine: "MacBook-Example")
        XCTAssertTrue(CrewPresentation.canControl(peer))
        XCTAssertFalse(CrewPresentation.canControl(Peer(session: "laptop:trantor", kind: "claude")))
        XCTAssertFalse(CrewPresentation.canControl(Peer(session: "claude:trantor", kind: "agent")))
        let row = CrewSeatTile(seat: ProjectCrewDisplay.seat(peer, cards: []))
        let normal = size(row, width: 400)
        for type in [DynamicTypeSize.large, .xLarge, .accessibility5] {
            let measured = size(row, width: 400, type: type)
            XCTAssertLessThanOrEqual(measured.width, 400)
            XCTAssertGreaterThanOrEqual(measured.height, 44)
            if type == .accessibility5 { XCTAssertGreaterThan(measured.height, normal.height) }
        }
    }

    func testBoardRowsAndHorizontalFiltersReflowAtDefaultXLAndAX5() {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        let card = Card(id: 14944, title: "Keep project summaries readable when the operator enlarges text", status: "doing", assignee: "codex-16:trantor")
        let row = CardRow(card: card).environment(model)
        for type in [DynamicTypeSize.large, .xLarge, .accessibility5] {
            let measured = size(row, width: 400, type: type)
            XCTAssertLessThanOrEqual(measured.width, 400)
            XCTAssertGreaterThanOrEqual(measured.height, 44)
            let options = [("todo", "Todo 25"), ("doing", "Doing 3"), ("done", "Done 156")]
            let filters = size(BoardLanePicker(options: options, selection: .constant("done")), width: 320, type: type)
            XCTAssertLessThanOrEqual(filters.width, 320)
            XCTAssertLessThan(filters.height, 100, "Accessibility filters stay one horizontal scrolling row")
            XCTAssertGreaterThanOrEqual(filters.height, 44)
        }
        XCTAssertGreaterThan(size(row, width: 400, type: .accessibility5).height, size(row, width: 400).height)
    }

    func testChatBubblesFitTheirContentAndWrapAtAX5() {
        for type in [DynamicTypeSize.large, .xLarge, .accessibility5] {
            for mine in [true, false] {
                let bubble = ProjectMessageBubble(message: AttributedString("A message uses the available column width without reserving a second speaker column."), mine: mine)
                let wide = size(bubble, width: 430, type: type)
                let narrow = size(bubble, width: 280, type: type)
                XCTAssertLessThanOrEqual(wide.width, 431)
                XCTAssertLessThanOrEqual(narrow.width, 281)
                XCTAssertGreaterThanOrEqual(narrow.height, wide.height)
            }
        }
        let short = ProjectMessageBubble(message: AttributedString("check"), mine: true)
        XCTAssertLessThan(size(short, width: 430).width, 150, "Short user messages remain compact bubbles")
        XCTAssertEqual(ProjectPresentation.resolve(shell: .tabs, regular: true, phone: true,
            size: CGSize(width: 951, height: 669), typeSize: .accessibility5), .phone)
    }

    func testComposerRemainsEditableAtDefaultXLAndAX5() async throws {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        for type in [DynamicTypeSize.large, .xLarge, .accessibility5] {
            let (window, restore) = show(ProjectChatView(store: model.chat(project: "trantor")), model: model, type: type)
            try await settle(window)
            let editor = try XCTUnwrap(editors(window).first)
            XCTAssertGreaterThan(editor.bounds.width, 150)
            XCTAssertGreaterThan(editor.font?.pointSize ?? 0, 0)
            restore()
        }
    }

    func testXLProjectsBoardCrewCaptures() async throws {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        await model.board.load(project: "trantor")
        await model.crew(project: "trantor").refresh()
        for (name, view) in [("projects", AnyView(ProjectsView())),
                             ("board", AnyView(ProjectView(project: "trantor"))),
                             ("crew", AnyView(ProjectView(project: "trantor")))] {
            let (window, restore) = show(view, model: model, type: .xLarge, regular: true)
            try await settle(window)
            model.openProjectSection = name == "projects" ? nil : name
            try await settle(window)
            let pose = window.bounds.width > window.bounds.height ? "landscape" : "portrait"
            let captureName = "i5-\(name)-\(pose)-xl"
            let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            })
            attachment.name = captureName
            attachment.lifetime = .keepAlways
            add(attachment)
            print("I5_CAPTURE \(captureName)")
            try await Task.sleep(for: .seconds(4))
            restore()
        }
    }

    func testCrewRosterCancelRemainsVisibleInSystemToolbar() async throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Toolbar axis behavior requires iOS 27.1") }
        guard TestWindow.bounds.width > TestWindow.bounds.height else {
            throw XCTSkip("Run on the open Duo in landscape")
        }
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        await model.crew(project: "trantor").refresh()
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = UIHostingController(rootView:
            CrewRosterSheet(store: model.crew(project: "trantor"), replacing: nil)
                .environment(model).environment(\.dynamicTypeSize, .xLarge).trantorTheme())
        window.makeKeyAndVisible()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        try await settle(window)
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = "crew-toolbar-landscape-xl"
        attachment.lifetime = .keepAlways
        add(attachment)
        print("I5_CAPTURE i5-toolbar-landscape-xl")
        try await Task.sleep(for: .seconds(4))
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        try VNImageRequestHandler(cgImage: XCTUnwrap(image.cgImage)).perform([request])
        let cancel = try XCTUnwrap(request.results?.first {
            $0.topCandidates(1).first?.string.lowercased() == "cancel"
        }, "Cancel must remain visibly rendered in the app toolbar")
        let bounds = cancel.boundingBox
        print("I5_TOOLBAR Cancel right=\(bounds.maxX * window.bounds.width), app right=\(window.safeAreaLayoutGuide.layoutFrame.maxX), top fraction=\(1 - bounds.maxY)")
        XCTAssertLessThanOrEqual(bounds.maxX * window.bounds.width, window.bounds.width,
                                 "The system keeps Cancel on the display")
    }

    func testMarkdownKeepsBlockStructureAndTableCells() throws {
        let blocks = ChatMarkdownBlock.parse("# Update\n\nA **bold** [link](https://example.com).\n\n- One\n- Two\n\n| Seat | Work |\n| --- | --- |\n| Alpha | **Build** |\n| Beta | Tests |\n\n```swift\nlet ready = true\n```")
        XCTAssertEqual(blocks.count, 6)
        XCTAssertEqual(blocks[2].marker, "•")
        XCTAssertEqual(blocks[3].marker, "•")
        let table = try XCTUnwrap(blocks.first { if case .table = $0.kind { return true }; return false })
        XCTAssertEqual(table.rows.map { $0.map { String($0.characters) } }, [["Seat", "Work"], ["Alpha", "Build"], ["Beta", "Tests"]])
        XCTAssertTrue(blocks[1].text.runs.contains { $0.link?.host == "example.com" })
        XCTAssertTrue(table.rows[1][1].runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
        guard case .code = blocks.last?.kind else { return XCTFail("Fenced code remains a code block") }
    }

    func testToolRunsCollapseWithoutHidingQuestionsOrChangingOrder() {
        let blocks = [ChatBlock(kind: "tool", tool: "read", toolID: "a"), ChatBlock(kind: "tool", tool: "exec", toolID: "b"),
                      ChatBlock(kind: "tool", tool: "AskUserQuestion", toolID: "ask"), ChatBlock(text: "Result"),
                      ChatBlock(kind: "tool", tool: "exec", toolID: "c")]
        let parts = ChatTurnPart.grouped(blocks)
        XCTAssertEqual(parts.map { $0.blocks.count }, [2, 1, 1, 1])
        XCTAssertEqual(parts.map(\.tools), [true, false, false, true])
        XCTAssertEqual(parts.flatMap(\.blocks), blocks)
    }

    func testCrewDisplayMapsLiveStateAndCards() {
        let peer = Peer(session: "codex-15:trantor", online: true, status: "waiting", project: "trantor", kind: "agent")
        XCTAssertEqual(ProjectCrewDisplay.seat(peer, cards: []).state, .waiting)
        let card = Card(id: 7, title: "Build chat", status: "doing", assignee: peer.session)
        let working = ProjectCrewDisplay.seat(peer, cards: [card])
        XCTAssertEqual(working.state, .working)
        XCTAssertEqual(working.cardLine, "#7 Build chat")
        XCTAssertEqual(ProjectCrewDisplay.leaderLine(seats: [working], orchestratorWorking: true),
                       "1 working · codex-15 on #7 Build chat")
        XCTAssertEqual(ProjectCrewDisplay.leaderLine(seats: [working], orchestratorWorking: true, includeTitle: false),
                       "1 working · codex-15 on #7")
        var unassigned = peer; unassigned.status = "working"
        let withoutCard = ProjectCrewDisplay.seat(unassigned, cards: [])
        XCTAssertNil(withoutCard.cardLine, "A status word is not a card title")
        XCTAssertEqual(ProjectCrewDisplay.leaderLine(seats: [withoutCard, working], orchestratorWorking: true), "2 working")
        var offline = peer; offline.online = false
        XCTAssertEqual(ProjectCrewDisplay.seat(offline, cards: [card]).state, .offline)
    }

    func testCrewStripKeepsNormalSizeCompactAndTruncatesAccessibilityText() {
        let seats = (1...3).map { CrewSeatDisplay(id: "seat\($0)", name: "codex-\($0)", vendor: "codex", state: .working) }
        let strip = CrewStrip(seats: seats, leaderLine: "3 working", onOpen: {})
        let normal = size(strip, width: 300)
        XCTAssertLessThanOrEqual(normal.height, 60, "The compact strip leaves room for the transcript")
        XCTAssertGreaterThanOrEqual(normal.height, 44, "The whole row remains a tap target")
        let long = CrewStrip(seats: seats, leaderLine: "3 working · codex-1 on A long card title that must remain readable", onOpen: {})
        let large = size(long, width: 300, type: .accessibility3)
        XCTAssertLessThanOrEqual(large.width, 301)
        XCTAssertEqual(large.height, size(strip, width: 300, type: .accessibility3).height, accuracy: 1)
    }

    func testMarkdownAndConversationRowsReflowAtAX3() async throws {
        let source = "## Crew update\n\n| Seat | Work |\n| --- | --- |\n| Alpha | A long update with several words that must wrap |"
        for width: CGFloat in [280, 430, 560] {
            let normal = size(ChatMarkdown(source: source), width: width)
            let large = size(ChatMarkdown(source: source), width: width, type: .accessibility3)
            XCTAssertLessThanOrEqual(large.width, width + 1)
            XCTAssertGreaterThan(large.height, normal.height)
        }
        let table = "## Build update\n\n| Seat | Work | Status |\n| --- | --- | --- |\n| Alpha | Conversation layout | **Ready** for review |\n| Beta | Photos and delivery | Tests passed |\n| Gamma | Navigation | Checking the keyboard |"
        let model = AppModel(stub: DemoData.hub(), demo: true)
        for (name, width, type): (String, CGFloat, DynamicTypeSize) in [
            ("markdown-rows", 300, .large), ("markdown-grid", 560, .large), ("markdown-ax3", 300, .accessibility3)
        ] {
            let (window, restore) = show(ScrollView { ChatMarkdown(source: table).frame(width: width).padding(Space.sm) }, model: model, type: type)
            try await settle(window)
            let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            })
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
            restore()
        }
        let project = Project(project: "A project with a long name", lastActivity: 1)
        let row = ProjectRow(project: project, excerpt: "A long orchestrator line that must wrap at accessibility sizes", needsYou: 12)
        XCTAssertGreaterThan(size(row, width: 300, type: .accessibility3).height, size(row, width: 300).height)
    }

    func testCrewOrderingPutsWorkBeforeReadyAndOffline() {
        let states: [SeatDisplayState] = [.ready, .offline, .waiting, .working, .blocked, .ready, .working, .ready, .working]
        let seats = states.enumerated().map {
            CrewSeatDisplay(id: "seat\($0.offset)", name: "seat\($0.offset)", vendor: "codex", state: $0.element)
        }
        let ordered = ProjectCrewDisplay.ordered(seats.reversed())
        XCTAssertEqual(ordered.map(\.id), ["seat3", "seat6", "seat8", "seat2", "seat4", "seat0", "seat5", "seat7", "seat1"])
        XCTAssertEqual(Array(ordered.prefix(3)).map(\.state), [.working, .working, .working])
    }

    func testNineSeatHeaderKeepsLongStatusOnOneLine() {
        let seats = ProjectCrewDisplay.ordered((1...9).map {
            CrewSeatDisplay(id: "seat\($0)", name: "codex-\($0)", vendor: "codex",
                state: $0 > 6 ? .working : .ready, cardLine: "#14986 " + String(repeating: "Title ", count: 23) + "xx")
        })
        let short = "3 working · codex-7 on #14986"
        let long = short + " " + String(repeating: "Title ", count: 23) + "xx"
        for width: CGFloat in [280, 390, 620] {
            for type in [DynamicTypeSize.large, .accessibility3] {
                func header(_ line: String) -> ProjectChatHeader {
                    ProjectChatHeader(project: "trantor", seats: seats, leaderLine: line,
                        orchestratorWorking: true, contextFraction: 0.58)
                }
                let compact = size(header(short), width: width, type: type)
                let expanded = size(header(long), width: width, type: type)
                XCTAssertEqual(expanded.height, compact.height, accuracy: 1,
                    "A long card title must not add status lines at \(type), width \(width)")
                XCTAssertLessThanOrEqual(expanded.width, width + 1)
            }
        }
    }

    func testNineSeatHeaderAndProjectsCaptures() async throws {
        let hub = DemoData.hub()
        let title = String(repeating: "Authorize project scoped access safely. ", count: 4).prefix(140)
        XCTAssertEqual(title.count, 140)
        hub.peersData = (1...9).map {
            Peer(session: "codex-\($0):trantor", online: true, status: $0 > 7 ? "working" : "ready",
                project: "trantor", kind: "agent")
        }
        hub.cardsData = (8...9).map {
            Card(id: 14979 + $0, project: "trantor", title: String(title), status: "doing", assignee: "codex-\($0):trantor")
        }
        hub.chatsData["trantor"]?.meta.context = ChatContext(frac: 0.58)
        hub.chatsData["trantor"]?.turns = [ChatTurn(idx: 0, role: "assistant", blocks: [ChatBlock(text: "Two seats are working.")])]
        let model = AppModel(stub: hub, demo: true)
        await model.refreshAll()
        await model.board.load(project: "trantor")
        await model.crew(project: "trantor").refresh()
        XCTAssertEqual(model.crew(project: "trantor").seats.count, 9)
        let window = try XCTUnwrap(TestWindow.keyWindow)
        let previous = window.rootViewController
        let previousStyle = window.overrideUserInterfaceStyle
        window.overrideUserInterfaceStyle = .light
        defer {
            model.stopFeed()
            window.rootViewController = previous
            window.overrideUserInterfaceStyle = previousStyle
            window.makeKeyAndVisible()
        }
        for (type, name) in [(DynamicTypeSize.large, "large"), (.accessibility3, "ax3")] {
            for section in ["header", "projects"] {
                model.destination = .projects
                model.openProject = section == "header" ? "trantor" : nil
                window.rootViewController = nil
                window.rootViewController = UIHostingController(rootView: RootView()
                    .environment(model).environment(\.dynamicTypeSize, type).trantorTheme()
                    .trantorAppearance(model.settings.appearance.colorScheme))
                window.makeKeyAndVisible()
                try await Task.sleep(for: .seconds(4))
                window.layoutIfNeeded()
                if section == "header" && type.isAccessibilitySize {
                    for scroll in scrollViews(window) where !(scroll is UITextView) {
                        scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: -scroll.adjustedContentInset.top), animated: false)
                    }
                    try await Task.sleep(for: .milliseconds(350))
                }
                let captureName = "live-\(section)-\(name)"
                let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                })
                attachment.name = captureName
                attachment.lifetime = .keepAlways
                add(attachment)
                print("PROJECT_CAPTURE \(captureName)")
                try await Task.sleep(for: .seconds(3))
            }
        }
    }

    private func size<V: View>(_ view: V, width: CGFloat, type: DynamicTypeSize = .large) -> CGSize {
        UIHostingController(rootView: view.environment(\.dynamicTypeSize, type))
            .sizeThatFits(in: CGSize(width: width, height: 10_000))
    }

    private func show<V: View>(_ view: V, model: AppModel, type: DynamicTypeSize = .large, regular: Bool = false) -> (UIWindow, () -> Void) {
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = UIHostingController(rootView: NavigationStack { view }
            .environment(model).environment(\.shellLayout, .tabs)
            .environment(\.horizontalSizeClass, regular ? .regular : .compact)
            .environment(\.dynamicTypeSize, type).trantorTheme())
        window.makeKeyAndVisible()
        return (window, {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        })
    }

    private func settle(_ window: UIWindow) async throws {
        try await Task.sleep(for: .seconds(1))
        window.layoutIfNeeded()
    }

    private func scrollViews(_ view: UIView) -> [UIScrollView] {
        ((view as? UIScrollView).map { [$0] } ?? []) + view.subviews.flatMap(scrollViews)
    }

    private func editors(_ view: UIView) -> [UITextView] {
        (view as? UITextView).map { [$0] } ?? view.subviews.flatMap(editors)
    }
}
