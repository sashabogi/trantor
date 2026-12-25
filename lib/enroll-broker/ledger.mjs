// Which keys this service let in under which name. Only a name whose holder is on this list may change hands here:
// the socket is open to the seat account alone, and each key signed its own request.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEYS_PER_NAME = 8, NAMES = 2000;

export function openLedger(folder) {
  const file = join(folder, "issued.json");
  let names = {};
  // Without a readable list no name changes hands, which is the safe side.
  try { names = JSON.parse(readFileSync(file, "utf8")).names || {}; } catch {}
  const rows = new Map(Object.entries(names));
  return {
    keys: name => rows.get(name) || [],
    add(name, pubkey) {
      const keys = [...(rows.get(name) || []).filter(key => key !== pubkey), pubkey].slice(-KEYS_PER_NAME);
      rows.delete(name);
      rows.set(name, keys);
      while (rows.size > NAMES) rows.delete(rows.keys().next().value);
      writeFileSync(file + ".tmp", JSON.stringify({ names: Object.fromEntries(rows) }), { mode: 0o600 });
      renameSync(file + ".tmp", file);
    },
  };
}
