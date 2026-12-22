import Foundation
import HubClient
import Observation
import TrantorCore

public enum PromptDelivery: Equatable, Sendable {
    case sending, queued, delivered, seen, failed(String)
    /// The session is stopped at a prompt; the hub keeps the message and types it once the
    /// prompt is answered (#15142). The associated value is what the session is asking.
    case held(String)
    case cancelled
    case confirmAgent(String)
    public var label: String {
        switch self {
        case .sending: "Sending…"
        case .queued: "Queued"
        case .held: "Held until the prompt is answered"
        case .cancelled: "Cancelled"
        case .confirmAgent(let agent): "The orchestrator changed to \(agent). Send this message to it?"
        case .delivered: "Delivered"
        case .seen: "Seen"
        case .failed(let reason): reason
        }
    }
}

extension PromptDelivery {
    public var isHeld: Bool { if case .held = self { return true }; return false }
}

public struct OutgoingPrompt: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let text: String
    public var promptID: String?
    public var delivery: PromptDelivery
    public var seenIndex: Int?
    var session: String
    var firstEligibleIndex: Int
    var sentAt = Date()
    var agent = ""
    var attachments: [PromptAttachment] = []
    var retried = false
    var confirmationSession: String?

}

public enum AnswerDelivery: Equatable, Sendable {
    case sending, delivered, answered(String), failed(String), stale(String)

    public var label: String {
        switch self {
        case .sending: "Sending…"
        case .delivered: "Delivered"
        case .answered(let answer): "Answered: \(answer)"
        case .failed(let reason), .stale(let reason): reason
        }
    }

    public var preventsSending: Bool {
        switch self {
        case .failed: false
        default: true
        }
    }
}

@MainActor @Observable
public final class ChatStore {
    public let project: String
    /// The composer's unsent text. Lives here (one store per project, held by AppModel) so it
    /// survives switching Chat/Board/Crew and leaving the project; each project keeps its own.
    public var draft = ""
    public var draftAttachments: [PromptAttachment] = []
    public private(set) var snapshot = ChatSnapshot()
    public private(set) var outgoing: [OutgoingPrompt] = []
    public private(set) var freshness = Freshness()
    public private(set) var hasLiveSnapshot = false
    public private(set) var refreshing = false
    public private(set) var sending = false
    public private(set) var answers: [String: AnswerDelivery] = [:]
    public var focusedToolID: String?
    /// Local ids of held messages whose Cancel is on its way to the hub.
    public private(set) var cancelling: Set<UUID> = []
    @ObservationIgnored public var requiresAuthentication: () -> Bool = { true }
    private let authenticator: any Authenticator
    private var answerReceipts: [String: String] = [:]
    private static let staleAnswer = "That question was already answered or replaced."
    private static let stalePrompt = "That prompt was already answered or replaced."
    public private(set) var changingControl = false
    public private(set) var controlStatus: String?
    @ObservationIgnored public var mayControl: @MainActor () -> Bool = { false }
    public var sendError: String?
    public var hubURL: URL?
    public var api: HubServing?
    @ObservationIgnored public var mayWrite: @MainActor () -> Bool = { false }
    private let cache: StoreCache
    private let cacheKey: String
    private var refreshAgain = false
    private var checkingReceipts = false
    private var generation = 0
    /// The store's clock; tests move it to step through the receipt schedule.
    @ObservationIgnored public var clock: @MainActor () -> Date = { Date() }
    /// Set by a 429: no read of this store goes out before it (#15328).
    public private(set) var backoffUntil: Date?
    private var nextReceiptCheck = Date.distantPast
    private var lastPromptID: String?
    private var answerSentAt: [String: Date] = [:]
    /// A hub from before #15328 has no batched status read; fall back to one read per row.
    private var batchUnsupported = false

