// #19113: the machine keeper (part A of #19112). From the heartbeats the hub already stores it
// says what each machine is — free, busy, full, refused, away — and chooses where new work goes,
// with reservations, so ten starts in one second never take the same place. Rules and numbers
// only; the card carries the story, the thresholds' reasons, and the hysteresis windows.

import { randomUUID } from "node:crypto";
import { asRecord } from "../lib/decode.mjs";
import { CAPACITY_STALE_MS, machineHealthRows, recordMachineBeat } from "../lib/capacity-machines.mjs";
import { MIN_START_FREE_PCT } from "../lib/disk.mjs";
import { seatUsageProvider } from "../lib/seat-usage-provider.mjs";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

export const KEEPER_BUSY_LOAD_PCT = Number(process.env.KEEPER_BUSY_LOAD_PCT || 70);     // load per core
export const KEEPER_FULL_LOAD_PCT = Number(process.env.KEEPER_FULL_LOAD_PCT || 200);    // 2 jobs per core: saturated
export const KEEPER_BUSY_MEM_PCT = Number(process.env.KEEPER_BUSY_MEM_PCT || 80);
export const KEEPER_FULL_MEM_PCT = Number(process.env.KEEPER_FULL_MEM_PCT || 95);
export const KEEPER_BUSY_SWAP_PCT = Number(process.env.KEEPER_BUSY_SWAP_PCT || 50);
export const KEEPER_FULL_SWAP_PCT = Number(process.env.KEEPER_FULL_SWAP_PCT || 90);
export const KEEPER_FULL_SWAP_MIN = Number(process.env.KEEPER_FULL_SWAP_MIN || 512 * MiB);
export const KEEPER_BUSY_ENTER_MS = Number(process.env.KEEPER_BUSY_ENTER_MS || 2 * 60 * 1000);
export const KEEPER_BUSY_LEAVE_MS = Number(process.env.KEEPER_BUSY_LEAVE_MS || 5 * 60 * 1000);
export const KEEPER_HISTORY_EVERY_MS = Number(process.env.KEEPER_HISTORY_EVERY_MS || 5 * 60 * 1000);
export const KEEPER_HISTORY_KEEP_MS = Number(process.env.KEEPER_HISTORY_KEEP_MS || 48 * 60 * 60 * 1000);
export const KEEPER_RESERVATION_MS = Number(process.env.KEEPER_RESERVATION_MS || 10 * 60 * 1000);
// Planning number: one seat or run is expected to occupy about this many cores on average.
export const KEEPER_SEAT_CORES = Number(process.env.KEEPER_SEAT_CORES || 2);

// ---------------------------------------------------------------------------
// Pure assessment: one beat row -> { state, reason }
// ---------------------------------------------------------------------------

const pct = (used, total) => (Number.isFinite(used) && Number.isFinite(total) && total > 0 ? (100 * used) / total : null);

/** What a machine without a usable memory reading gets: memory is unknown, never full. */
export function memoryReading(row) {
  const pressure = row?.memPressurePct;
  if (Number.isFinite(pressure) && pressure >= 0 && pressure <= 100) {
    return { known: true, pressure, freeBytes: Number.isFinite(row.memTotal) ? (row.memTotal * (100 - pressure)) / 100 : null };
  }
  return { known: false, pressure: null, freeBytes: null };
}

// A beat row (from machineHealthRows) plus the machine's drains and hysteresis record -> state.
export function assessMachine(row, { nowMs, drains: drainsArg, records: recordsArg, staleMs = CAPACITY_STALE_MS } = {}) {
  const drains = drainsArg ?? keeperDrainsMap;
  const records = recordsArg ?? keeperRecordsMap;
  if (!row || !Number.isFinite(row.ts) || nowMs - row.ts > staleMs) {
    const age = row?.ts ? Math.max(0, Math.round((nowMs - row.ts) / 1000)) : null;
    return { state: "away", reason: row?.ts ? `no heartbeat for ${age}s` : "never reported" };
  }
  const machine = row.machine;
  const drained = drains?.get?.(machine);
  if (drained) return { state: "refused", reason: `drained: ${drained}` };

  const load = Number(row.cpuPct);
  const mem = memoryReading(row);
  const swapPct = pct(row.swapUsed, row.swapTotal);
  const diskPct = Number.isFinite(row.diskFree) && Number.isFinite(row.diskTotal) && row.diskTotal > 0
    ? (100 * row.diskFree) / row.diskTotal : null;

  // FULL is instant: the newest beat already says the machine cannot take work.
  if (diskPct != null && diskPct < MIN_START_FREE_PCT) {
    return { state: "full", reason: `disk ${diskPct.toFixed(1)}% free, under the ${MIN_START_FREE_PCT}% floor` };
  }
  if (mem.known && mem.pressure >= KEEPER_FULL_MEM_PCT) {
    return { state: "full", reason: `memory pressure ${Math.round(mem.pressure)}%` };
  }
  // #19274 E: macOS grows swap as needed, so swap use alone is normal there and never reads full —
  // a Mac is judged on its memory pressure (and load) instead.
  if (String(row.platform || "").toLowerCase() !== "darwin" && swapPct != null && row.swapTotal >= KEEPER_FULL_SWAP_MIN && swapPct >= KEEPER_FULL_SWAP_PCT) {
    return { state: "full", reason: `swap ${Math.round(swapPct)}% used` };
  }
  if (Number.isFinite(load) && load >= KEEPER_FULL_LOAD_PCT) {
    return { state: "full", reason: `load ${(load / 100).toFixed(1)} per core` };
  }

  // BUSY is a trend: the hysteresis record decides, fed by the newest beat's level.
  const record = records?.get?.(machine);
  if (record?.busy) {
    return { state: "busy", reason: busyReason(load, mem, swapPct) };
  }
  return { state: "free", reason: "" };
}

