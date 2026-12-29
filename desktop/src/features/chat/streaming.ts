import type { RetryCause } from "../../shared/retry";
import { isGeneratedHookFeedback, isGeneratedStartup } from "./startupMessages";
// STREAMING: the chat's state machine, pure on purpose.
// The watcher (#5474) emits `chat-rows` batches keyed by `after`, the line offset already folded
// in; a mismatch means a missed batch, so we refetch via `orchestrator_chat` and trust its `total`.
/** One AskUserQuestion option, straight off the tool's own `input.questions[].options[]`. */
type AskOption = { label: string; description: string };
/** One AskUserQuestion question. `ask` on a Block carries an array because the tool CAN ask
 *  several at once, though a single question is the common case. */
export type AskQuestion = { header: string; question: string; multiSelect: boolean; options: AskOption[] };
/** What a tool call is, classified by the backend from the tool name and, for Bash, the command (#14327). */
export type ToolKind = "explore" | "edit" | "write" | "command" | "commit" | "todo" | "other";
/** One changed line of an edit preview. */
type DiffLine = { op: "+" | "-"; text: string };
/** Tool blocks may carry the backend's facts (#14327), all optional: `tool_kind`, `paths` (absolute
 *  against the row's cwd), and for edits and writes `added`/`removed` counts plus up to 8 `diff` lines. */
export type Block = {
  kind: "text" | "thinking" | "tool" | "image" | "divider" | "dequeue" | "system_notice"; text: string; session_boundary?: boolean; tool?: string; tool_id?: string; ask?: AskQuestion[]; path?: string;
  say?: string; started_at?: number;
  tool_kind?: ToolKind; paths?: string[]; added?: number; removed?: number; diff?: DiffLine[];
};
/** `queued`: sent while the agent was mid-turn and NOT yet seen by the session — the middle of
 *  the three delivery states (sent, queued, seen); cleared when the dequeue marker arrives.
 *  `ts`: epoch ms from the row that opened the turn, absent stays absent (#14084). `endTs`: epoch
 *  ms of the LAST row folded into a grouped turn, so worked time spans the reply's tail (#14250). */
export type Turn = {
  role: "user" | "assistant" | "system"; user_authored?: boolean; blocks: Block[]; queued?: boolean; ts?: number; endTs?: number;
  /** The row of a message that waited in the queue (#18736): it takes the place of its bubble. */
  from_queue?: boolean;
  /** Set by the reducer: out of the queue, and its own row is on the way. */
  delivered?: boolean;
  /** The reply is Claude Code's notice that it stopped trying, and why. */
  gave_up?: RetryCause;
};
/** `exit_code`: Bash only, when the result states it. `duration_ms`: tool_result row time minus tool_use row time (#14327). */
export type ToolResult = { tool_id: string; ok: boolean; preview: string; exit_code?: number; duration_ms?: number };
/** The context window as the transcript's usage rows report it (#5508). `tokens`/`frac` are null
 *  until an assistant row with usage has been seen; `window` is 0 when unset — an unknown window
 *  renders as absent, never as a guessed default that would look like knowledge. */
export type ContextGauge = { tokens: number | null; window: number; frac: number | null };
/** What the agent IS, reported by the session itself. Empty means unknown, and unknown renders as
 *  absent rather than as a default that would look like knowledge. */
export type Meta = {
  model: string; version: string; branch: string; context: ContextGauge;
  /** When the newest turn began by its transcript, epoch ms (#18736); absent for other agents. */
  turnStarted?: number;
};

export type ChatState = {
  turns: Turn[];
  /** RAW user-row texts, UNFILTERED, ring-capped — the receipt channel. Five delivery
   *  false-alarms came from matching against display-filtered turns; bash-input records,
   *  /compact rows and isMeta rows all vanish from display yet all PROVE a send arrived. */
  receiptTexts: string[];
  /** Results merged by tool_use id — a result arrives lines after the call it answers, so it fills
   *  the card that has been on screen rather than rendering in place. */
  results: Record<string, ToolResult>;
  /** Transcript lines already folded into `turns`. Authoritative from `orchestrator_chat.total`;
   *  a guess after an event batch (see above). */
  seen: number;
  meta: Meta;
  /** A session handoff was observed — the thread restarted under a "session continued" divider. */
  continued: boolean;
};

