// Pending hunk counts per seat for Mixed mode's sidebar (#14730). Read only: the Workspace's Mixed
// centre publishes the seats' diffs (screens/Workspace/reviewState.ts); this reads the hub's reviews.
import { useEffect, useState } from "react";
import type { SeatReview } from "../../../shared/api/client";
import { keepSame } from "../../../shared/keepSame";

export type ReviewReader = { review: (project: string, seat: string) => Promise<SeatReview | null> };

const REFRESH_MS = 30_000;

export function usePendingHunks(reader: ReviewReader | undefined, project: string, seats: readonly string[], enabled: boolean): Record<string, number> {
  const [pending, setPending] = useState<Record<string, number>>({});
  const key = seats.join("\n");
  useEffect(() => {
    setPending({});
    if (!reader || !enabled || !key) return;
    let alive = true;
    const read = async () => {
      const next: Record<string, number> = {};
      for (const seat of key.split("\n")) {
        try { next[seat] = (await reader.review(project, seat))?.pendingCount ?? 0; } catch { /* an unread seat counts as none */ }
      }
      if (alive) setPending(prev => keepSame(prev, next));
    };
    void read();
    const iv = setInterval(() => { void read(); }, REFRESH_MS);
    return () => { alive = false; clearInterval(iv); };
  }, [reader, project, key, enabled]);
  return pending;
}
