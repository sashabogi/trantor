import Foundation

public struct ChatBlock: Codable, Equatable, Sendable {
    public var kind: String
    public var text: String
    public var tool: String
    public var ask: [ChatQuestion]
    public var toolID: String
    public var answer: String?

    public init(kind: String = "text", text: String = "", tool: String = "", ask: [ChatQuestion] = [], toolID: String = "", answer: String? = nil) {
        self.kind = kind; self.text = text; self.tool = tool; self.ask = ask
        self.toolID = toolID; self.answer = answer
    }
    enum CodingKeys: String, CodingKey {
        case kind, text, tool, ask, questions, answer
        case toolID = "tool_id"
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = c.lenientString(.kind); text = c.lenientString(.text); tool = c.lenientString(.tool)
        ask = c.lenientArray(ChatQuestion.self, .questions)
        if ask.isEmpty { ask = c.lenientArray(ChatQuestion.self, .ask) }
        toolID = c.lenientString(.toolID)
        answer = c.lenient(String.self, .answer)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(kind, forKey: .kind); try c.encode(text, forKey: .text)
        try c.encode(tool, forKey: .tool); try c.encode(ask, forKey: .questions)
        try c.encode(toolID, forKey: .toolID); try c.encodeIfPresent(answer, forKey: .answer)
    }
    public var isQuestion: Bool { kind == "ask" || tool == "AskUserQuestion" }
}

public struct ChatQuestion: Codable, Equatable, Sendable {
    public var question: String
    public var header: String
    public var multiSelect: Bool
    public var options: [ChatOption]
    public init(question: String, options: [ChatOption] = [], header: String = "", multiSelect: Bool = false) {
        self.question = question; self.options = options; self.header = header; self.multiSelect = multiSelect
    }
    enum CodingKeys: String, CodingKey { case question, options, header, multiSelect }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        header = c.lenientString(.header); multiSelect = c.lenientBool(.multiSelect)
        question = c.lenientString(.question); options = c.lenientArray(ChatOption.self, .options)
    }
}

public struct ChatOption: Codable, Equatable, Sendable {
    public var label: String
    public var description: String
    public init(label: String, description: String = "") { self.label = label; self.description = description }
    enum CodingKeys: String, CodingKey { case label, description }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        label = c.lenientString(.label); description = c.lenientString(.description)
    }
}

public struct ChatTurn: Codable, Equatable, Identifiable, Sendable {
    public var idx: Int
    public var role: String
    public var blocks: [ChatBlock]
    public var queued: Bool
    public var id: Int { idx }
    public var text: String { blocks.filter { $0.kind == "text" }.map(\.text).joined(separator: "\n") }

    public init(idx: Int, role: String, blocks: [ChatBlock], queued: Bool = false) {
        self.idx = idx; self.role = role; self.blocks = blocks; self.queued = queued
    }
    enum CodingKeys: String, CodingKey { case idx, role, blocks, queued }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // A missing index cannot safely replace an existing turn zero.
        guard c.contains(.idx), let idx = Int(c.lenientString(.idx)), idx >= 0 else {
            throw DecodingError.dataCorruptedError(forKey: .idx, in: c, debugDescription: "Missing turn index")
        }
        self.idx = idx; role = c.lenientString(.role)
        blocks = c.lenientArray(ChatBlock.self, .blocks); queued = c.lenientBool(.queued)
    }
}

public struct ChatContext: Codable, Equatable, Sendable {
    public var tokens: Double?
    public var window: Double?
    public var frac: Double?
    public init(tokens: Double? = nil, window: Double? = nil, frac: Double? = nil) {
        self.tokens = tokens; self.window = window; self.frac = frac
    }
    enum CodingKeys: String, CodingKey { case tokens, window, frac }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tokens = Double(c.lenientString(.tokens)); window = Double(c.lenientString(.window)); frac = Double(c.lenientString(.frac))
    }
    public var fraction: Double? {
        if let frac, frac.isFinite, frac >= 0 { return frac }
        if let tokens, let window, tokens.isFinite, window.isFinite, tokens >= 0, window > 0 { return tokens / window }
        return nil
    }
}

public struct ChatMeta: Codable, Equatable, Sendable {
    public var working: Bool
    /// The session's terminal is stopped at a prompt and takes no typed message (#15142).
    public var blocked: Bool
    public var model: String
    public var agent: String
    public var orchestratorIdentity: String { agent.isEmpty ? model : agent }
    public var context: ChatContext
    public var controls: SessionControls?
    public init(working: Bool = false, blocked: Bool = false, model: String = "", agent: String = "", context: ChatContext = .init(), controls: SessionControls? = nil) {
        self.working = working; self.blocked = blocked; self.model = model; self.agent = agent; self.context = context; self.controls = controls
    }
    enum CodingKeys: String, CodingKey { case working, blocked, model, agent, context, controls }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        working = c.lenientBool(.working); blocked = c.lenientBool(.blocked); model = c.lenientString(.model)
        agent = c.lenientString(.agent).trimmingCharacters(in: .whitespacesAndNewlines)
        context = c.lenient(ChatContext.self, .context) ?? .init()
        controls = c.lenient(SessionControls.self, .controls)
    }
}

