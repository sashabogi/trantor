export const SETUP_NAMES = {
  git: "Git", node: "Node", path: "Command path", trantor: "Trantor", herdr: "Agent terminals",
  claude: "Claude", codex: "Codex", kimi: "Kimi", projects: "Project copies",
  config: "Machine settings", enroll: "Project access", services: "Start with the computer", check: "Final check",
};
export type StepId = keyof typeof SETUP_NAMES;
export type Step = { id: StepId; state: string; reason?: string; next?: string };
export type AgentId = "claude" | "codex" | "kimi";
export const AGENT_NAMES = { claude: "Claude", codex: "Codex", kimi: "Kimi" };
export type Agent = { id: AgentId; installed: boolean | null; signedIn: boolean | null };
export type Flow = {
  device: string; name: string; projects: string[]; account?: string; label?: string; ssh?: string;
  phase: "invite" | "setup" | "agents" | "test" | "ready";
  busy: boolean; error?: string; command?: string; stopping?: boolean; expiresAt?: number; expired?: boolean; cancelling?: boolean; cancelled?: boolean;
  steps: Step[]; agents: Agent[]; testState?: string; commit?: string; branch?: string;
};
export type Choice = Pick<Flow, "device" | "name" | "projects" | "account">;
export type Report = { steps?: Row[] };
export type Row = {
  id?: string; state?: string; label?: string; ssh?: string; command?: string; expiresAt?: number;
  ok?: boolean; reason?: string; next?: string; detail?: string; script?: string;
  report?: Report; steps?: Row[]; agents?: { id: string; installed: boolean | null; signedIn: boolean | null }[];
  stopped?: boolean; commit?: string; branch?: string; transport?: "ended"; success?: boolean;
  // add-projects (#18436): one row per project, and the projects that failed on the last row.
  project?: string; at?: number; of?: number; failed?: string[];
};
export type Operation = "invite" | "setup" | "check" | "test";
export type Stream = (args: string[], row: (row: Row) => void) => { done: Promise<void>; cancel: () => Promise<void> };
export function stepId(value: string | undefined): value is StepId { return value !== undefined && Object.prototype.hasOwnProperty.call(SETUP_NAMES, value); }
export function agentId(value: string): value is AgentId { return value === "claude" || value === "codex" || value === "kimi"; }
export function readAgents(report: Report | undefined): Agent[] | undefined {
  const group = report?.steps?.find(row => row.id === "agents");
  return group?.agents?.flatMap(row => agentId(row.id) ? [{ id: row.id, installed: row.installed, signedIn: row.signedIn }] : []);
}
export function readyResult(row: Row): boolean {
  return row.ok === true && row.stopped === true && !!row.commit && /^[a-f0-9]{40,64}$/i.test(row.commit)
    && !!row.branch && !["main", "master", "refs/heads/main", "refs/heads/master"].includes(row.branch);
}
