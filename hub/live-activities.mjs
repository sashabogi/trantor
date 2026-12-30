import { measureSync } from "../lib/hub-diagnostics.mjs";
import { stableNeedsYouTitle } from './needs-you.mjs';
import { notificationReference } from './routes/notifications.mjs';

const VENDORS = new Set(['claude', 'codex', 'gemini', 'kimi', 'glm', 'deepseek']);
const EPISODES = /^(?:presence\.(?:online|offline)|peer\.|hold\.|verify\.gate\.|proposal\.|ask\.|chat\.updated|device\.|identity\.|hub\.reload)/;
// Keep the installed phone's notification routes; intake falls back to its Now screen.
function entryTarget(row) {
  const body = row.answer.body;
  switch (row.kind) {
    case 'hold': case 'proposal': return { kind: row.kind, id: body.id, project: row.project };
    case 'approval': return { kind: 'capture.new', id: body.id, project: row.project };
    case 'ask': return { kind: 'message', id: body.re, project: row.project };
    case 'question': case 'terminal': return { kind: 'ask', id: row.id, project: row.project, toolId: body.toolId };
    default: return null;
  }
}
const phaseKey = peer => JSON.stringify(peer ? [peer.project, peer.kind, peer.phase, peer.phaseSince, peer.status, peer._on, peer.llm] : null);

export function createLiveActivities({ diagnostics, state, markDirty, canRead, notifier,
  needsYou = () => ({ count: 0, first: null }), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  state.liveActivities ||= [];
  const freshPeers = new Map();
  const queues = new Map();
  const registrations = new Map();
  const trailing = new Map();
  const attempts = new Map();
  let closed = false;
  let observedFleet = false;

  function deviceFor(row) {
    const identity = state.identities[row.pubkey];
    if (!identity || identity.revoked) return null;
    return state.devices.find(device => device.pubkey === row.pubkey && device.apns_token === row.deviceToken) || null;
  }
  function cancelTrailing(row) {
    const pending = trailing.get(row);
    clearTimer(pending?.timer);
    trailing.delete(row);
    pending?.resolve?.();
  }
  function remove(row) {
    cancelTrailing(row);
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
    const { count, first: selected } = needsYou(identity, device.muted_projects || []);
    const worker = working[0];
    const word = selected ? 'needs-you' : working.length ? 'working' : known ? 'ended' : 'unavailable';
    let target = selected ? entryTarget(selected)
      : worker ? { kind: 'seat', id: worker[0], project: worker[1].project } : null;
    const privatePreview = device.preview_mode === 'private';
    const seat = selected ? selected.answer.body.session || selected.from || null : worker?.[0] || null;
    const peer = seat ? state.peers[seat] : null;
    const vendor = VENDORS.has(peer?.llm) ? peer.llm : null;
    const started = selected ? selected.ts : worker?.[1].phaseSince;
    if (word === 'unavailable') target = null;
    const value = { schemaVersion: 1, state: word,
      workingCount: known ? working.length : null,
      needsYouCount: count,
      additionalWorkingCount: known ? Math.max(0, working.length - (worker && !selected ? 1 : 0)) : null,
      startedAt: started ? Math.floor(started / 1000) : null,
      targetRef: target ? notificationReference(state, row.pubkey, target, markDirty) : null,
      project: privatePreview ? null : (selected?.project ?? target?.project) || null,
      seat: privatePreview ? null : seat, vendor: privatePreview ? null : vendor };
    // Countdown/detail churn and other workers cannot change the featured blocking entry.
    const fingerprint = selected ? JSON.stringify([word, count, selected.id, selected.kind,
      stableNeedsYouTitle(selected.title), value.project, value.seat, value.vendor, privatePreview]) : JSON.stringify(value);
    return { value, fingerprint };
  }
  async function deliver(row, final = false) {
    if (closed) return;
    cancelTrailing(row);
    const device = deviceFor(row);
    if (!device || !state.liveActivities.includes(row)) { remove(row); return; }
    if (row.ended) return;
    const { value, fingerprint } = content(row, device);
    if (final) Object.assign(value, { state: 'ended', targetRef: null,
      project: null, seat: null, vendor: null, startedAt: null });
    if (!final && row.fingerprint === fingerprint) return;
    const key = `${row.pubkey}:${row.deviceToken}`;
    const last = attempts.get(key) ?? (row.lastTimestamp ? row.lastTimestamp * 1000 : -Infinity);
    const wait = last + 10000 - now();
    if (wait > 0) {
      let resolve;
      const completion = final ? new Promise(done => { resolve = done; }) : undefined;
      const timer = setTimer(() => {
        trailing.delete(row);
        const delivery = final ? deliver(row, true) : enqueue(row);
        if (resolve) resolve(delivery);
      }, wait);
      timer.unref?.(); trailing.set(row, { timer, resolve });
      return completion;
    }
    attempts.set(key, now());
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
    const next = previous.catch(() => {}).then(() => measureSync(diagnostics, "maintenance.liveActivity.prepare", () => deliver(row, final)));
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
  function close() {
    closed = true;
    for (const row of trailing.keys()) cancelTrailing(row);
    attempts.clear();
  }
  return { register, unregister, peerChanged, notify, refresh, close, configured: notifier.configured };
}
