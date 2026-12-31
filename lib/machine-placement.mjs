import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveProjectSigner } from "./identity.mjs";
import { asRecord } from "./decode.mjs";
import { getJSON, signedGet, signedPost } from "../hooks/lib/api.mjs";
import { resolveHub } from "./project.mjs";
import { configPath, freshHealth, knownMachines, probeMachine, readMachinesConfig, SSH_ROUTE } from "./machines.mjs";

// #19113 (the #19280 redesign): the question is PLAIN — getJSON, no identity, no key — and its
// answer is remembered for a minute in a file of its own in the bus folder (#19284 finding 2:
// never config.json — that one changed its rights and leaked .tmp files); a cold cache asks with
// a 300 ms limit, an unanswered hub reads as "off", one detached re-ask corrects the cache after.
export const KEEPER_MODE_CACHE_MS = 60 * 1000;
const FIRST_ASK_MS = 300;
const REASK_MS = 3000;
const MODES = new Set(["off", "advise", "on"]);

export function keeperModeCachePath(env = process.env) {
  return join(dirname(configPath(env)), "keeper-mode.json");
}

function readModeCache(file, hub, now) {
  try {
    const row = JSON.parse(readFileSync(file, "utf8"));
    const at = Number(row?.at);
    // A time in the future counts as no answer (the clock went back): the entry is stale by
    // definition, so the hub is asked again rather than a wrong mode living on for the whole TTL.
    if (row?.hub === hub && MODES.has(row?.mode) && Number.isFinite(at) && now - at >= 0 && now - at < KEEPER_MODE_CACHE_MS) return row.mode;
  } catch {}
  return null;
}

