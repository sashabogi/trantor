// trantor desktop: THE CLIENT CONTRACT. Every view imports this; nothing else talks to a hub.
// The hub runs RELAY_AUTH=enforce (four headers: pubkey/sig/ts/nonce), so EventSource cannot
// authenticate here; SSE is parsed from a streaming fetch instead. Signing and transport run in
// Rust (key in ~/.agent-bus/keys/*.json) since macOS ATS blocks cleartext HTTP from the webview.
import { describeTransportFailure } from "./transport-errors";
import { publishTrantorCliCompatibility } from "./trantorCliCompatibility";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
type HubRequest = (args: { base: string; method: string; path: string; body: string | null }) => Promise<{ status: number; body: string }>;

export type SwitchCapacityProvider = {
  provider: string; machine: string; ageMs: number | null; ok: boolean;
  kind?: string; error?: string | null; via?: string | null; low?: boolean;
  remaining?: number | null; remainingPct?: number | null; currency?: string | null;
  unlimited?: boolean; resetTime?: number | null;
  windows?: { name: string; usedPct?: number | null; resetsAt?: number | null;
    locked?: string | boolean | null; scoped?: boolean; stale?: boolean; ageMs?: number | null }[];
};
export type SwitchCapacityReport = { ts: number; budgets: { providers: SwitchCapacityProvider[] } };

export type CaptureOrigin = {
  recorded_by?: { name: string; email?: string };
  machine?: string;
  /** The signer who posted the row or card. On sub-agent cards this joins the spawning session. */
  by?: string;
};
export type IntakeTicket = CaptureOrigin & { intake_id: number; session: { id: string; title: string }; title: string; ts: number };
export type IntakeResult = {
  project: string; started: boolean; approval: "ask" | "auto"; errors: string[];
  tickets: { intake_id: number; card: number; needs_approval: boolean }[];
};

export type Card = CaptureOrigin & {
  needsApproval?: boolean;
  history?: { from: string; to: string; ts: number; by?: string }[];
  id: number; project: string; title: string; status: string;
  assignee?: string; source?: string; difficulty?: string; model?: string;
  /** The SIGNED identity that actually moved the card into doing/testing/done — evidence, where
   *  `assignee` is only intent. A card filed by the orchestrator and built by a seat wears the
   *  seat's face because of this field. */
  workedBy?: string;
  drill?: string;
  deps?: number[];
  phase?: string; costUsd?: number; created?: number; updated?: number;
  /** Creation stamp as the hub serves it — tasks are born `ts === updated`, and the CARDLOG boot
   * backfill fills it for cards minted before it existed. The tile age badge reads `updated || ts`. */
  ts?: number;
  /** The card's STORY (CARDLOG contract): notes attached on /task + /task/update, capped 40
   * entries × 2000 chars hub-side, chronological oldest→newest. The drawer's primary block. */
  log?: { ts: number; by: string; text: string }[];
  /** Present on fields=slim rows; text stays available only on a full card. */
  logCount?: number;
  /** the narrative line ("assigned — did"), written by the cheap summarizer */
  summary?: string;
  /** #5624: acceptance items — checked/total is the one honest denominator for a progress bar.
   * Absent or empty = no checklist, and the UI renders nothing (never fabricate progress). */
  checklist?: { text: string; done: boolean }[];
  /** Compact acceptance progress retained by fields=slim for board tiles. */
  checklistCount?: number;
  checklistDone?: number;
  /** The spawning session as Claude Code names it: a session UUID, NOT a bus session id. This is
   * the join key for nesting: it matches the `cc` of the focus card for that same Claude session. */
  parent?: string;
  /** FOCUS CARDS ONLY (source "session"): the Claude Code session UUID this card belongs to.
   * `assignee` is a bus id and is per host+project, so it cannot tell two Claude sessions in one
   * project apart; `cc` can, and it is what a sub-agent's `parent` joins to. Absent on cards
   * written by a client older than 0.17.70. */
  cc?: string;
  /** FOCUS CARDS: the git card whose commit closed this focus. */
  commitCard?: number;
  /** GIT CARDS: the focus card this commit closed. The pair links both ways, so the drawer can
   * walk from a commit to the session's work and back. */
  focusCard?: number;
  /** Sub-agent kind ("Explore", "general-purpose", …) — set by hooks/subagent-cost.mjs. */
  agentType?: string;
  /** Rolling count: the hub collapses repeat sub-agent runs into ONE card rather than minting dupes. */
  count?: number;
};

export type WorktreeFile = { path: string; status: string; added: number | null; removed: number | null };
export type WorktreeStatus = {
  seat: string; project: string; machine: string; branch: string | null; head: string;
  ahead: number | null; fileCount: number; files: WorktreeFile[]; observedAt: number; sequence: number;
};

