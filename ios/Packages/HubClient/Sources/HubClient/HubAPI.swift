import Foundation
import TrantorCore

/// Everything the app asks of the hub. Stores depend on this, so tests can stub it.
/// One question's answer in an ask, per CONTRACT-ask.md (#12912): the picked option indexes and
/// optional free text. A single-select answer carries exactly one of the two.
public struct QuestionAnswer: Equatable, Sendable {
    public var picks: [Int]
    public var other: String?
    public init(picks: [Int] = [], other: String? = nil) {
        self.picks = picks; self.other = other
    }
}


/// Recipient-bound routing metadata from the signed #14978 resolver. Seat IDs are strings;
/// decision/message IDs are numbers. Neither form carries request text.
public struct NotificationTarget: Decodable, Equatable, Sendable {
    public let kind: String
    public let id: String
    public let project: String
    public let toolId: String?
    public let session: String?

    public init(kind: String, id: String, project: String, toolId: String? = nil, session: String? = nil) {
        self.kind = kind; self.id = id; self.project = project; self.toolId = toolId; self.session = session
    }
    enum CodingKeys: String, CodingKey { case kind, id, project, toolId, session }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(String.self, forKey: .kind)
        if let number = try? c.decode(Int.self, forKey: .id) { id = String(number) }
        else { id = try c.decode(String.self, forKey: .id) }
        project = try c.decode(String.self, forKey: .project)
        toolId = try c.decodeIfPresent(String.self, forKey: .toolId)
        session = try c.decodeIfPresent(String.self, forKey: .session)
    }
}

struct PromptStatusList: Decodable {
    var prompts: [PromptStatus]
}

public protocol HubServing: Sendable {
    func changeSessionControl(project: String, session: String, dial: SessionControlDial, value: String) async throws -> PromptStatus
    func crewRoster() async throws -> [CrewRosterMachine]
    func crewCommand(project: String, action: CrewAction, seats: [String], from: String?, to: String?, machine: String?) async throws -> CrewCommandStatus
    func crewCommandStatus(id: String) async throws -> CrewCommandStatus
    func startProject(project: String, machine: String, permissions: ProjectPermissions, brief: String?, source: String?, adopt: Bool) async throws -> CrewCommandStatus
    func createCard(project: String, title: String, drill: String, assignee: String?, difficulty: String?, note: String?) async throws -> Card
    func chat(project: String, after: Int) async throws -> ChatSnapshot
    func sendPrompt(project: String, text: String, attachments: [PromptAttachment]) async throws -> PromptStatus
    func sendPrompt(project: String, session: String, text: String, attachments: [PromptAttachment]) async throws -> PromptStatus
    func sendLiveApprovalNote(project: String, text: String) async throws -> PromptStatus
    func answer(project: String, session: String, toolId: String, answers: [QuestionAnswer]) async throws -> PromptStatus
    func answer(project: String, session: String, promptId: String, choice: String) async throws -> PromptStatus
    func cancelPrompt(id: String) async throws -> PromptStatus
    func promptStatus(id: String) async throws -> PromptStatus
    /// Every listed row of one project in one read (#15328); ids the hub does not know are absent.
    func promptStatuses(project: String, ids: [String]) async throws -> [PromptStatus]
    func health() async throws -> HealthInfo
    func enroll(token: String, name: String) async throws -> EnrollResult
    func projects() async throws -> [Project]
    func catchup(project: String) async throws -> Catchup
    func tasks(project: String) async throws -> [Card]
    func card(id: Int) async throws -> CardDetail
    func events(project: String?, since: Int, limit: Int) async throws -> EventsResponse
    func inbox(session: String, since: Int) async throws -> InboxResponse
    func send(from: String, to: String, text: String, project: String?, re: Int?) async throws -> Int
    func delivered(session: String, upTo: Int) async throws
    func peers() async throws -> PeersResponse
    func holds(status: String?) async throws -> [Hold]
    func decideHold(id: Int, go: Bool) async throws
    func verifyGates(project: String?) async throws -> [VerifyGate]
    func resolveGate(id: Int, project: String, status: GateResolution, note: String, by: String) async throws
    func proposals(status: String?) async throws -> ProposalsResponse
    func decideProposal(id: Int, approve: Bool, note: String) async throws
    func balances(machine: String?) async throws -> BalancesResponse
    func capacity() async throws -> CapacityResponse
    func overseerStatus() async throws -> OverseerStatus
    func machinesHealth() async throws -> [MachineHealth]
    func moveCard(id: Int, to status: String, note: String?, drill: String?, by: String) async throws
    func addNote(id: Int, note: String, by: String) async throws
    func toggleChecklist(id: Int, index: Int, done: Bool) async throws
    func reconcile(op: String) async throws -> OpOutcome
    func registerDevice(apnsToken: String, environment: String, bundleId: String,
                        name: String, mutedProjects: Set<String>) async throws
    func unregisterDevice(apnsToken: String) async throws
    func resolveNotification(ref: String) async throws -> NotificationTarget
    func registerLiveActivity(activityId: String, pushToken: String) async throws
    func unregisterLiveActivity(activityId: String, pushToken: String) async throws
    func registerDevice(apnsToken: String, environment: String, bundleId: String,
                        name: String, mutedProjects: Set<String>, previewMode: String) async throws
    func liveAll() async throws -> [LiveItem]?
    func liveList(project: String) async throws -> [LiveItem]?
    func liveItem(project: String, id: String) async throws -> LiveItem?
    func liveDone(query: String) async throws -> LiveDoneResponse?
    func liveTidyPreview() async throws -> LiveTidyPreview?
    func liveMark(project: String, id: String, mark: String) async throws -> LiveItem?
    func livePutAway(project: String, id: String, reason: LivePutAwayReason) async throws -> LiveItem?
    func liveBringBack(project: String, id: String) async throws -> LiveItem?
    func liveTidyApply(keep: [(project: String, id: String)]) async throws -> LiveTidyApplyResult?
    func liveTidyUndo(batchId: String) async throws -> LiveTidyUndoResult?
    func liveSeen(project: String, id: String, rev: Int) async throws
}

