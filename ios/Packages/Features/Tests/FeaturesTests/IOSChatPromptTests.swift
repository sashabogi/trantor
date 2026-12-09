import XCTest
import Vision
import SwiftUI
import HubClient
import TrantorCore
import TrantorDesign
import TrantorStore
@testable import Features

/// Slice D of #15026: the phone shows what a blocked session is asking, answers it, and shows a
/// held message with Cancel. Frames are drawn at 1x into .agent-bus-out/15170-frames.
@MainActor
final class IOSChatPromptTests: XCTestCase {
    private static let permission = ChatPrompt(id: "prompt_abc", kind: "permission", title: "Allow Bash?",
        text: "npm run build && npm test",
        options: [.init(id: "allow", label: "Allow once"), .init(id: "deny", label: "Deny")], answerable: true)
    private static let elicitation = ChatPrompt(id: "prompt_mcp", kind: "elicitation", title: "context7 asks",
        text: "You are using Context7 anonymously. How would you like to continue?",
        options: [.init(id: "accept", label: "Accept"), .init(id: "decline", label: "Decline")], answerable: true)
    private static let screen = ChatPrompt(id: "screen_1", kind: "unknown", title: "",
        text: "Do you trust the files in this folder?\n1. Yes, proceed\n2. No, exit")
    private static let sizes: [(String, DynamicTypeSize)] = [("default", .large), ("AX5", .accessibility5)]

    func testCopyNamesWhatDenyDoesAndNeverPointsAtADesktopControl() {
        let copy = ChatPromptCopy(prompt: Self.permission)
        XCTAssertEqual(Self.permission.options.map(copy.label(for:)), ["Allow once", "Deny and stop this turn"])
        XCTAssertEqual(copy.eyebrow, "Permission")
        XCTAssertEqual(copy.title, "Allow Bash?")
        let tool = ChatPromptCopy(prompt: Self.elicitation)
        XCTAssertEqual(Self.elicitation.options.map(tool.label(for:)), ["Accept", "Decline"],
                       "declining a tool's question does not stop the turn, so it does not say so")
        XCTAssertEqual(tool.eyebrow, "Question from a tool")
        let unknown = ChatPromptCopy(prompt: Self.screen)
        XCTAssertEqual(unknown.title, "The session is waiting at a prompt")
        XCTAssertEqual(unknown.eyebrow, "Waiting in the terminal")
        XCTAssertFalse(ChatPromptCopy.needsMac.contains("Terminal tray"))
        XCTAssertTrue(ChatPromptCopy.needsMac.contains("needs the Mac"))
    }

    func testHeaderReadsBlockedOnAPromptInsteadOfNoCrewConnected() {
        XCTAssertEqual(ProjectCrewDisplay.leaderLine(seats: [], orchestratorWorking: false), "No crew connected")
        XCTAssertEqual(ProjectCrewDisplay.leaderLine(seats: [], orchestratorWorking: false, blocked: true), "Blocked on a prompt")
        XCTAssertEqual(ProjectCrewDisplay.leaderLine(seats: [], orchestratorWorking: true, blocked: true), "Blocked on a prompt")
        let seat = CrewSeatDisplay(id: "codex-9", name: "codex-9", vendor: "codex", state: .working, cardLine: "#1 Build")
        XCTAssertEqual(ProjectCrewDisplay.leaderLine(seats: [seat], orchestratorWorking: false, blocked: true), "Blocked on a prompt")
        XCTAssertEqual(ProjectCrewDisplay.leaderLine(seats: [seat], orchestratorWorking: false), "1 working · codex-9 on #1 Build")
    }

    func testHeldAndCancelledAreNeverDrawnInTheFailureColour() {
        XCTAssertEqual(ChatOutgoingRow.color(.failed("x")), Palette.down)
        for delivery in [PromptDelivery.held("Allow Bash?"), .cancelled, .queued, .sending] {
            XCTAssertNotEqual(ChatOutgoingRow.color(delivery), Palette.down, "\(delivery)")
        }
    }

