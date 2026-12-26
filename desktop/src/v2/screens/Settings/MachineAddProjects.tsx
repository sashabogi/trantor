// Screen 3 (#18436): choose the projects to copy to one machine.
import { useCallback, useEffect, useId, useState } from "react";
import { machineApi } from "../../../features/machines/api";
import { plural, sizeText, totalText, type KnownProject } from "../../../features/machines/pageModel";
import { readOpen } from "../../shell/openProjects";
import { Button } from "../../ui/Button";
import { Checkbox } from "../../ui/Checkbox";
import { Dialog } from "../../ui/Dialog";
import { ErrorState } from "../../ui/ErrorState";
import { Input } from "../../ui/Input";

const CANT = { "no-folder": "Can't be copied: it has no folder on this Mac", "no-commit": "Can't be copied yet: it has no commit" } as const;
const BIG = 1024 ** 3;

function Choice({ row, open, checked, onChange }: { row: KnownProject; open: boolean; checked: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  const cant = row.copy === "ok" ? null : CANT[row.copy];
  const size = `${sizeText(row.bytes)}${row.bytes !== null && row.bytes >= BIG ? ", this one takes a while" : ""}`;
  return <li data-choice={row.project} className="flex items-center gap-2 rounded-lg border px-2 py-1"
    style={{ borderColor: checked ? "var(--v2-accent-text)" : "var(--v2-edge)", background: checked ? "var(--v2-accent-soft)" : "var(--v2-surface-card)" }}>
    <Checkbox id={id} checked={checked} disabled={!!cant} aria-describedby={`${id}-about`} onChange={event => onChange(event.target.checked)} />
    <span className="min-w-0 flex-1">
      <label htmlFor={id} className="block break-words text-v2-base">{row.project}</label>
      <span id={`${id}-about`} className={`block text-v2-small ${cant ? "text-[var(--v2-warn)]" : "text-[var(--v2-muted)]"}`}>{cant ?? (open ? `Open now · ${size}` : size)}</span>
    </span>
  </li>;
}

export function MachineAddProjects({ label, name, present, onClose, onAdd, read = machineApi.projects }: {
  label: string; name: string; present: readonly string[]; onClose: () => void;
  onAdd: (projects: string[], known: KnownProject[]) => void; read?: typeof machineApi.projects;
}) {
  const [known, setKnown] = useState<KnownProject[]>();
  const [error, setError] = useState("");
  const [find, setFind] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [open] = useState(() => readOpen() ?? []);
  const load = useCallback(async () => {
    setError("");
    try { setKnown((await read(label)).projects); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [label, read]);
  useEffect(() => { void load(); }, [load]);
  const rank = (row: KnownProject) => row.copy !== "ok" ? 2 : open.includes(row.project) ? 0 : 1;
  // Open ones first in the order they were opened, then the rest by name; this is also the order they are copied in.
  const offered = (known ?? []).filter(row => row.there !== true && !present.includes(row.project))
    .sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? open.indexOf(a.project) - open.indexOf(b.project) : a.project.localeCompare(b.project)));
  const shown = offered.filter(row => row.project.toLowerCase().includes(find.trim().toLowerCase()));
  const copyable = shown.filter(row => row.copy === "ok").map(row => row.project);
  const chosen = offered.filter(row => picked.includes(row.project));
  const add = () => { if (chosen.length && known) onAdd(chosen.map(row => row.project), known); };
  return <Dialog title={`Add projects to ${name}`} description="Each one is copied there in full. Your own copy stays as it is." size="wide" onClose={onClose}
    footer={<>
      {!!chosen.length && <span role="status" className="mr-auto text-v2-body text-[var(--v2-muted)]">{plural(chosen.length, "project")}, {totalText(chosen.map(row => row.bytes))}</span>}
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={!chosen.length} onClick={add}>{chosen.length ? `Add ${plural(chosen.length, "project")}` : "Add projects"}</Button>
    </>}>
    <div className="flex flex-col gap-3">
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1"><Input label="Find a project" placeholder="Name" value={find} onChange={event => setFind(event.target.value)} /></div>
        <Button disabled={!copyable.length} onClick={() => setPicked(current => [...new Set([...current, ...copyable])])}>{copyable.length ? `Select all ${copyable.length}` : "Select all"}</Button>
      </div>
      {!known && !error && <p role="status" className="m-0 text-v2-body text-[var(--v2-muted)]">Reading your projects…</p>}
      {error && <ErrorState title="Your projects could not be read" detail={error} onRetry={() => void load()} />}
      {known && !offered.length && <p className="m-0 text-v2-body">Every project is on this machine already.</p>}
      {!!offered.length && !shown.length && <p className="m-0 text-v2-body">No project has that name.</p>}
      <ul aria-label="Projects" className="m-0 flex list-none flex-col gap-1 p-0">
        {shown.map(row => <Choice key={row.project} row={row} open={open.includes(row.project)} checked={picked.includes(row.project)}
          onChange={on => setPicked(current => on ? [...current, row.project] : current.filter(value => value !== row.project))} />)}
      </ul>
    </div>
  </Dialog>;
}
