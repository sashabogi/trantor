import { useEffect, useState } from "react";
import { readMachineScript } from "../../../features/machines/onboardingTransport";
import type { Flow } from "../../../features/machines/onboardingTypes";
import type { OnboardingStore } from "../../../features/machines/onboardingStore";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";

export function MachineInvite({ flow, store, readScript = readMachineScript }: { flow: Flow; store: OnboardingStore; readScript?: (account?: string) => Promise<string> }) {
  const [now, setNow] = useState(Date.now());
  const [script, setScript] = useState<string>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const left = Math.max(0, Math.ceil(((flow.expiresAt ?? now) - now) / 1000));
  const expired = flow.expired || (flow.expiresAt !== undefined && left === 0);
  const preview = async () => {
    setReading(true); setError("");
    try { setScript(await readScript(flow.account)); }
    catch { setError("The script could not be read. Update Trantor, then try again."); }
    finally { setReading(false); }
  };
  const copy = async () => {
    if (!flow.command || expired) return;
    try { await navigator.clipboard.writeText(flow.command); setCopied(true); }
    catch { setError("Copy did not work. Select the line and copy it with your keyboard."); }
  };
  return <div className="flex flex-col gap-3">
    <h3 tabIndex={-1} className="m-0 text-v2-title">2. Paste one line</h3>
    <p>On {flow.name}, open Terminal and paste this line. It asks for that computer's administrator password.</p>
    {flow.command && !expired && <>
      <pre tabIndex={0} aria-label="Line to paste" className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--v2-panel-2)] p-3 text-v2-mono"><code>{flow.command}</code></pre>
      <Button onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</Button>
      <p role="status">Waiting for {flow.name}…</p><p className="text-v2-body text-[var(--v2-muted)]">Time left: {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</p>
    </>}
    {!flow.command && flow.busy && <p role="status">{flow.label ? "The computer answered. Checking its connection…" : "Preparing your line…"}</p>}
    <ul className="text-v2-body"><li>Turns on Remote Login.</li><li>{flow.account ? `Uses the ordinary account “${flow.account}”.` : "Creates the ordinary account “agents”."}</li><li>Lets this Trantor connect to that account.</li><li>Reports back here so setup can continue.</li></ul>
    <Button variant="quiet" busy={reading} onClick={() => script === undefined ? void preview() : setScript(undefined)}>{script === undefined ? "Read the script" : "Hide the script"}</Button>
    {script !== undefined && <><p className="text-v2-body text-[var(--v2-muted)]">Preview only. The address, key and reply secret are placeholders.</p><pre tabIndex={0} aria-label="Setup script preview" className="max-h-64 overflow-auto rounded-lg bg-[var(--v2-panel-2)] p-3 text-v2-mono"><code>{script}</code></pre></>}
    {expired && <p role="status">This line expired. Get a new line and paste that one.</p>}
    {!flow.label && (expired || (!flow.busy && flow.error)) && <Button onClick={() => void store.renew(flow.device)}>New line</Button>}
    {flow.label && !flow.busy && <Button onClick={() => void store.setup(flow.device)}>Check and continue setup</Button>}
    {flow.busy && !flow.label && <Button variant="quiet" onClick={() => void store.cancel(flow.device)}>Cancel invitation</Button>}
    {error && <ErrorState title="Could not finish that action" detail={error} />}
  </div>;
}