    /// Every text size, at the narrowest phone width and both Duo pane widths: the card keeps its
    /// width, grows instead of clipping, and at the largest size stacks its buttons.
    func testCardFitsEveryTextSizeAtPhoneAndDuoWidths() async {
        let store = await chat(prompt: Self.permission)
        for width: CGFloat in [320, 466, 600] {
            var heights: [CGFloat] = []
            for type in DynamicTypeSize.allCases {
                for prompt in [Self.permission, Self.elicitation, Self.screen] {
                    let fitted = size(ChatPromptCard(prompt: prompt, store: store).trantorTheme(), width: width, type: type)
                    XCTAssertLessThanOrEqual(fitted.width, width + 0.5, "\(prompt.kind) \(type) at \(width)")
                    XCTAssertGreaterThan(fitted.height, 0)
                    if prompt == Self.permission { heights.append(fitted.height) }
                }
                let row = size(ChatOutgoingRow(prompt: store.outgoing[0], store: store).trantorTheme(), width: width, type: type)
                XCTAssertLessThanOrEqual(row.width, width + 0.5, "held row \(type) at \(width)")
            }
            XCTAssertGreaterThan(heights.last ?? 0, (heights.first ?? 0) * 1.5, "the card follows the text size at \(width)")
        }
    }

    func testFramesShowTheCardTheMacOnlyNoticeAndTheHeldRow() async throws {
        let store = await chat(prompt: Self.permission)
        XCTAssertEqual(store.outgoing.first?.delivery, .held("Allow Bash?"))
        let other = await chat(prompt: Self.screen)
        for (name, type) in Self.sizes {
            let answerable = try await draw(ChatPromptCard(prompt: Self.permission, store: store), type: type, name: "card-answerable-\(name)")
            XCTAssertTrue(answerable.contains("Allow Bash?"), "\(answerable)")
            XCTAssertTrue(answerable.contains("Allow once"), "\(answerable)")
            XCTAssertTrue(answerable.contains("Deny and stop this turn"), "\(answerable)")
            XCTAssertFalse(answerable.contains("needs the Mac"), "\(answerable)")
            let unanswerable = try await draw(ChatPromptCard(prompt: Self.screen, store: other), type: type, name: "card-unanswerable-\(name)")
            XCTAssertTrue(unanswerable.contains("Do you trust the files in this folder?"), "\(unanswerable)")
            XCTAssertTrue(unanswerable.contains("needs the Mac"), "\(unanswerable)")
            for word in ["Allow", "Deny", "Accept", "Decline"] {
                XCTAssertFalse(unanswerable.contains(word), "an unanswerable prompt has no buttons: \(unanswerable)")
            }
            let held = try await draw(ChatOutgoingRow(prompt: store.outgoing[0], store: store), type: type, name: "held-row-\(name)")
            XCTAssertTrue(held.contains("Held until the prompt is answered"), "\(held)")
            XCTAssertTrue(held.contains("Cancel"), "\(held)")
        }
    }

