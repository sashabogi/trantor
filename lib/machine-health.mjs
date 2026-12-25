// #13920: machine health heartbeat payload — one source for the shape the runner posts and the
// hub validates. Pure functions over an os-like module so tests feed a fake os (no /proc reads,
// no shell-outs); the runner passes Node's own os functions.

// #14653: the beat grew — cores, memory pressure, swap and disk join load and memory. Every new
// source is OPTIONAL on the os-like: a machine that cannot answer a field reports null, never a
// guess, and the hub-side read model (lib/capacity-machines.mjs) keeps the same null contract.
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { readFileSync } from "node:fs";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { guardianBeat } from "./guardian/summary.mjs";

export const HEALTH_BEAT_MS = 30_000;   // heartbeat cadence; three beats fit the stale window
export const HEALTH_STALE_MS = Number(process.env.RELAY_HEALTH_STALE_MS || 90_000);

// cpuPct is the 1-min loadavg over the core count, as a percent — it CAN exceed 100 (a machine
// oversubscribed past its cores must not read as a capped, calm 100). Memory is used/total bytes;
// "used" is total minus free, the same arithmetic every system monitor shows.
export function healthPayload(osLike, machine, now = Date.now) {
  const cores = Math.max(1, (Array.isArray(osLike.cpus()) ? osLike.cpus() : []).length);
  const load = Number(osLike.loadavg()?.[0]);
  const total = Number(osLike.totalmem());
  const free = Number(osLike.freemem());
  const cpuPct = Number.isFinite(load) && load >= 0 ? Math.round((load / cores) * 100) : null;
  // Pressure is the share of memory NOT available to allocate (Linux MemAvailable). macOS has no
  // equivalent from Node, so the os-like leaves memAvailable out and the field stays null there.
  const memAvailable = optNum(osLike, "memAvailable");
  const memPressurePct = memAvailable != null && total > 0
    ? Math.max(0, Math.min(100, Math.round(((total - Math.min(memAvailable, total)) / total) * 100))) : null;
  const swap = optPair(osLike, "swap");
  const disk = optPair(osLike, "disk");
  // #17965: absent on an os-like without it, so the field is left out rather than guessed.
  let guardian;
  try { guardian = osLike.guardian?.(); } catch { guardian = undefined; }
  const payload = {
    machine: String(machine || ""),
    cpuPct,
    memUsed: Number.isFinite(total) && Number.isFinite(free) ? Math.max(0, total - free) : null,
    memTotal: Number.isFinite(total) ? total : null,
    cores: cores > 0 ? cores : null,
    memPressurePct,
    swapUsed: swap ? swap.used : null,
    swapTotal: swap ? swap.total : null,
    diskFree: disk ? disk.free : null,
    diskTotal: disk ? disk.total : null,
    ts: now(),
  };
  if (guardian) payload.guardian = guardian;
  return payload;
}

// Optional numeric source on the os-like: absent, throwing or non-finite → null.
function optNum(osLike, name) {
  try { const v = Number(osLike[name]()); return Number.isFinite(v) && v >= 0 ? v : null; } catch { return null; }
}

// Optional byte-pair source ({ used, total } or { free, total }): invalid shape → null.
function optPair(osLike, name) {
  let pair;
  try { pair = osLike[name](); } catch { return null; }
  const used = Number(pair?.used), free = Number(pair?.free), total = Number(pair?.total);
  if (!Number.isFinite(total) || total < 0) return null;
  if (Number.isFinite(used) && used >= 0 && used <= total) return { used, total };
  if (Number.isFinite(free) && free >= 0 && free <= total) return { used: total - free, total, free };
  return null;
}

function meminfoField(text, key) {
  const m = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text);
  return m ? Number(m[1]) * 1024 : null;
}

// Linux: /proc/meminfo answers MemAvailable and swap in one read. Other platforms answer null.
function linuxMeminfo() {
  try { return readFileSync("/proc/meminfo", "utf8"); } catch { return null; }
}

// macOS reports swap as "total = 4072.00M  used = 388.00M  free = 3684.00M" (sysctl vm.swapusage).
function macSwapUsage() {
  try {
    const out = execFileSync("sysctl", ["-n", "vm.swapusage"], { encoding: "utf8", timeout: 3000 });
    const num = (k) => {
      const m = new RegExp(`${k} = ([\\d.]+)([KMGT])`, "i").exec(out);
      const scale = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m?.[2]?.toUpperCase()] || 0;
      return m ? Number(m[1]) * scale : null;
    };
    const total = num("total"), used = num("used");
    return total != null && used != null && total >= 0 && used <= total ? { used, total } : null;
  } catch { return null; }
}

export const defaultOs = {
  cpus, freemem, loadavg, totalmem,
  guardian: () => guardianBeat(),
  memAvailable: () => meminfoField(linuxMeminfo() || "", "MemAvailable"),
  swap: () => {
    const text = linuxMeminfo();
    const total = text ? meminfoField(text, "SwapTotal") : null;
    const free = text ? meminfoField(text, "SwapFree") : null;
    if (total != null && free != null) return { used: Math.max(0, total - free), total };
    return macSwapUsage();
  },
  // The working disk (the runner's cwd): bavail is what an unprivileged process can still write.
  // Keep statfsSync on the namespace so Node before 18.15 can still link this module.
  disk: () => {
    if (!fs.statfsSync) return null;
    try {
      const st = fs.statfsSync(process.cwd());
      const bsize = Number(st.bsize), blocks = Number(st.blocks), bavail = Number(st.bavail);
      if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(blocks) || !Number.isFinite(bavail)) return null;
      return { free: bavail * bsize, total: blocks * bsize };
    } catch { return null; }
  },
};
