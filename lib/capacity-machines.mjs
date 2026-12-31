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

export function recordMachineBeat(b, receiveMs) {
  const core = coreBeat(b);
  if (!core) return false;
  const pressure = optPct(b.memPressurePct);
  const swap = optBytesPair(b.swapUsed, b.swapTotal);
  const disk = optBytesPair(b.diskFree, b.diskTotal);
  const last = beats.get(core.machine);
  const recent = last && receiveMs - last.ts <= CAPACITY_STALE_MS ? last.guardian : null;
  beats.set(core.machine, {
    ...core,
    ...(optInt(b.load5Pct, 0, 100000) != null ? { load5Pct: Number(b.load5Pct) } : {}),
    ...(["darwin", "linux"].includes(b.platform) ? { platform: b.platform } : last?.platform ? { platform: last.platform } : {}),
    guardian: b.guardian === undefined ? recent : decodeGuardian(b.guardian),
    cores: optInt(b.cores, 1, 1024),
    memPressurePct: pressure,
    swapUsed: swap ? swap[0] : null,
    swapTotal: swap ? swap[1] : null,
    diskFree: disk ? disk[0] : null,
    diskTotal: disk ? disk[1] : null,
    ts: receiveMs,
  });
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
