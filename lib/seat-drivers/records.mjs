// Shared reading of the session records agent programs keep.
// Usage shape: { input, output, cacheRead, cacheWrite }. null means "could not read", never 0.
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";

export function usageTotal(u) {
  if (!u) return 0;
  return (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
}

// Processed input a step re-read: fresh input + cache read + cache write.
export const processedInput = (u) => (u ? (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) : 0);

// Absent = the provider did not report this field (0); present but not a non-negative integer =
// a corrupt read, which poisons the whole sum to null.
export const field = (v) => {
  if (v === "" || v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

// One usage from raw counts, or null when any of them is corrupt.
export function usageOf(input, output, cacheRead, cacheWrite) {
  const u = { input: field(input), output: field(output), cacheRead: field(cacheRead), cacheWrite: field(cacheWrite) };
  return Object.values(u).includes(null) ? null : u;
}

// No parts at all = unknown, not zero.
export function sumUsage(parts) {
  if (!parts.length) return null;
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const u of parts) for (const key of Object.keys(sum)) sum[key] += u[key];
  return sum;
}

export const validWindow = (sinceMs, untilMs) => [sinceMs, untilMs].every(Number.isFinite) && untilMs >= sinceMs;
export const inWindow = (t, sinceMs, untilMs = Infinity) => Number.isFinite(t) && t >= sinceMs && t <= untilMs;
export const readdirMaybe = (d) => { try { return readdirSync(d); } catch { return []; } };
export const realOr = (p) => { try { return realpathSync(p); } catch { return String(p || ""); } };

// Last `maxBytes` of a file as lines (a cut first line dropped): usage rows sit at the end.
function tailLines(path, maxBytes) {
  let fd;
  try { fd = openSync(path, "r"); } catch { return []; }
  try {
    const size = statSync(path).size;
    const off = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(Math.min(size, maxBytes));
    readSync(fd, buf, 0, buf.length, off);
    const lines = buf.toString("utf8").split("\n");
    if (off > 0) lines.shift();
    return lines;
  } catch { return []; }
  finally { try { closeSync(fd); } catch {} }
}

// The JSON objects among these lines; blank, cut and foreign lines drop out.
export function jsonRows(lines) {
  const rows = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try { const row = JSON.parse(line); if (row) rows.push(row); } catch {}
  }
  return rows;
}
export const tailRows = (path, maxBytes = 262144) => jsonRows(tailLines(path, maxBytes));

// A model name is the last one the record states; null when it states none.
export const lastModel = (names) => names.map((name) => String(name || "").trim()).filter(Boolean).at(-1) ?? null;
