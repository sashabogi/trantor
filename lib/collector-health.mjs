// The budget collector's failure marker (#15136). The collector writes it on the first failed
// publish of an outage and removes it on recovery, so the file's age is the length of the outage.
import { existsSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const COLLECTOR_MARKER = "balances-collector.failed";
export const COLLECTOR_STUCK_MS = 60 * 60 * 1000;
export const COLLECTOR_FIX = "trantor duty up   (reinstalls the collector under the duty seat's project; or: node bin/balances-agent.mjs up --project <name>)";

export function markCollectorFailed(bus, reason) {
  const marker = join(bus, COLLECTOR_MARKER);
  if (existsSync(marker)) return false;
  mkdirSync(bus, { recursive: true });
  writeFileSync(marker, `${String(reason).trim().slice(0, 1000)}\n`, { mode: 0o600 });
  return true;
}

export function clearCollectorFailed(bus) {
  const marker = join(bus, COLLECTOR_MARKER);
  if (!existsSync(marker)) return false;
  rmSync(marker, { force: true });
  return true;
}

// null while the collector is healthy or its outage is younger than `stuckMs`.
export function collectorFailure({ bus, now = Date.now(), stuckMs = COLLECTOR_STUCK_MS } = {}) {
  const marker = join(bus, COLLECTOR_MARKER);
  let since = 0, reason = "";
  try {
    since = statSync(marker).mtimeMs;
    reason = readFileSync(marker, "utf8").trim().split("\n")[0].slice(0, 300);
  } catch { return null; }
  const ageMs = now - since;
  if (ageMs <= stuckMs) return null;
  return { ageMs, reason: reason || "no reason recorded" };
}

export function collectorDoctorRow(options) {
  const failure = collectorFailure(options);
  if (!failure) return null;
  const hours = Math.floor(failure.ageMs / 3600000);
  const age = hours >= 48 ? `${Math.floor(hours / 24)} days` : `${hours}h`;
  return { message: `budget collector: failing for ${age} — ${failure.reason}`, fix: COLLECTOR_FIX };
}
