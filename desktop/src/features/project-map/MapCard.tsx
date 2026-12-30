import { memo } from "react";
import { Blocks, Database, Globe, Monitor, Server, Wrench, type LucideIcon } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { CARD, type CardSize, type Placed } from "./mapLayout";
import { cardText, counted, KIND_ONE, sizeText, type MapPart, type PartKind } from "./model";

export const KIND_ICON = { app: Monitor, server: Server, library: Blocks, tool: Wrench, data: Database, outside: Globe } as const satisfies Record<PartKind, LucideIcon>;
export function KindSign({ kind }: { kind: PartKind }) {
  return <span className="pmap-sign" data-kind={kind} aria-hidden><Icon icon={KIND_ICON[kind]} size={14} /></span>;
}
export const NO_SUMMARY = "What this does could not be found out.";

export type CardLook = "calm" | "picked" | "linked" | "marked" | "aside";
/** Name and purpose are always there; only the room around them changes. */
export const MapCard = memo(function MapCard({ part, inner, changed, at, size, look, first, pick, open }: {
  part: MapPart; inner: number; changed: number; at: Placed; size: CardSize; look: CardLook; first: boolean; pick: (id: string) => void; open: (id: string) => void;
}) {
  const tight = size === "small", amount = sizeText(part, changed);
  return <button type="button" className="pmap-card" data-part={part.id} data-look={look} data-kind={part.kind} data-tight={tight || undefined} tabIndex={first ? 0 : -1}
    aria-pressed={look === "picked"} title={part.summary || undefined} aria-label={[`${part.name}, ${KIND_ONE[part.kind]}`, (part.summary || NO_SUMMARY).replace(/\.$/, ""), amount].filter(Boolean).join(". ")}
    style={{ left: at.x, top: at.y, width: at.w, height: at.h }} onClick={() => pick(part.id)} onDoubleClick={() => open(part.id)}>
    <span className="pmap-card-name"><KindSign kind={part.kind} /><strong>{part.name}</strong>{tight && changed > 0 && <small className="pmap-changed" />}</span>
    <span className="pmap-card-text" style={{ WebkitLineClamp: CARD[size].lines }}>{part.summary ? cardText(part, CARD[size].room) : NO_SUMMARY}</span>
    {!tight && <span className="pmap-card-foot"><small className={changed ? "pmap-changed" : undefined}>{amount}</small>{inner > 0 && <small>{counted(inner, "part")}</small>}</span>}
  </button>;
});
