// Exhaustion placement is pure; quota observations and machine heartbeats have separate clocks.
import { canonicalProvider, agentForProvider } from './capacity-inventory.mjs';
import { resetMs } from './balances.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { loadCatalog, lookup } from './model-catalog.mjs';
import { providerBudgetState } from './capacity.mjs';

const quote = value => /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${String(value).replaceAll("'", "'\\''")}'`;
const provider = value => value === 'moonshot' ? 'kimi' : canonicalProvider(value);
const fresh = (row, age, max) => row.stale !== true && Number.isFinite(age) && age >= 0 && age <= max;
export const QUOTA_HEADROOM_MAX_AGE_MS = 45 * 60 * 1000;
const RECENT_QUOTA_MS = 5 * 60 * 1000;
const validAge = (age, max) => Number.isFinite(age) && age >= 0 && age <= max;
function headroom(row, now, max) {
  // `stale` is computed by other consumers' clocks; use the actual observation age here.
  if (row.ok !== true || !validAge(row.ageMs, max) || !providerBudgetState(row, { nowMs: now }).usable) return false;
  const recent = row.ageMs < RECENT_QUOTA_MS;
  const windows = (row.windows || []).filter(w => !w.scoped);
  if (windows.length) return windows.every(w => {
    const age = w.ageMs ?? row.ageMs;
    const reset = resetMs(w.resetsAt);
    const young = recent && age < RECENT_QUOTA_MS;
    return !w.locked && Number.isFinite(w.usedPct) && w.usedPct >= 0
      && w.usedPct < 100 && (young || w.usedPct <= 80)
      && validAge(age, max) && (young ? !w.resetsAt || reset > now : reset > now);
  });
  if (Number.isFinite(row.remainingPct)) return row.remainingPct > 0 && (recent || row.remainingPct >= 20);
  return recent && (row.unlimited === true || row.remaining > 0);
}

// Same capability/registry inputs as the advisor; no probes or routing side effects.
export function loadQuotaCapabilities() {
  const read = name => { try { return JSON.parse(readFileSync(join(homedir(), '.token-scrooge', name), 'utf8')); } catch { return {}; } };
  return { catalog: loadCatalog(), registry: read('registry.json'), caps: read('capabilities.json') };
}

