// #18948: the simulator registry — who made or used a device, and which ones the disk janitor
// may touch. Written when a seat or a trantor run creates a device (apple_gate.mjs records
// `simctl create`), when trantor sim boots one (bin/sim.mjs), and when a card leaves the seat
// (crew-runner marks the card done). Entries are only ever merged or marked here; rows disappear
// when the device is gone from simctl, not through this module.
import { join } from "node:path";

export const SIM_IDLE_DEFAULT_DAYS = 3;
const UDID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

export function simRegistryPath(home) {
  return join(home, ".agent-bus", "simulators.json");
}

export function readSimRegistry(fs, home) {
  try {
    const value = JSON.parse(fs.readFileSync(simRegistryPath(home), "utf8"));
    return value && Object.getPrototypeOf(value) === Object.prototype ? value : {};
  } catch { return {}; }
}

// Atomic rename on write. apple_gate.py writes the same file under an flock; a JS writer that
// races it loses at most one usage stamp, never the create record it just read back merged.
export function writeSimRegistry(fs, home, registry) {
  const file = simRegistryPath(home);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Merge one sighting. createdByAgent is sticky: only a `simctl create` through the gate sets it.
 * A sighting for a DIFFERENT card clears cardDone — the mark belongs to the old card, and a
 * reopened card must not inherit a deletion license the hub never gave it. */
export function recordSimulator({ fs, home, now = Date.now() }, { udid, name, project, seat, card = null, createdByAgent = false }) {
  if (!UDID.test(String(udid || ""))) return null;
  const registry = readSimRegistry(fs, home);
  const previous = registry[udid] && Object.getPrototypeOf(registry[udid]) === Object.prototype ? registry[udid] : {};
  const cardChanged = card != null && card !== previous.card;
  registry[udid] = {
    ...previous,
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
}

/** The seat's runner calls this when the card left the seat (testing/done): its simulators may age out. */
export function markCardSimulators({ fs, home }, card, done = true) {
  const id = Number(card);
  if (!Number.isSafeInteger(id) || id < 1) return 0;
  const registry = readSimRegistry(fs, home);
  let changed = 0;
  for (const record of Object.values(registry)) {
    if (record?.card === id && record.cardDone !== done) { record.cardDone = done; changed++; }
  }
  if (changed) writeSimRegistry(fs, home, registry);
  return changed;
}
