// How long each suite took last time, so the next run starts the longest first.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// .agent-bus-out/ is gitignored and already holds the suites' temp homes.
export const timesPath = (root) => join(root, ".agent-bus-out", "suite-times.json");

export function readTimes(path) {
  try {
    const rows = JSON.parse(readFileSync(path, "utf8"));
    return Object.fromEntries(Object.entries(rows).filter(([, ms]) => Number.isFinite(ms)));
  } catch { return {}; } // no file yet, or a half-written one: every suite counts as unknown
}

/// Unknown suites first, in the order given; then the known ones, longest first.
export function longestFirst(suites, times) {
  const took = (s) => times[s.rel] ?? Infinity;
  return [...suites].sort((a, b) => (took(a) === took(b) ? 0 : took(b) > took(a) ? 1 : -1));
}

/// Only green results count: a red one may have stopped early or hung.
export function saveTimes(path, results) {
  const times = readTimes(path);
  for (const r of results) if (r.code === 0) times[r.rel] = r.ms;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.${process.pid}`, JSON.stringify(times, null, 1));
  renameSync(`${path}.${process.pid}`, path);
}
