import { BrandMark } from "../../../features/fleet/BrandMark";
import { Icon as UIIcon } from "../../ui/Icon";
// Plans and balances: one card per provider, the same numbers as the bottom bar (#13991).
// Plan use is a ring, as on the WorkspaceAlive status bar; the number beside it stays (#14918).
import { Gauge } from "lucide-react";
import { EmptyState } from "../../ui/EmptyState";
import { ErrorState } from "../../ui/ErrorState";
import { Ring } from "../../ui/Ring";
import { Skeleton } from "../../ui/Skeleton";
import { LoadingState } from "../../ui/Spinner";
import type { PlanCard } from "./plans";

function PlanTile({ card }: { card: PlanCard }) {
  return (
    <div data-plan={card.key} data-warn={card.warn || undefined}
      className="flex min-w-[190px] flex-1 basis-[190px] flex-col gap-[7px] rounded-xl border bg-[var(--v2-panel)] px-[14px] py-3"
      style={{ borderColor: card.warn ? "var(--v2-warn-edge)" : "var(--v2-edge)" }}>
      <div className="flex items-center gap-[7px]">
        <BrandMark icon={card.label} size={16} />
        <span className="font-semibold">{card.label}</span>
        <span className="truncate text-v2-small text-[var(--v2-muted)]">{card.kind}</span>
      </div>
      <div className="flex items-center gap-[10px]">
        {/* The ring warns exactly when the card does, so colour and copy never disagree. */}
        {card.pct != null && <Ring pct={card.pct} size={36} warnAt={card.warn ? 0 : 101} label={`${card.label} plan`} />}
        <div className={`text-v2-heading font-semibold ${card.noMeter ? "text-[var(--v2-muted)]" : card.warn ? "text-[var(--v2-warn)]" : "text-[var(--v2-text)]"}`}>{card.headline}</div>
      </div>
      <div className="text-v2-small text-[var(--v2-muted)]">{card.detail}</div>
      {card.forecast && <div data-forecast className="text-v2-small" style={{ color: card.forecast.startsWith("lasts") ? "var(--v2-ok)" : "var(--v2-warn)" }}>{card.forecast}</div>}
      {card.noMeter && <div className="text-v2-small text-[var(--v2-muted)]">this provider reports no usage meter</div>}
    </div>
  );
}

export function PlansPanel({ cards, failure, loading, onRetry }: { cards: PlanCard[]; failure: string | null; loading: boolean; onRetry: () => void }) {
  return (
    <section aria-label="Plans and balances" aria-busy={loading || undefined} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="m-0 text-v2-small font-semibold tracking-[0.08em] text-[var(--v2-muted)]">PLANS AND BALANCES</h2>
        <span className="text-v2-body text-[var(--v2-faint)]">live, one card per provider · the bottom bar shows the same numbers</span>
      </div>
      {failure && <ErrorState title="Plans unavailable" detail={failure} onRetry={onRetry} stale={cards.length > 0} />}
      {!failure && loading && (
        <div data-plans-loading><LoadingState loading label="Reading each provider's meter…" skeleton={<Skeleton lines={2} />} /></div>
      )}
      {!failure && !loading && cards.length === 0 && (
        <EmptyState inline icon={<UIIcon icon={Gauge} size={20} />} title="No providers are connected on this machine" />
      )}
      <div className="flex flex-wrap gap-[10px]">{cards.map(c => <PlanTile key={c.key} card={c} />)}</div>
    </section>
  );
}
