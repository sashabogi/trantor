// Agent-proposed permissions: the autonomy ladder made two-directional. An agent that needs more room files a
// proposal instead of assuming. A proposal without a bound is refused, a session has a few pending at most, and
// a near copy of a denied one is refused. Only the operator decides.
import { trackProposal } from "../requests.mjs";

const refuse = (code, error, extra = {}) => ({ code, error, ...extra });
const field = value => String(value || "").trim().slice(0, 300);

export function fileProposal(ctx, auth, b) {
  const { state, canon, touch, markDirty, appendEvent, now, PROPOSAL_CAP, propFp } = ctx;
  const session = String(b.session || b.by || "").slice(0, 120);
  if (!session) return refuse(400, "session required");
  if (auth?.identity && String(session) !== String(auth.identity.name || "")) return refuse(403, "session must match signer");
  const project = canon(String(b.project || state.peers[session]?.project || (session.includes(":") ? session.split(":").pop() : "")).slice(0, 80));
  const scope = field(b.scope), condition = field(b.condition), exclusions = field(b.exclusions);
  if (!scope || !condition || !exclusions) {
    return refuse(400, "a proposal must state its bound: scope (what), condition (when), exclusions (what is still NOT covered) — a permission without a bound is a blank cheque");
  }
  // Lets a tool check a grant exactly instead of matching prose. Never part of the denial fingerprint.
  const key = String(b.key || "").trim().toLowerCase().slice(0, 60);
  if (key && !/^[a-z0-9][a-z0-9._-]*$/.test(key)) return refuse(400, "key must be a slug: [a-z0-9._-]");
  const fp = propFp(scope, condition);
  const alike = p => p.project === project && propFp(p.scope, p.condition) === fp;
  const denied = state.proposals.find(p => p.status === "denied" && alike(p));
  if (denied) {
    return refuse(409, "near-duplicate of a DENIED proposal — do not re-propose; refine the bound or move on",
      { deniedId: denied.id, note: denied.note || "", decidedTs: denied.decidedTs || 0 });
  }
  const pending = state.proposals.filter(p => p.status === "pending" && p.session === session);
  const dup = pending.find(alike);
  if (dup) return { code: 200, ok: true, proposal: dup, dedup: true };
  if (pending.length >= PROPOSAL_CAP) {
    return refuse(409, `queue full: ${pending.length}/${PROPOSAL_CAP} pending for this session — withdraw one of yours to file another`,
      { pending: pending.map(p => ({ id: p.id, scope: p.scope })) });
  }
  touch(session, undefined, project, undefined, auth);
  const proposal = { id: ++state.proposalSeq, session, project, scope, condition, exclusions, key,
    status: "pending", ts: now(), decidedTs: 0, decidedBy: "", note: "" };
  state.proposals.push(proposal); if (state.proposals.length > 500) state.proposals.splice(0, 100);
  trackProposal(state, proposal);
  markDirty();
  const filed = { proposalId: proposal.id, scope, condition, exclusions };
  if (key) filed.key = key;
  appendEvent("proposal.filed", project, session, filed);
  return { code: 200, ok: true, proposal };
}

// An approval can carry an end date: a time in ms or a date. Without one it holds until it is revoked.
function endDate(value, status, now) {
  if (value === undefined || value === null) return { until: 0 };
  if (status !== "approved") return { error: "only an approval can have an end date" };
  const until = Number.isFinite(value) ? value : Date.parse(value);
  return until > now ? { until: Math.floor(until) } : { error: "until must be a date in the future" };
}

const DECIDED = {
  approved: "You may rely on it within its stated bound.",
  revoked: "This grant no longer applies — stop relying on it. You may propose a refined bound.",
  denied: "Do not re-propose this; refine the bound or move on.",
};

