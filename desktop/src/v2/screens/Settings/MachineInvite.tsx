import { useEffect, useState } from "react";
import { readMachineScript } from "../../../features/machines/onboardingTransport";
import type { Flow } from "../../../features/machines/onboardingTypes";
import type { OnboardingStore } from "../../../features/machines/onboardingStore";
import { Button } from "../../ui/Button";
import { MachineFooter } from "./MachineFooter";
import { MachineStatus } from "./MachineStatus";
import { ErrorState } from "../../ui/ErrorState";

export function MachineInvite({ flow, store, footer, readScript = readMachineScript }: { flow: Flow; store: OnboardingStore; footer?: HTMLElement | null; readScript?: (account?: string) => Promise<string> }) {
  const [now, setNow] = useState(Date.now());
  const [script, setScript] = useState<string>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const left = Math.max(0, Math.ceil(((flow.expiresAt ?? now) - now) / 1000));
  const expired = flow.expired || (flow.expiresAt !== undefined && left === 0);
  useEffect(() => { setCopied(false); setError(""); }, [flow.command]);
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
    <h3 tabIndex={-1} style={{ outline: "none", boxShadow: "none" }} className="m-0 text-v2-title">2. Paste one line</h3>
    {!flow.cancelled && !flow.cancelling && <p>On {flow.name}, open Terminal and paste this line. It asks for that computer's administrator password.</p>}
    {flow.command && !expired && !flow.cancelling && !flow.cancelled && <>
      <div className="flex items-center gap-3 rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-terminal)] p-3">
      <pre tabIndex={0} aria-label="Line to paste" className="m-0 min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-all text-v2-mono"><code>{flow.command}</code></pre>
      <Button className="shrink-0" onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</Button></div>
      <p role="status" className="m-0 flex items-center gap-2 text-[var(--v2-working)]"><MachineStatus state="running" />Waiting for {flow.name}. This continues by itself.</p><p className="text-v2-body text-[var(--v2-muted)]">Time left: {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</p>
    </>}
    {!flow.command && flow.busy && !flow.cancelling && !flow.cancelled && <p role="status">{flow.label ? "The computer answered. Checking its connection…" : "Preparing your line…"}</p>}
    {flow.cancelling && <p role="status">Cancelling invitation…</p>}
    {flow.cancelled && <p role="status">Cancelled. The old line no longer works.</p>}
    <div className="rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-surface-card)] p-3">
      <h4 className="m-0 text-v2-base font-medium">What it does there</h4>
      <ul className="my-1 list-disc space-y-1 pl-5 text-v2-body text-[var(--v2-text-2)]"><li>Turns on Remote Login.</li><li>{flow.account ? `Uses the ordinary account “${flow.account}”.` : "Creates the ordinary account “agents”, without administrator rights."}</li><li>Lets this Trantor connect to that account.</li><li>Installs the Trantor machine service, which starts agent terminals (herdr) with the computer.</li><li>Reports back here so setup can continue.</li></ul>
    </div>
    {script !== undefined && <><p className="text-v2-body text-[var(--v2-muted)]">Preview only. The address, key and reply secret are placeholders.</p><pre tabIndex={0} aria-label="Setup script preview" className="max-h-64 overflow-auto rounded-lg bg-[var(--v2-panel-2)] p-3 text-v2-mono"><code>{script}</code></pre></>}
    {expired && !flow.cancelled && <p role="status">This line expired. Get a new line and paste that one.</p>}
    <MachineFooter target={footer}>
      <Button variant="quiet" busy={reading} onClick={() => script === undefined ? void preview() : setScript(undefined)}>{script === undefined ? "Read the script" : "Hide the script"}</Button>
      {!flow.label && (expired || flow.cancelled || (!flow.busy && flow.error)) && <Button variant="primary" disabledReason={flow.cancelling ? "Cancelling invitation" : null} onClick={() => void store.renew(flow.device)}>New line</Button>}
      {flow.label && !flow.busy && <Button variant="primary" onClick={() => void store.setup(flow.device)}>Check and continue setup</Button>}
      {flow.busy && !flow.label && !flow.cancelled && <Button variant="quiet" busy={flow.cancelling} onClick={() => void store.cancel(flow.device)}>Cancel invitation</Button>}
    </MachineFooter>
    {error && <ErrorState title="Could not finish that action" detail={error} />}
  </div>;
}
