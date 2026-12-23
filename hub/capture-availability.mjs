import { readConfig } from "../lib/project.mjs";
import { machinesSeen, startMachine } from "./capture-machine.mjs";
import { openQuestion } from "./capture-thread.mjs";
import { recordPersonQuestion } from "./people.mjs";
import { requestFor, settleRequest, trackProposal } from "./requests.mjs";
import { orchestratorPresence } from "./orchestrator.mjs";
import { rememberCaptureWaiting } from "./capture-waiting.mjs";
import { wakeApprovedCapture } from "./capture-handoff.mjs";

const BY = "hub:capture";
const OPEN = new Set(["todo", "doing", "testing", "blocked", "failed", "stale"]);
const IN_FLIGHT = new Set(["queued", "claimed"]);
export const CAPTURE_STATE_WRITES = new Set(["/task", "/task/update", "/task/try-answer", "/capture/approve", "/policy", "/intake/file",
  "/register", "/unregister", "/status", "/send", "/capture/reply", "/requests/answer", "/requests/redirect", "/person-requests/answer",
  "/session/prompt/ack", "/session/prompt/cancel", "/crew/roster", "/project/delete", "/project/merge"]);

const MINUTE = 60_000;
// Longer than one 60s heartbeat, so a session on a Mac that just woke reports before it is replaced.
const SETTLE_MS = Number(process.env.RELAY_CAPTURE_SETTLE_MS || 1.5 * MINUTE);
// An opened window whose session never registers did not start.
const REPORT_MS = 10 * MINUTE;
const backoff = (count, first, max) => Math.min(first * 2 ** (count - 1), max);

const ticketList = cards => cards.map(id => `#${id}`).join(", ");
const startRow = (ctx, episode) => ctx.state.sessionPrompts.find(row => row.id === episode.start?.id);

export function closeRequest(ctx, id, by = BY, text = "The project no longer needs a session for these tickets.") {
  const request = ctx.state.tasks.find(task => task.id === id);
  if (!request || request.status === "done") return;
  const task = ctx.copyTask(request);
  const question = openQuestion(task.captureThread);
  task.status = "done"; task.doneAt = ctx.now(); task.updated = ctx.now(); task.open_question = null;
  if (question) {
    task.captureThread.push({ id: ++ctx.state.seq, from: "operator", by, kind: "answer", text, re: question.id,
      at: new Date(ctx.now()).toISOString() });
    settleRequest(requestFor(ctx.state, "question", question.id), { state: "withdrawn", outcome: { text }, by, at: ctx.now() });
  }
  ctx.appendCardEvent("moved", task, by, request.status, "done");
  ctx.markDirty();
}

function withdrawProposal(ctx, proposal) {
  proposal.status = "withdrawn"; proposal.decidedTs = ctx.now();
  trackProposal(ctx.state, proposal);
  ctx.appendEvent("proposal.withdrawn", proposal.project, BY, { proposalId: proposal.id });
  ctx.markDirty();
}

// Requests, proposals and starts that no open episode stands behind: the session came back, the
// project was deleted or merged, or an older hub filed one per absence (#17661).
function withdrawLeftovers(ctx) {
  const { state } = ctx;
  const open = Object.values(state.projectMeta).map(meta => meta.captureSession).filter(episode => episode?.active);
  const asking = open.filter(episode => episode.told);
  for (const task of [...state.tasks]) {
    if (task.kind === "request" && task.by === BY && !asking.some(episode => episode.request === task.id)) closeRequest(ctx, task.id);
  }
  for (const proposal of state.proposals) {
    if (proposal.session === BY && proposal.status === "pending" && !asking.some(episode => episode.proposal === proposal.id)) {
      withdrawProposal(ctx, proposal);
    }
  }
  for (const row of state.sessionPrompts) {
    if (row.by === BY && row.action === "start" && row.status === "queued" && !open.some(episode => episode.start?.id === row.id)) {
      ctx.cancelPrompt(row, BY);
    }
  }
}

