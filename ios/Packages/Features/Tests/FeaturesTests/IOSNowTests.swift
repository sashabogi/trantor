import XCTest
import Vision
import SwiftUI
import HubClient
import TrantorCore
import TrantorDesign
import TrantorStore
@testable import Features

@MainActor
final class IOSNowTests: XCTestCase {
    private var items: [DecisionItem] {
        DecisionsStore.merge(
            holds: [Hold(id: 2, project: "trantor", file: "second.swift", ts: 20),
                    Hold(id: 1, project: "trantor", file: "first.swift", session: "codex-15", other: "claude-5", ts: 10)],
            proposals: [Proposal(id: 4, session: "kimi-4", project: "trantor", scope: "Deploy the preview", condition: "Tests pass", exclusions: "Production", ts: 1)],
            gates: [VerifyGate(id: 3, project: "trantor", claim: "Verify the result", why: "A regression", howToVerify: "Run the drill", by: "claude-5", ts: 1)],
            asks: [BusMessage(id: 5, ts: 1, from: "codex-10", text: "Which release?", project: "trantor", kind: "ask")], answeredAsks: [])
    }

    func testQueueKeepsStoreOrderAndDomainVerbs() {
        XCTAssertEqual(items.map(\.id), ["hold-1", "hold-2", "gate-3", "proposal-4", "ask-5"])
        let summaries = [items[0], items[2], items[3], items[4]].map(NowDecisionSummary.init)
        XCTAssertEqual(summaries.map(\.kind), ["File hold", "Verify gate", "Proposal", "Question"])
        XCTAssertEqual(summaries.map { $0.actions(authentication: "Face ID").orderedLabels }, [
            ["Open", "No-go", "Go with Face ID"],
            ["Open", "Failed", "Verified with Face ID"],
            ["Open in project", "Decline", "Approve with Face ID"],
            ["Open in project", "Send reply"]
        ])
        XCTAssertEqual(summaries[2].actions(authentication: "passcode").affirm, "Approve with passcode")
        XCTAssertEqual(summaries[2].actions(authentication: nil).affirm, "Approve")
    }

    func testSelectionIsExplicitSingleAndNeverFallsThroughToAnotherTitle() {
        var selection = NowSelection()
        XCTAssertNil(selection.current(id: nil, in: items))
        selection.select("gate-3", in: items)
        XCTAssertEqual(selection.current(id: "gate-3", in: items)?.id, "gate-3")
        selection.select("proposal-4", in: items)
        XCTAssertEqual(selection.item?.id, "proposal-4")
        XCTAssertNil(selection.current(id: "missing", in: items))
        let remaining = items.filter { $0.id != "proposal-4" }
        selection.select("proposal-4", in: remaining)
        XCTAssertEqual(selection.current(id: "proposal-4", in: remaining)?.id, "proposal-4",
                       "a removed split selection retains its own context for the safe outcome")
        selection.select(nil, in: remaining)
        XCTAssertNil(selection.item)
        XCTAssertNil(selection.current(id: nil, in: remaining))
    }

    func testRefreshUpdatesOnlyTheSelectedContext() {
        var selection = NowSelection()
        selection.select("hold-1", in: items)
        let updated = DecisionItem(kind: .hold(Hold(id: 1, file: "renamed.swift")))
        selection.select("hold-1", in: [updated] + items.dropFirst())
        XCTAssertEqual(selection.item, updated)
        selection.select("missing", in: items)
        XCTAssertNil(selection.item)
    }