public enum ProjectPermissions: String, Codable, Sendable, CaseIterable {
    case ask
}

public enum GateResolution: String, Sendable, CaseIterable {
    case verified, failed, waived
}

/// A photo riding a prompt (#12161): JPEG bytes, base64. The phone downscales to the hub's
/// 2 MB cap before building one of these; the hub refuses anything larger.
public struct PromptAttachment: Equatable, Sendable {
    public let name: String
    public let dataBase64: String

    public init(name: String, jpegData: Data) {
        self.name = name
        self.dataBase64 = jpegData.base64EncodedString()
    }
}

private struct CreateCardResponse: Decodable {
    let task: Card
}

private struct ConditionalTasks: Decodable {
    let tasks: [Card]?
    let rev: String?
    let unchanged: Bool?
}

private actor TaskSnapshots {
    struct Snapshot: Sendable { let rev: String?; let tasks: [Card] }
    private var rows: [String: Snapshot] = [:]
    func get(_ project: String) -> Snapshot? { rows[project] }
    func set(_ project: String, _ snapshot: Snapshot?) { rows[project] = snapshot }
}

public final class HubAPI: HubServing, @unchecked Sendable {
    public let baseURL: URL
    public let signer: Signer
    private let session: URLSession
    private let taskSnapshots = TaskSnapshots()

    public init(baseURL: URL, signer: Signer, session: URLSession = .shared) {
        self.baseURL = baseURL; self.signer = signer; self.session = session
    }

    public func crewRoster() async throws -> [CrewRosterMachine] {
        try await get(CrewRosterResponse.self, "/crew/roster").machines
    }