function fileRequest(ctx, project, episode, owner, text) {
  const { state } = ctx;
  const current = state.tasks.find(task => task.id === episode.request);
  if (episode.told && current) {
    if (current.status !== "done") ctx.copyTask(current).title = text.slice(0, 200);
    return;
  }
  const same = current && episode.asked?.length === episode.cards.length && episode.asked.every(id => episode.cards.includes(id));
  const from = current?.status;
  const msg = { id: ++state.seq, ts: ctx.now(), from: BY, to: `person:${owner.id}`,
    project, kind: "ask", text: `❓ ask on #${same ? current.id : episode.cards[0]}: ${text}` };
  state.messages.push(msg);
  episode.request = recordPersonQuestion(ctx, msg, owner);
  episode.asked = episode.cards;
  if (!same) return;
  const task = state.tasks.find(row => row.id === episode.request);
  task.title = text.slice(0, 200);
  ctx.appendCardEvent("moved", task, BY, from, "todo");
}

function fileProposal(ctx, project, episode, text) {
  const { state } = ctx;
  let proposal = state.proposals.find(row => row.id === episode.proposal);
  if (proposal?.status === "pending") { proposal.scope = text; trackProposal(state, proposal); return; }
  if (proposal && proposal.status !== "withdrawn") return;
  if (!proposal) {
    proposal = { id: ++state.proposalSeq, project, session: BY, ts: ctx.now(),
      condition: "Approved Capture tickets have no live orchestrator.",
      exclusions: "Deciding this does not start a session. Trantor keeps trying, or start the project yourself.",
      key: "capture.session", note: "" };
    state.proposals.push(proposal);
    episode.proposal = proposal.id;
  }
  Object.assign(proposal, { status: "pending", scope: text, decidedTs: 0, decidedBy: "" });
  trackProposal(state, proposal);
  ctx.appendEvent("proposal.filed", project, BY, { proposalId: proposal.id, scope: text, captureNotice: true });
}

// One notice per episode and cause. A repeat only refreshes the open request.
function reportNotStarted(ctx, project, episode, cause, reason) {
  const owners = (ctx.state.capturePeople || []).filter(person => person.roles.includes("owner") &&
    (!person.projects.length || person.projects.some(p => ctx.canon(p) === project)));
  const roster = owners.length === 1 ? "" : owners.length === 0 ? `no owner on the roster for ${project}` :
    `${owners.length} owners on the roster for ${project}`;
  const text = `Could not start ${project} for Capture ${ticketList(episode.cards)}: ${reason}.${roster ? ` ${roster}.` : ""}`;
  if (owners.length === 1) fileRequest(ctx, project, episode, owners[0], text);
  else fileProposal(ctx, project, episode, text);
  const known = episode.told === cause;
  episode.told = cause;
  ctx.markDirty();
  if (!known) ctx.appendEvent("capture.session_needed", project, BY, { text, reason, cards: episode.cards,
    request: episode.request ?? null, proposal: episode.proposal ?? null });
}

// The CLI prints its error last.
function failureReason(row) {
  const line = String(row.error || row.output || "").split("\n").map(part => part.trim()).findLast(Boolean);
  return (line || "the Mac gave no reason").replace(/\.+$/, "").slice(0, 160);
}

function settleStart(ctx, project, episode) {
  const row = startRow(ctx, episode);
  if (IN_FLIGHT.has(row?.status) || (row?.status === "done" && ctx.now() - row.ackedAt < REPORT_MS)) return;
  episode.start = null;
  ctx.markDirty();
  if (row?.status === "cancelled") episode.declined = true;
  else if (row?.status === "done" || row?.status === "failed") {
    episode.failures += 1;
    episode.holdUntil = ctx.now() + backoff(episode.failures, 60 * MINUTE, 24 * 60 * MINUTE);
    reportNotStarted(ctx, project, episode, "failed", row.status === "failed" ? failureReason(row) :
      "the window opened but no session reported in");
  } else {
    // Nobody claimed it, or the Mac slept part way. Not worth telling anyone.
    episode.tries += 1;
    episode.retryAt = ctx.now() + backoff(episode.tries, 5 * MINUTE, 60 * MINUTE);
  }
}

function sightMachine(ctx, episode, machine, seen) {
  if (episode.machine !== machine) { episode.machine = machine; episode.seen = seen; return; }
  const gap = seen - episode.seen;
  if (gap > ctx.ONLINE_MS) { episode.backAt = ctx.now(); ctx.markDirty(); }
  if (gap > 3 * ctx.ONLINE_MS) episode.retryAt = 0;
  episode.seen = Math.max(episode.seen, seen);
}

