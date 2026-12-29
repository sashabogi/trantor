import catalog from "../../../../../configs/model-catalog.json";
import type { AgentStatus } from "../../settings/agents/agentSettings";
import type { ProviderStatus } from "../../settings/providers/providerStatus";
import type { SwitchCapacityProvider, SwitchCapacityReport } from "../../../shared/api/capacity";
import { epochMs, untilLong } from "../../fleet/balanceChips";
import type { SwitchSettings } from "./state";

export type SwitchChoice = { value: string; label: string; description: string; disabledReason?: string; model: string };
export type SwitchInventory = {
  agents: AgentStatus[]; providers: ProviderStatus[]; machines: string[];
  capacity: SwitchCapacityReport | null; checkedAt: number; error: string;
};
const NATIVE = new Set(["claude", "codex", "kimi", "gemini"]);
const ADAPTERS = new Set(["claude", "codex", "kimi", "glm", "deepseek"]);
export const SWITCH_FRESH_MS = 10 * 60_000;
const aliases = new Map([["gemini", "agy"], ["claude", "anthropic"], ["kimi", "kimi-code"], ["glm", "zai-coding-plan"]]);
const budgetAliases = new Map([["anthropic", "claude"], ["openai", "codex"], ["glm", "zai"], ["zai-coding-plan", "zai"], ["kimi-code", "kimi"]]);
const canonicalBudget = (provider: string) => budgetAliases.get(provider) ?? provider;
export function modelProvider(agent: AgentStatus): string {
  return aliases.get(agent.id) ?? agent.launch.split(":")[1]?.split("/")[0] ?? agent.id;
}
export function modelsForAgent(agent: AgentStatus): { value: string; label: string }[] {
  if (agent.id === "gemini") return [{ value: "", label: "Agent default" }];
  const prefix = `${modelProvider(agent)}/`;
  const models = Object.keys(catalog.models).filter(id => id.startsWith(prefix)).map(id => ({
    value: NATIVE.has(agent.id) ? id.slice(prefix.length) : id,
    label: id,
  }));
  if (NATIVE.has(agent.id)) return [{ value: "", label: "Agent default" }, ...models.filter(m => m.value !== "default")];
  return models;
}
export function selectedModel(agent: AgentStatus, settings: SwitchSettings): string | null {
  const saved = settings.models[agent.id] ?? "";
  const models = modelsForAgent(agent);
  if (models.some(m => m.value === saved)) return saved;
  const prefix = `${modelProvider(agent)}/`;
  const entry = Object.entries(catalog.models).find(([id, spec]) => id.startsWith(prefix)
    && (id === saved || ("aliases" in spec && spec.aliases.includes(saved))));
  if (entry) return NATIVE.has(agent.id) ? entry[0].slice(prefix.length) : entry[0];
  return null;
}
function resetLabel(at: number | null | undefined, now: number): string {
  const left = untilLong(at, now);
  return left ? ` · resets in ${left}` : "";
}
function budgetState(row: SwitchCapacityProvider | undefined, reportTs: number, now: number) {
  if (!row || row.ageMs == null || row.ageMs + Math.max(0, now - reportTs) > SWITCH_FRESH_MS) return { label: "Availability unknown · refresh capacity" };
  if (row.via === "KIMI_API_KEY" && canonicalBudget(row.provider) === "kimi") return { label: "Kimi login required", reason: "Run kimi login on this host" };
  if (row.error && /401|403|invalid.grant|unauthorized|rejected|expired|signed.out|not.logged.in|no.token/i.test(row.error)) return { label: row.error, reason: row.error };
  if (!row.ok) {
    const reason = row.error && /429|quota|exhausted|insufficient|limit reached/i.test(row.error) ? row.error : undefined;
    return { label: reason ?? "Availability unknown · provider check failed", reason };
  }
  const windows = (row.windows ?? []).filter(w => !w.scoped);
  if (windows.length) {
    const fresh = windows.filter(w => !w.stale && (w.ageMs ?? 0) + Math.max(0, now - reportTs) <= SWITCH_FRESH_MS
      && ((epochMs(w.resetsAt) ?? Infinity) > now));
    const hit = fresh.find(w => w.locked || (w.usedPct ?? 0) >= 100);
    if (hit) {
      const reason = `${hit.name} quota exhausted${resetLabel(hit.resetsAt, now)}`;
      return { label: reason, reason };
    }
    if (fresh.length !== windows.length || fresh.some(w => w.usedPct == null)) return { label: "Availability unknown · refresh capacity" };
    return { label: fresh.map(w => `${w.name} ${Math.round(100 - (w.usedPct ?? 0))}% left${resetLabel(w.resetsAt, now)}`).join(" · ") };
  }
  if (row.remainingPct != null) {
    if ((epochMs(row.resetTime) ?? Infinity) <= now) return { label: "Availability unknown · quota reset; refresh capacity" };
    const label = `${Math.round(row.remainingPct)}% left${row.low ? " · low" : ""}${resetLabel(row.resetTime, now)}`;
    return { label, reason: row.remainingPct <= 0 ? `Quota exhausted${resetLabel(row.resetTime, now)}` : undefined };
  }
  if (row.unlimited) return { label: "Unlimited" };
  if (row.remaining != null) {
    const label = `${row.currency ? `${row.currency} ` : ""}${row.remaining.toFixed(2)} left${row.currency ? "" : " · currency unknown"}${row.low ? " · low" : ""}`;
    return { label, reason: row.remaining <= 0 ? "Prepaid balance exhausted" : undefined };
  }
  return { label: "Availability unknown · no quota reading" };
}
export function switchChoices(inventory: SwitchInventory, settings: SwitchSettings, now = Date.now()): SwitchChoice[] {
  const machines = new Set(inventory.machines.map(name => name.toLowerCase()));
  return inventory.agents.map(agent => {
    const provider = canonicalBudget(modelProvider(agent));
    const local = now - inventory.checkedAt <= SWITCH_FRESH_MS ? inventory.providers.find(p => canonicalBudget(p.provider) === provider) : undefined;
    const budget = inventory.capacity?.budgets.providers.filter(p => machines.has(p.machine.toLowerCase()) && canonicalBudget(p.provider) === provider)
      .sort((a, b) => (a.ageMs ?? Infinity) - (b.ageMs ?? Infinity))[0];
    const capacity = budgetState(budget, inventory.capacity?.ts ?? now, now);
    const authReason = local && ["not_installed", "not_logged_in", "expired", "over_quota"].includes(local.state) ? local.reason
      : local?.auth.artifact && !local.auth.present ? local.reason : undefined;
    const model = selectedModel(agent, settings);
    const disabledReason = !agent.enabled ? "Disabled in Settings › Agents"
      : !agent.installed ? `Install ${agent.cli} on this host`
        : authReason ?? capacity.reason
          ?? (!ADAPTERS.has(agent.id) ? `${agent.label} has no orchestrator launch adapter in this version` : undefined)
          ?? (model === null ? `Choose a catalog model for ${agent.label} in Settings › Chat` : undefined);
    const availability = authReason ?? capacity.reason ?? capacity.label;
    return { value: agent.id, label: agent.label, model: model ?? "", disabledReason,
      description: `${model === null ? "Choose model" : model || "Agent default"} · ${availability}${inventory.machines.length ? ` · ${inventory.machines[0]}` : " · host unknown"}` };
  });
}
