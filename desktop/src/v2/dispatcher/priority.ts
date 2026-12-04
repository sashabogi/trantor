// #14675 (B8): project priority and deadlines written by CAS, plus R14's exact weight; shapes
// mirror B0 (lib/dispatcher/schemas.mjs). Until B6's routes, writes go to shared local storage.
import { useCallback, useEffect, useMemo, useState } from "react";

/** B0 ProjectScheduleSchema. */
export type ProjectSchedule = {
  project: string; priorityRevision: number; sidebarIndex: number; deadlineMs: number | null;
  readySinceMs: number | null; fairnessWaitSinceMs: number | null;
};
/** B0 PolicySchema.ranking. */
export type Ranking = {
  tieRatioPpm: number; priorityBasesPpm: number[]; deadlineHorizonMs: number;
  agingPerHourPpm: number; agingCapPpm: number;
};
/** The built-in ranking from configs/dispatcher-policy.json. */
export const DEFAULT_RANKING: Ranking = {
  tieRatioPpm: 1_100_000, priorityBasesPpm: [1_000_000, 700_000, 500_000, 350_000, 250_000],
  deadlineHorizonMs: 172_800_000, agingPerHourPpm: 50_000, agingCapPpm: 2_000_000,
};
/** R14: the weight is capped at 4. */
export const WEIGHT_CAP_PPM = 4_000_000;
const PPM = 1_000_000;
const HOUR_MS = 3_600_000;

export type Weight = { basePpm: number; deadlineFactor: 1 | 2; agingPpm: number; weightPpm: number; capped: boolean };

/**
 * R14 priority weight in integer ppm: base (by sidebar position) × deadline (2 inside the
 * horizon, overdue included) × aging (1 + rate per hour waited, capped), the product capped.
 */
export function r14Weight(
  s: Pick<ProjectSchedule, "sidebarIndex" | "deadlineMs" | "readySinceMs">, nowMs: number, ranking: Ranking = DEFAULT_RANKING,
): Weight {
  const bases = ranking.priorityBasesPpm;
  const basePpm = bases[Math.min(s.sidebarIndex, bases.length - 1)] ?? PPM;
  const deadlineFactor = s.deadlineMs !== null && nowMs >= s.deadlineMs - ranking.deadlineHorizonMs ? 2 : 1;
  const waitedMs = s.readySinceMs === null ? 0 : Math.max(0, nowMs - s.readySinceMs);
  const agingPpm = Math.min(ranking.agingCapPpm, PPM + Math.floor((ranking.agingPerHourPpm * waitedMs) / HOUR_MS));
  const raw = Math.floor((basePpm * deadlineFactor * agingPpm) / PPM);
  return { basePpm, deadlineFactor, agingPpm, weightPpm: Math.min(raw, WEIGHT_CAP_PPM), capped: raw > WEIGHT_CAP_PPM };
}

/** ppm as an exact decimal, trailing zeros dropped: 1_400_000 -> "1.4", 1_234_567 -> "1.234567". */
export function formatPpm(ppm: number): string {
  const whole = Math.floor(ppm / PPM);
  const frac = String(ppm % PPM).padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

export function weightTitle(w: Weight): string {
  const parts = `${formatPpm(w.basePpm)} base × ${w.deadlineFactor} deadline × ${formatPpm(w.agingPpm)} aging`;
  return `${parts} = ${formatPpm(w.weightPpm)}${w.capped ? " (capped at 4)" : ""}`;
}

/** One stored version of the whole schedule; `revision` is the CAS token. */
export type ScheduleState = { revision: number; projects: ProjectSchedule[] };
export type WriteResult =
  | { ok: true; state: ScheduleState }
  | { ok: false; code: "schedule_changed"; current: ScheduleState };

/** The seam B6 implements against the hub. Every write names the revision it read. */
export interface ScheduleClient {
  read(): Promise<ScheduleState>;
  writeOrder(expectedRevision: number, order: string[]): Promise<WriteResult>;
  writeDeadline(expectedRevision: number, project: string, deadlineMs: number | null): Promise<WriteResult>;
  /** Calls back when someone else commits; returns the unsubscribe. */
  subscribe(onChange: () => void): () => void;
}

const EMPTY: ScheduleState = { revision: 0, projects: [] };

function blank(project: string, sidebarIndex: number): ProjectSchedule {
  return { project, priorityRevision: 0, sidebarIndex, deadlineMs: null, readySinceMs: null, fairnessWaitSinceMs: null };
}

/** Applies a full order: listed projects take their positions, unlisted ones keep relative order after them. */
export function applyOrder(state: ScheduleState, order: string[]): ScheduleState {
  const byName = new Map(state.projects.map(p => [p.project, p]));
  const names = [...new Set(order.filter(Boolean))];
  const rest = sortedNames(state).filter(n => !names.includes(n));
  const projects = [...names, ...rest].map((name, i) => {
    const cur = byName.get(name) ?? blank(name, i);
    return cur.sidebarIndex === i && byName.has(name) ? cur : { ...cur, sidebarIndex: i, priorityRevision: cur.priorityRevision + 1 };
  });
  return { revision: state.revision + 1, projects };
}

export function applyDeadline(state: ScheduleState, project: string, deadlineMs: number | null): ScheduleState {
  const has = state.projects.some(p => p.project === project);
  const base = has ? state.projects : [...state.projects, blank(project, state.projects.length)];
  return {
    revision: state.revision + 1,
    projects: base.map(p => (p.project === project ? { ...p, deadlineMs, priorityRevision: p.priorityRevision + 1 } : p)),
  };
}

export function sortedNames(state: ScheduleState): string[] {
  return [...state.projects].sort((a, b) => a.sidebarIndex - b.sidebarIndex || (a.project < b.project ? -1 : 1)).map(p => p.project);
}

export const SCHEDULE_KEY = "trantor.v2.dispatcher.schedule";

function decodeState(raw: string | null): ScheduleState {
  if (raw === null) return EMPTY;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || !Object.prototype.hasOwnProperty.call(parsed, "revision")) return EMPTY;
    // SAFETY: written only by encodeState below with the ScheduleState shape.
    const state = parsed as ScheduleState;
    return Number.isInteger(state.revision) && Array.isArray(state.projects) ? state : EMPTY;
  } catch { return EMPTY; }
}