// Event payloads are heterogeneous by `type` — the fields below are named per the actual event
// kinds that carry them, instead of an open `[k: string]: unknown` index that gave every consumer
// license to read anything and cast its way there. Add a field here (not a cast at the call site)
// the next time a new event kind needs one.
export type HubEvent = {
  id?: number; ts: number; type: string; project?: string;
  by?: string; taskId?: number; activityText?: string;
  source?: string; needsApproval?: boolean;
  started?: boolean; tickets?: { intake_id: number; card: number }[];
  /** message events */
  msgId?: number; text?: string; toSession?: string;
  /** card events: created / moved / updated */
  from?: string; to?: string; status?: string; title?: string;
  /** file.claim / file.conflict / file.read */
  file?: string; with?: string[];
  /** file.read: the seat worktree the read file lives under ("" = the project scope) */
  seat?: string;
  /** overseer.warn / verify.gate.* roll-up fields */
  kind?: string; detail?: string; claim?: string; narration?: string; files?: string[];
  /** proposal.filed */
  scope?: string;
  /** verify.gate.opened */
  reason?: string;
  /** overseer.warn / verify.gate.opened can carry the agents involved in the condition */
  sessions?: string[];
};

/** A structured "must verify before shipping" claim held by the hub (GET /verify-gates). */
export type VerifyGate = {
  id: number; project: string; claim: string; why?: string; howToVerify?: string;
  status: "open" | "verified" | "failed" | "waived"; by?: string; ts: number;
  stale?: { reason: string } | null;
};

export type Message = {
  id: number; ts: number; from: string; to: string;
  project?: string; text: string; refs?: number[];
  /** The sender's message kind (ask, alert, status, delivery…); absent on plain sends. */
  kind?: string;
  re?: number;
  options?: string[];
  inboxQuestion?: { state: "open" | "resolved" | "stale" | "excluded"; reason?: string };
};

export type Peer = {
  session: string; project?: string; status?: string;
  lastSeen?: number; online?: boolean; hookVersion?: string;
  llm?: string; model?: string; machine?: string;
  /** What the session IS (#6068): "agent" for a crew seat, "tool" for the CLI's brief-poster.
   *  Empty/absent on old hubs — absence must never evict a real seat. */
  kind?: string;
};

type OverseerWarning = {
  project: string; kind: string; sessions: string[]; files: string[]; detail: string;
  /** When this episode STARTED — a standing condition is reported once and dated, not re-fired. */
  since?: number;
};
export type FileHold = {
  id: number; project: string; file: string; session: string; other: string;
  status: "pending" | "go" | "nogo"; ts: number;
};

/** An agent-proposed permission, decided by the human. */
export type Proposal = {
  id: number; session: string; project: string;
  /** The BOUND — all three are mandatory hub-side; an unbounded proposal never becomes a row. */
  scope: string; condition: string; exclusions: string;
  status: "pending" | "approved" | "denied" | "withdrawn";
  ts: number; decidedTs?: number; decidedBy?: string; note?: string;
};

export type OverseerStatus = {
  engine: boolean; lastTickTs: number; tickMs: number; clearMs: number; dutySession: string;
  watching: { sessions: number; projects: number; claims: number; links: number };
  autonomy: Record<string, number>;
  links: { projects: string[]; reason: string }[];
  warnings: OverseerWarning[];
  standing: number;
};

export type DutyHealth = {
  configured: boolean;
  online: boolean;
  lastSeenMs: number;
  darkSinceMs: number;
  queuedEscalations: number;
};

type TelemetryHealth = { lastRowTs: number | null; rows24h: number };

export type HubHealth = {
  ok: boolean;
  authMode: string;
  peers: number;
  messages: number;
  streams: number;
  /** v1.4: the public front door (Tailscale Funnel). Absent or empty when the hub has none. */
  publicUrl?: string;
  telemetry?: TelemetryHealth;
  duty?: DutyHealth;
};

export type TurnRow = {
  id: string; v: 1; ts: number; persona: string; agent: string; project: string; machine: string;
  turn: number; trigger: string; card: number; model: string; duration_ms: number;
  tokens: number | null; usage?: Record<string, number>;
  exit: number | null; effExit: number | null; outcome: string; verdict: string;
  cut?: boolean; stalled?: boolean; authFailed?: boolean; emptyOutput?: boolean; emptyTurn?: boolean;
  cutSignal?: string; extensions?: number; boxMs?: number; containers?: string[];
};

// #14256: phase cards arrive in two groups, both of which contribute to progress.
export type PhaseCard = Pick<Card, "id" | "title" | "status" | "ts" | "updated">;
export type ProjectPhase = { key: string; goal: string; crew: PhaseCard[]; orchestrators: PhaseCard[] };
export type ProjectPhases = { brief: string; phases: ProjectPhase[] };