    public func crewCommand(project: String, action: CrewAction, seats: [String], from: String? = nil, to: String? = nil, machine: String? = nil) async throws -> CrewCommandStatus {
        var fields: [String: JSONValue] = ["project": .string(project), "action": .string(action.rawValue),
                                           "seats": .array(seats.map(JSONValue.string))]
        if let from { fields["from"] = .string(from) }
        if let to { fields["to"] = .string(to) }
        if let machine, !machine.isEmpty { fields["machine"] = .string(machine) }
        return try decode(CrewCommandStatus.self, await post("/crew/command", fields))
    }

    public func crewCommandStatus(id: String) async throws -> CrewCommandStatus {
        try await get(CrewCommandStatus.self, "/session/prompt", ["id": id])
    }

    public func startProject(project: String, machine: String, permissions: ProjectPermissions,
                             brief: String? = nil, source: String? = nil, adopt: Bool = false) async throws -> CrewCommandStatus {
        var fields: [String: JSONValue] = [
            "project": .string(project), "machine": .string(machine),
            "permissions": .string(permissions.rawValue), "adopt": .bool(adopt),
        ]
        if let brief { fields["brief"] = .string(brief) }
        if let source { fields["source"] = .string(source) }
        return try decode(CrewCommandStatus.self, await post("/project/start", fields))
    }

    public func createCard(project: String, title: String, drill: String, assignee: String? = nil,
                           difficulty: String? = nil, note: String? = nil) async throws -> Card {
        var fields: [String: JSONValue] = ["project": .string(project), "title": .string(title), "drill": .string(drill)]
        if let assignee { fields["assignee"] = .string(assignee) }
        if let difficulty { fields["difficulty"] = .string(difficulty) }
        if let note { fields["note"] = .string(note) }
        return try decode(CreateCardResponse.self, await post("/task", fields)).task
    }

    public func chat(project: String, after: Int) async throws -> ChatSnapshot {
        try await get(ChatSnapshot.self, "/session/chat", ["project": project, "after": String(after)])
    }

    public func changeSessionControl(project: String, session: String, dial: SessionControlDial, value: String) async throws -> PromptStatus {
        try decode(PromptStatus.self, await post("/session/control", [
            "project": .string(project), "session": .string(session), "dial": .string(dial.rawValue), "value": .string(value),
        ]))
    }

    public func sendPrompt(project: String, text: String, attachments: [PromptAttachment] = []) async throws -> PromptStatus {
        try await postPrompt(project: project, session: nil, text: text, attachments: attachments)
    }

    public func sendPrompt(project: String, session: String, text: String, attachments: [PromptAttachment]) async throws -> PromptStatus {
        try await postPrompt(project: project, session: session, text: text, attachments: attachments, liveButton: false)
    }

    public func sendLiveApprovalNote(project: String, text: String) async throws -> PromptStatus {
        try await postPrompt(project: project, session: nil, text: text, attachments: [], liveButton: true)
    }

    private func postPrompt(project: String, session: String?, text: String, attachments: [PromptAttachment], liveButton: Bool = false) async throws -> PromptStatus {
        var fields: [String: JSONValue] = ["project": .string(project), "text": .string(text)]
        if let session { fields["session"] = .string(session) }
        if liveButton { fields["liveButton"] = .bool(true) }
        if !attachments.isEmpty {
            fields["attachments"] = .array(attachments.map {
                .object(["name": .string($0.name), "data": .string($0.dataBase64)])
            })
        }
        let data = try await post("/session/prompt", fields)
        return try decode(PromptStatus.self, data)
    }

    public func answer(project: String, session: String, toolId: String, answers: [QuestionAnswer]) async throws -> PromptStatus {
        let fields: [String: JSONValue] = [
            "project": .string(project), "session": .string(session), "toolId": .string(toolId),
            "answers": .array(answers.map { answer in
                var entry: [String: JSONValue] = ["picks": .array(answer.picks.map { .number(Double($0)) })]
                if let other = answer.other { entry["other"] = .string(other) }
                return .object(entry)
            }),
        ]
        return try decode(PromptStatus.self, await post("/session/answer", fields))
    }

