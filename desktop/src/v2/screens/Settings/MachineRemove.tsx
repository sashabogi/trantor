import { useRef, useState } from "react";
import { machineApi, type Machine, type MachineRemoval } from "../../../features/machines/api";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ErrorState } from "../../ui/ErrorState";

export function MachineRemove({ machine, onClose, onRemoved }: { machine: Machine; onClose: () => void; onRemoved: () => void }) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<MachineRemoval>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const remove = async () => {
    if (pending.current || receipt) return;
    pending.current = true; setBusy(true); setError("");
    try {
      const result = await machineApi.remove(machine.label);
      setReceipt(result);
      onRemoved();
      if (!result.command) onClose();
    } catch (e) { setError(String(e)); }
    finally { pending.current = false; setBusy(false); }
  };
  const copy = async () => {
    if (!receipt?.command) return;
    setError("");
    try { await navigator.clipboard.writeText(receipt.command); setCopied(true); }
    catch { setError("Select the line and copy it with your keyboard."); }
  };
  const cleanup = Boolean(receipt?.command);
  return <Dialog title={cleanup ? `${machine.name} removed` : `Remove ${machine.name}?`} destructive={!cleanup}
    onClose={() => { if (!pending.current) onClose(); }}
    footer={cleanup ? <><Button onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</Button><Button onClick={onClose}>Close</Button></> :
      <><Button disabledReason={busy ? "Removing the saved route" : null} onClick={onClose}>Cancel</Button><Button variant="danger-confirm" busy={busy} onClick={() => void remove()}>Remove machine</Button></>}>
    {cleanup ? <>
      <p>Paste this line into Terminal on {machine.name} to {receipt?.accountCreated ? "delete the account created for agents" : "remove only Trantor’s key and services from the existing account"}.</p>
      <pre tabIndex={0} aria-label="Cleanup line to paste" className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--v2-panel-2)] p-3 text-v2-mono"><code>{receipt?.command}</code></pre>
      {copied && <p role="status">Copied. The line stays here until you close this window.</p>}
    </> : <p>This removes its saved SSH route from this app. Running seats keep running; their remote controls need the route. Stop those seats first if you no longer need them.</p>}
    {error && <ErrorState title={cleanup ? "Copy did not work" : "Machine could not be removed"} detail={error} />}
  </Dialog>;
}