    /// The row above the message box keeps one height at every text size, so a poll that changes its
    /// line never moves the chat: one line at the standard sizes, two at the accessibility sizes. At
    /// the largest size "Blocked on a prompt" is read whole from the drawn row.
    func testStatusRowKeepsOneHeightAndShowsBlockedWholeAtTheLargestSize() async throws {
        let seats = (9...11).map { CrewSeatDisplay(id: "codex-\($0)", name: "codex-\($0)", vendor: "codex", state: .working) }
        let onCard = "3 working · codex-11:trantor on #15170"
        let lines: [(String, [CrewSeatDisplay])] = [(ProjectCrewDisplay.blockedLine, []), ("Crew is ready", seats),
                                                    (onCard, seats), (onCard, []), (ProjectCrewDisplay.blockedLine, seats)]
        for width: CGFloat in [320, 466, 600] {
            for type in DynamicTypeSize.allCases {
                let heights = lines.map { size(CrewStrip(seats: $0.1, leaderLine: $0.0, onOpen: {}).trantorTheme(), width: width, type: type).height }
                for (height, line) in zip(heights, lines) {
                    // At the standard sizes a row with heads is a point or two taller than one without
                    // (as before #15170), so there each line is held against one with the same heads.
                    let same = type.isAccessibilitySize || line.1.isEmpty ? heights[0] : heights[1]
                    XCTAssertEqual(height, same, accuracy: 0.5, "\(line.0) with \(line.1.count) seats, \(type) at \(width)")
                    XCTAssertGreaterThanOrEqual(height, HitTarget.minimum, "\(type) at \(width)")
                }
            }
            // Two lines of the row's text and its padding: the row never takes a third.
            let two = size(Text("A\nB").font(.tCallout), width: width, type: .accessibility5).height + 2 * (Space.sm + 2)
            let row = size(CrewStrip(seats: [], leaderLine: onCard, onOpen: {}).trantorTheme(), width: width, type: .accessibility5).height
            XCTAssertEqual(row, two, accuracy: 1, "two lines at the largest size at \(width)")
            XCTAssertLessThanOrEqual(size(CrewStrip(seats: seats, leaderLine: onCard, onOpen: {}).trantorTheme(),
                                          width: width, type: .xxxLarge).height, 60, "one line at the largest standard size at \(width)")
        }
        let blocked = try await draw(CrewStrip(seats: [], leaderLine: ProjectCrewDisplay.blockedLine, onOpen: {}),
                                     type: .accessibility5, name: "status-row-blocked-AX5")
        XCTAssertTrue(blocked.contains("Blocked on a prompt"), "\(blocked)")
        XCTAssertFalse(Self.cut(blocked), "\(blocked)")
        let crewed = try await draw(CrewStrip(seats: seats, leaderLine: ProjectCrewDisplay.blockedLine, onOpen: {}),
                                    type: .accessibility5, name: "status-row-blocked-crew-AX5")
        XCTAssertTrue(crewed.contains("Blocked on a prompt"), "beside three heads: \(crewed)")
        XCTAssertFalse(Self.cut(crewed), "\(crewed)")
        // A line too long for two lines at this size is cut after the second; drawn for the record.
        _ = try await draw(CrewStrip(seats: seats, leaderLine: onCard, onOpen: {}), type: .accessibility5, name: "status-row-working-AX5")
        _ = try await draw(CrewStrip(seats: seats, leaderLine: onCard, onOpen: {}), type: .large, name: "status-row-working-default")
    }

    /// True when the text read from a frame ends a line in an ellipsis.
    private static func cut(_ read: String) -> Bool { read.contains("…") || read.contains("...") }

