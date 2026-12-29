// Crew controls for the 2.0 Workspace: the classic crew CLI bridge, start, stop and swap (#13987).
import { machineApi, type Machine } from "../../../features/machines/api";
import { defaultSeatMachine, fallbackSentence, type DefaultSeatMachine } from "../../../features/machines/seatMachine";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { agentDisabledReason, agentUsageLine, availableAgent, crewApi, startFailureReason, type CrewApi, type CrewCatalog } from "../../../features/workspace/crewControlApi";
import { useCrewPreferences } from "./crewPreferences";
import type { AgentStatus } from "../../../features/settings/agents/agentSettings";

/** `quiet`: a muted line that stays until dismissed (no red, no auto-clear). */
type Notice = { text: string; failed: boolean; quiet?: boolean; retry?: () => Promise<void> } | null;

export type Crew = {
  /** Agents that are installed, enabled and have quota: what Add seat and Swap can offer. */
  available: AgentStatus[];
  choices?: (AgentStatus & { disabledReason: string | null; usageLine?: string })[];
  controlsVisible?: boolean;
  /** Where a seat starts when no machine is named: the CLI's setting, or a choice an older app kept. */
  defaultMachine?: () => Promise<DefaultSeatMachine>;
  unavailableReason?: (exclude?: string) => string;
  notice: Notice;
  busy: boolean;
  /** Without `machine` the CLI picks the default machine; "here" always means this one. */
  start: (seat: string, machine?: string, difficulty?: string) => Promise<void>;
  placements?: () => Promise<{ machines: Machine[]; local: string }>;
  stop: (seat: string) => Promise<void>;
  stopHelper: (pane: string) => Promise<void>;
  swap: (seat: string, replacement: string) => Promise<void>;
  dismiss: () => void;
};

export function unavailableAgentReason(catalog: CrewCatalog | null, exclude?: string): string {
  if (!catalog) return "Reading installed agents";
  const agents = catalog.agents.filter(a => a.id !== exclude);
  if (!agents.length) return exclude ? "No other agents are configured" : "No agents are configured";
  const installed = agents.filter(a => a.installed);
  if (!installed.length) return "No agent CLI is installed. Open Settings > Accounts to set one up.";
  const enabled = installed.filter(a => a.enabled);
  if (!enabled.length) return "Installed agents are disabled. Enable one in Settings > Agents.";
  return "Enabled agents have no usable quota. Check their plans in Settings > Accounts.";
}

/** The reason a stop failed, without the CLI's "— stop incomplete:" lead. */
export function stopFailureReason(reason: string | undefined): string {
  const text = (reason ?? "").replace(/^\s*—\s*stop incomplete:\s*/, "").trim();
  return text ? `not stopped: ${text}` : "not stopped, and the CLI gave no reason";
}

/** #14843: a seat action leaves a line in app-trace.log, so a field report can tell a menu click that
 *  never reached the CLI from a CLI that ran and said the wrong thing. */
function traceSeatAction(line: string) {
  void invoke("app_log", { line: `seat-action ${line}` }).catch(() => {});
}

export function useCrew(project: string, onChanged: () => void, api: CrewApi = crewApi): Crew {
  const preferences = useCrewPreferences();
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CrewCatalog | null>(null);
  // #13987 drill: the screen is not remounted on a project switch, so a notice is owned by the project that raised it.
  const [owned, setOwned] = useState<{ project: string; notice: Notice }>({ project, notice: null });
  const notice = owned.project === project ? owned.notice : null;
  const setNotice = useCallback((n: Notice) => setOwned({ project, notice: n }), [project]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    setCatalog(null);
    setCatalogError(null);
    api.catalog(project).then(c => { if (alive) setCatalog(c); })
      .catch(e => { if (alive) { const text = `Seat catalog unavailable for ${project}: ${e instanceof Error ? e.message : String(e)}`; setCatalogError(text); setNotice({ text, failed: false, quiet: true }); } });
    return () => { alive = false; };
  }, [api, project, setNotice]);
  useEffect(() => {
    if (!notice || notice.failed || notice.quiet) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice, setNotice]);

  // #14843: a stop says "stopped", and its failure is the CLI's own reason (seat-why describes why a
  // seat fails to START, so it would mislabel a stop that could not reach the machine running it).
  const run = useCallback(async (seat: string, verb: string, go: () => Promise<{ ok: boolean; seat?: string; reason?: string; fallbackReason?: string }>, stopping = false) => {
    const retry = () => run(seat, verb, go, stopping);
    setBusy(true);
    setNotice({ text: `${seat} · ${verb}…`, failed: false });
    traceSeatAction(`${project} ${seat} ${verb}`);
    try {
      const r = await go();
      traceSeatAction(`${project} ${seat} ${verb} ${r.ok ? "ok" : `failed: ${r.reason ?? "no reason"}`}`);
      if (r.ok && r.fallbackReason) setNotice({ text: fallbackSentence(r.seat || seat, r.fallbackReason), failed: false, quiet: true });
      else if (r.ok) setNotice({ text: `${seat} · ${stopping ? "stopped" : "done"}${r.reason ? ` · ${r.reason}` : ""}`, failed: false });
      else if (stopping) setNotice({ text: `${seat} · ${stopFailureReason(r.reason)}`, failed: true, retry });
      else {
        const why = await api.why(project, seat).catch(() => null);
        const explanation = startFailureReason(seat, r.reason, why);
        const refusal = r.reason?.trim();
        setNotice({ text: `${seat} · ${explanation}${refusal && refusal !== explanation ? ` · ${refusal}` : ""}`, failed: true, retry });
      }
    } catch (e) {
      traceSeatAction(`${project} ${seat} ${verb} threw: ${String(e)}`);
      setNotice({ text: `${seat} · ${String(e)}`, failed: true, retry });
    } finally {
      setBusy(false);
      onChanged();
    }
  }, [api, project, onChanged, setNotice]);

  const launchOf = (seat: string) => catalog?.agents.find(a => a.id === seat)?.launch ?? seat;
  return {
    controlsVisible: preferences.visible,
    defaultMachine: () => defaultSeatMachine(project, preferences.machine),
    choices: catalog?.agents.map(a => ({ ...a, disabledReason: agentDisabledReason(a, catalog.balances), usageLine: agentUsageLine(a, catalog.balances) })),
    available: catalog ? catalog.agents.filter(a => availableAgent(a, catalog.balances)) : [],
    unavailableReason: exclude => catalogError ?? unavailableAgentReason(catalog, exclude),
    notice, busy,
    placements: () => machineApi.placements(project),
    start: (seat, machine, difficulty) => run(seat, "starting", () => api.action(project, "up", launchOf(seat), undefined, machine, difficulty)),
    stop: seat => run(seat, "stopping", () => api.action(project, "down", seat), true),
    stopHelper: pane => run(pane, "stopping", async () => {
      await invoke<string>("workspace_cli", { project, args: ["helper", "stop", pane, "--json"] });
      return { ok: true };
    }),
    swap: (seat, replacement) => run(seat, "swapping", () => api.action(project, "swap", seat, launchOf(replacement))),
    dismiss: () => setNotice(null),
  };
}
