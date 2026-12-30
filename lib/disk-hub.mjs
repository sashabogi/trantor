// #18948 round 3: the janitor's card question is a signed hub request, the way disk-alerts and the
// heartbeat talk — with the machine's own key, never anonymous: an unsigned question gets a 401,
// and a key the hub does not know must never license a deletion. One batched ask covers every
// candidate card before a synchronous scan; the same ask runs again right before removing.
import { humanCandidates, load } from "./identity.mjs";
import { asString } from "./decode.mjs";
import { sfetch } from "./signed-fetch.mjs";
import { hostId, readConfig, resolveHubInfo } from "./project.mjs";
import { fallbackOwnerSession } from "./balance-publish.mjs";

// The same choice the heartbeat makes: the machine's own session key first ("host:project"), then
// the disk job's key, then the owner and any local human keys. First accepted key wins; a refused
// key (401/403) falls through to the next, like disk-alerts' firstAccepted.
export function diskSignerNames(project, config = readConfig()) {
  const names = [`${hostId()}:${project}`, "trantor-disk", fallbackOwnerSession({ config })];
  for (const name of humanCandidates()) names.push(name);
  return [...new Set(names.filter(Boolean))];
}

// A Map(id → status) for the cards the hub still knows ("removed" for deleted ones, null when a
// row carries no status); null when no key was accepted or the hub stayed silent — the caller
// reads both as "keep everything", never a guess.
export async function cardStatesFromHub(project, ids, {
  hub, request = sfetch, timeoutMs = 5000, signers, config = readConfig(),
} = {}) {
  const url = (hub || resolveHubInfo(project).url).replace(/\/+$/, "");
  const clean = [...new Set(ids.map(Number).filter(id => Number.isInteger(id) && id > 0))].slice(0, 200);
  if (!clean.length) return new Map();
  const target = `${url}/capture/status?project=${encodeURIComponent(project)}&cards=${clean.join(",")}`;
  for (const name of signers || diskSignerNames(project, config)) {
    const identity = load(name);
    if (!identity?.privkey) continue;
    try {
      const response = await request(target, { method: "GET", signal: AbortSignal.timeout(timeoutMs) }, identity);
      if (response.status === 401 || response.status === 403) continue;
      if (!response.ok) return null;
      const body = await response.json();
      const states = new Map();
      for (const row of Array.isArray(body?.cards) ? body.cards : []) {
        if (Number.isInteger(row?.id)) states.set(row.id, asString(row?.status) || null);
      }
      return states;
    } catch { return null; }   // the hub went unreachable mid-ask; another key cannot fix the network
  }
  return null;
}
