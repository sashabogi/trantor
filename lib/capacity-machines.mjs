// #14653: the machine rows GET /capacity serves. POST /machines/health's owner
// (hub/routes/session.mjs) keeps its own 4-field store; this module is the capacity side's READ
// MODEL: routeCapacity (registered ahead of the owner in hub.mjs) mirrors every beat here with the
// extended fields, then returns false so the owner still validates and answers.

// Core-field rules are IDENTICAL to the owner's — a beat the owner 400s never lands here either.
// The new fields are lenient (absent or implausible → null): a monitoring beat must not be lost
// over a cosmetic field.
import { HEALTH_STALE_MS } from "./machine-health.mjs";
import { decodeGuardian } from "./guardian/summary.mjs";

export const CAPACITY_STALE_MS = HEALTH_STALE_MS;
export const CAPACITY_KEEP_MS = 24 * 60 * 60 * 1000;
const MACHINE_LABEL = /^[a-z0-9][a-z0-9._-]{0,119}$/i;

const beats = new Map();   // machine -> the row recordMachineBeat stored last

// null/undefined is ABSENT (Number(null) is 0 and must never masquerade as a measurement).
const finite = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

// Same core rules as session.mjs's POST /machines/health, coercion included (Number(), so an
// absent field is NaN and refused): grammar label, load percent, memory bytes. Anything failing
// here is a 400 from the owner, so the mirror refuses it too.
function coreBeat(b) {
  const machine = String(b?.machine || "");
  if (!MACHINE_LABEL.test(machine)) return null;
  const cpuPct = Number(b?.cpuPct);
  if (!Number.isFinite(cpuPct) || cpuPct < 0 || cpuPct > 100000) return null;
  const memUsed = Number(b?.memUsed), memTotal = Number(b?.memTotal);
  if (!Number.isFinite(memUsed) || !Number.isFinite(memTotal) || memUsed < 0 || memTotal <= 0 || memUsed > memTotal) return null;
  return { machine, cpuPct: Math.round(cpuPct), memUsed: Math.round(memUsed), memTotal: Math.round(memTotal) };
}

// Optional extended fields: valid → the number, absent/implausible → null.
function optInt(v, min, max) {
  const n = finite(v);
  return n != null && Number.isInteger(n) && n >= min && n <= max ? n : null;
}
function optPct(v) {
  const n = finite(v);
  return n != null && n >= 0 && n <= 100 ? Math.round(n) : null;
}
function optBytesPair(usedV, totalV) {
  const used = finite(usedV), total = finite(totalV);
  if (used == null || total == null || used < 0 || total < 0 || used > total) return null;
  return [Math.round(used), Math.round(total)];
}
// #19113: the keeper's needs.os reads the beat's platform (a #19111 machine-health field).
// Lenient like the other extended fields: absent or implausible → null.
const PLATFORM_LABEL = /^[a-z0-9][a-z0-9._-]{0,39}$/i;
function optPlatform(v) {
  const s = String(v ?? "").trim();
  return PLATFORM_LABEL.test(s) ? s.toLowerCase() : null;
}
// #19113: the keeper merges a computer's accounts by the host a beat claims for itself, so two
// accounts on one computer share its slots. Lenient like the other extended fields.
const HOST_LABEL = /^[a-z0-9][a-z0-9._-]{0,119}$/i;
function optHost(v) {
  const s = String(v ?? "").trim();
  return HOST_LABEL.test(s) ? s.toLowerCase() : null;
}

export function recordMachineBeat(b, receiveMs) {
  const core = coreBeat(b);
  if (!core) return false;
  const pressure = optPct(b.memPressurePct);
  const swap = optBytesPair(b.swapUsed, b.swapTotal);
  const disk = optBytesPair(b.diskFree, b.diskTotal);
  const last = beats.get(core.machine);
  const recent = last && receiveMs - last.ts <= CAPACITY_STALE_MS ? last.guardian : null;
  // The platform and host keys appear only when known — no explicit platform:null / host:null on
  // the rows (#19281, the orchestrator's point 3). A beat that omits a field keeps the last known
  // one, exactly like main; an unknown stays absent.
  const platform = optPlatform(b.platform) ?? (last && last.platform) ?? null;
  const host = optHost(b.host);
  const row = {
    ...core,
    guardian: b.guardian === undefined ? recent : decodeGuardian(b.guardian),
    cores: optInt(b.cores, 1, 1024),
    memPressurePct: pressure,
    swapUsed: swap ? swap[0] : null,
    swapTotal: swap ? swap[1] : null,
    diskFree: disk ? disk[0] : null,
    diskTotal: disk ? disk[1] : null,
    ts: receiveMs,
  };
  const load5 = optInt(b.load5Pct, 0, 100000);
  if (load5 != null) row.load5Pct = Number(b.load5Pct);
  if (platform) row.platform = platform;
  if (host) row.host = host;
  beats.set(core.machine, row);
  prune(receiveMs);
  return true;
}

function prune(nowMs) {
  const cut = nowMs - CAPACITY_KEEP_MS;
  for (const [m, row] of beats) if (row.ts < cut) beats.delete(m);
}

export function machineHealthRows(nowMs) {
  prune(nowMs);
  return [...beats.values()]
    .map((h) => ({ ...h, ageMs: Math.max(0, nowMs - h.ts), stale: nowMs - h.ts > CAPACITY_STALE_MS }))
    .sort((a, b) => a.machine.localeCompare(b.machine));
}

export function resetMachinesForTest() { beats.clear(); }
