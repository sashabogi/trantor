import Foundation
import HubClient
import TrantorCore

/// An in-memory hub for previews and tests. Reads return what you set; writes are recorded and
/// can be made to fail or to wait.
public final class StubHub: HubServing, @unchecked Sendable {
    private let lock = NSLock()

    private var _rosterMachines: [CrewRosterMachine]?
    private var _health: HealthInfo?
    private var _roster: [RosterSeat] = []
    private var _crewCommands: [String: CrewCommandStatus] = [:]
    private var _crewSequences: [String: [CrewCommandStatus]] = [:]
    private var _demoCrew = false
    private var _chats: [String: ChatSnapshot] = [:]
    private var _prompts: [String: PromptStatus] = [:]
    private var nextPrompt = 1
    private var _projects: [Project] = []
    private var _cards: [Card] = []
    private var _events: [HubEvent] = []
    private var _inbox: [BusMessage] = []
    private var _peers: [Peer] = []
    private var _holds: [Hold] = []
    private var _gates: [VerifyGate] = []
    private var _proposals: [Proposal] = []
    private var _balances: [BalanceEntry] = []
    private var _usage: [UsageProvider] = []
    private var _usageSeats: [UsageSeat] = []
    private var _capacityError: HubError?
    private var _machinesHealth: [MachineHealth] = []
    private var _calls: [String] = []
    private var _writeError: HubError?
    private var _readError: HubError?
    private var _batchUnsupported = false
    private var _outcome: OpOutcome?
    private var _gate: CheckedContinuation<Void, Never>?
    private var _holdWrites = false
    private var _holdReads = false
    private var _readGates: [CheckedContinuation<Void, Never>] = []

    public init() {}

    private func locked<T>(_ body: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return body() }

    public var rosterMachinesData: [CrewRosterMachine]? { get { locked { _rosterMachines } } set { locked { _rosterMachines = newValue } } }
    /// Overrides what `health()` answers when set.
    public var healthData: HealthInfo? { get { locked { _health } } set { locked { _health = newValue } } }
    public var rosterData: [RosterSeat] { get { locked { _roster } } set { locked { _roster = newValue } } }
    public var crewCommandsData: [String: CrewCommandStatus] { get { locked { _crewCommands } } set { locked { _crewCommands = newValue } } }
    public var crewStatusSequences: [String: [CrewCommandStatus]] { get { locked { _crewSequences } } set { locked { _crewSequences = newValue } } }
    public var demoCrew: Bool { get { locked { _demoCrew } } set { locked { _demoCrew = newValue } } }
    public var chatsData: [String: ChatSnapshot] { get { locked { _chats } } set { locked { _chats = newValue } } }
    public var promptsData: [String: PromptStatus] { get { locked { _prompts } } set { locked { _prompts = newValue } } }
    public var projectsData: [Project] { get { locked { _projects } } set { locked { _projects = newValue } } }
    public var cardsData: [Card] { get { locked { _cards } } set { locked { _cards = newValue } } }
    public var eventsData: [HubEvent] { get { locked { _events } } set { locked { _events = newValue } } }
    public var inboxData: [BusMessage] { get { locked { _inbox } } set { locked { _inbox = newValue } } }
    public var peersData: [Peer] { get { locked { _peers } } set { locked { _peers = newValue } } }
    public var holdsData: [Hold] { get { locked { _holds } } set { locked { _holds = newValue } } }
    public var gatesData: [VerifyGate] { get { locked { _gates } } set { locked { _gates = newValue } } }
    public var proposalsData: [Proposal] { get { locked { _proposals } } set { locked { _proposals = newValue } } }
    public var machinesHealthData: [MachineHealth] { get { locked { _machinesHealth } } set { locked { _machinesHealth = newValue } } }
    public var usageData: [UsageProvider] { get { locked { _usage } } set { locked { _usage = newValue } } }
    public var usageSeatsData: [UsageSeat] { get { locked { _usageSeats } } set { locked { _usageSeats = newValue } } }
    public var balancesData: [BalanceEntry] { get { locked { _balances } } set { locked { _balances = newValue } } }
    public var calls: [String] { locked { _calls } }
    /// Thrown by every write until cleared.
    public var writeError: HubError? { get { locked { _writeError } } set { locked { _writeError = newValue } } }
    public var readError: HubError? { get { locked { _readError } } set { locked { _readError = newValue } } }
    /// Answer the batched status read like a hub from before #15328: 404.
    public var batchUnsupported: Bool { get { locked { _batchUnsupported } } set { locked { _batchUnsupported = newValue } } }
    /// What `reconcile(op:)` answers.
    public var outcome: OpOutcome? { get { locked { _outcome } } set { locked { _outcome = newValue } } }