/** POST /invite's answer: the token plus the scopes the hub actually stored (it may fold a role it does not know down to read). */
export type ReviewAction = "approve" | "reject" | "ask";
export type ReviewHunk = {
  id: string; path: string;
  /** Added, removed and context lines only: no @@ header, so no line numbers. */
  body: string;
  decision: { action: ReviewAction; by: string; at: number; note?: string; question?: string } | null;
};
export type SeatReview = {
  project: string; seat: string; tip: string; base: string; hunks: ReviewHunk[];
  pendingCount: number; approvedTip: string | null; reapprove: boolean;
};
// #17851: GET and PUT /projects/:p/checks.
export type SeatChecks = {
  on: boolean; by: string; at: number;
  counts: { rounds: number; firstGreen: number; fixed: number; gaveUp: number; notSeat: number };
};
// #14730: GET /projects/:p/git-policy (lib/git-guard.mjs gitPolicy()): the mode, its overrides and the effective rules.
export type GitLandingRule = "auto" | "review" | "click";
export type GitPolicy = {
  mode: "orchestrator" | "mixed" | "developer"; revision: number;
  effective: { land: GitLandingRule; integrate: GitLandingRule; push: "autonomy" | "click" };
};
export type ReviewDecisionInput = {
  project: string; seat: string; tip: string; id: string; decision: ReviewAction;
  card?: number; note?: string; question?: string;
};

export type PairInviteResponse = {
  ok: boolean;
  token: string;
  scopes: { project: string; role: string }[];
  expiresAt: number;
};

// #14680: the body of GET /dispatcher/pacing, one entry per account (lib/dispatcher/forecast.mjs shapes).
/** forecast.mjs pacingHysteresis().state */
export type PacingState = {
  status: "ok" | "alert"; consecutiveRunsOut: number; consecutiveSafe: number;
  alertedAtMs: number | null; clearedAtMs: number | null;
};
/** forecast.mjs forecastToReset() */
export type ForecastSample =
  | { valid: true; hoursToReset: number; projectedSpendMicros: number; projectedRemainingMicros: number; runsOutBeforeReset: boolean; headroomPpm: number | null }
  | { valid: false; reason: string };
/** forecast.mjs lowBalanceWarning(): the hub keeps the day's last warning beside its dedupe state. */
export type LowBalance = {
  warning: { day: string; dailyLimitMicros: number; spentTodayMicros: number; cashMicros: number; usedPpm: number; action: "top-up" } | null;
  state: { day: string; warned: boolean; triggerActive: boolean };
};
/** forecast.mjs weeklyProposal(), the fields this surface shows. */
export type WeeklyProposal = {
  id: string; accountId: string; week: string; policyVersion: string; evidenceHash: string;
  kind: "proposal" | "pause_or_top_up" | "insufficiency";
  status: "insufficient" | "pending" | "accepted" | "rejected" | "superseded";
  currentLimitMicros: number | null; proposedLimitMicros: number | null; missingDays: string[];
  projectedRunwayDays: number | null;
};
export type PacingAccount = {
  accountId: string; provider: string; resetsAtMs: number | null;
  pacing: PacingState; forecast: ForecastSample | null; lowBalance: LowBalance | null; proposal: WeeklyProposal | null;
};
export type PacingReport = { asOfMs: number; accounts: PacingAccount[] };

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type GitPolicyOverrides = Partial<Record<"orchestrator" | "mixed" | "developer", {
  land?: "auto" | "review" | "click";
  integrate?: "auto" | "review" | "click";
  push?: "autonomy" | "click";
}>>;

export type CaptureMode = "ask" | "auto" | "roster";

export class HubClient {
  private taskSnapshots = new Map<string, { rev?: string; tasks: Card[] }>();
  private taskReads = new Map<string, Promise<Card[]>>();
  constructor(readonly baseUrl: string, private readonly transport: HubRequest = args => invoke("hub_request", args)) {}

  /** path MUST include the query string: it is part of what gets signed. */
  // Goes through RUST, not fetch(): macOS App Transport Security blocks cleartext HTTP from the
  // webview. Routing via Rust also keeps the key and signature out of JS entirely. P is inferred
  // per call site since this is the shared transport for every endpoint's own typed body.
  private async request<T, P = never>(method: string, path: string, payload?: P): Promise<T> {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    let res: { status: number; body: string };
    try {
      res = await this.transport({
        base: this.baseUrl, method, path, body: body ?? null,
      });
    } catch (e) {
      // The operator gets the translation; the console keeps the original, so translating a failure
      // never costs us the string a bug report needs.
      const raw = String(e);
      console.warn(`[trantor] hub transport failure on ${method} ${path}:`, raw);
      throw new HubTransportError(describeTransportFailure(raw, this.baseUrl), raw);
    }
    if (res.status === 401) throw new HubAuthError(`not enrolled on ${this.baseUrl}`);
    if (res.status >= 400) {
      let detail = "";
      try {
        const parsed = JSON.parse(res.body);
        if (parsed.error) detail = `: ${String(parsed.error)}`;
      } catch { detail = ""; }
      throw new Error(`${method} ${path} → ${res.status}${detail}`);
    }
    // The return type carries the contract; JSON.parse's `any` result flows into it without a
    // cast the same way it already does for doctor()/cardCode() below.
    return JSON.parse(res.body);
  }

