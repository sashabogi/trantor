import { load, loadOrCreate, loopbackHub, resolveOwnerIdentity } from './identity.mjs';
import { hostId } from './project.mjs';
import { sfetchJson } from './signed-fetch.mjs';

export const wakeIdentityName = () => `wake:${hostId()}`;
export function wakeIdentity() {
  return load('claude:trantor-duty') || load(wakeIdentityName());
}
export const wakeSetupHelp = name => `Ask the hub owner to run: trantor invite --name ${name} --scope '*:read'. Then enroll that invite on this Mac with trantor enroll <invite> --name ${name} and rerun trantor setup.`;

export async function setupWakeIdentity({ hub, get = load, create = loadOrCreate, owner = resolveOwnerIdentity,
  request = sfetchJson, name = wakeIdentityName() }) {
  const duty = get('claude:trantor-duty');
  if (duty) return duty;
  const identity = get(name) || create(name, 'agent');
  const send = (path, options) => request(`${hub}${path}`, { ...options, signal: AbortSignal.timeout(5000) });
  let probe = await send('/events?limit=0', { identity, method: 'GET' }).catch(() => null);
  for (let attempt = 0; !probe && loopbackHub(hub) && attempt < 5; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 300));
    probe = await send('/events?limit=0', { identity, method: 'GET' }).catch(() => null);
  }
  if (!probe) throw new Error(loopbackHub(hub)
    ? "Trantor's hub is not running on this Mac yet. Run trantor setup, then try again."
    : "Trantor's hub could not be reached. Check the connection to the hub, then try again.");
  if (probe.ok) return identity;
  if (![401, 403].includes(probe.status)) throw new Error(`Trantor's hub could not complete the wake check (${probe.status}). Try again later.`);
  if (!loopbackHub(hub)) throw new Error(wakeSetupHelp(name));
  let person;
  try { person = await owner(hub); } catch { throw new Error(wakeSetupHelp(name)); }
  const invite = await send('/invite', { identity: person, payload: { name, kind: 'agent', scopes: [{ project: '*', role: 'read' }], ttlSec: 300 } });
  const grant = await invite.json();
  if (!invite.ok || !grant.token) throw new Error(wakeSetupHelp(name));
  const enrolled = await send('/enroll', { identity, payload: { name, kind: 'agent', pubkey: identity.pubkey, token: grant.token } });
  if (!enrolled.ok) throw new Error(`Wake identity enrollment failed (${enrolled.status}). ${wakeSetupHelp(name)}`);
  return identity;
}
