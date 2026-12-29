import { invoke } from "@tauri-apps/api/core";
import { reportIfTrantorCliCompatibilityError } from "../../shared/api/trantorCliCompatibility";
import type { AgentSettingsStatus, AgentStatus } from "../settings/agents/agentSettings";

export type SeatWhy = { state: string; why: string; advice: string };
type CrewResult = { ok: boolean; action: string; seat: string; to?: string; reason?: string; fallbackReason?: string };
type CrewAction = "up" | "down" | "swap";
export type Balance = { provider: string; ok: boolean; remaining?: number; remainingPct?: number; currency?: string; error?: string; resetTime?: string | number; windows?: { name?: string; usedPct: number | null; resetsAt?: string | number | null; locked?: string | null; scoped?: boolean }[] };
export type CrewCatalog = { agents: AgentStatus[]; balances: Balance[] };
export type CliRunner = (project: string, args: string[]) => Promise<string>;
const runCliJson: CliRunner = async (project, args) => {
  try {
    return await invoke<string>("workspace_cli", { project, args });
  } catch (error) {
    reportIfTrantorCliCompatibilityError(error instanceof Error ? error.message : String(error));
    throw error;
  }
};

// SAFETY: these are the installed CLI's JSON response contracts; malformed JSON rejects the call.
const decode = <T,>(raw: string): T => JSON.parse(raw) as T;
function createCrewApi(run: CliRunner = runCliJson) {
  return {
    async catalog(project: string): Promise<CrewCatalog> {
      const [settings, balances] = await Promise.all([
        run(project, ["agent-settings", "status", "--json"]),
        run(project, ["balances", "--json"]),
      ]);
      return { agents: decode<AgentSettingsStatus>(settings).agents, balances: decode<{ balances: Balance[] }>(balances).balances };
    },
    async why(project: string, seat: string) {
      return decode<SeatWhy>(await run(project, ["seat-why", seat, "--json"]));
    },
    async action(project: string, action: CrewAction, seat: string, replacement?: string, machine?: string, difficulty?: string) {
      if (!seat || (action === "swap" && !replacement)) throw new Error("A seat and swap destination are required");
      const args = action === "swap" ? [action, seat, replacement!, "--json"] : [action, seat, "--json"];
      if (machine && action === "up") args.push("--machine", machine);
      if (difficulty && action === "up") args.push("--difficulty", difficulty);
      return decode<CrewResult>(await run(project, args));
    },
  };
}
export type CrewApi = ReturnType<typeof createCrewApi>;
export const crewApi = createCrewApi();
export function startFailureReason(seat: string, reason: string | undefined, why?: SeatWhy | null) {
  if (why?.state === "dead-auth") {
    return seat === "kimi" ? "kimi isn't signed in: run kimi login" : `${seat} isn't signed in: check its provider login`;
  }
  if (why?.state === "dead-quota") return `${seat} has no usable provider quota: swap it or restore its quota`;
  if (/crew incomplete|failed; see stderr/i.test(reason ?? "") && ["no-runner", "stopped", "dead-crash"].includes(why?.state ?? "")) {
    return `${seat} did not start: no runner is running; see app-trace.log for the command and error`;
  }
  return reason?.trim() || `${seat} did not start and the CLI gave no reason`;
}
function balanceFor(agent: AgentStatus, balances: Balance[]) {
  const provider = agent.id === "gemini" && agent.cli === "agy" ? "agy" : agent.launch.split(":")[1]?.split("/")[0] ?? agent.id;
  return balances.find(b => b.provider === provider || (provider === "zai-coding-plan" && b.provider === "zai"));
}
export function availableAgent(agent: AgentStatus, balances: Balance[]) {
  const b = balanceFor(agent, balances);
  if (agent.id === "gemini" && agent.cli === "agy" && (!b?.ok || b.windows?.length !== 2 || b.windows.some(w => w.usedPct == null))) return false;
  return agent.installed && agent.enabled && (!b || (b.ok && (b.remainingPct == null || b.remainingPct > 0) && (b.remaining == null || b.remaining > 0) && !b.windows?.some(w => !w.scoped && ((w.usedPct ?? -1) >= 100 || w.locked))));
}

export function agentUsageLine(agent: AgentStatus, balances: Balance[]): string | undefined {
  if (agent.id !== "gemini" || agent.cli !== "agy") return undefined;
  const reason = agentDisabledReason(agent, balances);
  if (reason) return reason;
  return balanceFor(agent, balances)?.windows?.map(w => `${w.name || "window"} ${w.usedPct == null ? "quota unknown" : `${Math.round(w.usedPct)}% used`}`).join(" · ");
}

export function agentDisabledReason(agent: AgentStatus, balances: Balance[]): string | null {
  if (!agent.installed) return "Agent CLI is not installed";
  if (!agent.enabled) return "Agent is disabled in Settings";
  if (availableAgent(agent, balances)) return null;
  const balance = balanceFor(agent, balances);
  if (agent.id === "gemini" && agent.cli === "agy" && (!balance || (balance.ok && (!balance.windows?.length || balance.windows.some(w => w.usedPct == null))))) return "Gemini quota unknown";
  const resets = balance?.windows?.filter(w => !w.scoped && ((w.usedPct ?? -1) >= 100 || w.locked)).map(w => w.resetsAt) ?? [];
  if (balance?.resetTime) resets.push(balance.resetTime);
  const knownResets = agent.id === "gemini" && resets.some(value => value == null) ? [] : resets;
  const times = knownResets.flatMap(value => {
    if (value == null) return [];
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: CLI balance reset values are ISO strings or epoch seconds/milliseconds; normalize at this boundary.
    const time = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
    return Number.isFinite(time) ? [time] : [];
  });
  const reset = times.length ? ` · resets ${new Date(Math.max(...times)).toLocaleString()}` : "";
  return `${balance?.error || "No usable provider quota"}${reset}`;
}
