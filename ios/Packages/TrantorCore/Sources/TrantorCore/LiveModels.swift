import Foundation

public enum LivePutAwayReason: String, Codable, Equatable, Sendable, CaseIterable {
    case approved
    case chat
    case putAway = "put_away"
    case newerRound = "newer_round"
    case cardDone = "card_done"

    public func doneLine(at millis: Double?) -> String {
        switch self {
        case .approved:
            if let millis, millis > 0 { return "You said yes at \(LiveTimeFormat.clock(millis))" }
            return "You said yes"
        case .chat:
            if let millis, millis > 0 { return "You answered in the chat, \(LiveTimeFormat.clock(millis))" }
            return "You answered in the chat"
        case .putAway:
            if let millis, millis > 0 { return "Put away, \(LiveTimeFormat.dayClock(millis))" }
            return "Put away"
        case .newerRound:
            return "A newer round replaced it"
        case .cardDone:
            return "Its card is finished"
        }
    }

    public func tidyLine(at millis: Double?) -> String {
        switch self {
        case .approved:
            if let millis, millis > 0 { return "you said yes at \(LiveTimeFormat.clock(millis))" }
            return "you said yes"
        case .chat:
            if let millis, millis > 0 { return "you answered in the chat, \(LiveTimeFormat.clock(millis))" }
            return "you answered in the chat"
        case .putAway:
            return "put away"
        case .newerRound:
            return "a newer round replaced it"
        case .cardDone:
            return "its card is finished"
        }
    }
}

public enum LiveTimeFormat {
    public static func clock(_ millis: Double) -> String {
        let date = Date(timeIntervalSince1970: millis / 1000)
        return date.formatted(date: .omitted, time: .shortened)
    }

    public static func dayClock(_ millis: Double, now: Date = .now) -> String {
        let date = Date(timeIntervalSince1970: millis / 1000)
        let cal = Calendar.current
        if cal.isDate(date, inSameDayAs: now) { return "today \(clock(millis))" }
        if let yesterday = cal.date(byAdding: .day, value: -1, to: now), cal.isDate(date, inSameDayAs: yesterday) {
            return "yesterday \(clock(millis))"
        }
        return date.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    }
}

public struct LivePutAway: Codable, Equatable, Hashable, Sendable {
    public let by: String
    public let at: Double
    public let reason: LivePutAwayReason
    public let detail: String

    public init(by: String, at: Double, reason: LivePutAwayReason, detail: String = "") {
        self.by = by; self.at = at; self.reason = reason; self.detail = detail
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        by = (try? c.decode(String.self, forKey: .by)) ?? ""
        at = (try? c.decode(Double.self, forKey: .at)) ?? 0
        reason = try c.decode(LivePutAwayReason.self, forKey: .reason)
        detail = (try? c.decode(String.self, forKey: .detail)) ?? ""
    }
}

public struct LiveChatAnswer: Codable, Equatable, Hashable, Sendable {
    public let text: String
    public let at: Double
    public let by: String

    public init(text: String, at: Double, by: String = "") {
        self.text = text; self.at = at; self.by = by
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        text = try c.decode(String.self, forKey: .text)
        at = (try? c.decode(Double.self, forKey: .at)) ?? 0
        by = (try? c.decode(String.self, forKey: .by)) ?? ""
    }
}

