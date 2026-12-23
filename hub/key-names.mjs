// Which name a new key gets. Peer rows, inboxes and the duty seat are guarded by name, so a name belongs to one
// live key: the same key keeps it through restarts, handoffs and instance keys, another key gets it only from an
// invite in which the owner wrote that name and said replace.
const HUBS_OWN = /^(?:all|hub|hub:.*|person:.*|recorder|capture-relay)$/i;

const freeName = (taken, name) => {
  for (let n = 2; ; n++) if (!taken(name + "-" + n)) return name + "-" + n;
};

// Handing a name over gives away its mail and ends the old key. Only the hub's owner makes invites, but agents hold
// owner keys too: for a name that isn't its own it takes a person. An invite without a maker is from a hub that asks
// nobody to sign.
const fromPerson = (state, invite) => !invite.createdBy || state.identities[invite.createdBy]?.kind === "human";

/// An agent's key can't make a person's key: that one could approve what the agent asks for.
export function invitesPerson(state, invite) {
  return (!invite.kind || invite.kind === "human") && fromPerson(state, invite);
}

/// { name, replaced: [identity] } or { error }.
export function claimName(state, { wanted, pubkey, invite, person }) {
  if (invite?.name && invite.name !== wanted) return { error: `this invite is for ${invite.name}: trantor enroll <token> --name ${invite.name}` };
  if (HUBS_OWN.test(wanted)) return { error: `the name ${wanted} belongs to the hub` };
  const live = Object.entries(state.identities).filter(([key, identity]) => key !== pubkey && !identity.revoked).map(([, identity]) => identity);
  const holders = live.filter(identity => identity.name === wanted);
  // The duty name reads every project, so it takes the owner's own word even while no key holds it.
  const duty = wanted === state.dutySession;
  if (duty && invite?.name && !fromPerson(state, invite)) return { error: `only a person can give out the name ${wanted}` };
  if (!holders.length && (!duty || invite?.name)) return { name: wanted, replaced: [] };
  if (invite?.replace) {
    // A key that passes its own name on ends only itself: two machines may hold one name from before this rule.
    const itself = holders.filter(holder => holder === state.identities[invite.createdBy]);
    if (itself.length) return { name: wanted, replaced: itself };
    return fromPerson(state, invite) ? { name: wanted, replaced: holders } : { error: `only a person can hand over the name ${wanted}` };
  }
  // Phones all suggest the same name. A pairing invite names no one, and the app takes the name it is given.
  if (!duty && person && invite?.kind === "human" && !invite.name) {
    return { name: freeName(name => live.some(identity => identity.name === name), wanted), replaced: [] };
  }
  return { error: `the name ${wanted} belongs to another key. Take another name, or the owner can hand it over: trantor invite --name ${wanted} --scope <project>:write --replace` };
}

/// The key that held the name is revoked: two live keys with one name would read each other's mail.
export function handOver(replaced, { pubkey, at }) {
  for (const identity of replaced) Object.assign(identity, { revoked: true, revokedAt: at, replacedBy: pubkey });
}
