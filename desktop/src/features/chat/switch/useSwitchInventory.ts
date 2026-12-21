import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { HubClient } from "../../../shared/api/client";
import { agentSettingsApi } from "../../settings/agents/agentSettings";
import { providerStatus } from "../../settings/providers/providerStatus";
import type { SwitchInventory } from "./choices";

export function useSwitchInventory(project: string, enabled = true) {
  const [state, setState] = useState<{ project: string; inventory: SwitchInventory } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    let alive = true, pending = false;
    const read = async () => {
      if (pending) return;
      pending = true;
      const [roster, providers, machines, capacity] = await Promise.allSettled([
        agentSettingsApi.status(), providerStatus(), invoke<string[]>("own_machine_names"),
        invoke<string>("hub_for_project", { project }).then(base => new HubClient(base).capacity()),
      ]);
      pending = false;
      if (!alive) return;
      if (roster.status === "rejected") { setError(`Cannot read configured agents: ${String(roster.reason)}`); setState(null); return; }
      const failures = [providers, machines, capacity].flatMap(result => result.status === "rejected" ? [String(result.reason)] : []);
      if (providers.status === "fulfilled" && !providers.value.available) failures.push(providers.value.reason);
      const inventory: SwitchInventory = {
        agents: roster.value.agents,
        providers: providers.status === "fulfilled" && providers.value.available ? providers.value.providers : [],
        machines: machines.status === "fulfilled" ? machines.value : [],
        capacity: capacity.status === "fulfilled" ? capacity.value : null,
        checkedAt: Date.now(), error: failures.join(" · "),
      };
      setState({ project, inventory }); setError(inventory.error);
    };
    void read();
    const timer = setInterval(() => { void read(); }, 60_000);
    const refresh = () => { void read(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("switch-settings-changed", refresh);
    return () => { alive = false; clearInterval(timer); window.removeEventListener("focus", refresh); window.removeEventListener("switch-settings-changed", refresh); };
  }, [project, enabled]);
  return { inventory: enabled && state?.project === project ? state.inventory : null, error };
}