export const emptyChat: ChatState = {
  turns: [], results: {}, receiptTexts: [], seen: 0,
  meta: { model: "", version: "", branch: "", context: { tokens: null, window: 0, frac: null } },
  continued: false,
};

/** One `chat-rows` event. `after` is the line offset of the batch's first row; `total`, when the
 *  watcher offers it, is the post-batch line count that makes the cursor exact. */
export type RowsPayload = {
  project: string; sessionId: string; after: number;
  turns: Turn[]; results: ToolResult[]; meta: Meta; total?: number;
  receiptTexts?: string[];
  /** #5993 — the batch carried a turn-boundary system row (`turn_duration` /
   *  `stop_hook_summary`): the transcript says the turn ended. The pushed status stream can
   *  freeze on `working`, so this is the one moment the chat re-seeds the status — one invoke,
   *  never a polling loop. */
  turn_ended?: boolean;
};
/** One `chat-session-changed` event: the watcher saw the mapped session id move (handoff/adopt)
 *  and is following the NEW transcript from line 0. */
export type SessionPayload = { project: string; sessionId: string };
/** What `orchestrator_chat` returns: [new turns, new results, total line count, meta]. */
export type Backfill = [Turn[], ToolResult[], number, Meta, string[]?];

/** Absorb one decoded batch into the state. Shared by the poll path and the event path so they
 *  cannot disagree about what an arrival means. */
const RECEIPT_RING = 80;

function absorb(s: ChatState, fresh: Turn[], rs: ToolResult[], m: Meta, receipts: string[] = []): ChatState {
  const results = { ...s.results };
  for (const r of rs) results[r.tool_id] = r;
  // One bubble per message (#18736). A marker's `tool` says how it left the queue: into the running
  // turn (none, the bubble stays), delivered (its own row replaces the bubble) or taken back (it goes).
  // Equal words mean the oldest. Markers never render; one without a match is dropped.
  let settled = s.turns;
  const additions: Turn[] = [];
  const says = (t: Turn, text: string) => t.blocks.some(b => b.kind === "text" && b.text.trim() === text.trim());
  /** Replace, or with null remove, the oldest turn that matches. */
  const change = (match: (t: Turn) => boolean, to: (t: Turn) => Turn | null): boolean => {
    const inSettled = settled.findIndex(match);
    const arr = inSettled >= 0 ? [...settled] : additions;
    const at = inSettled >= 0 ? inSettled : additions.findIndex(match);
    if (at < 0) return false;
    const next = to(arr[at]);
    arr.splice(at, 1, ...(next ? [next] : []));
    if (inSettled >= 0) settled = arr;
    return true;
  };
  for (const t of fresh) {
    if (!t.user_authored && t.role === "user" && t.blocks.length === 1 && t.blocks[0].kind === "text" && isGeneratedStartup(t.blocks[0].text)) continue;
    const marker = t.role === "system" && t.blocks.length === 1 && t.blocks[0].kind === "dequeue";
    if (!marker) {
      if (t.role === "user" && !t.queued) {
        const text = t.blocks.find(b => b.kind === "text")?.text ?? "";
        // Another agent's message comes back inside a sentence of the harness.
        const mine = (c: Turn) => says(c, text) || c.blocks.some(b => b.text.startsWith("<") && text.includes(b.text));
        // The queued row follows its marker, so without equal words it is still the delivered one.
        // One the marker missed, after a restart left older messages behind, is found by its words.
        if (!change(c => !!c.delivered && mine(c), () => null) && t.from_queue &&
            !change(c => !!c.queued && mine(c), () => null)) change(c => !!c.delivered, () => null);
      }
      const blocks = t.user_authored ? t.blocks : t.blocks.filter(b => b.kind !== "text" || !isGeneratedHookFeedback(b.text));
      if (blocks.length) additions.push(blocks.length === t.blocks.length ? t : { ...t, blocks });
      continue;
    }
    const { text, tool } = t.blocks[0];
    change(c => !!c.queued && says(c, text),
      c => tool === "taken_back" ? null : { ...c, queued: undefined, delivered: tool === "delivered" || undefined });
  }
  return {
    ...s,
    turns: additions.length || settled !== s.turns ? [...settled, ...additions] : s.turns,
    results,
    receiptTexts: receipts.length
      ? [...s.receiptTexts, ...receipts].slice(-RECEIPT_RING)
      : s.receiptTexts,
    // Spread semantics inherited from the poll this replaces: a field the batch carries wins, even
    // as an empty string. Identity comes from the LAST assistant entry, so a model switch
    // mid-session lands as soon as its row does.
    meta: { ...s.meta, ...m },
  };
}

