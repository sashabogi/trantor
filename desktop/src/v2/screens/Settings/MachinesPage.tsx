import { useCallback, useEffect, useState } from "react";
import { machineApi, type Machine, type TailnetDevice } from "../../../features/machines/api";
import { refreshMachineNames } from "../../../features/machines/MachineName";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Input } from "../../ui/Input";
import { Menu, MenuItem } from "../../ui/Menu";
import { ErrorState } from "../../ui/ErrorState";
import { Section } from "../../ui/Section";

import { LocalMachineSettings } from "./OperatorSettings";
import { NewAgentMachine } from "./NewAgentMachine";

function AddMachine({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [devices, setDevices] = useState<TailnetDevice[]>([]);
  const [device, setDevice] = useState<TailnetDevice | null>(null);
  const [name, setName] = useState("");
  const [ssh, setSsh] = useState("");
  const [menu, setMenu] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const discover = useCallback(async () => {
    setLoading(true); setError(null);
    try { setDevices((await machineApi.tailnet()).devices); }
    catch (e) { setError(String(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void discover(); }, [discover]);
  const add = async () => {
    if (!device || busy) return;
    setBusy(true); setError(null);
    try { await machineApi.add(name.trim(), ssh.trim(), device.id); onAdded(); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return <Dialog title="Add a machine" onClose={() => { if (!busy) onClose(); }} description="Choose a device on your Tailscale network and give it a name you recognize."
    footer={<><Button disabledReason={busy ? "Checking the machine" : null} onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} busyLabel="Checking SSH…" disabledReason={!device || !name.trim() || !ssh.trim() ? "Choose a device, name it and enter its SSH destination" : null} onClick={() => void add()}>Check and add</Button></>}>
    <div className="flex flex-col gap-3">
      {loading && <p role="status">Reading your tailnet…</p>}
      {!loading && !devices.length && !error && <p>No other devices found. Connect the other machine to the same Tailscale network, then refresh.</p>}
      <div><Button aria-haspopup="menu" aria-expanded={menu} disabledReason={busy || loading ? "Wait for the current check" : null} onClick={() => setMenu(!menu)}>{device?.host ?? "Choose a device"}</Button>
        <Menu label="Tailnet devices" open={menu} onClose={() => setMenu(false)}>{devices.map(row => <MenuItem key={row.id} checked={device?.id === row.id} kind="radio" disabledReason={row.online ? null : "Device is offline"} onSelect={() => { setDevice(row); setSsh(row.sshConfigHost || row.ssh); }}>{row.host} · {row.os}</MenuItem>)}</Menu>
      </div>
      <Button variant="quiet" disabledReason={busy || loading ? "Wait for the current check" : null} onClick={() => void discover()}>Refresh devices</Button>
      <Input label="Machine name" placeholder="Office Mac Studio" value={name} maxLength={80} disabled={busy} onChange={e => setName(e.target.value)} />
      <Input label="SSH destination" description="Use your login name if needed, for example alex@office-mac. SSH must already work without a password prompt." value={ssh} disabled={busy} onChange={e => setSsh(e.target.value)} />
      {device?.sshConfigHost && ssh === device.sshConfigHost && <p className="text-v2-body text-[var(--v2-muted)]">Using Host {device.sshConfigHost} from your SSH config (~/.ssh/config).</p>}
      {device && <div className="flex gap-2">
        <Button variant="quiet" disabledReason={busy ? "Checking the machine" : null} onClick={() => setSsh(device.ssh)}>Use Tailscale IP</Button>
        {device.dns && device.dns !== device.ssh && <Button variant="quiet" disabledReason={busy ? "Checking the machine" : null} onClick={() => setSsh(device.dns!)}>Use DNS name ({device.dns})</Button>}
        {device.sshConfigHost && ssh !== device.sshConfigHost && <Button variant="quiet" disabledReason={busy ? "Checking the machine" : null} onClick={() => setSsh(device.sshConfigHost!)}>Use SSH config Host ({device.sshConfigHost})</Button>}
      </div>}
      <p className="text-v2-body text-[var(--v2-muted)]">The check verifies Node, Trantor and herdr on this device. Install them and sign in to your agent CLI there before starting a seat.</p>
      {error && <ErrorState title="Machine could not be added" detail={error} />}
    </div>
  </Dialog>;
}

export function MachinesPage({ query = "", project, projects }: { query?: string; project: string; projects: string[] }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [local, setLocal] = useState("");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Machine | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    setLoading(true); setError(null);
    try { const listed = await machineApi.list(); setMachines(listed.machines); setLocal(listed.local); }
    catch (e) { setError(String(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  const changed = () => { void reload(); void refreshMachineNames().catch(() => {}); };
  const remove = async () => {
    if (!removing || busy) return;
    setBusy(true); setError(null);
    try { await machineApi.remove(removing.label); setRemoving(null); changed(); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return <><Section title="Machines" sub="Name the computers where your seats run.">
    <div className="flex flex-col gap-3">
      <div><Button variant="primary" onClick={() => setAdding(true)}>Add a machine</Button></div>
      {loading && <p role="status">Reading machines…</p>}
      {error && !removing && <ErrorState title="Machines could not be updated" detail={error} onRetry={() => void reload()} />}
      {!loading && !error && !machines.length && <p>No machines added yet.</p>}
      {machines.map(row => <div key={row.label} className="flex items-center gap-3 rounded-lg border border-[var(--v2-edge)] p-3"><div className="min-w-0 flex-1"><strong>{row.name}</strong><div className="text-v2-body text-[var(--v2-muted)]">{row.ssh}</div><div className="text-v2-small text-[var(--v2-muted)]">{row.versions}</div></div><Button variant="danger" onClick={() => { setError(null); setRemoving(row); }}>Remove {row.name}</Button></div>)}
    </div>
    {adding && <AddMachine onClose={() => setAdding(false)} onAdded={() => { setAdding(false); changed(); }} />}
    {removing && <Dialog title={`Remove ${removing.name}?`} destructive onClose={() => { if (!busy) setRemoving(null); }} footer={<><Button disabledReason={busy ? "Removing the saved route" : null} onClick={() => setRemoving(null)}>Cancel</Button><Button variant="danger-confirm" busy={busy} onClick={() => void remove()}>Remove machine</Button></>}><p>This removes its saved SSH route from this app. Running seats keep running; their remote controls need the route. Stop those seats first if you no longer need them.</p>{error && <ErrorState title="Machine could not be removed" detail={error} />}</Dialog>}
  </Section>
  {!loading && <NewAgentMachine query={query} machines={machines} local={local} project={project} projects={projects} />}
  <LocalMachineSettings query={query} /></>;
}