    /// Answers a pending terminal prompt with one of its option ids (#15142). The prompt's id
    /// rides in `toolId`, so the hub queues it on the same answer path as an AskUserQuestion.
    public func answer(project: String, session: String, promptId: String, choice: String) async throws -> PromptStatus {
        let fields: [String: JSONValue] = [
            "project": .string(project), "session": .string(session),
            "toolId": .string(promptId), "choice": .string(choice),
        ]
        return try decode(PromptStatus.self, await post("/session/answer", fields))
    }

    /// Cancels a held or still-queued message. The hub answers 409 once the Mac has claimed it.
    public func cancelPrompt(id: String) async throws -> PromptStatus {
        try decode(PromptStatus.self, await post("/session/prompt/cancel", ["id": .string(id)]))
    }

    public func promptStatus(id: String) async throws -> PromptStatus {
        try await get(PromptStatus.self, "/session/prompt", ["id": id])
    }

    public func promptStatuses(project: String, ids: [String]) async throws -> [PromptStatus] {
        try await get(PromptStatusList.self, "/session/prompts/status", ["project": project, "ids": ids.joined(separator: ",")]).prompts
    }

    // MARK: Reads

    public func health() async throws -> HealthInfo {
        let (data, response) = try await perform(method: "GET", path: "/health", query: [], body: nil, op: nil)
        // Calibrate from the server's clock so a drifting phone does not get 401 "stale".
        if let http = response as? HTTPURLResponse, let date = http.value(forHTTPHeaderField: "Date").flatMap(Self.parseHTTPDate) {
            signer.calibrate(serverDate: date)
        }
        return try decode(HealthInfo.self, data)
    }

    public func projects() async throws -> [Project] { try await get(ProjectsResponse.self, "/projects").projects }
    public func catchup(project: String) async throws -> Catchup { try await get(Catchup.self, "/catchup", ["project": project]) }
    public func tasks(project: String) async throws -> [Card] {
        let cached = await taskSnapshots.get(project)
        var query = ["project": project, "fields": "slim"]
        if let rev = cached?.rev { query["since"] = rev }
        let reply = try await get(ConditionalTasks.self, "/tasks", query)
        if reply.unchanged == true {
            guard let cached, reply.rev == cached.rev else {
                await taskSnapshots.set(project, nil)
                throw HubError.decoding("Board revision has no matching snapshot")
            }
            return cached.tasks
        }
        let tasks = reply.tasks ?? []
        await taskSnapshots.set(project, .init(rev: reply.rev, tasks: tasks))
        return tasks
    }
    public func card(id: Int) async throws -> CardDetail { try await get(CardDetail.self, "/card", ["id": String(id)]) }

    public func events(project: String?, since: Int, limit: Int = 300) async throws -> EventsResponse {
        var q: [String: String] = ["audience": "person", "since": String(since), "limit": String(limit)]
        if let project, !project.isEmpty { q["project"] = project }
        return try await get(EventsResponse.self, "/events", q)
    }

    /// `peek=1`: look without claiming delivery. Call `delivered` once the user has seen it.
    public func inbox(session: String, since: Int) async throws -> InboxResponse {
        try await get(InboxResponse.self, "/inbox", ["session": session, "since": String(since), "peek": "1"])
    }

    public func peers() async throws -> PeersResponse { try await get(PeersResponse.self, "/peers") }

    public func holds(status: String? = nil) async throws -> [Hold] {
        var q: [String: String] = [:]
        if let status { q["status"] = status }
        return try await get(HoldsResponse.self, "/holds", q).holds
    }

    public func verifyGates(project: String? = nil) async throws -> [VerifyGate] {
        var q: [String: String] = [:]
        if let project { q["project"] = project }
        return try await get(GatesResponse.self, "/verify-gates", q).gates
    }