public struct LiveEntry: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let type: String
    public let title: String
    public let at: Double
    public let name: String
    public let mime: String
    public let size: Int
    public let sha256: String
    public let poster: String?
    public let role: String?
    public let madeAt: Double?
    public let changed: String?
    public let afterApproval: Bool?

    public init(id: String, type: String, title: String, at: Double = 0, name: String = "",
                mime: String = "image/png", size: Int = 0, sha256: String = "", poster: String? = nil,
                role: String? = nil, madeAt: Double? = nil, changed: String? = nil, afterApproval: Bool? = nil) {
        self.id = id; self.type = type; self.title = title; self.at = at; self.name = name
        self.mime = mime; self.size = size; self.sha256 = sha256; self.poster = poster
        self.role = role; self.madeAt = madeAt; self.changed = changed; self.afterApproval = afterApproval
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        type = (try? c.decode(String.self, forKey: .type)) ?? "image"
        name = (try? c.decode(String.self, forKey: .name)) ?? ""
        let rawTitle = (try? c.decode(String.self, forKey: .title)) ?? ""
        title = rawTitle.isEmpty ? (name.isEmpty ? "Media" : name) : rawTitle
        at = (try? c.decode(Double.self, forKey: .at)) ?? 0
        mime = (try? c.decode(String.self, forKey: .mime)) ?? ""
        size = (try? c.decode(Int.self, forKey: .size)) ?? 0
        sha256 = (try? c.decode(String.self, forKey: .sha256)) ?? ""
        poster = try? c.decodeIfPresent(String.self, forKey: .poster)
        role = try? c.decodeIfPresent(String.self, forKey: .role)
        madeAt = try? c.decodeIfPresent(Double.self, forKey: .madeAt)
        changed = try? c.decodeIfPresent(String.self, forKey: .changed)
        afterApproval = try? c.decodeIfPresent(Bool.self, forKey: .afterApproval)
    }
}

public struct LiveItem: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let project: String
    public let title: String
    public let by: String
    public let kind: String
    public let state: String
    public let step: String
    public let progress: Double?
    public let startedAt: Double
    public let updatedAt: Double
    public let endedAt: Double?
    public let note: String
    public let entries: [LiveEntry]
    public let rev: Int
    public let seen: Bool
    public let mark: String?
    public let markAt: Double?
    public let markBy: String
    public let waitReason: String
    public let newSinceApproval: Int
    public let newSincePutAway: Int
    public let putAway: LivePutAway?
    public let chatAnswer: LiveChatAnswer?
    public let files: Int

    public var isRunning: Bool { state == "running" }
    public var isWaiting: Bool { mark == "waits" && putAway == nil }
    public var isApproved: Bool { mark == "approved" }

    public init(id: String, project: String, title: String, by: String = "", kind: String = "media",
                state: String = "done", step: String = "", progress: Double? = nil,
                startedAt: Double = 0, updatedAt: Double = 0, endedAt: Double? = nil,
                note: String = "", entries: [LiveEntry] = [], rev: Int = 1, seen: Bool = false,
                mark: String? = nil, markAt: Double? = nil, markBy: String = "",
                waitReason: String = "", newSinceApproval: Int = 0, newSincePutAway: Int = 0,
                putAway: LivePutAway? = nil, chatAnswer: LiveChatAnswer? = nil, files: Int? = nil) {
        self.id = id; self.project = project; self.title = title; self.by = by; self.kind = kind
        self.state = state; self.step = step; self.progress = progress; self.startedAt = startedAt
        self.updatedAt = updatedAt; self.endedAt = endedAt; self.note = note; self.entries = entries
        self.rev = rev; self.seen = seen; self.mark = mark; self.markAt = markAt; self.markBy = markBy
        self.waitReason = waitReason; self.newSinceApproval = newSinceApproval; self.newSincePutAway = newSincePutAway
        self.putAway = putAway; self.chatAnswer = chatAnswer; self.files = files ?? entries.count
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        project = (try? c.decode(String.self, forKey: .project)) ?? ""
        let rawTitle = (try? c.decode(String.self, forKey: .title)) ?? ""
        title = rawTitle.isEmpty ? "Without a name" : rawTitle
        by = (try? c.decode(String.self, forKey: .by)) ?? ""
        kind = (try? c.decode(String.self, forKey: .kind)) ?? "media"
        state = (try? c.decode(String.self, forKey: .state)) ?? "done"
        step = (try? c.decode(String.self, forKey: .step)) ?? ""
        progress = try? c.decodeIfPresent(Double.self, forKey: .progress)
        startedAt = (try? c.decode(Double.self, forKey: .startedAt)) ?? 0
        updatedAt = (try? c.decode(Double.self, forKey: .updatedAt)) ?? 0
        endedAt = try? c.decodeIfPresent(Double.self, forKey: .endedAt)
        note = (try? c.decode(String.self, forKey: .note)) ?? ""
        entries = (try? c.decode([LiveEntry].self, forKey: .entries)) ?? []
        rev = (try? c.decode(Int.self, forKey: .rev)) ?? 0
        seen = (try? c.decode(Bool.self, forKey: .seen)) ?? false
        mark = try? c.decodeIfPresent(String.self, forKey: .mark)
        markAt = try? c.decodeIfPresent(Double.self, forKey: .markAt)
        markBy = (try? c.decode(String.self, forKey: .markBy)) ?? ""
        waitReason = (try? c.decode(String.self, forKey: .waitReason)) ?? ""
        newSinceApproval = (try? c.decode(Int.self, forKey: .newSinceApproval)) ?? 0
        newSincePutAway = (try? c.decode(Int.self, forKey: .newSincePutAway)) ?? 0
        putAway = try? c.decodeIfPresent(LivePutAway.self, forKey: .putAway)
        chatAnswer = try? c.decodeIfPresent(LiveChatAnswer.self, forKey: .chatAnswer)
        files = (try? c.decode(Int.self, forKey: .files)) ?? entries.count
    }
}

