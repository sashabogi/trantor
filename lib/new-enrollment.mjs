// New projects must know whether the default machine's enrollment service admits their seats.
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readConfig } from './project.mjs';
import { machineSshArgs } from './machine-ssh-config.mjs';
import { SSH_ROUTE } from './machines.mjs';

export function newProjectEnrollment(project, { config = readConfig(), run = spawnSync, routeArgs = machineSshArgs } = {}) {
  const machine = config.projects?.[project]?.seatMachine || config.seatMachine;
  if (!machine || machine === 'here' || machine === config.machineLabel) return null;
  const route = config.machines?.[machine]?.ssh;
  const result = { machine, enrolled: null };
  const check = `On ${machine}, check trantor enroll-service status before starting seats.`;
  if (!SSH_ROUTE.test(route || '')) return { ...result, note: `Seat enrollment: ${machine} has no saved SSH route. ${check}` };
  try {
    const answer = run('ssh', [...routeArgs(route, [], { config }), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', route,
      'exec "${SHELL:-/bin/sh}" -lc \'trantor enroll-service status\''], { encoding: 'utf8', timeout: 6000, maxBuffer: 16 * 1024 });
    const projects = /^Projects: (.*)$/m.exec(String(answer.stdout || ''))?.[1]?.split(',').map(value => value.trim());
    if (answer.status === 0 && projects) {
      if (projects.includes(project)) return { ...result, enrolled: true, note: '' };
      return { ...result, enrolled: false, note: `Seat enrollment: ${project} is missing from ${machine}'s enrollment service; its administrator must add this project before seats can start.` };
    }
  } catch { /* A failed read must not claim that a provider signed out. */ }
  return { ...result, note: `Seat enrollment on ${machine} could not be verified. ${check}` };
}

export function saveEnrollmentNote(dir, result) {
  const folder = join(dir, '.trantor');
  mkdirSync(folder, { recursive: true });
  const note = result?.note ? `At project creation: ${result.note}` : '';
  writeFileSync(join(folder, 'seat-enrollment.json'), JSON.stringify({ note }) + '\n');
  const claude = join(dir, 'CLAUDE.md');
  if (note && !readFileSync(claude, 'utf8').includes(note)) appendFileSync(claude, `\n${note}\n`);
}
