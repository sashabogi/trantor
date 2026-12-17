import { recordingLabel } from "../../../shared/captureOrigin";
import { Icon as UIIcon } from "../../ui/Icon";
// One card on the board: the artboard's face, with sub-agents rolled up underneath (#13989).
import { useState } from "react";
import { ChevronDown, ChevronRight, Gauge } from "lucide-react";
import type { Card } from "../../../shared/api/client";
import type { PresenceState } from "../../../shared/presence";
import { cleanTitle } from "../../../shared/Avatar";
import { Avatar } from "../../ui/Avatar";
import { Button } from "../../ui/Button";
import { Chip, type ChipTone } from "../../ui/Chip";
import { StatusGlyph, type StatusGlyphKind } from "../../ui/StatusGlyph";
import type { Presence } from "../../ui/identity";
import { dictGet } from "../../../shared/dict";
import { ageDays, agoShort, checklistOf, drillState, type BoardCard } from "./model";

const DIFFICULTY_COLOR = { easy: "var(--v2-ok)", medium: "var(--v2-medium)", hard: "var(--v2-bad)" } as const satisfies Record<string, string>;
const STATUS_TONE = { todo: "neutral", doing: "info", testing: "warn", done: "ok", failed: "bad", blocked: "bad", stale: "neutral" } as const satisfies Record<string, ChipTone>;
const STATUS_GLYPH = { todo: "idle", doing: "working", testing: "needs", done: "done", failed: "failed", blocked: "idle", stale: "idle" } as const satisfies Record<string, StatusGlyphKind>;

export function CardStatus({ status }: { status: string }) {
  return <Chip tone={dictGet(STATUS_TONE, status) ?? "neutral"} icon={<StatusGlyph status={dictGet(STATUS_GLYPH, status) ?? "idle"} size={12} />}>{status}</Chip>;
}

export function toPresence(p?: PresenceState): Presence | undefined {
  if (!p) return undefined;
  return p === "busy" ? "working" : p === "idle" ? "ready" : "offline";
}

export type NextStep = { label: string; title: string; run: () => void };

export type CardFaceProps = {
  card: BoardCard;
  presence?: PresenceState;
  selected: boolean;
  approval?: React.ReactNode;
  next?: NextStep;
  subagents?: Card[];
  forceOpenSubagents?: boolean;
  onOpen: (id: number) => void;
};

function DifficultyDot({ difficulty }: { difficulty?: string }) {
  const color = difficulty ? dictGet(DIFFICULTY_COLOR, difficulty) : undefined;
  return <span role="img" aria-label={difficulty ?? "no difficulty set"} title={difficulty ?? "no difficulty set"} style={{ color: color ?? "var(--v2-muted)" }}>
    <UIIcon icon={Gauge} size={12} />
  </span>;
}

function ChecklistBar({ card }: { card: Card }) {
  const c = checklistOf(card);
  if (!c) return null;
  return (
    <span title={`${c.done} of ${c.total} acceptance items met`} className="inline-flex items-center gap-[5px] text-v2-small text-[var(--v2-muted)]">
      <span className="inline-block h-[3px] w-7 rounded-sm bg-[var(--v2-hover)]">
        <span className="block h-[3px] rounded-sm bg-[var(--v2-accent)]" style={{ width: `${(c.done / c.total) * 100}%` }} />
      </span>
      {c.done}/{c.total}
    </span>
  );
}

function DrillBadge({ card }: { card: BoardCard }) {
  const s = drillState(card);
  if (s === "owed") return <span title="drill owed: done is refused until it runs" className="inline-flex items-center gap-1 text-v2-small text-[var(--v2-warn)]"><StatusGlyph status="needs" size={12} />drill</span>;
  if (s === "none") return <span title="no drill line on the card: done is refused until one is added" className="inline-flex items-center gap-1 text-v2-small text-[var(--v2-bad)]"><StatusGlyph status="failed" size={12} />no drill line</span>;
  if (s === "set") return <span title="a drill line is on the card" className="inline-flex items-center gap-1 text-v2-small text-[var(--v2-ok)]"><StatusGlyph status="done" size={12} />drill</span>;
  return null;
}