    public func changeControl(_ dial: SessionControlDial, value: String) async {
        guard !changingControl, mayControl(), disabledReason == nil, let api else { return }
        let session = snapshot.session, currentGeneration = generation
        changingControl = true
        controlStatus = "Confirming…"
        defer { changingControl = false }
        let authenticated = requiresAuthentication() ? await authenticator.authenticate() : true
        guard authenticated, !Task.isCancelled else { controlStatus = "Not confirmed"; return }
        guard generation == currentGeneration, snapshot.session == session, mayControl(), disabledReason == nil else {
            controlStatus = "Session changed; refresh before trying again."; return
        }
        do {
            let receipt = try await api.changeSessionControl(project: project, session: session, dial: dial, value: value)
            guard generation == currentGeneration, snapshot.session == session else { controlStatus = nil; return }
            controlStatus = "Waiting for the desktop…"
            for _ in 0..<60 {
                try await Task.sleep(for: .seconds(2))
                guard generation == currentGeneration, snapshot.session == session else { controlStatus = nil; return }
                let status = try await api.promptStatus(id: receipt.id)
                if status.status == "delivered" || status.status == "sent" {
                    controlStatus = dial == .model ? "Model request sent. The reported model updates when the session confirms it." : "Applied by the desktop. The controls show its reported state."
                    await refresh()
                    return
                }
                if status.status == "failed" || status.status == "cancelled" || status.status == "expired" {
                    controlStatus = status.failureReason
                    return
                }
            }
            controlStatus = "Still waiting for the desktop. Refresh to see the current state."
        } catch {
            controlStatus = (error as? HubError)?.userMessage ?? error.localizedDescription
        }
    }

    public init(project: String, api: HubServing? = nil, cache: StoreCache = StoreCache(directory: nil),
                authenticator: any Authenticator = DeviceAuthenticator()) {
        self.authenticator = authenticator
        self.project = project; self.api = api; self.cache = cache
        cacheKey = "chat-" + project.utf8.map { String(format: "%02x", $0) }.joined()
        if let cached = cache.load(ChatSnapshot.self, name: cacheKey) {
            snapshot = cached.value
            snapshot.turns = Array(snapshot.turns.suffix(200))
            freshness.fromCache(savedAt: cached.savedAt)
        }
    }

    public var turns: [ChatTurn] { snapshot.turns }
    public var disabledReason: String? {
        guard api != nil else { return "Pair with your hub to send a message." }
        if let failure = freshness.failure ?? freshness.retryOf {
            return failure.message(forHub: hubURL)
        }
        guard mayWrite() else { return "Pair this device with write access to this project to send a message." }
        guard hasLiveSnapshot else { return "Connect to your hub to send a message." }
        guard !snapshot.host.isEmpty else { return "No Mac is relaying this project. Open Trantor on your Mac." }
        return nil
    }

    public static func allowsWriting(scopes: [Scope], project: String) -> Bool {
        scopes.contains { ($0.project == "*" || $0.project == project) && ["write", "approver", "owner"].contains($0.role) }
    }

    public func merge(_ incoming: ChatSnapshot) {
        let changedSession = incoming.session != snapshot.session
        var byIndex = changedSession ? [:] : Dictionary(snapshot.turns.map { ($0.idx, $0) }, uniquingKeysWith: { _, last in last })
        for turn in incoming.turns { byIndex[turn.idx] = turn }
        if let previous = snapshot.prompt?.id, previous != incoming.prompt?.id {
            answers[previous] = nil; answerReceipts[previous] = nil
        }
        snapshot = incoming
        snapshot.turns = Array(byIndex.values.filter { $0.idx < incoming.total }.sorted { $0.idx < $1.idx }.suffix(200))
        if changedSession {
            controlStatus = nil
            for toolID in answers.keys { answers[toolID] = .stale(Self.staleAnswer) }
            answerReceipts = [:]
        }
        for block in snapshot.turns.flatMap(\.blocks) where block.isQuestion && !block.toolID.isEmpty {
            if let answer = block.answer {
                answers[block.toolID] = .answered(answer)
                answerReceipts[block.toolID] = nil
            }
        }
        hasLiveSnapshot = true
        freshness.fresh()
        markSeen()
        cache.save(snapshot, name: cacheKey)
    }

