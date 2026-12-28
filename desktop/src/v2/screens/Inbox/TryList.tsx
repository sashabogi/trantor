import type { TryRow } from "../../../shared/api/needsYou";
import { NavRow } from "../../ui/NavRow";
import { Button, ProjectTile } from "../../index";

export function TryList({ rows, selected, onSelect, onUndo }: {
  rows: TryRow[]; selected: string | null; onSelect: (key: string) => void; onUndo: (row: TryRow) => void;
}) {
  const projects = [...new Set(rows.map(row => row.project))].sort();
  return <section aria-label="To try when you have time" className="border-t border-[var(--v2-edge)] py-3">
    <h2 className="m-0 flex items-center justify-between px-3.5 pb-2 text-v2-small font-semibold uppercase tracking-[0.08em] text-[var(--v2-muted)]">
      <span>To try when you have time</span><span>{rows.filter(row => !row.deferredUntil).length}</span>
    </h2>
    {projects.map(project => {
      const group = rows.filter(row => row.project === project);
      return <div key={project} data-try-project={project} className="pb-2">
        <h3 className="m-0 flex items-center gap-2 px-3.5 py-1.5 text-v2-body font-semibold">
          <ProjectTile name={project} size={18} /><span className="flex-1">{project}</span>
          <span className="font-normal text-[var(--v2-muted)]">{group.filter(row => !row.deferredUntil).length}</span>
        </h3>
        {group.map(row => <div key={row.id} className="flex items-center">
          <NavRow data-nav="" data-inbox-key={row.id} selected={selected === row.id} aria-pressed={selected === row.id}
            onClick={() => onSelect(row.id)} className="flex min-w-0 flex-1 items-center gap-3 border-0 py-1.5 pr-3.5 pl-10 text-left text-v2-base">
            <span className="min-w-0 flex-1"><span className="block truncate">{row.title}</span>
              {row.deferredUntil && <span className="text-v2-small text-[var(--v2-muted)]">Kept for later</span>}</span>
            {!row.deferredUntil && row.detail.build && <span className="max-w-[40%] truncate text-v2-small text-[var(--v2-muted)]">{row.detail.build}</span>}
          </NavRow>
          {row.deferredUntil && <Button variant="quiet" onClick={() => onUndo(row)}>Undo</Button>}
        </div>)}
      </div>;
    })}
    {!rows.length && <p className="px-3.5 text-v2-body text-[var(--v2-muted)]">Nothing to try right now.</p>}
  </section>;
}
