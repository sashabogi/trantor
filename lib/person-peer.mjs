const PERSON_KINDS = new Set(["human", "person", "device"]);

// Whose key signed the row decides, looked up fresh: a row read back from Postgres carries only the key, and
// what a session calls itself is no proof. Without a key (authentication off) the row's word is all there is.
export function isPersonPeer(state, session) {
  const peer = state.peers?.[session];
  if (peer?.pubkey) return state.identities?.[peer.pubkey]?.kind === "human";
  return PERSON_KINDS.has(peer?.kind);
}

export function isSeatLifecycle(message) {
  return message.to === "all" && /^(?:[\w.:-]+ (?:reporting — ready for a contract|retiring\b|restarted\b)|runner restarted onto\b)/u.test(message.text || "");
}

export function personMessageVisible(message) {
  const overseer = /^hub(?::|$)/u.test(message.from || "") && /OVERSEER\b/u.test(message.text || "");
  return !isSeatLifecycle(message) && !overseer;
}