public struct LiveAllResponse: Codable, Equatable, Sendable {
    public let items: [LiveItem]
    public let off: Bool?
    public init(items: [LiveItem] = [], off: Bool? = nil) { self.items = items; self.off = off }
}

public struct LiveItemResponse: Codable, Equatable, Sendable {
    public let item: LiveItem?
    public init(item: LiveItem?) { self.item = item }
}

public struct LiveDoneResponse: Codable, Equatable, Sendable {
    public let items: [LiveItem]
    public let total: Int
    public let hasNew: Bool?
    public init(items: [LiveItem] = [], total: Int = 0, hasNew: Bool? = nil) {
        self.items = items; self.total = total; self.hasNew = hasNew
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = (try? c.decode([LiveItem].self, forKey: .items)) ?? []
        total = (try? c.decode(Int.self, forKey: .total)) ?? items.count
        hasNew = try? c.decodeIfPresent(Bool.self, forKey: .hasNew)
    }
}

public struct LiveTidyItem: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let project: String
    public let id: String
    public let title: String
    public let by: String
    public let kind: String
    public let updatedAt: Double
    public let reason: LivePutAwayReason
    public let reasonAt: Double?
    public let detail: String

    public var uniqueKey: String { "\(project):\(id)" }

    public init(project: String, id: String, title: String, by: String = "", kind: String = "media",
                updatedAt: Double = 0, reason: LivePutAwayReason, reasonAt: Double? = nil, detail: String = "") {
        self.project = project; self.id = id; self.title = title; self.by = by; self.kind = kind
        self.updatedAt = updatedAt; self.reason = reason; self.reasonAt = reasonAt; self.detail = detail
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        project = try c.decode(String.self, forKey: .project)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decode(String.self, forKey: .title)) ?? "Without a name"
        by = (try? c.decode(String.self, forKey: .by)) ?? ""
        kind = (try? c.decode(String.self, forKey: .kind)) ?? "media"
        updatedAt = (try? c.decode(Double.self, forKey: .updatedAt)) ?? 0
        reason = try c.decode(LivePutAwayReason.self, forKey: .reason)
        reasonAt = try? c.decodeIfPresent(Double.self, forKey: .reasonAt)
        detail = (try? c.decode(String.self, forKey: .detail)) ?? ""
    }
}

public struct LiveTidyPreview: Codable, Equatable, Sendable {
    public let items: [LiveTidyItem]
    public let total: Int
    public let projects: Int
    public init(items: [LiveTidyItem] = [], total: Int? = nil, projects: Int? = nil) {
        self.items = items
        self.total = total ?? items.count
        self.projects = projects ?? Set(items.map(\.project)).count
    }
}

public struct LiveTidyApplyResult: Codable, Equatable, Sendable {
    public let batchId: String
    public let count: Int
    public init(batchId: String, count: Int) { self.batchId = batchId; self.count = count }
}

public struct LiveTidyUndoResult: Codable, Equatable, Sendable {
    public let count: Int
    public init(count: Int) { self.count = count }
}

public struct LiveSettings: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let keepDays: Int
    public let phone: Bool
    public let autoPutAway: Bool?
    public init(enabled: Bool = true, keepDays: Int = 30, phone: Bool = true, autoPutAway: Bool? = true) {
        self.enabled = enabled; self.keepDays = keepDays; self.phone = phone; self.autoPutAway = autoPutAway
    }
}
