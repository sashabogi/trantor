import type { BalanceRow } from "./balanceChips";
import { untilLong, WINDOW_LABEL } from "./balanceChips";
import { dictGet } from "../../shared/dict";

export type ChipTone = "ok" | "warn" | "fail";

export function usageTone(usedPct: number): ChipTone {
  if (usedPct >= 80) return "fail";
  if (usedPct >= 60) return "warn";
  return "ok";
}

export type UsageMetric = {
  label: string;
  pct: number | null;
  resetAt: number | string | null;
  scoped: boolean;
};

export function metricsFor(e: BalanceRow): UsageMetric[] {
  if (e.kind === "windows") {
    return (e.windows ?? []).filter(Boolean).map(w => ({
      label: w.scoped ? w.name : (dictGet(WINDOW_LABEL, w.name) ?? `${w.name} window`),
      pct: w.usedPct ?? null,
      resetAt: w.scoped ? null : (w.resetsAt ?? null),
      scoped: !!w.scoped,
    }));
  }
  if (e.kind === "quota" && e.remainingPct != null) {
    return [{ label: "Quota", pct: Math.max(0, Math.min(100, 100 - Math.round(e.remainingPct))), resetAt: e.resetTime ?? null, scoped: false }];
  }
  if (e.kind === "prepaid" && e.remaining != null) {
    return [{ label: "Balance", pct: null, resetAt: null, scoped: false }];
  }
  return [];
}

export function tightestPct(e: BalanceRow): number | null {
  const ps = metricsFor(e).map(m => m.pct).filter((p): p is number => p != null);
  return ps.length ? Math.max(...ps) : null;
}

export function worstFirst(rows: BalanceRow[]): BalanceRow[] {
  return [...rows].sort((a, b) => {
    const pa = tightestPct(a), pb = tightestPct(b);
    if (pa != null && pb != null) return pb - pa;
    if (pa != null) return -1;
    if (pb != null) return 1;
    return a.provider.localeCompare(b.provider);
  });
}

export type RosterRowState = "usage" | "loading" | "plan" | "unlimited" | "error" | "empty";

export function rowState(e: BalanceRow, snapshotFresh: boolean): RosterRowState {
  if (!e.ok) return "error";
  if (!snapshotFresh) return "loading";
  if (e.kind === "subscription") return "plan";
  if (e.unlimited) return "unlimited";
  if (metricsFor(e).length) return "usage";
  return "empty";
}

export const ROSTER_COPY = {
  usage: "",
  loading: "waiting for a snapshot…",
  plan: "plan",
  unlimited: "unlimited — nothing to refill",
  error: "unreachable",
  empty: "no usage data",
} as const satisfies Record<RosterRowState, string>;

export function timeAgo(ms: number): string {
  if (ms < 0) ms = 0;
  if (ms < 60_000) return "just now";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

export function resetLabel(t: number | string | null | undefined, now = Date.now()): string | null {
  const s = untilLong(t, now);
  if (!s) return null;
  return s === "now" ? "Resets now" : `Resets in ${s}`;
}