    public func proposals(status: String? = "pending") async throws -> ProposalsResponse {
        var q: [String: String] = [:]
        if let status { q["status"] = status }
        return try await get(ProposalsResponse.self, "/proposals", q)
    }

    public func capacity() async throws -> CapacityResponse { try await get(CapacityResponse.self, "/capacity", [:]) }

    public func balances(machine: String? = nil) async throws -> BalancesResponse {
        var q: [String: String] = [:]
        if let machine { q["machine"] = machine }
        return try await get(BalancesResponse.self, "/balances", q)
    }

    public func overseerStatus() async throws -> OverseerStatus { try await get(OverseerStatus.self, "/overseer/status") }

    public func machinesHealth() async throws -> [MachineHealth] {
        try await get(MachinesHealthResponse.self, "/machines/health").machines
    }

    public func reconcile(op: String) async throws -> OpOutcome { try await get(OpOutcome.self, "/_op", ["id": op]) }

    // MARK: Writes (every POST carries `_op`)

    public func enroll(token: String, name: String) async throws -> EnrollResult {
        let data = try await post("/enroll", ["token": .string(token), "name": .string(name), "kind": .string("human")])
        return try decode(EnrollResult.self, data)
    }

    @discardableResult
    public func send(from: String, to: String, text: String, project: String? = nil, re: Int? = nil) async throws -> Int {
        var f: [String: JSONValue] = ["from": .string(from), "to": .string(to), "text": .string(text)]
        if let project, !project.isEmpty { f["project"] = .string(project) }
        if let re, re > 0 { f["re"] = .number(Double(re)) }
        let data = try await post("/send", f)
        return (try? JSONDecoder().decode(JSONValue.self, from: data))?["id"]?.intValue ?? 0
    }

    public func delivered(session: String, upTo: Int) async throws {
        _ = try await post("/delivered", ["session": .string(session), "upTo": .number(Double(upTo))])
    }

    public func decideHold(id: Int, go: Bool) async throws {
        _ = try await post("/hold/decide", ["id": .number(Double(id)), "status": .string(go ? "go" : "nogo")])
    }

    public func resolveGate(id: Int, project: String, status: GateResolution, note: String, by: String) async throws {
        _ = try await post("/verify-gate", [
            "resolve": .bool(true), "id": .number(Double(id)), "project": .string(project),
            "status": .string(status.rawValue), "note": .string(note), "by": .string(by),
        ])
    }

    public func decideProposal(id: Int, approve: Bool, note: String) async throws {
        _ = try await post("/proposal/decide", [
            "id": .number(Double(id)), "status": .string(approve ? "approved" : "denied"), "note": .string(note),
        ])
    }

    public func moveCard(id: Int, to status: String, note: String? = nil, drill: String? = nil, by: String) async throws {
        var f: [String: JSONValue] = ["id": .number(Double(id)), "status": .string(status), "by": .string(by)]
        if let note, !note.isEmpty { f["note"] = .string(note) }
        if let drill, !drill.isEmpty { f["drill"] = .string(drill) }
        _ = try await post("/task/update", f)
    }

    public func addNote(id: Int, note: String, by: String) async throws {
        _ = try await post("/task/update", ["id": .number(Double(id)), "note": .string(note), "by": .string(by)])
    }

    public func toggleChecklist(id: Int, index: Int, done: Bool) async throws {
        _ = try await post("/task/checklist-toggle", [
            "id": .number(Double(id)), "index": .number(Double(index)), "done": .bool(done),
        ])
    }

    public func registerDevice(apnsToken: String, environment: String, bundleId: String,
                               name: String, mutedProjects: Set<String>) async throws {
        _ = try await post("/device/register", [
            "apnsToken": .string(apnsToken), "env": .string(environment),
            "bundleId": .string(bundleId), "name": .string(name),
            "mutedProjects": .array(mutedProjects.sorted().map(JSONValue.string)),
        ])
    }

    public func unregisterDevice(apnsToken: String) async throws {
        _ = try await post("/device/unregister", ["apnsToken": .string(apnsToken)])
    }