public struct ChatPromptOption: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var label: String
    public init(id: String, label: String) { self.id = id; self.label = label }
    enum CodingKeys: String, CodingKey { case id, label }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.lenientString(.id); label = c.lenientString(.label)
    }
}

/// What a session's terminal is asking right now (#15142, #15166): a permission dialog, an MCP
/// elicitation, or a screen the Mac could only read. Options come from the Mac's hook, never
/// from the screen, so a prompt without them is shown as text and answered on the Mac.
public struct ChatPrompt: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var kind: String
    public var title: String
    public var text: String
    public var options: [ChatPromptOption]
    public var answerable: Bool
    public var since: Double
    public init(id: String, kind: String = "", title: String = "", text: String = "",
                options: [ChatPromptOption] = [], answerable: Bool = false, since: Double = 0) {
        self.id = id; self.kind = kind; self.title = title; self.text = text
        self.options = options; self.answerable = answerable; self.since = since
    }
    enum CodingKeys: String, CodingKey { case id, kind, title, text, options, answerable, since }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.lenientString(.id); kind = c.lenientString(.kind)
        title = c.lenientString(.title); text = c.lenientString(.text)
        options = c.lenientArray(ChatPromptOption.self, .options).filter { !$0.id.isEmpty }
        answerable = c.lenientBool(.answerable); since = c.lenientDouble(.since)
    }
    /// Buttons are offered only when the Mac says the prompt can be answered remotely and named
    /// at least one option.
    public var canAnswer: Bool { answerable && !options.isEmpty }
}

public struct ChatSnapshot: Codable, Equatable, Sendable {
    public var session: String
    public var total: Int
    public var turns: [ChatTurn]
    public var meta: ChatMeta
    /// Absent on hubs older than #15142, and null whenever nothing is pending.
    public var prompt: ChatPrompt?
    public var updatedAt: Double
    public var host: String
    public init(session: String = "", total: Int = 0, turns: [ChatTurn] = [], meta: ChatMeta = .init(),
                prompt: ChatPrompt? = nil, updatedAt: Double = 0, host: String = "") {
        self.session = session; self.total = total; self.turns = turns; self.meta = meta
        self.prompt = prompt; self.updatedAt = updatedAt; self.host = host
    }
    enum CodingKeys: String, CodingKey { case session, total, turns, meta, prompt, updatedAt, host }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        session = c.lenientString(.session); total = c.lenientInt(.total)
        turns = c.lenientArray(ChatTurn.self, .turns); meta = c.lenient(ChatMeta.self, .meta) ?? .init()
        updatedAt = c.lenientDouble(.updatedAt); host = c.lenientString(.host)
        prompt = c.lenient(ChatPrompt.self, .prompt).flatMap { $0.id.isEmpty ? nil : $0 }
    }
}

public struct PromptStatus: Codable, Equatable, Sendable {
    public var id: String
    public var status: String
    public var outcome: String
    public var error: String
    /// A held message reports status "queued" so older builds do not paint it as a failure;
    /// `held` is what tells it apart (#15142).
    public var held: Bool
    public var heldReason: String
    public init(id: String = "", status: String = "", outcome: String = "", error: String = "",
                held: Bool = false, heldReason: String = "") {
        self.id = id; self.status = status; self.outcome = outcome; self.error = error
        self.held = held; self.heldReason = heldReason
    }
    enum CodingKeys: String, CodingKey { case id, status, outcome, error, held, heldReason }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.lenientString(.id); status = c.lenientString(.status)
        outcome = c.lenientString(.outcome); error = c.lenientString(.error)
        held = c.lenientBool(.held); heldReason = c.lenientString(.heldReason)
    }
    public var failureReason: String {
        if !error.isEmpty { return error }
        switch outcome {
        case "stale": return "That question was already answered or replaced."
        case "blocked": return "The session is waiting for a response on the Mac."
        case "not_ready": return "The session is not ready. Open it on the Mac."
        case "stalled": return "The session stopped responding. Check it on the Mac."
        case "no_agent": return "No agent is running for this project."
        default: return status == "expired" ? "No Mac is relaying this project. Is the Trantor app open?" : "The prompt could not be delivered."
        }
    }
}

public struct ChatSignal: Equatable, Sendable {
    public var project: String
    public var promptID: String?
    public init(project: String, promptID: String? = nil) { self.project = project; self.promptID = promptID }
}
