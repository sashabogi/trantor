// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: capacity is external JSON; only numeric quota readings can select a plan.
import { providerBudgetState } from '../capacity.mjs';
import { homedir } from 'node:os';
import { providerStatus } from '../providers.mjs';
import { signedGet } from '../../hooks/lib/api.mjs';
export const PLAN_NAMES = { codex: 'ChatGPT plan (Codex)', claude: 'Claude plan (Claude Code)', kimi: 'Kimi Code plan' };
const AGENTS = Object.keys(PLAN_NAMES);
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
  const candidates = [], nearlyEmpty = new Set();
  for (const p of capacity.budgets?.providers || []) {
    if (!AGENTS.includes(p.provider) || !allowed(p.provider) || p.stale || p.ageMs == null || p.ageMs > 15 * 60_000) continue;
    const budget = providerBudgetState(p);
    if (budget.state === 'out_of_quota' || (budget.usable && budget.low)) { nearlyEmpty.add(p.provider); continue; }
    if (!budget.usable) continue;
    const wins = (p.windows || []).filter(w => !w.scoped);
    if (wins.some(w => w.stale || (w.ageMs != null && w.ageMs > 15 * 60_000))) continue;
    const readings = wins.map(w => typeof w.usedPct === 'number' ? 100-w.usedPct : null);
    if (readings.some(n => n === null)) continue;
    const remaining = readings.length ? Math.min(...readings) : p.remainingPct;
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining > 100) continue;
    if (remaining <= 10) { nearlyEmpty.add(p.provider); continue; }
    candidates.push({agent:p.provider, plan:p.plan ? `${p.label || PLAN_NAMES[p.provider]} (${p.plan})` : PLAN_NAMES[p.provider], remaining});
  }
  candidates.sort((a,b) => b.remaining-a.remaining || a.agent.localeCompare(b.agent));
  if (candidates.length) return {agent:candidates[0].agent, plan:candidates[0].plan};
  // "Too little left" is said only when every plan that could start has a reading that shows it.
  const open = availability ? availability.filter(row => row.available).map(row => row.provider) : [...nearlyEmpty];
  return {agent:null, plan:null, why:open.length && open.every(agent => nearlyEmpty.has(agent)) ? 'low' : 'unknown'};
}

/** Read local installation/login evidence; no paid call or quota probe. */
export async function namingAvailability(env=process.env) {
  const options={only:AGENTS,env,path:env.PATH,kimiMachines:[],probe:async()=>({ok:false,error:'Quota is not being checked.'})};
  if (env.HOME && env.HOME!==homedir()) options.home=env.HOME;
  const rows=await providerStatus(options);
  return rows.map(row=>({provider:row.provider,installed:row.binary.installed,signedIn:row.auth.present && row.state!=='expired',available:row.binary.installed && row.auth.present && row.state!=='expired'}));
}
