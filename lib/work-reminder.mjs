import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workFacts } from './work-runs.mjs';
import { heavyCommand } from './heavy-command.mjs';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function workReminder({ capacity, options, command, description = '', config = {}, busDir, session }) {
  if (config.localWorkReminder === 'off') return '';
  const facts = workFacts(capacity, options), here = facts.find(m => m.local);
  if (!here || here.state === 'unknown') return '';
  const dir = join(busDir, 'work-reminders'), path = join(dir, `${encodeURIComponent(session)}.json`);
  let seen = false;
  try { seen = JSON.parse(readFileSync(path, 'utf8')).busy === true; } catch {}
  const busy = ['busy', 'full'].includes(here.state);
  if (!busy) { if (seen) writeFileSync(path, '{"busy":false}'); return ''; }
  if (seen || !heavyCommand(command)) return '';
  if (/needs? this machine|must run (?:here|locally)|local device|attached device/i.test(`${description} ${command}`)) return '';
  const macOnly = /\b(?:xcodebuild|simctl)\b/.test(command);
  const target = facts.find(m => !m.local && m.state === 'free' && (!macOnly || m.platform === 'darwin'));
  if (!target) return '';
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, '{"busy":true}');
  return `This machine is ${here.state}; start nothing heavy here. ${target.id} is free: trantor run --machine ${target.id} -- sh -lc ${quote(command)}. If this needs this machine, say why on the card.`;
}
