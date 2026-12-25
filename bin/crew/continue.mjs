// A quota swap keeps the source runner and its reset timer alive. The ordinary up path
// validates credentials, placement and readiness; the hub transfers ownership atomically.
import { readSeatState } from '../../lib/seat-state.mjs';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { join } from 'node:path';
import { signedGet, signedPost } from '../../hooks/lib/api.mjs';

export function runCrewCommand(args, { env = process.env, cwd = process.cwd() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../crew.mjs'), ...args, '--json'],
      { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    const timer = setTimeout(() => { child.kill('SIGTERM'); }, 240000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        const result = JSON.parse(stdout.trim().split('\n').at(-1));
        if (code !== 0 || !result.ok) throw new Error(result.reason || stderr || `crew exited ${code}`);
        resolve(result);
      } catch (error) { reject(error); }
    });
  });
}

export async function continueParkedSeat(ctx, options, { run = runCrewCommand, get = signedGet, post = signedPost } = {}) {
  const from = `${options.from}:${ctx.project}`;
  const request = { project: ctx.project, session: ctx.env.RELAY_SESSION || undefined, timeoutMs: 10000 };
  const roster = await get(`${ctx.hub}/peers?project=${encodeURIComponent(ctx.project)}`, request);
  const source = roster.json?.peers?.find(p => p.session === from);
  if (!roster.ok || !source || !/parked.*exhausted/i.test(source.status || '')) throw new Error('source must be parked on exhausted quota');
  let persona = options.toSeat;
  if (persona) {
    const target = roster.json.peers.find(p => p.session === `${persona}:${ctx.project}`);
    if (!target?.online || target.phase !== 'idle' || target.card || target.session === from) throw new Error('replacement must be an idle seat without a card');
  } else {
    // Without a machine this swap means here, not the default machine for new seats.
    const args = ['up', options.replacement, '--await-contract', '--difficulty', options.difficulty, '--machine', options.machine || 'here'];
    const started = await run(args, { cwd: ctx.dir, env: ctx.env });
    persona = started.seat;
    if (!persona || persona.includes(',')) throw new Error('up did not return one replacement seat');
  }
  const to = `${persona}:${ctx.project}`;
  const deadline = Date.now() + 15000;
  for (;;) {
    const ready = await get(`${ctx.hub}/peers?project=${encodeURIComponent(ctx.project)}`, request);
    const target = ready.json?.peers?.find(p => p.session === to);
    if (ready.ok && target?.online && target.phase === 'idle' && !target.card) break;
    if (options.toSeat || Date.now() >= deadline || target?.phase === 'parked') {
      throw new Error(`replacement ${persona} is not ready and idle; source remains parked`);
    }
    await pause(100);
  }
  const pending = ctx.home && readSeatState(join(ctx.home, '.agent-bus'), options.from, ctx.project);
  const response = await post(`${ctx.hub}/contracts/transfer`, { from, to, project: ctx.project,
    readySession: to, redeliver: true, pendingIds: pending?.wake.map(m => m.id) || [], heldAsk: pending?.ask?.id || 0, _op: `quota-${from}-${source.phaseSince || source.lastSeen}` }, request);
  if (!response.ok || !response.json?.ok) throw new Error(response.json?.error || response.reason || 'contract transfer failed; source remains parked');
  return { ok: true, action: 'swap', seat: options.from, to: persona, moved: response.json.moved, keptParked: true };
}
