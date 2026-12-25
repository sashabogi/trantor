// Which keys this service let in under which name. Only a name whose holder is on this list may change hands here:
// the socket is open to the seat account alone, and each key signed its own request.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEYS_PER_NAME = 8;
export const NAMES = 2000;

export function openLedger(folder, limit = NAMES) {
  const file = join(folder, "issued.json");
  let names = {};
  // Without a readable list no name changes hands, which is the safe side.
  try { names = JSON.parse(readFileSync(file, "utf8")).names || {}; } catch {}
  const rows = new Map(Object.entries(names));
  return {
    keys: name => rows.get(name) || [],
    full: name => !rows.has(name) && rows.size >= limit,
    /// holders: the keys the hub has under the name now, which stay whatever comes after them.
    /// unused(name, keys): whether the hub never saw any of these keys. Such names make room first.
    add(name, pubkey, { holders = [], unused = () => false } = {}) {
      const others = (rows.get(name) || []).filter(key => key !== pubkey && !holders.includes(key));
      const room = KEYS_PER_NAME - 1 - holders.length;
      rows.delete(name);
      while (rows.size >= limit) rows.delete([...rows.keys()].find(each => unused(each, rows.get(each))) ?? rows.keys().next().value);
      rows.set(name, [...holders, ...(room > 0 ? others.slice(-room) : []), pubkey]);
      writeFileSync(file + ".tmp", JSON.stringify({ names: Object.fromEntries(rows) }), { mode: 0o600 });
      renameSync(file + ".tmp", file);
    },
  };
}
