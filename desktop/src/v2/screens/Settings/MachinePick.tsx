import { useEffect, useState } from "react";
import { machineApi, type TailnetDevice } from "../../../features/machines/api";
import type { Choice } from "../../../features/machines/onboardingTypes";
import { Button } from "../../ui/Button";
import { Checkbox } from "../../ui/Checkbox";
import { Input } from "../../ui/Input";
import { ErrorState } from "../../ui/ErrorState";
import { Select } from "../../ui/Select";

export function MachinePick({ projects, onContinue }: { projects: string[]; onContinue: (choice: Choice) => void }) {
  const [devices, setDevices] = useState<TailnetDevice[]>([]);
  const [device, setDevice] = useState<TailnetDevice>();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState(projects);
  const [existing, setExisting] = useState(false);
  const [account, setAccount] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const read = async () => {
    setLoading(true); setError("");
    try {
      const result = await machineApi.tailnet(); setDevices(result.devices);
      setDevice(current => result.devices.find(row => row.id === current?.id));
    } catch { setError("Could not read your computers. Check Tailscale on this computer, then refresh."); }
    finally { setLoading(false); }
  };
  useEffect(() => { void read(); }, []);
  const accountError = existing && (account.trim() === "root" || !/^[a-z_][a-z0-9_-]{0,30}$/.test(account.trim())) ? "Enter the ordinary account's short name." : null;
  const proceed = () => {
    if (!device) return;
    const choice: Choice = { device: device.id, name: name.trim(), projects: selected };
    if (existing) choice.account = account.trim();
    onContinue(choice);
  };
  const blocked = !device?.online ? "Choose an online computer" : !name.trim() ? "Give the computer a name" : accountError;
  return <div className="flex flex-col gap-3">
    <h3 tabIndex={-1} className="m-0 text-v2-title">1. Pick a computer</h3>
    <p className="m-0 text-v2-body">Connect both computers to the same Tailscale network.</p>
    {loading && <p role="status">Reading your computers…</p>}
    <div role="group" aria-label="Computers" className="flex flex-col gap-2">{devices.map(row => <div key={row.id} className="rounded-lg border border-[var(--v2-edge)] p-2">
      <Button aria-pressed={device?.id === row.id} disabledReason={row.online ? null : "Turn it on first"} onClick={() => { setDevice(row); setName(row.host); }}>{row.host}</Button>
      <span className="ml-2 text-v2-body text-[var(--v2-muted)]">{row.os || "System unknown"} · {row.online ? "Online" : "Offline"}</span>
    </div>)}</div>
    {!loading && !devices.length && !error && <p>No other computers found. Connect one to Tailscale, then refresh.</p>}
    <Button variant="quiet" busy={loading} onClick={() => void read()}>Refresh computers</Button>
    <Input label="Machine name" value={name} maxLength={80} onChange={event => setName(event.target.value)} />
    <fieldset className="flex flex-col gap-1 border-0 p-0"><legend className="text-v2-base">Projects</legend>
      {projects.map(project => <Checkbox key={project} label={project} checked={selected.includes(project)} onChange={event => setSelected(event.target.checked ? [...selected, project] : selected.filter(value => value !== project))} />)}
      {!projects.length && <p>Open a project to include it in setup.</p>}
    </fieldset>
    <h3 tabIndex={-1} className="m-0 text-v2-title">2. Paste one line</h3>
    <Select aria-label="Account for agents" value={existing ? "existing" : "new"} onChange={event => setExisting(event.target.value === "existing")}>
      <option value="new">Create an account for agents</option><option value="existing">Use an account that exists</option>
    </Select>
    {existing && <Input label="Account name" value={account} autoCapitalize="none" spellCheck={false} description="Use an ordinary account, without administrator rights." onChange={event => setAccount(event.target.value)} />}
    {error && <ErrorState title="Computers could not be read" detail={error} onRetry={() => void read()} />}
    <Button variant="primary" disabledReason={blocked} onClick={proceed}>Get the line</Button>
  </div>;
}
