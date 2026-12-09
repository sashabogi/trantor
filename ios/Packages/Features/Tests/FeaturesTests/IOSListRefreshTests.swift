import HubClient
import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore
import Vision
import XCTest
@testable import Features

/// Every screen that reads from the hub is mounted, a line the reader can see is held, and the
/// real stores are polled six times with the same data, one of them slow, each poll observed while
/// it is in flight and after it lands. Nothing on screen may move. A failing hub may show its failure once,
/// and the retry must not move it. A row that arrives at the top may move the held line only for a
/// reader who is at the top.
@MainActor
final class IOSListRefreshTests: XCTestCase {
    func testProjectsListIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Projects", view: { _ in AnyView(ProjectsView()) }, freshness: { $0.projects.freshness }) { hub, n in
            hub.projectsData.append(Project(project: "aaa-arrival-\(n)", brief: "Arrival", lastActivity: DemoData.ago(300)))
            return "arrival"
        })
    }

    func testBoardIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Board", view: { _ in AnyView(BoardView(project: "trantor")) }, freshness: { $0.board.freshness },
                               hold: ["Fixture card"]) { hub, n in
            hub.cardsData.append(Card(id: n, project: "trantor", title: "Arrival card", status: "blocked"))
            return "arrival"
        })
    }

    func testCardSheetIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Card sheet", view: { model in
            AnyView(CardDetailView(card: model.board.cards.first { $0.id == 12079 } ?? Card(id: 12079)))
        }, freshness: { $0.board.freshness }, prepare: { model in await model.board.open(card: 12079) },
            extraPoll: { model in await model.board.open(card: 12079) }))
    }

    /// Seats are a grid: a seat that sorts first would move every tile one cell along, which no scroll
    /// position can cancel, so away from the top it takes the cell after the last one.
    func testCrewIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Crew", view: { model in AnyView(CrewView(store: model.crew(project: "trantor"))) },
                               freshness: { $0.crew(project: "trantor").freshness }, hold: Self.words) { hub, n in
            hub.peersData.append(Peer(session: "aaa-arrive-\(n):trantor", online: true, status: "working", project: "trantor",
                                      llm: "codex", model: "gpt-5.5", kind: "agent", lastSeen: DemoData.ago(0.1)))
            return "arrive"
        })
    }

    func testCrewSeatsKeepTheirCellsForAReaderAwayFromTheTop() {
        func seat(_ name: String) -> Peer { Peer(session: "\(name):trantor", online: true, project: "trantor", kind: "agent") }
        let drawn = ["birch:trantor", "cedar:trantor", "delta:trantor"]
        let sorted = [seat("amber"), seat("cedar"), seat("birch"), seat("delta")]
        XCTAssertEqual(CrewPresentation.held(sorted, order: drawn, atTop: false).map(\.session),
                       drawn + ["amber:trantor"], "a seat that arrives, and one that changes state, move no tile")
        XCTAssertEqual(CrewPresentation.held(sorted, order: drawn, atTop: true).map(\.session), sorted.map(\.session),
                       "a reader at the top sees the seats in order")
        XCTAssertEqual(CrewPresentation.held(sorted, order: [], atTop: false).map(\.session), sorted.map(\.session))
        XCTAssertEqual(CrewPresentation.held([seat("delta"), seat("amber")], order: drawn, atTop: false).map(\.session),
                       ["delta:trantor", "amber:trantor"], "a seat that left is not drawn")
    }

    func testSeatSheetIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Seat sheet", view: { model in
            AnyView(CrewSeatSheet(peer: model.fleet.peers.first { $0.session == "codex-4:trantor" } ?? Peer(session: "codex-4:trantor"),
                                  store: model.crew(project: "trantor")))
        }, freshness: { $0.fleet.freshness }))
    }

    func testFleetSeatsAreStillAcrossPolls() async throws {
        try await check(Screen(name: "Fleet seats", view: { _ in AnyView(FleetView()) }, freshness: { $0.fleet.freshness }) { hub, n in
            hub.peersData.append(Peer(session: "arrival-\(n):aardvark", online: true, status: "working", project: "aardvark",
                                      llm: "codex", model: "gpt-5.5", kind: "agent", lastSeen: DemoData.ago(0.1)))
            return "arrival"
        })
    }

    func testFleetSeatDetailIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Fleet seat detail", view: { model in
            AnyView(FleetSeatDetail(peer: model.fleet.peers.first { $0.session == "codex-4:trantor" } ?? Peer(session: "codex-4:trantor")))
        }, freshness: { $0.fleet.freshness }))
    }

    func testFleetMachinesAreStillAcrossPolls() async throws {
        try await check(Screen(name: "Fleet machines", view: { _ in AnyView(FleetView()) },
                               freshness: { $0.crew(project: "trantor").freshness },
                               prepare: { model in model.fleetSegment = .machines }) { hub, n in
            hub.rosterMachinesData?.append(CrewRosterMachine(machine: "aaa-arrival-\(n)", updatedAt: Date().timeIntervalSince1970 * 1000))
            return "arrival"
        })
    }

    func testFleetUsageIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Fleet usage", view: { _ in AnyView(FleetView()) }, freshness: { $0.usage.freshness },
                               prepare: { model in model.fleetSegment = .cost }, hold: Self.words) { hub, n in
            hub.usageData.insert(UsageProvider(provider: "aaa-arrival\(n)", label: "Aaa arrival \(n == 1 ? "one" : "two")", kind: "prepaid",
                                               machine: "mac-amber", ageMs: 60_000, remaining: 5), at: 0)
            return "arrival"
        })
    }

    func testActivityEventsAreStillAcrossPolls() async throws {
        try await check(Screen(name: "Activity events", view: { _ in AnyView(FeedView()) }, freshness: { $0.feed.freshness }) { hub, n in
            hub.eventsData.append(HubEvent(id: 5000 + n, ts: Date().timeIntervalSince1970 * 1000, type: "message", project: "trantor",
                                           by: "codex-4:trantor", payload: .object(["text": .string("Arrival event lands")])))
            return "arrival"
        })
    }

    func testMessagesListIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Messages list", view: { _ in AnyView(InboxView()) }, freshness: { $0.inbox.freshness }) { hub, n in
            hub.inboxData.append(BusMessage(id: 90000 + n, ts: Date().timeIntervalSince1970 * 1000, from: "arrival-\(n):trantor",
                                            to: "ios-user", text: "Arrival message lands.", project: "trantor"))
            return "arrival"
        })
    }

    func testMessageThreadIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Message thread", view: { _ in AnyView(ThreadView(counterpart: "amber:trantor")) },
                               freshness: { $0.inbox.freshness }))
    }

    func testNowQueueIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Now queue", view: { _ in AnyView(DecisionsView()) }, freshness: { $0.decisions.freshness }) { hub, n in
            hub.holdsData.append(Hold(id: n, project: "trantor", file: "Sources/arrival.swift", session: "arrival-\(n):trantor",
                                      other: "kimi-8:trantor", ts: DemoData.ago(900 + Double(n) * 10)))
            return "arrival"
        })
    }

    func testNowDetailIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Now detail", view: { _ in AnyView(DecisionsView()) }, freshness: { $0.decisions.freshness },
                               prepare: { model in model.selectedDecision = model.decisions.items.first?.id }))
    }

    func testNowAllClearIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Now all clear", view: { _ in AnyView(DecisionsView()) }, freshness: { $0.decisions.freshness },
                               empty: true))
    }

    func testSettingsIsStillAcrossPolls() async throws {
        try await check(Screen(name: "Settings", view: { _ in AnyView(SettingsView()) }, freshness: { $0.decisions.freshness }))
    }

    func testReadStateShowsOnlyFirstLoadStaleAndFailure() {
        var freshness = Freshness()
        XCTAssertFalse(StandardReadRule.showsLoading(hasContent: false, freshness: freshness))
        freshness.begin(step: "Reading")
        XCTAssertTrue(StandardReadRule.showsLoading(hasContent: false, freshness: freshness), "a first load says it is loading")
        freshness.fresh()
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .empty)
        freshness.begin(step: "Reading")
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .empty,
                       "an empty list stays an empty list while the next poll is in flight")
        XCTAssertFalse(StandardReadRule.showsLoading(hasContent: false, freshness: freshness))
        XCTAssertFalse(StandardReadRule.showsLoading(hasContent: true, freshness: freshness))
        freshness.failed(HubError.offline(op: nil))
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .failure)
        freshness.begin(step: "Reading")
        XCTAssertTrue(freshness.isStale, "a retry after a failure is still stale")
        XCTAssertFalse(StandardReadRule.showsLoading(hasContent: true, freshness: freshness), "rows on screen are refreshed in silence")
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .failure,
                       "a failure stays on screen while its retry is in flight")
        XCTAssertFalse(StandardReadRule.showsLoading(hasContent: false, freshness: freshness))
        freshness.cancel()
        XCTAssertNotNil(freshness.failure, "a retry that is given up leaves the failure")
        freshness.begin(step: "Reading")
        freshness.fresh()
        XCTAssertNil(freshness.retryOf)
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .empty)
    }

    func testReadingPositionMovesOnlyForAReaderAwayFromTheTop() {
        let held: [AnyHashable: CGFloat] = ["b": 300, "c": 360]
        let arrived: [AnyHashable: CGFloat] = ["new": 240, "b": 360, "c": 420]
        XCTAssertEqual(ReadingPositionKeeper.correction(held: held, now: arrived, distanceFromTop: 280), 60)
        XCTAssertNil(ReadingPositionKeeper.correction(held: held, now: arrived, distanceFromTop: 0), "a reader at the top sees the new row")
        XCTAssertNil(ReadingPositionKeeper.correction(held: held, now: held, distanceFromTop: 280), "nothing arrived")
        XCTAssertNil(ReadingPositionKeeper.correction(held: held, now: arrived, distanceFromTop: 280, scrolled: 60),
                     "the scroll view already moved by what arrived")
        XCTAssertEqual(ReadingPositionKeeper.correction(held: held, now: ["c": 300], distanceFromTop: 280), -60,
                       "the next held row takes over when the first one leaves")
        XCTAssertNil(ReadingPositionKeeper.correction(held: held, now: ["z": 10], distanceFromTop: 280))
    }

    // MARK: - The drill

    private struct Screen {
        let name: String
        let view: @MainActor (AppModel) -> AnyView
        let freshness: @MainActor (AppModel) -> Freshness
        var prepare: (@MainActor (AppModel) async -> Void)?
        var extraPoll: (@MainActor (AppModel) async -> Void)?
        var empty = false
        /// Words of the rows this screen lists; the held line is one of them when given.
        var hold: [String]?
        /// Adds a row that sorts to the top; returns a word of it to look for, or nil.
        var addTop: (@MainActor (StubHub, Int) -> String?)?

        init(name: String, view: @escaping @MainActor (AppModel) -> AnyView, freshness: @escaping @MainActor (AppModel) -> Freshness,
             prepare: (@MainActor (AppModel) async -> Void)? = nil, extraPoll: (@MainActor (AppModel) async -> Void)? = nil,
             empty: Bool = false, hold: [String]? = nil, addTop: (@MainActor (StubHub, Int) -> String?)? = nil) {
            self.name = name; self.view = view; self.freshness = freshness
            self.prepare = prepare; self.extraPoll = extraPoll; self.empty = empty; self.hold = hold; self.addTop = addTop
        }
    }

    private struct Sample {
        let offset: CGFloat
        let viewport: CGRect
        let contentHeight: CGFloat
        let target: CGRect?

        /// The largest distance anything moved, in points; infinite when the held line is gone.
        func distance(from other: Sample) -> CGFloat {
            guard let target, let was = other.target else { return other.target == nil && target == nil ? 0 : .infinity }
            return [abs(offset - other.offset), abs(viewport.minY - other.viewport.minY), abs(viewport.height - other.viewport.height),
                    abs(target.minX - was.minX), abs(target.minY - was.minY), abs(target.width - was.width),
                    abs(target.height - was.height)].max() ?? 0
        }
    }

    private func check(_ screen: Screen) async throws {
        let hub = screen.empty ? Self.emptyHub() : Self.hub()
        let model = AppModel(stub: hub, identity: "ios-user", demo: true)
        let crew = model.crew(project: "trantor")
        let poll: @MainActor () async -> Void = {
            async let a: Void = model.decisions.refresh()
            async let b: Void = model.projects.refresh()
            async let c: Void = model.inbox.refresh()
            async let d: Void = model.fleet.refresh()
            async let e: Void = model.cost.refresh()
            async let f: Void = model.feed.refresh()
            async let g: Void = model.board.load(project: "trantor")
            async let h: Void = crew.refresh()
            async let i: Void = model.usage.refresh()
            _ = await (a, b, c, d, e, f, g, h, i)
            await screen.extraPoll?(model)
        }
        await poll()
        await screen.prepare?(model)

        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = UIHostingController(rootView: NavigationStack { screen.view(model) }
            .environment(model).environment(\.scenePhase, .inactive).trantorTheme())
        window.makeKeyAndVisible()
        defer {
            hub.releaseReads()
            window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible(); model.stopFeed()
        }
        try await settle(window, 700)
        await poll()
        try await settle(window, 300)

        let scroll = try XCTUnwrap(scrolls(window).filter { !($0 is UITextView) && $0.contentSize.height >= $0.contentSize.width / 4 }
            .max { $0.contentSize.height < $1.contentSize.height }, "\(screen.name): no scroll view")
        let top = -scroll.adjustedContentInset.top
        let scrollable = bottom(scroll) - top > 80
        if scrollable {
            scroll.setContentOffset(CGPoint(x: 0, y: top + min(bottom(scroll) - top, 180)), animated: false)
            try await settle(window, 400)
        }
        let viewport = scroll.convert(scroll.bounds, to: window)
        let first = try lines(window)
        let target = try XCTUnwrap(first.filter { line in
            line.1.midY > viewport.minY + 30 && line.1.midY < viewport.maxY - 30 && first.filter { $0.0 == line.0 }.count == 1 &&
                (screen.hold.map { $0.contains { line.0.localizedCaseInsensitiveContains($0) } }
                    ?? (line.0.count > 6 && line.0.rangeOfCharacter(from: .decimalDigits) == nil))
        }.max { $0.1.midY < $1.1.midY }, "\(screen.name): no line to hold in \(first.map(\.0))").0
        // The held line is read from a strip of the screen around where it was first seen, which is
        // much quicker than reading the whole screen, and a strip whose pixels are the ones already
        // read is not read again: the line is where it was read. A line that is not in the strip is
        // looked for on the whole screen, and its place is measured from where the whole screen first had it.
        let whole = try XCTUnwrap(first.first { $0.0 == target }).1
        let strip = CGRect(x: 0, y: whole.minY - 40, width: window.bounds.width, height: whole.height + 80).intersection(window.bounds)
        let inStrip = try read(picture(window, in: strip), in: strip).first { $0.0 == target }?.1
        var read: [(pixels: Data, place: CGRect?)] = []
        @MainActor func place() throws -> CGRect? {
            let area = inStrip == nil ? window.bounds : strip
            let image = try picture(window, in: area)
            let pixels = try XCTUnwrap(image.dataProvider?.data) as Data
            if let known = read.first(where: { $0.pixels == pixels }) { return known.place }
            var found = try self.read(image, in: area).first { $0.0 == target }?.1
            if found == nil, let inStrip {
                found = try self.lines(window).first { $0.0 == target }?.1
                    .offsetBy(dx: inStrip.minX - whole.minX, dy: inStrip.minY - whole.minY)
            }
            read.append((pixels, found))
            return found
        }
        @MainActor func sample() throws -> Sample {
            Sample(offset: scroll.contentOffset.y, viewport: scroll.convert(scroll.bounds, to: window),
                   contentHeight: scroll.contentSize.height, target: try place())
        }
        let start = try sample()

        // Six polls that bring nothing new.
        let ticks = 6
        var pendingMove: CGFloat = 0, landedMove: CGFloat = 0
        for tick in 1...ticks {
            hub.holdReads()
            let refresh = Task { await poll() }
            // The last poll is slow: after a second the old screen drew a loading row.
            try await settle(window, tick == ticks ? 1150 : 150)
            XCTAssertTrue(screen.freshness(model).isLoading, "\(screen.name) tick \(tick): the poll is in flight")
            pendingMove = max(pendingMove, try sample().distance(from: start))
            hub.releaseReads()
            await refresh.value
            try await settle(window, 120)
            XCTAssertFalse(screen.freshness(model).isLoading, "\(screen.name) tick \(tick): the poll landed")
            landedMove = max(landedMove, try sample().distance(from: start))
        }
        print("LISTREFRESH \(screen.name): held \"\(target)\"; moved \(pendingMove)pt while polling, \(landedMove)pt after, over \(ticks) polls")
        XCTAssertEqual(pendingMove, 0, accuracy: 0.01, "\(screen.name) moved while a poll was in flight")
        XCTAssertEqual(landedMove, 0, accuracy: 0.01, "\(screen.name) moved after a poll landed")

        // A hub that fails may say so once. Its retry, in flight and failed again, moves nothing.
        hub.readError = .offline(op: nil)
        await poll()
        try await settle(window, 300)
        let failed = try sample()
        var retryMove: CGFloat = 0
        for _ in 1...2 {
            hub.holdReads()
            let refresh = Task { await poll() }
            try await settle(window, 150)
            retryMove = max(retryMove, try retryDistance(sample(), failed))
            hub.releaseReads()
            await refresh.value
            try await settle(window, 120)
            retryMove = max(retryMove, try retryDistance(sample(), failed))
        }
        print("LISTREFRESH \(screen.name): moved \(retryMove)pt across failed retries")
        XCTAssertEqual(retryMove, 0, accuracy: 0.01, "\(screen.name) moved while a failed read was retried")
        hub.readError = nil
        await poll()
        try await settle(window, 300)
        XCTAssertEqual(try sample().distance(from: start), 0, accuracy: 0.01, "\(screen.name) did not return to where it was after recovery")

        // A row arrives at the top.
        guard let addTop = screen.addTop else { return }
        if scrollable {
            _ = addTop(hub, 1)
            await poll()
            try await settle(window, 400)
            let after = try sample()
            let held = try XCTUnwrap(after.target, "\(screen.name): the held line left the screen when a row arrived above")
            let was = try XCTUnwrap(start.target)
            print("LISTREFRESH \(screen.name): a row arrived above; held line moved \(abs(held.minY - was.minY))pt, content grew \(after.contentHeight - start.contentHeight)pt")
            XCTAssertEqual(held.minY, was.minY, accuracy: 0.6, "\(screen.name): a reader away from the top was moved by a new row")
            XCTAssertEqual(after.viewport, start.viewport, "\(screen.name)")
        }
        scroll.setContentOffset(CGPoint(x: 0, y: top), animated: false)
        try await settle(window, 400)
        if let word = addTop(hub, 2) {
            await poll()
            try await settle(window, 400)
            XCTAssertEqual(scroll.contentOffset.y, top, accuracy: 0.6, "\(screen.name): a reader at the top stays at the top")
            XCTAssertTrue(try lines(window).contains { $0.0.localizedCaseInsensitiveContains(word) },
                          "\(screen.name): a reader at the top sees the new row")
        }
    }

    /// Between a shown failure and its retries, the held line and the scroll position hold. When the
    /// failure pushed the held line off screen, the scroll position and content height hold instead;
    /// a lazy list estimates the height of rows it has not drawn, so height is not compared otherwise.
    private func retryDistance(_ now: Sample, _ failed: Sample) throws -> CGFloat {
        guard failed.target != nil else { return max(abs(now.offset - failed.offset), abs(now.contentHeight - failed.contentHeight)) }
        return now.distance(from: failed)
    }

    // MARK: - Data

    private static let words = ["amber", "birch", "cedar", "delta", "ember", "fjord", "grove", "heron", "inlet", "jetty", "kelp", "larch",
                                "moss", "north", "otter", "pine", "quay", "reef", "shoal", "tide", "umber", "vale", "wharf", "yarrow"]

    /// The demo hub with enough rows on every list to scroll.
    private static func hub() -> StubHub {
        let hub = DemoData.hub()
        let nowMillis = Date().timeIntervalSince1970 * 1000
        hub.projectsData += words.enumerated().map { index, word in
            Project(project: "harbor-\(word)", brief: "Fixture project \(word)", phase: "idle",
                    lastActivity: DemoData.ago(400 + Double(index)), counts: ["todo": 1])
        }
        hub.peersData += words.enumerated().map { index, word in
            var peer = Peer(session: "\(word):trantor", online: true, status: index % 3 == 0 ? "working" : "idle", project: "trantor",
                            llm: "codex", model: "gpt-5.5", kind: "agent", lastSeen: DemoData.ago(1))
            peer.machine = "mac-\(words[index % 12])"
            return peer
        }
        hub.inboxData += words.enumerated().map { index, word in
            BusMessage(id: 30000 + index, ts: DemoData.ago(600 + Double(index)), from: "\(word):trantor", to: "ios-user",
                       text: "Note from \(word) about the build.", project: "trantor")
        }
        hub.inboxData += words.enumerated().map { index, word in
            BusMessage(id: 31000 + index, ts: DemoData.ago(500 - Double(index)), from: "amber:trantor", to: "ios-user",
                       text: "Thread line \(word) keeps its place.", project: "trantor")
        }
        hub.eventsData = (0..<60).map { index in
            HubEvent(id: 100 + index, ts: DemoData.ago(Double(300 - index)), type: "message", project: "trantor",
                     by: "\(words[index % 24]):trantor",
                     payload: .object(["text": .string("Report \(words[index % 24]) \(index < 24 ? "early" : index < 48 ? "later" : "latest")")]))
        }
        hub.holdsData += words.prefix(14).enumerated().map { index, word in
            Hold(id: 900 + index, project: "trantor", file: "Sources/\(word).swift", session: "\(word):trantor",
                 other: "codex-4:trantor", ts: DemoData.ago(30 + Double(index)))
        }
        hub.balancesData += words.prefix(12).enumerated().map { index, word in
            BalanceEntry(provider: word, label: word.capitalized, kind: "api", remaining: 10 + Double(index))
        }
        hub.usageData += words.prefix(12).enumerated().map { index, word in
            UsageProvider(provider: word, label: word.capitalized, kind: index % 2 == 0 ? "prepaid" : "quota", machine: "mac-\(word)",
                          ageMs: 120_000, remaining: index % 2 == 0 ? 10 + Double(index) : nil, remainingPct: index % 2 == 0 ? nil : 60)
        }
        hub.rosterMachinesData = words.prefix(12).map { CrewRosterMachine(machine: "mac-\($0)", updatedAt: nowMillis - 60_000) }
        hub.cardsData += words.enumerated().map { index, word in
            Card(id: 13000 + index, project: "trantor", title: "Fixture card \(word)", status: ["doing", "testing", "todo"][index % 3],
                 assignee: "\(word):trantor", updated: DemoData.ago(Double(index)))
        }
        return hub
    }

    /// A connected hub with nothing waiting and nobody working.
    private static func emptyHub() -> StubHub {
        let hub = DemoData.hub()
        hub.holdsData = []; hub.gatesData = []; hub.proposalsData = []; hub.inboxData = []
        hub.peersData = hub.peersData.map { peer in var idle = peer; idle.status = "idle"; return idle }
        return hub
    }

    // MARK: - Looking at the screen

    private func bottom(_ scroll: UIScrollView) -> CGFloat {
        max(-scroll.adjustedContentInset.top, scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
    }

    private func settle(_ window: UIWindow, _ milliseconds: Int) async throws {
        try await Task.sleep(for: .milliseconds(milliseconds))
        window.layoutIfNeeded()
    }

    private func scrolls(_ view: UIView) -> [UIScrollView] {
        ((view as? UIScrollView).map { [$0] } ?? []) + view.subviews.flatMap(scrolls)
    }

    /// What the window shows in `area`, as drawn.
    private func picture(_ window: UIWindow, in area: CGRect) throws -> CGImage {
        try XCTUnwrap(UIGraphicsImageRenderer(bounds: area).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }.cgImage)
    }

    private func lines(_ window: UIWindow) throws -> [(String, CGRect)] {
        try read(picture(window, in: window.bounds), in: window.bounds)
    }

    /// The lines of text in a picture of `area`, with their frames in the window.
    private func read(_ image: CGImage, in area: CGRect) throws -> [(String, CGRect)] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        try VNImageRequestHandler(cgImage: image).perform([request])
        return (request.results ?? []).compactMap { result in
            guard let text = result.topCandidates(1).first?.string else { return nil }
            let frame = result.boundingBox
            return (text, CGRect(x: area.minX + frame.minX * area.width, y: area.minY + (1 - frame.maxY) * area.height,
                                 width: frame.width * area.width, height: frame.height * area.height))
        }
    }
}
