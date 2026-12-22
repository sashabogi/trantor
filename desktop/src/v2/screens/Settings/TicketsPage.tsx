// Who decides on a new Capture ticket, project by project (#17662). The hub holds the choice.
import { useEffect, useMemo, useRef, useState } from "react";
import type { CaptureMode, HubClient } from "../../../shared/api/client";
import { Input } from "../../ui/Input";
import { Section } from "../../ui/Section";
import { Seg } from "../../ui/Seg";

const CHOICES = [
  { value: "auto", label: "Approve automatically", title: "New tickets go straight to the project's orchestrator" },
  { value: "ask", label: "Stop and ask me", title: "New tickets wait on the board until you approve them" },
] as const;

type Policy = { modes: Record<string, CaptureMode>; locked: ReadonlySet<string> };

export function TicketsPage({ client, project, projects }: { client: HubClient; project: string; projects: readonly string[] }) {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    client.policy().then(p => { if (alive.current) setPolicy({ modes: p.capture ?? {}, locked: new Set(p.captureLocked ?? []) }); })
      .catch(e => { if (alive.current) setError(`Could not read the ticket settings: ${String(e)}`); });
    return () => { alive.current = false; };
  }, [client]);
  // The open project first, then the rest by name.
  const rows = useMemo(() => {
    const names = [...new Set([...projects, ...(project ? [project] : [])])].sort((a, b) =>
      Number(b === project) - Number(a === project) || a.localeCompare(b));
    const q = find.trim().toLowerCase();
    return q ? names.filter(name => name.toLowerCase().includes(q)) : names;
  }, [project, projects, find]);
  const choose = async (name: string, mode: "auto" | "ask") => {
    setSaving(name); setSaved(null); setError(null);
    try {
      await client.setCaptureMode(name, mode);
      if (!alive.current) return;
      setPolicy(p => p && { ...p, modes: { ...p.modes, [name]: mode } });
      setSaved(name);
    } catch (e) { if (alive.current) setError(`${name} was not changed: ${String(e)}`); }
    finally { if (alive.current) setSaving(null); }
  };
  return (
    <div className="flex flex-col gap-4">
      {projects.length > 8 && <Input label="Find a project" value={find} onChange={e => setFind(e.target.value)} />}
      {error && <div role="alert" className="text-v2-base text-[var(--v2-bad)]">{error}</div>}
      {!policy && !error && <div className="text-v2-base text-[var(--v2-muted)]">Reading the ticket settings…</div>}
      {policy && <Section title="New tickets" flush sub="Projects you have not changed approve automatically. Switching a project to automatic also releases the tickets already waiting there.">
        {rows.map(name => <TicketRow key={name} name={name} mode={policy.modes[name] ?? "auto"} locked={policy.locked.has(name)}
          busy={saving !== null} saved={saved === name} onPick={mode => void choose(name, mode)} />)}
        {!rows.length && <div className="px-[14px] py-3 text-v2-body text-[var(--v2-muted)]">No project matches that name.</div>}
      </Section>}
    </div>
  );
}

function TicketRow({ name, mode, locked, busy, saved, onPick }: {
  name: string; mode: CaptureMode; locked: boolean; busy: boolean; saved: boolean; onPick: (mode: "auto" | "ask") => void;
}) {
  const note = locked ? "A stand-in orchestrator covers this project while your Mac is away. It only works tickets you approve."
    : mode === "roster" ? "Tickets from people added to this project skip approval. Anyone else's wait for you." : null;
  return (
    <div data-settings-control={name} className="v2-settings-row flex flex-wrap items-center gap-2 border-b border-[var(--v2-edge)] last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="text-v2-base font-medium text-[var(--v2-text)]">{name}</div>
        {note && <div className="mt-0.5 text-v2-body text-[var(--v2-muted)]">{note}</div>}
        {saved && <div role="status" className="mt-0.5 text-v2-body text-[var(--v2-ok)]">Saved.</div>}
      </div>
      <Seg<CaptureMode> label={`New tickets in ${name}`} value={locked ? "ask" : mode} onChange={next => { if (next !== mode && next !== "roster") onPick(next); }}
        options={CHOICES.map(c => ({ ...c, disabledReason: locked && c.value === "auto" ? "This project always asks" : busy ? "Saving…" : undefined }))} />
    </div>
  );
}
