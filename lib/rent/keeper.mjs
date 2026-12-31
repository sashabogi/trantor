// #19194: any computer with the key ends rented machines whose time is over or whose owner is gone.
import { LEASE_MS, readName } from "./money.mjs";

const LATE_MS = 60_000;

/** Why this machine must go, or "". `record` is the hub's, null when the hub has none or did not answer. */
export function overdue({ named, record, now }) {
  if (now > named.deadline + LATE_MS) return "its --max is over";
  if (!record) return "";
  if (!record.running) return "its job is over";
  if (record.stopAsked) return `switched off by ${record.stopAsked.by}`;
  return record.silentMs > LEASE_MS + LATE_MS ? "its owner is gone" : "";
}

/** hub.rentals(): every rental this computer may read. Never touches a machine that Trantor did not start. */
export async function endOverdue({ provider, hub, now = Date.now, say = () => {} }) {
  const ours = (await provider.list()).map(machine => ({ ...machine, named: readName(machine.name) })).filter(machine => machine.named);
  if (!ours.length) return [];
  const records = await hub.rentals().catch(() => []), ended = [];
  for (const { machineId, named } of ours) {
    const record = records.find(row => row.id === named.id) ?? null, why = overdue({ named, record, now: now() });
    if (!why) continue;
    const gone = await provider.end(machineId);
    say(`rented machine ${machineId}: ${why}. ${gone ? "It is switched off" : "Switching it off is NOT CONFIRMED"}`);
    if (gone && record) await hub.end(record.project, { id: record.id, why: `ended by the keeper: ${why}` }).catch(() => {});
    ended.push({ machineId, why, gone });
  }
  return ended;
}

/** For the heartbeat: at most every two minutes, one at a time, and nothing at all without a key. */
export function rentKeeper({ providers, hub, everyMs = 120_000, now = Date.now, say = console.error }) {
  let last = 0, busy = false;
  const check = provider => endOverdue({ provider, hub, now, say }).catch(error => say(`rented machines at ${provider.name} could not be checked: ${error.message}`));
  return async () => {
    if (busy || now() - last < everyMs) return;
    busy = true;
    last = now();
    try { await Promise.all(providers().map(check)); }
    catch (error) { say(`rented machines could not be checked: ${error.message}`); }
    finally { busy = false; }
  };
}