    /// Make writes wait until `releaseWrites()`, so a test can observe the pending state.
    public func holdWrites() { locked { _holdWrites = true } }
    public func releaseWrites() {
        let c: CheckedContinuation<Void, Never>? = locked { _holdWrites = false; let c = _gate; _gate = nil; return c }
        c?.resume()
    }

    /// Make reads wait until `releaseReads()`, so a test can observe a poll in flight.
    public func holdReads() { locked { _holdReads = true } }
    public func releaseReads() {
        let waiting: [CheckedContinuation<Void, Never>] = locked { _holdReads = false; let w = _readGates; _readGates = []; return w }
        waiting.forEach { $0.resume() }
    }
    /// Reads waiting on `releaseReads()`.
    public var heldReads: Int { locked { _readGates.count } }

    private func record(_ s: String) { locked { _calls.append(s) } }

    private func read<T>(_ name: String, _ value: @autoclosure () -> T) async throws -> T {
        record(name)
        if locked({ _holdReads }) {
            await withCheckedContinuation { c in
                let resumeNow: Bool = locked { if _holdReads { _readGates.append(c); return false } else { return true } }
                if resumeNow { c.resume() }
            }
        }
        if let e = readError { throw e }
        return value()
    }

    private func write(_ name: String) async throws {
        record(name)
        if locked({ _holdWrites }) {
            await withCheckedContinuation { c in
                let resumeNow: Bool = locked { if _holdWrites { _gate = c; return false } else { return true } }
                if resumeNow { c.resume() }
            }
        }
        if let e = writeError { throw e }
    }

    public func crewRoster() async throws -> [CrewRosterMachine] { try await read("crewRoster", rosterMachinesData ?? [CrewRosterMachine(machine: "demo-mac", updatedAt: Date().timeIntervalSince1970 * 1000, seats: rosterData)]) }
    public func crewCommand(project: String, action: CrewAction, seats: [String], from: String?, to: String?, machine: String? = nil) async throws -> CrewCommandStatus {
        try await write("crew:\(project):\(action.rawValue):\(seats):\(from ?? ""):\(to ?? "")" + (machine.map { "@\($0)" } ?? ""))
        return locked {
            let id = String(nextPrompt); nextPrompt += 1
            let receipt = CrewCommandStatus(id: id, status: "queued")
            _crewCommands[id] = receipt
            if _demoCrew {
                _crewSequences[id] = [CrewCommandStatus(id: id, status: "claimed"),
                                      CrewCommandStatus(id: id, status: "done", outcome: "done", output: "Demo: crew command completed.")]
                if action == .down || action == .swap {
                    _peers.removeAll { peer in
                        peer.project == project && peer.kind == "agent" &&
                        (action == .down ? seats.isEmpty || seats.contains(String(peer.session.split(separator: ":").first ?? "")) : peer.session == "\(from ?? ""):\(project)")
                    }
                }
                let additions = (action == .up ? seats : (action == .swap ? to.map { [$0] } ?? [] : []))
                    .map { String($0.split(separator: ":").first ?? "") }
                for seat in additions where !_peers.contains(where: { $0.session == "\(seat):\(project)" }) {
                    _peers.append(Peer(session: "\(seat):\(project)", online: true, status: "working", project: project,
                                       llm: seat, kind: "agent", lastSeen: Date().timeIntervalSince1970 * 1000))
                }
            }
            return receipt
        }
    }
    public func crewCommandStatus(id: String) async throws -> CrewCommandStatus {
        _ = try await read("crewStatus:\(id)", true)
        return locked {
            if var sequence = _crewSequences[id], !sequence.isEmpty {
                let next = sequence.removeFirst(); _crewSequences[id] = sequence; _crewCommands[id] = next
            }
            return _crewCommands[id] ?? CrewCommandStatus(id: id, status: "queued")
        }
    }

