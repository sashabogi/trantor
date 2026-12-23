/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: Auth normalizes untrusted request and persisted identity shapes at their established hub boundary; this split preserves those guards unchanged. */
import { verifyRequest, verifyEndorsement, HDR } from "../lib/identity.mjs";
import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { timingSafeEqual, randomBytes } from "node:crypto";
import { publicView } from "../lib/identity.mjs";
import { IDENTITY_KINDS } from "../lib/store-contract.mjs";
import { hasContractText } from "../lib/turn-policy.mjs";
import { namedRequest } from "./requests.mjs";

export function createAuthRuntime({ state, markDirty, AUTH_MODE, SUPERSEDE_GRACE_MS, LOOPBACK_BIND, ENROLL_MODE, seenNonces = new Map(), diagnostics = null }) {
const now = () => Date.now();
// Request-body limits depend on the supported route envelope.
const BODY_CAP_DEFAULT = 4 * 1024 * 1024;
const BODY_CAP_PROMPT = 16 * 1024 * 1024;
// More than 100x the measured 115,194-byte desktop snapshot.
const BODY_CAP_OWNER_CHAT = 16 * 1024 * 1024;
const OWNER_BODY_CAPS = new Map([
  ["/session/chat", BODY_CAP_OWNER_CHAT],
  ["/handoff", BODY_CAP_DEFAULT], ["/task", BODY_CAP_DEFAULT], ["/task/update", BODY_CAP_DEFAULT],
]);
function bodyCap(P) { return P === "/advise" ? 1024 * 1024 : P === "/session/prompt" ? BODY_CAP_PROMPT : BODY_CAP_DEFAULT; }
function ownerBodyCap(req, P) {
  const cap = OWNER_BODY_CAPS.get(P) || bodyCap(P);
  if (cap <= bodyCap(P) || !Object.values(HDR).every(h => req.headers[h])) return bodyCap(P);
  // Header identity is only a read-budget hint. Larger bodies require strict owner auth before parsing.
  const identity = findIdentity(req.headers[HDR.pubkey]) || findIdentity(req.headers["x-trantor-durable"]);
  return identity?.scopes?.some(s => s.role === "owner") ? cap : bodyCap(P);
}
function rawBody(req, maxBytes = BODY_CAP_DEFAULT) {
  if (req._bodyTooLarge) return Promise.resolve(undefined);
  if (req._rawBody !== undefined) return Promise.resolve(req._rawBody);
  return new Promise(r => {
    let d = "", bytes = 0, done = false;
    const decoder = new StringDecoder("utf8");
    const finish = (v) => { if (!done) { done = true; r(v); } };
    req.on("data", c => {
      if (done) return;
      bytes += c.length;
      if (bytes > maxBytes) {
        req._bodyTooLarge = true;
        finish(undefined);
        req.resume();   // keep draining (and discarding) so the socket can close cleanly
        return;
      }
      d += decoder.write(c);
    });
    req.on("end", () => { if (!req._bodyTooLarge) { req._bodyBytes = bytes; req._rawBody = d + decoder.end(); finish(req._rawBody); } });
    req.on("error", () => finish(undefined));
  });
}
async function body(req, maxBytes = BODY_CAP_DEFAULT) {
  if (req._bodyTooLarge) return undefined;
  if (req._jsonBody !== undefined) return req._jsonBody;
  const d = await rawBody(req, maxBytes);
  if (d === undefined) return undefined;
  try { req._jsonBody = d ? JSON.parse(d) : {}; } catch { req._jsonBody = {}; }
  return req._jsonBody;
}
function json(res, code, obj) {
  if (res.headersSent || res.writableEnded || res.destroyed) return false;
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
  const payload = JSON.stringify(obj);
  diagnostics?.recordStep("response.serialize", Buffer.byteLength(payload));
  res.end(payload);
  return true;
}
// Canonical project name: follow the alias chain so historically-divergent keys
// (e.g. "example-nested" → "example-container.invalid") fold into one lane on every read AND
// write. Cycle-guarded. Empty/"all" pass through untouched.
function canon(name) {
  let n = String(name || "").slice(0, 80);
  const seen = new Set();
  while (n && state.aliases[n] && !seen.has(n)) { seen.add(n); n = state.aliases[n]; }
  return n;
}
// Fingerprint for collapsing auto cost-tracking sub-agent cards: every SubagentStop posts one card,
// and infra sub-agents (session recall / last-handoff) fire EVERY session, so left un-deduped they
// pile into hundreds of near-identical cards. Normalize the title (the agentType prefix is part of it)
// so identical sub-agent invocations map to one rolling card.
function subFp(title) {
  return String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
}
// Governance (agent-proposed permissions): pending-per-session cap, and the normalized fingerprint
// the denial memory compares against. scope+condition define WHAT is being asked; exclusions are
// deliberately left out of the fingerprint so narrowing the exclusions alone cannot dodge a denial.
const PROPOSAL_CAP = Number(process.env.RELAY_PROPOSAL_CAP || 3);
const propFp = (scope, condition) => `${scope} ${condition}`.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
let HUB_VERSION = ""; try { HUB_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || ""; } catch {}
// dependency-free semver compare: -1 if a<b, 0 if equal, 1 if a>b (numeric parts only)
function cmpSemver(a, b) {
  const pa = String(a).split(".").map(n => parseInt(n, 10) || 0), pb = String(b).split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) < (pb[i] || 0)) return -1; if ((pa[i] || 0) > (pb[i] || 0)) return 1; }
  return 0;
}
const AUTH_HEADERS = ["x-trantor-pubkey", "x-trantor-sig", "x-trantor-ts", "x-trantor-nonce"];
const PUBLIC_ENDPOINTS = new Set(["/", "/ui", "/health", "/enroll"]);
const OWNER_ENDPOINTS = new Set(["/project/delete", "/sweep", "/reconcile", "/invite", "/policy", "/session/prompts", "/session/prompt/claim", "/session/prompt/ack", "/session/attachment"]);
const APPROVER_ENDPOINTS = new Set(["/review/decision", "/capture/approve", "/session/control", "/task/try-answer"]);
// #17873: these reach a session as the operator's own words. An agent key may not, whatever its role.
const PERSON_ENDPOINTS = new Set(["/session/prompt", "/session/answer", "/session/prompt/cancel", "/session/control",
  "/capture/reply", "/requests/answer"]);