/**
 * Pre-B6 client: CAS over this machine's storage. Every app window reads the same key and the
 * browser's storage event tells the others a write landed, so a stale editor is refused.
 */
export function localScheduleClient(storage: Storage = localStorage, target: Pick<Window, "addEventListener" | "removeEventListener"> = window): ScheduleClient {
  const load = () => decodeState(storage.getItem(SCHEDULE_KEY));
  const commit = (expected: number, next: (cur: ScheduleState) => ScheduleState): WriteResult => {
    const cur = load();
    if (cur.revision !== expected) return { ok: false, code: "schedule_changed", current: cur };
    const state = next(cur);
    storage.setItem(SCHEDULE_KEY, JSON.stringify(state));
    return { ok: true, state };
  };
  return {
    read: async () => load(),
    writeOrder: async (expected, order) => commit(expected, cur => applyOrder(cur, order)),
    writeDeadline: async (expected, project, deadlineMs) => commit(expected, cur => applyDeadline(cur, project, deadlineMs)),
    subscribe: onChange => {
      const listener = (e: StorageEvent) => { if (e.key === SCHEDULE_KEY) onChange(); };
      target.addEventListener("storage", listener);
      return () => target.removeEventListener("storage", listener);
    },
  };
}

export type PriorityRow = { project: string; schedule: ProjectSchedule; weight: Weight };

/** Rows for the open projects: scheduled order first, newly opened projects after, in open order. */
export function priorityRows(state: ScheduleState, open: string[], nowMs: number, ranking: Ranking = DEFAULT_RANKING): PriorityRow[] {
  const byName = new Map(state.projects.map(p => [p.project, p]));
  const ordered = [...sortedNames(state).filter(n => open.includes(n)), ...open.filter(n => !byName.has(n))];
  return ordered.map((project, i) => {
    // The weight follows the position the operator sees, which is what the next write commits.
    const schedule = { ...(byName.get(project) ?? blank(project, i)), sidebarIndex: i };
    return { project, schedule, weight: r14Weight(schedule, nowMs, ranking) };
  });
}

export function moveName(names: string[], from: number, to: number): string[] {
  if (from === to || from < 0 || from >= names.length || to < 0 || to >= names.length) return names;
  const out = [...names];
  const [item] = out.splice(from, 1);
  out.splice(to, 0, item);
  return out;
}

export const CONFLICT_NOTICE = "Another editor changed the priority first. Reloaded their order; drag again if you still want yours.";

/** The schedule as one editor sees it: reads, CAS writes, and a reload when it loses. */
export function usePrioritySchedule(client: ScheduleClient, open: string[], nowMs: number, onOrder?: (order: string[]) => void) {
  const [state, setState] = useState<ScheduleState>(EMPTY);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const reload = useCallback(async () => { setState(await client.read()); }, [client]);
  useEffect(() => {
    void reload();
    return client.subscribe(() => { void reload(); });
  }, [client, reload]);
  const rows = useMemo(() => priorityRows(state, open, nowMs), [state, open, nowMs]);
  const settle = useCallback((r: WriteResult) => {
    if (r.ok) { setState(r.state); setNotice(""); onOrder?.(sortedNames(r.state)); }
    else { setState(r.current); setNotice(CONFLICT_NOTICE); }
  }, [onOrder]);
  const move = useCallback(async (from: number, to: number) => {
    const names = rows.map(r => r.project);
    const order = moveName(names, from, to);
    if (order === names) return;
    setSaving(true);
    try { settle(await client.writeOrder(state.revision, order)); } finally { setSaving(false); }
  }, [client, rows, state.revision, settle]);
  const setDeadline = useCallback(async (project: string, deadlineMs: number | null) => {
    setSaving(true);
    try {
      // A row the schedule lacks would jump ahead of the unscheduled rows above it, so the
      // visible order is committed first; a lost race there stops before the deadline write.
      let revision = state.revision;
      if (rows.some(r => !state.projects.some(p => p.project === r.project))) {
        const ordered = await client.writeOrder(revision, rows.map(r => r.project));
        if (!ordered.ok) { settle(ordered); return; }
        revision = ordered.state.revision;
      }
      settle(await client.writeDeadline(revision, project, deadlineMs));
    } finally { setSaving(false); }
  }, [client, rows, state, settle]);
  return { rows, revision: state.revision, notice, saving, move, setDeadline, reload };
}