    /// The whole chat and Now on this simulator in its current pose; the frame name carries the
    /// window size, so a closed and an open Duo run leave both sets side by side.
    func testChatAndNowShowThePromptInThisPose() async throws {
        let hub = StubHub()
        hub.projectsData = [Project(project: "trantor")]
        hub.chatsData = ["trantor": Self.snapshot(Self.permission)]
        let model = AppModel(stub: hub, demo: true)
        await model.refreshAll()
        XCTAssertEqual(model.promptChats.map(\.project), ["trantor"])
        let store = model.chat(project: "trantor")
        store.requiresAuthentication = { false }
        _ = await store.send("Also update the changelog when the build passes.")
        let id = try XCTUnwrap(store.outgoing.first?.promptID)
        hub.promptsData = [id: PromptStatus(id: id, status: "queued", held: true, heldReason: "Allow Bash?")]
        await store.refreshReceipts()
        let pose = "\(Int(TestWindow.bounds.width))x\(Int(TestWindow.bounds.height))"
        for (name, type) in Self.sizes {
            let chat = try await drawWindow(ProjectChatView(store: store).environment(\.scenePhase, .inactive),
                                            model: model, type: type, name: "chat-\(pose)-\(name)")
            // At the largest size the header is one scroll up, so this is the row above the message box.
            XCTAssertTrue(chat.contains("Blocked on a prompt"), "\(chat)")
            XCTAssertFalse(Self.cut(chat), "nothing is cut at \(name): \(chat)")
            XCTAssertTrue(chat.contains("Message"), "the message box stays on screen at \(name): \(chat)")
            XCTAssertFalse(chat.contains("No crew"), "\(chat)")
            XCTAssertTrue(chat.contains("Held until the prompt is answered"), "\(chat)")
            XCTAssertTrue(chat.contains("Cancel"), "\(chat)")
            // At the largest size the newest lines fill the screen; the card is one scroll up.
            if type == .large { XCTAssertTrue(chat.contains("Deny and stop this turn"), "\(chat)") }
            let now = try await drawWindow(NavigationStack { DecisionsView() }, model: model, type: type, name: "now-\(pose)-\(name)")
            XCTAssertTrue(now.contains("Allow Bash?"), "\(now)")
            XCTAssertTrue(now.contains("Needs you"), "\(now)")
            XCTAssertFalse(now.contains("All clear"), "\(now)")
            XCTAssertFalse(now.contains("No decisions waiting"), "\(now)")
            // Open, the pane beside the list points at the prompt instead of saying nothing waits.
            if TestWindow.bounds.width > 700, type == .large {
                XCTAssertTrue(now.contains("waiting at a prompt"), "\(now)")
            }
        }
        // Answering from Now takes the same path as answering in the chat.
        await store.answer(promptID: Self.permission.id, choice: "allow")
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("answer:") }, ["answer:trantor:s1:prompt_abc:choice=allow"])
        hub.chatsData["trantor"] = Self.snapshot(nil)
        await model.refreshPrompts()
        XCTAssertTrue(model.promptChats.isEmpty)
    }

    // MARK: Fixtures

    private static func snapshot(_ prompt: ChatPrompt?) -> ChatSnapshot {
        ChatSnapshot(session: "s1", total: 1, turns: [
            ChatTurn(idx: 0, role: "assistant", blocks: [ChatBlock(text: "I will run the build and the tests now.")]),
        ], meta: ChatMeta(blocked: prompt != nil), prompt: prompt, host: "mac")
    }

    /// A store with the prompt pending and one message the hub is holding for it.
    private func chat(prompt: ChatPrompt) async -> ChatStore {
        let hub = StubHub()
        hub.chatsData = ["trantor": Self.snapshot(prompt)]
        let store = ChatStore(project: "trantor", api: hub)
        store.mayWrite = { true }
        await store.refresh()
        _ = await store.send("Also update the changelog when the build passes.")
        if let id = store.outgoing.first?.promptID {
            store.apply(PromptStatus(id: id, status: "queued", held: true, heldReason: prompt.title))
        }
        return store
    }

    private func size(_ view: some View, width: CGFloat, type: DynamicTypeSize) -> CGSize {
        UIHostingController(rootView: view.frame(width: width).environment(\.dynamicTypeSize, type))
            .sizeThatFits(in: CGSize(width: width, height: 20_000))
    }

    /// Draws one component at the window's width (a phone column, never wider than 466).
    private func draw(_ view: some View, type: DynamicTypeSize, name: String) async throws -> String {
        let width = min(TestWindow.bounds.width, 466)
        let content = view.padding(Space.md).frame(width: width).background(Palette.bg)
            .environment(\.dynamicTypeSize, type).trantorTheme()
        let height = UIHostingController(rootView: content).sizeThatFits(in: CGSize(width: width, height: 20_000)).height
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible() }
        window.frame = CGRect(x: 0, y: 0, width: width, height: ceil(height))
        let host = UIHostingController(rootView: content)
        host.safeAreaRegions = []
        window.rootViewController = host
        window.makeKeyAndVisible()
        try await Task.sleep(for: .milliseconds(300))
        window.layoutIfNeeded()
        return try capture(window, name: name)
    }

    private func drawWindow(_ view: some View, model: AppModel, type: DynamicTypeSize, name: String) async throws -> String {
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible(); model.stopFeed() }
        window.rootViewController = UIHostingController(rootView: view.environment(model)
            .environment(\.dynamicTypeSize, type).trantorTheme())
        window.makeKeyAndVisible()
        try await Task.sleep(for: .milliseconds(900))
        window.layoutIfNeeded()
        return try capture(window, name: name)
    }

    /// Writes the 1x frame and returns the text Vision reads from it, joined on one line.
    private func capture(_ window: UIWindow, name: String) throws -> String {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        var drawn = false
        let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
            drawn = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        XCTAssertTrue(drawn, "\(name): the window did not draw")
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        // FeaturesTests/Tests/Features/Packages/ios/<checkout>
        let checkout = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let out = checkout.appendingPathComponent(".agent-bus-out")
        if FileManager.default.fileExists(atPath: out.path) {
            let frames = out.appendingPathComponent("15170-frames")
            try FileManager.default.createDirectory(at: frames, withIntermediateDirectories: true)
            try XCTUnwrap(image.pngData()).write(to: frames.appendingPathComponent(name + ".png"))
        }
        // Reading is done on a sharper copy: 1x small text is too coarse for the recogniser.
        let sharp = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: XCTUnwrap(sharp.cgImage)).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
    }
}
