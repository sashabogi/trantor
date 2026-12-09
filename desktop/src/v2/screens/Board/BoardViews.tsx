import type { ReactNode } from "react";
import type { Card } from "../../../shared/api/client";
import { cleanTitle } from "../../../shared/Avatar";
import { Avatar } from "../../ui/Avatar";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { CardStatus } from "./CardFace";
import { dependencyRows, groupBySeat } from "./model";

export function SeatView({ cards, renderCard }: { cards: Card[]; renderCard: (card: Card) => ReactNode }) {
  const rows = groupBySeat(cards);
  if (!rows.length) return <EmptyState inline title="No cards match" description="Clear filters to show every card." />;
  return (
    <div className="min-h-0 flex-1 overflow-auto px-5 pb-5">
      {rows.map(row => (
        <section key={row.seat || "unassigned"} aria-label={`${row.label} cards`} className="border-t border-[var(--v2-edge)] py-3 first:border-t-0">
          <header className="mb-2 flex items-center gap-2">
            {row.seat && <Avatar name={row.seat} size={22} />}
            <h3 className="m-0 text-v2-base font-semibold">{row.label}</h3>
            <span className="text-v2-small text-[var(--v2-muted)]">{row.cards.length}</span>
          </header>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-2">{row.cards.map(renderCard)}</div>
        </section>
      ))}
    </div>
  );
}

function CardLink({ card, onOpen }: { card: Card; onOpen: (id: number) => void }) {
  return (
    <Button variant="quiet" size="sm" onClick={() => onOpen(card.id)} className="max-w-full justify-start truncate p-0 text-left">
      #{card.id} {cleanTitle(card.title)}
    </Button>
  );
}

export function DependenciesView({ cards, onOpen }: { cards: Card[]; onOpen: (id: number) => void }) {
  const rows = dependencyRows(cards);
  if (!rows.length) return <EmptyState inline title="No dependencies between open cards" description="Cards linked by a dependency will appear here." />;
  return (
    <div className="min-h-0 flex-1 overflow-auto px-5 pb-5">
      <div className="mb-2 text-v2-small text-[var(--v2-muted)]">Open cards only. “Waits on” must finish first; “Unblocks” is waiting on this card.</div>
      {rows.map(({ card, waitsOn, blocks }) => (
        <section key={card.id} aria-label={`Dependencies for card ${card.id}`} className="grid grid-cols-[minmax(180px,1fr)_minmax(180px,1fr)_minmax(180px,1fr)] gap-4 border-t border-[var(--v2-edge)] py-3">
          <div><CardLink card={card} onOpen={onOpen} /><CardStatus status={card.status} /></div>
          <div><h4 className="m-0 mb-1 text-v2-small uppercase tracking-wide text-[var(--v2-muted)]">Waits on</h4>{waitsOn.map(c => <CardLink key={c.id} card={c} onOpen={onOpen} />)}</div>
          <div><h4 className="m-0 mb-1 text-v2-small uppercase tracking-wide text-[var(--v2-muted)]">Unblocks</h4>{blocks.map(c => <CardLink key={c.id} card={c} onOpen={onOpen} />)}</div>
        </section>
      ))}
    </div>
  );
}
