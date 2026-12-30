import { useCallback, useEffect, useRef, useState } from "react";
import type { MapApi, MapNamer, MapStatus } from "./api";

export const MAKING_MS = 3_000;
/** How many answers a started run may take to show up before the screen says it did not start. */
const WAITS = 5;
type Known = { project: string; status: MapStatus | null; error: string; waits: number };

/** The next state after an answer; `waits` counts down until the run that was started is seen. */
function heard(old: Known, project: string, status: MapStatus): Known {
  const before = old.project === project ? old.status : null, waits = old.project === project ? old.waits : 0;
  const seen = status.state === "making" || status.map?.madeAt !== before?.map?.madeAt || status.error !== before?.error;
  return { project, status, waits: seen ? 0 : Math.max(0, waits - 1), error: waits === 1 && !seen && !status.error ? "It did not start. Try again." : "" };
}
/** Reads the map once, and again while one is being made and this window is in sight, never twice at a time. */
export function useProjectMap(api: MapApi, project: string) {
  const [state, setState] = useState<Known>({ project, status: null, error: "", waits: 0 });
  const [run, setRun] = useState(0), again = useCallback(() => setRun(n => n + 1), []), asking = useRef(false);
  const mine = state.project === project, starting = mine && state.waits > 0;
  const making = mine && state.status?.state === "making";
  useEffect(() => {
    let alive = true;
    asking.current = true;
    api.show(project).then(
      status => { if (alive) { asking.current = false; setState(s => heard(s, project, status)); } },
      // What was read before stays: one lost answer must not take the map away.
      (error: Error | string) => { if (alive) { asking.current = false; setState(s => ({ project, status: s.project === project ? s.status : null, waits: 0, error: error instanceof Error ? error.message : String(error) })); } });
    return () => { alive = false; };
  }, [api, project, run]);
  useEffect(() => {
    if (!making && !starting) return;
    const timer = setInterval(() => { if (!asking.current && document.visibilityState !== "hidden") again(); }, MAKING_MS);
    return () => clearInterval(timer);
  }, [making, starting, again]);
  const start = async (what: "make" | "update", namer?: MapNamer) => {
    try { await (what === "make" ? api.make(project, namer) : api.update(project)); setState(s => ({ ...s, error: "", waits: WAITS })); again(); }
    catch (error) { setState(s => ({ ...s, error: error instanceof Error ? error.message : String(error) })); }
  };
  const status = mine ? state.status : null;
  return { status: status && starting ? { ...status, state: "making" as const, progress: null } : status, error: mine ? state.error : "", start, again };
}
