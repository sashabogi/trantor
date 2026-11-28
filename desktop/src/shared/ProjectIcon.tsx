// A project's own face in the sidebar, read from disk (Rust side, `project_icon`) rather than
// invented, since a list of same-looking text rows gives the eye nothing to land on. Projects
// without real art fall back to the monogram rendered by ProjectTile.
import { useEffect, useState } from "react";
import { projectIcon } from "./api/client";

// Module-level so switching panes never refetches — the answer is a file on disk that does not
// change while the app is open, and a sidebar re-render must not hit the filesystem again. `null`
// is a REAL cached answer ("this repo has no art"), which is why the map holds string | null and
// membership is tested with .has(), not truthiness.
const CACHE = new Map<string, string | null>();
const INFLIGHT = new Map<string, Promise<string | null>>();

function load(project: string): Promise<string | null> {
  if (CACHE.has(project)) return Promise.resolve(CACHE.get(project)!);
  const running = INFLIGHT.get(project);
  if (running) return running;
  const p = projectIcon(project)
    .then(v => { CACHE.set(project, v); INFLIGHT.delete(project); return v; })
    .catch(() => { CACHE.set(project, null); INFLIGHT.delete(project); return null; });
  INFLIGHT.set(project, p);
  return p;
}

/** The project's own art as a data URI, or null (no art, still loading, or it failed to decode).
 *  ProjectTile shares one cache. `broken` is for an <img> onError: it records "no art"
 *  so the monogram takes over everywhere. */
export type ProjectArt = { src: string | null; broken: () => void };
export function useProjectIcon(project: string): ProjectArt {
  const [src, setSrc] = useState<string | null>(() => CACHE.get(project) ?? null);
  useEffect(() => {
    let alive = true;
    if (CACHE.has(project)) { setSrc(CACHE.get(project)!); return; }
    setSrc(null);
    void load(project).then(v => { if (alive) setSrc(v); });
    return () => { alive = false; };
  }, [project]);
  return { src, broken: () => { CACHE.set(project, null); setSrc(null); } };
}
