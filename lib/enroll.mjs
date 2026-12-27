// trantor — a seat self-enrols on an enforce hub at startup (TDD §7.4) with a single-use, project-scoped
// invite it spends at once. The operator's owner key in this account makes it, or the enrolment service does.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { generate, keyPath, keysDir, load, loadOrCreate, loopbackHub, ownerlessAccount, resolveProjectSigner } from "./identity.mjs";
import { askBroker, enrollRequest } from "./enroll-broker/client.mjs";
import { finishRotations } from "./key-rotation.mjs";
import { sfetch } from "./signed-fetch.mjs";
import { accountSignerName, withAccountSigner } from "./account-signer.mjs";

const busDir = () => process.env.AGENT_BUS_DIR || join(homedir(), ".agent-bus");
const config = () => { try { return JSON.parse(readFileSync(join(busDir(), "config.json"), "utf8")) || {}; } catch { return {}; } };

// Which local identity is allowed to mint invites. Configurable because the operator's identity name
// is a human choice, not something we can derive.
export function ownerIdentity() {
  const explicit = process.env.RELAY_OWNER_IDENTITY;
  if (explicit) return load(explicit);
  const { ownerIdentity: name } = config();
  return name ? load(name) : null;
}

/// The socket of the enrolment service, when this account runs seats without an owner key (#18255).
export const enrollSocket = () => config().enrollSocket || "";
export const enrollByCaller = () => config().enrollBy === "caller";
export const CALLER_REQUIRED = "start this seat from your own computer";

// The transport contains only short-lived invites; it is read once and never saved.
export async function readCallerInvites({ hub, project, machine }, stream = process.stdin) {
  if (stream.isTTY) throw new Error(CALLER_REQUIRED);
  let raw = "";
  const timer = setTimeout(() => stream.destroy(new Error("Invite input timed out")), 8000);
  try {
    for await (const chunk of stream) {
      raw += chunk;
      if (raw.length > 65536) throw new Error("Invite input too large");
    }
    let packet;
    try { packet = JSON.parse(raw); } catch { throw new Error("Invalid invite input"); }
    if (packet?.version !== 1 || packet.hub !== hub || packet.project !== project || packet.machine !== machine
      || !/^[a-f0-9]{64}$/.test(packet.account || "") || !Array.isArray(packet.seats)
      || packet.seats.length > 100 || !packet.seats.every(token => /^[a-f0-9]{64}$/.test(token))) {
      throw new Error("Invite input does not match this machine and project");
    }
    return packet;
  } finally { clearTimeout(timer); }
}

// A hub that could not save the key yet says so with a 5xx. The same key goes once more: if it was saved after all, that
// only confirms it.
export async function steady(run) {
  try {
    const response = await run();
    if (response.status < 500) return response;
  } catch {}
  await new Promise(resolve => setTimeout(resolve, 300));
  return run();
}

// Invite-less enrolment is accepted only by a loopback hub. Keep the refusal for the name allocator.
async function tofuResult(hubUrl, identity, kind, timeoutMs = 4000) {
  try {
    if (!loopbackHub(hubUrl)) return { ok: false, reason: "no-owner-key" };
    const r = await steady(() => sfetch(`${hubUrl}/enroll`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pubkey: identity.pubkey, name: identity.name, kind: kind || identity.kind || "agent" }),
      signal: AbortSignal.timeout(timeoutMs),
    }, identity));
    return enrollmentResult(r);
  } catch { return { ok: false, reason: "hub-unreachable" }; }
}

export async function tofuEnroll(...args) { return (await tofuResult(...args)).ok; }

// Another account holds the owner's key and hands out invites for seats only. { token } or { reason }.
async function serviceInvite(socket, identity, project, kind, timeoutMs) {
  // The service asks the hub in three steps, and each may take one timeout.
  const answer = await askBroker(socket, enrollRequest(identity, project, kind), timeoutMs * 4).catch(() => ({ code: "unreachable" }));
  return answer.token ? { token: answer.token } : { reason: answer.code === "name-taken" ? "name-held" : `service-${answer.code}` };
}

async function ownerInvite(hubUrl, owner, { identity, project, kind, timeoutMs, replace }) {
  const inv = await steady(() => sfetch(`${hubUrl}/invite`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ scopes: [{ project, role: "write" }], ttlSec: 300, kind, name: identity.name, replace }),
    signal: AbortSignal.timeout(timeoutMs),
  }, owner));
  return inv.ok ? { token: (await inv.json()).token } : { reason: `invite-${inv.status}` };
}