  intake() {
    return this.request<{ tickets: IntakeTicket[] }>("GET", "/intake").then(r => r.tickets);
  }
  fileIntake(start: boolean, project: string, ids: number[]) {
    return invoke<IntakeResult>("capture_intake", { base: this.baseUrl, start, project, ids });
  }
  approveCapture(id: number) {
    return this.request<{ project: string; card: number; already?: boolean }, { id: number }>("POST", "/capture/approve", { id });
  }
  tasks(project?: string) {
    const key = project ?? "";
    const pending = this.taskReads.get(key);
    if (pending) return pending;
    const cached = this.taskSnapshots.get(key);
    const q = new URLSearchParams();
    if (project) q.set("project", project);
    q.set("fields", "slim");
    if (cached?.rev) q.set("since", cached.rev);
    const read = this.request<{ tasks?: Card[]; rev?: string; unchanged?: boolean }>("GET", `/tasks?${q.toString()}`)
      .then(reply => {
        if (reply.unchanged) {
          if (cached && reply.rev === cached.rev) return cached.tasks;
          this.taskSnapshots.delete(key);
          throw new Error("Board revision has no matching snapshot");
        }
        const tasks = reply.tasks ?? [];
        this.taskSnapshots.set(key, { rev: reply.rev, tasks });
        return tasks;
      }).finally(() => { this.taskReads.delete(key); });
    this.taskReads.set(key, read);
    return read;
  }
  peers()   { return this.request<{ peers: Peer[] }>("GET", "/peers").then(r => r.peers ?? []); }
  phases(project: string) {
    return this.request<ProjectPhases>("GET", `/phases?${new URLSearchParams({ project })}`);
  }
  capacity() { return this.request<SwitchCapacityReport>("GET", "/capacity"); }
  health() { return this.request<HubHealth>("GET", "/health"); }
  events(opts: { project?: string; type?: string; since?: number; limit?: number; audience?: "person" } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) if (v !== undefined) q.set(k, String(v));
    const s = q.toString();
    return this.request<{ events: HubEvent[]; cursor?: number; latest?: number }>("GET", `/events${s ? "?" + s : ""}`);
  }
  /** The hub's verification gates; open ones unless `all`. */
  verifyGates(opts: { project?: string; all?: boolean } = {}) {
    const q = new URLSearchParams();
    if (opts.project) q.set("project", opts.project);
    if (opts.all) q.set("all", "1");
    const s = q.toString();
    return this.request<{ gates: VerifyGate[] }>("GET", `/verify-gates${s ? "?" + s : ""}`);
  }
  /** #14680: the dispatcher's pacing forecast for the accounts a project can spend. */
  dispatcherPacing(project: string) {
    return this.request<PacingReport>("GET", `/dispatcher/pacing?${new URLSearchParams({ project }).toString()}`);
  }
  worktreeStatuses(project: string) {
    const q = new URLSearchParams({ project });
    return this.request<{ statuses: WorktreeStatus[] }>("GET", `/worktree-status?${q.toString()}`).then(r => r.statuses ?? []);
  }
  /** A move may carry a card-log note (the hub appends it, capped at 40 per card) — Drill Mode
   *  (#6800) cites its screenshot there; the board's own drag/drop moves stay silent. */
  moveCard(id: number, status: string, note?: string) {
    return this.request("POST", "/task/update", note === undefined ? { id, status } : { id, status, note });
  }
  addCard(input: { project: string; title: string; drill: string; note?: string; assignee?: string; difficulty?: string }) {
    return this.request<{ task: Card }, typeof input>("POST", "/task", input).then(r => r.task);
  }

  /** #5624: tick one acceptance item; returns the updated card. Index-addressed — the hub 400s a
   *  stale index instead of silently toggling the wrong item. */
  checklistToggle(id: number, index: number, done: boolean) {
    return this.request<{ ok: boolean; task: Card }, { id: number; index: number; done: boolean }>(
      "POST", "/task/checklist-toggle", { id, index, done }).then(r => r.task);
  }

  /**
   * One card's FULL story: the card, its status events, and the bus messages that reference it
   * (#<id>) — the agent's own reports of what it did and why. Backs the detail drawer.
   */
  card(id: number) {
    return this.request<{ task: Card | null; events: HubEvent[]; messages: Message[] }>("GET", `/card?id=${id}`);
  }

  /**
   * Scrooge ledger (real spend) and card costs. NOTIONAL plan-covered work stays separate from
   * REAL spend so summing them never implies we paid for plan-covered tokens.
   */
  economics() { return this.request<Economics>("GET", "/economics"); }

  /** The self-learning loop: relay lessons, per-agent reliability, per-model economics + guardrails. */
  learning() { return this.request<Learning>("GET", "/learning"); }

  turns(opts: { project?: string; agent?: string; since?: number; until?: number; limit?: number } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) if (v !== undefined) q.set(k, String(v));
    const s = q.toString();
    return this.request<{ rows: TurnRow[] }>("GET", `/telemetry/turns${s ? "?" + s : ""}`).then(r => r.rows ?? []);
  }

  /** Cross-session batons: who handed off what, where, and why. */
  handoffs(project?: string) {
    const q = project ? `?project=${encodeURIComponent(project)}` : "";
    return this.request<{ handoffs: Handoff[] }>("GET", `/handoffs${q}`).then(r => r.handoffs ?? []);
  }

  /** Live file claims — which session is touching which file, right now. */
  claims(project?: string) {
    const q = project ? `?project=${encodeURIComponent(project)}` : "";
    return this.request<{ claims: FileClaim[] }>("GET", `/claims${q}`).then(r => r.claims ?? []);
  }

  /** The human-opened-file signal (CodeGraph blueprint §4.3): POST /read, throttled hub-side to one
   *  event per claim window. The session is ALWAYS the app's own identity, never a seat's — if it
   *  cannot resolve, nothing is posted. A failed report must never break opening a file. */
  async read(project: string, file: string, seat?: string): Promise<void> {
    const session = await this.me().catch(() => "");
    if (!session) return;
    await this.request("POST", "/read", { project, file, seat, session }).catch(() => {});
  }

  /** The autonomy ladder (PRD §6): levels per project + declared codependency links. */
  policy() {
    return this.request<{ autonomy: Record<string, number>; links: { projects: string[]; reason: string }[];
      capture?: Record<string, CaptureMode>; captureLocked?: string[] }>("GET", "/policy");
  }
  /** #17662: whether a project's new Capture tickets wait for the operator. */
  setCaptureMode(project: string, mode: CaptureMode) {
    return this.request("POST", "/policy", { capture: { [project]: mode } });
  }
  /** #14731: the complete revisioned write required by the hub's git-policy schema; reads use gitPolicy() below. */
  gitPolicyPut(project: string, patch: { mode: "orchestrator" | "mixed" | "developer"; overrides: GitPolicyOverrides; revision: number }) {
    return this.request<JsonValue, typeof patch>("PUT", `/projects/${encodeURIComponent(project)}/git-policy`, patch);
  }
  /** #17851: whether a finished card's check runs by itself on this project. Only a project owner may write. */
  seatChecks(project: string) {
    return this.request<SeatChecks>("GET", `/projects/${encodeURIComponent(project)}/checks`);
  }
  seatChecksPut(project: string, on: boolean) {
    return this.request<SeatChecks, { on: boolean }>("PUT", `/projects/${encodeURIComponent(project)}/checks`, { on });
  }
  /** The overseer's own heartbeat + live watch state — quiet must be distinguishable from dead. */
  overseerStatus() {
    return this.request<OverseerStatus>("GET", "/overseer/status");
  }
  setAutonomy(project: string, level: number) {
    return this.request("POST", "/policy", { autonomy: { [project]: level } });
  }
  holds() {
    return this.request<{ holds: FileHold[] }>("GET", "/holds?status=pending");
  }
  decideHold(hold: FileHold, status: "go" | "nogo"): Promise<{ ok: boolean }> {
    return this.request("POST", "/hold/decide", { id: hold.id, project: hold.project, status });
  }

  proposals(opts: { project?: string; status?: string } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) if (v !== undefined) q.set(k, String(v));
    const s = q.toString();
    return this.request<{ proposals: Proposal[]; pendingCount: number }>("GET", `/proposals${s ? "?" + s : ""}`);
  }
  /** THE human act in the governance loop — owner-signed via hub_request; nothing auto-approves. */
  decideProposal(id: number, status: "approved" | "denied", note?: string): Promise<{ ok: boolean; proposal: Proposal }> {
    return this.request("POST", "/proposal/decide", { id, status, note });
  }

  /**
   * #12115 — the phone-pairing invite, owner-signed like every other write. The hub ECHOES the
   * scopes it stored (an older hub folds an unknown role down to read), so callers check scopes[0].role.
   */
  pairInvite(role: "approver" | "owner" = "approver") {
    return this.request<PairInviteResponse, { scopes: { project: string; role: string }[]; ttlSec: number; kind: string }>(
      "POST", "/invite", { scopes: [{ project: "*", role }], ttlSec: 600, kind: "human" });
  }

  /**
   * Provider balances/quotas/subscriptions. A hub keeps one snapshot per machine, so pass this
   * Mac's machine id to read its own; without it the hub answers with the latest push from anyone.
   */
  balances(machine?: string) {
    const q = machine ? `?machine=${encodeURIComponent(machine)}` : "";
    return this.request<BalancesReport>("GET", `/balances${q}`);
  }

  /** #13920 — live CPU/memory per seat-hosting machine that opted into the health heartbeat. */
  machinesHealth() {
    return this.request<MachinesHealthReport>("GET", "/machines/health");
  }

  /**
   * Messages addressed to `session`. peek=1 reads without advancing the delivery ledger: the app
   * is a viewer, and marking delivered on a glance would hide the message from the session's hooks.
   */
  inbox(session: string, since = 0) {
    const q = `?session=${encodeURIComponent(session)}&since=${since}&peek=1`;
    return this.request<{ messages: Message[]; cursor: number }>("GET", `/inbox${q}`);
  }
  /**
   * Tells the hub this endpoint has read up to `upTo`. A human endpoint has no delivery hooks of
   * its own, so without this explicit ack its watermark never advances. Monotonic, hub-side.
   */
  async delivered(upTo: number): Promise<void> {
    if (!Number.isSafeInteger(upTo) || upTo <= 0) return;
    await this.request("POST", "/delivered", { session: await this.me(), upTo }).catch(() => {});
  }

  /** The name we SIGN as, fetched once from Rust. */
  private meCache = "";
  private async me(): Promise<string> {
    if (!this.meCache) this.meCache = await invoke<string>("identity_name", { base: this.baseUrl });
    return this.meCache;
  }

  /** #14621 per-hunk review. Null when no snapshot has been published. */
  async review(project: string, seat: string): Promise<SeatReview | null> {
    try {
      return await this.request<SeatReview>("GET", `/review?${new URLSearchParams({ project, seat })}`);
    } catch (e) {
      if (e instanceof Error && / → 404/.test(e.message)) return null;
      throw e;
    }
  }
  /** #14730: the project's git policy; the sidebar's Land asks it before merging a seat. */
  gitPolicy(project: string) {
    return this.request<GitPolicy>("GET", `/projects/${encodeURIComponent(project)}/git-policy`);
  }
  /** One decision at the review's tip. Reject needs `note`, Ask needs `question`, both need `card`. */
  reviewDecision(input: ReviewDecisionInput) {
    return this.request<SeatReview, ReviewDecisionInput>("POST", "/review/decision", input);
  }

  /**
   * The hub requires `from` and rejects unless it matches the request signer:
   *   if (!b.from || !text.trim()) return 400 "from and non-empty text required"
   */
  async send(to: string, text: string, project?: string, re?: number, wake?: false): Promise<{ ok: boolean; id: number }> {
    return this.request("POST", "/send", { from: await this.me(), to, text, project, re, ...(wake === false && { wake }) });
  }

  private stream(onData: (data: string) => void, onOpen?: () => void) {
    let unlisten: (() => void) | undefined;
    let stopped = false;
    void (async () => {
      const off = await listen<string>("hub-event", ev => { if (!stopped) onData(ev.payload); });
      if (stopped) { off(); return; }
      unlisten = off;
      await invoke("start_stream", { base: this.baseUrl });
      if (!stopped) onOpen?.(); // connected, even when no event has arrived yet
    })();
    return () => { stopped = true; unlisten?.(); };
  }

  /**
   * Live event stream, fed by RUST (see identity.rs::stream). EventSource cannot send our auth
   * headers, so frame parsing, reconnect, backoff, and `since` resume all live in Rust now.
   */
  streamEvents(onEvent: (e: HubEvent) => void, onOpen?: () => void) {
    return this.stream(data => {
      // onEvent expects a HubEvent; JSON.parse's `any` flows into that parameter with no cast.
      try { onEvent(JSON.parse(data)); } catch { /* a bad frame must not kill the feed */ }
    }, onOpen);
  }

  streamWorktreeStatuses(project: string, onStatus: (status: WorktreeStatus) => void) {
    return this.stream(data => {
      try {
        const event = JSON.parse(data);
        if (event.type === "worktree-status" && event.project === project) onStatus(event.status);
      } catch { /* a bad frame must not kill the feed */ }
    });
  }
}