function advance(ctx, project, episode, machines) {
  const machine = startMachine(ctx, project, machines);
  const seen = machines.get(machine)?.seen ?? 0;
  // Always tracked, or a wait of our own would read as the Mac having been away.
  if (machine) sightMachine(ctx, episode, machine, seen);
  if (episode.start) settleStart(ctx, project, episode);
  if (episode.start || episode.declined) return;
  if (ctx.state.sessionPrompts.some(row => row.project === project && row.action === "start" && IN_FLIGHT.has(row.status))) return;
  const time = ctx.now();
  if (!machine) {
    if (time - episode.since >= SETTLE_MS) reportNotStarted(ctx, project, episode, "machine", "no machine is known for this project");
    return;
  }
  if (time - seen >= ctx.ONLINE_MS || time - Math.max(episode.since, episode.backAt) < SETTLE_MS) return;
  if (time < Math.max(episode.holdUntil, episode.retryAt, episode.restUntil)) return;
  const row = ctx.queueProjectStart({ project, machine, by: BY, existing: true, ownPermissions: true });
  if (!row) return;
  episode.start = { id: row.id, machine };
  ctx.markDirty();
}

// The request to reopen and the pause after a start carry over from the last episode.
function openEpisode(ctx, meta, ids) {
  const { cards = [], request, proposal, asked, starts = 0, restUntil = 0 } = meta.captureSession ?? {};
  const added = ids.some(id => !cards.includes(id));
  ctx.markDirty();
  return meta.captureSession = { active: true, since: ctx.now(), cards: ids, request, proposal, asked,
    starts: added ? 0 : starts, restUntil: added ? 0 : restUntil,
    start: null, told: "", declined: false, tries: 0, failures: 0, retryAt: 0, holdUntil: 0, machine: "", seen: 0, backAt: 0 };
}

function closeEpisode(ctx, project, episode, live) {
  const row = startRow(ctx, episode);
  if (row?.status === "done" || (live && row?.status === "claimed")) {
    // Tickets that outlast their session must not reopen it in a loop.
    episode.starts += 1;
    episode.restUntil = ctx.now() + backoff(episode.starts, 30 * MINUTE, 6 * 60 * MINUTE);
    ctx.appendEvent("capture.session_started", project, BY, { cards: episode.cards, machine: episode.start.machine,
      text: `Started ${project} for Capture ${ticketList(episode.cards)}.` });
  }
  episode.start = null;
  episode.active = false;
  ctx.markDirty();
}

// The hub sees frozenProjects only in its own machine's config.
function pausedOnPurpose(project, meta) {
  return meta.paused === true || meta.phase === "paused" || (readConfig().frozenProjects || []).includes(project);
}

// #17663: runs after mutations and on a timer, because an expired start and a Mac coming back are
// not mutations. A reconcile that changes nothing says nothing.
export function reconcileCaptureAvailability(ctx) {
  const { state } = ctx;
  const projects = new Set(state.tasks.filter(task => task.source === "capture").map(task => task.project));
  for (const project of Object.keys(state.projectMeta)) {
    if (state.projectMeta[project].captureSession?.active) projects.add(project);
  }
  const machines = machinesSeen(ctx);
  for (const project of projects) {
    const ids = state.tasks.filter(task => task.project === project && task.source === "capture" &&
      (task.recorded_by || task.approvedBy) && !task.needsApproval && OPEN.has(task.status)).map(task => task.id);
    const meta = state.projectMeta[project] ||= {};
    let episode = meta.captureSession;
    const live = orchestratorPresence(state.peers, project, { now: ctx.now(), onlineMs: ctx.ONLINE_MS }).state !== "absent";
    if (live) startMachine(ctx, project, machines);
    if (live || !ids.length || pausedOnPurpose(project, meta)) {
      if (!episode?.active) continue;
      closeEpisode(ctx, project, episode, live);
      if (live) wakeApprovedCapture(ctx, project, ids);
      continue;
    }
    // An episode an older hub left open only asked; it gets a start like any other.
    if (!episode?.active || episode.tries === undefined) episode = openEpisode(ctx, meta, ids);
    else if (ids.length !== episode.cards.length || ids.some(id => !episode.cards.includes(id))) {
      if (ids.some(id => !episode.cards.includes(id))) Object.assign(episode, { declined: false, holdUntil: 0, restUntil: 0, starts: 0 });
      episode.cards = ids;
      ctx.markDirty();
    }
    advance(ctx, project, episode, machines);
  }
  withdrawLeftovers(ctx);
  rememberCaptureWaiting(ctx);
}
