// trantor — a seat self-enrols on an enforce hub at startup (TDD §7.4): the operator's owner key mints
// a single-use, project-scoped invite the seat spends at once, so it never holds owner rights.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { load, loadOrCreate, loopbackHub } from "./identity.mjs";
import { finishRotations } from "./key-rotation.mjs";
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

// A hub that could not save the key yet says so with a 5xx. The same key goes once more: if it was saved after all, that
// only confirms it.
async function steady(run) {
  try {
    const response = await run();
    if (response.status < 500) return response;
  } catch {}
  await new Promise(resolve => setTimeout(resolve, 300));
  return run();
}

// Invite-less enrolment, accepted only by a loopback hub. Never throws; true when the hub took the key.
export async function tofuEnroll(hubUrl, identity, kind, timeoutMs = 4000) {
  try {
    if (!loopbackHub(hubUrl)) return false;
    const r = await steady(() => sfetch(`${hubUrl}/enroll`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pubkey: identity.pubkey, name: identity.name, kind: kind || identity.kind || "agent" }),
      signal: AbortSignal.timeout(timeoutMs),
    }, identity));
    return r.ok;
  } catch { return false; }
}

// Returns { ok, reason }. NEVER throws and never blocks a turn — a hub that is down, or an operator
// key that is absent, must degrade to "unenrolled" rather than take the seat with it.
export async function ensureEnrolled(hubUrl, identity, project, { timeoutMs = 4000, kind } = {}) {
  if (!hubUrl || !identity?.pubkey) return { ok: false, reason: "no-identity" };
  await finishRotations(timeoutMs);
  try {
    // Cheapest possible probe that the hub authorises: if we are already known this is a no-op.
    const probe = await sfetch(`${hubUrl}/peer?session=${encodeURIComponent(identity.name)}`,
      { signal: AbortSignal.timeout(timeoutMs) }, identity);
    if (probe.status >= 500) return { ok: false, reason: `hub-${probe.status}` };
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
    const inv = await steady(() => sfetch(`${hubUrl}/invite`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopes: [{ project, role: "write" }], ttlSec: 300, kind: identityKind, name: identity.name, replace: true }),
      signal: AbortSignal.timeout(timeoutMs),
    }, owner));
    if (!inv.ok) return { ok: false, reason: `invite-${inv.status}` };
    const { token } = await inv.json();

    const en = await steady(() => sfetch(`${hubUrl}/enroll`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: identity.name, kind: identityKind, token }),
      signal: AbortSignal.timeout(timeoutMs),
    }, identity));
    return en.ok ? { ok: true, reason: "enrolled" } : { ok: false, reason: `enroll-${en.status}` };
  } catch (e) { return { ok: false, reason: "error:" + String(e?.message || e).slice(0, 40) }; }
}

export { loadOrCreate };
