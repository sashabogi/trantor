// Which of two readings of one usage window stands (#15114). Usage only falls to 0 at a reset, so a 0
// before the known reset is held back until a later reading says 0 too.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

/// Reset times come as epoch seconds, epoch ms or ISO text.
export function resetMs(t) {
  if (t == null || t === "") return null;
  const n = Number(t);
  const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(t);
  return !ms || isNaN(ms) ? null : ms;
}

/// A percentage, or null: an absent or unreadable one is never a reading.
export function usedPercent(value) {
  if (value == null || value === "" || value === true || value === false) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

const settled = ({ _doubt, ...window }) => window;

/// `kept` is the reading that stands. canConfirm is false for a sender that can't say when it read the value.
export function nextReading(kept, reading, { canConfirm = true } = {}) {
  if (!reading || usedPercent(reading.usedPct) == null) return kept ?? null;
  if (!kept || usedPercent(kept.usedPct) == null) return settled(reading);
  const at = Number(reading.observedAt) || 0, keptAt = Number(kept.observedAt) || 0;
  if (keptAt && at <= keptAt) return kept;
  const reset = resetMs(kept.resetsAt);
  if (reading.usedPct > 0 || kept.usedPct === 0 || (reset != null && at >= reset)) return settled(reading);
  const since = Number(kept._doubt) || 0;
  if (canConfirm && since && at > since) return settled(reading);
  return canConfirm && !since ? { ...kept, _doubt: at } : kept;
}

/// Weighs this round's readings, oldest first, against the ones on disk. A window nobody reported keeps its
/// last value and its age until its own reset.
export function settleReadings(path, readings, now) {
  let kept = {};
  try { kept = JSON.parse(readFileSync(path, "utf8"))?.windows || {}; } catch {}
  const next = Object.fromEntries(Object.entries(kept).filter(([, window]) => {
    const reset = resetMs(window?.resetsAt);
    return reset != null && reset > now;
  }));
  for (const reading of [...readings].sort((a, b) => (a.observedAt ?? 0) - (b.observedAt ?? 0))) {
    const window = nextReading(next[reading.name] ?? kept[reading.name], reading);
    if (window) next[reading.name] = window;
  }
  if (JSON.stringify(next) !== JSON.stringify(kept)) save(path, next);
  return Object.values(next).map(settled);
}

function save(path, windows) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify({ windows }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    try { rmSync(temporary, { force: true }); } catch {}
  }
}