    public func chat(project: String, after: Int) async throws -> ChatSnapshot {
        var snapshot = try await read("chat:\(project):after=\(after)", chatsData[project] ?? ChatSnapshot())
        snapshot.turns = Array(snapshot.turns.filter { $0.idx > after }.sorted { $0.idx < $1.idx }.prefix(200))
        return snapshot
    }
    private var _promptSessions: [String] = []
    public var promptSessions: [String] { locked { _promptSessions } }
    public func sendPrompt(project: String, session: String, text: String, attachments: [PromptAttachment]) async throws -> PromptStatus {
        locked { _promptSessions.append(session) }
        return try await sendPrompt(project: project, text: text, attachments: attachments)
    }
    public func sendPrompt(project: String, text: String, attachments: [PromptAttachment]) async throws -> PromptStatus {
        // the attachment count only joins the call name when photos ride along, so the existing
        // "prompt:<project>:<text>" assertions stay exact
        try await write(attachments.isEmpty ? "prompt:\(project):\(text)" : "prompt:\(project):\(text):att=\(attachments.count)")
        return locked {
            let id = String(nextPrompt); nextPrompt += 1
            let status = PromptStatus(id: id, status: "queued")
            _prompts[id] = status
            return status
        }
    }
    public func answer(project: String, session: String, toolId: String, answers: [QuestionAnswer]) async throws -> PromptStatus {
        // One entry renders like the old single-question call ("[0, 1]:custom"), extra entries
        // follow after "|", so single-question assertions stay exact.
        let rendered = answers.map { answer in
            "[\(answer.picks.map(String.init).joined(separator: ", "))]:\(answer.other ?? "")"
        }.joined(separator: "|")
        try await write("answer:\(project):\(session):\(toolId):\(rendered)")
        return locked {
            let id = String(nextPrompt); nextPrompt += 1
            let status = PromptStatus(id: id, status: "queued")
            _prompts[id] = status
            return status
        }
    }
    public func answer(project: String, session: String, promptId: String, choice: String) async throws -> PromptStatus {
        try await write("answer:\(project):\(session):\(promptId):choice=\(choice)")
        return locked {
            let id = String(nextPrompt); nextPrompt += 1
            let status = PromptStatus(id: id, status: "queued")
            _prompts[id] = status
            return status
        }
    }
    public func cancelPrompt(id: String) async throws -> PromptStatus {
        try await write("cancelPrompt:\(id)")
        return locked {
            let status = PromptStatus(id: id, status: "cancelled", outcome: "cancelled")
            _prompts[id] = status
            return status
        }
    }
    public func promptStatus(id: String) async throws -> PromptStatus {
        try await read("promptStatus:\(id)", promptsData[id] ?? PromptStatus(id: id, status: "queued"))
    }
    public func promptStatuses(project: String, ids: [String]) async throws -> [PromptStatus] {
        let known = promptsData
        if batchUnsupported { record("promptStatuses:unsupported"); throw HubError.notFound("not found") }
        return try await read("promptStatuses:\(project):\(ids.joined(separator: ","))",
                              ids.map { known[$0] ?? PromptStatus(id: $0, status: "queued") })
    }

