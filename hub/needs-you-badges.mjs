// Badge changes have their own lane: ordinary silent clears keep their existing APNs payload and priority.
export function createNeedsYouBadges({ state, count, send, now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const rows = new Map();
  function current(device) {
    const identity = state.identities[device.pubkey];
    if (!state.devices.includes(device) || identity?.kind !== 'human' || identity.revoked) return null;
    return count(identity, device.muted_projects || []);
  }
  async function deliver(device, row) {
    row.timer = null;
    const value = current(device);
    if (value === null || value === row.sent) return;
    row.sent = value;
    row.at = now();
    await send(device, value);
  }
  async function refresh() {
    if (!count) return;
    const live = new Set(state.devices.map(device => `${device.pubkey}:${device.apns_token}`));
    for (const [key, row] of rows) if (!live.has(key)) { clearTimer(row.timer); rows.delete(key); }
    const work = [];
    for (const device of state.devices) {
      const value = current(device);
      if (value === null) continue;
      const key = `${device.pubkey}:${device.apns_token}`;
      if (!rows.has(key)) rows.set(key, { sent: 0, at: -Infinity, timer: null });
      const row = rows.get(key);
      if (value === row.sent) { clearTimer(row.timer); row.timer = null; continue; }
      if (row.timer) continue;
      const wait = row.at + 10000 - now();
      if (wait <= 0) work.push(deliver(device, row));
      else { row.timer = setTimer(() => { void deliver(device, row); }, wait); row.timer.unref(); }
    }
    await Promise.all(work);
  }
  return { refresh, close: () => { for (const row of rows.values()) clearTimer(row.timer); rows.clear(); } };
}
