// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: capacity is external JSON; only numeric quota readings can select a plan.
import { providerBudgetState } from '../capacity.mjs';
import { DEFAULT_LOW_QUOTA_PCT, resetMs } from '../balances.mjs';
import { homedir } from 'node:os';
import { providerStatus } from '../providers.mjs';
import { signedGet } from '../../hooks/lib/api.mjs';
export const PLAN_NAMES = { codex: 'ChatGPT plan (Codex)', claude: 'Claude plan (Claude Code)', kimi: 'Kimi Code plan' };
const AGENTS = Object.keys(PLAN_NAMES);
/** What a nearly empty plan has left (null: used up, no number) and when it has more (null: not known). Null when its reading is from before a reset. */
function emptyReading(p, now = Date.now()) {
  const wins = (p.windows || []).filter(w => w && !w.scoped), left = w => w.locked ? 0 : typeof w.usedPct === 'number' ? Math.max(0, 100-w.usedPct) : null;
  const short = wins.length ? wins.filter(w => left(w) !== null && left(w) < DEFAULT_LOW_QUOTA_PCT).map(w => ({left:left(w),at:resetMs(w.resetsAt)}))
    : [{left:typeof p.remainingPct === 'number' ? p.remainingPct : null,at:resetMs(p.resetTime)}];
  if (!short.length) return {plan:p.provider, left:p.ok === false ? null : Math.floor(Math.min(...wins.map(left).filter(n => n !== null))), at:null};
  const still = short.filter(w => w.at == null || w.at > now);
  if (!still.length) return null;
  const known = still.map(w => w.left).filter(n => n !== null);
  // It has more only when the last of its short windows starts again.
  return {plan:p.provider, left:known.length ? Math.floor(Math.min(...known)) : null, at:still.every(w => w.at != null) ? new Date(Math.max(...still.map(w => w.at))).toISOString() : null};
}
/** Same live ledger and low-budget rules as trantor capacity; never guess on stale data. */
export async function chooseNamer({ settings = {}, withAgent, project, env = process.env, capacity, availability, get = signedGet, timeoutMs = 5000 } = {}) {
  const requested = withAgent ?? settings.namer ?? settings.names;
  const allowed=agent=>!availability || availability.some(row=>row.provider===agent && row.available);
  if (AGENTS.includes(requested)) return allowed(requested) ? { agent:requested, plan:PLAN_NAMES[requested] } : {agent:null,plan:null};
  if (requested !== 'auto') return { agent:null, plan:null, why:'none' };
  if (!capacity) {
    try { const response = await get(`/capacity?project=${encodeURIComponent(project || env.RELAY_PROJECT || '')}`, { timeoutMs, project }); if (response.ok) capacity = response.json; } catch {}
  }
  if (!capacity || capacity.localOnly) return { agent:null, plan:null, why:'unknown' };
  const candidates = [], nearlyEmpty = new Map();
  const empty = p => { const reading = emptyReading(p); if (reading) nearlyEmpty.set(p.provider, reading); };
  for (const p of capacity.budgets?.providers || []) {
    if (!AGENTS.includes(p.provider) || !allowed(p.provider) || p.stale || p.ageMs == null || p.ageMs > 15 * 60_000) continue;
    const budget = providerBudgetState(p);
    if (budget.state === 'out_of_quota' || (budget.usable && budget.low)) { empty(p); continue; }
    if (!budget.usable) continue;
    const wins = (p.windows || []).filter(w => !w.scoped);
    if (wins.some(w => w.stale || (w.ageMs != null && w.ageMs > 15 * 60_000))) continue;
    const readings = wins.map(w => typeof w.usedPct === 'number' ? 100-w.usedPct : null);
    if (readings.some(n => n === null)) continue;
    const remaining = readings.length ? Math.min(...readings) : p.remainingPct;
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining > 100) continue;
    if (remaining <= 10) { empty(p); continue; }
    candidates.push({agent:p.provider, plan:p.plan ? `${p.label || PLAN_NAMES[p.provider]} (${p.plan})` : PLAN_NAMES[p.provider], remaining});
  }
  candidates.sort((a,b) => b.remaining-a.remaining || a.agent.localeCompare(b.agent));
  if (candidates.length) return {agent:candidates[0].agent, plan:candidates[0].plan};
  // "Too little left" is said only when every plan that could start has a reading that shows it.
  const open = availability ? availability.filter(row => row.available).map(row => row.provider) : [...nearlyEmpty.keys()];
  if (!open.length || !open.every(agent => nearlyEmpty.has(agent))) return {agent:null, plan:null, why:'unknown'};
  return {agent:null, plan:null, why:'low', low:open.map(agent => nearlyEmpty.get(agent))};
}

/** Read local installation/login evidence; no paid call or quota probe. */
export async function namingAvailability(env=process.env) {
  const options={only:AGENTS,env,path:env.PATH,kimiMachines:[],probe:async()=>({ok:false,error:'Quota is not being checked.'})};
  if (env.HOME && env.HOME!==homedir()) options.home=env.HOME;
  const rows=await providerStatus(options);
  return rows.map(row=>({provider:row.provider,installed:row.binary.installed,signedIn:row.auth.present && row.state!=='expired',available:row.binary.installed && row.auth.present && row.state!=='expired'}));
}
