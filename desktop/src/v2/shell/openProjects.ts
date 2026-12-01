// #14589: the rail's "Open projects" — the projects the operator opened, in the order they opened
// them. State never reorders the list; closing only takes a project out of this window's set and
// never stops its orchestrator. One mark per row, by a fixed precedence (artboard 29 §B).
import { useCallback, useEffect, useRef, useState } from "react";

export const OPEN_KEY = "trantor.v2.rail.open";

/** The stored order, or null when nothing (valid) is stored yet: first run seeds it. */
export function readOpen(): string[] | null {
  try {
    const raw = localStorage.getItem(OPEN_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return [...new Set(parsed.filter((p): p is string => typeof p === "string" && p.length > 0))];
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

/** Who takes over when `closing` leaves the set: the next row, else the one above, else nobody. */
export function nextAfterClose(open: string[], closing: string): string | undefined {
  const i = open.indexOf(closing);
  if (i < 0) return undefined;
  return open[i + 1] ?? open[i - 1];
}

/**
 * The ordered open set. `active` is the project on screen; `viewing` is true while a project lens
 * shows it, which is what opening a project means, so navigating to one not yet open appends it.
 * With nothing stored, the set seeds from the live orchestrators plus the active project, and keeps
 * taking in live projects for this session until the operator first closes one, because the live
 * snapshot lands a poll after the saved active project does.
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

export type RailMarkKind = "decisions" | "failed" | "working" | "done" | "idle" | "live" | "stopped";
export type RailMark = { kind: RailMarkKind; count?: number };

/**
 * What the rail knows about one project. `live` is a registered orchestrator (live_orchestrators).
 * `working`, `failed` and `doneUnseen` are optional: no per-project source feeds them today, and
 * a live project with no `working` signal reads as "live" (running) rather than a guessed state.
 */
export type RailSignals = { decisions: number; live: boolean; working?: boolean; failed?: boolean; doneUnseen?: boolean };

/** Exactly one mark: needs you > failed > working > done-not-seen > idle > stopped. */
export function pickMark(s: RailSignals): RailMark {
  if (s.decisions > 0) return { kind: "decisions", count: s.decisions };
  if (s.failed) return { kind: "failed" };
  if (s.live && s.working) return { kind: "working" };
  if (s.doneUnseen) return { kind: "done" };
  if (s.live) return { kind: s.working === false ? "idle" : "live" };
  return { kind: "stopped" };
}

export function markLabel(m: RailMark): string {
  switch (m.kind) {
    case "decisions": return m.count === 1 ? "1 decision" : `${m.count} decisions`;
    case "failed": return "Turn failed";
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
