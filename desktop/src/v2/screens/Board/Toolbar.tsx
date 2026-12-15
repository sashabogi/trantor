import { Icon as UIIcon } from "../../ui/Icon";
// View switch, search, seat filters and quick chips above the lanes (#13989).
import { useState } from "react";
import { Plus } from "lucide-react";
import { Avatar } from "../../ui/Avatar";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Input";
import { InteractiveChip } from "../../ui/InteractiveChip";
import { Seg } from "../../ui/Seg";
import { isFiltering, NO_FILTERS, SEAT_FILTER_MAX, type Filters, type SeatGroup } from "./model";

export type View = "lanes" | "list" | "dependencies" | "seat";
const VIEWS = [
  { value: "lanes", label: "Board" },
  { value: "list", label: "List" },
  { value: "dependencies", label: "Dependencies", title: "Cards joined by what they depend on, in the order they can merge" },
  { value: "seat", label: "By seat", title: "One row per seat" },
] as const satisfies readonly { value: View; label: string; title?: string }[];

export type ToolbarProps = {
  view: View;
  onView: (v: View) => void;
  filters: Filters;
  onFilters: (f: Filters) => void;
  seats: SeatGroup[];
  counts: { needsYou: number; drillOwed: number };
  onNewCard: () => void;
};

function QuickChip({ label, count, on, onClick, title, disabledReason }: {
  label: string; count?: number; on: boolean; onClick?: () => void; title?: string; disabledReason?: string;
}) {
  return (
    <InteractiveChip size="sm" selected={on} disabledReason={disabledReason} onClick={onClick} title={title}>
      {label}{count !== undefined && <span data-count className="ml-1.5 shrink-0 tabular-nums text-v2-small text-[var(--v2-muted)]">{count}</span>}
    </InteractiveChip>
  );
}

export function Toolbar({ view, onView, filters, onFilters, seats, counts, onNewCard }: ToolbarProps) {
  const set = (patch: Partial<Filters>) => onFilters({ ...filters, ...patch });
  const [more, setMore] = useState(false);
  const isOn = (g: SeatGroup) => g.ids.some(id => filters.seats.includes(id));
  const toggleSeat = (g: SeatGroup) => set({ seats: isOn(g) ? filters.seats.filter(x => !g.ids.includes(x)) : [...filters.seats, ...g.ids] });
  const shownSeats = more ? seats : seats.slice(0, SEAT_FILTER_MAX);
  return (
    <div className="flex flex-wrap items-center gap-2.5 px-5 py-3">
      <Seg label="View" options={VIEWS} value={view} onChange={onView} />
      <div className="w-[230px] [&_label]:sr-only">
        <Input id="v2-board-search" label="Search cards" type="text" value={filters.query} onChange={e => set({ query: e.target.value })}
          onKeyDown={e => { if (e.key === "Escape" && filters.query) { e.stopPropagation(); set({ query: "" }); } }}
          placeholder="Search: text, #id, @seat" />
      </div>
      {seats.length > 0 && (
        <div role="group" aria-label="Filter by seat" className="flex items-center gap-1">
          <span className="mr-0.5 text-v2-small text-[var(--v2-muted)]">Seat</span>
          {shownSeats.map(g => {
            const on = isOn(g);
            return (
              <InteractiveChip key={g.label} size="sm" selected={on} title={`${g.label}, ${g.open} open ${g.open === 1 ? "card" : "cards"}`} aria-label={`Filter by ${g.label}`} onClick={() => toggleSeat(g)}>
                <Avatar name={g.ids[0]} size={22} /><span>{g.label}</span>
              </InteractiveChip>
            );
          })}
          {!more && seats.length > SEAT_FILTER_MAX && (
            <Button size="sm" variant="quiet" onClick={() => setMore(true)} title="Show the other seats with open cards">+{seats.length - SEAT_FILTER_MAX}</Button>
          )}
        </div>
      )}
      <QuickChip label="Needs you" count={counts.needsYou} on={filters.needsYou} onClick={() => set({ needsYou: !filters.needsYou })}
        title="Testing cards nobody is driving, and anything failed or blocked" />
      <QuickChip label="Drill owed" count={counts.drillOwed} on={filters.drillOwed} onClick={() => set({ drillOwed: !filters.drillOwed })}
        title="Every card in testing: done is refused until its drill has run" />
      <QuickChip label="Sub-agents nested" on={filters.nested} onClick={() => set({ nested: !filters.nested })}
        title="Sub-agent cards roll up under the card that spawned them" />
      {isFiltering(filters) && <Button variant="quiet" title="Show every card again" onClick={() => onFilters(NO_FILTERS)}>Clear filters</Button>}
      <span className="flex-1" />
      <Button variant="primary" icon={<UIIcon icon={Plus} size={16} />} onClick={onNewCard}>New card</Button>
    </div>
  );
}
