import { intakeView } from '../lib/capture/intake-state.mjs';

// Group the same pending tickets as the Mac's Capture Inbox, one decision per recording.
export function intakeNeedsYou(state, add) {
  const sessions = new Map();
  for (const ticket of state.captureIntake?.tickets || []) {
    if (ticket.state !== 'intake') continue;
    if (!sessions.has(ticket.session.id)) sessions.set(ticket.session.id, []);
    sessions.get(ticket.session.id).push(intakeView(ticket));
  }
  for (const [id, tickets] of sessions) {
    const first = tickets[0], count = tickets.length;
    const names = [...new Set(tickets.map(ticket => ticket.recorded_by?.name || ticket.by).filter(Boolean))];
    const machines = new Set(tickets.map(ticket => ticket.machine));
    const via = machines.size === 1 && first.machine ? ` via ${first.machine}` : '';
    const what = count === 1 ? 'this ticket' : `${count} tickets`;
    const title = names.length ? `${names.join(', ')} recorded ${what}${via} · No project attached` : `${count} ${count === 1 ? 'ticket' : 'tickets'} · No project attached`;
    add({ id: `intake::${id}`, kind: 'intake', project: '', from: names.join(', ') || 'Trantor Tickets', ts: first.ts,
      title, where: 'mac', answer: { path: '/intake/file', body: { project: '', ids: tickets.map(ticket => ticket.intake_id) } },
      detail: { session: first.session, count, tickets } });
  }
}
