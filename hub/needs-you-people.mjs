// Nameless human invites are phone pairings (key-names.mjs); named invites give another person a key.
export function needsYouPeople(state, scopeAllows) {
  const named = new Map(), people = new Map(), paired = new Map();
  for (const person of state.capturePeople || []) {
    people.set(`person:${person.id}`, person);
    for (const name of person.identities || []) named.set(name, person);
  }
  for (const invite of Object.values(state.inviteTokens || {})) {
    if (invite.used && invite.kind === 'human' && !invite.name && invite.pubkey && invite.createdBy) {
      paired.set(invite.pubkey, invite.createdBy);
    }
  }
  function principal(identity) {
    const visited = new Set();
    let current = identity;
    while (!named.has(current.name) && !visited.has(current.pubkey)) {
      visited.add(current.pubkey);
      const parent = state.identities?.[paired.get(current.pubkey)];
      if (current.kind !== 'human' || parent?.kind !== 'human') break;
      current = parent;
    }
    return current;
  }
  function key(identity) {
    const root = principal(identity), person = named.get(root.name);
    return person ? `person:${person.id}` : `identity:${root.name}`;
  }
  function addressed(identity, row) {
    const root = principal(identity), own = named.get(root.name);
    const owner = scopeAllows(identity, row.project, 'owner') || scopeAllows(root, row.project, 'owner') || own?.roles.includes('owner');
    if (row.to === identity.name || row.to === root.name) return true;
    if (row.to === 'owner') return !!owner;
    const person = people.get(row.to);
    if (!person) return false;
    return person.identities === undefined ? person.roles.includes('owner') && !!owner : person === own;
  }
  return { key, addressed };
}