export function dutyStart(): Promise<string> {
  return invoke<string>("duty_start");
}

export function dutyStop(): Promise<string> {
  return invoke<string>("duty_stop");
}

export function dutyLogPath(): Promise<string> {
  return invoke<string>("duty_log_path");
}

export function policySet(project: string, level: number): Promise<string> {
  return invoke<string>("policy_set_level", { project, level });
}

export function policyLink(projects: string[], reason: string): Promise<string> {
  return invoke<string>("policy_link_projects", { projects, reason });
}

export function policyUnlink(projects: string[]): Promise<string> {
  return invoke<string>("policy_unlink_projects", { projects });
}

type EconWindow = {
  calls: number; tokens_in: number; tokens_out: number;
  cost_usd: number; opus_equiv_usd: number; saved_usd: number;
};
export type Economics = {
  windows?: Record<string, EconWindow>;
  costKinds?: Record<string, Record<string, { count: number; usd: number | null }>>;
  notionalByProject?: Record<string, number>;
};

export type LessonRec = { text: string; scope: string; by: string; project?: string; ts: number };
export type LearningAgent = {
  agent: string; turns: number; failures: number; failRate: number;
  models: string[]; lastFailure?: { ts: number; exit: number; project: string } | null;
};
export type LearningModel = { model: string; guardrailCount: number; calls: number; cost_usd: number; saved_usd: number };
export type Learning = {
  totals: { lessons: number; guardrails: number; turns: number; failures: number; failRate: number; models: number };
  lessons: { global: LessonRec[]; byAgent: Record<string, LessonRec[]>; byProject: Record<string, LessonRec[]>; projects: string[] };
  agents: LearningAgent[]; agentsByProject: Record<string, LearningAgent[]>;
  models: LearningModel[]; modelsByProject: Record<string, LearningModel[]>;
};

