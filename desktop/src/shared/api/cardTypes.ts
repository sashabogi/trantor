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
  msgId?: number; text?: string; toSession?: string; re?: number; wake?: false;
  /** A receipt names what it answers. */
  covers?: number[];
  /** The log holds only the start of a longer message. */
  cut?: boolean;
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

