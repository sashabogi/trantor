// The left nav: search box, then the artboard's four groups (#13994).
import type { KeyboardEvent } from "react";
import { NavRow } from "../../ui/NavRow";
import { Input } from "../../ui/Input";
import { arrowTarget } from "../../ui/arrowKeys";
import { GROUPS, type SectionDef, type SectionId } from "./sections";

export type SettingsNavProps = {
  sections: readonly SectionDef[];
  active: SectionId;
  query: string;
  onQuery: (q: string) => void;
  onPick: (id: SectionId) => void;
};

/** #14268: Up and Down walk the section list from any section button. */
function walkSections(e: KeyboardEvent<HTMLElement>) {
  if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || !(e.target instanceof HTMLElement) || !e.target.dataset.section) return;
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-section]")];
  const to = arrowTarget(e.key, all.indexOf(e.target), all.length, true);
  if (to < 0) return;
  e.preventDefault();
  all[to]?.focus();
}

export function SettingsNav({ sections, active, query, onQuery, onPick }: SettingsNavProps) {
  return (
    <aside aria-label="Settings sections" onKeyDown={walkSections} className="v2-settings-nav flex w-[260px] shrink-0 flex-col overflow-auto border-r border-[var(--v2-edge)] bg-[var(--v2-chrome)]">
      <h1 className="m-0 px-1 text-v2-heading font-[650]">Settings</h1>
      <Input id="settings-search" label="Search settings" type="search" placeholder="Search every setting" value={query} onChange={e => onQuery(e.target.value)}
        onKeyDown={e => { if (e.key === "Escape" && query) { e.preventDefault(); onQuery(""); } else if (e.key === "ArrowDown") { e.preventDefault(); document.querySelector<HTMLElement>("[data-section]")?.focus(); } }} />
      {GROUPS.map(g => {
        const items = sections.filter(s => s.group === g);
        if (!items.length) return null;
        return (
          <div key={g} role="group" aria-label={g} className="flex flex-col gap-0.5">
            <div className="px-1 pb-1 text-v2-small font-semibold uppercase tracking-[0.08em] text-[var(--v2-muted)]">{g}</div>
            {items.map(s => (
              <NavRow key={s.id} selected={s.id === active} data-section={s.id} aria-current={s.id === active ? "page" : undefined} onClick={() => onPick(s.id)}
                className="v2-settings-nav-row flex flex-col items-start rounded-lg border-0 text-left">
                <span className="flex items-center gap-2 text-v2-base font-medium leading-[var(--v2-density-leading)]">{s.label}</span>
                <span className="text-v2-small leading-[var(--v2-density-leading)] text-[var(--v2-muted)]">{s.desc}</span>
              </NavRow>
            ))}
          </div>
        );
      })}
      {!sections.length && <p className="m-0 px-1 text-v2-body text-[var(--v2-muted)]">No setting matches that search.</p>}
    </aside>
  );
}
