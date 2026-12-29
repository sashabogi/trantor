/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: Auth normalizes untrusted request and persisted identity shapes at their established hub boundary; this split preserves those guards unchanged. */
import { verifyRequest, verifyEndorsement, HDR } from "../lib/identity.mjs";
import { tasksResponseJson } from "./tasks-response.mjs";
import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { timingSafeEqual, randomBytes } from "node:crypto";
import { publicView } from "../lib/identity.mjs";
import { IDENTITY_KINDS } from "../lib/store-contract.mjs";
import { hasContractText } from "../lib/turn-policy.mjs";
import { ACCESS, accessTo, decide, grantsAllow } from "./access-table.mjs";
import { createProjectSources } from "./access-projects.mjs";
import { KEY_BUSY, createKeyChanges } from "./key-changes.mjs";
import { claimName, handOver, hasOwner, invitesPerson, otherHolders } from "./key-names.mjs";

export function createAuthRuntime({ state, markDirty, AUTH_MODE, SUPERSEDE_GRACE_MS, LOOPBACK_BIND, ENROLL_MODE, seenNonces = new Map(), diagnostics = null, stored = async () => {}, saving = () => true }) {
const now = () => Date.now();
const keyChanges = createKeyChanges({ state, markDirty, stored });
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
// Work people and agents rely on. It is saved a moment after the answer, so while saving is broken or nobody knows
// whether it works, the answer says that it is not saved yet.
const WORK = new Set(["/send", "/task", "/task/update", "/task/checklist-toggle", "/task/try-answer", "/person-requests/answer",
  "/requests/answer", "/requests/redirect", "/capture/ask", "/capture/reply", "/capture/approve", "/propose", "/proposal/decide", "/verify-gate"]);
function json(res, code, obj) {
  if (res.headersSent || res.writableEnded || res.destroyed) return false;
  if (code === 200 && res.req?.method === "POST" && WORK.has(res.req.url.split("?")[0]) && !saving()) obj = { ...obj, saved: false };
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
  const payload = tasksResponseJson(obj) ?? JSON.stringify(obj);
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
const PUBLIC_ENDPOINTS = new Set(ACCESS.filter(entry => entry.needs === "public").map(entry => entry.path));
const hasAuthHeaders = (req) => AUTH_HEADERS.some(h => !!req.headers[h]);
const authPath = (u) => `${u.pathname}${u.search || ""}`;
function cleanScope(s) {
  if (!s || typeof s !== "object") return null;
  const project = canon(String(s.project || s.proj || "*").slice(0, 80)) || "*";
  const role = ["read", "write", "approver", "owner"].includes(s.role) ? s.role : "read";
  return { project, role };
}
function defaultScopesFor(identity, b) {
  // A session names its own scopes only on a loopback hub, and never more than write: owner rights come from an owner.
  const person = identity.kind === "human";
  const own = scope => person || scope.role === "read" ? scope : { ...scope, role: "write" };
  const explicit = Array.isArray(b.scopes) ? b.scopes.map(cleanScope).filter(Boolean).map(own) : [];
  if (explicit.length) return explicit.slice(0, 20);
  const name = String(b.name || identity.name || "");
  const project = canon(String(b.project || (name.includes(":") ? name.split(":").pop() : "*")).slice(0, 80)) || "*";
  const role = ["read", "write", "approver", "owner"].includes(b.role) ? b.role : person ? "owner" : "write";
  return [own({ project, role })];
}
function findIdentity(pubkey) {
  const id = state.identities?.[pubkey];
  if (!id || id.revoked) return null;
  return id;
}
const grantsOf = (identity) => (identity?.scopes || []).map(s => ({ project: s.project === "*" ? "*" : canon(s.project), role: s.role }));
const scopeAllows = (identity, project, minRole) => grantsAllow(grantsOf(identity), canon(project || ""), minRole);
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
const projectFrom = createProjectSources({ state, canon });
const projectFromRequest = (P, q, b, method) => projectFrom(accessTo(method, P)?.project || "declared", { path: P, q, b });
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
function crossProjectGuard(auth, P, b) {
  const crosses = accessTo("POST", P)?.crosses;
  if (!crosses || AUTH_MODE === "off" || !auth?.identity) return { ok: true };
  // Human operators need global owner scope; agents retain their separate home-project fence.
  if (auth.identity.kind === "human" && scopeAllows(auth.identity, "", "owner")) return { ok: true };
  if (P === "/send" && isDutyIdentity(auth)) return { ok: true }; // fleet escalation delivery
  const home = callerProject(auth);
  const target = projectFrom(crosses, { path: P, q: {}, b });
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
// A key somebody uses is one that arrived, so the invite it came with is spent for good.
function heard(identity) {
  if (!identity.lastSeen) for (const invite of Object.values(state.inviteTokens || {})) {
    if (invite.pubkey === identity.pubkey && invite.unheard !== undefined) { delete invite.unheard; markDirty(); }
  }
  identity.lastSeen = now();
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
  if (!await keyChanges.settled(durableHdr && instId ? durableHdr : verified.pubkey)) return { ok: false, code: 503, error: KEY_BUSY };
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
    heard(identity);
    state.instances[verified.pubkey] = rec; markDirty();
    return { ok: true, mode: AUTH_MODE, trusted: true, pubkey: durableHdr, identity,
             instanceId: instId, instancePubkey: verified.pubkey,
             get retired() { return !!rec.retired; },
             get superseded() { return supersessionActive(rec); } };
  }
  const identity = findIdentity(verified.pubkey);
  if (!identity) return soft("unknown identity");
  heard(identity);
  markDirty();
  return { ok: true, mode: AUTH_MODE, trusted: true, pubkey: verified.pubkey, identity };
}
function authorize(auth, method, P, project) {
  return decide({ mode: AUTH_MODE, method, entry: accessTo(method, P), project: canon(project || ""), signer: {
    retired: auth?.retired, warning: auth?.warning, identity: auth?.identity,
    duty: isDutyIdentity(auth), home: callerProject(auth), grants: grantsOf(auth?.identity),
  } });
}
// Who did it is stored from `by` all over the hub, so a signed request says it with its key and not with its body.
function signBody(auth, P, b) {
  const by = accessTo("POST", P)?.by;
  if (!auth?.identity || !b || by === "speaker" || by === "route") return;
  // A write that names nobody is no sign of life: the app's owner is not a session in the project it writes to.
  auth.nameless = b.by === undefined;
  if (!auth.nameless || by === "stored") b.by = auth.identity.name;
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

  const refused = (code, error) => ({ code, payload: { error } });
  const enrolled = identity => ({ code: 200, payload: { ok: true, identity: publicView(identity), scopes: identity.scopes || [] } });

  // Who lets this key in, and with which rights: { enrolledBy, scopes, invite } or { error, code }.
  function admit(b0, kind, inviteOnly) {
    const token = String(b0.token || "");
    const bootstrap = String(process.env.RELAY_BOOTSTRAP_TOKEN || "");
    const noIdentitiesYet = Object.keys(state.identities || {}).length === 0;
    const tokenMatchesBootstrap = !inviteOnly && !!bootstrap && !!token && token.length === bootstrap.length &&
      timingSafeEqual(Buffer.from(token), Buffer.from(bootstrap));
    if (bootstrap && noIdentitiesYet && tokenMatchesBootstrap) return { enrolledBy: "bootstrap", scopes: [cleanScope({ project: "*", role: "owner" })] };
    if (token) {
      const invite = state.inviteTokens?.[token];
      if (!invite || (invite.used && !unheardKey(invite, b0, kind)) || (invite.expiresAt && invite.expiresAt < now())) return { code: 403, error: "invalid invite" };
      // #17873: an invite made for an agent must not become a person's key.
      if (kind === "human" && !invitesPerson(state, invite)) return { code: 403, error: "this invite is not for a person" };
      return { enrolledBy: "invite", invite, scopes: Array.isArray(invite.scopes) ? invite.scopes.map(cleanScope).filter(Boolean) : [] };
    }
    if (!LOOPBACK_BIND || ENROLL_MODE !== "tofu") return { code: 403, error: "tofu enrollment refused" };
    if (kind === "human" && hasOwner(state)) {
      return { code: 403, error: "this hub has an owner already, so another person needs an invite: trantor invite --name <name> --scope <project>:<role>" };
    }
    return { enrolledBy: "tofu", scopes: [] };
  }

  // The phone app makes a new key for every try. When its first one was saved only after it had heard 503, nobody has
  // that key, so the invite is good for another under the same name until the first is used or a yes is heard.
  function unheardKey(invite, b0, kind) {
    const pairing = kind === "human" && invite.kind === "human" && !invite.name;
    return pairing && invite.unheard !== undefined && invite.unheard === String(b0.name || "") ? findIdentity(invite.pubkey) : null;
  }

  function enroll(pubkey, b0, kind, inviteOnly) {
    const existing = findIdentity(pubkey);
    if (existing) { heard(existing); return enrolled(existing); }
    const { error, code, enrolledBy, scopes, invite } = admit(b0, kind, inviteOnly);
    if (error) return refused(code, error);
    const unheard = invite?.used ? unheardKey(invite, b0, kind) : null;
    const claim = claimName(state, { wanted: String(b0.name || "").slice(0, 120) || pubkey.slice(0, 16), pubkey, invite, person: kind === "human", unheard });
    if (claim.error) return refused(409, claim.error);
    const replaced = [...new Set([...claim.replaced, ...(unheard ? [unheard] : [])])];
    const before = structuredClone({ own: state.identities[pubkey], replaced, invite });
    if (invite) Object.assign(invite, { used: true, usedAt: now(), pubkey, unheard: undefined });
    handOver(replaced, { pubkey, at: now() });
    const identity = { name: claim.name, kind, pubkey, createdAt: now(), enrolledBy, scopes };
    identity.scopes = scopes.length ? scopes : defaultScopesFor(identity, b0);
    state.identities[pubkey] = identity;
    return { ...enrolled(identity), keys: [pubkey, ...before.replaced.map(old => old.pubkey)],
      holds: () => !!findIdentity(pubkey),
      unheard() {
        if (invite) { state.inviteTokens[b0.token].unheard = String(b0.name || ""); markDirty(); }
      },
      undo() {
        if (before.own) state.identities[pubkey] = before.own; else delete state.identities[pubkey];
        for (const old of before.replaced) state.identities[old.pubkey] = old;
        if (invite) state.inviteTokens[b0.token] = before.invite;
      } };
  }

  async function handleEnrollment({ req, res, P, u, b0, inviteOnly = false }) {
    if (req.method !== "POST" || P !== "/enroll") return false;
    const raw = req._rawBody || "";
    const verified = verifyRequest({ headers: req.headers, method: req.method, path: authPath(u), body: raw });
    if (!verified.ok) return json(res, 401, { error: verified.reason || "bad signature" });
    if (inviteOnly && !b0?.token) return json(res, 403, { error: "invite token required" });
    const requestedKind = String(b0.kind || "agent").slice(0, 40);
    if (!IDENTITY_KINDS.includes(requestedKind)) {
      return json(res, 400, { error: `kind must be one of: ${IDENTITY_KINDS.join(", ")}`, allowedKinds: IDENTITY_KINDS });
    }
    const { code, payload } = await keyChanges.change(() => enroll(verified.pubkey, b0, requestedKind, inviteOnly));
    return json(res, code, payload);
  }

  function makeInvite(auth, b0, scopes, kind) {
    if (auth.pubkey && !findIdentity(auth.pubkey)) return refused(401, "unknown identity");   // ended while this waited
    const ttlSec = Math.min(Math.max(Number(b0.ttlSec) || 86400, 1), 30 * 86400);
    const token = randomBytes(32).toString("hex"), expiresAt = now() + ttlSec * 1000;
    const name = String(b0.name || "").slice(0, 120), replace = !!name && b0.replace === true;
    state.inviteTokens[token] = { scopes, name, replace, kind, expiresAt, used: false, createdBy: auth.identity?.pubkey || "", createdAt: now() };
    const payload = { ok: true, token, scopes, expiresAt };
    if (replace) payload.holders = otherHolders(state, name, auth.identity?.pubkey);
    return { code: 200, payload, keys: [], holds: () => !!state.inviteTokens[token], undo() { delete state.inviteTokens[token]; } };
  }

  async function handleInvite({ req, res, P, auth, b0 }) {
    if (req.method !== "POST" || P !== "/invite") return false;
    if (!auth.ok) return json(res, auth.code || 401, { error: auth.error || "unauthorized" });
    const az = authorize(auth, req.method, P, "*");
    if (!az.ok) return json(res, az.code || 403, { error: az.error || "forbidden" });
    const invitedKind = String(b0.kind || "agent").slice(0, 40);
    if (!IDENTITY_KINDS.includes(invitedKind)) {
      return json(res, 400, { error: `kind must be one of: ${IDENTITY_KINDS.join(", ")}`, allowedKinds: IDENTITY_KINDS });
    }
    if (auth.identity && auth.identity.kind !== "human" && b0.kind === "human") return json(res, 403, { error: "only a person can invite a person" });
    const scopes = (Array.isArray(b0.scopes) ? b0.scopes : []).map(cleanScope).filter(Boolean).slice(0, 20);
    if (!scopes.length) return json(res, 400, { error: "scopes required" });
    const guard = crossProjectGuard(auth, P, { scopes });
    if (!guard.ok) return json(res, guard.code, { error: guard.error });
    const { code, payload } = await keyChanges.change(() => makeInvite(auth, b0, scopes, b0.kind === undefined ? "" : invitedKind));
    return json(res, code, payload);
  }

  return {
    PUBLIC_ENDPOINTS, authPath, authenticate, authorize, signBody, body, bodyCap, ownerBodyCap, rawBody, json,
    canon, cleanScope, defaultScopesFor, findIdentity, scopeAllows, canRead, isDutyIdentity,
    projectFromRequest, callerProject, crossProjectGuard, filterReadable, filterDiscoverable,
    inboxReadable, canUseInboxSession, overseerPolicy, subFp, PROPOSAL_CAP,
    propFp, HUB_VERSION, cmpSemver, handleEnrollment, handleInvite,
  };
}