    public func resolveNotification(ref: String) async throws -> NotificationTarget {
        try await get(NotificationTarget.self, "/notification/resolve", ["ref": ref])
    }

    public func registerLiveActivity(activityId: String, pushToken: String) async throws {
        try await activityRegistration("register", fields: ["activityId": .string(activityId),
                                      "pushToken": .string(pushToken), "schemaVersion": .number(1)])
    }

    public func unregisterLiveActivity(activityId: String, pushToken: String) async throws {
        try await activityRegistration("unregister", fields: ["activityId": .string(activityId), "pushToken": .string(pushToken)])
    }

    // This idempotent endpoint deliberately rejects fields outside its allowlist, including _op.
    private func activityRegistration(_ action: String, fields: [String: JSONValue]) async throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let body = try encoder.encode(JSONValue.object(fields))
        _ = try await perform(method: "POST", path: "/device/live-activity/" + action, query: [], body: body, op: nil)
    }

    public func registerDevice(apnsToken: String, environment: String, bundleId: String,
                               name: String, mutedProjects: Set<String>, previewMode: String) async throws {
        _ = try await post("/device/register", [
            "apnsToken": .string(apnsToken), "env": .string(environment),
            "bundleId": .string(bundleId), "name": .string(name),
            "mutedProjects": .array(mutedProjects.sorted().map(JSONValue.string)),
            "previewMode": .string(previewMode),
        ])
    }

    // MARK: Live

    public func liveAll() async throws -> [LiveItem]? {
        do {
            let res = try await get(LiveAllResponse.self, "/live/all", ["unseen": "1"])
            return res.off == true ? [] : res.items
        } catch HubError.notFound { return nil }
    }

    public func liveList(project: String) async throws -> [LiveItem]? {
        do {
            let res = try await get(LiveAllResponse.self, "/live", ["project": project])
            return res.off == true ? [] : res.items
        } catch HubError.notFound { return nil }
    }

    public func liveItem(project: String, id: String) async throws -> LiveItem? {
        do {
            return try await get(LiveItemResponse.self, "/live/item", ["project": project, "id": id]).item
        } catch HubError.notFound { return nil }
    }

    public func liveDone(query: String) async throws -> LiveDoneResponse? {
        do {
            var q: [String: String] = [:]
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { q["q"] = trimmed }
            return try await get(LiveDoneResponse.self, "/live/done", q)
        } catch HubError.notFound { return nil }
    }

    public func liveTidyPreview() async throws -> LiveTidyPreview? {
        do { return try await get(LiveTidyPreview.self, "/live/tidy") }
        catch HubError.notFound { return nil }
    }

    public func liveMark(project: String, id: String, mark: String) async throws -> LiveItem? {
        do {
            let data = try await post("/live/mark", [
                "project": .string(project), "id": .string(id), "mark": .string(mark),
            ])
            return try decode(LiveItemResponse.self, data).item
        } catch HubError.notFound { return nil }
    }

    public func livePutAway(project: String, id: String, reason: LivePutAwayReason) async throws -> LiveItem? {
        do {
            let data = try await post("/live/put-away", [
                "project": .string(project), "id": .string(id), "reason": .string(reason.rawValue),
            ])
            return try decode(LiveItemResponse.self, data).item
        } catch HubError.notFound { return nil }
    }

    public func liveBringBack(project: String, id: String) async throws -> LiveItem? {
        do {
            let data = try await post("/live/bring-back", [
                "project": .string(project), "id": .string(id),
            ])
            return try decode(LiveItemResponse.self, data).item
        } catch HubError.notFound { return nil }
    }

    public func liveTidyApply(keep: [(project: String, id: String)]) async throws -> LiveTidyApplyResult? {
        do {
            var body: [String: JSONValue] = [:]
            if !keep.isEmpty {
                body["keep"] = .array(keep.map { .object(["project": .string($0.project), "id": .string($0.id)]) })
            }
            let data = try await post("/live/tidy", body)
            return try decode(LiveTidyApplyResult.self, data)
        } catch HubError.notFound { return nil }
    }

    public func liveTidyUndo(batchId: String) async throws -> LiveTidyUndoResult? {
        do {
            let data = try await post("/live/tidy/undo", ["batchId": .string(batchId)])
            return try decode(LiveTidyUndoResult.self, data)
        } catch HubError.notFound { return nil }
    }

    public func liveSeen(project: String, id: String, rev: Int) async throws {
        do {
            _ = try await post("/live/seen", [
                "project": .string(project), "id": .string(id), "rev": .number(Double(rev)),
            ])
        } catch HubError.notFound { /* old hub */ }
    }

    // MARK: Transport

    private func get<T: Decodable>(_ type: T.Type, _ path: String, _ query: [String: String] = [:]) async throws -> T {
        let items = query.sorted { $0.key < $1.key }.map { ($0.key, $0.value) }
        let (data, _) = try await perform(method: "GET", path: path, query: items, body: nil, op: nil)
        return try decode(type, data)
    }

    /// POST JSON with a fresh `_op`. A dropped connection surfaces as `.offline(op:)` / `.timeout(op:)`;
    /// the caller can then `reconcile(op:)` and, if the hub never saw it, retry the same `_op`.
    @discardableResult
    func post(_ path: String, _ fields: [String: JSONValue], op: String = UUID().uuidString) async throws -> Data {
        var f = fields
        f["_op"] = .string(op)
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let body = try enc.encode(JSONValue.object(f))
        return try await perform(method: "POST", path: path, query: [], body: body, op: op).0
    }

    /// Path + query exactly as it goes on the wire; this string is what gets signed.
    static func wirePath(_ path: String, _ query: [(String, String)]) -> String {
        guard !query.isEmpty else { return path }
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        func enc(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s }
        return path + "?" + query.map { "\(enc($0.0))=\(enc($0.1))" }.joined(separator: "&")
    }

    func makeRequest(method: String, path: String, query: [(String, String)], body: Data?) throws -> URLRequest {
        let wire = Self.wirePath(path, query)
        guard let url = URL(string: baseURL.absoluteString.trimmingSuffix("/") + wire) else { throw HubError.invalidURL }
        var req = URLRequest(url: url)
        req.httpMethod = method
        let bulkRead = method == "GET" && (path == "/tasks" || path == "/session/chat")
        let chatPublish = method == "POST" && path == "/session/chat"
        req.timeoutInterval = bulkRead || chatPublish ? 60 : 20
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "content-type")
        }
        let signed = try signer.sign(method: method, path: wire, body: body)
        for (k, v) in signed.dictionary { req.setValue(v, forHTTPHeaderField: k) }
        return req
    }

    private func perform(method: String, path: String, query: [(String, String)], body: Data?, op: String?) async throws -> (Data, URLResponse) {
        let req = try makeRequest(method: method, path: path, query: query, body: body)
        let data: Data, response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch let e as URLError {
            switch e.code {
            case .timedOut: throw HubError.timeout(op: op)
            case .cancelled: throw CancellationError()
            default: throw HubError.offline(op: op)
            }
        }
        guard let http = response as? HTTPURLResponse else { throw HubError.offline(op: op) }
        let message = Self.errorMessage(data)
        switch http.statusCode {
        case 200..<300: return (data, response)
        case 400: throw HubError.badRequest(message)
        case 401: throw HubError.unauthorized(message)
        case 403: throw HubError.forbidden(message)
        case 404: throw HubError.notFound(message)
        case 409: throw HubError.conflict(message)
        case 429: throw HubError.rateLimited(retryAfter: Self.retryAfter(http.value(forHTTPHeaderField: "retry-after")))
        default: throw HubError.server(code: http.statusCode, message: message)
        }
    }

    /// Retry-After as seconds, from either form the header allows; 30 s when it is absent or unreadable.
    static func retryAfter(_ header: String?, now: Date = Date()) -> TimeInterval {
        guard let raw = header?.trimmingCharacters(in: .whitespaces), !raw.isEmpty else { return 30 }
        if let seconds = TimeInterval(raw), seconds.isFinite { return max(1, seconds) }
        if let date = parseHTTPDate(raw) { return max(1, date.timeIntervalSince(now)) }
        return 30
    }

    private func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
        do { return try JSONDecoder().decode(type, from: data) }
        catch { throw HubError.decoding(String(describing: error)) }
    }

    static func errorMessage(_ data: Data) -> String {
        (try? JSONDecoder().decode(JSONValue.self, from: data))?["error"]?.stringValue ?? ""
    }

    static func parseHTTPDate(_ s: String) -> Date? {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return f.date(from: s)
    }
}

