import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sendCleanupPlan } from './disk-hub.mjs';

const DAY = 86400000;
export function atomicJson(io, path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  io.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  io.renameSync(temp, path);
}
export async function firstCleanupReady(d, report) {
  if (!d.automatic) return true;
  const file = join(d.home, '.agent-bus', 'disk-first-clean.json');
  let state;
  try { state = JSON.parse(d.fs.readFileSync(file, 'utf8')); } catch {}
  if (state?.enabled === true) return true;
  if (!state || state.version !== 1) state = { version: 1, createdAt: d.now, operation: randomUUID(), projects: {}, plan: report.plan };
  const projects = new Set(report.plan.map(row => row.project || String(row.owner || 'trantor').split(':').at(-1)));
  for (const project of projects) state.projects[project] ||= { sentAt: null };
  atomicJson(d.fs, file, state); // The reviewable plan precedes any message or deletion.
  const emergency = report.totalBytes > 0 && report.freeBytes / report.totalBytes < 0.03;
  for (const [project, receipt] of Object.entries(state.projects)) {
    if (receipt.sentAt != null) continue;
    const rows = state.plan.filter(row => (row.project || String(row.owner || 'trantor').split(':').at(-1)) === project);
    receipt.text ||= `First automatic disk cleanup on this machine. Plan saved at ${file}. `
      + (emergency ? 'Less than 3% free: reproducible output may be cleaned now. ' : 'Waiting 24 hours after this notice before automatic cleanup. ')
      + 'Personal artifacts, card/Live references and unfetched run copies stay. Planned output: '
      + rows.map(row => `${row.path || row.id} (${row.bytes || 0} bytes)`).join('; ').slice(0, 6000);
    atomicJson(d.fs, file, state);
    if (await (d.notifyPlan || sendCleanupPlan)(project, receipt.text, `disk-first-${state.operation || state.createdAt}-${project}`)) {
      receipt.sentAt = d.now;
      atomicJson(d.fs, file, state);
    }
  }
  const notices = Object.values(state.projects);
  const notified = notices.length > 0 && notices.every(row => row.sentAt != null);
  if (emergency || (notified && notices.every(row => d.now - row.sentAt >= DAY))) {
    // An emergency exception does not silently waive notification on subsequent runs.
    if (notified) { state.enabled = true; atomicJson(d.fs, file, state); }
    return true;
  }
  d.log(`janitor: first automatic cleanup waiting for project notices and 24 hours; plan ${file}`);
  return false;
}