export function decideProposal(ctx, auth, b) {
  const { state, AUTH_MODE, scopeAllows, now, markDirty, appendEvent, hubSend } = ctx;
  const proposal = state.proposals.find(p => p.id === Number(b.id));
  if (!proposal) return refuse(404, "no such proposal");
  if (AUTH_MODE !== "off" && !scopeAllows(auth?.identity, proposal.project, "approver")) return refuse(403, "operator permission required");
  // Revoking is not a denial: it leaves no denial memory, so the agent may propose a refined bound later.
  if (b.status === "revoked") {
    if (proposal.status !== "approved") return refuse(409, `only an approved proposal can be revoked (is ${proposal.status})`, { proposal });
  } else if (proposal.status !== "pending") return refuse(409, `already ${proposal.status}`, { proposal });
  if (!Object.hasOwn(DECIDED, String(b.status))) return refuse(400, "status must be 'approved', 'denied' or 'revoked'");
  const { until, error } = endDate(b.until, b.status, now());
  if (error) return refuse(400, error);
  Object.assign(proposal, { status: b.status, decidedTs: now(), note: String(b.note || "").slice(0, 300),
    decidedBy: String(auth?.identity?.name || b.by || "").slice(0, 120) });
  if (until) proposal.until = until;
  trackProposal(state, proposal);
  markDirty();
  const { id, project, session, scope, status, note, decidedBy } = proposal;
  const decided = { proposalId: id, scope, status, note };
  if (until) decided.until = until;
  appendEvent("proposal.decided", project, decidedBy, decided);
  // A decision the proposer never hears about is one it will act around.
  hubSend(session, `📜 proposal #${id} ${status.toUpperCase()}${note ? `: ${note}` : ""} — scope was "${scope}". ${DECIDED[status]}${
    until ? ` It ends at ${new Date(until).toISOString()}.` : ""}`, project);
  return { code: 200, ok: true, proposal };
}

export function withdrawProposal(ctx, auth, b) {
  const { state, now, markDirty, appendEvent } = ctx;
  const proposal = state.proposals.find(p => p.id === Number(b.id));
  if (!proposal) return refuse(404, "no such proposal");
  if (proposal.status !== "pending") return refuse(409, `already ${proposal.status}`, { proposal });
  // A signed request must be the proposer; an unsigned one (warn, off) must claim it.
  const claimant = String(auth?.identity?.name || b.session || b.by || "").slice(0, 120);
  if (claimant !== proposal.session) return refuse(403, "only the proposing session may withdraw");
  Object.assign(proposal, { status: "withdrawn", decidedTs: now(), decidedBy: proposal.session });
  trackProposal(state, proposal);
  markDirty();
  appendEvent("proposal.withdrawn", proposal.project, proposal.session, { proposalId: proposal.id, scope: proposal.scope });
  return { code: 200, ok: true, proposal };
}

const inForce = (proposal, now) => proposal.status === "approved" && !(proposal.until && proposal.until <= now);

// What a tool or session may rely on: a revoked or ended grant is gone from here first.
function grantView(p) {
  const view = { id: p.id, session: p.session, project: p.project, scope: p.scope, condition: p.condition,
    exclusions: p.exclusions, key: p.key || "", decidedBy: p.decidedBy, decidedTs: p.decidedTs, note: p.note || "" };
  if (p.until) view.until = p.until;
  return view;
}

const WRITES = { "/propose": fileProposal, "/proposal/decide": decideProposal, "/proposal/withdraw": withdrawProposal };

export async function routeProposals({ req, res, q, P, auth, ctx }) {
  const { state, body, json, canon, filterReadable, now } = ctx;
  if (req.method === "POST" && Object.hasOwn(WRITES, P)) {
    const { code, ...answer } = WRITES[P](ctx, auth, await body(req));
    return json(res, code, answer);
  }
  if (req.method !== "GET" || (P !== "/proposals" && P !== "/grants")) return false;
  const project = q.project ? canon(String(q.project).slice(0, 80)) : "";
  const readable = rows => filterReadable(auth, rows, p => p.project || "");
  const asked = state.proposals.filter(p => (!project || p.project === project) && (!q.session || p.session === q.session));
  if (P === "/proposals") {
    return json(res, 200, { proposals: readable(asked.filter(p => !q.status || p.status === q.status)).slice(-200),
      pendingCount: readable(state.proposals.filter(p => p.status === "pending")).length });
  }
  const at = now();
  return json(res, 200, { grants: readable(asked.filter(p => inForce(p, at) &&
    (!q.key || (p.key || "") === String(q.key).toLowerCase()))).slice(-200).map(grantView) });
}
