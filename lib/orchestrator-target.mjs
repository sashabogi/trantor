export function isAddressablePeer(target, session = "") {
  const name = String(target || "").trim();
  return Boolean(name && name !== "all" && name !== session && !name.startsWith("hub:"));
}

function hasNumericKey(message, key) {
  const value = message?.[key];
  return value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
}

function newestLast(messages) {
  for (const key of ["id", "ts"]) {
    if (messages.every((m) => hasNumericKey(m, key))) {
      return messages.map((m, i) => ({ m, i }))
        .sort((a, b) => (Number(a.m[key]) - Number(b.m[key])) || (a.i - b.i))
        .map((x) => x.m);
    }
  }
  return messages;
}

export function contractSender(messages, { session = "" } = {}) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && isAddressablePeer(m.from, session));
  if (!list.length) return "";
  const direct = session ? list.filter((m) => m.to === session) : [];
  const pool = newestLast(direct.length ? direct : list);
  return String(pool[pool.length - 1].from).trim();
}

function normalizePeers(peers) {
  if (Array.isArray(peers)) return peers.filter(Boolean);
  if (!peers || !(peers instanceof Object)) return [];
  return Object.entries(peers).map(([session, peer]) => ({ session, ...(peer || {}) }));
}

function onlineRank(peer) {
  if (peer.online === true) return 2;
  if (peer.online === false) return 0;
  return 1;
}

// The hub marks the lead of each project on its peer list. An older hub sends no marks.
export function registeredOrchestrator(peers, { project = "", session = "" } = {}) {
  const candidates = normalizePeers(peers)
    .filter((p) => (p.lead ?? p.kind === "orch")
      && (!project || p.project === project)
      && isAddressablePeer(p.session, session))
    .sort((a, b) => (Number(b.lead === true) - Number(a.lead === true)) || (onlineRank(b) - onlineRank(a))
      || ((Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0)));
  return candidates.length ? String(candidates[0].session).trim() : "";
}

export async function resolveOrchestratorTarget({
  messages = [],
  session = "",
  project = "",
  fetchPeers = null,
} = {}) {
  const fromContract = contractSender(messages, { session });
  if (fromContract) return fromContract;
  if (!fetchPeers) return "";
  try {
    const response = await fetchPeers();
    const peers = Array.isArray(response) ? response : (Array.isArray(response?.peers) ? response.peers : []);
    return registeredOrchestrator(peers, { project, session });
  } catch {
    return "";
  }
}
