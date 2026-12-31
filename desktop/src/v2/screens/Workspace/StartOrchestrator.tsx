import { useSwitchRuns } from "../../../features/chat/switch/state";
import { OutsideSession } from "../../../features/chat/OpenRefused";
import { useWorkspaceProvider } from "./liveProvider";
import { Icon as UIIcon } from "../../ui/Icon";
// #14271: the chat panel's empty state when no orchestrator runs: one primary button on the shared wake.
import { useEffect, useState } from "react";
import { Play } from "lucide-react";
import { CheckoutRecovery } from "../../ui/CheckoutRecovery";
import type { Navigate, WakeApi } from "../../routes";
import { Button } from "../../ui/Button";
import { wakeInFlight, wakeStatusLine } from "../Projects/wakeModel";
import { OpenWakeTerminal } from "../Projects/WakeStatus";

const APPEAR_MS = 20_000;
const TONE = { muted: "text-[var(--v2-muted)]", ok: "text-[var(--v2-ok)]", danger: "text-[var(--v2-bad)]" } as const;

export function StartOrchestrator({ project, wake, onNavigate, compact = false }: { project: string; wake: WakeApi; onNavigate: Navigate; compact?: boolean }) {
  const { switching } = useSwitchRuns(project, true);
  const provider = useWorkspaceProvider();
  const state = wake.wakes.get(project);
  const flying = wakeInFlight(state);
  const line = flying ? { text: "Starting…", tone: "muted" as const } : wakeStatusLine(state);
  const opened = state?.phase === "outcome" && (state.kind === "sent" || state.kind === "woken");
  const [waited, setWaited] = useState(false);
  // #17722: the session takes a moment to appear after it opened, and a second Start button in that
  // gap reads as a failed start. The button returns if it never appears.
  useEffect(() => {
    setWaited(false);
    if (!opened) return;
    const timer = setTimeout(() => setWaited(true), APPEAR_MS);
    return () => clearTimeout(timer);
  }, [opened, state]);
  if (switching || provider || state?.phase === "trust") return null;
  if (opened && !waited) return <p role="status" className="m-0 text-v2-body text-[var(--v2-muted)]">The orchestrator is open. Loading its chat…</p>;
  if (state?.phase === "outcome" && state.kind === "blocked") return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-v2-body text-[var(--v2-bad)]">
      <span>{line?.text}</span><OpenWakeTerminal project={project} onNavigate={onNavigate} />
    </div>
  );
  if (state?.phase === "outcome" && state.kind === "outside" && state.bringIn) return (
    <div className="rounded-lg border border-dashed border-[var(--v2-edge-2)]">
      <OutsideSession text={state.text} problem={state.problem} onBringIn={() => wake.bringIn(project)} />
    </div>
  );
  return (
    <div className={compact
      ? "flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-[var(--v2-edge-2)] px-3 py-2"
      : "flex flex-col items-start gap-2.5 rounded-lg border border-dashed border-[var(--v2-edge-2)] px-4 py-3.5"}>
      <p className="m-0 text-v2-base text-[var(--v2-muted)]">No orchestrator is running for this project.</p>
      <Button variant="primary" size={compact ? "sm" : undefined} icon={<UIIcon icon={Play} size={14} aria-hidden />} onClick={() => wake.start(project)}
        disabledReason={flying ? "The orchestrator is starting" : null}>
        {flying ? "Starting…" : "Start orchestrator"}
      </Button>
      {line?.text.toLowerCase().includes("no local checkout") && <CheckoutRecovery project={project} onNavigate={onNavigate} />}
      {line && <p role="status" className={`m-0 text-v2-body ${TONE[line.tone]}`}>{line.text}</p>}
    </div>
  );
}
