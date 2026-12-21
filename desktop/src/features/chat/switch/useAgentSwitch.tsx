import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../../../v2/ui/Button";
import { SwitchConfirm, SwitchProgress } from "./SwitchCard";
import { agentName, mayDeliver, readQueue, useSwitchRuns, useSwitchSettings, writeQueue, type QueuedMessage, type SwitchAgent, type SwitchRun } from "./state";

const draining = new Set<string>();
export function useAgentSwitch(project: string, agent: string | undefined, enabled: boolean, live: boolean, deliver: (text: string) => Promise<void>) {
  const prefs = useSwitchSettings(project);
  const history = useSwitchRuns(project, enabled);
  const [picked, setPicked] = useState<SwitchAgent | null>(null);
  const [starting, setStarting] = useState(false);
  const [requested, setRequested] = useState<SwitchRun | null>(null);
  const [error, setError] = useState("");
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const [retry, setRetry] = useState(0);
  const [savedLog, setSavedLog] = useState<string | null>(null);
  const pending = useRef<Promise<string> | null>(null);
  const delivery = useRef(deliver);
  delivery.current = deliver;
  const failedDelivery = useRef<string | null>(null);
  useEffect(() => {
    setPicked(null); setError(""); setSavedLog(null); failedDelivery.current = null;
    const read = () => {
      try { setQueue(readQueue(project)); } catch (e) { setError(String(e)); }
    };
    read(); window.addEventListener("switch-queue-changed", read);
    return () => window.removeEventListener("switch-queue-changed", read);
  }, [project]);
  useEffect(() => {
    if (requested && history.runs.some(record => record.id === requested.id)) setRequested(null);
  }, [requested, history.runs]);
  const run = requested ?? history.run;
  const switching = enabled && (starting || !!run && !run.result);
  const start = (next: SwitchAgent) => {
    if (!enabled || !prefs.settings || pending.current || switching) { setError("already switching"); return; }
    setError(""); setStarting(true);
    const job = invoke<string>("orchestrator_switch_start", { project, agent: next, model: prefs.settings[next] });
    pending.current = job;
    void job.then(async id => {
      setRequested({ id, project, agent: next, model: prefs.settings?.[next] ?? "", previousAgent: agent || "Current agent", startedAt: Date.now(), stages: [], result: null });
      if (run?.result && !run.result.ok) writeQueue(project, readQueue(project).map(message => message.runId === run.id ? { ...message, runId: id } : message));
      setPicked(null); await history.refresh();
    })
      .catch(e => setError(String(e))).finally(() => { pending.current = null; setStarting(false); });
  };
  const pick = (next: SwitchAgent) => {
    if (switching) { setError("already switching"); return; }
    if (!prefs.settings?.enabled || next === agent) return;
    if (prefs.settings.ask) { setError(""); setPicked(next); } else start(next);
  };
  const enqueue = async (text: string) => {
    const runId = pending.current ? await pending.current : run?.id;
    if (!runId) throw new Error("Switch has not started");
    writeQueue(project, [...readQueue(project), { id: crypto.randomUUID(), runId, text }]);
  };
  const first = queue[0];
  const destination = history.runs.find(r => r.id === first?.runId) ?? null;
  const canDeliver = enabled && mayDeliver(destination, agent, live) && !switching;
  useEffect(() => {
    if (!first || !canDeliver || draining.has(project) || failedDelivery.current === first.id) return;
    draining.add(project);
    void delivery.current(first.text).then(() => {
      writeQueue(project, readQueue(project).filter(message => message.id !== first.id));
    }).catch(e => { failedDelivery.current = first.id; setError(`Queued message not sent: ${String(e)}`); })
      .finally(() => draining.delete(project));
  }, [project, first?.id, canDeliver, retry]);
  const panel = enabled ? <div className="flex flex-col gap-2" data-agent-switch>
    {picked ? <SwitchConfirm project={project} previous={agent || "Current agent"} agent={picked}
      model={prefs.settings?.[picked] ?? ""} busy={starting} onConfirm={() => start(picked)} onCancel={() => setPicked(null)} />
      : run && <SwitchProgress run={run} onRetry={() => pick(run.agent)} retryReason={!prefs.settings?.enabled ? "Enable agent switching in Settings › Chat to retry" : run.agent === agent ? "This agent is already running; check the log before trying another switch" : undefined} />}
    {history.runs.some(record => !!record.result) && <details className="text-v2-body text-[var(--v2-muted)]">
      <summary>Switch history</summary>
      {history.runs.filter(record => !!record.result).map(record => <div key={record.id} className="flex items-center gap-2">
        <span>{agentName(record.agent)} · {new Date(record.startedAt).toLocaleString()}</span>
        <Button onClick={() => { void invoke<string>("orchestrator_switch_log", { project, id: record.id }).then(setSavedLog).catch(e => setSavedLog(String(e))); }}>Show log</Button>
      </div>)}
      {savedLog !== null && <pre className="max-h-60 overflow-auto whitespace-pre-wrap">{savedLog}</pre>}
    </details>}
    {(error || (run && history.error)) && <p role="alert" className="text-v2-body text-[var(--v2-warn)]">{error || history.error}</p>}
    {queue.length > 0 && <div className="text-v2-body text-[var(--v2-muted)]">
      <p>{queue.length} message{queue.length === 1 ? "" : "s"} waiting for the new agent.</p>
      <details><summary>Queued messages</summary>{queue.map(message => <p key={message.id}>{message.text}</p>)}</details>
      {destination?.result && !destination.result.ok && <p>Messages are kept here because the switch did not land.</p>}
      {error && canDeliver && <Button onClick={() => { failedDelivery.current = null; setError(""); setRetry(n => n + 1); }}>Retry queued message</Button>}
      <Button onClick={() => writeQueue(project, [])}>Discard queued messages</Button>
    </div>}
  </div> : null;
  return { switching, enqueue, panel, pick,
    choices: enabled && prefs.settings?.enabled && agent ? (["claude", "codex"] as const).filter(next => next !== agent)
      .map(next => ({ value: next, label: agentName(next), description: prefs.settings?.[next] || "Agent default" })) : [],
    error: prefs.error || history.error,
  };
}