function busyReason(load, mem, swapPct) {
  const parts = [];
  if (Number.isFinite(load) && load >= KEEPER_BUSY_LOAD_PCT) parts.push(`load ${(load / 100).toFixed(1)} per core`);
  if (mem.known && mem.pressure >= KEEPER_BUSY_MEM_PCT) parts.push(`memory pressure ${Math.round(mem.pressure)}%`);
  if (swapPct != null && swapPct >= KEEPER_BUSY_SWAP_PCT) parts.push(`swap ${Math.round(swapPct)}% used`);
  return parts.join(", ") || "loaded";
}

// The newest beat's busy signal: is this sample at busy level?
function busyLevel(row) {
  const load = Number(row?.cpuPct);
  if (Number.isFinite(load) && load >= KEEPER_BUSY_LOAD_PCT) return true;
  const mem = memoryReading(row);
  if (mem.known && mem.pressure >= KEEPER_BUSY_MEM_PCT) return true;
  const swapPct = pct(row?.swapUsed, row?.swapTotal);
  return swapPct != null && swapPct >= KEEPER_BUSY_SWAP_PCT;
}

// ---------------------------------------------------------------------------
// Needs: does a machine fit what the job asks for?
// ---------------------------------------------------------------------------

const fitInt = (v) => (Number.isInteger(v) && v > 0 ? v : null);
const fitNum = (v) => (Number.isFinite(v) && v > 0 ? v : null);

export function normalizeNeeds(raw) {
  const needs = {};
  const os = String(raw?.os || "").trim().toLowerCase();
  if (os) needs.os = os.slice(0, 40);
  const cores = fitInt(Number(raw?.cores));
  if (cores) needs.cores = cores;
  const memGb = fitNum(Number(raw?.memGb));
  if (memGb) needs.memGb = memGb;
  const diskGb = fitNum(Number(raw?.diskGb));
  if (diskGb) needs.diskGb = diskGb;
  if (Array.isArray(raw?.tools)) {
    const tools = raw.tools.map(t => String(t || "").trim().toLowerCase()).filter(Boolean).slice(0, 20);
    if (tools.length) needs.tools = tools;
  }
  return needs;
}

/** Why a machine refuses a job, or "" when it fits. tools are checked by the client's own SSH
 *  probe (the hub does not inventory tools); unknown fields never refuse. */
export function refusalReason(row, needs) {
  const platform = String(row?.platform || "").trim().toLowerCase();
  if (needs.os && platform && platform !== needs.os) {
    return `runs ${platform}, needs ${needs.os}`;
  }
  if (needs.cores && Number.isFinite(row?.cores) && row.cores < needs.cores) {
    return `${row.cores} cores, needs ${needs.cores}`;
  }
  if (needs.memGb && Number.isFinite(row?.memTotal) && row.memTotal < needs.memGb * GiB) {
    return `${(row.memTotal / GiB).toFixed(0)} GiB memory, needs ${needs.memGb}`;
  }
  if (needs.diskGb && Number.isFinite(row?.diskFree) && row.diskFree < needs.diskGb * GiB) {
    return `${(row.diskFree / GiB).toFixed(1)} GiB disk free, needs ${needs.diskGb}`;
  }
  return "";
}

// ---------------------------------------------------------------------------
// Sign-in knowledge: what the hub already knows about who can run where
// ---------------------------------------------------------------------------

// A balance entry's provider names the same provider under several spellings.
const PROVIDER_NAMES = {
  kimi: ["kimi", "moonshot"],
  glm: ["glm", "zhipu", "zai", "z.ai"],
};
const providerNames = provider => PROVIDER_NAMES[provider] ?? [provider];

