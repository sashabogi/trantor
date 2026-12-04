// Mixed mode's review state (#14621, docs/CONTRACT-review.md). The hub owns every decision; this
// file publishes each seat's current diff through `trantor review publish`, reads the reviews back
// and remembers which hunks the operator had approved, so a hunk the seat changed can say that it
// lost its approval instead of quietly reading as new.
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { HubClient, ReviewHunk, SeatReview } from "../../../shared/api/client";
import type { SeatView } from "./seatModel";

const REFRESH_MS = 30_000;

/** Seats with a worktree of their own: the orchestrator, helpers and sub-agents have nothing to review. */
export const reviewableSeats = (seats: SeatView[]) => seats.filter(s => !s.isOrchestrator && !s.isHelper && !s.agentInfo);

/** The next seat after `current`, wrapping, that still has hunks waiting on the operator. */
export function nextPending(seats: SeatView[], reviews: Record<string, SeatReview | null>, current: string | undefined): SeatView | undefined {
  const start = Math.max(0, seats.findIndex(s => s.agent === current));
  for (let step = 1; step <= seats.length; step++) {
    const seat = seats[(start + step) % seats.length];
    if ((reviews[seat.agent]?.pendingCount ?? 0) > 0) return seat;
  }
  return undefined;
}

// Approved entries are "path\nid": a reviewed path never holds a newline (the hub refuses one).
type Memory = { approved: string[]; seen: string[]; lost: string[] };
const memoryKey = (project: string, seat: string) => `trantor.v2.review.memory.${project}.${seat}`;
const list = (v: string[] | undefined) => (Array.isArray(v) ? v.map(String) : []);

function readMemory(project: string, seat: string): Memory | null {
  try {
    // SAFETY: only lostApprovals writes this key, as a Memory; each field is re-read as a string list.
    const m = JSON.parse(localStorage.getItem(memoryKey(project, seat)) ?? "null") as Partial<Memory> | null;
    return m ? { approved: list(m.approved), seen: list(m.seen), lost: list(m.lost) } : null;
  } catch { return null; }
}

/**
 * Pending hunks that replaced an approved one: new since the last read, in a file whose approved
 * hunk left the diff (rule 2 dropped it). A flag stays until the operator decides that hunk.
 */
export function lostApprovals(project: string, review: SeatReview): Set<string> {
  const before = readMemory(project, review.seat);
  const ids = new Set(review.hunks.map(h => h.id));
  const seen = new Set(before?.seen ?? review.hunks.map(h => h.id));
  const approvedBefore = (before?.approved ?? []).map(entry => entry.split("\n"));
  const gonePaths = new Set(approvedBefore.filter(([, id]) => !ids.has(id)).map(([path]) => path));
  const wasLost = new Set(before?.lost ?? []);
  const lost = review.hunks.filter(h => h.decision === null && (wasLost.has(h.id) || (!seen.has(h.id) && gonePaths.has(h.path)))).map(h => h.id);
  const memory: Memory = {
    approved: review.hunks.filter(h => h.decision?.action === "approve").map(h => `${h.path}\n${h.id}`),
    seen: [...ids], lost,
  };
  try { localStorage.setItem(memoryKey(project, review.seat), JSON.stringify(memory)); } catch { /* the flag lasts this session */ }
  return new Set(lost);
}

export type PublishResult = { seats: { seat: string; error?: string }[] };

/** Per-seat publish errors from `trantor review publish --json`; a garbled payload reads as no errors. */
export function publishErrors(raw: string): Record<string, string> {
  try {
    const parsed: PublishResult = JSON.parse(raw);
    return Object.fromEntries((parsed.seats ?? []).filter(s => s.error).map(s => [s.seat, s.error ?? ""]));
  } catch { return {}; }
}

export type MixedReviews = {
  reviews: Record<string, SeatReview | null>;
  /** Pending hunks that replaced an approved one, by seat. */
  lost: Record<string, Set<string>>;
  /** Why a seat's diff could not be published, by seat. */
  seatErrors: Record<string, string>;
  error: string | null;
  loading: boolean;
  refresh: () => Promise<void>;
  setReview: (review: SeatReview) => void;
};

export function useMixedReviews(client: HubClient, project: string, seats: SeatView[]): MixedReviews {
  const [reviews, setReviews] = useState<Record<string, SeatReview | null>>({});
  const [lost, setLost] = useState<Record<string, Set<string>>>({});
  const [seatErrors, setSeatErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const agents = reviewableSeats(seats).map(s => s.agent).join("\n");
  const run = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++run.current;
    setLoading(true);
    let errors: Record<string, string> = {};
    let failure: string | null = null;
    try { errors = publishErrors(await invoke<string>("review_publish", { project })); }
    catch (e) { failure = `Could not publish the seats' diffs: ${String(e)}`; }
    const next: Record<string, SeatReview | null> = {};
    for (const agent of agents.split("\n").filter(Boolean)) {
      try { next[agent] = await client.review(project, agent); }
      catch (e) { failure ??= `Could not read reviews: ${String(e)}`; }
    }
    if (mine !== run.current) return;
    setReviews(next);
    setLost(Object.fromEntries(Object.values(next).flatMap(r => (r ? [[r.seat, lostApprovals(project, r)]] : []))));
    setSeatErrors(errors);
    setError(failure);
    setLoading(false);
  }, [client, project, agents]);
  useEffect(() => {
    setReviews({});
    void refresh();
    const iv = setInterval(() => { void refresh(); }, REFRESH_MS);
    return () => { run.current++; clearInterval(iv); };
  }, [refresh]);
  const setReview = useCallback((review: SeatReview) => {
    const flagged = lostApprovals(project, review);
    setReviews(r => ({ ...r, [review.seat]: review }));
    setLost(l => ({ ...l, [review.seat]: flagged }));
  }, [project]);
  return { reviews, lost, seatErrors, error, loading, refresh, setReview };
}

/** The words a hunk's header shows for its decision. */
export function decisionLabel(hunk: ReviewHunk, lost: boolean): string {
  if (hunk.decision?.action === "approve") return "Approved";
  if (hunk.decision?.action === "reject") return "Rejected, sent to the seat";
  if (hunk.decision?.action === "ask") return "Asked, waiting on the seat";
  return lost ? "Changed since you approved it" : "Pending";
}