    func testAllClearRequiresBothFreshReadsAndConnection() {
        var fresh = Freshness()
        fresh.fresh()
        func clear(_ decisions: Freshness, _ fleet: Freshness, connected: Bool = true) -> Bool {
            NowPresentation.allClear(items: [], peers: [], connected: connected, decisions: decisions, fleet: fleet)
        }
        XCTAssertTrue(clear(fresh, fresh))
        XCTAssertFalse(clear(fresh, fresh, connected: false))
        XCTAssertFalse(clear(Freshness(), fresh))
        XCTAssertFalse(clear(fresh, Freshness()))
        var cached = Freshness()
        cached.fromCache(savedAt: Date())
        XCTAssertFalse(clear(cached, fresh))
        XCTAssertFalse(clear(fresh, cached))
        var loading = fresh
        loading.begin(step: "Reading")
        XCTAssertTrue(clear(loading, fresh), "a poll in flight over confirmed reads stays all clear")
        var unauthorized = fresh
        unauthorized.failed(HubError.unauthorized("Pair again"))
        XCTAssertFalse(clear(unauthorized, fresh))
        XCTAssertEqual(unauthorized.failure?.recovery, .pairAgain)
        XCTAssertFalse(NowPresentation.allClear(items: items, peers: [], connected: true, decisions: fresh, fleet: fresh))
        let working = Peer(session: "codex", online: true, status: "working")
        XCTAssertFalse(NowPresentation.allClear(items: [], peers: [working], connected: true, decisions: fresh, fleet: fresh))
    }

    func testWorkingUsesLiveStateAndAccessibleMachineWithLastSeen() {
        let peer = Peer(session: "codex-15", online: true, status: "working on I4", project: "trantor", lastSeen: 100, machine: "Mac Studio")
        let idle = Peer(session: "idle", online: true, status: "idle")
        let offline = Peer(session: "offline", status: "working")
        let failed = Peer(session: "failed", online: true, status: "working", health: "failed")
        XCTAssertEqual(NowPresentation.working([peer, idle, offline, failed]), [peer])
        let row = NowWorkingRow(peer: peer, action: {})
        XCTAssertEqual(row.accessibilityText(age: "Last seen 2m"), "codex-15, trantor, Working, working on I4, Mac Studio, Last seen 2m")
    }

    func testRowsAndEveryDecisionFitLargeTextInBothAppearances() {
        let model = AppModel(stub: StubHub(), demo: true)
        model.decisions.requiresAuthentication = { true }
        model.decisions.authenticationMethod = { "Face ID" }
        for scheme in [ColorScheme.light, .dark] {
            for width: CGFloat in [320, 466, 669] {
                for item in [items[0], items[2], items[3], items[4]] {
                    let card = DecisionItemCard(item: item, state: nil, note: .constant("A retained draft"), onOpen: {})
                        .environment(model).environment(\.colorScheme, scheme)
                        .environment(\.trantorCalmMotion, true)
                    let large = size(card, width: width, type: .accessibility5)
                    XCTAssertLessThanOrEqual(large.width, width + 1)
                    XCTAssertGreaterThan(large.height, 44)
                }
            }
        }
        let row = NowDecisionRow(item: items[0], selected: true, action: {})
        let normal = size(row, width: 320)
        let large = size(row, width: 320, type: .accessibility5)
        XCTAssertGreaterThanOrEqual(normal.height, 64)
        XCTAssertGreaterThan(large.height, normal.height)
        XCTAssertLessThanOrEqual(large.width, 321)
    }

