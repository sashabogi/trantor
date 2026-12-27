// Calendar arithmetic uses the app's zone, including tomorrow's daylight-saving offset.
export function nextMorning(now, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const parts = at => Object.fromEntries(formatter.formatToParts(at).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
  const today = parts(now);
  const target = Date.UTC(today.year, today.month - 1, today.day + 1, 6);
  let at = target;
  for (let i = 0; i < 4; i++) {
    const local = parts(at);
    const offset = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) - at;
    const next = target - offset;
    if (next === at) return at;
    at = next;
  }
  return at;
}