    public func refresh() async {
        guard let api else { freshness.failed(HubError.offline(op: nil)); return }
        if isBackingOff { return }
        if refreshing { refreshAgain = true; return }
        refreshing = true
        freshness.begin(step: "Waiting for conversation")
        let currentGeneration = generation
        defer { refreshing = false }
        repeat {
            refreshAgain = false
            do {
                // Reread retained turns: chat.updated does not say which earlier queued/tool turn changed.
                var after = (turns.first?.idx ?? 0) - 1
                var previousSession = snapshot.session
                while !Task.isCancelled {
                    let incoming = try await api.chat(project: project, after: after)
                    guard generation == currentGeneration else { return }
                    if incoming.session != previousSession && after >= 0 {
                        previousSession = incoming.session
                        after = -1
                        continue
                    }
                    merge(incoming)
                    guard let last = incoming.turns.map(\.idx).max(), last > after, last < incoming.total - 1 else { break }
                    after = last
                    previousSession = incoming.session
                }
                await pollReceipts()
            } catch is CancellationError { freshness.cancel(); return }
            catch HubError.rateLimited(let wait) { backOff(wait); return }
            catch { freshness.failed(error) }
        } while refreshAgain && !Task.isCancelled && generation == currentGeneration
    }

    public func follow() async {
        while !Task.isCancelled {
            await refresh()
            let wait = max(3, backoffUntil.map { $0.timeIntervalSince(clock()) } ?? 0)
            do { try await Task.sleep(for: .seconds(wait)) } catch { return }
        }
    }