/** Apply one `chat-rows` batch: in order, append and advance the cursor. Out of order, resync by
 *  discarding the payload untouched, since a mismatch means a batch was missed. */
/** What applying a rows batch yields: the resulting state, and whether the caller must refetch. */
export type RowsApplied = { state: ChatState; resync: boolean };

export function applyRows(s: ChatState, p: RowsPayload): RowsApplied {
  if (p.after !== s.seen) return { state: s, resync: true };
  const cursor = p.total ?? p.after + p.turns.length;
  return { state: { ...absorb(s, p.turns, p.results, p.meta, p.receiptTexts ?? []), seen: cursor }, resync: false };
}

/** Apply one `orchestrator_chat` answer fetched at line `after`. The append only goes through when
 *  the state is still where the fetch started — a second answer that left after an earlier one
 *  landed is entirely subsumed by it, and appending again would duplicate every row. */
export function applyBackfill(s: ChatState, b: Backfill, after: number): ChatState {
  const [fresh, rs, total, m, receipts] = b;
  if (s.seen !== after) return total > s.seen ? { ...s, seen: total } : s;
  return { ...absorb(s, fresh, rs, m, receipts ?? []), seen: Math.max(total, after) };
}

/** A session change: the predecessor thread stays above a divider turn, the
 *  cursor resets so the new session's rows append from 0, and the successor can
 *  pull the predecessor's tail (results, receiptTexts, meta) on demand. */
export function applySessionChanged(s: ChatState): ChatState {
   const dividerTurn: Turn = {
     role: "system",
     blocks: [{ kind: "divider", text: "session continued" }],
   };
   return {
     ...s,
     turns: [...s.turns, dividerTurn],
     seen: 0,
     continued: true,
   };
}

/** Can the operator talk to the orchestrator, and if not why, for the composer's disabled state
 *  (#5477). Liveness comes from orchestrator_status (herdr's agent list), not a pane row existing:
 *  "none"/"unknown" are the only closed states; any other status means an agent is running. */
/** Whether the operator can talk to the orchestrator, and if not, the reason the UI shows. */
export type Liveness = { live: boolean; why: string };

export function sessionLiveness(status: string, target: string | null): Liveness {
  if (target === null) {
    return { live: false, why: "no orchestrator pane is hosted for this project yet — open one from the Workspace lens" };
  }
  if (status === "none") {
    return { live: false, why: "no orchestrator session is behind this pane — open one from the Workspace lens" };
  }
  if (status === "slow") {
    return { live: false, why: "herdr is slow to answer, so it is not known yet whether a session is behind this pane" };
  }
  if (status === "unknown") {
    return { live: false, why: "the pane is not running an agent right now" };
  }
  return { live: true, why: "" };
}

/** pane_send's answer (#13913): herdr's own verdict, relayed verbatim by the Rust layer —
 *  the desktop's owner contract for what became of a prompt. */