// Returns { ok, reason }; callers decide whether an unreachable hub permits offline work.
export async function ensureEnrolled(hubUrl, identity, project, { timeoutMs = 4000, kind, invite, replace = true } = {}) {
  if (!hubUrl || !identity?.pubkey) return { ok: false, reason: "no-identity" };
  await finishRotations(timeoutMs);
  try {
    // Cheapest possible probe that the hub authorises: if we are already known this is a no-op.
    const probe = await sfetch(`${hubUrl}/peer?session=${encodeURIComponent(identity.name)}`,
      { signal: AbortSignal.timeout(timeoutMs) }, identity);
    if (probe.status >= 500) return { ok: false, reason: `hub-${probe.status}` };
    if (probe.ok || probe.status === 404) return enrollByCaller()
      ? await projectAccess(hubUrl, identity, project, timeoutMs) : { ok: true, reason: "already-enrolled" };
    if (probe.status !== 401) return { ok: false, reason: `hub-${probe.status}` };
  } catch { return { ok: false, reason: "hub-unreachable" }; }

  const caller = enrollByCaller();
  if (caller && !invite) return { ok: false, reason: CALLER_REQUIRED };
  const socket = enrollSocket(), owner = socket || caller ? null : ownerIdentity();
  if (!caller && !socket && !owner?.privkey) {
    // A loopback hub allows trust-on-first-use enrolment, so a fresh machine with no owner key is not
    // "unenrolled": try that before reporting a failure (the second session used to do this silently).
    const result = await tofuResult(hubUrl, identity, kind, timeoutMs);
    if (result.ok) return { ok: true, reason: "enrolled-tofu" };
    return ["enroll-400", "enroll-403"].includes(result.reason) ? { ok: false, reason: "no-owner-key" } : result;
  }

  try {
    const identityKind = kind || identity.kind || "agent";
    const { token, reason } = caller ? { token: invite } : socket ? await serviceInvite(socket, identity, project, identityKind, timeoutMs)
      : await ownerInvite(hubUrl, owner, { identity, project, kind: identityKind, timeoutMs, replace });
    if (!token) return { ok: false, reason };

    const en = await steady(() => sfetch(`${hubUrl}/enroll`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: identity.name, kind: identityKind, token }),
      signal: AbortSignal.timeout(timeoutMs),
    }, identity));
    const result = await enrollmentResult(en);
    if (result.ok && caller) return await projectAccess(hubUrl, identity, project, timeoutMs);
    return result;
  } catch (e) { return { ok: false, reason: "error:" + String(e?.message || e).slice(0, 40) }; }
}

/// Who signs for this account's own commands on a project: a person's key, or behind the enrolment service a
/// key of the account itself, with no more rights than a seat.
export async function projectSigner(hubUrl, project, { invite } = {}) {
  if (!ownerlessAccount()) return resolveProjectSigner(hubUrl, project);
  return withAccountSigner(project, () => claimAccountSigner(hubUrl, project, invite));
}

async function claimAccountSigner(hubUrl, project, invite) {
  let name = accountSignerName(project);
  for (let attempt = 0; attempt < 3; attempt++) {
    const { ok, reason } = await claimSeatIdentity(hubUrl, name, project, { invite });
    if (ok) return load(name);
    // Like the seat allocator, only a definite name collision permits choosing a different name.
    if (reason !== "name-held") throw new Error(`Cannot enroll this account into ${project}: ${accountEnrollmentReason(reason)}`);
    name = accountSignerName(project, { held: name });
  }
  throw new Error(`Cannot enroll this account into ${project}: its account names are held by other keys. Try again.`);
}

function accountEnrollmentReason(reason) {
  const messages = {
    "project-refused": "This account does not have access to the project",
    "service-project": "The enrollment service is not set up for this project",
    "service-unreachable": "The enrollment service did not answer",
    "service-rate": "The enrollment service received too many requests; try again later",
    "hub-unreachable": "The project hub did not answer",
    "key-unavailable": "The account's saved signing key is unavailable",
    "key-save-failed": "The account's signing key could not be saved",
  };
  if (messages[reason]) return `${messages[reason]} (${reason})`;
  const refused = /^(enroll|hub|invite)-(\d+)$/.exec(reason || "");
  return refused ? `The hub refused enrollment (HTTP ${refused[2]})` : reason;
}

export { loadOrCreate };

// A 409 can also reject a reserved name or a mismatched invite. Only this precise refusal means held.
async function enrollmentResult(response) {
  if (response.ok) return { ok: true, reason: "enrolled" };
  if (response.status === 409) {
    const body = await response.json().catch(() => ({}));
    if (/^the name .+ belongs to another key\./.test(body.error || "")) return { ok: false, reason: "name-held" };
  }
  return { ok: false, reason: `enroll-${response.status}` };
}

// Keep a new key in memory until the hub accepts it. A refusal leaves no unusable key file behind.
export async function claimSeatIdentity(hub, name, project, { invite } = {}) {
  let identity = load(name);
  if (!identity && existsSync(keyPath(name))) return { ok: false, reason: "key-unavailable" };
  const fresh = !identity;
  identity ||= { name, kind: "agent", ...generate(), createdAt: Date.now() };
  const result = await ensureEnrolled(hub, identity, project, { invite, replace: false });
  if (!result.ok) return result;
  if (fresh) {
    mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
    try { writeFileSync(keyPath(name), JSON.stringify(identity), { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if (error.code !== "EEXIST" || load(name)?.pubkey !== identity.pubkey) return { ok: false, reason: "key-save-failed" };
    }
  }
  return result;
}

// A temporary outage must not retire a running seat. Unknown failures keep the old offline behavior.
export function definiteEnrollmentRefusal(reason) {
  return [CALLER_REQUIRED, "project-refused", "name-held", "no-owner-key", "service-project", "service-name", "service-kind", "service-duty", "service-orchestrator"].includes(reason)
    || /^enroll-4(?!08|29)[0-9]{2}$/.test(reason || "");
}

// A known key is not enough: a caller invite must grant access to this project.
async function projectAccess(hub, identity, project, timeoutMs) {
  const response = await sfetch(`${hub}/peers?project=${encodeURIComponent(project)}`, {
    signal: AbortSignal.timeout(timeoutMs),
  }, identity);
  return response.ok ? { ok: true, reason: "enrolled" } : { ok: false, reason: "project-refused" };
}