    public func health() async throws -> HealthInfo { try await read("health", healthData ?? HealthInfo(ok: true, authMode: "enforce", peers: 3, messages: 10)) }
    public func enroll(token: String, name: String) async throws -> EnrollResult {
        try await write("enroll")
        return EnrollResult(ok: true, name: name, scopes: [Scope(project: "*", role: "owner")])
    }
    public func projects() async throws -> [Project] { try await read("projects", projectsData) }
    public func catchup(project: String) async throws -> Catchup { throw HubError.notFound("") }
    public func tasks(project: String) async throws -> [Card] { try await read("tasks", cardsData.filter { $0.project == project || project.isEmpty }) }
    public func card(id: Int) async throws -> CardDetail {
        try await read("card", CardDetail(task: cardsData.first { $0.id == id }))
    }
    public func events(project: String?, since: Int, limit: Int) async throws -> EventsResponse {
        let rows = eventsData.filter { $0.id > since && (project == nil || $0.project == project) }
        return try await read("events", EventsResponse(events: rows, cursor: rows.last?.id ?? since, latest: eventsData.last?.id ?? 0))
    }
    public func inbox(session: String, since: Int) async throws -> InboxResponse {
        let rows = inboxData.filter { $0.id > since }
        return try await read("inbox", InboxResponse(messages: rows, cursor: rows.last?.id ?? since))
    }
    public func send(from: String, to: String, text: String, project: String?, re: Int?) async throws -> Int {
        try await write("send:\(to):re=\(re ?? 0):\(text)"); return 1
    }
    public func delivered(session: String, upTo: Int) async throws { try await write("delivered:\(upTo)") }
    public func peers() async throws -> PeersResponse { try await read("peers", PeersResponse(peers: peersData, hubVersion: "0.0.0")) }
    public func holds(status: String?) async throws -> [Hold] { try await read("holds", holdsData) }
    public func decideHold(id: Int, go: Bool) async throws { try await write("decideHold:\(id):\(go ? "go" : "nogo")") }
    public func verifyGates(project: String?) async throws -> [VerifyGate] { try await read("gates", gatesData) }
    public func resolveGate(id: Int, project: String, status: GateResolution, note: String, by: String) async throws {
        try await write("resolveGate:\(id):\(status.rawValue)")
    }
    public func proposals(status: String?) async throws -> ProposalsResponse {
        try await read("proposals", ProposalsResponse(proposals: proposalsData, pendingCount: proposalsData.count))
    }
    public func decideProposal(id: Int, approve: Bool, note: String) async throws {
        try await write("decideProposal:\(id):\(approve ? "approved" : "denied"):\(note)")
    }
    /// Set to make only the capacity read fail, as on a hub that does not offer it to this device.
    public var capacityError: HubError? { get { locked { _capacityError } } set { locked { _capacityError = newValue } } }

    public func capacity() async throws -> CapacityResponse {
        if let error = capacityError { locked { _calls.append("capacity") }; throw error }
        return try await read("capacity", CapacityResponse(ts: 1, providers: usageData, lastDay: usageSeatsData))
    }

    public func balances(machine: String?) async throws -> BalancesResponse {
        try await read("balances", BalancesResponse(ts: 1, entries: balancesData, lowCount: balancesData.filter(\.low).count))
    }
    public func machinesHealth() async throws -> [MachineHealth] { try await read("machinesHealth", machinesHealthData) }
    public func overseerStatus() async throws -> OverseerStatus { try await read("overseer", OverseerStatus(engine: true)) }
    public func moveCard(id: Int, to status: String, note: String?, drill: String?, by: String) async throws {
        try await write("move:\(id):\(status)")
    }
    public func addNote(id: Int, note: String, by: String) async throws { try await write("note:\(id)") }
    public func toggleChecklist(id: Int, index: Int, done: Bool) async throws { try await write("tick:\(id):\(index):\(done)") }
    public func registerDevice(apnsToken: String, environment: String, bundleId: String,
                               name: String, mutedProjects: Set<String>) async throws {
        try await write("registerDevice:\(apnsToken):\(environment)")
    }
    public func unregisterDevice(apnsToken: String) async throws { try await write("unregisterDevice:\(apnsToken)") }
    public func reconcile(op: String) async throws -> OpOutcome {
        record("reconcile:\(op)")
        if let o = outcome { return o }
        return try JSONDecoder().decode(OpOutcome.self, from: Data(#"{"status":"unknown"}"#.utf8))
    }
}