export type BalanceEntry = {
  provider: string; label?: string;
  kind: "prepaid" | "quota" | "subscription";
  ok: boolean; low: boolean;
  remaining?: number | null; currency?: string;
  remainingPct?: number | null; plan?: string;
  // the adapter's word on a missing number (#7413): qwen's active plan reads only the wall
  detail?: string;
};
export type BalancesReport = { ts: number; entries: BalanceEntry[]; lowCount: number; stale: boolean };

/** #13920 — one machine's latest health beat. ts is the HUB's receive time (never the sender's
 * clock), so staleness is a straight now-ts comparison against the hub's own window. */
export type MachineHealthRow = {
  machine: string;
  cpuPct: number;   // 1-min loadavg / cores, as a percent — CAN exceed 100 when overloaded
  memUsed: number;
  memTotal: number;
  ts: number;
};
export type MachinesHealthReport = { machines: MachineHealthRow[]; staleAfterMs: number };

export type Handoff = { project: string; session: string; ts: number; trigger?: string; id?: string };
type FileClaim = { project: string; file: string; session: string; ts: number; agoSec: number };

/** The hub was unreachable or the reply never arrived intact — a transport failure, not a refusal.
 * `detail` keeps the original transport string: the point is to TRANSLATE the failure, never to hide
 * it, so the raw text stays one property away for a bug report. */
