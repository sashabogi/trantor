// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: capacity is external JSON; only numeric quota readings can select a plan.
import { providerBudgetState } from '../capacity.mjs';
import { signedGet } from '../../hooks/lib/api.mjs';
export const PLAN_NAMES = { codex: 'ChatGPT plan (Codex)', claude: 'Claude plan (Claude Code)', kimi: 'Kimi Code plan' };
const AGENTS = Object.keys(PLAN_NAMES);
/** Same live ledger and low-budget rules as trantor capacity; never guess on stale data. */
export async function chooseNamer({ settings = {}, withAgent, project, env = process.env, capacity, get = signedGet } = {}) {
  const requested = withAgent ?? settings.namer ?? settings.names;
  if (AGENTS.includes(requested)) return { agent:requested, plan:PLAN_NAMES[requested] };
  if (requested !== 'auto') return { agent:null, plan:null };
  if (!capacity) {
    try { const response = await get(`/capacity?project=${encodeURIComponent(project || env.RELAY_PROJECT || '')}`, { timeoutMs:5000, project }); if (response.ok) capacity = response.json; } catch {}
  }
  if (!capacity || capacity.localOnly) return { agent:null, plan:null };
  const candidates = [];
  for (const p of capacity.budgets?.providers || []) {
    if (!AGENTS.includes(p.provider) || p.stale || p.ageMs == null || p.ageMs > 15 * 60_000) continue;
    const budget = providerBudgetState(p);
    if (!budget.usable || budget.low) continue;
    const wins = (p.windows || []).filter(w => !w.scoped);
    if (wins.some(w => w.stale || (w.ageMs != null && w.ageMs > 15 * 60_000))) continue;
    const readings = wins.map(w => typeof w.usedPct === 'number' ? 100-w.usedPct : null);
    if (readings.some(n => n === null)) continue;
    const remaining = readings.length ? Math.min(...readings) : p.remainingPct;
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining <= 10 || remaining > 100) continue;
    candidates.push({agent:p.provider, plan:p.plan ? `${p.label || PLAN_NAMES[p.provider]} (${p.plan})` : PLAN_NAMES[p.provider], remaining});
  }
  candidates.sort((a,b) => b.remaining-a.remaining || a.agent.localeCompare(b.agent));
  return candidates.length ? {agent:candidates[0].agent, plan:candidates[0].plan} : {agent:null,plan:null};
}
