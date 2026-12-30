import { drainMaintenance, maintenanceJob } from "./maintenance.mjs";
import { nextMessageId } from "./message-ids.mjs";
import { isContractDelivery } from "../lib/contract-delivery.mjs";
import { trimMessages } from "./requests.mjs";

export function createDuty({ diagnostics, state, now, appendEvent, appendTaskLog, copyTask, canon, markDirty, pushToStreams, OVERSEER_TICK_MS,
  ONLINE_MS = Number(process.env.RELAY_ONLINE_MS || 5 * 60 * 1000) }) {
let DUTY_SESSION = String(process.env.RELAY_DUTY_SESSION || state.dutySession || "");
// Escalate after two minutes so idle recipients can be woken before collaboration stalls.
const DUTY_UNDELIVERED_MS = Number(process.env.RELAY_DUTY_UNDELIVERED_MS || 2 * 60 * 1000);
const DUTY_WORKING_HEARTBEAT_MS = 2 * 60 * 1000;
// A person's answer waits only as long as a session in the middle of a turn needs to pick it up by itself.
const ANSWER_WAKE_MS = 2000;
const DUTY_TURN_CEILING_MS = 60 * 60 * 1000;
const dutyEscalated = new Set();
const wakeEmitted = new Set((state.events || []).filter(e => e.by === "hub:duty" && e.wakeMessageId).map(e => e.wakeMessageId));
// #5686: emit one event per dark episode and route escalations to the sender while duty is dark.
const DUTY_DARK_MS = Math.min(ONLINE_MS, Number(process.env.RELAY_DUTY_DARK_MS || ONLINE_MS));
let dutyDarkSince = 0;
// A freshly appointed seat has no heartbeat yet and is NOT a corpse: the dark clock starts at
// appointment (boot or POST /overseer/duty), so a newborn gets one full window to first-poll.
let dutySeenFloor = now();
// How many escalations duty may sit on, and for how long, before it counts as dark no matter how
// healthily it is heartbeating.
const DUTY_STUCK_MAX = Number(process.env.RELAY_DUTY_STUCK_MAX || 10);
const DUTY_STUCK_MS = Number(process.env.RELAY_DUTY_STUCK_MS || 30 * 60 * 1000);
function dutyLiveness() {
  if (!DUTY_SESSION) return { configured: false, online: false, lastSeenMs: 0 };
  const seen = Math.max(state.peers[DUTY_SESSION]?.lastSeen || 0, dutySeenFloor);
  const lastSeenMs = now() - seen;
  const beating = lastSeenMs < DUTY_DARK_MS;
  // #5686: long-poll heartbeats can continue while a seat is stuck; an old unread backlog
  // must also trigger the dark-duty route to the sender.
  const stuck = dutyQueuedEscalations();
  const oldestStuckMs = stuck ? now() - oldestUnconsumedTs() : 0;
  const consuming = beating && !(stuck >= DUTY_STUCK_MAX && oldestStuckMs >= DUTY_STUCK_MS);
  return {
    configured: true,
    online: beating && consuming,
    beating,
    consuming,
    stuck,
    lastSeenMs: Math.max(0, lastSeenMs),
  };
}
/** Timestamp of the oldest escalation duty has not consumed, or now() when there is none. */
function oldestUnconsumedTs() {
  const upTo = state.peers[DUTY_SESSION]?.deliveredUpTo || 0;
  let oldest = 0;
  for (const m of state.messages) {
    if (m.to !== DUTY_SESSION || m.id <= upTo) continue;
    if (!oldest || m.ts < oldest) oldest = m.ts;
  }
  return oldest || now();
}
function dutyQueuedEscalations() {
  if (!DUTY_SESSION) return 0;
  const upTo = state.peers[DUTY_SESSION]?.deliveredUpTo || 0;
  return state.messages.reduce((n, m) => n + (m.to === DUTY_SESSION && m.id > upTo ? 1 : 0), 0);
}
// Duty failures must surface in the target lane, not on the trantor-duty board that the affected
// orchestrator never reads. Keep the latest failure in project metadata for `trantor doctor`, and
// attach the durable narrative to the recipient's open session-focus card when one exists.
function recordFailure({ project, recipient, kind, detail }) {
  const target = canon(String(project || state.peers[recipient]?.project || "").slice(0, 80));
  if (!target) return { ok: false, error: "target project required" };
  const failureKind = kind === "relay-403" ? "relay 403" : "skipped socket nudge";
  const suffix = String(detail || "").replace(/\u0000/g, "").trim().slice(0, 500);
  const text = `duty seat cannot reach project ${target}: ${failureKind}${suffix ? ` — ${suffix}` : ""}`;
  const focus = state.tasks
    .filter(t => t.project === target && t.source === "session" && t.status !== "done" && (!recipient || t.assignee === recipient))
    .sort((a, b) => (b.updated || b.ts || 0) - (a.updated || a.ts || 0))[0] || null;
  const ts = now();
  if (focus) {
    const updated = copyTask(focus);
    appendTaskLog(updated, DUTY_SESSION || "hub:duty", text, ts);
    updated.updated = ts;
  }
  const recipientId = String(recipient || "").slice(0, 120);
  const kindName = String(kind || "skipped-nudge");
  const meta = state.projectMeta[target] || {};
  const prev = openEpisode(meta.dutyFailure);
  // Only the runner's own skipped-nudge report vouches that its ids are undelivered messages.
  const ids = kindName === "skipped-nudge" ? episodeIds(detail) : [];
  const dated = Number(prev?.since) || NaN;
  // A re-report extends the standing episode; it never makes an old failure new. The start is the
  // earliest proof on record: the carried start, the oldest id still undelivered, or — for a row
  // that predates dating — the first report the event log still holds.
  const carried = prev ? (dated || Number(prev.ts)) : NaN;
  const firstReport = prev && !dated ? firstReportTs(target, recipientId) : NaN;
  const since = Math.min(...[ts, carried, oldestUndeliveredTs(ids), firstReport].filter(Number.isFinite));
  // `through` is the newest id this episode is about. Delivery is a high-water mark, so once the
  // recipient has read through it, every id duty failed to reach has been handed over.
  const through = Math.max(...ids, Number(prev?.through) || 0);
  meta.dutyFailure = { ts, since, project: target, recipient: recipientId, kind: kindName, text, focusCard: focus?.id || null, ids, through };
  state.projectMeta[target] = meta;
  markDirty();
  appendEvent("duty-failure", target, DUTY_SESSION || "hub:duty", { text, taskId: focus?.id || null, recipient: recipientId, kind: meta.dutyFailure.kind });
  return { ok: true, failure: meta.dutyFailure };
}
// A failure is a state with a duration, not a fresh alarm on every report (#15475): duty re-reports
// the same unreachable recipient each turn, so the row keeps when the episode began and the ids it
// is about, and it is gone once those ids are consumed — never merely because it was reported again.
const FAILURE_ID = /#(\d{1,15})(?![\dA-Za-z])/g;
function episodeIds(detail) {
  return [...new Set([...String(detail || "").matchAll(FAILURE_ID)].map(m => Number(m[1])))];
}
// The episode ends where its ids are consumed: once the recipient's read receipt covers every id
// duty could not reach, the row is gone, and a later failure opens a new episode.
function openEpisode(failure) {
  if (!failure) return null;
  const upTo = state.peers[failure.recipient]?.deliveredUpTo || 0;
  return failure.through > 0 && upTo >= failure.through ? null : failure;
}
// The oldest message duty still cannot reach: how long the episode has really stood, whatever the
// report's own clock says.
function oldestUndeliveredTs(ids) {
  let oldest = Infinity;
  for (const m of state.messages) if (ids.includes(m.id) && m.ts < oldest) oldest = m.ts;
  return oldest;
}
function firstReportTs(project, recipient) {
  const first = state.events.find(e => e?.type === "duty-failure" && e.project === project && e.recipient === recipient);
  return first ? Number(first.ts) : NaN;
}
function settleDutyFailures() {
  let settled = false;
  for (const meta of Object.values(state.projectMeta || {})) {
    if (meta?.dutyFailure && !openEpisode(meta.dutyFailure)) { delete meta.dutyFailure; settled = true; }
  }
  if (settled) markDirty();
}
function dutyFailures() {
  settleDutyFailures();
  const at = now();
  // A lane answers only for itself: a record a merge carried under another project belongs to a
  // project the hub no longer has, so it is retired with it.
  return Object.entries(state.projectMeta || {}).flatMap(([project, meta]) => {
    const failure = meta?.dutyFailure;
    if (!failure || failure.project !== project) return [];
    return [{ ...failure, ageMs: Math.max(0, at - (Number(failure.since) || Number(failure.ts) || at)) }];
  }).sort((a, b) => (b.ts || 0) - (a.ts || 0));
}
function hubSend(to, text, project, { re } = {}) {
  const msg = { id: nextMessageId(state), ts: now(), from: "hub:duty", to, text: String(text).slice(0, 2000), project: String(project || "").slice(0, 80) };
  if (re) msg.re = re;
  state.messages.push(msg); trimMessages(state);
  markDirty(); pushToStreams(msg);
  appendEvent("message", msg.project, msg.from, { msgId: msg.id, toSession: msg.to, text: msg.text.slice(0, 2000), refs: [] });
  return msg;
}
// The reply to a question that was put to a person. Whoever asked stands still until it is read.
function isAnswer(m) {
  if (!m.re) return false;
  const ask = state.messages.find(row => row.id === m.re);
  return ask?.kind === "ask" && ask.from === m.to && ask.from !== m.from && /^(owner$|person:)/.test(ask.to || "");
}
function wakeForAnswer(m) {
  if (isAnswer(m)) setTimeout(maintenance.dutyTick, ANSWER_WAKE_MS).unref?.();
}
function dutyTick() { return drainMaintenance(dutySteps()); }
function* dutySteps() {
  settleDutyFailures();
  // #5686: track the dark episode BEFORE escalating, so this tick already routes around a corpse.
  const live = dutyLiveness();
  if (DUTY_SESSION && !live.online && !dutyDarkSince) {
    dutyDarkSince = darkSince();
    // Distinguish a dead process from a live one that stopped consuming messages.
    appendEvent("duty-dark", "", "hub:duty", {
      text: live.beating
        ? `duty seat ${DUTY_SESSION} is heartbeating but NOT CONSUMING — ${live.stuck} escalation(s) unread and stale; it is up and stuck, not crashed (trantor duty up restarts it)`
        : `duty seat ${DUTY_SESSION} has no heartbeat — seat trouble is not being triaged (trantor duty up)`,
    });
  } else if (DUTY_SESSION && live.online && dutyDarkSince) {
    appendEvent("duty-back", "", "hub:duty", { text: `duty seat ${DUTY_SESSION} is back after ${Math.round((now() - dutyDarkSince) / 60000)}m dark` });
    dutyDarkSince = 0;
  }
  const cutoff = now() - DUTY_UNDELIVERED_MS;
  const floor = now() - 24 * 3600 * 1000;                 // never escalate ancient history
  // Delivered or ineligible mail cannot wake anyone. Avoid deriving its contract
  // (which can scan the ledger) on every tick for the lifetime of the message.
  const messages = state.messages.slice();
  for (const m of messages) {
    yield;
    if (m.ts < floor || !m.to || m.to === "all" || m.to === DUTY_SESSION || m.from === "hub:duty" || m.to.startsWith("hub:")) continue;
    if (m.to.startsWith("person:") || m.wake === false || m.kind === "status") continue;
    if (dutyEscalated.has(m.id) || (!DUTY_SESSION && wakeEmitted.has(m.id))) continue;
    if ((state.peers[m.to]?.deliveredUpTo || 0) >= m.id) continue;
    const outcome = isContractDelivery(m, state.messages);
    // A completed contract needs its assigner's next turn, on the next tick (at most 30s).
    if (m.ts < floor || (!outcome && m.ts > cutoff && !isAnswer(m))) continue;
    // #7440: context and non-session destinations cannot justify a wake. Exclude hub mail
    // on both sides so duty acknowledgments cannot feed another escalation.
    if (!m.to || m.to === "all" || m.to === DUTY_SESSION || m.from === "hub:duty" || m.to.startsWith("hub:")) continue;
    // A question to a person waits in the Inbox. No session can be woken for it.
    if (m.to.startsWith("person:")) continue;
    // #7440 addendum: a LANE name is not a session, but an unregistered SESSION is exactly the
    // case escalation exists for — a dead or never-started seat. Session ids carry a colon.
    const toIsSession = m.to.includes(":") || Object.hasOwn(state.peers, m.to);
    if (m.wake === false || m.kind === "status" || (m.kind === "receipt" && !outcome) || !toIsSession) continue;
    if (dutyEscalated.has(m.id) || (!DUTY_SESSION && wakeEmitted.has(m.id))) continue;
    if ((state.peers[m.to]?.deliveredUpTo || 0) >= m.id) continue;
    const recipient = state.peers[m.to];
    const working = recipient?.phase === "working";
    const freshHeartbeat = recipient?.lastSeen && now() - recipient.lastSeen < DUTY_WORKING_HEARTBEAT_MS;
    const turnAge = now() - (recipient?.phaseSince || m.ts);
    if (working && freshHeartbeat && turnAge < DUTY_TURN_CEILING_MS) continue;
    const duration = Math.round((now() - m.ts) / 60000);
    const deliveryState = working
      ? `QUEUED: queued ${duration}m behind a running turn (${freshHeartbeat ? "60m turn ceiling reached" : "heartbeat stale"})`
      : `UNDELIVERED for ${duration}m`;
    if (!DUTY_SESSION) {
      wakeEmitted.add(m.id);
      appendEvent("message", m.project || "", "hub:duty", {
        wakeMessageId: m.id, toSession: m.to, refs: [],
        text: `UNDELIVERED for ${duration}m: #${m.id} ${m.from} -> ${m.to}`,
      });
      continue;
    }
    dutyEscalated.add(m.id);
    // #5686: a dark janitor must not eat escalations. Route to the SENDER — the party who
    // believes they were heard and are owed the reply — with the duty outage named, so the
    // failure is visible to someone who can act instead of queued on a corpse.
    hubSend(dutyDarkSince ? m.from : DUTY_SESSION,
      `⚠️ ${deliveryState}: #${m.id} ${m.from} -> ${m.to} — "${String(m.text).slice(0, 280)}" — the recipient has not been handed this (recipient last seen ${state.peers[m.to]?.lastSeen ? Math.round((now() - state.peers[m.to].lastSeen) / 60000) + "m ago" : "never"}). Triage: is the recipient's session idle, deaf (wrong hub / old hooks), or gone? Relay, wake, or note it on their board.`,
      m.project || "");
  }
  if (dutyEscalated.size > 5000) { let n = dutyEscalated.size - 4000; for (const k of dutyEscalated) { dutyEscalated.delete(k); if (--n <= 0) break; } }
}
const maintenance = { dutyTick: maintenanceJob("dutyTick", diagnostics, dutySteps) };
const timer = setInterval(maintenance.dutyTick, OVERSEER_TICK_MS); timer.unref?.();

function darkSince() {
  const live = dutyLiveness();
  if (!live.configured || live.online) return 0;
  return dutyDarkSince || (live.beating ? now() : now() - live.lastSeenMs);
}

  return {
    maintenance, stop: () => clearInterval(timer),
    hubSend, dutyTick, wakeForAnswer, dutyLiveness, dutyQueuedEscalations, recordFailure, dutyFailures,
    get session() { return DUTY_SESSION; },
    get darkSince() { return darkSince(); },
    setSession(session) {
      DUTY_SESSION = String(session || "").slice(0, 120);
      state.dutySession = DUTY_SESSION;
      dutySeenFloor = now();
      dutyDarkSince = 0;
      markDirty();
      return DUTY_SESSION;
    },
  };
}
