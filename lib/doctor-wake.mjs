// The mechanical wake gets one minute to poll and verify; only doctor reports a remaining wait.
export async function unreadAfterWake(api, { now = Date.now(), graceMs = 60000 } = {}) {
  const feed = await api('/events?type=message&by=hub%3Aduty&limit=2000');
  const latest = new Map();
  for (const event of feed?.events || []) {
    if (!event.wakeMessageId || !event.toSession || now - event.ts < graceMs || now - event.ts > 86400000) continue;
    const previous = latest.get(event.toSession);
    if (!previous || previous.wakeMessageId < event.wakeMessageId) latest.set(event.toSession, event);
  }
  const rows = [];
  for (const [recipient, event] of [...latest].slice(0, 20)) {
    const peer = await api(`/peer?session=${encodeURIComponent(recipient)}`);
    if (peer && Number(peer.deliveredUpTo || 0) < event.wakeMessageId) rows.push({ recipient, id: event.wakeMessageId });
  }
  return rows;
}
