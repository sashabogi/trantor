import SwiftUI
import UIKit
import XCTest
import HubClient
import TrantorCore
import TrantorDesign
import TrantorStore
@testable import Features

/// IOS-STANDARD section 5, Fleet and Activity (#14974), on fixture hub data.
@MainActor
final class IOSFleetActivityTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private func ago(_ minutes: Double) -> Double { (now.timeIntervalSince1970 - minutes * 60) * 1000 }

    // MARK: Seats

    func testSeatStatusKeepsPresenceApartFromTaskState() {
        let cases: [(Peer, SeatStatus)] = [
            (Peer(session: "codex-4:trantor", online: true, status: "working on #12"), .working),
            (Peer(session: "kimi-8:trantor", online: true, status: "idle"), .idle),
            (Peer(session: "glm-4:trantor", online: true, status: "waiting for codex-4"), .waiting),
            (Peer(session: "codex:example-project-e", online: false, status: "working"), .offline),
            (Peer(session: "codex-9:trantor", online: true, status: "working", health: "down"), .failed),
            (Peer(session: "codex-10:trantor", online: false, status: "errored"), .failed),
        ]
        for (peer, expected) in cases {
            XCTAssertEqual(FleetSeatPresentation.status(peer), expected, peer.session)
        }
        XCTAssertEqual(FleetSeatPresentation.presence(Peer(session: "a", online: false)), "Offline")
        XCTAssertEqual(FleetSeatPresentation.lastSeen(Peer(session: "a")), "Last seen not reported")
        XCTAssertEqual(FleetSeatPresentation.lastSeen(Peer(session: "a", lastSeen: ago(5)), now: now),
                       "Seen \(ActivityAge.text(millis: ago(5), now: now))")
        let collision: JSONValue = .object(["file": .string("hub/events.mjs"), "sessions": .array([.string("codex-4"), .string("kimi-8")])])
        XCTAssertEqual(FleetSeatPresentation.collisionText(collision), "hub/events.mjs: codex-4, kimi-8")
    }

    func testOrchestratorNeverOffersCrewControl() {
        XCTAssertFalse(FleetSeatActions.canControl(Peer(session: "orchestrator:trantor", project: "trantor", kind: "agent"), host: ""))
        XCTAssertFalse(FleetSeatActions.canControl(Peer(session: "claude:trantor", project: "trantor", kind: "agent"), host: ""))
        XCTAssertFalse(FleetSeatActions.canControl(Peer(session: "codex-4:trantor", project: "trantor", kind: "agent"), host: "codex-4:trantor"))
        XCTAssertTrue(FleetSeatActions.canControl(Peer(session: "codex-4:trantor", project: "trantor", kind: "agent"), host: "MacBook-Example:trantor"))
    }

    func testSelectedSeatSurvivesAndFallsBackWhenGone() async {
        let model = await demoModel()
        let peers = model.fleet.peers
        XCTAssertEqual(FleetSelection.peer("kimi-8:trantor", in: peers)?.session, "kimi-8:trantor")
        XCTAssertEqual(FleetSelection.peer("gone:trantor", in: peers)?.session, peers.first?.session)
        XCTAssertNil(FleetSelection.peer("x", in: []))
        model.open(.seat("kimi-8:trantor"))
        XCTAssertEqual(model.fleetSegment, .seats)
        XCTAssertEqual(model.selectedSeat, "kimi-8:trantor")
    }

    func testSeatsGroupByProjectWithWorkingFirstAndAnHonestCardLine() {
        let peers = [
            Peer(session: "kimi-8:trantor", online: true, status: "idle", project: "trantor", machine: "studio"),
            Peer(session: "codex-9:trantor", online: true, status: "waiting for codex-4", project: "trantor", machine: "studio"),
            Peer(session: "codex-4:trantor", online: true, status: "working on #12 approver role", project: "trantor", machine: "laptop"),
            Peer(session: "codex:example-project-e", online: false, status: "working", project: "example-project-e"),
            Peer(session: "loose", online: true, status: "ready"),
        ]
        let groups = FleetSeatList.groups(peers)
        XCTAssertEqual(groups.map(\.title), ["example-project-e", "trantor", "No project"])
        XCTAssertEqual(groups[1].peers.map(\.session), ["codex-4:trantor", "codex-9:trantor", "kimi-8:trantor"])
        XCTAssertEqual(groups[1].detail, "1 working")
        XCTAssertEqual(groups[0].detail, "1 seat", "An offline seat is not counted as working")
        XCTAssertEqual(FleetSeatList.groups(peers.reversed()), groups, "The order does not depend on how the hub listed them")
        XCTAssertEqual(FleetSeatList.ordered(peers).first?.session, "codex:example-project-e")
        XCTAssertEqual(FleetSeatList.summary(peers: peers, health: [MachineHealth(machine: "attic")]),
                       "5 seats · 1 working · 3 machines")
        XCTAssertEqual(FleetSeatList.summary(peers: [], health: []), "0 seats · 0 working")

        XCTAssertEqual(FleetSeatList.cardLine(peers[2], cards: []), "#12 approver role")
        XCTAssertEqual(FleetSeatList.cardLine(peers[1], cards: []), "for codex-4")
        XCTAssertNil(FleetSeatList.cardLine(peers[0], cards: []), "A bare state word is not a card")
        XCTAssertNil(FleetSeatList.cardLine(Peer(session: "a"), cards: []))
        XCTAssertEqual(FleetSeatList.cardLine(Peer(session: "a", status: "orchestrating"), cards: []), "orchestrating")
        let cards = [Card(id: 14998, project: "trantor", title: "Fleet and Activity", status: "doing", assignee: "kimi-8:trantor"),
                     Card(id: 7, project: "example-project-e", title: "Other project", status: "doing", assignee: "kimi-8:trantor"),
                     Card(id: 8, project: "trantor", title: "Finished", status: "done", assignee: "codex-9:trantor")]
        XCTAssertEqual(FleetSeatList.cardLine(peers[0], cards: cards), "#14998 Fleet and Activity")
        XCTAssertEqual(FleetSeatList.cardLine(peers[1], cards: cards), "for codex-4", "A finished card is not what the seat is on")
        let shown = FleetSeatList.display(peers[2], cards: [])
        XCTAssertEqual(shown.name, "codex-4")
        XCTAssertEqual(shown.state, .working)
        XCTAssertEqual(FleetSeatList.state(Peer(session: "x", online: true, status: "working", health: "down")), .blocked)
        XCTAssertEqual(FleetSeatList.state(peers[3]), .offline)

        XCTAssertEqual(FleetSeatDetail.placeLine(peers[2]), "trantor · laptop")
        XCTAssertEqual(FleetSeatDetail.placeLine(Peer(session: "a")), "")
        XCTAssertEqual(FleetSeatDetail.facts(Peer(session: "a", health: "ok", llm: "codex", machine: "studio")).map(\.label),
                       ["Machine", "Model", "Health"], "An unreported fact is left out")
    }

    // MARK: Machines

    func testMachineMetersShowOnlyWhatWasReported() {
        let full = MachineHealth(machine: "studio", cpuPct: 42.4, memUsed: 26 * 1_073_741_824, memTotal: 32 * 1_073_741_824,
                                 ts: 1_800_000_000_000)
        XCTAssertEqual(MachineMeters.loadText(full), "42%")
        XCTAssertEqual(MachineMeters.loadFraction(full) ?? 0, 0.424, accuracy: 0.001)
        XCTAssertEqual(MachineMeters.memoryText(full), "26 / 32 GB")
        XCTAssertEqual(MachineMeters.memoryFraction(full) ?? 0, 0.8125, accuracy: 0.001)
        let small = MachineHealth(machine: "mini", cpuPct: 180, memUsed: 8.3 * 1_073_741_824, memTotal: 16 * 1_073_741_824)
        XCTAssertEqual(MachineMeters.memoryText(small), "8.3 / 16 GB")
        XCTAssertEqual(MachineMeters.loadText(small), "180%", "Load past 100 is shown as reported")
        let none = MachineHealth(machine: "attic", stale: true)
        XCTAssertNil(MachineMeters.loadText(none))
        XCTAssertNil(MachineMeters.memoryText(none))
        XCTAssertNil(MachineMeters.memoryFraction(MachineHealth(machine: "a", memUsed: 1, memTotal: 0)))
        XCTAssertEqual(MachineMeters.staleText(none), "Stale", "No time from the hub, no invented time")
        let since = Date(timeIntervalSince1970: 1_800_000_000).formatted(date: .omitted, time: .shortened)
        XCTAssertEqual(MachineMeters.staleText(full), "Stale since \(since)")
        XCTAssertEqual(MachineMeters.tone(0.4, stale: false), .normal)
        XCTAssertEqual(MachineMeters.tone(0.81, stale: false), .warning)
        XCTAssertEqual(MachineMeters.tone(0.81, stale: true), .stale)
        XCTAssertEqual(MachineMeters.seatLine(count: 4, projects: ["trantor", "trantor-duty"]), "4 seats · trantor, trantor-duty")
        XCTAssertEqual(MachineMeters.seatLine(count: 1, projects: []), "1 seat")
    }

    func testMachineFreshnessComesFromTheRoster() async {
        let hub = DemoData.hub()
        hub.rosterMachinesData = [
            CrewRosterMachine(machine: "studio", updatedAt: Date().timeIntervalSince1970 * 1000 - 60_000),
            CrewRosterMachine(machine: "laptop", updatedAt: Date().timeIntervalSince1970 * 1000 - 3_600_000),
            CrewRosterMachine(machine: "attic", updatedAt: 0),
        ]
        hub.peersData = [Peer(session: "codex-4:trantor", online: true, project: "trantor", machine: "studio"),
                         Peer(session: "kimi-8:example-project-e", online: false, project: "example-project-e", machine: "studio")]
        let model = AppModel(stub: hub, demo: true)
        await model.refreshAll()
        let project = MachinesSource.project(projects: model.projects.projects, peers: model.fleet.peers)
        XCTAssertEqual(project, "trantor")
        let store = model.crew(project: try! XCTUnwrap(project))
        await store.refresh()
        XCTAssertEqual(store.machines.map(\.machine), ["attic", "laptop", "studio"])
        let rows = Dictionary(uniqueKeysWithValues: store.machines.map {
            ($0.machine, MachinesSource.freshness($0, staleReason: store.staleReason($0)))
        })
        XCTAssertEqual(rows["studio"]?.fresh, true)
        XCTAssertTrue(rows["studio"]?.text.hasPrefix("Answering") == true)
        XCTAssertEqual(rows["laptop"]?.fresh, false)
        XCTAssertTrue(rows["laptop"]?.text.contains("last answered 60 min ago") == true, rows["laptop"]?.text ?? "")
        XCTAssertEqual(rows["attic"]?.text, "Stale · attic has not reported its roster.")
        XCTAssertEqual(MachinesSource.projects(on: "studio", peers: model.fleet.peers), ["example-project-e", "trantor"])
        XCTAssertEqual(MachinesSource.projects(on: "attic", peers: model.fleet.peers), [])
        XCTAssertNil(MachinesSource.project(projects: [], peers: []), "No project: no roster read, no invented machine")
        XCTAssertFalse(hub.calls.contains { $0.hasPrefix("crewCommand") }, "Machines never starts a seat")
    }

    // MARK: Cost

    func testMissingOrFailedCostIsUnavailableNeverZero() {
        let failed = BalanceEntry(provider: "glm", label: "GLM", kind: "api", ok: false)
        XCTAssertEqual(CostAmount.text(failed), "Unavailable")
        XCTAssertEqual(CostAmount.state(failed), "The balance could not be read")
        let missing = BalanceEntry(provider: "deepseek", kind: "api")
        XCTAssertEqual(CostAmount.text(missing), "Unavailable")
        XCTAssertEqual(CostAmount.state(missing), "No amount reported")
        let subscription = BalanceEntry(provider: "codex", kind: "subscription", plan: "plus")
        XCTAssertEqual(CostAmount.text(subscription), "Subscription")
        XCTAssertNil(CostAmount.state(subscription))
        let zero = BalanceEntry(provider: "openrouter", kind: "api", remaining: 0)
        XCTAssertEqual(CostAmount.text(zero), Double(0).formatted(.currency(code: "USD")), "A reported zero stays zero")
        XCTAssertEqual(CostAmount.text(BalanceEntry(provider: "kimi", remainingPct: 54.4)), "54% left")
        let low = BalanceEntry(provider: "deepseek", label: "DeepSeek", kind: "api", remaining: 3.21, low: true)
        XCTAssertEqual(CostAmount.state(low), "Low balance")
        XCTAssertTrue(CostAmount.accessibilityText(failed).contains("Unavailable"))
        XCTAssertFalse(CostAmount.accessibilityText(failed).contains("0"))
    }

    func testCostShowsUsageAndResetOnlyWhenReported() {
        let quota = BalanceEntry(provider: "claude", label: "Claude", kind: "quota", plan: "Max", remainingPct: 38,
                                 resetTime: ago(-120))
        XCTAssertEqual(CostAmount.headline(quota), "38% left")
        XCTAssertEqual(CostAmount.usedFraction(quota) ?? 0, 0.62, accuracy: 0.001)
        XCTAssertEqual(CostAmount.tone(quota), .normal)
        XCTAssertNil(CostAmount.alert(quota))
        XCTAssertEqual(CostAmount.note(quota, now: now), "resets in 2 hours")
        let low = BalanceEntry(provider: "codex", label: "Codex", kind: "quota", plan: "Pro", remainingPct: 13, low: true,
                               resetTime: ago(-2 * 24 * 60))
        XCTAssertEqual(CostAmount.alert(low), "Low")
        XCTAssertEqual(CostAmount.tone(low), .warning)
        XCTAssertEqual(CostAmount.note(low, now: now), "resets in 2 days")
        let spent = BalanceEntry(provider: "glm", label: "Z.ai (GLM)", kind: "quota", plan: "Coding Pro", remainingPct: 0,
                                 resetTime: ago(-38 * 60))
        XCTAssertEqual(CostAmount.alert(spent), "Used up")
        XCTAssertEqual(CostAmount.tone(spent), .critical)
        XCTAssertEqual(CostAmount.note(spent, now: now), "resets in 38 hours")
        XCTAssertEqual(CostAmount.accessibilityText(spent, now: now), "Z.ai (GLM), Coding Pro, 0% left, Used up, resets in 38 hours")
        let windows = BalanceEntry(provider: "claude", kind: "windows", windows: [
            BalanceWindow(name: "5h", usedPct: 20, resetsAt: ago(-30)),
            BalanceWindow(name: "weekly", usedPct: 71, resetsAt: ago(-3 * 24 * 60)),
            BalanceWindow(name: "unread"),
        ])
        XCTAssertEqual(CostAmount.usedFraction(windows) ?? 0, 0.71, accuracy: 0.001, "The fullest window is the one that binds")
        XCTAssertEqual(CostAmount.headline(windows), "29% left")
        XCTAssertEqual(CostAmount.note(windows, now: now), "resets in 3 days", "The reset is the fullest window's")
        let prepaid = BalanceEntry(provider: "kimi", label: "Kimi", kind: "api", remaining: 41.2)
        XCTAssertNil(CostAmount.usedFraction(prepaid), "A prepaid balance has no bar")
        XCTAssertEqual(CostAmount.note(prepaid, now: now), "Prepaid credit")
        XCTAssertNil(CostAmount.reset(prepaid))
        let past = BalanceEntry(provider: "x", remainingPct: 50, resetTime: ago(5))
        XCTAssertEqual(CostAmount.note(past, now: now), "", "A reset that has passed is not shown")
        let failed = BalanceEntry(provider: "glm", ok: false, remainingPct: 40, resetTime: ago(-60))
        XCTAssertNil(CostAmount.usedFraction(failed), "A failed read draws no bar")
        XCTAssertEqual(CostAmount.headline(failed), "Unavailable")
        XCTAssertEqual(CostAmount.note(failed, now: now), "The balance could not be read")
        XCTAssertEqual(CostAmount.tone(failed), .critical)
        XCTAssertEqual(CostAmount.resetText(now.addingTimeInterval(90), now: now), "resets in 1 min")
        XCTAssertEqual(CostAmount.resetText(now.addingTimeInterval(3600), now: now), "resets in 1 hour")
        XCTAssertNil(CostAmount.resetText(now, now: now))
    }

    func testCostFirstLoadFailedAndFreshEmptyDiffer() async {
        let hub = StubHub()
        let model = AppModel(stub: hub, demo: true)
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: model.cost.freshness), .pending)
        hub.readError = .offline(op: nil)
        await model.cost.refresh()
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: model.cost.freshness), .failure)
        XCTAssertEqual(model.cost.freshness.failure?.recovery, .retry)
        hub.readError = nil
        await model.cost.refresh()
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: model.cost.entries.isEmpty == false,
                                                        freshness: model.cost.freshness), .empty)
    }

    // MARK: Events

    func testEventFiltersFilteredEmptyAndClear() async {
        let model = await demoModel()
        let feed = model.feed
        XCTAssertFalse(feed.filtered.isEmpty)
        XCTAssertFalse(FeedFilters.isFiltered(feed))
        FeedFilters.toggle("Holds", in: feed)
        XCTAssertTrue(feed.filtered.allSatisfy { $0.type.hasPrefix("hold.") })
        FeedFilters.toggle("Presence", in: feed)
        XCTAssertEqual(Set(feed.filtered.map { EventKind.word($0) }), ["Hold", "Presence"], "Filters are multi-select")
        FeedFilters.toggle("Holds", in: feed)
        FeedFilters.toggle("Presence", in: feed)
        FeedFilters.toggle("Proposals", in: feed)
        feed.projectFilter = "nowhere"
        XCTAssertTrue(feed.filtered.isEmpty)
        XCTAssertFalse(feed.events.isEmpty, "Filtered empty is not no data")
        XCTAssertTrue(FeedFilters.isFiltered(feed))
        FeedFilters.clear(feed)
        XCTAssertFalse(FeedFilters.isFiltered(feed))
        XCTAssertEqual(feed.filtered.count, feed.events.count)
        XCTAssertEqual([FeedConnection.live, .reconnecting(2), .idle].map(\.word), ["Live", "Reconnecting", "Paused"])
    }

    func testEventRowsNameTheKindAndOnlyRouteWhenTargeted() {
        let moved = HubEvent(id: 1, ts: ago(3), type: "moved", project: "trantor", by: "codex-4:trantor", taskId: 12113)
        XCTAssertEqual(EventKind.word(moved), "Card")
        XCTAssertEqual(EventKind.cardRoute(moved)?.card, 12113)
        XCTAssertEqual(EventKind.cardRoute(moved)?.project, "trantor")
        let presence = HubEvent(id: 2, ts: ago(1), type: "presence.online", by: "glm-4:trantor")
        XCTAssertEqual(EventKind.word(presence), "Presence")
        XCTAssertNil(EventKind.cardRoute(presence), "No invented route for an event without a target")
        XCTAssertNil(EventKind.cardRoute(HubEvent(id: 3, type: "card.moved", taskId: 9)), "A card without a project has no board")
        let spoken = EventKind.accessibilityText(moved, now: now)
        XCTAssertTrue(spoken.hasPrefix("Card"))
        XCTAssertTrue(spoken.contains("card 12113"))
        XCTAssertTrue(spoken.contains("codex-4:trantor"))
    }

    func testEventsReadAsOneLineUnderTheirDay() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let moved = HubEvent(id: 4, ts: ago(3), type: "moved", project: "trantor", by: "codex-4:trantor", taskId: 12113,
                             payload: .object(["title": .string("Approver role"), "to": .string("testing")]))
        let message = HubEvent(id: 3, ts: ago(30), type: "message", project: "trantor", by: "codex-4:trantor",
                               payload: .object(["text": .string("icons are in")]))
        let presence = HubEvent(id: 2, ts: ago(26 * 60), type: "presence.online", by: "glm-4:trantor")
        let hold = HubEvent(id: 1, ts: ago(5 * 24 * 60), type: "hold.opened", project: "trantor", by: "kimi-8:trantor",
                            payload: .object(["file": .string("hub/events.mjs")]))
        XCTAssertEqual(EventList.line(moved), "#12113 moved to testing: Approver role")
        XCTAssertEqual(EventList.line(message), "codex-4: icons are in")
        XCTAssertEqual(EventList.line(presence), "glm-4 online")
        XCTAssertEqual(EventList.line(hold), "Hold: hub/events.mjs")
        XCTAssertEqual(EventList.line(HubEvent(id: 9, type: "custom.thing")), "custom.thing", "An event with nothing to say names its type")
        XCTAssertEqual(EventList.line(HubEvent(id: 9, type: "card.created", taskId: 5, payload: .object(["title": .string("New")]))),
                       "#5 New")
        let days = EventList.days([moved, message, presence, hold], now: now, calendar: calendar)
        XCTAssertEqual(days.map(\.title).prefix(2), ["Today", "Yesterday"])
        XCTAssertEqual(days.count, 3)
        XCTAssertEqual(days[0].events.map(\.id), [4, 3], "Newest first inside a day")
        XCTAssertFalse(["Today", "Yesterday"].contains(days[2].title))
        XCTAssertEqual(EventList.countLine(shown: 11, total: 11, filtered: false), "11 events")
        XCTAssertEqual(EventList.countLine(shown: 1, total: 1, filtered: false), "1 event")
        XCTAssertEqual(EventList.countLine(shown: 0, total: 11, filtered: true), "0 of 11 events")
        XCTAssertEqual([moved, message, presence, hold].map(EventKind.icon), [.board, .message, .account, .hold])
        XCTAssertEqual(EventKind.icon(HubEvent(id: 1, type: "verify.gate.opened")), .gate)
        XCTAssertEqual(EventKind.icon(HubEvent(id: 1, type: "proposal.opened")), .proposal)
    }

    // MARK: Messages

    func testThreadRowsCountUnreadAndQuoteTheLastLine() async {
        let model = await demoModel()
        let inbox = model.inbox
        let thread = try! XCTUnwrap(inbox.threads.first { $0.counterpart == "codex-4:trantor" })
        XCTAssertEqual(InboxSelection.unread(thread, inbox: inbox),
                       thread.messages.filter { $0.to == "ios-user" && $0.id > inbox.readUpTo }.count)
        XCTAssertGreaterThan(InboxSelection.unread(thread, inbox: inbox), 0)
        XCTAssertEqual(InboxSelection.name("codex-4:trantor"), "codex-4")
        XCTAssertEqual(InboxSelection.name("laptop"), "laptop")
        XCTAssertEqual(InboxSelection.countLine(threads: 7, unread: 3), "7 conversations · 3 unread")
        XCTAssertEqual(InboxSelection.countLine(threads: 1, unread: 0), "1 conversation · 0 unread")
        let theirs = BusMessage(id: 1, ts: 1, from: "kimi-8:trantor", to: "ios-user", text: "Done.\nSecond line stays out of the row.")
        XCTAssertEqual(InboxSelection.lastLine(theirs, identity: "ios-user"), "Done.")
        let mine = BusMessage(id: 2, ts: 2, from: "ios-user", to: "kimi-8:trantor", text: "pick this up again")
        XCTAssertEqual(InboxSelection.lastLine(mine, identity: "ios-user"), "You: pick this up again")
        XCTAssertEqual(InboxSelection.lastLine(nil, identity: "ios-user"), "")
        await inbox.markRead()
        XCTAssertEqual(InboxSelection.unread(thread, inbox: inbox), 0)
    }

    func testUnreadIsSpokenAndThreadSelectionSurvives() async {
        let model = await demoModel()
        let inbox = model.inbox
        let thread = try! XCTUnwrap(inbox.threads.first { $0.counterpart == "codex-4:trantor" })
        XCTAssertTrue(InboxSelection.isUnread(thread, inbox: inbox))
        XCTAssertTrue(InboxSelection.accessibilityText(thread, unread: true, now: now).contains("Unread"))
        XCTAssertGreaterThan(inbox.unreadCount, 0)
        XCTAssertEqual(InboxSelection.counterpart("codex-4:trantor", in: inbox.threads), "codex-4:trantor")
        XCTAssertEqual(InboxSelection.counterpart("gone", in: inbox.threads), inbox.threads.first?.counterpart)
        await inbox.markRead()
        XCTAssertFalse(InboxSelection.isUnread(thread, inbox: inbox))
        XCTAssertTrue(InboxSelection.accessibilityText(thread, unread: false, now: now).contains("Read"))
        model.open(.thread("codex-4:trantor"))
        XCTAssertEqual(model.activitySegment, .messages)
        XCTAssertEqual(model.selectedThread, "codex-4:trantor")
    }

    func testDuplicateSendIsBlockedAndFailureKeepsTheAttempt() async throws {
        let hub = DemoData.hub()
        let model = AppModel(stub: hub, identity: "ios-user", demo: true)
        let attempt = ActivitySendAttempt()
        hub.holdWrites()
        XCTAssertTrue(attempt.begin(inbox: model.inbox))
        XCTAssertFalse(attempt.begin(inbox: model.inbox), "A double tap before the store flips is refused")
        let first = Task { await model.inbox.send(to: "codex-4:trantor", text: "ship it") }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertTrue(model.inbox.isSending)
        let other = ActivitySendAttempt()
        XCTAssertFalse(other.begin(inbox: model.inbox), "Another composer can't send while one is pending")
        await model.inbox.send(to: "codex-4:trantor", text: "ship it")
        hub.releaseWrites()
        await first.value
        XCTAssertTrue(attempt.complete(inbox: model.inbox, recipient: "codex-4:trantor"))
        XCTAssertEqual(attempt.confirmation, "Sent to codex-4:trantor")
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("send:") }.count, 1, "Exactly one send reached the hub")

        hub.writeError = .offline(op: "send")
        XCTAssertTrue(attempt.begin(inbox: model.inbox))
        XCTAssertNil(attempt.confirmation)
        await model.inbox.send(to: "codex-4:trantor", text: "retry me")
        XCTAssertFalse(attempt.complete(inbox: model.inbox, recipient: "codex-4:trantor"))
        XCTAssertNotNil(attempt.failure)
        XCTAssertEqual(attempt.failure?.recovery, .retry)
        XCTAssertFalse(attempt.submitting)
        hub.writeError = nil
        XCTAssertTrue(attempt.begin(inbox: model.inbox), "Retry is deliberate and allowed after a failure")
        await model.inbox.send(to: "codex-4:trantor", text: "retry me")
        XCTAssertTrue(attempt.complete(inbox: model.inbox, recipient: "codex-4:trantor"))
        XCTAssertEqual(hub.calls.filter { $0.hasPrefix("send:") }.count, 3)
    }

    /// The draft is emptied when Send is tapped; only a failed send brings its text back, and never
    /// over something typed since.
    func testFailedSendRestoresTheDraftUnlessSomethingElseWasTyped() {
        let drafts = ActivityDrafts()
        drafts["fleet.draft.codex-4"] = ""
        drafts.restore("fleet.draft.codex-4", failed: "first")
        XCTAssertEqual(drafts["fleet.draft.codex-4"], "first")
        drafts["fleet.draft.codex-4"] = "typed while sending"
        drafts.restore("fleet.draft.codex-4", failed: "first")
        XCTAssertEqual(drafts["fleet.draft.codex-4"], "typed while sending")
        XCTAssertEqual(drafts["activity.reply.kimi-8"], "", "Drafts are per recipient")
    }

    func testNewMessageSheetExplainsWhyItCannotSend() {
        XCTAssertEqual(NewMessageSheet.disabledReason(recipient: "", text: "hi", paired: true), "Choose a recipient.")
        XCTAssertEqual(NewMessageSheet.disabledReason(recipient: "codex-4", text: "  ", paired: true), "Enter a message.")
        XCTAssertEqual(NewMessageSheet.disabledReason(recipient: "codex-4", text: "hi", paired: false), "Pair this device to send messages.")
        XCTAssertNotNil(NewMessageSheet.disabledReason(recipient: "codex-4", text: String(repeating: "a", count: 8_001), paired: true))
        XCTAssertNil(NewMessageSheet.disabledReason(recipient: "codex-4", text: "hi", paired: true))
    }

    // MARK: Rendering: themes, Dynamic Type, fold and keyboard

    func testFleetAndActivityRenderInBothThemesAndLargeType() async throws {
        let model = await renderModel()
        model.selectedSeat = "codex-4:trantor"
        model.selectedThread = "codex-4:trantor"
        let screens: [(String, AnyView)] = [
            ("fleet-seats", AnyView(FleetView())),
            ("fleet-machines", AnyView(MachinesView().padding())),
            ("fleet-cost", AnyView(CostView())),
            ("activity-thread", AnyView(ThreadView(counterpart: "codex-4:trantor"))),
            ("activity-events", AnyView(FeedView())),
            ("activity-messages", AnyView(InboxView())),
        ]
        for (name, screen) in screens {
            for scheme in [ColorScheme.dark, .light] {
                for (typeName, type) in [("default", DynamicTypeSize.large), ("xL", .xLarge), ("AX5", .accessibility5)] {
                    for (pose, size, sizeClass) in [("closed", CGSize(width: 466, height: 678), UserInterfaceSizeClass.compact),
                                                    ("portrait", CGSize(width: 669, height: 951), .regular),
                                                    ("open", CGSize(width: 951, height: 669), .regular)] {
                        let view = NavigationStack { screen }
                            .environment(model)
                            .environment(\.horizontalSizeClass, sizeClass)
                            .environment(\.dynamicTypeSize, type)
                            .trantorTheme()
                            .preferredColorScheme(scheme)
                        let (window, restore) = show(view.frame(width: size.width, height: size.height), size: size, scheme: scheme)
                        try await settle(window)
                        XCTAssertGreaterThan(descendants(window).count, 5, "\(name) draws in \(scheme) \(typeName) \(pose)")
                        attach(window, "\(name)-\(pose)-\(typeName)-\(scheme == .dark ? "dark" : "light")")
                        restore()
                    }
                }
            }
        }
    }

    func testThreadDraftSurvivesFoldWithKeyboardOpen() async throws {
        let model = await demoModel()
        model.activitySegment = .messages
        model.selectedThread = "codex-4:trantor"
        let pose = Pose()
        pose.sizeClass = .regular
        let view = PoseHarness(model: model, pose: pose)
        let (window, restore) = show(view, size: CGSize(width: 951, height: 669), scheme: .dark)
        defer { restore() }
        try await settle(window)
        let editor = try XCTUnwrap(descendants(window).compactMap { $0 as? UITextView }.last, "Reply composer is on screen")
        let draft = "Keep this reply through the fold."
        editor.becomeFirstResponder()
        editor.text = draft
        editor.delegate?.textViewDidChange?(editor)
        try await settle(window)
        for (size, sizeClass) in [(CGSize(width: 466, height: 678), UserInterfaceSizeClass.compact),
                                  (CGSize(width: 669, height: 951), .regular),
                                  (CGSize(width: 951, height: 669), .regular)] {
            pose.size = size
            pose.sizeClass = sizeClass
            try await settle(window)
            XCTAssertEqual(model.selectedThread, "codex-4:trantor", "Selection survives \(size)")
            XCTAssertTrue(descendants(window).compactMap { $0 as? UITextView }.contains { $0.text == draft },
                          "The reply draft stays in the composer at \(size)")
        }
        XCTAssertEqual(ActivityDrafts.shared["activity.reply.codex-4:trantor"], draft)
        ActivityDrafts.shared["activity.reply.codex-4:trantor"] = ""
    }

    // MARK: A thread beside its list is never pushed over it

    func testThreadBesideTheListIsNotPushed() {
        XCTAssertEqual(ActivityPath.next([], thread: "codex-4:trantor", beside: true), [])
        XCTAssertEqual(ActivityPath.next(["kimi-8:trantor"], thread: "codex-4:trantor", beside: true), [],
                       "Opening the device takes an earlier push off")
        XCTAssertEqual(ActivityPath.next([], thread: "codex-4:trantor", beside: false), ["codex-4:trantor"])
        XCTAssertEqual(ActivityPath.next(["codex-4:trantor"], thread: "codex-4:trantor", beside: false), ["codex-4:trantor"])
        XCTAssertEqual(ActivityPath.next(["codex-4:trantor"], thread: nil, beside: false), ["codex-4:trantor"])
    }

    /// In the real shell: wide, tapping a thread leaves the Messages list on screen with the thread beside it.
    func testSelectingAThreadInTheShellKeepsTheListWhenWide() async throws {
        let model = await renderModel()
        let window = try XCTUnwrap(TestWindow.keyWindow)
        let previous = window.rootViewController
        defer {
            model.stopFeed()
            window.rootViewController = previous
            window.makeKeyAndVisible()
        }
        model.destination = .activity
        model.activitySegment = .messages
        model.selectedThread = nil
        window.rootViewController = UIHostingController(rootView: RootView().environment(model).trantorTheme())
        window.makeKeyAndVisible()
        try await settle(window)
        model.selectedThread = "codex-4:trantor"
        try await Task.sleep(for: .seconds(2))
        window.layoutIfNeeded()
        let wide = window.traitCollection.horizontalSizeClass == .regular
        let depth = navigationControllers(window.rootViewController).map(\.viewControllers.count).max() ?? 0
        XCTAssertEqual(model.selectedThread, "codex-4:trantor")
        if wide {
            XCTAssertEqual(depth, 1, "Nothing is pushed over the list")
        } else {
            XCTAssertEqual(depth, 2, "Narrow, the thread is pushed over the list")
        }
        attach(window, "shell-thread-\(Int(window.bounds.width))x\(Int(window.bounds.height))")
    }

    private func navigationControllers(_ controller: UIViewController?) -> [UINavigationController] {
        guard let controller else { return [] }
        let own = (controller as? UINavigationController).map { [$0] } ?? []
        return own + controller.children.flatMap(navigationControllers)
    }

    // MARK: Captures in the device's own pose

    func testFleetAndActivityCaptures() async throws {
        try await capture(portrait: false)
    }

    func testPortraitFleetAndActivityCaptures() async throws {
        try await capture(portrait: true)
    }

    /// Draws each Fleet and Activity screen inside the real shell, in the window the device gives the app.
    private func capture(portrait: Bool) async throws {
        let model = await renderModel()
        let window = try XCTUnwrap(TestWindow.keyWindow)
        let previous = window.rootViewController
        let style = window.overrideUserInterfaceStyle
        window.overrideUserInterfaceStyle = .light
        defer {
            model.stopFeed()
            window.rootViewController = previous
            window.overrideUserInterfaceStyle = style
            window.makeKeyAndVisible()
        }
        let seat = "codex-4:trantor"
        // (name, destination, fleet segment, activity segment, selects the seat or thread, only when narrow)
        let screens: [(String, AppDestination, FleetSegment, ActivitySegment, Bool, Bool)] = [
            ("fleet-seats", .fleet, .seats, .events, false, false),
            ("fleet-seat", .fleet, .seats, .events, true, true),
            ("fleet-machines", .fleet, .machines, .events, false, false),
            ("fleet-cost", .fleet, .cost, .events, false, false),
            ("activity-events", .activity, .seats, .events, false, false),
            ("activity-messages", .activity, .seats, .messages, false, false),
            ("activity-thread", .activity, .seats, .messages, true, true),
        ]
        for (type, label, category) in [(DynamicTypeSize.large, "default", UIContentSizeCategory.large),
                                        (.accessibility3, "ax3", .accessibilityExtraLarge)] {
            for (name, destination, fleet, activity, selects, narrowOnly) in screens {
                model.destination = destination
                model.fleetSegment = fleet
                model.activitySegment = activity
                model.selectedSeat = nil
                model.selectedThread = nil
                window.rootViewController = nil
                let root = RootView().environment(model).environment(\.dynamicTypeSize, type)
                    .trantorTheme().trantorAppearance(.light)
                window.rootViewController = UIHostingController(rootView: root)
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
                        return XCTFail("The app window did not turn to portrait")
                    }
                }
                let wide = window.bounds.width > 600
                if narrowOnly && wide { continue }
                // Open, the list keeps a seat or thread beside it; closed, the list stands alone.
                if selects || wide {
                    model.selectedSeat = seat
                    model.selectedThread = seat
                }
                try await Task.sleep(for: .seconds(2))
                window.layoutIfNeeded()
                XCTAssertGreaterThan(descendants(window).count, 5, "\(name) draws at \(label)")
                attach(window, "\(name)-\(label)-\(Int(window.bounds.width))x\(Int(window.bounds.height))")
            }
        }
    }

    // MARK: Helpers

    private func demoModel() async -> AppModel {
        let model = AppModel(stub: DemoData.hub(), identity: "ios-user", demo: true)
        await model.refreshAll()
        return model
    }

    /// The demo fleet with machines, their load and memory, and plans that reset.
    private func renderModel() async -> AppModel {
        let hub = DemoData.hub()
        let nowMillis = Date().timeIntervalSince1970 * 1000
        hub.peersData = hub.peersData.map { peer in
            var placed = peer
            placed.machine = peer.session.hasPrefix("kimi") || peer.session.hasPrefix("glm") ? "mac-studio" : "macbook-example"
            return placed
        }
        hub.rosterMachinesData = [CrewRosterMachine(machine: "macbook-example", updatedAt: nowMillis - 60_000),
                                  CrewRosterMachine(machine: "mac-studio", updatedAt: nowMillis - 120_000),
                                  CrewRosterMachine(machine: "mini-lab", updatedAt: nowMillis - 7_200_000)]
        let gigabyte = 1_073_741_824.0
        hub.machinesHealthData = [
            MachineHealth(machine: "macbook-example", cpuPct: 42, memUsed: 26 * gigabyte, memTotal: 32 * gigabyte, ts: nowMillis - 20_000),
            MachineHealth(machine: "mac-studio", cpuPct: 18, memUsed: 24 * gigabyte, memTotal: 64 * gigabyte, ts: nowMillis - 25_000),
            MachineHealth(machine: "mini-lab", cpuPct: 9, memUsed: 8.3 * gigabyte, memTotal: 16 * gigabyte, ts: nowMillis - 7_200_000, stale: true),
        ]
        hub.balancesData = [
            BalanceEntry(provider: "claude", label: "Claude", kind: "quota", plan: "Max", remainingPct: 38, resetTime: nowMillis + 30 * 3_600_000),
            BalanceEntry(provider: "codex", label: "Codex", kind: "quota", plan: "Pro", remainingPct: 13, low: true, resetTime: nowMillis + 2 * 86_400_000),
            BalanceEntry(provider: "glm", label: "Z.ai (GLM)", kind: "quota", plan: "Coding Pro", remainingPct: 0, resetTime: nowMillis + 38 * 3_600_000),
            BalanceEntry(provider: "kimi", label: "Kimi", kind: "api", plan: "Prepaid", remaining: 41.2),
            BalanceEntry(provider: "deepseek", label: "DeepSeek", kind: "api", ok: false),
        ]
        let model = AppModel(stub: hub, identity: "ios-user", demo: true)
        await model.refreshAll()
        return model
    }

    @Observable final class Pose {
        var sizeClass: UserInterfaceSizeClass = .compact
        var size = CGSize(width: 951, height: 669)
    }

    private struct PoseHarness: View {
        let model: AppModel
        let pose: Pose
        var body: some View {
            NavigationStack { InboxView() }
                .frame(width: pose.size.width, height: pose.size.height)
                .environment(model)
                .environment(\.horizontalSizeClass, pose.sizeClass)
                .trantorTheme()
        }
    }

    private func show<V: View>(_ view: V, size: CGSize, scheme: ColorScheme) -> (UIWindow, () -> Void) {
        let previous = TestWindow.keyWindow
        let host = UIHostingController(rootView: view)
        let window = TestWindow.make()
        window.frame = window.windowScene?.coordinateSpace.bounds ?? CGRect(origin: .zero, size: size)
        window.overrideUserInterfaceStyle = scheme == .dark ? .dark : .light
        window.rootViewController = host
        window.makeKeyAndVisible()
        return (window, {
            window.endEditing(true)
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        })
    }

    private func settle(_ window: UIWindow) async throws {
        try await Task.sleep(for: .milliseconds(700))
        window.layoutIfNeeded()
    }

    private func descendants(_ view: UIView) -> [UIView] { [view] + view.subviews.flatMap(descendants) }

    private func attach(_ window: UIWindow, _ name: String) {
        let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        })
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
