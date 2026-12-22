// The model dial's value (#11657). Claude Code reads a project's model from its own
// .claude/settings.local.json over the user file, so a project's picker shows THAT project's
// effective model, never the user file's value alone. The Rust side (project_model.rs) resolves
// local over global; this picks between what the session said, what we sent, and that setting.
import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import type { Provenance } from "./Composer";
import { useEffect, useState } from "react";
import { HubClient, hubForProject } from "../../shared/api/client";
import type { ChatBinding } from "./composerDraft";

type InvokeFn = <T>(cmd: string, args?: InvokeArgs) => Promise<T>;

export type ConfiguredModel = { model: string; source: "local" | "global" } | null;

export const projectModelApi = {
  get: async (project: string, invokeFn: InvokeFn = invoke): Promise<ConfiguredModel> => {
    try {
      // SAFETY: project_model_get serialises {model, source} itself (settings.rs); anything else
      // parses to a value the checks below reject.
      const row = JSON.parse(await invokeFn<string>("project_model_get", { project })) as { model?: string | null; source?: string | null };
      if (!row.model || String(row.model) !== row.model) return null;
      return { model: row.model, source: row.source === "local" ? "local" : "global" };
    } catch { return null; }
  },
};

export type DialModel = { model: string; source: Provenance };

type ModelPresence = Pick<HubClient, "peers" | "streamEvents">;
const connectModelPresence = async (project: string): Promise<ModelPresence | null> => {
  const base = await hubForProject(project);
  return /^https?:\/\/\S+$/.test(base) ? new HubClient(base) : null;
};

// PostModelSwitch updates the live peer before another assistant message reaches the transcript.
export function useLiveSessionModel(binding: ChatBinding | null | undefined, target: string | null,
  connect: (project: string) => Promise<ModelPresence | null> = connectModelPresence) {
  const [reported, setReported] = useState<{ target: string; model: string } | null>(null);
  const project = binding?.project;
  const peer = binding ? `${binding.seat === "orchestrator" ? binding.machine : binding.seat}:${binding.project}` : null;
  useEffect(() => {
    if (!project || !peer || !target?.startsWith("chat:")) return;
    let alive = true;
    let off: (() => void) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let revision = 0;
    void connect(project).then(client => {
      if (!alive || !client) return;
      const read = async () => {
        const version = ++revision;
        try {
          const peers = await client.peers();
          if (!alive || version !== revision) return;
          const rows = peers.filter(row => row.session === peer && row.online !== false);
          setReported({ target, model: rows.length === 1 ? rows[0].model ?? "" : "" });
        } catch { /* A failed refresh cannot replace the last live report. */ }
      };
      void read();
      off = client.streamEvents(event => { if (event.type?.startsWith("presence")) void read(); });
      timer = setInterval(() => void read(), 2_000);
    }).catch(() => {});
    return () => { alive = false; off?.(); clearInterval(timer); };
  }, [project, peer, target, connect]);
  return target && reported?.target === target ? reported.model : "";
}

/** Live session reports lead; without one, use the pending pick, transcript, then launch setting. */
export function dialModel(
  pending: string,
  reported: string,
  reportedSource: Provenance,
  configured: ConfiguredModel,
  liveModel = "",
): DialModel {
  if (liveModel) return { model: liveModel, source: "reported" };
  if (pending) return { model: pending, source: "dispatched" };
  if (reported) return { model: reported, source: reportedSource };
  if (configured) return { model: configured.model, source: "configured" };
  return { model: "", source: reportedSource };
}