class HubTransportError extends Error {
  readonly detail: string;
  constructor(message: string, detail: string) { super(message); this.detail = detail; }
}

class HubAuthError extends Error {}

/** A project resolves to exactly one hub (TDD §12.1) — the mapping comes from Rust. */
export async function hubForProject(project: string): Promise<string> {
  return invoke<string>("hub_for_project", { project });
}

export type TrantorCliCompatibility = {
  installed: string | null;
  minimum: string;
  compatible: boolean;
  reason: string | null;
};

export async function trantorCliCompatibility(): Promise<TrantorCliCompatibility> {
  const result = await invoke<TrantorCliCompatibility>("trantor_cli_compatibility");
  if (result) publishTrantorCliCompatibility(result);
  return result;
}

export type TrantorCliUpdate = {
  ok: boolean;
  output: string;
  compatibility: TrantorCliCompatibility;
};

export async function trantorCliUpdate(): Promise<TrantorCliUpdate> {
  const result = await invoke<TrantorCliUpdate>("trantor_cli_update");
  if (result?.compatibility) publishTrantorCliCompatibility(result.compatibility);
  return result;
}

export type LocalHubState = {
  state: "running" | "started" | "remote" | "no_cli" | "failed";
  detail: string | null;
  logPath: string;
};

/** Starts the machine-local hub when nothing serves it; a no-op when one answers or a remote hub is pinned. */
export async function localHubEnsure(): Promise<LocalHubState> {
  return invoke<LocalHubState>("local_hub_ensure");
}

export type SetupReport = {
  node: string | null;
  npm: boolean;
  trantor: string | null;
  trantorCompatible: boolean;
  trantorMinimum: string;
  herdr: string | null;
};
export type InstallTarget = "trantor" | "herdr";
export type InstallResult = { ok: boolean; cancelled: boolean; code: number | null };

export const setupApi = {
  check: () => invoke<SetupReport>("setup_check"),
  install: (target: InstallTarget) => invoke<InstallResult>("setup_install", { target }),
  cancel: () => invoke<void>("setup_install_cancel"),
  onLine: async (handler: (line: string) => void): Promise<() => void> =>
    listen<{ target: string; line: string }>("setup-install-line", ev => handler(ev.payload.line)),
  hubEnsure: localHubEnsure,
};
export type SetupApi = typeof setupApi;

type AgentCliFeature = {
  name: string;
  verifiedFrom: string;
  verifiedTo: string;
  why: string;
  inRange: boolean;
};

export type AgentCliCompatibility = {
  cli: string;
  label: string;
  installed: string | null;
  state: "ok" | "below_minimum" | "newer_than_verified" | "not_installed";
  minimum: string;
  verifiedUpTo: string;
  reason: string | null;
  updateCommand: string | null;
  features: AgentCliFeature[];
};

/** #14030: agent CLI versions against the Rust-owned table (minimum, verified up to, per feature). */
export async function agentCliCompatibility(): Promise<AgentCliCompatibility[]> {
  return invoke<AgentCliCompatibility[]>("agent_cli_compatibility");
}

/** #14030: one updater run's report — ok is the CLI's own exit, before/after are the probed versions. */
export type AgentCliUpdate = {
  ok: boolean;
  before: string | null;
  after: string | null;
  output: string;
};

export async function agentCliUpdate(cli: string): Promise<AgentCliUpdate> {
  return invoke<AgentCliUpdate>("agent_cli_update", { cli });
}

/** #14030: a local session still running the binary it started with. `stale` says whether its
 * start is known to predate the binary's change ("before_update") or cannot be known at all
 * ("may_be_old"); `restart` says what the row offers — "handoff" (orchestrator pane),
 * "agents" (crew seat), "none" (a plain terminal window). */
type AgentCliStaleSession = {
  project: string;
  seat: string;
  restart: "handoff" | "agents" | "none";
  stale: "before_update" | "may_be_old";
};

export type AgentCliStaleSessions = {
  rows: AgentCliStaleSession[];
  /** Seat-hosting machines this machine-local check did not look at (footer honesty). */
  machinesNotChecked: string[];
};

