import { useState, type ReactNode } from "react";
import { Menu, MenuItem, MenuSeparator, Submenu } from "../../ui/Menu";
import { ErrorState } from "../../ui/ErrorState";
import type { Machine } from "../../../features/machines/api";
import type { Crew } from "../Workspace/useCrew";

export type PickerTrigger = (props: { onClick: () => void; "aria-haspopup": "menu"; "aria-expanded": boolean }, open: boolean) => ReactNode;

export function SeatPicker({ crew, trigger }: { crew: Crew; trigger: PickerTrigger }) {
  const [open, setOpen] = useState(false);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [local, setLocal] = useState("");
  const [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = async () => {
    if (!crew.placements) return;
    setLoading(true); setError(null); setMachines([]);
    try { const result = await crew.placements(); setMachines(result.machines); setLocal(result.local); }
    catch (e) { setError(String(e)); }
    finally { setLoading(false); }
  };
  const target = machines.find(row => row.label === selected);
  const disabled = crew.busy ? "Another seat action is running" : selected && (!target?.available || loading) ? target?.reason || "Checking the selected machine" : null;
  return <span className="inline-flex">
    {trigger({ onClick: () => { if (!open) { setSelected(""); void refresh(); } setOpen(!open); }, "aria-haspopup": "menu", "aria-expanded": open }, open)}
    <Menu open={open} onClose={() => setOpen(false)} label="Add a seat">
      <Submenu label={`Machine: ${target?.name || "this machine"}`}>
        <MenuItem kind="radio" checked={!selected} closeOnSelect={false} onSelect={() => setSelected("")}>This machine</MenuItem>
        {machines.filter(row => row.label !== local).map(row => <MenuItem key={row.label} kind="radio" checked={selected === row.label} closeOnSelect={false} disabledReason={row.available ? null : row.reason || "No fresh heartbeat"} onSelect={() => setSelected(row.label)}>{row.name}</MenuItem>)}
        {loading && <p role="status" className="px-3 text-v2-body">Checking machine health…</p>}
        {error && <ErrorState title="Machine choices unavailable" detail={error} onRetry={() => void refresh()} />}
        {!loading && !error && !machines.length && <p className="px-3 text-v2-body">Add computers in Settings → Machines.</p>}
      </Submenu>
      <MenuSeparator />
      {!crew.available.length && <p className="px-3 text-v2-body">{crew.unavailableReason?.() ?? "Reading installed agents"}</p>}
      {crew.available.map(agent => <MenuItem key={agent.id} disabledReason={disabled} onSelect={() => void crew.start(agent.id, selected || undefined)}>{agent.label}</MenuItem>)}
    </Menu>
  </span>;
}