function writeModeCache(file, hub, mode, now) {
  try {
    const row = JSON.parse(readFileSync(file, "utf8"));
    if (row?.hub === hub && row?.mode === mode && Number.isFinite(Number(row?.at)) && now - Number(row.at) >= 0 && now - Number(row.at) < KEEPER_MODE_CACHE_MS) return;
  } catch {}
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  // A failed rename (an immutable file) used to leave one temp per start behind (#19300 finding
  // 3): whatever the outcome, our temp and its older siblings go.
  const sweep = () => {
    try {
      for (const name of readdirSync(dirname(file))) {
        if (name.startsWith(`${basename(file)}.`) && name.endsWith(".tmp")) unlinkSync(join(dirname(file), name));
      }
    } catch {}
  };
  try {
    writeFileSync(temp, `${JSON.stringify({ hub, mode, at: now })}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    try { unlinkSync(temp); } catch {}
    sweep();
    return;
  }
  sweep();
}

// The remembered mode is dropped when the world demonstrably disagrees with it: the owner flips
// the keeper on this computer, or /machines/place answers 404 (the keeper went off, or an old hub
// answered) — then this start already runs the old way, and the next one asks afresh.
export function clearKeeperModeCache(file = keeperModeCachePath()) {
  try { unlinkSync(file); } catch {}
}

async function plainHealthAsk(hub, timeoutMs) {
  const r = await getJSON(`${String(hub).replace(/\/+$/, "")}/health`, { timeoutMs });
  const body = asRecord(r?.json);
  if (!r?.ok || !body || Array.isArray(body)) return { answered: false, mode: "off" };
  const mode = body.keeperMode;
  return { answered: true, mode: mode === "advise" || mode === "on" ? mode : "off" };
}

// The after-the-start correction: no 300 ms limit here, the child may take its time — it is
// detached, so it never delays the command's exit, and it only writes when the hub answered.
export async function keeperModeReask({ hub, file, timeoutMs = REASK_MS, now = Date.now, ask = plainHealthAsk } = {}) {
  const { answered, mode } = await ask(hub, timeoutMs).catch(() => ({ answered: false, mode: "off" }));
  if (answered) writeModeCache(file, hub, mode, now());
}

const REASK_SCRIPT = `const { keeperModeReask } = await import(${JSON.stringify(fileURLToPath(import.meta.url))});
await keeperModeReask({ hub: process.env.TRANTOR_KEEPER_REASK_HUB, file: process.env.TRANTOR_KEEPER_REASK_FILE }).catch(() => {});
`;

function reaskInBackground(hub, file) {
  try {
    const child = spawn(process.execPath, ["--input-type=module", "-e", REASK_SCRIPT], {
      env: { ...process.env, TRANTOR_KEEPER_REASK_HUB: hub, TRANTOR_KEEPER_REASK_FILE: file },
      detached: true, stdio: "ignore",
    });
    child.unref?.();
    child.once?.("error", () => {});
  } catch { /* the next command asks in the foreground again */ }
}

export async function keeperModeFromHealth({ project, hub = resolveHub(project), file = keeperModeCachePath(), timeoutMs = FIRST_ASK_MS, now = Date.now, ask = plainHealthAsk, spawnReask = reaskInBackground } = {}) {
  const cached = readModeCache(file, hub, now());
  if (cached) return cached;
  const { answered, mode } = await ask(hub, timeoutMs).catch(() => ({ answered: false, mode: "off" }));
  writeModeCache(file, hub, mode, now());
  if (!answered) spawnReask(hub, file);
  return mode;
}

// #19113: ask the hub's machine keeper where new work goes. A 404 (an older hub, or the keeper
// off) or a transport failure means "hub away": the caller falls back to its local rules. Advise
// answers carry {advisory: true} — what it would have chosen, holding no slot; old rules decide.
// The request says: {prefer} the default, {exclude} machines tried, {hosts} the computer behind each label.
export async function placeFromHub(project, { kind, agent = "", count = 1, needs = {}, prefer = "", exclude = [], dry = false, config = readMachinesConfig(), post = signedPost, hub = resolveHub(project), session, timeoutMs = 8000 } = {}) {
  const hosts = {};
  for (const row of knownMachines(config)) {
    const route = String(row.ssh || "");
    if (!SSH_ROUTE.test(route)) continue;
    const host = (route.includes("@") ? route.slice(route.indexOf("@") + 1) : route).toLowerCase();
    if (host) hosts[row.label] = host;
  }
  // #19274 A: the ask names this call. A timed-out answer may have placed and reserved on the hub
  // side — the compensating release by ask gives the slot back at once instead of after the TTL.
  const ask = randomUUID();
  const payload = { project, kind, agent, count, needs, prefer, exclude, hosts, ask };
  if (dry) payload.dry = true;
  let response;
  try {
    response = await post(`${hub}/machines/place`, payload, { project, session, timeoutMs });
  } catch (error) {
    return { ok: false, hubAway: true, reason: error.message };
  }
  if (response.status === 0) {
    // The hub could not be reached at all (connection refused, DNS): like an older hub, the usual
    // rules decide. A timeout is different — the request may have arrived and the answer was lost.
    if (response.timedOut) {
      // #19281 finding 4: a dry ask holds no slot, so there is nothing to release — and the
      // compensating post would sit out its own timeout on a hub that hangs, doubling the wait.
      if (!dry) {
        try { await post(`${hub}/machines/place/report`, { project, ask, failed: true, reason: "the answer was lost on the way" }, { project, session, timeoutMs: 3000 }); } catch { /* best effort */ }
      }
      return { ok: false, failed: true, reason: "the hub gave no answer (timed out)" };
    }
    return { ok: false, hubAway: true, reason: response.reason || "unreachable" };
  }
  // A 404 is an old hub or the keeper off: the caller's usual rules decide, wholesale — and the
  // remembered mode is dropped at once, so this start's leftovers do not outlive the truth.
  if (response.status === 404) {
    clearKeeperModeCache();
    return { ok: false, hubAway: true, reason: response.json?.error || "HTTP 404" };
  }
  if (!response.ok || !response.json) {
    let reason = response.json?.error || response.reason || (response.ok ? "its answer could not be read" : `HTTP ${response.status}`);
    if (response.status === 401 && /stale/i.test(reason)) reason = "this computer's clock is over 2 minutes off the hub's — set the clock right";
    return { ok: false, failed: true, reason };
  }
  // Advise mode: the keeper only says what it would have chosen, holding no slot. Old rules decide;
  // the caller shows the advice in one line. No top-level placements — nothing may treat it as a pick.
  if (response.json.advisory) {
    return { ok: true, advisory: true, advice: { placements: response.json.placements ?? [], machines: response.json.machines ?? [], none: !!response.json.none } };
  }
  if (!Array.isArray(response.json.placements)) {
    return { ok: false, hubAway: true, reason: response.json?.error || `HTTP ${response.status}` };
  }
  const { placements, machines, none } = response.json;
  return { ok: true, placements, machines: machines ?? [], none: !!none, reservationMs: response.json.reservationMs };
}

// The reservation ends when the job reports in. A failure report (the machine refused the job)
// gives the slot back at once instead of sitting out the TTL; a lost report changes nothing.
export async function reportPlacement(project, id, { failed = false, renew = false, reason = "", post = signedPost, hub = resolveHub(project), session, timeoutMs = 8000 } = {}) {
  if (!id) return;
  try { await post(`${hub}/machines/place/report`, { project, id, failed: failed === true, renew: renew === true, reason: String(reason || "").slice(0, 200) }, { project, session, timeoutMs }); } catch { /* the TTL ends it */ }
}

// #19113 (C of #19274): the keeper only knows machines that beat. A configured default it reads
// as "away" is probed over SSH like the old rules, the fresh sample posted as a beat so the
// keeper can judge it. "fresh": nothing to do. "probed": beat posted. "away": probe failed, {now}
// says why. "unknown": no keeper view (old hub / keeper off) — the caller's rules handle it.
export async function refreshStaleBeat(project, machine, { config = readMachinesConfig(), get = signedGet, post = signedPost, probe = probeMachine, hub = resolveHub(project), session, timeoutMs = 8000 } = {}) {
  const label = String(machine || "");
  const row = knownMachines(config).find(one => one.label === label);
  if (!label || !row) return { state: "unknown" };
  let view = null;
  try { view = await get(`${hub}/machines/keeper`, { project, session, timeoutMs }); } catch { view = null; }
  if (!view?.ok || !Array.isArray(view.json?.machines)) return { state: "unknown" };
  const seen = view.json.machines.find(m => m.machine === label);
  if (seen && seen.state !== "away") return { state: "fresh" };
  try {
    const sample = probe(row.ssh);
    if (sample.machine !== label) return { state: "away", now: `its SSH route answers as ${sample.machine}` };
    const beat = await post(`${hub}/machines/health`, { ...sample.health, project }, { project, session, timeoutMs });
    if (!beat?.ok) return { state: "away", now: "its SSH answered, but the hub rejected the fresh heartbeat" };
    return { state: "probed", now: "it answers" };
  } catch (error) {
    return { state: "away", now: `no answer (${oneLine(error)})` };
  }
}
function oneLine(error) { return String(error?.message || error).replace(/\s+/g, " ").trim(); }

// An SSH health sample bootstraps the first seat; its runner keeps the same heartbeat alive.
export async function placementMachines(project, { config = readMachinesConfig(), get = signedGet, post = signedPost, probe = probeMachine, hub = resolveHub(project), session, signer = resolveProjectSigner } = {}) {
  session ||= process.env.RELAY_SESSION || (await signer(hub, project)).name;
  const response = await get(`${hub}/machines/health`, { project, session, timeoutMs: 8000 });
  if (!response.ok) throw new Error(response.reason || "Could not read machine health from the hub.");
  return Promise.all(knownMachines(config).map(async row => {
    let health = response.json?.machines?.find(item => item.machine === row.label);
    try {
      if (!SSH_ROUTE.test(row.ssh)) throw new Error("No valid SSH route configured.");
      if (!freshHealth(health)) {
        const sample = probe(row.ssh);
        if (sample.machine !== row.label) throw new Error("SSH now reaches a different machine. Remove this route and add the correct device.");
        const beat = await post(`${hub}/machines/health`, { ...sample.health, project }, { project, session, timeoutMs: 8000 });
        if (!beat.ok) throw new Error(beat.json?.error || beat.reason || "The hub rejected the machine's health probe.");
        health = { ...sample.health, ts: Date.now() };
      }
      const available = freshHealth(health);
      return { ...row, available, reason: available ? "" : "No fresh machine heartbeat." };
    } catch (error) { return { ...row, available: false, reason: error.message }; }
  }));
}
