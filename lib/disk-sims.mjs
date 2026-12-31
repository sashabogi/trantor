// Agent-created simulators carry per-job claims; human devices are never disposable.
import { join } from "node:path";
import * as nodeFs from "node:fs";

export const SIM_IDLE_DEFAULT_DAYS = 1;
const UDID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

export function simRegistryPath(home) {
  return join(home, ".agent-bus", "simulators.json");
}

export function readSimRegistry(fs, home) {
  let registry = {};
  try {
    const value = JSON.parse(fs.readFileSync(simRegistryPath(home), "utf8"));
    if (value && Object.getPrototypeOf(value) === Object.prototype) registry = value;
  } catch {}
  const io = { ...nodeFs, ...fs };
  try {
    for (const name of io.readdirSync(join(home, ".agent-bus", "simulators.pending"))) {
      const id = name.replace(/\.json$/, "");
      if (UDID.test(id)) registry[id] = { ...registry[id], udid: id, createdByAgent: false, pendingClaim: true };
    }
  } catch {}
  return registry;
}

export function pendingSimulator(fs, home, udid) {
  const io = { ...nodeFs, ...fs };
  const dir = join(home, ".agent-bus", "simulators.pending");
  io.mkdirSync(dir, { recursive: true });
  io.writeFileSync(join(dir, `${udid}.json`), JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
}

// Writers use the same directory lock as apple_gate.py, then atomically replace the registry.
export function writeSimRegistry(fs, home, registry) {
  const file = simRegistryPath(home);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function lockedRegistry(fs, home, update) {
  const io = { ...nodeFs, ...fs };
  const bus = join(home, ".agent-bus"), lock = join(bus, "simulators.write-lock");
  const token = `${process.pid}-${Date.now()}-${Math.random()}`;
  io.mkdirSync(bus, { recursive: true });
  const deadline = Date.now() + 2500;
  for (;;) {
    try {
      io.mkdirSync(lock);
      io.writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, at: Date.now(), token }), { mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        let owner;
        try { owner = JSON.parse(io.readFileSync(join(lock, "owner.json"), "utf8")); } catch {}
        let dead = false;
        if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0); } catch (e) { dead = e.code === "ESRCH"; }
        }
        if (dead || Date.now() - (Number(owner?.at) || io.statSync(lock).mtimeMs) > 30000) {
          const stale = `${lock}.${token}.stale`;
          io.renameSync(lock, stale);
          io.rmSync(stale, { recursive: true, force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) throw Error("simulator registry is busy");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  const guarded = { ...io, renameSync: (from, to) => {
    if (JSON.parse(io.readFileSync(join(lock, "owner.json"), "utf8")).token !== token) throw Error("simulator registry lease expired");
    io.renameSync(from, to);
  } };
  try { return update(guarded); } finally {
    try {
      if (JSON.parse(io.readFileSync(join(lock, "owner.json"), "utf8")).token === token) io.rmSync(lock, { recursive: true });
    } catch {}
  }
}

/** Merge one sighting. createdByAgent is sticky: only a `simctl create` through the gate sets it.
 * A sighting for a DIFFERENT card clears cardDone — the mark belongs to the old card, and a
 * reopened card must not inherit a deletion license the hub never gave it. */
export function recordSimulator({ fs, home, now = Date.now() }, { udid, name, project, seat, card = null, createdByAgent = false, deviceType = "", runtime = "" }) {
  if (!UDID.test(String(udid || ""))) return null;
  try { return lockedRegistry(fs, home, fs => {
  const registry = readSimRegistry(fs, home);
  const previous = registry[udid] && Object.getPrototypeOf(registry[udid]) === Object.prototype ? registry[udid] : {};
  card = Number(card) > 0 ? Number(card) : null;
  seat = String(seat || "").split(":")[0];
  const cardChanged = card != null && card !== previous.card;
  registry[udid] = {
    ...previous,
    deviceType: deviceType || previous.deviceType || "",
    runtime: runtime || previous.runtime || "",
    claims: [...(previous.claims || []).filter(claim => claim.project !== project || claim.seat !== seat || claim.card !== card),
      { project, seat, card, usedAt: now }],
    releasedAt: null,
    udid,
    name: name || previous.name || "",
    project: project || previous.project || "",
    seat: seat || previous.seat || "",
    card: card ?? previous.card ?? null,
    cardDone: cardChanged ? false : previous.cardDone === true,
    createdAt: Number(previous.createdAt) || now,
    createdByAgent: previous.createdByAgent === true || createdByAgent === true,
    usedByAgent: true,
    lastUsedAt: now,
  };
  writeSimRegistry(fs, home, registry);
  return registry[udid];
  }); } catch (error) {
    try { pendingSimulator(fs, home, udid); } catch {}
    console.error(`Warning: simulator ownership pending: ${error.message}; device retained for review`);
    return null;
  }
}

/** The seat's runner calls this when the card left the seat (testing/done): its simulators may age out. */
export function markCardSimulators({ fs, home }, card, done = true) {
  const id = Number(card);
  if (!Number.isSafeInteger(id) || id < 1) return 0;
  return lockedRegistry(fs, home, fs => {
  const registry = readSimRegistry(fs, home);
  let changed = 0;
  for (const record of Object.values(registry)) {
    if (record?.card === id && record.cardDone !== done) { record.cardDone = done; changed++; }
  }
  if (changed) writeSimRegistry(fs, home, registry);
  return changed;
  });
}

/** Reuse only an agent-created device of the same project, type and runtime. */
export function sharedSimulator({ fs, home }, { project, deviceType, runtime }) {
  if (!project || !deviceType || !runtime) return null;
  return Object.values(readSimRegistry(fs, home)).filter(row => row.createdByAgent === true
    && row.project === project && row.deviceType === deviceType && row.runtime === runtime)
    .sort((a, b) => Number(b.lastUsedAt) - Number(a.lastUsedAt))[0] || null;
}

/** Release only this job's claim. A concurrent job's claim prevents shutdown. */
export function finishCardSimulators({ fs, home, exec, now = Date.now() }, { project, seat, card }) {
  return lockedRegistry(fs, home, fs => {
  const registry = readSimRegistry(fs, home), results = [];
  for (const record of Object.values(registry)) {
    if (record?.createdByAgent !== true || !UDID.test(record.udid || "")) continue;
    const claims = record.claims || [{ project: record.project, seat: record.seat, card: record.card }];
    const matches = claim => claim.project === project && String(claim.seat).split(":")[0] === String(seat).split(":")[0] && (card == null || Number(claim.card) === Number(card));
    if (!claims.some(matches)) continue;
    record.claims = claims.filter(claim => !matches(claim));
    if (record.claims.length) continue;
    record.cardDone = true;
    record.releasedAt ||= now;
    record.lastUsedAt = Math.max(record.lastUsedAt || 0, record.releasedAt);
    const list = exec("xcrun", ["simctl", "list", "devices", "--json"]);
    if (list.status !== 0) { results.push({ id: record.udid, ok: false }); continue; }
    let device;
    try { device = Object.values(JSON.parse(list.stdout).devices).flat().find(d => d.udid === record.udid); } catch {}
    if (!device) continue;
    const stopped = device.state === "Shutdown" ? { status: 0 } : exec("xcrun", ["simctl", "shutdown", record.udid]);
    results.push({ id: record.udid, ok: stopped.status === 0 });
  }
  writeSimRegistry(fs, home, registry);
  return results;
  });
}
