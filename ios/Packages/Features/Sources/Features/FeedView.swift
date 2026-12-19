import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// Activity Events: one line per event under day separators, filter chips that scroll sideways, the
/// connection state in words, and "No events" kept apart from "No matching events".
public struct FeedView: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        let feed = model.feed
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Space.md) {
                ActivityHeader(subtitle: EventList.countLine(shown: feed.filtered.count, total: feed.events.count,
                                                             filtered: FeedFilters.isFiltered(feed)),
                               lead: feed.connection.word, leadColor: feed.connection.color)
                    .accessibilityIdentifier("feed.connection")
                FeedFilterBar()
                StandardReadState(freshness: feed.freshness, hasContent: !feed.events.isEmpty,
                                  recover: { FleetActivityRecovery.perform($0, model: model) { await feed.refresh() } }) {
                    if feed.filtered.isEmpty {
                        FeedFilteredEmpty(labels: FeedStore.chips.map(\.label).filter(feed.activeChips.contains)) {
                            FeedFilters.clear(feed)
                        }
                    } else {
                        ListPanel {
                            ForEach(EventList.days(feed.filtered)) { day in
                                Eyebrow(day.title).padding(.horizontal, Space.sm).padding(.top, Space.md).padding(.bottom, Space.xs)
                                    .accessibilityAddTraits(.isHeader)
                                ForEach(day.events) { event in
                                    EventRow(event: event).readingRow(event.id)
                                    if event.id != day.events.last?.id { Hairline().padding(.horizontal, Space.sm) }
                                }
                            }
                        }
                    }
                } empty: {
                    StandardEmptyState(title: "No events", explanation: "Hub activity appears here as it happens.",
                                       actionTitle: "Refresh") { Task { await feed.refresh() } }
                }
            }
            .padding(.horizontal, Space.lg).padding(.vertical, Space.md)
        }
        .background(Palette.bg)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await feed.refresh() }
    }
}

/// One day of events, newest first.
struct EventDay: Identifiable, Equatable {
    let start: Date
    let title: String
    let events: [HubEvent]
    var id: Date { start }
}

enum EventList {
    /// "11 events", or "0 of 11 events" while a filter is on.
    static func countLine(shown: Int, total: Int, filtered: Bool) -> String {
        if filtered { return "\(shown) of \(total) events" }
        return total == 1 ? "1 event" : "\(total) events"
    }

    /// Events (already newest first) under "Today", "Yesterday" or the date.
    static func days(_ events: [HubEvent], now: Date = Date(), calendar: Calendar = .current) -> [EventDay] {
        var order: [Date] = []
        var byDay: [Date: [HubEvent]] = [:]
        for event in events {
            let day = calendar.startOfDay(for: Date(timeIntervalSince1970: event.ts / 1000))
            if byDay[day] == nil { order.append(day) }
            byDay[day, default: []].append(event)
        }
        let today = calendar.startOfDay(for: now)
        return order.map { day in
            let age = calendar.dateComponents([.day], from: day, to: today).day ?? 0
            let title = age == 0 ? "Today" : age == 1 ? "Yesterday" : day.formatted(date: .abbreviated, time: .omitted)
            return EventDay(start: day, title: title, events: byDay[day] ?? [])
        }
    }

    /// The clock time of an event, for a row under its day.
    static func time(_ event: HubEvent) -> String {
        Date(timeIntervalSince1970: event.ts / 1000).formatted(date: .omitted, time: .shortened)
    }

    /// The row's one line: the card number and where it moved, who said what, or the kind and its
    /// subject. Built only from what the event carries.
    static func line(_ event: HubEvent) -> String {
        if let sentence = event.payload["activityText"]?.stringValue, !sentence.isEmpty { return sentence }
        let who = String(event.by.split(separator: ":").first ?? "")
        let subject = event.summary == event.type ? "" : event.summary
        let kind = EventKind.word(event)
        let line: String
        switch kind {
        case "Card":
            let moved = event.payload["to"]?.stringValue.map { "moved to \($0)" } ?? ""
            let head = [event.taskId.map { "#\($0)" } ?? "", moved].filter { !$0.isEmpty }.joined(separator: " ")
            line = [head, subject].filter { !$0.isEmpty }.joined(separator: moved.isEmpty ? " " : ": ")
        case "Message", "Chat":
            line = [who, subject].filter { !$0.isEmpty }.joined(separator: ": ")
        case "Presence":
            let state = String(event.type.split(separator: ".").last ?? "")
            line = [who, subject.isEmpty ? state : subject].filter { !$0.isEmpty }.joined(separator: " ")
        default:
            line = subject.isEmpty ? "" : "\(kind): \(subject)"
        }
        return line.isEmpty ? event.type : line
    }
}

