import { invoke } from "@tauri-apps/api/core";
import { StartupTrust, isChoiceDialog, useStartupTrust, type TrustListen } from "../../../features/genesis/StartupTrust";
import { OutsideSession } from "../../../features/chat/OpenRefused";
import { Icon as UIIcon } from "../../ui/Icon";
// The wake, said plainly: a Workspace status line and a one-line shell notice (#13984).
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { ErrorState } from "../../ui/ErrorState";
import { StatusGlyph } from "../../ui/StatusGlyph";
import { CheckoutRecovery } from "../../ui/CheckoutRecovery";
import type { Navigate } from "../../routes";
import type { WakeRowState } from "../../../features/genesis/wakeRow";
import { PLAN_HINT, wakeInFlight, wakeNoticeText, wakeStatusLine } from "./wakeModel";
import { openWorkspaceSeat } from "../../shell/seatIntent";

const TONE = { muted: "text-[var(--v2-muted)]", ok: "text-[var(--v2-ok)]", danger: "text-[var(--v2-bad)]" } as const;

export function OpenWakeTerminal({ project, onNavigate }: { project: string; onNavigate: Navigate }) {
  return <Button onClick={() => {
    openWorkspaceSeat(project, "__orchestrator__", "terminal");
    onNavigate("workspace", project);
  }}>Open Terminal</Button>;
}

export function WakeLine({ project, state, startedAt, hint, onRetry, onBringIn, onDismiss, onDismissHint, onNavigate, trustInvoke = invoke, trustListen }: {
  onNavigate: Navigate;
  trustInvoke?: typeof invoke; trustListen?: TrustListen;
  project: string; state: WakeRowState | undefined; startedAt: number | undefined; hint: boolean;
  onRetry: (p: string) => void; onBringIn: (p: string) => void; onDismiss: (p: string) => void; onDismissHint: () => void;
}) {
  const trust = useStartupTrust(project, trustInvoke, trustListen);
  const flying = wakeInFlight(state);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!flying || startedAt === undefined) { setElapsed(0); return; }
    const tick = () => setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [flying, project, startedAt]);
  const line = wakeStatusLine(state, flying ? elapsed : undefined);
  if (trust && !isChoiceDialog(trust)) return <div role="status" aria-label={`${project} start status`}><StartupTrust key={trust.id} prompt={trust} invokeFn={trustInvoke} /></div>;
  if (!line && !hint) return null;
  if (state?.phase === "outcome" && state.kind === "outside" && state.bringIn) return (
    <div aria-label={`${project} start status`} className="shrink-0 border-b border-[var(--v2-edge)] bg-[var(--v2-panel)] px-2">
      <OutsideSession text={state.text} problem={state.problem} onBringIn={() => onBringIn(project)} />
    </div>
  );
  return (
    <div role="status" aria-label={`${project} start status`}
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--v2-edge)] bg-[var(--v2-panel)] px-5 py-2 text-v2-body">
      {line && (line.tone === "danger"
        ? <ErrorState title={line.text} detail={line.title} announce={false} action={line.retry ? { label: "Try again", onClick: () => onRetry(project) } : undefined} />
        : <span title={line.title} className={`inline-flex items-center gap-2 ${TONE[line.tone]}`}><StatusGlyph status={flying ? "working" : line.tone === "ok" ? "done" : "idle"} />{line.text}</span>)}
      {state?.phase === "outcome" && state.kind === "sent" && (
        <IconButton label="Dismiss wake status" title="Dismiss wake status" size={24} onClick={() => onDismiss(project)}><UIIcon icon={X} size={16} aria-hidden /></IconButton>
      )}
      {line?.retry && line.tone !== "danger" && <Button onClick={() => onRetry(project)}>Try again</Button>}
      {state?.phase === "outcome" && state.kind === "blocked" && <OpenWakeTerminal project={project} onNavigate={onNavigate} />}
      {line?.text.toLowerCase().includes("no local checkout") && <CheckoutRecovery project={project} onNavigate={onNavigate} />}
      {hint && (
        <span className="flex items-center gap-1.5 text-[var(--v2-muted)]">
          {PLAN_HINT}
          <IconButton label="Dismiss this note" title="Dismiss this note" size={24} onClick={onDismissHint}><UIIcon icon={X} size={16} aria-hidden /></IconButton>
        </span>
      )}
    </div>
  );
}

export const WAKE_NOTICE_MS = 8_000;

/** The top-bar event for the newest wake; the Workspace owns its persistent state line. */
export function WakeNotice({ wakes, wakeStarts, activeProject }: {
  wakes: Map<string, WakeRowState>; wakeStarts: Map<string, number>; activeProject: string;
}) {
  const [project, state] = [...wakes.entries()].pop() ?? ["", undefined];
  const startedAt = wakeStarts.get(project) ?? 0;
  const wakeKey = `${project}:${startedAt}`;
  const [dismissed, setDismissed] = useState("");
  const [expired, setExpired] = useState("");
  const text = wakeNoticeText(state);
  const completed = state?.phase === "outcome" && (state.kind === "sent" || state.kind === "woken");
  useEffect(() => {
    if (!completed || !project) return;
    const timer = setTimeout(() => setExpired(wakeKey), WAKE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [completed, project, wakeKey]);
  if (!text || project === activeProject || dismissed === wakeKey || expired === wakeKey) return null;
  return (
    <div role="status" aria-live="polite" title={`${project} · ${text}`}
      className="flex min-w-0 max-w-[360px] flex-[1_1_220px] items-center gap-1 overflow-hidden rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-panel-2)] px-3 py-1.5 text-v2-body text-[var(--v2-text-2)]">
      <span className="min-w-0 flex-1 truncate">
        <span className="font-semibold text-[var(--v2-text)]">{project}</span> · {text}
      </span>
      <IconButton label="Dismiss the wake notice" title="Dismiss the wake notice" size={24} onClick={() => setDismissed(wakeKey)}><UIIcon icon={X} size={16} aria-hidden /></IconButton>
    </div>
  );
}
