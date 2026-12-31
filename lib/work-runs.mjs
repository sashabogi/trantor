// Compact placement facts shared by session start and the recurring reminder.
import { extractMachineInventory } from './capacity-inventory.mjs';

export const WORK_DEFAULT = 'Coding goes to agents on other machines, not to you or this machine. You plan, contract and check.';
export const MACHINE_DAY_MS = 86_400_000;
const number = v => v != null && Number.isFinite(Number(v)) ? Number(v) : null;
const PLAN_ORDER = ['kimi', 'codex', 'glm', 'qwen', 'gemini', 'claude', 'deepseek', 'openrouter'];
const room = a => {
  const left = /(\d+)% left/.exec(a.quotaLabel);
  if (left) return Number(left[1]);
  const used = [...String(a.quotaLabel).matchAll(/(\d+)% used/g)].map(m => Number(m[1]));
  return used.length ? 100 - Math.max(...used) : -1;
};
const metered = a => /[$¥€]/.test(a.quotaLabel) || ['deepseek', 'openrouter'].includes(a.agent);
const agentOrder = (a, b) => Number(metered(a)) - Number(metered(b)) || room(b) - room(a)
  || Number(a.low) - Number(b.low) || PLAN_ORDER.indexOf(a.agent) - PLAN_ORDER.indexOf(b.agent);
