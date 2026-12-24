// The directAgents dial (#18107): what an orchestrator may do with a coding agent it runs
// outside Trantor's seats — block, warn or allow, as a default and per project. The control
// writes the directAgents key of autonomy.json, which the CLI reads when it decides whether to
// stop the agent and the Workspace reads to style the agent's row. Missing means block.
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Section } from "../../ui/Section";
import { DialRow } from "./DialRow";
import { rowMatches } from "./sections";

export type DirectAgentsLevel = "block" | "warn" | "allow";

export type DirectAgentsPolicyState = {
  default: DirectAgentsLevel;
  projects: Record<string, DirectAgentsLevel>;
};

export type DirectAgentsPolicyApi = {
  get: () => Promise<DirectAgentsPolicyState>;
  set: (project: string | null, level: DirectAgentsLevel) => Promise<DirectAgentsPolicyState>;
};

// SAFETY: both commands answer {"default": level, "projects": {project: level}}; the component
// re-falls-back field by field, so a stale or mocked answer degrades to block, never a crash.
const parsePolicy = (raw: string): DirectAgentsPolicyState => JSON.parse(raw) as DirectAgentsPolicyState;

export const directAgentsPolicyApi: DirectAgentsPolicyApi = {
  get: async () => parsePolicy(await invoke<string>("direct_agents_policy_get")),
  set: async (project, level) => parsePolicy(await invoke<string>("direct_agents_policy_set", { project, level })),
};

const LEVELS = [
  { value: "block", label: "Block", title: "The CLI stops a coding agent the orchestrator starts outside Trantor's seats" },
  { value: "warn", label: "Warn", title: "The agent runs; the Workspace marks the row and the CLI says so" },
  { value: "allow", label: "Allow", title: "The agent runs; the Workspace lists it quietly" },
] as const;

export type DirectAgentsPolicyProps = {
  project: string;
  /** null edits the default on every project; a project name edits its override */
  target: string | null;
  query: string;
  api?: DirectAgentsPolicyApi;
};

export function DirectAgentsPolicy({ project, target, query, api = directAgentsPolicyApi }: DirectAgentsPolicyProps) {
  const [policy, setPolicy] = useState<DirectAgentsPolicyState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const currentTarget = useRef(target);
  currentTarget.current = target;

  useEffect(() => {
    let alive = true;
    setPolicy(null);
    setError(null);
    setSaved(false);
    api.get()
      .then(p => { if (alive) setPolicy(p); })
      .catch(e => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [api]);

  if (!rowMatches(query, "direct agents", "outside trantor", "block", "warn", "allow")) return null;

  // A stale or mocked IPC answer may miss fields; block stands for whatever is absent.
  const projects = policy?.projects ?? {};
  const overridden = !!target && target in projects;
  const value = (target ? projects[target] ?? policy?.default : policy?.default) ?? "block";
  const changed = target ? overridden : (policy?.default ?? "block") !== "block";
  const provenance = target
    ? overridden
      ? `now from: autonomy.json · override for ${target}`
      : "now from: autonomy.json · inherited from your defaults"
    : "now from: autonomy.json · your default on every project";

  const isLevel = (v: string): v is DirectAgentsLevel => v === "block" || v === "warn" || v === "allow";
  const pick = (level: string) => {
    if (!policy || !isLevel(level) || level === value) return;
    setSaving(true);
    setSaved(false);
    setError(null);
    api.set(target, level)
      .then(next => {
        if (currentTarget.current === target) { setPolicy(next); setSaved(true); }
      })
      .catch(e => { if (currentTarget.current === target) setError(String(e)); })
      .finally(() => setSaving(false));
  };

  return (
    <Section title="Direct agents" flush
      sub="An orchestrator sometimes starts a coding agent by hand, outside Trantor's seats. Choose what happens with it.">
      {error && <div role="alert" className="px-[14px] pt-3 text-v2-base text-[var(--v2-bad)]">{error}</div>}
      {!policy && !error && <div className="px-[14px] py-3 text-v2-body text-[var(--v2-muted)]">reading the direct agents setting…</div>}
      {policy && (
        <DialRow
          label={target ? `Direct agents: ${project}` : "Direct agents: every project"}
          why="Block stops the agent before it starts; warn lets it run while marking it in the Workspace; allow runs it quietly."
          choices={LEVELS} value={value} changed={changed} busy={saving} provenance={provenance}
          onPick={pick} />
      )}
      {saved && !saving && <p role="status" className="m-0 px-3 py-2 text-v2-body text-[var(--v2-ok)]">Direct agents setting saved.</p>}
    </Section>
  );
}