    func testReplyEditorCanReceiveFocusAndKeepsDraftWhenWriteFails() async throws {
        let hub = StubHub()
        let model = AppModel(stub: hub, demo: true)
        model.decisions.requiresAuthentication = { false }
        hub.writeError = .forbidden("No permission")
        let ask = BusMessage(id: 5, from: "codex-10", text: "Which release?", project: "trantor", kind: "ask")
        let draft = Draft()
        let item = DecisionItem(kind: .ask(ask))
        let host = UIHostingController(rootView: DecisionItemCard(item: item, state: nil,
            note: Binding(get: { draft.text }, set: { draft.text = $0 }), onOpen: {}).environment(model))
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible() }
        try await Task.sleep(for: .milliseconds(300))
        window.layoutIfNeeded()
        let editor = try XCTUnwrap(descendants(window).compactMap { $0 as? UITextView }.first)
        XCTAssertTrue(editor.becomeFirstResponder())
        editor.text = "Keep this answer"
        editor.delegate?.textViewDidChange?(editor)
        XCTAssertEqual(draft.text, "Keep this answer")
        await model.decisions.reply(to: ask, text: draft.text)
        XCTAssertEqual(model.decisions.actions[item.id], .failed("No permission"))
        XCTAssertEqual(draft.text, "Keep this answer")
        editor.resignFirstResponder()
    }

    func testConflictNoticeOpensInlineAfterItemDisappearsWithoutRootAlert() async throws {
        let hub = StubHub()
        let hold = Hold(id: 41, project: "trantor", file: "lease.swift", session: "codex-15")
        hub.holdsData = [hold]
        let model = AppModel(stub: hub, demo: true)
        model.decisions.requiresAuthentication = { false }
        await model.refreshAll()
        let host = UIHostingController(rootView: RootView().environment(model).trantorTheme())
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible() }
        try await Task.sleep(for: .milliseconds(300))
        hub.holdsData = []
        hub.writeError = .conflict("This request was resolved on the Mac.")
        await model.decisions.decideHold(hold, go: true)
        try await Task.sleep(for: .milliseconds(500))
        window.layoutIfNeeded()
        XCTAssertEqual(model.selectedDecision, "hold-41", "an unselected conflict routes to its retained detail")
        XCTAssertEqual(model.decisions.conflictItem?.id, "hold-41")
        XCTAssertTrue(model.decisions.items.isEmpty)
        XCTAssertNil(host.presentedViewController, "the outcome is inline, not a root alert")
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = "Now-inline-conflict"
        attachment.lifetime = .keepAlways
        add(attachment)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        try VNImageRequestHandler(cgImage: XCTUnwrap(image.cgImage)).perform([request])
        let words = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ").lowercased()
        XCTAssertTrue(words.contains("already decided"), words)
        XCTAssertTrue(words.contains("back to now"), words)
        XCTAssertFalse(words.contains("go with"), "conflicts must not expose an affirmative action")
        model.fallBackToNow()
        XCTAssertNil(model.selectedDecision)
    }

    func testModelSelectionAndDraftSurviveViewRecreation() async {
        let hub = StubHub()
        hub.inboxData = [BusMessage(id: 5, text: "Which release?", project: "trantor", kind: "ask")]
        let model = AppModel(stub: hub, demo: true)
        await model.decisions.refresh()
        model.open(.decision("ask-5"))
        model.decisions.drafts["ask-5"] = "Keep across a fold"
        for sizeClass in [UserInterfaceSizeClass.compact, .regular, .compact] {
            let host = UIHostingController(rootView: DecisionsView().environment(model).environment(\.horizontalSizeClass, sizeClass))
            _ = host.sizeThatFits(in: CGSize(width: sizeClass == .regular ? 951 : 466, height: 669))
            XCTAssertEqual(model.selectedDecision, "ask-5")
            XCTAssertEqual(model.decisions.drafts["ask-5"], "Keep across a fold")
        }
    }

    func testQueueRowsStayTwoLinesEvenWithLongTitles() {
        for type in [DynamicTypeSize.large, .xLarge, .accessibility5] {
            let short = DecisionItem(kind: .proposal(Proposal(id: 1, project: "example-project-a", scope: "Review")))
            let long = DecisionItem(kind: .proposal(Proposal(id: 2, project: "example-project-a",
                scope: String(repeating: "Review the complete deployment proposal. ", count: 20))))
            let shortSize = size(NowDecisionRow(item: short, selected: false, action: {}), width: 360, type: type)
            let longSize = size(NowDecisionRow(item: long, selected: false, action: {}), width: 360, type: type)
            XCTAssertEqual(shortSize.height, longSize.height, accuracy: 1, "Queue titles stay one line at \(type)")
        }
    }

    func testSplitSelectsFirstDecisionAndKeepsSelectionAfterRefresh() async throws {
        let hub = StubHub()
        hub.holdsData = [Hold(id: 1, project: "trantor", file: "first.swift")]
        hub.proposalsData = [Proposal(id: 2, project: "trantor", scope: "Second")]
        let model = AppModel(stub: hub, demo: true)
        await model.decisions.refresh()
        let host = UIHostingController(rootView: DecisionsView().environment(model)
            .environment(\.horizontalSizeClass, .regular))
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible() }
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(model.selectedDecision, "hold-1")
        model.open(.decision("proposal-2"))
        hub.holdsData.insert(Hold(id: 3, project: "trantor", file: "new.swift"), at: 0)
        await model.decisions.refresh()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(model.selectedDecision, "proposal-2")
    }

    func testDecisionActionsStayOnScreenWithLongBodyAtEveryTextSize() async throws {
        let model = AppModel(stub: StubHub(), demo: true)
        model.decisions.requiresAuthentication = { true }
        model.decisions.authenticationMethod = { "Face ID" }
        let item = DecisionItem(kind: .proposal(Proposal(id: 9, session: "codex-15", project: "example-project-a",
            scope: String(repeating: "Review the complete deployment proposal. ", count: 30),
            condition: "All checks pass", exclusions: "Production")))
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible() }
        for type in DynamicTypeSize.allCases {
            // The portrait Duo's lower pane is shorter than its landscape detail.
            for height: CGFloat in [360, 550] {
                let measured = ActionFrames()
                let card = DecisionItemCard(item: item, state: nil, note: .constant(""), onOpen: {})
                    .environment(model).environment(\.dynamicTypeSize, type)
                    .frame(height: height)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .background(Palette.panel)
                    .overlayPreferenceValue(DecisionActionBounds.self) { anchors in
                        GeometryReader { geometry in
                            let frames = anchors.mapValues { geometry[$0] }
                                .merging(["viewport": CGRect(origin: .zero, size: geometry.size)], uniquingKeysWith: { _, next in next })
                            Color.clear.onAppear { measured.frames = frames }
                                .onChange(of: frames) { _, next in measured.frames = next }
                        }.allowsHitTesting(false)
                    }
                let host = UIHostingController(rootView: card)
                window.rootViewController = host
                window.makeKeyAndVisible()
                try await Task.sleep(for: .milliseconds(250))
                window.layoutIfNeeded()
                let image = UIGraphicsImageRenderer(bounds: host.view.bounds).image { _ in
                    host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
                }
                let attachment = XCTAttachment(image: image)
                attachment.name = "Now-actions-\(type)-\(Int(height))"
                attachment.lifetime = .keepAlways
                add(attachment)
                let viewport = try XCTUnwrap(measured.frames["viewport"])
                let cardBounds = try XCTUnwrap(measured.frames["card"]).intersection(viewport)
                for identifier in ["decision.affirm", "decision.decline"] {
                    let frame = try XCTUnwrap(measured.frames[identifier], "Missing \(identifier) at \(type), \(height)")
                    XCTAssertGreaterThan(frame.width, 0)
                    XCTAssertGreaterThan(frame.height, 0)
                    XCTAssertTrue(cardBounds.insetBy(dx: -1, dy: -1).contains(frame),
                        "\(identifier) \(frame) outside visible card \(cardBounds) at \(type), \(height)")
                }
            }
        }
    }

    private final class ActionFrames { var frames: [String: CGRect] = [:] }

    private final class Draft { var text = "" }

    private func size<V: View>(_ view: V, width: CGFloat, type: DynamicTypeSize = .large) -> CGSize {
        UIHostingController(rootView: view.environment(\.dynamicTypeSize, type))
            .sizeThatFits(in: CGSize(width: width, height: 20_000))
    }

    private func descendants(_ view: UIView) -> [UIView] { [view] + view.subviews.flatMap(descendants) }
}