export function heartbeatAge(m, now = Date.now()) {
  return number(m.ts) != null ? Math.max(0, now - Number(m.ts)) : number(m.ageMs);
}
export function recentMachine(m, now = Date.now()) {
  const age = heartbeatAge(m, now);
  return m.heartbeat !== false && age != null && age < MACHINE_DAY_MS;
}
export function machineState(m, now = Date.now()) {
  if (m?.refused || m?.state === 'refused') return { state: 'refused', reason: 'admission refused' };
  if (!m || m.state === 'away' || !recentMachine(m, now) || m.stale || heartbeatAge(m, now) > 90_000) return { state: 'unknown', reason: 'heartbeat stale' };
  const disk = number(m.diskTotal) > 0 && number(m.diskFree) != null ? 100 * m.diskFree / m.diskTotal : null;
  // cpuPct is already per core. New reporters supply a five-minute average; never divide it again.
  const load = number(m.load5Pct) ?? number(m.cpuPct);
  const pressure = m.platform === 'darwin' && m.memPressurePct === 100 && m.load5Pct == null
    ? (number(m.memTotal) > 0 ? 100 * m.memUsed / m.memTotal : null) : !m.platform && m.memPressurePct === 100 && m.load5Pct == null ? null : number(m.memPressurePct);
  if (disk != null && disk < 5) return { state: 'full', reason: `disk ${disk.toFixed(1)}% free` };
  if (load >= 200 || pressure >= 95) return { state: 'full', reason: load >= 200 ? 'load' : 'memory full' };
  if (load >= 80 || pressure >= 85 || (disk != null && disk < 10)) return { state: 'busy', reason: load >= 80 ? 'load' : pressure >= 85 ? 'memory pressure' : `disk ${disk.toFixed(1)}% free` };
  return { state: load == null || disk == null ? 'unknown' : 'free', reason: '' };
}
const platformOf = m => {
  const value = String(m?.platform || m?.os || '');
  return /^(darwin|macOS|mac)(?: |$)/i.test(value) ? 'darwin' : /^linux$/i.test(value) ? 'linux' : '';
};
export function workFacts(capacity, { localNames = [], now = Date.now(), config = {}, project = '', localPlatform = '', localHealth = null, capacityAt, capacityStale = false } = {}) {
  const local = new Set(localNames.map(s => s.toLowerCase()));
  const inventory = extractMachineInventory(capacity, { localNames, nowMs: now });
  const preferred = config.projects?.[project]?.seatMachine || config.seatMachine;
  const groups = new Map();
  const rows = (capacity?.machines || []).filter(m => !localHealth || !local.has(m.machine?.toLowerCase()));
  if (localHealth) { local.add(localHealth.machine.toLowerCase()); rows.push(localHealth); }
  for (const m of rows) {
    const measuredAt = local.has(m.machine?.toLowerCase()) ? now : capacityAt ?? now;
    if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(m.machine) || !recentMachine(m, measuredAt)) continue;
    const saved = config.machines?.[m.machine] || {};
    const platform = platformOf(m) || platformOf(saved) || platformOf(saved.health) || platformOf(saved.probe?.health) || platformOf(saved.probe) || platformOf(saved.facts) || (local.has(m.machine.toLowerCase()) ? localPlatform : '');
    const enriched = { ...m, platform };
    const inv = inventory.machines.find(i => i.id.toLowerCase() === m.machine.toLowerCase());
    const item = { ...enriched, id: m.machine, local: local.has(m.machine.toLowerCase()), ...machineState(enriched, measuredAt),
      agents: inv?.hasFreeSlots ? inv.usableProviders.filter(a => PLAN_ORDER.includes(a.agent)) : [],
      providers: inv?.providers || [] };
    if (!item.local && capacityStale) Object.assign(item, { state: 'unknown', reason: 'facts stale' });
    if (inv?.hasFreeSlots === false) Object.assign(item, { state: 'full', reason: 'seat slots full' });
    const host = saved.hostname || saved.ssh?.split('@').at(-1);
    const key = saved.device || m.hostId || host || m.machine;
    const previous = groups.get(key);
    // Same physical computer, different accounts: retain the configured seat account, then one with providers.
    if (!previous || item.id === preferred || (previous.id !== preferred && item.agents.length > previous.agents.length)) {
      item.local ||= previous?.local === true;
      groups.set(key, item);
    } else previous.local ||= item.local;
  }
  // A second account on this host must not replace the direct measurement during grouping.
  return [...groups.values()].map(m => m.local && localHealth
    ? { ...m, ...localHealth, ...machineState(localHealth, now) } : m);
}
const role = m => [m.platform === 'darwin' ? 'Mac, Xcode' : m.platform === 'linux' ? 'Linux' : '', m.cores ? `${m.cores} cores` : ''].filter(Boolean).join(', ');
const condition = m => {
  const reason = m?.reason === 'load' && m.cores ? `load ${((m.load5Pct ?? m.cpuPct) * m.cores / 100).toFixed(1)} on ${m.cores} cores${m.load5Pct != null ? ' over 5m' : ''}` : m?.reason;
  return `${m?.state || 'unknown'}${reason ? ` (${reason})` : ''}`;
};
function budgets(capacity, options) {
  // A busy machine still knows its plan balances. Show them without claiming that another account is signed in.
  const source = capacity?.budgets;
  const reported = source ? { ...capacity, budgets: { ...source,
    snapshots: (source.snapshots || []).map(row => ({ ...row, machine: row.machine || 'reported-plans' })),
    providers: (source.providers || []).map(row => ({ ...row, machine: row.machine || 'reported-plans' })),
  } } : capacity;
  const inv = extractMachineInventory(reported, { localNames: options.localNames, nowMs: options.now });
  const found = new Map();
  for (const m of inv.machines) for (const a of m.providers) {
    if (!PLAN_ORDER.includes(a.agent)) continue;
    const previous = found.get(a.agent);
    const locations = [...new Set([...(previous?.locations || []), ...(a.usable && m.id !== 'reported-plans' ? [m.id] : [])])];
    const best = !previous || (a.usable && (!previous.usable || agentOrder(a, previous) < 0)) ? a : previous;
    found.set(a.agent, { ...best, locations });
  }
  return [...found.values()].sort(agentOrder);
}
const takesAgents = m => !['full', 'refused'].includes(m.state) && !['heartbeat stale', 'facts stale'].includes(m.reason);
export function workRunsText(capacity, options = {}) {
  const facts = workFacts(capacity, options), here = facts.find(m => m.local);
  const plans = budgets(capacity, options);
  const shown = plans;
  const preferred = options.config?.projects?.[options.project]?.seatMachine || options.config?.seatMachine;
  const ranked = facts.filter(takesAgents).sort((a, b) => Number(a.local) - Number(b.local)
    || Number(a.state !== 'free') - Number(b.state !== 'free') || Number(b.id === preferred) - Number(a.id === preferred));
  const canRun = (a, machine) => a.usable && (!a.locations.length || a.locations.includes(machine?.id)
    || !a.locations.some(id => facts.some(m => m.id === id)));
  const seat = ranked.find(machine => plans.some(a => canRun(a, machine))) || (!plans.length ? ranked[0] : null);
  const candidates = plans.filter(a => canRun(a, seat));
  const location = a => {
    const known = a.locations.map(id => facts.find(m => m.id === id)).filter(Boolean);
    if (known.length && known.every(m => m.local)) return `; only on this ${known.some(m => m.platform === 'darwin') ? 'Mac' : 'machine'} so far`;
    return known.length && !known.some(m => m.id === seat?.id) ? `; on ${known.map(m => m.id).join(', ')}` : '';
  };
  const starts = seat ? [...candidates].sort(agentOrder).slice(0, 1).map(a => `trantor up${seat.id === preferred ? '' : ` --machine ${seat.id}`} ${a.agent} (${a.quotaLabel})`).join(' or ') || `trantor up${seat.id === preferred ? '' : ` --machine ${seat.id}`} <agent>` : '';
  const lines = [WORK_DEFAULT, starts ? `Start: ${starts}.` : 'Start: wait with trantor up --wait <agent>, or ask the operator.',
    `Plans${options.capacityStale ? ` (as of ${new Date(options.capacityAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })})` : ''}: ${shown.map(a => `${a.agent} (${a.quotaLabel}${location(a)}${a.low && Number(a.resetAt) > (options.now || Date.now()) ? ` until ${new Date(a.resetAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : ''})`).join('; ') || 'no budget report; trantor capacity'}.`,
    `This machine: ${condition(here)}${['busy', 'full'].includes(here?.state) ? '; start nothing heavy here' : ''}.`];
  for (const m of facts.filter(m => !m.local)) {
    const label = `${m.id}${role(m) ? ` (${role(m)})` : ''}`;
    lines.push(m.state === 'free' ? `${label}: agents, tests, builds, browsers; trantor run --machine ${m.id} -- <command>` : takesAgents(m) ? `${label}: ${condition(m)}; agents are fine, big test runs wait.` : `Not usable now: ${label}, ${condition(m)}.`);
  }
  const end = 'Needs Xcode, a simulator or a real device here: one at a time, nice -n 10; say why on the card.';
  const wrap = () => `<trantor-where-work-runs>\n${lines.join('\n')}\n${end}\n</trantor-where-work-runs>\n`;
  // Trim detail, never half a command or the default instruction.
  while (wrap().length > 900 && lines.length > 4) lines.splice(-1, 1);
  return wrap();
}
export function workRunsShort(capacity, options = {}) {
  const facts = workFacts(capacity, options), here = facts.find(m => m.local);
  const target = facts.find(m => !m.local && takesAgents(m));
  return `Here: ${here?.state || 'unknown'}${['busy', 'full'].includes(here?.state) ? '; start nothing heavy here' : ''}. ${target ? target.state === 'free' ? `Remote free: trantor run --machine ${target.id} -- <command>` : `Remote ${target.state}, agents are fine: trantor up --machine ${target.id} <agent>` : 'Remote capacity unknown; trantor capacity'}.`;
}
