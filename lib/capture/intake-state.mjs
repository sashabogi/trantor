// The hub intake: Capture tickets handed off without a project wait here until the owner starts a
// project from them or files them into an existing one (#16685).
import { asRecord, asString } from "../decode.mjs";

export const INTAKE_TTL = 30 * 24 * 60 * 60 * 1000;
export const INTAKE_TEXT_MAX = 256 * 1024;
export const INTAKE_PROMPT = "New ticket, not attached to any project. Start a new project?";

// Recorder metadata is supplied by the bundle. Keep the signer in by for auditing.
export function recorder(value, signer) {
  const clean = field => asString(field)?.replace(/[\0\r\n]/g, " ").trim();
  const name = clean(value?.name);
  if (!name) return { name: clean(signer) };
  const email = clean(value?.email);
  return email ? { name, email } : { name };
}

/// The recorder a bundle names can settle whether its ticket needs a yes. From an agent that name is hearsay: it is
/// shown, and the ticket waits all the same.
export const fromAgent = auth => !!auth?.identity && auth.identity.kind !== "human";

export function emptyIntake() { return { seq: 0, tickets: [], announced: [] }; }

export function normalizeIntake(value) {
  const loaded = asRecord(value) ?? {};
  const tickets = Array.isArray(loaded.tickets) ? loaded.tickets : [];
  return {
    seq: Math.max(Number(loaded.seq) || 0, ...tickets.map(row => Number(row.id) || 0)),
    tickets,
    announced: Array.isArray(loaded.announced) ? loaded.announced : [],
  };
}

/** What a client sees: everything but the ticket body, which can be a quarter megabyte. */
export function intakeView(row) {
  const view = { intake_id: row.id, id: row.ticket, title: row.title, session: row.session, recorded_by: row.recorded_by ?? recorder(null, row.by), by: row.by, machine: row.machine, bundle: row.bundle, ts: row.ts, state: row.state };
  return row.state === "filed" ? { ...view, project: row.project, card: row.card } : view;
}

// A filed row is kept for the dedup window so a late retry still learns where its ticket went.
function retained(intake, now) {
  return {
    ...intake,
    tickets: intake.tickets.filter(row => row.state === "intake" || now - (row.filedTs || row.ts) < INTAKE_TTL),
    announced: intake.announced.filter(entry => now - entry.ts < INTAKE_TTL),
  };
}

export function addIntakeTicket(intake, input, now) {
  const current = retained(intake, now);
  const prior = current.tickets.find(row => row.ticket === input.ticket);
  if (prior) return { intake: current, row: prior, deduped: true };
  const row = { ...input, id: current.seq + 1, ts: now, state: "intake" };
  return { intake: { ...current, seq: row.id, tickets: [...current.tickets, row] }, row, deduped: false };
}

export function waitingForSession(intake, sessionId) {
  return intake.tickets.filter(row => row.state === "intake" && row.session.id === sessionId);
}

export function rememberAnnouncement(intake, key, id, now) {
  return { ...intake, announced: [...intake.announced, { key, id, ts: now }] };
}

/** The rows an owner decision covers: every waiting ticket, or exactly the ids named. */
export function selectWaiting(intake, ids) {
  const waiting = intake.tickets.filter(row => row.state === "intake");
  if (!ids) return { rows: waiting, missing: [] };
  return { rows: waiting.filter(row => ids.includes(row.id)), missing: ids.filter(id => !waiting.some(row => row.id === id)) };
}

// The body moves onto the card; the intake row keeps only where it went.
export function markFiled(intake, filed, project, now) {
  return {
    ...intake,
    tickets: intake.tickets.map(row => {
      const card = filed.get(row.id);
      if (card === undefined) return row;
      const { text: _text, ...rest } = row;
      return { ...rest, state: "filed", project, card, filedTs: now };
    }),
  };
}
