// Settings, Machines, the part "Rented" (#19230): what runs now, and per project what it cost and may cost.
import { useState, type FormEvent } from "react";
import type { HubClient } from "../../../shared/api/client";
import { usePeers } from "../../../shared/presence";
import { formatAmount, formatLimitUsd, formatUsd, mayStillCost } from "../../../features/fleet/machinesViewModel";
import { useRentedMachines, type RentedProject, type RentedReading } from "../../../features/fleet/rentedMachines";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Input";
import { RentedEnd, RentedMachineItem } from "../../ui/RentedMachineItem";
import { Section } from "../../ui/Section";
import { Select } from "../../ui/Select";

const AMOUNT = /^\d{1,4}(\.\d{1,2})?$/, CREDITS = /^\d{1,6}$/;

function LimitForm({ projects, day, credits = 0, running, onSave, onClose }: {
  projects: string[]; day?: number; credits?: number; running: boolean; onSave: RentedReading["setLimit"]; onClose: () => void;
}) {
  const [project, setProject] = useState(projects[0]);
  const [text, setText] = useState(day === undefined ? "" : String(day));
  const [creditText, setCreditText] = useState(String(credits));
  const [error, setError] = useState("");
  const [creditError, setCreditError] = useState("");
  const [saving, setSaving] = useState(false);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const amount = Number(text);
    if (!AMOUNT.test(text.trim()) || amount > 1000) { setError("Enter dollars from 0 to 1000, for example 5."); return; }
    const newCredits = Number(creditText);
    if (!CREDITS.test(creditText.trim()) || newCredits > 100_000) { setCreditError("Enter whole credits from 0 to 100,000."); return; }
    setSaving(true); setError(""); setCreditError("");
    try { await onSave(project, amount, newCredits === credits ? undefined : newCredits); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setSaving(false); }
  };
  return <form onSubmit={event => void save(event)} className="flex flex-wrap items-end gap-2">
    {projects.length > 1 && <Select label="Project" value={project} onChange={event => setProject(event.target.value)}>
      {projects.map(name => <option key={name}>{name}</option>)}
    </Select>}
    <div className="min-w-[220px] flex-1">
      <Input label={projects.length > 1 ? "Dollars a day" : `Dollars a day for ${project}`} inputMode="decimal" autoFocus value={text} error={error} onChange={event => setText(event.target.value)}
        description={running ? "0 rents nothing. A machine that is running goes off when the new limit is used up." : "0 rents nothing."} />
    </div>
    <div className="min-w-[220px] flex-1">
      <Input label="Higgsfield credits a day" inputMode="numeric" value={creditText} error={creditError} onChange={event => setCreditText(event.target.value)}
        description="Credits have no fixed price in dollars, so they count for themselves." />
    </div>
    <Button type="submit" variant="primary" busy={saving} busyLabel="Saving…">Save</Button>
    <Button variant="quiet" onClick={onClose}>Cancel</Button>
  </form>;
}

function ProjectRow({ row, mayLimit, running, onSave }: { row: RentedProject; mayLimit: boolean; running: boolean; onSave: RentedReading["setLimit"] }) {
  const [editing, setEditing] = useState(false);
  return <li data-rented-project={row.project} className="flex flex-col gap-2 border-b border-[var(--v2-edge)] py-2.5 last:border-0">
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-v2-body tabular-nums">
      <strong className="min-w-[120px] flex-1 truncate text-v2-base text-[var(--v2-text)]">{row.project}</strong>
      <span className="min-w-[110px] text-right text-[var(--v2-text)]">{formatUsd(row.todayUsd)}{row.limit ? ` of ${formatLimitUsd(row.limit.day)}` : ""} today</span>
      <span className="min-w-[130px] text-right text-[var(--v2-muted)]">{formatUsd(row.monthUsd)} in 30 days</span>
      {mayLimit && !editing && <Button size="sm" aria-label={`Change the limit of ${row.project}`} onClick={() => setEditing(true)}>Change limit</Button>}
    </div>
    <span className="text-v2-small text-[var(--v2-muted)]">{row.limit?.day
      ? `Limit ${formatLimitUsd(row.limit.day)} a day, and at most ${formatLimitUsd(row.limit.hour)} an hour for one machine.` : row.limit?.credits ? "No limit in dollars, so nothing is rented for dollars." : "No limit set, so nothing is rented."}
      {row.limit?.credits ? ` ${formatAmount(row.todayCredits, "credits")} of ${formatAmount(row.limit.credits, "credits")} today, ${formatAmount(row.monthCredits, "credits")} in 30 days.` : ""}</span>
    {editing && <LimitForm projects={[row.project]} day={row.limit?.day} credits={row.limit?.credits} running={running} onSave={onSave} onClose={() => setEditing(false)} />}
  </li>;
}

export function RentedMachines({ client }: { client: HubClient }) {
  const rented = useRentedMachines(client);
  const { peers } = usePeers(client);
  const [adding, setAdding] = useState(false);
  if (!rented.known) return null;
  const others = rented.canLimit.filter(name => !rented.projects.some(row => row.project === name)).sort();
  return <Section title="Rented" sub="Machines rented by the hour for one job."
    actions={others.length > 0 && !adding && <Button size="sm" onClick={() => setAdding(true)}>Set a limit for a project</Button>}>
    <div data-rented-section className="flex flex-col gap-3">
      {rented.error && <p role="status" className="m-0 text-v2-body text-[var(--v2-warn)]">The hub does not answer, so these numbers are counted on from its last answer.</p>}
      {rented.shown.map(row => <RentedMachineItem key={row.id} rented={row} peers={peers ?? []} startOpen onStop={rented.stop} onChecked={rented.checked} />)}
      {[...rented.justEnded.filter(row => !row.end?.checked), ...rented.checkedToday].map(row => <RentedEnd key={row.id} rented={row} onChecked={rented.checked} />)}
      {!rented.running.length && !rented.shown.some(mayStillCost) && <p className="m-0 text-v2-body text-[var(--v2-text)]">Nothing is rented right now.</p>}
      {adding && <LimitForm projects={others} running={false} onSave={rented.setLimit} onClose={() => setAdding(false)} />}
      {rented.projects.length > 0 && <ul aria-label="What rented machines cost" className="m-0 list-none border-t border-[var(--v2-edge)] p-0">
        {rented.projects.map(row => <ProjectRow key={row.project} row={row} mayLimit={rented.canLimit.includes(row.project)}
          running={rented.running.some(machine => machine.project === row.project)} onSave={rented.setLimit} />)}
      </ul>}
      <p className="m-0 text-v2-small text-[var(--v2-muted)]">Today is the last 24 hours. The hub only sees machines that Trantor rented. One started by hand at a service is not listed here and not counted.</p>
    </div>
  </Section>;
}