public extension HubServing {
    func changeSessionControl(project: String, session: String, dial: SessionControlDial, value: String) async throws -> PromptStatus {
        throw HubError.server(code: 501, message: "Session controls unavailable")
    }

    func machinesHealth() async throws -> [MachineHealth] {
        throw HubError.server(code: 501, message: "Machine health unavailable")
    }
    func resolveNotification(ref: String) async throws -> NotificationTarget {
        throw HubError.server(code: 501, message: "Notification resolution unavailable")
    }
    func registerLiveActivity(activityId: String, pushToken: String) async throws {
        throw HubError.server(code: 501, message: "Live Activity registration unavailable")
    }
    func unregisterLiveActivity(activityId: String, pushToken: String) async throws {
        throw HubError.server(code: 501, message: "Live Activity unregistration unavailable")
    }
    func registerDevice(apnsToken: String, environment: String, bundleId: String,
                        name: String, mutedProjects: Set<String>, previewMode: String) async throws {
        throw HubError.server(code: 501, message: "Private push registration unavailable")
    }

    func startProject(project: String, machine: String, permissions: ProjectPermissions,
                      brief: String?, source: String?, adopt: Bool) async throws -> CrewCommandStatus {
        throw HubError.server(code: 501, message: "project start is not implemented by this hub stub")
    }