const DEVICE_ENDPOINTS = new Set(["/device/register", "/device/unregister", "/devices", "/device/live-activity/register", "/device/live-activity/unregister"]);
// These reads apply project/signer checks to every returned row or stream frame.
const FILTERED_READ_ENDPOINTS = new Set(["/peers", "/tasks", "/events", "/inbox", "/poll", "/peer", "/card", "/stream", "/history", "/projects", "/handoffs", "/recent", "/claims", "/proposals", "/grants", "/focus", "/holds", "/verify-gates", "/telemetry/turns", "/telemetry/attempts", "/capacity", "/learning", "/requests", "/person-requests"]);
// Fleet inventory is deliberately shared; capacity filters its per-seat telemetry separately.
const SHARED_READ_ENDPOINTS = new Set(["/crew/roster", "/machines/health"]);
// A project supplied in the payload must not turn a fleet operation into a project operation.
const HUB_OWNER_ENDPOINTS = new Set(["/overseer/duty", "/policy", "/lesson/update", "/keys/usage", "/intake", "/intake/announce", "/intake/file", "/people", "/requests/answer", "/requests/redirect"]);
const HUB_ENDPOINTS = new Set(["/overseer/status", "/balances", "/usage/claude", "/subagent-recost", "/economics", "/crew/roster"]);
// every enrolled session publishes and reads these fleet figures; a wildcard-only rule froze usage (#15114)
const FLEET_SHARED_ENDPOINTS = new Set(["/overseer/status", "/balances", "/usage/claude", "/subagent-recost", "/economics"]);
const READ_ENDPOINTS = new Set(["/peers", "/tasks", "/events", "/inbox", "/peer", "/card", "/stream", "/history", "/projects", "/catchup", "/phases", "/recent", "/handoffs", "/verify-gates", "/claims", "/proposals", "/grants", "/overseer/context", "/overseer/status", "/session/chat", "/session/prompt", "/session/prompts/status", "/crew/roster", "/machines/health"]);
const roleRank = { read: 1, write: 2, approver: 3, owner: 4 };
const hasAuthHeaders = (req) => AUTH_HEADERS.some(h => !!req.headers[h]);
const authPath = (u) => `${u.pathname}${u.search || ""}`;
function cleanScope(s) {
  if (!s || typeof s !== "object") return null;
  const project = canon(String(s.project || s.proj || "*").slice(0, 80)) || "*";
  const role = ["read", "write", "approver", "owner"].includes(s.role) ? s.role : "read";
  return { project, role };
}
function defaultScopesFor(identity, b) {
  const explicit = Array.isArray(b.scopes) ? b.scopes.map(cleanScope).filter(Boolean) : [];
  if (explicit.length) return explicit.slice(0, 20);
  const name = String(b.name || identity.name || "");
  const project = canon(String(b.project || (name.includes(":") ? name.split(":").pop() : "*")).slice(0, 80)) || "*";
  const role = ["read", "write", "approver", "owner"].includes(b.role) ? b.role : (String(b.kind || identity.kind || "") === "agent" ? "write" : "owner");
  return [{ project, role }];
}
function findIdentity(pubkey) {
  const id = state.identities?.[pubkey];
  if (!id || id.revoked) return null;
  return id;
}
function scopeAllows(identity, project, minRole) {
  if (!identity) return false;
  const need = roleRank[minRole] || roleRank.read;
  const proj = canon(project || "");
  for (const s of identity.scopes || []) {
    const role = roleRank[s.role] || 0;
    if (role >= need && (s.project === "*" || (proj && canon(s.project) === proj))) return true;
  }
  return false;
}
// The configured duty seat is a hub-level service identity, not a project participant. It must
// inspect every project this hub serves and deliver escalations into those projects; requiring a
// pairwise policy link turns every newly-added project into a silent wake-chain outage. The exact
// configured session is authoritative. `hub:duty` is the hub's own pseudo-identity.
function isDutyIdentity(auth) {
  const name = String(auth?.identity?.name || "");
  return !!name && (name === "hub:duty" || name === String(state.dutySession || ""));
}
const canRead = (auth, project) => AUTH_MODE !== "enforce" && !auth?.identity
  ? true
  : isDutyIdentity(auth) || scopeAllows(auth?.identity, project, "read");
