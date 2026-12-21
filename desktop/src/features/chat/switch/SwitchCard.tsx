import type { BalanceRow } from "../../fleet/balanceChips";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { HubClient } from "../../../shared/api/client";
import { readBalances } from "../../../v2/shell/useBalances";
import { Button } from "../../../v2/ui/Button";
import { agentName, type SwitchAgent, type SwitchRun } from "./state";

function Usage({ project, agent }: { project: string; agent: SwitchAgent }) {
  const [label, setLabel] = useState("Reading usage…");
  useEffect(() => {
    let alive = true;
    void invoke<string>("hub_for_project", { project }).then(base => readBalances(new HubClient(base))).then(report => {
      const row: BalanceRow | undefined = report.entries.find(e => e.provider === agent || (agent === "codex" && e.provider === "openai"));
      const week = row?.windows?.find(w => /7.?d|week/i.test(w.name));
      const text = week?.usedPct != null ? `${agentName(agent)} ${Math.round(week.usedPct)}% of 7 days used`
        : row?.remainingPct != null ? `${agentName(agent)} ${Math.round(row.remainingPct)}% quota remaining` : "Usage unavailable";
      if (alive) setLabel(report.ts && Date.now() - report.ts > 10 * 60_000 ? `${text} · last reported, may be out of date` : text);
    }).catch(() => { if (alive) setLabel("Usage unavailable"); });
    return () => { alive = false; };
  }, [project, agent]);
  return <p className="text-v2-body text-[var(--v2-muted)]">{label}</p>;
}
const CARD = "rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel)] p-3 text-v2-base text-[var(--v2-text)]";
export function SwitchConfirm({ project, previous, agent, model, busy, onConfirm, onCancel }: {
  project: string; previous: string; agent: SwitchAgent; model: string; busy: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const next = agentName(agent), old = agentName(previous);
  const card = useRef<HTMLElement>(null);
  useEffect(() => { card.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }); }, []);
  return <section ref={card} aria-label="Confirm agent switch" className={CARD}>
    <strong>Switch {project} to {next}?</strong>
    <p>{old} finishes its current turn first. Then it writes a handoff, {next} starts, reads it and recaps.</p>
    <p>If {next} doesn’t recap, {old} comes back on its own.</p>
    <p className="text-v2-body text-[var(--v2-muted)]">Starting model: {model || "Agent default"}</p>
    <Usage project={project} agent={agent} />
    <div className="flex gap-2"><Button variant="primary" busy={busy} onClick={onConfirm}>Switch to {next}</Button>
      <Button disabled={busy} onClick={onCancel}>Cancel</Button></div>
  </section>;
}
export function SwitchProgress({ run, onRetry, retryReason }: { run: SwitchRun; onRetry: () => void; retryReason?: string }) {
  const [now, setNow] = useState(Date.now());
  const [log, setLog] = useState<string | null>(null);
  useEffect(() => {
    setLog(null);
    if (run.result) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [run.id, !!run.result]);
  const duration = `${Math.max(0, Math.round(((run.finishedAt ?? now) - run.startedAt) / 1000))} s`;
  const name = agentName(run.agent);
  if (run.result?.ok) return <div role="separator" aria-label={`Switched to ${name}`} className="border-t border-[var(--v2-edge)] py-2 text-center text-v2-body text-[var(--v2-muted)]">Switched to {name} · {duration}</div>;
  const showLog = () => { void invoke<string>("orchestrator_switch_log", { project: run.project, id: run.id })
    .then(setLog).catch(e => setLog(String(e))); };
  return <section aria-label="Agent switch" className={CARD}>
    <strong>{run.result ? `Switch to ${name} didn’t finish` : `Switching to ${name}`} · {duration}</strong>
    {run.result ? <>
      <p role="status">{run.result.rolledBack ? `${agentName(run.result.restoredAgent || run.previousAgent)} is back in charge.` : "Switch failed. Check the running agent before retrying."} {run.result.reason}</p>
      <div className="flex gap-2"><Button onClick={onRetry} disabledReason={retryReason}>Try again</Button><Button onClick={showLog}>Show the log</Button></div>
    </> : <>
      <ol className="my-2 space-y-1 pl-5" aria-live="polite">{run.stages.map((stage, index) => <li key={`${index}-${stage.stage}`}>
        {stage.rollback ? "Restoring previous agent · " : ""}{stage.stage}{index < run.stages.length - 1 ? " · complete" : "…"}
      </li>)}</ol>
      <p className="text-v2-body text-[var(--v2-muted)]">Messages wait until {name} is in.</p>
    </>}
    {log !== null && <pre className="max-h-60 overflow-auto whitespace-pre-wrap text-v2-small">{log}</pre>}
  </section>;
}
