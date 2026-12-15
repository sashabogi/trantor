import { useSyncExternalStore } from "react";

export const SEAT_IDLE_CUTOFF_KEY = "trantor.v2.workspace.seatIdleCutoff";
export const SEAT_IDLE_CUTOFFS = ["off", "30m", "1h", "2h", "4h"] as const;
export type SeatIdleCutoff = typeof SEAT_IDLE_CUTOFFS[number];
export const DEFAULT_SEAT_IDLE_CUTOFF: SeatIdleCutoff = "2h";
export const SEAT_IDLE_CUTOFF_MS = {
  off: 0,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "2h": 2 * 60 * 60_000,
  "4h": 4 * 60 * 60_000,
} satisfies Record<SeatIdleCutoff, number>;

const listeners = new Set<() => void>();
let temporary: SeatIdleCutoff | undefined;

export function isSeatIdleCutoff(value: string | null): value is SeatIdleCutoff {
  return SEAT_IDLE_CUTOFFS.some(cutoff => cutoff === value);
}

export function seatIdleCutoff(): SeatIdleCutoff {
  try {
    const saved = localStorage.getItem(SEAT_IDLE_CUTOFF_KEY);
    return isSeatIdleCutoff(saved) ? saved : temporary ?? DEFAULT_SEAT_IDLE_CUTOFF;
  } catch {
    return temporary ?? DEFAULT_SEAT_IDLE_CUTOFF;
  }
}

export function saveSeatIdleCutoff(value: SeatIdleCutoff): void {
  temporary = value;
  try {
    localStorage.setItem(SEAT_IDLE_CUTOFF_KEY, value);
    temporary = undefined;
  } catch {}
  listeners.forEach(listener => listener());
}

export function watchSeatIdleCutoff(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useSeatIdleCutoff(): SeatIdleCutoff {
  return useSyncExternalStore(watchSeatIdleCutoff, seatIdleCutoff);
}