function projectFromRequest(P, q, b, method) {
  if (HUB_OWNER_ENDPOINTS.has(P) || HUB_ENDPOINTS.has(P)) return "";
  const gitPolicyPath = /^\/projects\/([^/]+)\/(?:git-policy|checks)$/.exec(P);
  if (gitPolicyPath) {
    try { return canon(decodeURIComponent(gitPolicyPath[1])); }
    catch { return ""; }
  }
  if (P === "/task/update" || P === "/task/checklist-toggle" || P === "/card" || P === "/capture/approve"
      || P === "/task/try-answer") {
    const t = state.tasks.find(x => x.id === Number(b?.id ?? q?.id));
    // A missing card has no project to authorize; admit its declared project only to return 404.
    if (!t && P === "/task/update") return canon(b?.project || "");
    return t?.project || "";
  }
  if (P === "/send") {
    const from = String(b?.from || "");
    const fromProj = state.peers[from]?.project || (from.includes(":") ? from.split(":").pop() : "");
    return canon(String(b?.project || fromProj || "").slice(0, 80));
  }
  if (P === "/person-requests/answer") return namedRequest(state, b ?? {})?.project || "";
  if (P === "/project/merge") return canon(String(b?.to || b?.from || "").slice(0, 80));
  if (P === "/status" || P === "/contracts") {
    const session = String(b?.session || q?.session || "");
    return canon(b?.project || q?.project || state.peers[session]?.project || (session.includes(":") ? session.slice(session.lastIndexOf(":") + 1) : ""));
  }
  // decide/withdraw carry only an id — authorization must run against the PROPOSAL's project, or a
  // project-scoped owner could decide any proposal on the hub through the empty-project wildcard.
  if (P === "/proposal/decide" || P === "/proposal/withdraw") {
    const p = state.proposals.find(x => x.id === Number(b?.id ?? q?.id));
    return p?.project || "";
  }
  // claim/ack/cancel and the single-prompt GET carry only an id — authorization runs against the
  // PROMPT's project (#12129); the attachment download is keyed the same way. POST
  // /session/prompt is the exception: it CREATES a row in b.project, so an id in the body must
  // not borrow an existing row's project to write elsewhere (#12161 review).
  if (P === "/session/prompt" || P === "/session/prompt/claim" || P === "/session/prompt/ack" || P === "/session/prompt/cancel" || P === "/session/attachment") {
    if (P === "/session/prompt" && method === "POST") return canon(String(b?.project || q?.project || "").slice(0, 80));
    const pr = (state.sessionPrompts || []).find(x => x.id === Number(b?.id ?? q?.id));
    if (pr) return pr.project || "";
    if (P !== "/session/prompt") return "";
  }
  return canon(String(b?.project || q?.project || "").slice(0, 80));
}
// Cross-project actions require a declared link or the operator identity, even with wildcard scopes (#6228).
const CROSS_PROJECT_ENDPOINTS = new Set(["/send", "/task", "/task/update", "/register", "/invite", "/dispatch", "/lesson"]);
function projectsLinked(a, b) {
  if (!a || !b || a === b) return true;
  return overseerPolicy().links.some(l => {
    const ps = (l.projects || []).map(p => canon(p));
    return ps.includes(a) && ps.includes(b);
  });
}
// #17737: a project the owner opened to everyone, such as the one that looks after the rest. Any agent
// may find it and exchange messages with its orchestrator, not its seats. Work orders, boards and
// files still need a link.
function openMessage(home, target, message) {
  const { open } = overseerPolicy();
  const orchestrator = session => state.peers[String(session || "")]?.kind === "orch";
  return ((open.includes(target) && orchestrator(message.to)) || (open.includes(home) && orchestrator(message.from))) && ["", "delivery", "ask", "status"].includes(String(message.kind || "")) &&
    !hasContractText(String(message.text || ""));
}
function overseerPolicy() {
  const policy = state.orgPolicy && typeof state.orgPolicy === "object" ? state.orgPolicy : {};
  return { autonomy: { "*": 2, ...(policy.autonomy || {}) }, links: Array.isArray(policy.links) ? policy.links : [],
    open: Array.isArray(policy.open) ? policy.open : [] };
}
// "projPair-a" is an INSTANCE of "projPair", not a different project: the shorter name is a prefix
// of the longer and the remainder starts with a separator, not another project's first letter.
function instanceOfProject(a, b) {
  const [lo, hi] = a.length <= b.length ? [a, b] : [b, a];
  return hi.length > lo.length && hi.startsWith(lo) && !/[a-z0-9]/i.test(hi[lo.length]);
}
// Enrollment identifies instance sessions; a conflicting suffix stays stricter. Wildcard identities keep the suffix fence (#6446).
function callerProject(auth) {
  const name = String(auth?.identity?.name || "");
  const suffix = name.includes(":") ? canon(name.slice(name.lastIndexOf(":") + 1)) : "";
  const scoped = [...new Set((auth?.identity?.scopes || [])
    .map(s => canon(String(s?.project || "")))
    .filter(p => p && p !== "*"))];
  if (scoped.length === 1 && (!suffix || suffix === scoped[0] || instanceOfProject(suffix, scoped[0]))) return scoped[0];
  return suffix;
}
function crossProjectTarget(P, b) {
  if (P === "/send") {
    if (!b?.to || b.to === "all") return "";
    if (String(b.to).startsWith("person:")) return canon(String(b.project || ""));
    const to = String(b.to);
    return canon(state.peers[to]?.project || (to.includes(":") ? to.slice(to.lastIndexOf(":") + 1) : ""));
  }
  if (P === "/task" || P === "/register" || P === "/dispatch" || P === "/lesson") return canon(String(b?.project || "").slice(0, 80));
  if (P === "/task/update") {
    const t = state.tasks.find(x => x.id === Number(b?.id));
    return t?.project || "";
  }
  if (P === "/invite") {
    // an invite MINTS access into whatever project(s) its scopes name — a wildcard scope names none.
    const scopes = Array.isArray(b?.scopes) ? b.scopes : [];
    return scopes.map(s => canon(String(s?.project || ""))).find(p => p && p !== "*") || "";
  }
  return "";
}
function crossProjectGuard(auth, P, b) {
  if (!CROSS_PROJECT_ENDPOINTS.has(P) || AUTH_MODE === "off" || !auth?.identity) return { ok: true };
  // Human operators need global owner scope; agents retain their separate home-project fence.
  if (auth.identity.kind === "human" && scopeAllows(auth.identity, "", "owner")) return { ok: true };
  if (P === "/send" && isDutyIdentity(auth)) return { ok: true }; // fleet escalation delivery
  const home = callerProject(auth);
  const target = crossProjectTarget(P, b);
  if (!home) return !target || scopeAllows(auth.identity, target, "write")
    ? { ok: true } : { ok: false, code: 403, error: "cross-project: target is outside the signer's scopes" };
  if (!target || target === home || projectsLinked(home, target)) return { ok: true };
  if (P === "/send" && openMessage(home, target, b)) return { ok: true };
  return { ok: false, code: 403,
    error: `cross-project: ${home} may not act on ${target} — cross-project action is a breach unless the operator linked the projects. ${overseerPolicy().open.length
      ? `Message ${overseerPolicy().open.join(" or ")} with what you need and why; it can link them.`
      : `Run: trantor policy link ${home} ${target} --reason "<why>"`}` };
}
// Supersession lasts while its claimant is live, with startup grace; legacy claims defer to another live instance.
function supersessionActive(rec) {
  if (rec?.retired) return true;
  if (!rec?.superseded) return false;
  const cut = now() - SUPERSEDE_GRACE_MS;
  const insts = Object.values(state.instances || {});
  if (rec.supersededBy) {
    const claimant = insts.find(i => i.name === rec.name && i.instanceId === rec.supersededBy);
    // Claimant not seen YET — the owner can supersede on a session's behalf before its first signed
    // request. Honour the claim for one grace window measured from the CLAIM, so a booting successor
    // still lands its baton, but one that never arrives lapses like one that died.
    if (!claimant) return rec.superseded > cut;
    return (claimant.lastSeen || 0) > cut;
  }
  return insts.some(i => i !== rec && i.name === rec.name && !i.superseded && (i.lastSeen || 0) > cut);
}
async function authenticate(req, path, strict = false) {
  if (["/notification/resolve", "/device/live-activity/register", "/device/live-activity/unregister"].includes(path.split("?")[0])) strict = true;
  if (AUTH_MODE === "off" && !strict) return { ok: true, mode: AUTH_MODE, trusted: true };
  const signed = hasAuthHeaders(req);
  if (!signed) {
    if (AUTH_MODE === "warn" && !strict) {
      process.stderr.write(`[trantor] auth warn: unsigned ${req.method} ${path}\n`);
      return { ok: true, mode: AUTH_MODE, trusted: false, warning: "unsigned" };
    }
    return { ok: false, code: 401, error: "signature required" };
  }
  const raw = req.method === "GET" || req.method === "HEAD" ? undefined : await rawBody(req);
  // Auth warn mode annotates signature, replay and enrollment failures; enforce mode rejects them.
  const soft = (warning) => AUTH_MODE === "warn" && !strict
    ? { ok: true, mode: AUTH_MODE, trusted: false, warning }
    : { ok: false, code: 401, error: warning };
  const verified = verifyRequest({ headers: req.headers, method: req.method, path, body: raw });
  if (!verified.ok) return soft(verified.reason || "bad signature");
  const nonceKey = `${verified.pubkey}:${verified.nonce}`;
  for (const [k, ts] of seenNonces) if (Math.abs(now() - ts) > 120000) seenNonces.delete(k);
  if (seenNonces.has(nonceKey)) return soft("replay");
  seenNonces.set(nonceKey, verified.ts);
  if (seenNonces.size > 10000) seenNonces.delete(seenNonces.keys().next().value);
  // Instance-subkey path: when the three endorsement headers ride
  // along, x-trantor-pubkey was the INSTANCE key (whose signature we just verified). Verify that the
  // claimed DURABLE key endorsed it, then authenticate AS the durable identity — the instance mints
  // no authority of its own; it is the durable identity, time-boxed to one session.
  const h = (k) => req.headers[k] ?? "";
  const durableHdr = h("x-trantor-durable"), instId = h("x-trantor-inst");
  if (durableHdr && instId) {
    const endorsed = verifyEndorsement({
      durablePubkey: durableHdr, instancePubkey: verified.pubkey, instanceId: instId,
      createdAt: state.instances?.[verified.pubkey]?.createdAt || Number(h("x-trantor-inst-ts")) || 0,
      endorsement: h("x-trantor-endorse"),
    });
    if (!endorsed) return soft("bad endorsement");
    const identity = findIdentity(durableHdr);
    if (!identity) return soft("unknown identity");
    if (!state.instances || typeof state.instances !== "object") state.instances = {};
    const rec = state.instances[verified.pubkey] ||
      { durable: durableHdr, instanceId: instId, name: identity.name || "", firstSeen: now(),
        createdAt: Number(h("x-trantor-inst-ts")) || now(), superseded: false };
    rec.lastSeen = now();
    identity.lastSeen = now();
    state.instances[verified.pubkey] = rec; markDirty();
    return { ok: true, mode: AUTH_MODE, trusted: true, pubkey: durableHdr, identity,
             instanceId: instId, instancePubkey: verified.pubkey,
             get retired() { return !!rec.retired; },
             get superseded() { return supersessionActive(rec); } };
  }
  const identity = findIdentity(verified.pubkey);
  if (!identity) return soft("unknown identity");
  identity.lastSeen = now();
  markDirty();
  return { ok: true, mode: AUTH_MODE, trusted: true, pubkey: verified.pubkey, identity };
}
function authorize(auth, method, P, project) {
  if (auth?.retired && method !== "GET") return { ok: false, code: 409, error: "orchestrator instance retired by switch" };
  if (AUTH_MODE === "off" || PUBLIC_ENDPOINTS.has(P)) return { ok: true };
  if (auth?.warning && AUTH_MODE === "warn") return { ok: true };
  if (!auth?.identity) return { ok: false, code: 401, error: "signature required" };
  if (method === "POST" && PERSON_ENDPOINTS.has(P) && auth.identity.kind !== "human") {
    return { ok: false, code: 403, error: "only a person can write as the operator or answer for one" };
  }
  // Device management is self-keyed, not project-scoped; the route enforces the signer boundary.
  if (DEVICE_ENDPOINTS.has(P)) return { ok: true };
  // The policy route filters links to the enrolled caller's scopes. Writes remain owner-only.
  if (method === "GET" && P === "/policy") return { ok: true };
  const need = OWNER_ENDPOINTS.has(P) || HUB_OWNER_ENDPOINTS.has(P) ? "owner" : APPROVER_ENDPOINTS.has(P) ? "approver"
    : (method === "POST" ? "write" : (READ_ENDPOINTS.has(P) ? "read" : "read"));
  if (isDutyIdentity(auth) && (need === "read" || P === "/send" || P === "/duty/failure")) return { ok: true };
  if (HUB_OWNER_ENDPOINTS.has(P) || HUB_ENDPOINTS.has(P)) project = "";
  // Admission to these handlers is not authorization over an unspecified project: they
  // enforce row visibility, signer ownership, or the supersession identity boundary themselves.
  const checkedByRoute = method === "GET" && (FILTERED_READ_ENDPOINTS.has(P) || SHARED_READ_ENDPOINTS.has(P) || P === "/session/prompts" || P === "/notification/resolve")
    || method === "POST" && ["/instance/supersede", "/instance/unretire", "/telemetry/turns", "/delivered", "/hold/decide", "/project/start", "/crew/command"].includes(P)
    || P.startsWith("/dispatch/") || P.startsWith("/dispatcher/");
  if (!project && (checkedByRoute || FLEET_SHARED_ENDPOINTS.has(P))) {
    return auth.identity.scopes.some(s => scopeAllows(auth.identity, s.project, need))
      ? { ok: true } : { ok: false, code: 403, error: "forbidden" };
  }
  if (!project && P === "/lesson") project = callerProject(auth);
  return scopeAllows(auth.identity, project, need) ? { ok: true } : { ok: false, code: 403, error: "forbidden" };
}
function filterReadable(auth, rows, projectOf) {
  if (AUTH_MODE !== "enforce" && !auth?.identity) return rows;
  return rows.filter(row => canRead(auth, projectOf(row)));
}
// Declared links permit mutual roster discovery without granting broader read or write access.
function canDiscover(auth, project) {
  if (canRead(auth, project)) return true;
  const proj = canon(project || "");
  if (!proj) return false;
  const { links, open } = overseerPolicy();
  if (auth?.identity && (open.includes(proj) || open.includes(callerProject(auth)))) return true;
  for (const l of links) {
    const ps = (l.projects || []).map(p => canon(p));
    if (ps.includes(proj) && ps.some(p => p !== proj && canRead(auth, p))) return true;
  }
  return false;
}
function filterDiscoverable(auth, rows, projectOf) {
  if (AUTH_MODE !== "enforce" && !auth?.identity) return rows;
  return rows.filter(row => canDiscover(auth, projectOf(row)));
}
function inboxReadable(auth, msg, session) {
  if (msg.to === session) return !auth?.identity || String(auth.identity.name || "") === String(session || "");
  return canRead(auth, msg.project || "");
}
function canUseInboxSession(auth, session) {
  return !auth?.identity || String(auth.identity.name || "") === String(session || "");
}

  function handleEnrollment({ req, res, P, u, b0, inviteOnly = false }) {
    if (req.method !== "POST" || P !== "/enroll") return false;
    const raw = req._rawBody || "";
    const verified = verifyRequest({ headers: req.headers, method: req.method, path: authPath(u), body: raw });
    if (!verified.ok) return json(res, 401, { error: verified.reason || "bad signature" });
    if (inviteOnly && !b0?.token) return json(res, 403, { error: "invite token required" });
    const requestedKind = String(b0.kind || "agent").slice(0, 40);
    if (!IDENTITY_KINDS.includes(requestedKind)) {
      return json(res, 400, { error: `kind must be one of: ${IDENTITY_KINDS.join(", ")}`, allowedKinds: IDENTITY_KINDS });
    }
    const existing = findIdentity(verified.pubkey);
    if (existing) return json(res, 200, { ok: true, identity: publicView(existing), scopes: existing.scopes || [] });
    let enrolledBy = "";
    let scopes = [];
    const token = String(b0.token || "");
    const bootstrap = String(process.env.RELAY_BOOTSTRAP_TOKEN || "");
    const noIdentitiesYet = Object.keys(state.identities || {}).length === 0;
    const tokenMatchesBootstrap = !inviteOnly && !!bootstrap && !!token && token.length === bootstrap.length &&
      timingSafeEqual(Buffer.from(token), Buffer.from(bootstrap));
    if (!inviteOnly && bootstrap && noIdentitiesYet && tokenMatchesBootstrap) {
      scopes = [cleanScope({ project: "*", role: "owner" })].filter(Boolean);
      enrolledBy = "bootstrap";
    } else if (token) {
      const invite = state.inviteTokens?.[token];
      if (!invite || invite.used || (invite.expiresAt && invite.expiresAt < now())) return json(res, 403, { error: "invalid invite" });
      // #17873: an invite made for an agent must not become a person's key.
      if (invite.kind && invite.kind !== "human" && requestedKind === "human") return json(res, 403, { error: "this invite is not for a person" });
      scopes = Array.isArray(invite.scopes) ? invite.scopes.map(cleanScope).filter(Boolean) : [];
      invite.used = true; invite.usedAt = now(); invite.pubkey = verified.pubkey; enrolledBy = "invite";
    } else {
      if (!LOOPBACK_BIND || ENROLL_MODE !== "tofu") return json(res, 403, { error: "tofu enrollment refused" });
      enrolledBy = "tofu";
    }
    const identity = {
      name: String(b0.name || "").slice(0, 120) || verified.pubkey.slice(0, 16),
      kind: requestedKind, pubkey: verified.pubkey, createdAt: now(), enrolledBy, scopes,
    };
    identity.scopes = scopes.length ? scopes : defaultScopesFor(identity, b0);
    state.identities[verified.pubkey] = identity;
    markDirty();
    return json(res, 200, { ok: true, identity: publicView(identity), scopes: identity.scopes });
  }

  function handleInvite({ req, res, P, auth, b0 }) {
    if (req.method !== "POST" || P !== "/invite") return false;
    if (!auth.ok) return json(res, auth.code || 401, { error: auth.error || "unauthorized" });
    const az = authorize(auth, req.method, P, "*");
    if (!az.ok) return json(res, az.code || 403, { error: az.error || "forbidden" });
    const invitedKind = String(b0.kind || "agent").slice(0, 40);
    if (!IDENTITY_KINDS.includes(invitedKind)) {
      return json(res, 400, { error: `kind must be one of: ${IDENTITY_KINDS.join(", ")}`, allowedKinds: IDENTITY_KINDS });
    }
    const scopes = (Array.isArray(b0.scopes) ? b0.scopes : []).map(cleanScope).filter(Boolean).slice(0, 20);
    if (!scopes.length) return json(res, 400, { error: "scopes required" });
    const guard = crossProjectGuard(auth, P, { scopes });
    if (!guard.ok) return json(res, guard.code, { error: guard.error });
    const ttlSec = Math.min(Math.max(Number(b0.ttlSec) || 86400, 1), 30 * 86400);
    const token = randomBytes(32).toString("hex");
    state.inviteTokens[token] = { scopes, kind: b0.kind === undefined ? "" : invitedKind, expiresAt: now() + ttlSec * 1000, used: false,
      createdBy: auth.identity?.pubkey || "", createdAt: now() };
    markDirty();
    return json(res, 200, { ok: true, token, scopes, expiresAt: state.inviteTokens[token].expiresAt });
  }

  return {
    PUBLIC_ENDPOINTS, authPath, authenticate, authorize, body, bodyCap, ownerBodyCap, rawBody, json,
    canon, cleanScope, defaultScopesFor, findIdentity, scopeAllows, canRead, isDutyIdentity,
    projectFromRequest, callerProject, crossProjectGuard, filterReadable, filterDiscoverable,
    inboxReadable, canUseInboxSession, overseerPolicy, subFp, PROPOSAL_CAP,
    propFp, HUB_VERSION, cmpSemver, handleEnrollment, handleInvite,
  };
}