export type PromptVerdict = { outcome: string; error: string | null };

/** A message the composer sent, carrying herdr's own verdict for it (#13913): "sent" means
 *  herdr typed the text and Enter but the session has not picked it up yet (the transcript's
 *  echo clears it — display only); "failed" means herdr refused or errored, `error` verbatim.
 *  `project`/`target` pin where the send went (#6250) so a retry returns to that pane. */
export type PendingSend = { text: string; at: number; project: string; target: string; outcome: "sent" | "failed"; error?: string | null };

/** Silence past this window means the words never made it into the conversation. */
export const LOST_AFTER_MS = 10_000;

/** Judge one pending send against the transcript's user turns — #13913: DISPLAY ONLY now
 *  (clearing a "sent, not yet picked up" chip when its echo renders); it never decides whether
 *  anything is retried. A chip counts as cleared when a user turn CONTAINS it, not equals it,
 *  since a fused row is still the same arrival, just dirty. */
export function receiptFor(p: Pick<PendingSend, "text" | "at">, userTexts: string[], now: number): "sending" | "delivered" | "lost" {
  // TRIMMED containment: the drop-insert appends a trailing space to each path (#5507), but CC
  // records a dropped image as "[Image: source: <path>]" with no trailing space, so an untrimmed
  // needle never matches.
  let sent = (p.text ?? "").trim();
  // A "!" command executes in the session and is recorded as a <bash-input> row WITHOUT the
  // bang (gap five: the operator ran the npm publish through the composer, it
  // WORKED, and the receipt cried about it). Match on what the record can actually contain.
  if (sent.startsWith("!")) sent = sent.slice(1).trim();
  if (sent) {
    if (userTexts.some(t => t.includes(sent))) return "delivered";
    // LINE-WISE fallback: the CLI may keep an image path as "[Image: source: <path>]" text or
    // drop it into a pathless "[Image #N]" placeholder. Every prose line must arrive verbatim;
    // a path line arrives verbatim or consumes one placeholder from the turn's budget. The budget
    // stops a dropped second image from reading as delivered when only one placeholder landed.
    const lines = sent.split("\n").map(l => l.trim()).filter(Boolean);
    if (lines.length >= 1) {
      const all = userTexts.join("\n");
      let placeholders = (all.match(/\[Image #\d+\]/g) ?? []).length;
      const arrived = lines.every(l => {
        if (all.includes(l)) return true;
        if ((l.startsWith("/") || l.startsWith("~/")) && placeholders > 0) {
          placeholders--;
          return true;
        }
        return false;
      });
      if (arrived) return "delivered";
    }
    // Inline-spliced paths (drag-drop mid-line, or CleanShot paths with spaces) defeat the
    // line-wise budget above since no line is a bare path; own-line paths keep that budget. Here
    // every path span must arrive verbatim or consume one image marker, and the prose residue
    // must arrive too, or a delivered message risks being auto-retried as a duplicate.
    const spans = sent.match(IMAGE_PATH_RE) ?? [];
    const inline = spans.length > 0 && sent.split("\n").some(l => {
      const ls = l.match(IMAGE_PATH_RE) ?? [];
      if (!ls.length) return false;
      const stripped = ls.reduce((acc, sp) => acc.replace(sp, ""), l).trim();
      return ls.length > 1 || stripped.length > 0;
    });
    if (inline) {
      const all = userTexts.join("\n").replace(/\s+/g, " ");
      let budget = (all.match(/\[Image(?: #\d+|: source:)/g) ?? []).length;
      const covered = spans.every(sp => {
        if (all.includes(sp.trim())) return true;
        if (budget > 0) { budget--; return true; }
        return false;
      });
      const residue = sent.replace(IMAGE_PATH_RE, " ").replace(/\s+/g, " ").trim();
      if (covered && (residue ? all.includes(residue) : true)) return "delivered";
    }
  }
  return now - p.at > LOST_AFTER_MS ? "lost" : "sending";
}

/** An absolute image/document path as the composer splices it (spaces allowed — CleanShot names
 *  carry them), up to a known attachment extension. Shared by the receipt's gap-six judgment and
 *  the composer's auto-retry fence. */
const IMAGE_PATH_RE = /(?:\/|~\/)[^\n]*?\.(?:png|jpe?g|gif|webp|heic|tiff?|pdf)/gi;

// Quote standalone CLI exit commands before recording the echo so retries and receipts
// use the same text the model sees. Leave intentional controls like /model alone.
export function prepareChatText(raw: string): string {
  const text = raw.trim();
  return /^(?:\/?(?:quit|exit)|:q)$/i.test(text)
    ? `The user typed "${text}" in Chat.`
    : normalizeAttachments(text);
}

/** #5709: CC's attachment conversion drops an image when several paths ride one message inline.
 *  One path per line converts every image, so the composer normalizes at send time: each path
 *  moves to its own leading line and a "(image N)" marker holds its place in the prose. Single-
 *  path sends pass through unchanged. */
export function normalizeAttachments(text: string): string {
  IMAGE_PATH_RE.lastIndex = 0;
  const spans = text.match(IMAGE_PATH_RE) ?? [];
  if (spans.length < 2) return text;
  let prose = text;
  spans.forEach((sp, i) => { prose = prose.replace(sp, `(image ${i + 1})`); });
  // A marker only earns its keep INSIDE a sentence; a line that was nothing but paths needs no
  // placeholder — dropping it is what makes an already one-per-line draft normalize to itself.
  prose = prose.split("\n").map(l => l.replace(/[ \t]+/g, " ").trim())
    .filter(l => l && l.replace(/\(image \d+\)/g, "").trim())
    .join("\n");
  return spans.map(sp => sp.trim()).join("\n") + (prose ? "\n" + prose : "");
}

/** An AskUserQuestion tool_use still waiting on an answer (#6094). */
export type OpenQuestion = { tool_id: string; questions: AskQuestion[] };

/** The most recent AskUserQuestion whose tool_result has not landed yet. Scans backward so only
 *  the LATEST call can surface; an earlier one is answered or superseded, and resurrecting it
 *  would let the operator answer a question the session has moved past. Pure and status-agnostic:
 *  the caller gates on `status === "blocked"`, since a result-less ask otherwise is just a race. */
export function openQuestion(turns: Turn[], results: Record<string, ToolResult>): OpenQuestion | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.role !== "assistant") continue;
    for (let j = t.blocks.length - 1; j >= 0; j--) {
      const b = t.blocks[j];
      if (b.kind === "tool" && b.tool === "AskUserQuestion" && b.ask && b.tool_id) {
        return results[b.tool_id] ? null : { tool_id: b.tool_id, questions: b.ask };
      }
    }
  }
  return null;
}

/** #5608 — the live turn ticker's tool label: the most recent tool the agent touched, with a
 *  one-line whiff of its argument. Scans backward so the newest row wins; only rendered while
 *  the agent is working/blocked, so a finished turn's last tool never masquerades as "now". */
export function lastToolLabel(turns: Turn[]): string | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role !== "assistant") continue;
    for (let j = turns[i].blocks.length - 1; j >= 0; j--) {
      const b = turns[i].blocks[j];
      if (b.kind === "tool" && b.tool) {
        const arg = (b.text ?? "").replace(/\s+/g, " ").trim();
        return arg ? `${b.tool}(${arg.slice(0, 40)}${arg.length > 40 ? "…" : ""})` : b.tool;
      }
    }
  }
  return null;
}

/** Counting-up elapsed, compact: "8s", "4m 12s", "1h 03m". */
export function elapsedShort(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s - m * 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m - h * 60).padStart(2, "0")}m`;
}

/** The ticker line itself (#5608): a working turn visibly CHEWS — elapsed, the tool it is on,
 *  the context it has eaten — all from data already streaming. Null when there is nothing to
 *  say (idle/none): absence of the line IS the idle state; no dead chrome. */
export function tickerText(
  status: string,
  elapsedMs: number | null,
  lastTool: string | null,
  tokens: number | null,
): string | null {
  if (status !== "working" && status !== "blocked") return null;
  const parts: string[] = [status === "blocked" ? "blocked — waiting on an approval" : "working"];
  if (elapsedMs != null && elapsedMs >= 1000) parts.push(elapsedShort(elapsedMs));
  if (status === "working" && lastTool) parts.push(lastTool);
  if (tokens != null && tokens > 0) parts.push(`${Math.round(tokens / 1000)}k ctx`);
  return parts.join(" · ");
}

/** The notice that the session stopped trying, while that is the last thing said in it (#18736). */
export function gaveUp(turns: Turn[]): Turn | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.queued || t.role === "system") continue;
    return t.gave_up ? t : null;
  }
  return null;
}

/** When the turn on screen began. The transcript knows it, also after the Chat was opened again. Until
 *  the row of a new turn is written it still names the one before, which ended when the session was
 *  last seen idle; then what this panel saw counts. */
export function turnStart(started: number | undefined, idleAt: number | null, seenAt: number | null): number | null {
  if (started === undefined || (idleAt !== null && started < idleAt - 5_000)) return seenAt;
  return started;
}

/** The gauge's colour contract (#5508): hidden while `frac` is unknown, quiet below 75%, amber
 *  from 75%, red from 90%. Thresholds are exact — 0.75 IS amber and 0.90 IS red. */
export function gaugeTone(frac: number | null): "hidden" | "neutral" | "amber" | "red" {
  if (frac === null) return "hidden";
  if (frac >= 0.90) return "red";
  if (frac >= 0.75) return "amber";
  return "neutral";
}

/** Tokens are known but the window is not (#5503, the fable case): the gauge must SAY so
 *  rather than hide — a hidden gauge reads as "fine", and meanwhile the auto-baton is
 *  silently disarmed because the heartbeat cannot compute a fraction either. */
export function gaugeUnknownWindow(c: ContextGauge): boolean {
  return c.tokens !== null && c.tokens > 0 && (!c.window || c.frac === null);
}

/** The gauge's tooltip, exactly "489k / 1000k (49%)" — k-rounded tokens out of window with the
 *  percent, so the bar and the number can never disagree. Only called while the gauge shows. */
export function gaugeLabel(c: ContextGauge): string {
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  return `${k(c.tokens ?? 0)} / ${k(c.window)} (${Math.round((c.frac ?? 0) * 100)}%)`;
}

/** The composer's ONE action slot (#5556): while the agent works it stops the turn, otherwise it
 *  sends. One position, two states, never both, never neither. STOP ignores the send gates
 *  (liveness, empty draft) entirely, since a running turn is itself proof there is something to
 *  interrupt. */
export type ComposerSlot = { kind: "stop" } | { kind: "send"; disabled: boolean };

/** Decide what the slot shows. The send state carries its own disabled rule so the wiring stays
 *  honest: not live, mid-send (busy), or a draft of nothing leaves the button visible but inert. */
export function composerSlot(working: boolean, live: boolean, draft: string, busy: boolean, attachments = 0): ComposerSlot {
  // Claude Code queues a message typed mid-turn, and "working" stays true while background agents
  // run after the turn ends, so a draft with text or images gets send; stop needs an empty draft
  const payload = !!draft.trim() || attachments > 0;
  if (working && !payload) return { kind: "stop" };
  return { kind: "send", disabled: !live || busy || !payload };
}

/** The handoff banner's thresholds (#5509 W1). `HANDOFF_WARN_FRAC` IS the gauge's red threshold
 *  (gaugeTone above) — the banner is the same warning wearing a choice, so the two can never
 *  disagree about when the window is filling up. */
export const HANDOFF_WARN_FRAC = 0.90;
/** After a "keep going", the re-offer waits for one more episode of growth, this much. */
const HANDOFF_REARM_STEP = 0.02;

/** The handoff banner's visibility rule (#5509 W1): show from the warning threshold; after a
 *  "keep going" stay hidden until frac grows another step, an episode not a timer, so a flat-frac
 *  turn never re-nags. Despite the name, `dismissedAt` holds the frac at dismissal, not a time. */
export function bannerVisible(frac: number | null, dismissedAt: number | null): boolean {
  if (frac === null || frac < HANDOFF_WARN_FRAC) return false;
  if (dismissedAt === null) return true;
  return frac >= dismissedAt + HANDOFF_REARM_STEP;
}

/** Bookkeeping never wears the user's face (#5502). A turn renders as a divider — centered, quiet,
 *  never a bubble — when the decoder called it `system`, and a divider BLOCK stays a divider even
 *  if it rides a non-system turn: the block kind is the Rust-side gate's verdict, not a hint. */
export function isDividerTurn(t: Turn): boolean {
  return t.role === "system" || t.blocks.some(b => b.kind === "divider");
}

export function isSessionBoundary(t: Turn): boolean {
  return t.blocks.some(b => b.kind === "divider" && (b.session_boundary || b.text === "session continued"));
}

/** Splice dropped file paths into the draft at the caret, each followed by one trailing space —
 *  the same splice the @-accept performs (#5507). Pure on purpose: the drop event hands over
 *  paths, the cursor does the placing, and this decides the text. */
export function insertPaths(draft: string, cursor: number, paths: string[]): string {
  const insertion = paths.map(p => `${p} `).join("");
  return draft.slice(0, cursor) + insertion + draft.slice(cursor);
}

/** The tools whose target file counts as "this prompt changed that file" (#14084). */
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** For each turn, the distinct files the edit-family tool calls between it and the next operator
 *  message changed (#14084): entry i answers "what did this prompt change" for turns[i]. The
 *  paths come from the tool block's own target, never out of its prose, and tool calls before
 *  the first operator message answer to no prompt. */
export function changedFiles(turns: ReadonlyArray<Turn>): string[][] {
  const out: string[][] = Array.from(turns, () => []);
  let prompt = -1;
  turns.forEach((t, i) => {
    if (isSessionBoundary(t)) { prompt = -1; return; }
    if (t.role === "user") {
      prompt = i;
      return;
    }
    if (prompt < 0) return;
    for (const b of t.blocks) {
      if (b.kind === "tool" && b.tool !== undefined && EDIT_TOOLS.has(b.tool) && b.path) {
        const files = out[prompt];
        if (!files.includes(b.path)) files.push(b.path);
      }
    }
  });
  return out;
}

/** What one operator prompt's answer says and how long it ran (#14250). Absent facts draw no
 *  line, never a placeholder. */
export type PromptFact = { reply?: string; workedMs?: number };

/** For each turn, the first line of the first assistant text in its answer span (up to the next
 *  operator message) and the ms from the prompt to the span's last assistant row: entry i
 *  answers turns[i] (#14250). The paths and words come from the rows themselves. */
export function promptFacts(turns: ReadonlyArray<Turn>): PromptFact[] {
  const out: PromptFact[] = turns.map(() => ({}));
  let prompt = -1;
  turns.forEach((t, i) => {
    if (isSessionBoundary(t)) { prompt = -1; return; }
    if (t.role === "user") {
      prompt = i;
      return;
    }
    if (prompt < 0 || t.role !== "assistant") return;
    const fact = out[prompt];
    const sent = turns[prompt].ts;
    const end = t.endTs ?? t.ts;
    if (sent !== undefined && end !== undefined && end > sent) fact.workedMs = end - sent;
    for (const b of t.blocks) {
      if (fact.reply === undefined && b.kind === "text" && b.text.trim()) {
        fact.reply = b.text.trim().split("\n")[0];
      }
    }
  });
  return out;
}
