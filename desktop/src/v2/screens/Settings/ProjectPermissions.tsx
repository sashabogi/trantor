import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../../ui/Button";
import { Section } from "../../ui/Section";
import { Seg } from "../../ui/Seg";
import type { Resolved } from "./autonomyModel";

const OPTIONS = [
  { value: "prompt", label: "Ask before acting" },
  { value: "bypass", label: "Act without asking" },
] as const;

// Keep the restart offer when the operator leaves Settings and comes back.
const pendingRestarts = new Set<string>();

export function ProjectPermissions({ project, value, busy, onWrite }: {
  project: string;
  value: Resolved["harness"];
  busy: boolean;
  onWrite: (dial: string, value: string) => Promise<boolean>;
}) {
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState(pendingRestarts.has(project));
  const [saving, setSaving] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choose = async (next: Resolved["harness"]) => {
    if (busy || saving || restarting || next === value) return;
    setSaving(true); setSaved(false);
    setError(null);
    try {
      const status = await invoke<string>("orchestrator_status", { project });
      if (!await onWrite("harness", next)) { setError("Permissions could not be saved. Choose the setting again to retry."); return; }
      setSaved(true);
      window.dispatchEvent(new Event("project-permissions-changed"));
      if (status && status !== "none" && status !== "unknown") {
        pendingRestarts.add(project);
        setPending(true);
      } else {
        pendingRestarts.delete(project);
        setPending(false);
      }
    } catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  };
  const restart = async () => {
    setRestarting(true);
    setError(null);
    try {
      await invoke<string>("handoff_now", { project, reason: "clicked" });
      pendingRestarts.delete(project);
      setPending(false);
    } catch (e) { setError(String(e)); }
    finally { setRestarting(false); }
  };
  return <Section title="Agent permissions" sub={project}>
    <div className="flex flex-col gap-3">
      <Seg label={`Agent permissions for ${project}`} value={value} onChange={choose}
        options={OPTIONS.map(o => ({ ...o, disabledReason: restarting ? "Restarting…" : busy || saving ? "Saving…" : undefined }))} />
      <p className="m-0 text-v2-body text-[var(--v2-text-2)]">
        {value === "prompt"
          ? "The orchestrator Claude session asks before it runs a command, edits a file or installs anything."
          : "The orchestrator Claude session runs commands, edits files and uses the network on its own, as you. Faster for projects you trust; a bad repository or a hidden instruction in a page can act on this Mac without stopping."}
      </p>
      {pending && <div className="flex items-center gap-2.5 rounded-lg border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-3 py-2.5">
        <span className="flex-1 text-v2-body">The orchestrator is running with the old setting. It takes the new one when it next starts.</span>
        <Button onClick={restart} disabledReason={restarting ? "Handing over the conversation" : busy || saving ? "Saving" : null}>
          {restarting ? "Restarting…" : "Restart it now"}
        </Button>
      </div>}
      {saved && <p role="status" className="m-0 text-v2-body text-[var(--v2-ok)]">Permissions saved for {project}.</p>}
      {error && <div role="alert" className="text-v2-body text-[var(--v2-bad)]">{error}</div>}
    </div>
  </Section>;
}