function capability(data, seat) {
  const entry = lookup(seat.model || seat.agent || agentForProvider(seat.provider), data.catalog || { models: {} });
  const ids = [seat.model, entry.found ? entry.id : '', ...(entry.aliases || [])].filter(Boolean);
  for (const id of ids) {
    const bare = id.slice(id.indexOf('/') + 1);
    const score = data.caps?.[id] || data.caps?.[bare];
    const value = seat.taskKind && seat.taskKind !== 'code' ? score?.intelligence : score?.coding ?? score?.intelligence;
    if (Number.isFinite(value)) return value;
  }
  return null;
}
function capabilityModels(data, targetProvider) {
  const models = Object.entries(data.registry?.models || {}).filter(([, m]) => provider(m.provider) === provider(targetProvider))
    .map(([id]) => lookup(id, data.catalog || { models: {} })).filter(m => m.found).map(m => m.id);
  for (const [id, entry] of Object.entries(data.catalog?.models || {})) {
    if (provider(id.split('/')[0]) === provider(targetProvider)
      || (entry.aliases || []).includes(agentForProvider(targetProvider))) models.push(id);
  }
  return [...new Set(models)];
}
function quality(rows, seat) {
  const matches = rows.filter(r => provider(r.provider) === provider(seat.provider) && r.model === seat.model
    && r.difficulty === seat.difficulty && Number.isFinite(r.probability)
    && (!seat.taskKind || r.taskKind === seat.taskKind));
  return matches.length ? Math.min(...matches.map(r => r.probability)) : null;
}
export function chooseQuotaContinuation({ seat, capacity = {}, fitness = {}, config = {}, capabilities = {}, nowMs = Date.now() }) {
  const max = Math.min(capacity.staleAfterMs || 300000, 300000);
  const quotaMax = Number.isFinite(config.quotaHeadroomMaxAgeMs) && config.quotaHeadroomMaxAgeMs > 0
    ? config.quotaHeadroomMaxAgeMs : QUOTA_HEADROOM_MAX_AGE_MS;
  const elapsed = Number.isFinite(capacity.ts) ? Math.max(0, nowMs - capacity.ts) : 0;
  const rows = (capacity.budgets?.providers || []).map(r => ({ ...r, ageMs: r.ageMs == null ? null : r.ageMs + elapsed,
    windows: (r.windows || []).map(w => ({ ...w, ageMs: (w.ageMs ?? r.ageMs) == null ? null : (w.ageMs ?? r.ageMs) + elapsed })) }));
  const fit = fitness.rows || [];
  const floor = quality(fit, seat);
  const candidates = [];
  for (const row of rows) {
    // Moonshot API credit is not the Kimi CLI subscription, even though telemetry names its vendor.
    if (["moonshot", "agy"].includes(row.provider)) continue;
    if (!row.machine || !headroom(row, nowMs, quotaMax)) continue;
    const machine = (capacity.machines || []).find(m => m.machine === row.machine);
    if (!machine || machine.online === false || machine.stale === true || machine.available === false
      || !fresh(machine, machine.ageMs == null ? null : machine.ageMs + elapsed, max)) continue;
    const sameProvider = provider(row.provider) === provider(seat.provider);
    const sameMachine = row.machine === seat.machine;
    // The same login on another machine is the same plan, whatever its last reading there says (#19040).
    if (sameProvider && !sameMachine && row.subject && row.subject === seat.subject) continue;
    // Identical machine reports describe one spent allowance, not a second account.
    const source = rows.find(r => r.machine === seat.machine && provider(r.provider) === provider(seat.provider)
      && (!seat.subject || !r.subject || r.subject === seat.subject));
    const allowance = r => JSON.stringify([r.remainingPct, r.remaining, r.windows?.map(w => [w.name, w.usedPct, w.resetsAt, w.locked])]);
    if (sameProvider && !sameMachine && (!row.subject || !seat.subject) && source && allowance(source) === allowance(row)) continue;
    let targetSeat = '';
    if (sameProvider && sameMachine) {
      if (!row.subject || !seat.subject || row.subject === seat.subject) continue;
      const target = (capacity.seats || []).find(s => s.machine === row.machine && s.subject === row.subject
        && s.project === seat.project && s.model === seat.model && s.online && s.phase === 'idle' && !s.card && s.persona !== seat.persona);
      if (!target) continue;
      targetSeat = target.persona;
    }
    if (!targetSeat && machine.maxSeats > 0 && (machine.activeSeats ?? machine.seatsOnline ?? 0) >= machine.maxSeats) continue;
    const measuredModels = fit.filter(f => provider(f.provider) === provider(row.provider)
      && f.difficulty === seat.difficulty).map(f => f.model);
    const fallbackModels = capabilityModels(capabilities, row.provider);
    const models = sameProvider ? [seat.model] : [...new Set([...measuredModels, ...fallbackModels])];
    if (!sameProvider && !models.length) models.push(''); // Let the existing launcher resolve its provider default.
    for (const model of models) {
      const score = quality(fit, { ...seat, provider: row.provider, model });
      let evidence = 'measured fitness';
      if (!sameProvider) {
        if (floor !== null && score !== null) {
          if (score < floor) continue;
        } else {
          const source = capability(capabilities, seat);
          const target = capability(capabilities, { ...seat, agent: agentForProvider(row.provider), provider: row.provider, model });
          if (target !== null && target < ({ easy: 0, medium: 35, hard: 55 }[seat.difficulty] ?? Infinity)) continue;
          if (source !== null && target !== null) {
            if (target < source) continue;
            evidence = 'capability catalog scores';
          } else {
            if (!['easy', 'medium'].includes(seat.difficulty)) continue;
            evidence = `capability unknown; ${seat.difficulty} fallback allowed`;
          }
        }
      }
      const agent = sameProvider ? seat.agent : agentForProvider(row.provider);
      // Catalog IDs are provider-qualified; native CLIs accept their bare model IDs.
      const launchModel = !sameProvider && ['claude', 'codex', 'kimi'].includes(agent)
        ? model === 'kimi-code/default' ? '' : model.slice(model.indexOf('/') + 1) : model;
      const spec = launchModel ? `${agent}:${launchModel}` : agent;
      const args = ['swap', seat.persona, spec, '--keep-parked'];
      if (targetSeat) args.push('--to-seat', targetSeat);
      if (!targetSeat) args.push('--machine', row.machine);
      if (seat.difficulty) args.push('--difficulty', seat.difficulty);
      const branch = sameProvider ? sameMachine ? 'account' : 'machine' : 'provider';
      candidates.push({ branch, rank: branch === 'account' ? 0 : branch === 'machine' ? 1 : 2,
        agent, provider: row.provider, model: launchModel, machine: row.machine, targetSeat, args,
        command: `trantor ${args.map(quote).join(' ')}`, score: score ?? 0,
        reason: `${branch === 'account' ? 'another signed-in account' : sameProvider ? 'same provider' : `another provider (${evidence})`} on ${row.machine} has fresh headroom` });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || b.score - a.score || a.command.localeCompare(b.command));
  return candidates[0] || { branch: 'none', command: '', args: [], reason: 'no headroom anywhere' };
}
