// A new key for a name. The hub ends the old key in the moment it takes the new one, so the new one is on disk before
// that and moves into place after. If the process dies in between, the next start finishes it.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { enrolledOwner, generate, keyPath, keysDir, load, nextKeyPath, promoteNextKey } from "./identity.mjs";
import { sfetch } from "./signed-fetch.mjs";

const NEXT = ".json.next";
// The hub has nothing under this key. Any other 401, a wrong clock for one, says nothing about it.
const UNKNOWN = new Set(["unknown identity", "signed identity required"]);

function readNext(name) {
  try {
    const next = JSON.parse(readFileSync(nextKeyPath(name), "utf8"));
    return next.pubkey && next.privkey ? next : null;
  } catch { return null; }
}

function saveNext(name, next) {
  mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
  const tmp = `${keyPath(name)}.${process.pid}.next.tmp`;
  const file = openSync(tmp, "w", 0o600);
  try { writeSync(file, JSON.stringify(next)); fsyncSync(file); }
  finally { closeSync(file); }
  renameSync(tmp, nextKeyPath(name));
}

function client(hub, timeoutMs) {
  return async (identity, path, payload) => {
    const options = { signal: AbortSignal.timeout(timeoutMs) };
    if (payload) Object.assign(options, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const response = await sfetch(hub + path, options, identity);
    if (response.status >= 500) throw new Error((await response.json().catch(() => ({}))).error || `HTTP ${response.status}`);
    return { ok: response.ok, status: response.status, body: await response.json().catch(() => ({})) };
  };
}

// The hub answers a key change once it is saved. Without a yes the same request goes again: a key the hub took after
// all is simply confirmed, and an invite it could not save the use of is still good.
export async function again(run, pauses = [300, 1000]) {
  for (const pause of pauses) {
    try { return await run(); } catch { await new Promise(resolve => setTimeout(resolve, pause)); }
  }
  return run();
}

/// What the hub has under a key: { identity, scopes }, or null when it doesn't know it.
async function known(request, key) {
  const seen = await request(key, "/devices");
  if (seen.status === 401 && UNKNOWN.has(seen.body.error)) return null;
  if (!seen.ok) throw new Error(seen.body.error || `HTTP ${seen.status}`);
  const { ok, body } = await request(key, "/enroll", { name: key.name, kind: key.kind });
  if (!ok) throw new Error(body.error || "it gave no answer about the key");
  return body;
}

const ownsHub = held => held.scopes.some(scope => scope.project === "*" && scope.role === "owner");

/// Who may hand the name over: the person whose key it is, else the owner on this machine, else an agent for itself.
async function giverOf(hub, old, held) {
  if (ownsHub(held) && held.identity.kind === "human") return old;
  return await enrolledOwner(hub) || (ownsHub(held) ? old : null);
}

const listed = holders => holders.map(key => `${key.pubkey.slice(0, 16)} (last seen ${new Date(key.lastSeen).toISOString().slice(0, 16).replace("T", " ")})`).join(", ");

/// Has the hub take the new key and end the old one. Says why not in `reason`.
async function handOver(request, giver, { old, next, held, replace }) {
  const { name, kind } = held.identity;
  const invited = await again(() => request(giver, "/invite", { scopes: held.scopes, kind, name, replace: true, ttlSec: 300 }));
  if (!invited.body.token) return { reason: `the hub keeps the old key (${invited.body.error || invited.status})` };
  const others = (invited.body.holders || []).filter(key => key.pubkey !== old.pubkey);
  if (others.length && !replace) {
    return { reason: `other keys hold the name ${name} too: ${listed(others)}. With --replace they end as well, and the machines that use them need an invite under a name of their own` };
  }
  const taken = await again(() => request(next, "/enroll", { token: invited.body.token, name, kind }));
  return taken.ok ? { ok: true } : { reason: `the hub refused the new key (${taken.body.error || taken.status})` };
}

/// Gives `name` a new key, here and on the hub. { ok, pubkey } or { ok: false, reason }.
export async function rotateKey(name, hub, { replace = false, force = false, timeoutMs = 4000 } = {}) {
  hub = hub.replace(/\/+$/, "");
  const old = load(name);
  if (!old && existsSync(keyPath(name))) return { ok: false, reason: "its private key can't be read now, so nobody could hand the name over. Unlock the Keychain first" };
  const request = client(hub, timeoutMs);
  try {
    const held = old && await known(request, old);
    const next = { ...(readNext(name) || { name: String(name), createdAt: Date.now(), ...generate() }), kind: held?.identity.kind || old?.kind || "human", hub };
    saveNext(name, next);
    const giver = held && await giverOf(hub, old, held);
    const passed = !held ? { ok: true } : giver ? await handOver(request, giver, { old, next, held, replace })
      : { reason: "this key does not own the hub, and no key that does is on this machine" };
    if (!passed.ok && !(force && !ownsHub(held))) {
      rmSync(nextKeyPath(name), { force: true });
      return { ok: false, reason: passed.reason + (force ? ". Not even with --force: the hub would be left without this owner" : "") };
    }
    return { ok: true, pubkey: promoteNextKey(name).pubkey };
  } catch (error) {
    // The hub may have taken the key all the same. It stays on disk, and the next start or the next try finds out.
    return { ok: false, reason: `the hub at ${hub} did not answer (${String(error?.message || error).slice(0, 80)}). Run this again when it does` };
  }
}

/// Finishes the rotations a crash or a lost answer left open: where the hub no longer knows the old key, it has taken
/// the new one. A rotation still under way is left alone, since the hub knows its old key. Returns the finished names.
export async function finishRotations(timeoutMs = 2000) {
  let files = [];
  try { files = readdirSync(keysDir()).filter(file => file.endsWith(NEXT)); } catch {}
  const finished = [];
  for (const file of files) {
    const name = file.slice(0, -NEXT.length), next = readNext(name);
    if (!next?.hub) continue;
    try {
      const old = load(next.name);
      if (old && await known(client(next.hub, timeoutMs), old)) continue;
      if (!old && existsSync(keyPath(name))) continue;
      promoteNextKey(next.name);
      finished.push(next.name);
    } catch {}
  }
  return finished;
}