    @discardableResult
    public func send(_ raw: String, attachments: [PromptAttachment] = []) async -> Bool {
        guard !sending else { return false }
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return false }
        guard text.utf16.count <= 8000 else { sendError = "Keep your message under 8,000 characters."; return false }
        guard attachments.count <= 4 else { sendError = "Attach at most 4 photos."; return false }
        if let reason = disabledReason { sendError = reason; return false }
        guard let api else { return false }
        sending = true; sendError = nil
        let localID = UUID()
        outgoing.append(OutgoingPrompt(id: localID, text: text, delivery: .sending, session: snapshot.session,
                                       firstEligibleIndex: snapshot.total, sentAt: clock(), agent: snapshot.meta.agent, attachments: attachments))
        if outgoing.count > 200 { outgoing.removeFirst(outgoing.count - 200) }
        defer { sending = false }
        return await deliver(localID, api: api)
    }

    private static let changedSession = "The session changed; refresh before sending."

    private func deliver(_ localID: UUID, api: HubServing) async -> Bool {
        guard let row = outgoing.first(where: { $0.id == localID }) else { return false }
        let currentGeneration = generation
        do {
            let receipt = try await api.sendPrompt(project: project, session: row.session, text: row.text, attachments: row.attachments)
            guard generation == currentGeneration else { return false }
            try accept(receipt, localID: localID)
            markSeen()
            return true
        } catch HubError.conflict(let reason) where reason == Self.changedSession {
            guard generation == currentGeneration else { return false }
            return await recoverSession(localID, api: api)
        } catch let error as HubError where error.isConnectivity {
            guard generation == currentGeneration else { return false }
            let op: String?
            switch error { case .offline(let id), .timeout(let id): op = id; default: op = nil }
            if let op, let result = try? await api.reconcile(op: op), generation == currentGeneration {
                if result.isCommitted,
                   let data = try? JSONEncoder().encode(result.body),
                   let receipt = try? JSONDecoder().decode(PromptStatus.self, from: data),
                   (try? accept(receipt, localID: localID)) != nil {
                    markSeen()
                    return true
                }
                if result.isRejected {
                    fail(localID, reason: result.body["error"]?.stringValue ?? error.userMessage)
                    return false
                }
            }
            fail(localID, reason: "\(error.userMessage) Delivery is unconfirmed; check the conversation before sending again.")
        } catch {
            guard generation == currentGeneration else { return false }
            fail(localID, reason: DecisionsStore.describe(error))
        }
        return false
    }

    /// Only a definite pre-delivery refusal may resend; timeouts still use operation reconciliation.
    private func recoverSession(_ localID: UUID, api: HubServing) async -> Bool {
        guard let index = outgoing.firstIndex(where: { $0.id == localID }), !outgoing[index].retried else {
            fail(localID, reason: Self.changedSession)
            return false
        }
        outgoing[index].retried = true
        outgoing[index].delivery = .sending
        let originalAgent = outgoing[index].agent
        let currentGeneration = generation
        do {
            // refresh() may coalesce or swallow a failed read; a retry requires this fresh response.
            let incoming = try await api.chat(project: project, after: -1)
            guard generation == currentGeneration else { return false }
            guard !Task.isCancelled else { fail(localID, reason: "Sending was cancelled."); return false }
            guard mayWrite(), !incoming.host.isEmpty, !incoming.session.isEmpty,
                  !originalAgent.isEmpty, !incoming.meta.agent.isEmpty else {
                fail(localID, reason: "Could not confirm the current orchestrator. Check the conversation before sending again.")
                return false
            }
            merge(incoming)
            guard let index = outgoing.firstIndex(where: { $0.id == localID }) else { return false }
            if incoming.meta.agent != originalAgent {
                outgoing[index].confirmationSession = incoming.session
                outgoing[index].delivery = .confirmAgent(incoming.meta.agent)
                return true
            }
            return await resend(localID, api: api)
        } catch {
            guard generation == currentGeneration else { return false }
            fail(localID, reason: DecisionsStore.describe(error))
            return false
        }
    }

    private func resend(_ localID: UUID, api: HubServing) async -> Bool {
        guard let index = outgoing.firstIndex(where: { $0.id == localID }), disabledReason == nil else { return false }
        outgoing[index].session = snapshot.session
        outgoing[index].agent = snapshot.meta.agent
        outgoing[index].firstEligibleIndex = snapshot.total
        outgoing[index].seenIndex = nil
        outgoing[index].promptID = nil
        outgoing[index].confirmationSession = nil
        outgoing[index].delivery = .sending
        return await deliver(localID, api: api)
    }

    public func confirmAgentChange(_ localID: UUID) async {
        guard !sending, let api, let row = outgoing.first(where: { $0.id == localID }),
              case .confirmAgent(let agent) = row.delivery else { return }
        guard disabledReason == nil, row.confirmationSession == snapshot.session, agent == snapshot.meta.agent else {
            fail(localID, reason: "The orchestrator changed again. Check the conversation before sending again.")
            return
        }
        sending = true
        defer { sending = false }
        _ = await resend(localID, api: api)
    }

    public func cancelAgentChange(_ localID: UUID) {
        guard let index = outgoing.firstIndex(where: { $0.id == localID }),
              case .confirmAgent = outgoing[index].delivery else { return }
        outgoing[index].delivery = .cancelled
        outgoing[index].attachments = []
        outgoing[index].confirmationSession = nil
    }

    public func answer(toolId: String, answers entries: [QuestionAnswer]) async {
        guard answers[toolId]?.preventsSending != true else { return }
        if let reason = disabledReason { answers[toolId] = .failed(reason); return }
        guard let api, !snapshot.session.isEmpty,
              let block = question(toolId), block.answer == nil else {
            answers[toolId] = .stale(Self.staleAnswer); return
        }
        // One entry per question in the ask's order (CONTRACT-ask.md #12912); each entry needs a
        // pick or non-blank other, a single-select entry exactly one of them.
        guard !block.ask.isEmpty, entries.count == block.ask.count else {
            answers[toolId] = .failed("Answer every question in this ask."); return
        }
        var normalized: [QuestionAnswer] = []
        normalized.reserveCapacity(entries.count)
        for (question, entry) in zip(block.ask, entries) {
            let text = entry.other?.trimmingCharacters(in: .whitespacesAndNewlines)
            let hasOther = !(text ?? "").isEmpty
            guard (text?.utf16.count ?? 0) <= 2000,
                  Set(entry.picks).count == entry.picks.count,
                  entry.picks.allSatisfy({ question.options.indices.contains($0) }),
                  hasOther || !entry.picks.isEmpty,
                  question.multiSelect || entry.picks.count + (hasOther ? 1 : 0) == 1 else {
                answers[toolId] = .failed("Choose an option or enter an answer of up to 2,000 characters."); return
            }
            normalized.append(QuestionAnswer(picks: entry.picks.sorted(), other: hasOther ? text : nil))
        }
        let session = snapshot.session, project = project
        await deliverAnswer(toolId, api: api, stillOpen: { [weak self] in self?.question(toolId) == block }) {
            try await $0.answer(project: project, session: session, toolId: toolId, answers: normalized)
        }
    }

    /// Answers the pending terminal prompt with one of its option ids, behind the same
    /// confirmation step as an AskUserQuestion answer. State is kept under the prompt's id.
    public func answer(promptID: String, choice: String) async {
        guard answers[promptID]?.preventsSending != true else { return }
        if let reason = disabledReason { answers[promptID] = .failed(reason); return }
        guard let api, !snapshot.session.isEmpty, let prompt = snapshot.prompt, prompt.id == promptID else {
            answers[promptID] = .stale(Self.stalePrompt); return
        }
        guard prompt.canAnswer, prompt.options.contains(where: { $0.id == choice }) else {
            answers[promptID] = .failed("This prompt can only be answered on the Mac."); return
        }
        let session = snapshot.session, project = project
        await deliverAnswer(promptID, api: api, stale: Self.stalePrompt, stillOpen: { [weak self] in self?.snapshot.prompt == prompt }) {
            try await $0.answer(project: project, session: session, promptId: promptID, choice: choice)
        }
    }

    private func deliverAnswer(_ toolId: String, api: HubServing, stale: String = ChatStore.staleAnswer,
                               stillOpen: @MainActor () -> Bool,
                               send: (HubServing) async throws -> PromptStatus) async {
        let currentGeneration = generation, session = snapshot.session
        answers[toolId] = .sending
        let authenticated = requiresAuthentication() ? await authenticator.authenticate() : true
        guard generation == currentGeneration else { return }
        guard answers[toolId] == .sending else { return }
        guard authenticated, !Task.isCancelled else {
            answers[toolId] = .failed("Not confirmed"); return
        }
        guard session == snapshot.session, stillOpen() else {
            answers[toolId] = .stale(stale); return
        }
        if let reason = disabledReason { answers[toolId] = .failed(reason); return }
        do {
            let receipt = try await send(api)
            guard generation == currentGeneration, answers[toolId] == .sending else { return }
            try acceptAnswer(receipt, toolId: toolId)
        } catch let error as HubError where error.isConnectivity {
            let op: String?
            switch error { case .offline(let id), .timeout(let id): op = id; default: op = nil }
            let result = if let op { try? await api.reconcile(op: op) } else { nil as OpOutcome? }
            guard generation == currentGeneration, answers[toolId] == .sending else { return }
            if let result, result.isCommitted,
               let data = try? JSONEncoder().encode(result.body),
               let receipt = try? JSONDecoder().decode(PromptStatus.self, from: data),
               (try? acceptAnswer(receipt, toolId: toolId)) != nil { return }
            if let result, result.isRejected {
                let reason = result.body["error"]?.stringValue ?? error.userMessage
                answers[toolId] = result.code == 409 ? .stale(reason) : .failed(reason)
            } else {
                answers[toolId] = .stale("Delivery is unconfirmed. Check the question on your Mac before answering again.")
            }
        } catch {
            guard generation == currentGeneration, answers[toolId] == .sending else { return }
            if case HubError.conflict(let reason) = error {
                answers[toolId] = .stale(reason.isEmpty ? stale : reason)
            } else { answers[toolId] = .failed(DecisionsStore.describe(error)) }
        }
    }

    private func question(_ toolId: String) -> ChatBlock? {
        guard !toolId.isEmpty else { return nil }
        return turns.flatMap(\.blocks).first { $0.isQuestion && $0.toolID == toolId }
    }

    private func acceptAnswer(_ receipt: PromptStatus, toolId: String) throws {
        guard !receipt.id.isEmpty, !receipt.status.isEmpty else { throw HubError.decoding("Missing answer receipt") }
        answerReceipts[toolId] = receipt.id
        answerSentAt[toolId] = clock()
        applyAnswer(receipt, toolId: toolId)
    }

    private func applyAnswer(_ receipt: PromptStatus, toolId: String) {
        guard answers[toolId] == .sending || answers[toolId] == .delivered else { return }
        switch receipt.status {
        case "queued", "claimed": break
        case "delivered": answers[toolId] = .delivered
        case "failed", "expired":
            answers[toolId] = receipt.outcome == "stale" ? .stale(receipt.failureReason) : .failed(receipt.failureReason)
            answerReceipts[toolId] = nil
        default:
            answers[toolId] = .failed("The hub returned an unknown answer status: \(receipt.status)")
            answerReceipts[toolId] = nil
        }
    }

    private func accept(_ receipt: PromptStatus, localID: UUID) throws {
        guard !receipt.id.isEmpty, !receipt.status.isEmpty else { throw HubError.decoding("Missing prompt receipt") }
        guard let index = outgoing.firstIndex(where: { $0.id == localID }) else { return }
        outgoing[index].promptID = receipt.id
        apply(receipt)
    }

    public func apply(_ receipt: PromptStatus) {
        guard let index = outgoing.firstIndex(where: { $0.promptID == receipt.id }), outgoing[index].delivery != .seen else { return }
        switch receipt.status {
        // #13913: "sent" is herdr's answer that the Mac typed the text and Enter but the session
        // has not picked it up — it stays queued here, never failed, and never re-sent; the
        // transcript echo is what moves it on (markSeen).
        case "queued", "claimed", "sent":
            if outgoing[index].delivery == .cancelled { return }
            // A held row answers "queued" plus held:true; without the flag it was released.
            let current = outgoing[index].delivery
            if receipt.held {
                if current == .sending || current == .queued || current.isHeld { outgoing[index].delivery = .held(receipt.heldReason) }
            } else if current == .sending || current.isHeld { outgoing[index].delivery = .queued }
        case "delivered":
            outgoing[index].delivery = .delivered
            outgoing[index].attachments = []
        case "cancelled":
            outgoing[index].delivery = .cancelled
            outgoing[index].attachments = []
        case "failed", "expired":
            outgoing[index].delivery = .failed(receipt.failureReason)
            outgoing[index].attachments = []
        default: outgoing[index].delivery = .failed("The hub returned an unknown prompt status: \(receipt.status)")
        }
    }

    private var isBackingOff: Bool {
        guard let until = backoffUntil else { return false }
        if clock() < until { return true }
        backoffUntil = nil
        return false
    }

    /// One store-wide pause on a 429 instead of an error per message; the hub's Retry-After
    /// says how long, capped at five minutes.
    private func backOff(_ wait: TimeInterval) {
        let seconds = min(max(wait, 1), 300)
        backoffUntil = clock().addingTimeInterval(seconds)
        freshness.failed(HubError.rateLimited(retryAfter: seconds))
    }

    /// How long a row waits between status reads: a fresh one is read often, an old one rarely,
    /// because the transcript echo, not the receipt, is what usually moves it on.
    static func receiptInterval(age: TimeInterval) -> TimeInterval {
        age < 120 ? 10 : age < 600 ? 30 : 60
    }

    /// The poll's receipt read: due on the schedule above, or at once when the session's
    /// terminal prompt changes, since that is what releases a held message.
    private func pollReceipts() async {
        let promptID = snapshot.prompt?.id
        let promptChanged = promptID != lastPromptID
        lastPromptID = promptID
        guard promptChanged || clock() >= nextReceiptCheck else { markSeen(); return }
        await refreshReceipts()
    }

    /// Reads every pending receipt now, in one request. Rows that are finished (delivered,
    /// failed, cancelled) or already shown in the transcript are not read again.
    public func refreshReceipts() async {
        guard let api, !checkingReceipts, !isBackingOff else { return }
        checkingReceipts = true
        let currentGeneration = generation
        defer { checkingReceipts = false }
        let matches = transcriptMatches
        let rows = outgoing.filter { ($0.delivery == .queued || $0.delivery.isHeld) && $0.promptID != nil && matches[$0.id] == nil }
        let pendingAnswers = answerReceipts.filter { answers[$0.key] == .sending }
        var ids: [String] = []
        for id in rows.compactMap(\.promptID) + pendingAnswers.values where !ids.contains(id) { ids.append(id) }
        guard !ids.isEmpty else { markSeen(); return }
        let now = clock()
        let ages = rows.map { now.timeIntervalSince($0.sentAt) } + pendingAnswers.keys.map { now.timeIntervalSince(answerSentAt[$0] ?? now) }
        nextReceiptCheck = now.addingTimeInterval(Self.receiptInterval(age: ages.min() ?? 0))
        let statuses: [String: PromptStatus]
        do {
            statuses = try await readStatuses(api, ids: ids)
        } catch is CancellationError { return }
        catch HubError.rateLimited(let wait) {
            if generation == currentGeneration { backOff(wait) }
            return
        } catch {
            if generation == currentGeneration { freshness.failed(DecisionsStore.describe(error)) }
            return
        }
        guard generation == currentGeneration, !Task.isCancelled else { return }
        for row in rows {
            guard let id = row.promptID else { continue }
            let receipt = statuses[id] ?? PromptStatus(id: id, status: "failed", error: "This prompt receipt is no longer available. Check the conversation on your Mac.")
            if receipt.status == "failed", receipt.outcome == "not_ready", receipt.error == Self.changedSession,
               !row.retried {
                _ = await recoverSession(row.id, api: api)
                guard generation == currentGeneration else { return }
            } else { apply(receipt) }
        }
        for (toolId, id) in pendingAnswers {
            if let receipt = statuses[id] { applyAnswer(receipt, toolId: toolId); continue }
            if answers[toolId] == .sending || answers[toolId] == .delivered {
                answers[toolId] = .stale("This answer receipt is no longer available. Check the question on your Mac.")
                answerReceipts[toolId] = nil
            }
        }
        markSeen()
    }

    /// Statuses by id; an id the hub no longer knows is absent.
    private func readStatuses(_ api: HubServing, ids: [String]) async throws -> [String: PromptStatus] {
        if !batchUnsupported {
            do {
                let list = try await api.promptStatuses(project: project, ids: ids)
                return Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            } catch HubError.notFound {
                batchUnsupported = true
            }
        }
        var found: [String: PromptStatus] = [:]
        for id in ids {
            do { found[id] = try await api.promptStatus(id: id) } catch HubError.notFound { continue }
        }
        return found
    }

    private var transcriptMatches: [UUID: Int] {
        // turn index -> how many sent messages it already accounts for
        var used: [Int: Int] = [:]
        var matches: [UUID: Int] = [:]
        // A cancelled message was never typed, so a later turn with the same words is not its echo.
        for prompt in outgoing where prompt.session == snapshot.session && prompt.delivery != .cancelled {
            if case .confirmAgent = prompt.delivery { continue }
            if let seenIndex = prompt.seenIndex {
                used[seenIndex, default: 0] += 1; matches[prompt.id] = seenIndex
                continue
            }
            // Messages sent while the session works arrive as ONE user turn, so a resent duplicate
            // shows up twice inside a single turn. A turn clears as many messages as it holds copies.
            if let turn = turns.first(where: {
                $0.role == "user" && $0.idx >= prompt.firstEligibleIndex
                    && used[$0.idx, default: 0] < Self.copies(of: prompt.text, in: $0.text)
            }) {
                matches[prompt.id] = turn.idx; used[turn.idx, default: 0] += 1
            }
        }
        return matches
    }

    static func copies(of text: String, in turnText: String) -> Int {
        guard !text.isEmpty else { return 0 }
        return turnText.components(separatedBy: text).count - 1
    }

    public var unmirroredOutgoing: [OutgoingPrompt] {
        let matches = transcriptMatches
        return outgoing.filter { $0.delivery != .seen && matches[$0.id] == nil }
    }

    public func delivery(for turn: ChatTurn) -> PromptDelivery? {
        let matches = transcriptMatches
        return outgoing.first { matches[$0.id] == turn.idx }?.delivery
    }

    private func markSeen() {
        let matches = transcriptMatches
        for index in outgoing.indices where outgoing[index].delivery != .seen {
            guard let matched = matches[outgoing[index].id],
                  let turn = turns.first(where: { $0.idx == matched }), !turn.queued else { continue }
            outgoing[index].delivery = .seen
            outgoing[index].seenIndex = matched
            outgoing[index].attachments = []
        }
        if outgoing.last?.delivery == .seen { sendError = nil }
    }

    /// Withdraws a held message before the Mac types it. If the Mac got there first the hub
    /// answers 409, and the receipt is read again so the row shows what really happened.
    public func cancel(_ id: UUID) async {
        guard let api, !cancelling.contains(id),
              let prompt = outgoing.first(where: { $0.id == id }), prompt.delivery.isHeld,
              let promptID = prompt.promptID else { return }
        let currentGeneration = generation
        cancelling.insert(id); sendError = nil
        defer { cancelling.remove(id) }
        do {
            let receipt = try await api.cancelPrompt(id: promptID)
            guard generation == currentGeneration else { return }
            apply(PromptStatus(id: promptID, status: receipt.status.isEmpty ? "cancelled" : receipt.status))
        } catch HubError.conflict {
            guard generation == currentGeneration else { return }
            sendError = "This message was already on its way and could not be cancelled."
            await refreshReceipts()
        } catch {
            guard generation == currentGeneration else { return }
            sendError = "Could not cancel: \(DecisionsStore.describe(error))"
        }
    }

    private func fail(_ id: UUID, reason: String) {
        guard let index = outgoing.firstIndex(where: { $0.id == id }) else { return }
        outgoing[index].delivery = .failed(reason)
        outgoing[index].attachments = []
        sendError = reason
    }

    public func disconnect() {
        generation += 1
        controlStatus = nil
        freshness = Freshness()
        api = nil; hasLiveSnapshot = false
        snapshot = ChatSnapshot(); outgoing = []; answers = [:]; answerReceipts = [:]; focusedToolID = nil
        backoffUntil = nil; nextReceiptCheck = .distantPast; lastPromptID = nil; answerSentAt = [:]; batchUnsupported = false
        cancelling = []
        draft = ""
        draftAttachments = []
    }
}

extension ChatStore {
    /// Only live, addressable questions can be answered from Now. A delivery receipt
    /// means the answer is in transit, even before it appears in the transcript.
    public var pendingQuestions: [ChatBlock] {
        guard hasLiveSnapshot else { return [] }
        return turns.flatMap(\.blocks).filter {
            $0.isQuestion && $0.answer == nil && !$0.toolID.isEmpty && !$0.ask.isEmpty
                && (answers[$0.toolID] == .sending || answers[$0.toolID]?.preventsSending != true)
        }
    }
}
