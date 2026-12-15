import { Icon as UIIcon } from "../../ui/Icon";
// Pieces both Working views share: the card chip, the may-do chip, and the seat's icon actions (#13986).
import { Circle, Unplug, Eye, MessageSquare, SlidersHorizontal } from "lucide-react";
import type { Navigate } from "../../routes";
import { StatusGlyph } from "../../ui/StatusGlyph";
import { PRESENCE_LABEL } from "../../ui/identity";
import { Chip } from "../../ui/Chip";
import { IconButton } from "../../ui/IconButton";
import { seatLabel } from "../../ui/identity";
import type { Seat } from "./model";

export function CardChip({ seat }: { seat: Seat }) {
  if (!seat.card) return <span className="text-v2-body text-[var(--v2-muted)]">{seat.status || "no card"}</span>;
  return (
    <span className="min-w-0 truncate text-v2-base text-[var(--v2-text)]">
      <span className="v2-mono text-[var(--v2-accent)]">#{seat.card.id}</span> {seat.card.title}
    </span>
  );
}

/** The autonomy level the overseer holds for the seat's project; absent means the hub reports none. */
export function MayDo({ level }: { level: number | undefined }) {
  if (level === undefined) return null;
  return <Chip title={`Autonomy level ${level} for this project, set by the overseer policy`}>Autonomy {level}</Chip>;
}

export function SeatActions({ seat, onNavigate }: { seat: Seat; onNavigate: Navigate }) {
  const name = seatLabel(seat.session);
  return (
    <span className="flex shrink-0 items-center gap-0.5">
      <IconButton label={`Watch ${name} live`} title="Watch live: open its terminal and changes" onClick={() => onNavigate("workspace", seat.project)}>
        <UIIcon icon={Eye} size={14} aria-hidden />
      </IconButton>
      <IconButton label={`Message ${name}`} title="Send it a message" onClick={() => onNavigate("bus", seat.project)}>
        <UIIcon icon={MessageSquare} size={14} aria-hidden />
      </IconButton>
      {/* #14268: swap and stop live on the Agents screen, so this opens it instead of a dead pair of buttons */}
      <IconButton label={`Manage ${name}`} title="Swap or stop this seat on the Agents screen" onClick={() => onNavigate("agents", seat.project)}>
        <UIIcon icon={SlidersHorizontal} size={14} aria-hidden />
      </IconButton>
    </span>
  );
}

export function SeatStatus({ seat }: { seat: Seat }) {
  return <span className="inline-flex items-center gap-1 text-v2-small text-[var(--v2-muted)]">
    {seat.presence === "ready" ? <UIIcon icon={Circle} size={14} aria-hidden /> : seat.presence === "offline" ? <UIIcon icon={Unplug} size={14} aria-hidden /> : <StatusGlyph status={seat.presence === "working" ? "working" : "needs"} size={14} />}
    {PRESENCE_LABEL[seat.presence]}
  </span>;
}
