import { useEffect, useState, useSyncExternalStore } from "react";
import { surfaceFor } from "../../../features/workspace/herdr";
import { CHECKOUT_SEAT, PREVIEW_PROBE_MS, previewNeedsProbe, previewNote, previewOriginAlive, previewStore, type OriginAlive } from "./previewStore";

export function usePreviews(project: string, originAlive: OriginAlive = previewOriginAlive) {
  const items = useSyncExternalStore(previewStore.subscribe, () => previewStore.read(project));
  const [, tick] = useState(0);
  useEffect(() => {
    if (!items.length) return;
    let alive = true;
    // A tab switch detaches its viewer, not the server; check the surface while the Browser is open too.
    const timer = setInterval(() => {
      tick(n => n + 1);
      const seats = new Map(items.filter(p => p.running && p.seat !== CHECKOUT_SEAT).map(p => [p.seat, p]));
      for (const p of seats.values()) {
        void surfaceFor(project, p.seat, p.machine).then(location => {
          if (alive && !location.surface) previewStore.end(project, p.seat);
        }).catch(() => {});
      }
    }, 12_000);
    return () => { alive = false; clearInterval(timer); };
  }, [project, items]);
  // A local preview is probed while open or folded as well as before the first click.
  const probing = previewNeedsProbe(items);
  useEffect(() => {
    if (!probing) return;
    const timer = setInterval(() => { void previewStore.probe(project, originAlive); }, PREVIEW_PROBE_MS);
    return () => clearInterval(timer);
  }, [project, probing, originAlive]);
  return items.map(p => ({ ...p, note: previewNote(p) }));
}
