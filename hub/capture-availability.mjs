import { recordPersonQuestion } from "./people.mjs";
import { orchestratorPresence } from "./orchestrator.mjs";
import { rememberCaptureWaiting } from "./capture-waiting.mjs";
import { wakeApprovedCapture } from "./capture-handoff.mjs";

const OPEN = new Set(["todo", "doing", "testing", "blocked", "failed", "stale"]);
export const CAPTURE_STATE_WRITES = new Set(["/task", "/task/update", "/capture/approve", "/policy", "/intake/file",
  "/register", "/unregister", "/status", "/send", "/capture/reply", "/requests/answer", "/requests/redirect"]);

function closeEpisode(ctx, episode, project) {
  episode.active = false;
  const request = ctx.state.tasks.find(task => task.id === episode.request);
  if (request?.status !== "done" && request) {
    const task = ctx.copyTask(request);
    task.status = "done"; task.doneAt = ctx.now(); task.updated = ctx.now(); task.open_question = null;
    task.captureThread.push({ id: ++ctx.state.seq, from: "operator", by: "hub:capture", kind: "answer",
      text: "The project no longer needs a session for these tickets.", re: task.captureThread[0].id,
      at: new Date(ctx.now()).toISOString() });
    ctx.appendCardEvent("moved", task, "hub:capture", request.status, "done");
  }
  const proposal = ctx.state.proposals.find(row => row.id === episode.proposal);
  if (proposal?.status === "pending") {
    proposal.status = "withdrawn"; proposal.decidedTs = ctx.now();
    ctx.appendEvent("proposal.withdrawn", project, "hub:capture", { proposalId: proposal.id });
  }
  ctx.markDirty();
}

function openEpisode(ctx, project, cards, meta) {
  const { state } = ctx;
  const owners = (state.capturePeople || []).filter(person => person.roles.includes("owner") &&
    (!person.projects.length || person.projects.some(p => ctx.canon(p) === project)));
  const reason = owners.length === 1 ? "" : owners.length === 0 ? `no owner on the roster for ${project}` :
    `${owners.length} owners on the roster for ${project}`;
  const text = `Project ${project} needs a session for Capture ${cards.map(card => `#${card.id}`).join(", ")}.${reason ? ` ${reason}.` : ""}`;
  const episode = meta.captureSession = { active: true, since: ctx.now(), cards: cards.map(card => card.id) };
  if (owners.length === 1) {
    const msg = { id: ++state.seq, ts: ctx.now(), from: "hub:capture", to: `person:${owners[0].id}`,
      project, kind: "ask", text: `❓ ask on #${cards[0].id}: ${text}` };
    state.messages.push(msg);
    episode.request = recordPersonQuestion(ctx, msg, owners[0]);
  } else {
    const proposal = { id: ++state.proposalSeq, project, session: "hub:capture", status: "pending", ts: ctx.now(),
      scope: text, condition: "Approved Capture tickets have no live orchestrator.",
      exclusions: "No session is started by this notice. Start the project explicitly or enable auto autonomy.",
      key: "capture.session", decidedTs: 0, decidedBy: "", note: "" };
    state.proposals.push(proposal);
    episode.proposal = proposal.id;
    ctx.appendEvent("proposal.filed", project, "hub:capture", { proposalId: proposal.id, scope: text, captureNotice: true });
  }
  ctx.appendEvent("capture.session_needed", project, "hub:capture", { text, reason, cards: episode.cards,
    request: episode.request ?? null, proposal: episode.proposal ?? null });
  ctx.markDirty();
}

// Only mutations invoke this reconciler. Reads and periodic monitoring never emit notices.
export function reconcileCaptureAvailability(ctx) {
  const projects = new Set(ctx.state.tasks.filter(task => task.source === "capture").map(task => task.project));
  for (const project of Object.keys(ctx.state.projectMeta)) {
    if (ctx.state.projectMeta[project].captureSession?.active) projects.add(project);
  }
  for (const project of projects) {
    const cards = ctx.state.tasks.filter(task => task.project === project && task.source === "capture" &&
      (task.recorded_by || task.approvedBy) && !task.needsApproval && OPEN.has(task.status));
    const meta = ctx.state.projectMeta[project] ||= {};
    const episode = meta.captureSession;
    const live = orchestratorPresence(ctx.state.peers, project, { now: ctx.now(), onlineMs: ctx.ONLINE_MS }).state !== "absent";
    if (live || !cards.length) {
      if (episode?.active) {
        closeEpisode(ctx, episode, project);
        if (live) wakeApprovedCapture(ctx, project, cards.map(card => card.id));
      }
    } else if (!episode?.active) openEpisode(ctx, project, cards, meta);
    else if (cards.some(card => !episode.cards.includes(card.id))) {
      episode.cards = cards.map(card => card.id);
      ctx.markDirty();
    }
  }
  rememberCaptureWaiting(ctx);
}
