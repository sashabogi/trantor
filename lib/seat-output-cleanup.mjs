import * as fs from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { trimSeatOutputs } from './disk.mjs';

export function cardOverForSeat(task, session) {
  return Boolean(task && (['testing', 'done'].includes(task.status) || task.assignee !== session));
}
export async function cleanFinishedSeat({ project, seat, worktree, card, lastRoundStartedAt, nextContract = true,
  home = homedir(), io = fs, clean = trimSeatOutputs, ...options }) {
  if (![project, seat].every(s => /^[\w-][\w.-]*$/.test(s))) return [];
  const folder = join(home, '.agent-bus', 'finished-seats');
  io.mkdirSync(folder, { recursive: true });
  const path = join(folder, `${project}-${seat}.json`);
  const temporary = `${path}.${process.pid}.tmp`;
  let previous;
  try { previous = JSON.parse(io.readFileSync(path, 'utf8')); } catch {}
  const completedAt = previous?.card === card && previous?.lastRoundStartedAt === lastRoundStartedAt ? previous.completedAt : Date.now();
  io.writeFileSync(temporary, JSON.stringify({ project, seat, card, worktree, completedAt, lastRoundStartedAt, nextContract }), { mode: 0o600 });
  io.renameSync(temporary, path);
  return clean({ project, seat, worktree, retiring: true, automatic: true, keepNodeModules: nextContract,
    lastRoundStartedAt, home, fs: io, ...options });
}

export function startSeatOutputRound({ project, seat, home = homedir(), io = fs }) {
  if (![project, seat].every(s => /^[\w-][\w.-]*$/.test(s))) return;
  try { io.unlinkSync(join(home, '.agent-bus', 'finished-seats', `${project}-${seat}.json`)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
