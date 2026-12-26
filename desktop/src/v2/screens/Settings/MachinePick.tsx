import { useEffect, useId, useState } from "react";
import { machineApi } from "../../../features/machines/api";
import { pickDevices, type PickDevice } from "../../../features/machines/pickDevices";
import { MachineFooter } from "./MachineFooter";
import type { Choice } from "../../../features/machines/onboardingTypes";
import { Button } from "../../ui/Button";
import { Checkbox } from "../../ui/Checkbox";
import { Input } from "../../ui/Input";
import { ErrorState } from "../../ui/ErrorState";
import { Select } from "../../ui/Select";

export function MachinePick({ projects, project, footer, onContinue }: { projects: string[]; project?: string; footer?: HTMLElement | null; onContinue: (choice: Choice) => void }) {
  const descriptionId = useId();
  const [devices, setDevices] = useState<PickDevice[]>([]);
  const [device, setDevice] = useState<PickDevice>();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState(project && projects.includes(project) ? [project] : []);
  const [existing, setExisting] = useState(false);
  const [account, setAccount] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const read = async () => {
    setLoading(true); setError("");
    try {
      const [tailnet, saved] = await Promise.all([machineApi.tailnet(), machineApi.list()]);
      const choices = pickDevices(tailnet.devices, saved.machines); setDevices(choices);
      setDevice(current => choices.find(row => row.id === current?.id && !row.added));
    } catch { setError("Could not read your computers. Check Tailscale on this computer, then refresh."); }
    finally { setLoading(false); }
  };
  useEffect(() => { void read(); }, []);
  const accountError = existing && (account.trim() === "root" || !/^[a-z_][a-z0-9_-]{0,30}$/.test(account.trim())) ? "Enter the ordinary account's short name." : null;
  const proceed = () => {
    if (blocked) return;
    if (!device) return;
    const choice: Choice = { device: device.id, name: name.trim(), projects: selected };
    if (existing) choice.account = account.trim();
    onContinue(choice);
  };
  const blocked = loading ? "Reading your computers" : error ? "Refresh your computers first" : !device?.online || device.added ? "Choose an online computer" : !name.trim() ? "Give the computer a name" : accountError;
  return <div className="flex flex-col gap-3">
    <h3 tabIndex={-1} style={{ outline: "none", boxShadow: "none" }} className="m-0 text-v2-title">1. Pick a computer</h3>
    <p className="m-0 text-v2-body">Connect both computers to the same Tailscale network.</p>
    {loading && <p role="status">Reading your computers…</p>}
    <div role="group" aria-label="Computers" className="flex flex-col gap-2">{devices.map(row => <Button key={row.id} aria-label={row.host} aria-pressed={device?.id === row.id} aria-describedby={`${descriptionId}-${row.id}-system ${descriptionId}-${row.id}-state`}
      disabled={row.added || !row.online} onClick={() => { setDevice(row); setName(row.host); }}
      className="w-full py-3 text-left [&>span]:w-full"
      style={{ background: device?.id === row.id ? "var(--v2-accent-soft)" : "var(--v2-surface-card)", borderColor: device?.id === row.id ? "var(--v2-accent-text)" : "var(--v2-edge-2)" }}>
      <span className="flex w-full items-center justify-between gap-3"><span className="min-w-0"><span className="block break-words">{row.host}</span><span id={`${descriptionId}-${row.id}-system`} className="block text-v2-body font-normal text-[var(--v2-muted)]">{row.os} · {row.online ? "Online" : "Offline"}</span></span>
        <span id={`${descriptionId}-${row.id}-state`} className={`shrink-0 text-v2-body ${row.added || !row.online ? "" : "rounded-lg border border-[var(--v2-control-edge)] px-3 py-1"}`}>{row.added ? "Added already" : !row.online ? "Turn it on first" : device?.id === row.id ? "Selected" : "Select"}</span></span>
    </Button>)}</div>
    {!loading && !devices.length && !error && <p>No other computers found. Connect one to Tailscale, then refresh.</p>}
    <Button className="self-start" variant="quiet" busy={loading} onClick={() => void read()}>Refresh computers</Button>
    {device && <>
    <Input label="Machine name" value={name} maxLength={80} onChange={event => setName(event.target.value)} />
    <fieldset className="flex flex-col gap-1 border-0 p-0"><legend className="text-v2-base">Projects</legend>
      <p className="m-0 text-v2-body text-[var(--v2-muted)]">A copy of each selected project goes to this computer.</p>
      {projects.map(project => <Checkbox key={project} label={project} checked={selected.includes(project)} onChange={event => setSelected(event.target.checked ? [...selected, project] : selected.filter(value => value !== project))} />)}
      {!projects.length && <p>Open a project to include it in setup.</p>}
    </fieldset>

    <Select aria-label="Account for agents" value={existing ? "existing" : "new"} onChange={event => setExisting(event.target.value === "existing")}>
      <option value="new">Create an account for agents</option><option value="existing">Use an account that exists</option>
    </Select>
    {existing && <Input label="Account name" value={account} autoCapitalize="none" spellCheck={false} description="Use an ordinary account, without administrator rights." onChange={event => setAccount(event.target.value)} />}
    </>}
    {error && <ErrorState title="Computers could not be read" detail={error} onRetry={() => void read()} />}
    <MachineFooter target={footer}><Button variant="primary" disabledReason={blocked} disabledReasonPlacement="tooltip" onClick={proceed}>Get the line</Button></MachineFooter>
  </div>;
}
