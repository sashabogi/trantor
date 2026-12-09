import { notificationReference } from './routes/notifications.mjs';

const VENDORS = new Set(['claude', 'codex', 'gemini', 'kimi', 'glm', 'deepseek']);
const EPISODES = /^(?:presence\.(?:online|offline)|peer\.|hold\.|verify\.gate\.|proposal\.|ask\.|chat\.updated|device\.|identity\.|hub\.reload)/;
const phaseKey = peer => JSON.stringify(peer ? [peer.project, peer.kind, peer.phase, peer.phaseSince, peer.status, peer._on, peer.llm] : null);

export function createLiveActivities({ state, markDirty, canRead, notifier,
  listHolds = () => [], listAsks = () => [], now = Date.now }) {
  state.liveActivities ||= [];
  const freshPeers = new Map();
  const queues = new Map();
  const registrations = new Map();
  let observedFleet = false;

  function deviceFor(row) {
    const identity = state.identities[row.pubkey];
    if (!identity || identity.revoked) return null;
    return state.devices.find(device => device.pubkey === row.pubkey && device.apns_token === row.deviceToken) || null;
  }
  function remove(row) {
    const index = state.liveActivities.indexOf(row);
    if (index < 0) return;
    state.liveActivities.splice(index, 1);
    markDirty();
  }
  function content(row, device) {
    const identity = state.identities[row.pubkey];
    const readable = project => canRead({ identity }, project) && !(device.muted_projects || []).includes(project);
    const peers = Object.entries(state.peers).filter(([, peer]) => peer.kind === 'agent' && readable(peer.project));
    const known = observedFleet && peers.every(([session, peer]) => freshPeers.has(session) && peer._on && ['working', 'idle', 'parked'].includes(peer.phase));
    const working = peers.filter(([session, peer]) => freshPeers.has(session) && peer._on && peer.phase === 'working').sort(([a], [b]) => a.localeCompare(b));
    const pending = [
      ...listHolds().filter(item => item.status === 'pending').map(item => ({ ...item, kind: 'hold' })),
      ...(state.verifyGates || []).filter(item => item.status === 'open').map(item => ({ ...item, kind: 'gate' })),
      ...(state.proposals || []).filter(item => item.status === 'pending').map(item => ({ ...item, kind: 'proposal' })),
      ...listAsks(),
    ].filter(item => readable(item.project)).sort((a, b) => (a.ts || 0) - (b.ts || 0) || a.kind.localeCompare(b.kind) || String(a.id).localeCompare(String(b.id)));
    const selected = pending[0];
    const worker = working[0];
    const word = selected ? 'needs-you' : working.length ? 'working' : known ? 'ended' : 'unavailable';
    let target = selected ? { kind: selected.kind, id: selected.id, project: selected.project }
      : worker ? { kind: 'seat', id: worker[0], project: worker[1].project } : null;
    if (selected?.toolId) target.toolId = selected.toolId;
    const privatePreview = device.preview_mode === 'private';
    const seat = selected?.session || worker?.[0] || null;
    const peer = seat ? state.peers[seat] : null;
    const vendor = VENDORS.has(peer?.llm) ? peer.llm : null;
    const started = selected ? selected.ts : worker?.[1].phaseSince;
    if (word === 'unavailable') target = null;
    return { schemaVersion: 1, state: word,
      workingCount: known ? working.length : null,
      needsYouCount: word === 'unavailable' ? null : pending.length,
      additionalWorkingCount: known ? Math.max(0, working.length - (worker && !selected ? 1 : 0)) : null,
      startedAt: started ? Math.floor(started / 1000) : null,
      targetRef: target ? notificationReference(state, row.pubkey, target, markDirty) : null,
      project: privatePreview ? null : target?.project || null,
      seat: privatePreview ? null : seat, vendor: privatePreview ? null : vendor };
  }
  async function deliver(row, final = false) {
    const device = deviceFor(row);
    if (!device || !state.liveActivities.includes(row)) { remove(row); return; }
    if (row.ended) return;
    const value = content(row, device);
    if (final) Object.assign(value, { state: 'ended', targetRef: null,
      project: null, seat: null, vendor: null, startedAt: null });
    const fingerprint = JSON.stringify(value);
    if (!final && row.fingerprint === fingerprint) return;
    const timestamp = Math.floor(now() / 1000);
    const token = row.pushToken;
    const result = await notifier.sendActivity(device, token, { aps: { timestamp,
      event: value.state === 'ended' ? 'end' : 'update',
      'content-state': { ...value, confirmedAt: Math.floor(now() / 1000) } } });
    if (!state.liveActivities.includes(row) || row.pushToken !== token) return;
    if (result.invalid) { remove(row); return; }
    if (result.status === 200) {
      row.lastTimestamp = timestamp;
      row.fingerprint = fingerprint;
      row.ended = value.state === 'ended';
    }
    markDirty();
  }
  function enqueue(row, final = false) {
    const key = `${row.pubkey}:${row.activityId}`;
    const previous = queues.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => deliver(row, final));
    queues.set(key, next);
    return next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
  }
  async function refresh() {
    await Promise.all([...state.liveActivities].map(row => enqueue(row)));
  }
  async function registerNow(device, activityId, pushToken) {
    if (!state.devices.includes(device) || state.devices.some(item => item.apns_token === pushToken)) return false;
    if (state.liveActivities.some(row => row.pushToken === pushToken && (row.pubkey !== device.pubkey || row.activityId !== activityId))) return false;
    const previous = state.liveActivities.find(row => row.pubkey === device.pubkey);
    if (previous?.activityId === activityId && previous.pushToken === pushToken && previous.deviceToken === device.apns_token) {
      await enqueue(previous);
      return true;
    }
    if (previous) {
      if (previous.activityId !== activityId) await enqueue(previous, true);
      remove(previous);
    }
    if (!state.devices.includes(device) || state.identities[device.pubkey]?.revoked ||
      state.liveActivities.some(row => row.pushToken === pushToken)) return false;
    const row = { pubkey: device.pubkey, deviceToken: device.apns_token, activityId,
      pushToken, schemaVersion: 1, lastTimestamp: previous?.lastTimestamp || 0 };
    state.liveActivities.push(row); markDirty();
    await enqueue(row);
    return true;
  }
  function register(device, activityId, pushToken) {
    const previous = registrations.get(device.pubkey) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => registerNow(device, activityId, pushToken));
    registrations.set(device.pubkey, next);
    return next.finally(() => { if (registrations.get(device.pubkey) === next) registrations.delete(device.pubkey); });
  }
  function unregister(pubkey, activityId, token) {
    const row = state.liveActivities.find(item => item.pubkey === pubkey && item.activityId === activityId && item.pushToken === token);
    if (row) remove(row);
  }
  async function peerChanged(session) {
    const peer = state.peers[session];
    if (peer?.kind !== 'agent') {
      if (freshPeers.delete(session)) await refresh();
      return;
    }
    const key = phaseKey(peer);
    if (freshPeers.get(session) === key) return;
    freshPeers.set(session, key);
    observedFleet = true;
    await refresh();
  }
  async function notify(event) {
    if (!EPISODES.test(event.type)) return;
    if (event.type === 'hub.reload') { freshPeers.clear(); observedFleet = false; }
    await refresh();
  }
  return { register, unregister, peerChanged, notify, refresh, configured: notifier.configured };
}