function snapshotFor(balances, machine) {
  const wanted = String(machine || "").toLowerCase();
  if (!wanted) return null;
  const found = Object.entries(balances ?? {}).find(([key]) => key.toLowerCase() === wanted);
  return asRecord(found?.[1]);
}

// A machine the hub knows nothing about is never refused on sign-in grounds — only a positive
// "not set up", "not usable" or "signed out" from the posted balances or the live seat rows counts.
export function signinRefusal(machine, agent, { balances = {}, peers = {} } = {}, nowMs = Date.now()) {
  const who = String(agent || "").trim();
  if (!who) return "";
  const provider = seatUsageProvider({ agent: who });
  const names = providerNames(provider);
  const matches = value => names.includes(String(value || "").toLowerCase());
  const snap = snapshotFor(balances, machine);
  if (snap) {
    const profileRaw = asRecord(snap.profile);
    const profile = profileRaw && !Array.isArray(profileRaw) ? profileRaw : {};
    const entries = Array.isArray(snap.entries) ? snap.entries : [];
    const entry = entries.find(one => matches(one?.provider));
    // A live balance row is the truth about that provider: it decides before the profile list,
    // so a usable codex entry is not refused just because the profile names only kimi.
    if (entry && entry.ok === false) return `the ${entry.label || provider} sign-in there is not usable`;
    if (entry && Number.isFinite(entry.remaining) && entry.remaining <= 0) return `${who} is used up there`;
    const configured = Object.keys(profile);
    if (!entry && configured.length && !configured.some(matches)) return `${who} is not signed in there`;
  }
  const SEEN_MS = 30 * 60 * 1000;
  for (const [session, peer] of Object.entries(peers ?? {})) {
    const row = asRecord(peer);
    if (!row) continue;
    if (String(row.machine || "").toLowerCase() !== String(machine || "").toLowerCase()) continue;
    if (!Number.isFinite(row.lastSeen) || nowMs - row.lastSeen > SEEN_MS) continue;
    if (seatUsageProvider({ session, llm: row.llm, agent: row.agent }) !== provider) continue;
    const status = String(row.status || "");
    if (/signed out/i.test(status)) return `${who} is signed out there`;
    // Only a seat PARKED for auth trouble counts — a seat that merely works on something auth
    // ("fixing the auth page") is a working seat, not a broken sign-in.
    if (/\bauth\b/i.test(status) && /park|stuck|fail|invalid|expired|unusable|not usable|broken/i.test(status)) {
      return `${who} is parked there for an unusable sign-in`;
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Keeper state: hysteresis records, drains, reservations, history
// ---------------------------------------------------------------------------

const keeperRecordsMap = new Map();     // machine -> { evalMs, busyAccumMs, calmAccumMs, busy, history: [{ts, loadPct, memPct, swapPct, diskFreePct}] }
const keeperDrainsMap = new Map();      // machine -> reason
const reservations = new Map(); // id -> { id, machine, project, kind, needs, createdMs, expiresMs }

export function resetKeeperForTest() {
  keeperRecordsMap.clear();
  keeperDrainsMap.clear();
  reservations.clear();
}

// One fresh beat into the hysteresis record; returns the record.
export function feedKeeperRow(row, nowMs) {
  const machine = row.machine;
  const rec = keeperRecordsMap.get(machine) ?? { evalMs: nowMs, busyAccumMs: 0, calmAccumMs: 0, busy: false, history: [] };
  let dt = Math.max(0, nowMs - (rec.evalMs ?? nowMs));
  const busy = busyLevel(row);
  // #19274 M: a silence past the stale window says nothing about the in-between — the gap's own
  // duration must not count toward busy entry (one loaded beat after a 130 s gap is not busy at
  // once). The calm side keeps its spell-long accumulation, however sparsely sampled.
  const countedMs = busy && dt > CAPACITY_STALE_MS ? 0 : dt;
  if (busy) {
    rec.calmAccumMs = 0;
    rec.busyAccumMs = (rec.busy ? 0 : rec.busyAccumMs) + countedMs;
    if (!rec.busy && rec.busyAccumMs >= KEEPER_BUSY_ENTER_MS) { rec.busy = true; rec.busyAccumMs = 0; }
  } else {
    rec.busyAccumMs = 0;
    // Calm time accumulates through the whole busy spell, beat by beat — zeroing it at each feed
    // would keep a loaded machine busy forever.
    rec.calmAccumMs += countedMs;
    if (rec.busy && rec.calmAccumMs >= KEEPER_BUSY_LEAVE_MS) { rec.busy = false; rec.calmAccumMs = 0; }
  }
  rec.evalMs = nowMs;
  const last = rec.history.at(-1);
  if (!last || nowMs - last.ts >= KEEPER_HISTORY_EVERY_MS) {
    const cut = nowMs - KEEPER_HISTORY_KEEP_MS;
    rec.history = rec.history.filter(p => p.ts >= cut);
    const swapPct = pct(row.swapUsed, row.swapTotal);
    rec.history.push({
      ts: nowMs,
      loadPct: Number.isFinite(row.cpuPct) ? Math.round(row.cpuPct) : null,
      memPct: Number.isFinite(row.memPressurePct) ? Math.round(row.memPressurePct) : null,
      swapPct: swapPct != null ? Math.round(swapPct) : null,
      diskFreePct: Number.isFinite(row.diskFree) && Number.isFinite(row.diskTotal) && row.diskTotal > 0
        ? Math.round((100 * row.diskFree) / row.diskTotal) : null,
    });
  }
  keeperRecordsMap.set(machine, rec);
  return rec;
}

// Every row the capacity mirror holds, fed into the keeper. Called on each heartbeat.
export function feedKeeperRows(nowMs) {
  for (const row of machineHealthRows(nowMs)) feedKeeperRow(row, nowMs);
}

// Mirror hook for the capacity route: record the beat, then feed the keeper with it.
export function recordBeatAndFeed(body, receiveMs) {
  if (!recordMachineBeat(body, receiveMs)) return false;
  feedKeeperRows(receiveMs);
  return true;
}

export function setDrain(machine, reason) {
  if (reason) keeperDrainsMap.set(machine, String(reason).slice(0, 200));
  else keeperDrainsMap.delete(machine);
}
export function keeperDrains() { return keeperDrainsMap; }
// Hub state is the durable copy; the map is the live cache. Called once at hub start.
export function restoreKeeperDrains(entries) {
  keeperDrainsMap.clear();
  for (const [machine, reason] of Object.entries(entries ?? {})) {
    if (reason) keeperDrainsMap.set(String(machine), String(reason).slice(0, 200));
  }
}

// #19113 (decision B of #19274): one mode for the whole hub. Off (the default) answers like an old
// hub so nothing changes until the owner turns the keeper on; advise says what it would have chosen;
// on lets it choose. Hub state, like the drains.
export const KEEPER_MODES = new Set(["off", "advise", "on"]);
let keeperModeValue = "off";
export function keeperMode() { return keeperModeValue; }
export function restoreKeeperMode(mode) { keeperModeValue = KEEPER_MODES.has(mode) ? mode : "off"; }

export function expireReservations(nowMs) {
  for (const [id, r] of reservations) if (r.expiresMs <= nowMs) reservations.delete(id);
}
export function keeperReservations(nowMs) {
  expireReservations(nowMs);
  return reservations;
}
// #19274 I: reservations are hub state, like drains and the mode — a restart must not hand a slot
// out twice. The map is the live cache of what the store holds; expired rows drop at restore.
export function restoreKeeperReservations(rows, nowMs = Date.now()) {
  reservations.clear();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r?.id && r.expiresMs > nowMs) reservations.set(String(r.id), { ...r });
  }
}
// The reservation ends when the job reports in. A failure report gives the slot back at once —
// the machine refused the job, so its reservation must not sit out the TTL. A renewal (J of
// #19274: a run outlives the TTL) extends it and keeps the slot.
export function reportReservation(id, project, nowMs, { failed = false, renew = false } = {}) {
  expireReservations(nowMs);
  const r = reservations.get(String(id || ""));
  if (!r) return { ok: false, error: "no such reservation" };
  if (!project) return { ok: false, error: "project required" };
  if (r.project !== project) return { ok: false, error: "reservation belongs to another project" };
  if (renew) {
    r.expiresMs = nowMs + KEEPER_RESERVATION_MS;
    return { ok: true, machine: r.machine, renewed: true };
  }
  reservations.delete(r.id);
  return { ok: true, machine: r.machine, failed: !!failed };
}

export function keeperHistory(machine) {
  return keeperRecordsMap.get(machine)?.history ?? [];
}

// ---------------------------------------------------------------------------
// Placement: an ordered list, a reason per machine, and reservations that count
// ---------------------------------------------------------------------------

const STATE_RANK = { free: 0, busy: 1, full: 2, refused: 3, away: 4 };

function slotsFor(row) {
  const cores = Number.isFinite(row?.cores) && row.cores > 0 ? row.cores : KEEPER_SEAT_CORES;
  return Math.max(1, Math.floor(cores / KEEPER_SEAT_CORES));
}

/** Where {count} jobs of {kind} for {project} should run, from live beats: free before busy, then
 *  calmer, then emptier disk; busy takes seats but no heavy runs; full, refused and away take
 *  nothing. Each placement reserves its slot for the next call. {prefer}, {exclude}, {hosts} and
 *  {knowledge} carry the preference, tried machines, label -> computer map, and sign-in knowledge. */
export function placeWork({ project, kind, count, needs = {}, agent = "", prefer = "", exclude = [], hosts = {}, knowledge = {}, nowMs, rows = machineHealthRows(nowMs), staleMs, id = randomUUID, ask = "", reservations: store = reservations }) {
  expireReservations(nowMs);
  const excluded = new Set(exclude.map(one => String(one || "").toLowerCase()).filter(Boolean));
  // The beat names the computer it runs on; that word wins over the client's route strings, which
  // on a two-account computer fall back to the asking account's own label and count it twice.
  const beatHost = new Map(); // machine label (lower) -> the host its beat claims
  for (const row of rows) {
    const own = String(row?.host || "").trim();
    if (own) beatHost.set(String(row.machine).toLowerCase(), own.toLowerCase());
  }
  const hostOf = machine => {
    const own = beatHost.get(String(machine || "").toLowerCase());
    if (own) return own;
    const by = Object.entries(hosts ?? {}).find(([label]) => label.toLowerCase() === String(machine || "").toLowerCase());
    return (by ? String(by[1]) : String(machine || "")).toLowerCase();
  };
  const seen = new Map(); // machine -> assessed entry for the response
  for (const row of rows) {
    const refusal = refusalReason(row, needs)
      || (agent ? signinRefusal(row.machine, agent, knowledge, nowMs) : "");
    const assessed = refusal
      ? { state: "refused", reason: refusal }
      : assessMachine(row, { nowMs, staleMs, drains: keeperDrainsMap, records: keeperRecordsMap });
    const swapPct = pct(row.swapUsed, row.swapTotal);
    const placeable = assessed.state === "free" || (assessed.state === "busy" && kind === "seat");
    seen.set(row.machine, {
      machine: row.machine,
      state: assessed.state,
      reason: assessed.reason,
      loadPct: Number.isFinite(row.cpuPct) ? Math.round(row.cpuPct) : null,
      memPct: Number.isFinite(row.memPressurePct) ? Math.round(row.memPressurePct) : null,
      swapPct: swapPct != null ? Math.round(swapPct) : null,
      diskFreePct: Number.isFinite(row.diskFree) && Number.isFinite(row.diskTotal) && row.diskTotal > 0
        ? Math.round((100 * row.diskFree) / row.diskTotal) : null,
      cores: Number.isFinite(row.cores) ? row.cores : null,
      platform: String(row.platform || "") || null,
      slots: placeable ? slotsFor(row) : 0,
      taken: 0,
      left: 0,
      excluded: excluded.has(String(row.machine).toLowerCase()),
    });
  }
  // Slots are the computer's, not the account's: a host with two beat rows counts them once.
  const hostSlots = new Map(); // host -> the computer's slots
  for (const entry of seen.values()) {
    const host = hostOf(entry.machine);
    if (!hostSlots.has(host) || entry.slots > hostSlots.get(host)) hostSlots.set(host, entry.slots);
  }
  // A reported-in reservation is gone while the seat it started still occupies the machine, so
  // live seats count as taken slots too — one per agent peer the hub has seen lately, per host.
  // #19274 F: a person's own chat (any session not kind "agent") takes no slot; an idle seat takes
  // only a small share, so eight idle seats do not eat a 16-core machine's eight slots.
  const SEAT_SEEN_MS = 30 * 60 * 1000;
  const IDLE_SEAT_SHARE = 0.5;
  const seatsByHost = new Map(); // host -> [{session, weight}], whatever account name they carry
  for (const [session, peer] of Object.entries(knowledge.peers ?? {})) {
    const row = asRecord(peer);
    if (!row) continue;
    if (row.kind !== "agent") continue;   // people, orchestrators and plain chats take no seat slot
    if (!Number.isFinite(row.lastSeen) || nowMs - row.lastSeen > SEAT_SEEN_MS) continue;
    const host = hostOf(String(row.machine || ""));
    if (!host) continue;
    const weight = /\bidle\b/i.test(String(row.status || "")) ? IDLE_SEAT_SHARE : 1;
    const list = seatsByHost.get(host) ?? [];
    list.push({ session: String(session), weight });
    seatsByHost.set(host, list);
  }
  const hostReserved = new Map(); // host -> live reservations, whatever account name they carry
  for (const r of store.values()) {
    const host = hostOf(r.machine);
    hostReserved.set(host, (hostReserved.get(host) ?? 0) + 1);
  }
  const hostTaken = new Map(hostReserved);
  for (const [host, sessions] of seatsByHost) hostTaken.set(host, (hostTaken.get(host) ?? 0) + sessions.reduce((sum, one) => sum + one.weight, 0));
  for (const entry of seen.values()) {
    const host = hostOf(entry.machine);
    const taken = hostTaken.get(host) ?? 0;
    entry.taken = taken;
    entry.left = Math.max(0, (hostSlots.get(host) ?? 0) - taken);
    // Plain words for why a live machine gave nothing.
    if (entry.slots > 0 && entry.left === 0 && !entry.reason) {
      const parts = [];
      const reserved = hostReserved.get(host) ?? 0;
      if (reserved) parts.push(reserved === 1 ? "its one slot is reserved" : `all ${reserved} slots are reserved`);
      const sessions = seatsByHost.get(host) ?? [];
      if (sessions.length) {
        const names = sessions.map(one => one.session);
        parts.push(names.length === 1 ? `${names[0]} runs there` : `${names.length} seats run there (${names.slice(0, 3).join(", ")})`);
      }
      entry.reason = parts.join("; ") || "its slots are taken";
    }
  }

  const rankOf = entry => [STATE_RANK[entry.state], entry.loadPct ?? 999, -(entry.diskFreePct ?? -1)];
  const byRank = (a, b) => {
    const ra = rankOf(a), rb = rankOf(b);
    for (let i = 0; i < ra.length; i += 1) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return a.machine.localeCompare(b.machine);
  };
  // Hosts ordered by their best machine; machines listed under their host, alphabetical inside.
  const hostBest = new Map();
  for (const entry of seen.values()) {
    const host = hostOf(entry.machine);
    if (!hostBest.has(host) || byRank(entry, hostBest.get(host)) < 0) hostBest.set(host, entry);
  }
  const orderedHosts = [...hostBest.keys()].sort((a, b) => byRank(hostBest.get(a), hostBest.get(b)));
  // The configured machine is a preference: its host is asked first while it can take the job.
  const wanted = String(prefer || "").toLowerCase();
  if (wanted) {
    const entry = [...seen.values()].find(one => one.machine.toLowerCase() === wanted);
    if (entry && entry.slots > 0 && !entry.excluded) {
      const host = hostOf(entry.machine);
      if ((hostSlots.get(host) ?? 0) - (hostTaken.get(host) ?? 0) > 0) {
        orderedHosts.splice(orderedHosts.indexOf(host), 1);
        orderedHosts.unshift(host);
      }
    }
  }
  const machines = orderedHosts.flatMap(host => [...seen.values()].filter(entry => hostOf(entry.machine) === host)
    .sort((a, b) => a.machine.localeCompare(b.machine)));

  const hostTakenMachine = new Map(); // machine -> live reservations on that account
  for (const r of store.values()) {
    const key = String(r.machine).toLowerCase();
    hostTakenMachine.set(key, (hostTakenMachine.get(key) ?? 0) + 1);
  }
  const pickMachine = host => {
    const members = [...seen.values()].filter(entry => hostOf(entry.machine) === host && entry.slots > 0 && !entry.excluded);
    if (!members.length) return "";
    const wanted = String(prefer || "").toLowerCase();
    const picked = members.find(entry => entry.machine.toLowerCase() === wanted)
      ?? members.sort((a, b) => (hostTakenMachine.get(a.machine.toLowerCase()) ?? 0) - (hostTakenMachine.get(b.machine.toLowerCase()) ?? 0)
        || b.slots - a.slots || a.machine.localeCompare(b.machine))[0];
    return picked.machine;
  };

  const placements = [];
  // One slot per host per pass, in rank order, until the count is met — an ask for several seats
  // spreads like that many single asks, and no host beyond the first is starved.
  for (let round = 0; placements.length < count && round < count; round += 1) {
    let placedThisRound = false;
    for (const host of orderedHosts) {
      if (placements.length >= count) break;
      const left = (hostSlots.get(host) ?? 0) - (hostTaken.get(host) ?? 0);
      if (left <= 0) continue;
      const machine = pickMachine(host);
      if (!machine) continue;
      const entry = seen.get(machine);
      const reservation = {
        id: id(), machine: entry.machine, project, kind, agent, needs, ask: String(ask || "").slice(0, 64),
        createdMs: nowMs, expiresMs: nowMs + KEEPER_RESERVATION_MS,
      };
      store.set(reservation.id, reservation);
      hostTaken.set(host, (hostTaken.get(host) ?? 0) + 1);
      hostTakenMachine.set(machine.toLowerCase(), (hostTakenMachine.get(machine.toLowerCase()) ?? 0) + 1);
      for (const member of seen.values()) {
        if (hostOf(member.machine) !== host) continue;
        member.taken += 1;
        member.left = Math.max(0, member.left - 1);
      }
      placements.push({
        machine: entry.machine, state: entry.state,
        reason: entry.state === "busy" ? `placed on a busy machine: ${entry.reason}` : "",
        reservation: { id: reservation.id, expiresMs: reservation.expiresMs },
      });
      placedThisRound = true;
    }
    if (!placedThisRound) break;
  }
  return { placements, machines, none: placements.length < count };
}

// ---------------------------------------------------------------------------
// Hub route
// ---------------------------------------------------------------------------

const KINDS = new Set(["seat", "run"]);
const PROJECT_NAME = /^[a-z0-9][a-z0-9-]{0,79}$/i;
const PLACE_LABEL = /^[a-z0-9][a-z0-9._-]{0,119}$/i;

function cleanLabel(value) {
  const label = String(value || "").trim().slice(0, 120);
  return PLACE_LABEL.test(label) ? label : "";
}

// Hub state is the durable copy of the live reservations; saved with every change, like the drains.
async function saveReservations(ctx) {
  const stored = ctx.state || {};
  stored.keeperReservations = [...reservations.values()].map(r => ({ ...r }));
  ctx.markDirty?.();
  await ctx.stored?.({ limitMs: 5000 }).catch(() => {});
}

export async function routeMachineKeeper({ req, res, P, auth, ctx }) {
  const { body, json, now, scopeAllows } = ctx;
  const isPlace = P === "/machines/place";
  const isReport = P === "/machines/place/report";
  const isDrain = P === "/machines/keeper/drain";
  const isMode = P === "/machines/keeper/mode";
  const isView = P === "/machines/keeper";
  if (!isPlace && !isReport && !isDrain && !isView && !isMode) return false;
  // With auth off the hub trusts its network, like every other route: no identity is asked, and
  // every scope passes. (A signed-out seat on an auth-off hub used to read the route's 401 as a
  // dead hub and fall back; under #19274 A a 401 says its reason, so the route must not invent one.)
  const open = ctx.AUTH_MODE === "off";
  if (!open && !auth?.identity) return json(res, 401, { error: "authentication required" });
  const allows = (project, role) => open || scopeAllows(auth.identity, project, role);
  const nowMs = now();

  if (req.method === "POST" && isMode) {
    const b = await body(req);
    if (!allows("", "owner")) return json(res, 403, { error: "owner role required" });
    const mode = String(b?.mode || "");
    if (!KEEPER_MODES.has(mode)) return json(res, 400, { error: "mode must be off, advise or on" });
    // Hub state is the durable copy; the variable is the live cache. #19300 finding 2: a mode that
    // could not be saved must not be answered as ok — after a restart the old mode would come
    // back, so the hub must not run on the unsaved one either: roll both back and say so.
    const previous = keeperModeValue;
    const stored = ctx.state || {};
    const previousStored = stored.keeperMode;
    keeperModeValue = mode;
    stored.keeperMode = mode;
    ctx.markDirty?.();
    try {
      await ctx.stored?.({ limitMs: 5000 });
    } catch (error) {
      keeperModeValue = previous;
      stored.keeperMode = previousStored;
      ctx.markDirty?.();
      return json(res, 500, { ok: false, error: `the mode was not saved: ${oneLine(error)}` });
    }
    return json(res, 200, { ok: true, mode });
  }

  // Off answers like an old hub: no route, whatever the keeper would have said. The clients' old
  // rules decide — a new CLI against an old hub behaves the same.
  if (isPlace && keeperModeValue === "off") return false;

  if (req.method === "POST" && isPlace) {
    const b = await body(req);
    const project = String(b?.project || "");
    if (!PROJECT_NAME.test(project)) return json(res, 400, { error: "project required" });
    if (!allows(project, "write")) return json(res, 403, { error: "write scope required" });
    const kind = String(b?.kind || "seat");
    if (!KINDS.has(kind)) return json(res, 400, { error: 'kind must be "seat" or "run"' });
    const count = Number(b?.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 50) return json(res, 400, { error: "count must be 1..50" });
    const needs = normalizeNeeds(b?.needs ?? {});
    const agent = String(b?.agent || "").trim().slice(0, 60);
    // Newer clients: the configured default machine as a preference, machines already tried
    // (refused client-side), and the label -> computer map behind shared slots. Older clients
    // send none of these and get the plain ordering.
    const prefer = cleanLabel(b?.prefer);
    const exclude = (Array.isArray(b?.exclude) ? b.exclude : []).map(cleanLabel).filter(Boolean).slice(0, 30);
    const hosts = {};
    const hostsBody = asRecord(b?.hosts);
    if (hostsBody && !Array.isArray(hostsBody)) {
      for (const [label, host] of Object.entries(hostsBody).slice(0, 60)) {
        const cleanHost = cleanLabel(host);
        const cleanKey = cleanLabel(label);
        if (cleanHost && cleanKey) hosts[cleanKey] = cleanHost;
      }
    }
    const state = ctx.state || {};
    const knowledge = { balances: state.balancesByMachine || {}, peers: state.peers || {} };
    const answer = placeWork({ project, kind, count, needs, agent, prefer, exclude, hosts, knowledge, nowMs, ask: String(b?.ask || "").slice(0, 64) });
    // Advise and dry-run answers name the reservation they would make, but hold no slot: the
    // usual rules decide (advise), or nothing starts at all (a dry run).
    if (keeperModeValue === "advise" || b?.dry === true) {
      for (const p of answer.placements) reservations.delete(p.reservation?.id);
      return json(res, 200, { ts: nowMs, project, kind, count, needs, agent, ...answer, reservationMs: KEEPER_RESERVATION_MS, advisory: true });
    }
    await saveReservations(ctx);
    return json(res, 200, { ts: nowMs, project, kind, count, needs, agent, ...answer, reservationMs: KEEPER_RESERVATION_MS });
  }

  if (req.method === "POST" && isReport) {
    const b = await body(req);
    const project = String(b?.project || "");
    if (project && !allows(project, "write")) return json(res, 403, { error: "write scope required" });
    // A lost answer releases by ask: the caller never saw the reservation id, but the slot it may
    // hold must not sit out the TTL (#19274 A).
    if (!b?.id && b?.ask) {
      const found = [...reservations.values()].find(r => r.ask === String(b.ask) && r.project === project);
      if (!found) return json(res, 404, { ok: false, error: "no such reservation" });
      reservations.delete(found.id);
      await saveReservations(ctx);
      return json(res, 200, { ok: true, released: true, machine: found.machine });
    }
    const answer = reportReservation(b?.id, project, nowMs, { failed: b?.failed === true, renew: b?.renew === true });
    if (answer.ok) await saveReservations(ctx);
    return json(res, answer.ok ? 200 : 404, answer);
  }

  if (req.method === "POST" && isDrain) {
    const b = await body(req);
    if (!allows("", "owner")) return json(res, 403, { error: "owner role required" });
    const machine = String(b?.machine || "");
    if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(machine)) return json(res, 400, { error: "machine must be a hostname or configured machine ID" });
    // The drain is hub state, so it survives a restart; the map is the live cache of it. Saved
    // before the answer: an operator often drains and restarts the hub in the same breath. A drain
    // that could not be saved is rolled back and said so, like the mode (#19300 finding 2).
    const had = keeperDrainsMap.has(machine);
    const previousReason = keeperDrainsMap.get(machine);
    setDrain(machine, String(b?.reason || "").trim());
    const stored = ctx.state || {};
    if (!stored.keeperDrains) stored.keeperDrains = {};
    const previousStored = Object.hasOwn(stored.keeperDrains, machine) ? stored.keeperDrains[machine] : undefined;
    if (keeperDrainsMap.has(machine)) stored.keeperDrains[machine] = keeperDrainsMap.get(machine);
    else delete stored.keeperDrains[machine];
    ctx.markDirty?.();
    try {
      await ctx.stored?.({ limitMs: 5000 });
    } catch (error) {
      if (had) keeperDrainsMap.set(machine, previousReason); else keeperDrainsMap.delete(machine);
      if (previousStored === undefined) delete stored.keeperDrains[machine]; else stored.keeperDrains[machine] = previousStored;
      ctx.markDirty?.();
      return json(res, 500, { ok: false, error: `the drain was not saved: ${oneLine(error)}` });
    }
    return json(res, 200, { ok: true, machine, drained: keeperDrainsMap.has(machine) });
  }

  if (req.method === "GET" && isView) {
    feedKeeperRows(nowMs);
    const machines = machineHealthRows(nowMs).map(row => ({
      machine: row.machine,
      ...assessMachine(row, { nowMs, drains: keeperDrainsMap, records: keeperRecordsMap }),
      history: keeperHistory(row.machine),
    }));
    expireReservations(nowMs);
    const all = [...reservations.values()].map(r => ({ ...r }));
    const visible = ctx.filterReadable ? ctx.filterReadable(auth, all, r => r.project) : all;
    return json(res, 200, {
      ts: nowMs,
      mode: keeperModeValue,
      machines,
      reservations: visible,
      drains: Object.fromEntries(keeperDrainsMap),
    });
  }

  return json(res, 404, { error: "not found" });
}

function oneLine(error) { return String(error?.message || error).replace(/\s+/g, " ").trim(); }
