// A machine's shown name. Its label, which seats and heartbeats use, never changes.
import { useState, type FormEvent } from "react";
import { machineApi } from "../../../features/machines/api";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ErrorState } from "../../ui/ErrorState";
import { Input } from "../../ui/Input";

export function MachineRename({ label, name, onClose, onRenamed }: { label: string; name: string; onClose: () => void; onRenamed: () => void }) {
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const next = value.trim();
  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!next || busy) return;
    if (next === name) { onClose(); return; }
    setBusy(true); setError("");
    try { await machineApi.rename(label, next); onRenamed(); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setBusy(false); }
  };
  return <Dialog title={`Rename ${name}`} size="small" onClose={onClose}
    footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!next} onClick={() => void save()}>Save</Button></>}>
    <form onSubmit={event => void save(event)}>
      <Input label="Machine name" value={value} maxLength={80} onChange={event => setValue(event.target.value)} />
    </form>
    {error && <ErrorState title="The name was not changed" detail={error} />}
  </Dialog>;
}
