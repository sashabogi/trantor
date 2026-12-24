// The agents an orchestrator runs outside Trantor (#18107): one Rust snapshot serves every
// project, polled here at the same 10 s cadence the snapshot refreshes. A "slow" answer means
// the Mac is busy, not that nothing is there: the last snapshot stands, like orchestrator states.
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { TOO_SLOW } from "../../../shared/tooSlow";
import { keepSame } from "../../../shared/keepSame";

export type DirectAgentsLevel = "block" | "warn" | "allow";

export type DirectAgent = {
  project: string;
  agent: string;
  pid: number;
  folder: string;
  started_ms: number | null;
};

export type DirectAgentsSnapshot = {
  agents: DirectAgent[];
  policies: Record<string, DirectAgentsLevel>;
};

let known: DirectAgentsSnapshot = { agents: [], policies: {} };

export async function directAgentsSnapshot(): Promise<DirectAgentsSnapshot> {
  try {
    const snap = await invoke<DirectAgentsSnapshot>("direct_agents");
    // A mocked or stale IPC answer is not a snapshot; the last known one stands.
    if (snap && Array.isArray(snap.agents) && snap.policies) {
      known = snap;
    }
  } catch (error) {
    if (error !== TOO_SLOW) known = { agents: [], policies: {} };
  }
  return known;
}

/** This project's direct agents and its resolved directAgents policy, refreshed on the 10 s beat. */
export function useDirectAgents(project: string) {
  const [agents, setAgents] = useState<DirectAgent[]>([]);
  const [policy, setPolicy] = useState<DirectAgentsLevel>("block");
  useEffect(() => {
    let alive = true;
    const pull = async () => {
      const snap = await directAgentsSnapshot();
      if (!alive) return;
      setAgents(prev => keepSame(prev, snap.agents.filter(a => a.project === project)));
      setPolicy(snap.policies[project] ?? "block");
    };
    void pull();
    const timer = setInterval(() => void pull(), 10_000);
    return () => { alive = false; clearInterval(timer); };
  }, [project]);
  return { agents, policy };
}
