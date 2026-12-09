export function orchestratorPresence(peers, project, { machine = "", now = Date.now(), onlineMs = 300000 } = {}) {
  const cutoff = now - onlineMs;
  const match = Object.entries(peers || {})
    .filter(([, peer]) => peer?.project === project && peer?.kind === "orch" && (!machine || peer?.machine === machine))
    .sort((a, b) => Number((b[1]?.lastSeen || 0) > cutoff) - Number((a[1]?.lastSeen || 0) > cutoff)
      || (b[1]?.lastSeen || 0) - (a[1]?.lastSeen || 0))[0];
  if (!match) return { state: "absent", session: "", machine: "", lastSeen: 0 };
  const [session, peer] = match;
  const lastSeen = Number(peer.lastSeen || 0);
  const online = lastSeen > cutoff;
  const working = peer.phase === "working" || String(peer.status || "").toLowerCase().startsWith("working");
  return {
    state: online ? (working ? "running" : "idle") : "absent",
    session,
    machine: String(peer.machine || ""),
    lastSeen,
  };
}