    func createCard(project: String, title: String, drill: String, assignee: String?, difficulty: String?, note: String?) async throws -> Card {
        throw HubError.server(code: 501, message: "card creation is not implemented by this hub stub")
    }

    func sendPrompt(project: String, session: String, text: String, attachments: [PromptAttachment]) async throws -> PromptStatus {
        throw HubError.badRequest("This client cannot send to a specific session.")
    }

    /// Text-only prompt: every caller without photos goes through here.
    func sendPrompt(project: String, text: String) async throws -> PromptStatus {
        try await sendPrompt(project: project, text: text, attachments: [])
    }

    func sendLiveApprovalNote(project: String, text: String) async throws -> PromptStatus {
        try await sendPrompt(project: project, text: text)
    }

    func liveAll() async throws -> [LiveItem]? { nil }
    func liveList(project: String) async throws -> [LiveItem]? { nil }
    func liveItem(project: String, id: String) async throws -> LiveItem? { nil }
    func liveDone(query: String) async throws -> LiveDoneResponse? { nil }
    func liveTidyPreview() async throws -> LiveTidyPreview? { nil }
    func liveMark(project: String, id: String, mark: String) async throws -> LiveItem? { nil }
    func livePutAway(project: String, id: String, reason: LivePutAwayReason) async throws -> LiveItem? { nil }
    func liveBringBack(project: String, id: String) async throws -> LiveItem? { nil }
    func liveTidyApply(keep: [(project: String, id: String)]) async throws -> LiveTidyApplyResult? { nil }
    func liveTidyUndo(batchId: String) async throws -> LiveTidyUndoResult? { nil }
    func liveSeen(project: String, id: String, rev: Int) async throws {}
}

private extension String {
    func trimmingSuffix(_ s: String) -> String { hasSuffix(s) ? String(dropLast(s.count)) : self }
}
