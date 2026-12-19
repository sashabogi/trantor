const PERSON_KINDS = new Set(["human", "person", "device"]);

export function isPersonPeer(peer) {
  // An owner can register an agent: the signer's kind is only a fallback for untyped peers.
  return PERSON_KINDS.has(peer?.kind || peer?.identity?.kind);
}

export function isSeatLifecycle(message) {
  return message.to === "all" && /^(?:[\w.:-]+ (?:reporting — ready for a contract|retiring\b|restarted\b)|runner restarted onto\b)/u.test(message.text || "");
}

export function personMessageVisible(message) {
  const overseer = /^hub(?::|$)/u.test(message.from || "") && /OVERSEER\b/u.test(message.text || "");
  return !isSeatLifecycle(message) && !overseer;
}