export async function agentCliStaleSessions(cli: string): Promise<AgentCliStaleSessions> {
  return invoke<AgentCliStaleSessions>("agent_cli_stale_sessions", { cli });
}

export async function knownProjects(): Promise<string[]> {
  return invoke<string[]>("known_projects");
}

export type CardCode = {
  dir: string | null;
  files: string[];
  commits: { sha: string; subject: string }[];
  origin: string | null;
};

/** The card→code link, resolved on THIS machine (repos live here, hubs don't have them). */
export async function cardCode(project: string, cardId: number, candidates: string[]): Promise<CardCode> {
  return JSON.parse(await invoke<string>("card_code", { project, cardId, candidates }));
}

/** A project's own icon, read off the repo on THIS machine — same reason as cardCode: repos live
 * here, hubs don't have them. Returns a `data:` URI, or null when the repo ships no art (roughly
 * 60% of them), which is the caller's cue to fall back to a monogram. Never throws: a project the
 * app can see but whose directory is missing must still render a row. */
export async function projectIcon(project: string): Promise<string | null> {
  try {
    const v = await invoke<string | null>("project_icon", { project });
    return v || null;
  } catch { return null; }
}

export type AttachmentInfo = { bytes: number; thumb: string | null };

/** An attached file's facts off the disk (#6070): its size, plus a `data:` URI thumbnail when it is
 * an image the webview can paint and small enough to inline. null when the path is not a file —
 * the chip then degrades to name-only rather than erroring. Never throws. */
export async function attachmentInfo(path: string): Promise<AttachmentInfo | null> {
  try {
    return await invoke<AttachmentInfo | null>("attachment_info", { path });
  } catch { return null; }
}

/** A project with a live session, plus herdr's lifecycle status when its orch pane answered one
 * ("working" | "idle" | "blocked" | "done" | "unknown"). `status` is null for process-truth only;
 * `lastTurnMs` is the freshest transcript write, epoch ms (#9813); `inFlight` (#10007) counts
 * sub-agents the session's CURRENT process could still run — null when nothing reports it. */
export type LocalSession = { project: string; status: string | null; lastTurnMs?: number | null; inFlight?: number | null };

/** Projects with a live session: interactive claude windows + crew seats found by PROCESS
 * truth, PLUS any project whose orch pane herdr can still name an agent for (#6163: process
 * truth alone drops a freshly-woken pane once its first heartbeat ages past the 90s window).
 * Heartbeats ride hook fires and go dark after 5 quiet minutes; that is not "closed". */
export async function localSessions(): Promise<LocalSession[]> {
  try { return await invoke<LocalSession[]>("local_sessions"); } catch { return []; }
}

export type AppUpdate = {
  current: string; latest: string; tag: string;
  assetName: string; url: string; size: number; updateAvailable: boolean;
  /** The release's GitHub body (its CHANGELOG.md section); "" or absent when none was published. */
  notes?: string;
};

/** Is a newer app release out? Runs in Rust (GitHub API — the webview's CSP can't go there).
 * Returns null on any failure: an update check that can't reach GitHub is a non-event, not an
 * error the operator should see. */
export async function appUpdateCheck(): Promise<AppUpdate | null> {
  try { return await invoke<AppUpdate>("app_update_check"); } catch { return null; }
}

/** Download + install the release DMG and relaunch. On SUCCESS this promise never resolves —
 * the process exits mid-flight and the new app takes over. It only ever rejects. */
export async function appUpdateInstall(u: AppUpdate): Promise<void> {
  return invoke("app_update_install", { url: u.url, assetName: u.assetName });
}

/** Open a file/url the way the operator prefers (Settings → "Open code in"). */
export async function openCode(target: string, kind: "url" | "path" | "reveal" = "path"): Promise<void> {
  return invoke("open_code", { target, kind });
}

const EDITOR_PREFS = ["default", "vscode", "cursor", "zed", "reveal"] as const;
export type EditorPref = (typeof EDITOR_PREFS)[number];
const EDITOR_PREF_SET: ReadonlySet<string> = new Set(EDITOR_PREFS);
/** localStorage holds whatever a prior app version wrote; only trust it once it's been checked
 * against the live set of prefs. */
export function isEditorPref(s: string): s is EditorPref { return EDITOR_PREF_SET.has(s); }
export function editorPref(): EditorPref {
  try {
    const v = localStorage.getItem("tr.editor");
    return v !== null && isEditorPref(v) ? v : "default";
  } catch { return "default"; }
}
export function setEditorPref(v: EditorPref) { try { localStorage.setItem("tr.editor", v); } catch {} }
export function openFileInEditor(absPath: string) {
  const pref = editorPref();
  if (pref === "vscode") return openCode(`vscode://file${absPath}`, "url");
  if (pref === "cursor") return openCode(`cursor://file${absPath}`, "url");
  if (pref === "zed")    return openCode(`zed://file${absPath}`, "url");
  if (pref === "reveal") return openCode(absPath, "reveal");
  return openCode(absPath, "path");
}
