// Presence, defined ONCE: every surface that says "live" must mean the same thing. The hub's
// heartbeat fires on PostToolUse, so FRESH lastSeen means actively calling tools, stale-but-
// recent means idle-at-the-prompt, and past the hub's online window the session is gone. Two
// copies of this rule is how the app and the board would drift apart.
import { useEffect, useState } from "react";
import type { HubClient, Peer } from "./api/client";
import { coalesce, keepSame } from "./keepSame";

export const ONLINE_MS = 5 * 60 * 1000;   // matches the hub's RELAY_ONLINE_MS default
export const BUSY_MS = 90 * 1000;         // heartbeat is ~60s, so fresher than this means mid-turn

export type PresenceState = "busy" | "idle" | "offline";

export function stateOf(p: Peer): PresenceState {
  const age = Date.now() - (p.lastSeen ?? 0);
  if (age > ONLINE_MS) return "offline";
  return age < BUSY_MS ? "busy" : "idle";
}

export function ago(ts?: number, now: number = Date.now()) {
  if (!ts) return "never";
  const s = Math.round((now - ts) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

const PRESENCE_READ_MS = 1_000;

export type PeersResult = { peers: Peer[] | null; error: string | null };

/** Poll + presence-stream refresh, shared by every view that shows liveness. Presence decays on a
 * timer, so poll rather than relying purely on events — a peer going quiet produces no event until
 * the hub's sweep notices. */
export function usePeers(client: HubClient): PeersResult {
  const [peers, setPeers] = useState<Peer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => client.peers()
      .then(p => { if (alive) { setPeers(prev => keepSame(prev, p)); setError(null); } })
      .catch(e => { if (alive) setError(String(e?.message || e)); });
    load();
    const t = setInterval(load, 15000);
    // #14997: every heartbeat is a presence event; a burst of them is one read, not one each.
    const presence = coalesce(load, PRESENCE_READ_MS);
    const off = client.streamEvents(ev => { if (ev.type?.startsWith("presence")) presence.ask(); });
    return () => { alive = false; clearInterval(t); presence.stop(); off?.(); };
  }, [client]);
  return { peers, error };
}

/** session → presence, for O(1) lookups from card assignees. */
export function presenceMap(peers: Peer[] | null): Map<string, PresenceState> {
  const m = new Map<string, PresenceState>();
  for (const p of peers ?? []) m.set(p.session, stateOf(p));
  return m;
}