function Subagents({ items, forceOpen, onOpen }: { items: Card[]; forceOpen: boolean; onOpen: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  const shown = open || forceOpen;
  const runs = items.reduce((n, c) => n + Math.max(1, Number(c.count ?? 1) || 1), 0);
  return (
    <div className="flex flex-col gap-1">
      <button type="button" aria-expanded={shown} onClick={e => { e.stopPropagation(); setOpen(o => !o); }}
        className="v2-hover flex items-center gap-1.5 rounded-md border-0 bg-transparent px-1 py-0.5 text-left text-v2-small text-[var(--v2-muted)]">
        {shown ? <UIIcon icon={ChevronDown} size={14} aria-hidden /> : <UIIcon icon={ChevronRight} size={14} aria-hidden />}{items.length} sub-agent{items.length === 1 ? "" : "s"} · {runs} run{runs === 1 ? "" : "s"}
      </button>
      {shown && items.map(k => (
        <button key={k.id} type="button" onClick={e => { e.stopPropagation(); onOpen(k.id); }}
          className="v2-hover flex items-center gap-1.5 rounded-md border-0 bg-transparent px-1 py-0.5 text-left text-v2-small text-[var(--v2-text-2)]">
          <span className="min-w-0 flex-1 truncate">{k.summary || cleanTitle(k.title)}</span>
          <span className="v2-mono shrink-0 text-v2-micro text-[var(--v2-muted)]">{k.agentType ?? k.status}</span>
        </button>
      ))}
    </div>
  );
}

/** The lane-head roll-up for sub-agents whose parent session card is not on the board. */
export function SubagentRollup({ items, forceOpen, onOpen }: { items: Card[]; forceOpen: boolean; onOpen: (id: number) => void }) {
  if (!items.length) return null;
  return <Subagents items={items} forceOpen={forceOpen} onOpen={onOpen} />;
}

export function CardFace({ card, presence, selected, approval, next, subagents, forceOpenSubagents, onOpen }: CardFaceProps) {
  const seat = card.workedBy || card.assignee;
  const age = card.status === "todo" ? ageDays(card) : 0;
  const aged = age > 7;
  return (
    <article data-card={card.id} data-selected={selected || undefined}
      className={`v2-density-card relative flex flex-col rounded-lg border ${selected ? "border-[var(--v2-accent)] bg-[var(--v2-card-selected)]" : "border-[var(--v2-edge)] bg-[var(--v2-card)]"}`}>
      {selected && <span data-selection-bar aria-hidden className="absolute bottom-2 left-0 top-2 w-[3px] rounded-full bg-[var(--v2-accent)]" />}
      <button type="button" onClick={() => onOpen(card.id)} aria-label={`Open card #${card.id}`} data-nav=""
        className="flex cursor-pointer items-start gap-[7px] border-0 bg-transparent p-0 text-left leading-[var(--v2-density-leading)] text-[var(--v2-text)]">
        <DifficultyDot difficulty={card.difficulty} />
        <span title={card.summary || cleanTitle(card.title)} className="min-w-0 flex-1 truncate text-v2-base">{card.summary || cleanTitle(card.title)}</span>
        <span className="v2-mono shrink-0 text-v2-small text-[var(--v2-faint)]">#{card.id}</span>
      </button>
      {card.source === "capture" && <span className="truncate text-v2-small text-[var(--v2-muted)]">{recordingLabel([card])}</span>}
      <div data-card-meta className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {seat && <Avatar name={seat} size={18} presence={toPresence(presence)} surface="var(--v2-card)" />}
        {card.model && <span className="v2-mono whitespace-nowrap text-v2-small text-[var(--v2-muted)]">{card.model}</span>}
        <CardStatus status={card.status} />
        <ChecklistBar card={card} />
        <DrillBadge card={card} />
        {aged && <Chip tone={age >= 14 ? "warn" : "neutral"} title="untouched for over a week; the reaper stales it at 14d">{age}d in todo</Chip>}
        <span title="last touched" className="min-w-0 flex-1 text-v2-small text-[var(--v2-faint)]">{card.status === "todo" ? `idle ${agoShort(card)}` : agoShort(card)}</span>
        {approval ?? (next && (
          <Button size="sm" variant="secondary" title={next.title} onClick={next.run} className="whitespace-nowrap">
            {next.label}
          </Button>
        ))}
      </div>
      {subagents && subagents.length > 0 && <Subagents items={subagents} forceOpen={!!forceOpenSubagents} onOpen={onOpen} />}
    </article>
  );
}