/// "No matching events", naming the filters that are on, with the way out.
private struct FeedFilteredEmpty: View {
    let labels: [String]
    let clear: () -> Void

    static func explanation(_ labels: [String]) -> String {
        labels.isEmpty ? "No event matches the selected filters."
            : "Nothing from \(labels.formatted(.list(type: .or)))."
    }

    var body: some View {
        VStack(spacing: Space.md) {
            TrantorIconShape(.filter).frame(width: 28, height: 28).foregroundStyle(Palette.muted)
            Text("No matching events").font(.tHeadline).foregroundStyle(Palette.text)
            Text(Self.explanation(labels)).font(.tCallout).foregroundStyle(Palette.text2).multilineTextAlignment(.center)
            Button("Clear filters", action: clear).buttonStyle(TrantorButtonStyle(.bordered))
                .accessibilityIdentifier("feed.clear")
        }
        .padding(Space.xl)
        .frame(maxWidth: .infinity, minHeight: 320)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityIdentifier("feed.filteredEmpty")
    }
}

/// Filter state lives in the feed store, so it survives switching segments and tabs.
enum FeedFilters {
    @MainActor static func toggle(_ label: String, in feed: FeedStore) {
        if feed.activeChips.contains(label) { feed.activeChips.remove(label) } else { feed.activeChips.insert(label) }
    }

    @MainActor static func clear(_ feed: FeedStore) {
        feed.activeChips.removeAll()
        feed.projectFilter = nil
    }

    @MainActor static func isFiltered(_ feed: FeedStore) -> Bool { !feed.activeChips.isEmpty || feed.projectFilter != nil }
}

private struct FeedFilterBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let feed = model.feed
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Space.sm) {
                FilterChip("All", icon: .filter, selected: feed.activeChips.isEmpty) { feed.activeChips.removeAll() }
                    .accessibilityIdentifier("feed.filter.All")
                ForEach(FeedStore.chips, id: \.label) { chip in
                    FilterChip(chip.label, selected: feed.activeChips.contains(chip.label)) {
                        FeedFilters.toggle(chip.label, in: feed)
                    }
                    .accessibilityIdentifier("feed.filter.\(chip.label)")
                }
            }
        }
        .accessibilityIdentifier("feed.filters")
    }
}

extension FeedConnection {
    var word: String {
        switch self {
        case .live: return "Live"
        case .reconnecting: return "Reconnecting"
        case .idle: return "Paused"
        }
    }

    var color: Color {
        switch self {
        case .live: return Palette.okText
        case .reconnecting: return Palette.warnText
        case .idle: return Palette.text2
        }
    }
}

/// The kind a hub event belongs to, in the filters' words; an untyped event about a card is a Card.
enum EventKind {
    static func word(_ event: HubEvent) -> String {
        let type = event.type
        if type.hasPrefix("card.") { return "Card" }
        if type.hasPrefix("message") { return "Message" }
        if type.hasPrefix("hold.") { return "Hold" }
        if type.hasPrefix("verify.") { return "Gate" }
        if type.hasPrefix("proposal.") { return "Proposal" }
        if type.hasPrefix("presence.") { return "Presence" }
        if type.hasPrefix("chat.") { return "Chat" }
        return event.taskId == nil ? "Event" : "Card"
    }

    static func icon(_ event: HubEvent) -> TrantorIcon {
        switch word(event) {
        case "Card": return .board
        case "Message", "Chat": return .message
        case "Hold": return .hold
        case "Gate": return .gate
        case "Proposal": return .proposal
        case "Presence": return .account
        default: return .events
        }
    }

    /// The board an event's card lives on, or nil: an event without a card and project has no route.
    static func cardRoute(_ event: HubEvent) -> (project: String, card: Int)? {
        guard let card = event.taskId, !event.project.isEmpty else { return nil }
        return (event.project, card)
    }

    static func accessibilityText(_ event: HubEvent, now: Date = Date()) -> String {
        [word(event), event.summary, event.by, event.project,
         event.taskId.map { "card \($0)" } ?? "", ActivityAge.text(millis: event.ts, now: now)]
            .filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

struct EventRow: View {
    @Environment(AppModel.self) private var model
    let event: HubEvent

    var body: some View {
        if let route = EventKind.cardRoute(event) {
            Button { model.open(.project(route.project, section: "board")) } label: { content }
                .buttonStyle(.plain)
                .accessibilityHint("Open card \(route.card) on the \(route.project) board")
                .accessibilityIdentifier("feed.card.\(route.card)")
        } else {
            content
        }
    }

    private var content: some View {
        EventListRow(icon: EventKind.icon(event), project: event.project, text: EventList.line(event),
                     time: EventList.time(event))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(EventKind.accessibilityText(event))
    }
}

#Preview("Events") {
    NavigationStack { FeedView() }.environment(DemoData.model()).trantorTheme()
}
