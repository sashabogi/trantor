// trantor — a seat self-enrols on an enforce hub at startup (TDD §7.4): the operator's owner key mints
// a single-use, project-scoped invite the seat spends at once, so it never holds owner rights.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { load, loadOrCreate, loopbackHub } from "./identity.mjs";
import { sfetch } from "./signed-fetch.mjs";

const busDir = () => process.env.AGENT_BUS_DIR || join(homedir(), ".agent-bus");

// Which local identity is allowed to mint invites. Configurable because the operator's identity name
// is a human choice, not something we can derive.
export function ownerIdentity() {
  const explicit = process.env.RELAY_OWNER_IDENTITY;
  if (explicit) return load(explicit);
  try {
    const cfg = JSON.parse(readFileSync(join(busDir(), "config.json"), "utf8"));
    if (cfg.ownerIdentity) return load(cfg.ownerIdentity);
  } catch {}
  return null;
}

// Invite-less enrolment, accepted only by a loopback hub. Never throws; true when the hub took the key.
export async function tofuEnroll(hubUrl, identity, kind, timeoutMs = 4000) {
  try {
    if (!loopbackHub(hubUrl)) return false;
    const r = await sfetch(`${hubUrl}/enroll`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pubkey: identity.pubkey, name: identity.name, kind: kind || identity.kind || "agent" }),
      signal: AbortSignal.timeout(timeoutMs),
    }, identity);
    return r.ok;
  } catch { return false; }
}

// Returns { ok, reason }. NEVER throws and never blocks a turn — a hub that is down, or an operator
// key that is absent, must degrade to "unenrolled" rather than take the seat with it.
export async function ensureEnrolled(hubUrl, identity, project, { timeoutMs = 4000, kind } = {}) {
  if (!hubUrl || !identity?.pubkey) return { ok: false, reason: "no-identity" };
  try {
    // Cheapest possible probe that the hub authorises: if we are already known this is a no-op.
    const probe = await sfetch(`${hubUrl}/peer?session=${encodeURIComponent(identity.name)}`,
      { signal: AbortSignal.timeout(timeoutMs) }, identity);
    if (probe.status !== 401) return { ok: true, reason: "already-enrolled" };
  } catch { return { ok: false, reason: "hub-unreachable" }; }

  const owner = ownerIdentity();
  if (!owner?.privkey) {
    // A loopback hub allows trust-on-first-use enrolment, so a fresh machine with no owner key is not
    // "unenrolled": try that before reporting a failure (the second session used to do this silently).
    if (await tofuEnroll(hubUrl, identity, kind, timeoutMs)) return { ok: true, reason: "enrolled-tofu" };
    return { ok: false, reason: "no-owner-key" };
  }

  try {
    const identityKind = kind || identity.kind || "agent";
    const inv = await sfetch(`${hubUrl}/invite`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopes: [{ project, role: "write" }], ttlSec: 300, kind: identityKind, name: identity.name, replace: true }),
      signal: AbortSignal.timeout(timeoutMs),
    }, owner);
    if (!inv.ok) return { ok: false, reason: `invite-${inv.status}` };
    const { token } = await inv.json();

    const en = await sfetch(`${hubUrl}/enroll`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: identity.name, kind: identityKind, token }),
      signal: AbortSignal.timeout(timeoutMs),
    }, identity);
    return en.ok ? { ok: true, reason: "enrolled" } : { ok: false, reason: `enroll-${en.status}` };
  } catch (e) { return { ok: false, reason: "error:" + String(e?.message || e).slice(0, 40) }; }
}

// A rotated key takes its name over on the hub before the old one is overwritten: afterwards nobody could.
// Nothing to do where the hub never knew the old key.
export async function passName(hubUrl, old, next, timeoutMs = 4000) {
  if (!old?.privkey) return { ok: true, reason: "no-old-key" };
  const post = (path, identity, payload) => sfetch(hubUrl + path, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) }, identity);
  try {
    const known = await sfetch(hubUrl + "/devices", { signal: AbortSignal.timeout(timeoutMs) }, old);
    if (known.status === 401) return { ok: true, reason: "unknown-to-hub" };
    const { scopes } = await (await post("/enroll", old, { name: old.name })).json();
    const invited = await post("/invite", old, { scopes, kind: old.kind || "human", name: old.name, replace: true, ttlSec: 300 });
    const { token, error } = await invited.json();
    if (!token) return { ok: false, reason: `the hub at ${hubUrl} keeps the old key (${error || invited.status})` };
    const enrolled = await post("/enroll", next, { token, name: next.name, kind: next.kind });
    return enrolled.ok ? { ok: true, reason: "passed" } : { ok: false, reason: `the hub refused the new key (${(await enrolled.json()).error || enrolled.status})` };
  } catch (error) { return { ok: false, reason: `the hub at ${hubUrl} did not answer (${String(error?.message || error).slice(0, 60)})` }; }
}

export { loadOrCreate };
