// Exhaustion placement is pure: unknown/stale quota is never spare capacity.
import { canonicalProvider, agentForProvider } from './capacity-inventory.mjs';
import { providerBudgetState } from './capacity.mjs';

const quote = value => /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${String(value).replaceAll("'", "'\\''")}'`;
const provider = value => value === 'moonshot' ? 'kimi' : canonicalProvider(value);
const fresh = (row, age, max) => row.stale !== true && Number.isFinite(age) && age >= 0 && age <= max;
function headroom(row, now, max) {
  if (row.ok !== true || !fresh(row, row.ageMs, max) || !providerBudgetState(row, { nowMs: now }).usable) return false;
  const windows = (row.windows || []).filter(w => !w.scoped);
  if (windows.length) return windows.every(w => !w.locked && Number.isFinite(w.usedPct) && w.usedPct < 100
    && fresh(w, w.ageMs ?? row.ageMs, max) && (!w.resetsAt || w.resetsAt > now));
  return row.unlimited === true || row.remainingPct > 0 || row.remaining > 0;
}
function quality(rows, seat) {
  const matches = rows.filter(r => provider(r.provider) === provider(seat.provider) && r.model === seat.model
    && r.difficulty === seat.difficulty && Number.isFinite(r.probability)
    && (!seat.taskKind || r.taskKind === seat.taskKind));
  return matches.length ? Math.min(...matches.map(r => r.probability)) : null;
}
export function chooseQuotaContinuation({ seat, capacity = {}, fitness = {}, nowMs = Date.now() }) {
  const max = Math.min(capacity.staleAfterMs || 300000, 300000);
  const elapsed = Number.isFinite(capacity.ts) ? Math.max(0, nowMs - capacity.ts) : 0;
  const rows = (capacity.budgets?.providers || []).map(r => ({ ...r, ageMs: r.ageMs == null ? null : r.ageMs + elapsed,
    windows: (r.windows || []).map(w => ({ ...w, ageMs: (w.ageMs ?? r.ageMs) == null ? null : (w.ageMs ?? r.ageMs) + elapsed })) }));
  const fit = fitness.rows || [];
  const floor = quality(fit, seat);
  const candidates = [];
  for (const row of rows) {
    // Moonshot API credit is not the Kimi CLI subscription, even though telemetry names its vendor.
    if (["moonshot", "agy"].includes(row.provider)) continue;
    if (!row.machine || !headroom(row, nowMs, max)) continue;
    const machine = (capacity.machines || []).find(m => m.machine === row.machine);
    if (!machine || machine.online === false || machine.stale === true || machine.available === false
      || !fresh(machine, machine.ageMs == null ? null : machine.ageMs + elapsed, max)) continue;
    const sameProvider = provider(row.provider) === provider(seat.provider);
    const sameMachine = row.machine === seat.machine;
    // Identical machine reports describe one spent allowance, not a second account.
    const source = rows.find(r => r.machine === seat.machine && provider(r.provider) === provider(seat.provider)
      && (!seat.subject || !r.subject || r.subject === seat.subject));
    const allowance = r => JSON.stringify([r.remainingPct, r.remaining, r.windows?.map(w => [w.name, w.usedPct, w.resetsAt, w.locked])]);
    if (sameProvider && !sameMachine && (!row.subject || !seat.subject || row.subject === seat.subject) && source && allowance(source) === allowance(row)) continue;
    let targetSeat = '';
    if (sameProvider && sameMachine) {
      if (!row.subject || !seat.subject || row.subject === seat.subject) continue;
      const target = (capacity.seats || []).find(s => s.machine === row.machine && s.subject === row.subject
        && s.project === seat.project && s.model === seat.model && s.online && s.phase === 'idle' && !s.card && s.persona !== seat.persona);
      if (!target) continue;
      targetSeat = target.persona;
    }
    if (!targetSeat && machine.maxSeats > 0 && (machine.activeSeats ?? machine.seatsOnline ?? 0) >= machine.maxSeats) continue;
    const models = sameProvider ? [seat.model] : [...new Set(fit.filter(f => provider(f.provider) === provider(row.provider)
      && f.difficulty === seat.difficulty).map(f => f.model))];
    for (const model of models) {
      const score = quality(fit, { ...seat, provider: row.provider, model });
      if (!sameProvider && (floor === null || score === null || score < floor)) continue;
      const agent = sameProvider ? seat.agent : agentForProvider(row.provider);
      const spec = model ? `${agent}:${model}` : agent;
      const args = ['swap', seat.persona, spec, '--keep-parked'];
      if (targetSeat) args.push('--to-seat', targetSeat);
      if (!targetSeat) args.push('--machine', row.machine);
      if (seat.difficulty) args.push('--difficulty', seat.difficulty);
      const branch = sameProvider ? sameMachine ? 'account' : 'machine' : 'provider';
      candidates.push({ branch, rank: branch === 'account' ? 0 : branch === 'machine' ? 1 : 2,
        agent, provider: row.provider, model, machine: row.machine, targetSeat, args,
        command: `trantor ${args.map(quote).join(' ')}`, score: score ?? 0,
        reason: `${branch === 'account' ? 'another signed-in account' : sameProvider ? 'same provider' : 'equally capable provider'} on ${row.machine} has fresh headroom` });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || b.score - a.score || a.command.localeCompare(b.command));
  return candidates[0] || { branch: 'none', command: '', args: [], reason: 'no headroom anywhere' };
}
