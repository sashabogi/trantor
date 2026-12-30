import { useCallback, useEffect, useRef, useState } from "react";
import type { MapApi, MapNamer, MapStatus } from "./api";

export const MAKING_MS = 3_000;
/** How many answers a started run may take to show up before the screen says it did not start. */
const WAITS = 5;
/** `answered`: the number of the last reading that came back. */
type Known = { project: string; status: MapStatus | null; error: string; waits: number; answered: number };

/** The next state after an answer; `waits` counts down until the run that was started is seen. */
function heard(old: Known, project: string, status: MapStatus, answered: number): Known {
  const before = old.project === project ? old.status : null, waits = old.project === project ? old.waits : 0;
  // A run that fails at once, with the same words as the last one, is still a new run.
  const seen = status.state === "making" || (status.progress?.startedAt ?? "") !== (before?.progress?.startedAt ?? "") || status.map?.madeAt !== before?.map?.madeAt || status.error !== before?.error;
  return { project, status, answered, waits: seen ? 0 : Math.max(0, waits - 1), error: waits === 1 && !seen && !status.error ? "It did not start. Try again." : "" };
}
/** Reads the map once, again while one is being made, and when somebody comes back to this window; never twice at a time. */
export function useProjectMap(api: MapApi, project: string) {
  const [state, setState] = useState<Known>({ project, status: null, error: "", waits: 0, answered: -1 });
  const [run, setRun] = useState(0), again = useCallback(() => setRun(n => n + 1), []), asking = useRef(false);
  const mine = state.project === project, starting = mine && state.waits > 0;
  // While it runs, and while the numbers for the start page are being worked out.
  const making = mine && (state.status?.state === "making" || !!state.status?.counting);
  useEffect(() => {
    let alive = true;
    asking.current = true;
    api.show(project).then(
      status => { if (alive) { asking.current = false; setState(s => heard(s, project, status, run)); } },
      // What was read before stays: one lost answer must not take the map away.
      (error: Error | string) => { if (alive) { asking.current = false; setState(s => ({ project, answered: run, status: s.project === project ? s.status : null, waits: 0, error: error instanceof Error ? error.message : String(error) })); } });
    return () => { alive = false; };
  }, [api, project, run]);
  useEffect(() => {
    if (!making && !starting) return;
    const timer = setInterval(() => { if (!asking.current && document.visibilityState !== "hidden") again(); }, MAKING_MS);
    return () => clearInterval(timer);
  }, [making, starting, again]);
  // The work went on meanwhile: the header has to know of the new commits. A page without a map stays, its estimate is dear.
  const known = mine && !!state.status?.map;
  useEffect(() => {
    if (!known) return;
    const back = () => { if (!asking.current && document.visibilityState !== "hidden") again(); };
    window.addEventListener("focus", back); document.addEventListener("visibilitychange", back);
    return () => { window.removeEventListener("focus", back); document.removeEventListener("visibilitychange", back); };
  }, [known, again]);
  const start = async (what: "make" | "update", namer?: MapNamer) => {
    try { await (what === "make" ? api.make(project, namer) : api.update(project, namer)); setState(s => ({ ...s, error: "", waits: WAITS })); again(); }
    catch (error) { setState(s => ({ ...s, error: error instanceof Error ? error.message : String(error) })); }
  };
  // Asked for by hand, to know when the answer to that is there.
  const [asked, setAsked] = useState(0), check = () => { setAsked(run + 1); again(); };
  const status = mine ? state.status : null;
  return { status: status && starting ? { ...status, state: "making" as const, progress: null } : status, error: mine ? state.error : "", start, again, check, checking: state.answered < asked };
}
