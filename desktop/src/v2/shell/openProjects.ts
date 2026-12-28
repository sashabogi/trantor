// #14589: the rail's "Open projects" — the projects the operator opened, in the order they opened
// them. State never reorders the list; closing only takes a project out of this window's set and
// never stops its orchestrator. One mark per row, by a fixed precedence (artboard 29 §B).
import { retryText, type Retry } from "../../shared/retry";
import { watchProjectStarts } from "./capture";
import { useCallback, useEffect, useRef, useState } from "react";

export const OPEN_KEY = "trantor.v2.rail.open";

/** Decodes the stored JSON into the ordered names; a non-array is no stored order. */
function decodeOpen(raw: string): string[] | null {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return null;
  const names: string[] = parsed.filter(p => p !== "" && String(p) === p);
  return [...new Set(names)];
}

/** The stored order, or null when nothing (valid) is stored yet: first run seeds it. */
export function readOpen(): string[] | null {
  try {
    const raw = localStorage.getItem(OPEN_KEY);
    return raw === null ? null : decodeOpen(raw);
  } catch { return null; }
}

function writeOpen(names: string[]) {
  try { localStorage.setItem(OPEN_KEY, JSON.stringify(names)); } catch { /* storage blocked */ }
}

/** Appends what is not there yet; never moves what is. */
export function appendOpen(open: string[], names: string[]): string[] {
  const fresh = names.filter((n, i) => n && !open.includes(n) && names.indexOf(n) === i);
  return fresh.length ? [...open, ...fresh] : open;
}

/**
 * #14675: the open set reordered to follow the committed priority order. Only projects already
 * open move; ones the priority list lacks keep their relative order after the prioritised ones.
 */
export function adoptOrder(open: string[], order: string[]): string[] {
  const ranked = order.filter((n, i) => open.includes(n) && order.indexOf(n) === i);
  const out = [...ranked, ...open.filter(n => !ranked.includes(n))];
  return out.every((n, i) => n === open[i]) ? open : out;
}

/** Stores the priority order as the rail's open order; the rail reads it on its next mount. */
export function persistOpenOrder(order: string[]) {
  const cur = readOpen();
  if (cur === null) return;
  const next = adoptOrder(cur, order);
  if (next !== cur) writeOpen(next);
}

/** Who takes over when `closing` leaves the set: the next row, else the one above, else nobody. */
export function nextAfterClose(open: string[], closing: string): string | undefined {
  const i = open.indexOf(closing);
  if (i < 0) return undefined;
  return open[i + 1] ?? open[i - 1];
}

/**
 * The ordered open set; `viewing` appends `active` when not yet open. With nothing stored it seeds
 * from live orchestrators plus `active` until the first close (the live snapshot lands late).
 */
export function useOpenProjects(active: string, viewing: boolean, live: string[]) {
  const [open, setOpen] = useState<string[]>(() => readOpen() ?? []);
  const seeding = useRef(readOpen() === null);
  const update = useCallback((next: (cur: string[]) => string[]) => {
    setOpen(cur => {
      const out = next(cur);
      if (out !== cur) writeOpen(out);
      return out;
    });
  }, []);
  useEffect(() => watchProjectStarts(name => update(cur => appendOpen(cur, [name]))), [update]);
  const liveKey = live.join("\n");
  useEffect(() => {
    if (!seeding.current) return;
    const seed = [...live, active].filter(Boolean);
    if (seed.length) update(cur => appendOpen(cur, seed));
    // liveKey stands in for live: a fresh array with the same names is no change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveKey, active, update]);
  useEffect(() => {
    if (viewing && active) update(cur => appendOpen(cur, [active]));
  }, [viewing, active, update]);
  const close = useCallback((name: string) => {
    seeding.current = false;
    update(cur => (cur.includes(name) ? cur.filter(n => n !== name) : cur));
  }, [update]);
  const closeOthers = useCallback((keep: string) => {
    seeding.current = false;
    update(cur => (cur.length === 1 && cur[0] === keep ? cur : [keep]));
  }, [update]);
  return { open, close, closeOthers };
}

export type RailMarkKind = "decisions" | "failed" | "waiting" | "working" | "done" | "idle" | "live" | "stopped";
export type RailMark = { kind: RailMarkKind; count?: number; retry?: Retry };

/**
 * What the rail knows about one project; `live` is a registered orchestrator. `working`, `failed`
 * and `doneUnseen` are optional, as no per-project source feeds them yet: no `working` reads "live".
 */
export type RailSignals = { decisions: number; live: boolean; working?: boolean; failed?: boolean; doneUnseen?: boolean; retry?: Retry };

/** Exactly one mark: needs you > failed > waiting for its API > working > done-not-seen > idle > stopped. */
export function pickMark(s: RailSignals): RailMark {
  if (s.decisions > 0) return { kind: "decisions", count: s.decisions };
  if (s.failed) return { kind: "failed" };
  if (s.live && s.working && s.retry) return { kind: "waiting", retry: s.retry };
  if (s.live && s.working) return { kind: "working" };
  if (s.doneUnseen) return { kind: "done" };
  if (s.live) return { kind: s.working === false ? "idle" : "live" };
  return { kind: "stopped" };
}

export function markLabel(m: RailMark): string {
  switch (m.kind) {
    case "decisions": return m.count === 1 ? "1 decision" : `${m.count} decisions`;
    case "failed": return "Turn failed";
    case "waiting": return m.retry ? retryText(m.retry) : "Waiting";
    case "working": return "Working";
    case "done": return "Done, not seen";
    case "idle": return "Idle";
    case "live": return "Orchestrator running";
    case "stopped": return "Stopped";
  }
}

/** Per-project human decisions. #14590 supplies the shared count; until it lands the rail shows none. */
export type DecisionsFor = (project: string) => number;
export const noDecisions: DecisionsFor = () => 0;
