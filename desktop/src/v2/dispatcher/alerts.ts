// #14680 (Dispatcher B10b): turns the hub's pacing state (forecast.mjs output, served by
// GET /dispatcher/pacing) into notification episodes: one notification when an episode opens,
// none while it holds, a recorded close when it clears. The hub's state is the only clock here;
// nothing counts samples or times anything.
import { useSyncExternalStore } from "react";

/** forecast.mjs pacingHysteresis().state */
export type PacingState = {
  status: "ok" | "alert"; consecutiveRunsOut: number; consecutiveSafe: number;
  alertedAtMs: number | null; clearedAtMs: number | null;
};
/** forecast.mjs forecastToReset() */
export type ForecastSample =
  | { valid: true; hoursToReset: number; projectedSpendMicros: number; projectedRemainingMicros: number; runsOutBeforeReset: boolean; headroomPpm: number | null }
  | { valid: false; reason: string };
/** forecast.mjs lowBalanceWarning(): the hub keeps the day's last warning beside its dedupe state. */
export type LowBalance = {
  warning: { day: string; dailyLimitMicros: number; spentTodayMicros: number; cashMicros: number; usedPpm: number; action: "top-up" } | null;
  state: { day: string; warned: boolean; triggerActive: boolean };
};
/** forecast.mjs weeklyProposal(), the fields this surface shows. */
export type WeeklyProposal = {
  id: string; accountId: string; week: string; policyVersion: string; evidenceHash: string;
  kind: "proposal" | "pause_or_top_up" | "insufficiency";
  status: "insufficient" | "pending" | "accepted" | "rejected" | "superseded";
  currentLimitMicros: number | null; proposedLimitMicros: number | null; missingDays: string[];
  projectedRunwayDays: number | null;
};
export type PacingAccount = {
  accountId: string; provider: string; resetsAtMs: number | null;
  pacing: PacingState; forecast: ForecastSample | null; lowBalance: LowBalance | null; proposal: WeeklyProposal | null;
};
/** The body of GET /dispatcher/pacing. */
export type PacingReport = { asOfMs: number; accounts: PacingAccount[] };

/** The seam the hub route fills. Until it ships, no source is passed and nothing polls. */
export interface PacingSource { read(): Promise<PacingReport> }
export const PACING_ROUTE = "GET /dispatcher/pacing";

export type EpisodeKind = "pace" | "low-balance" | "proposal" | "insufficient";
export type Episode = {
  key: string; kind: EpisodeKind; accountId: string;
  openedAtMs: number; closedAtMs: number | null;
  /** null until the episode was offered to the OS; the outcome after. */
  delivered: boolean | null;
};
export type Ledger = {
  episodes: Record<string, Episode>;
  /** Per account: the low-balance day, how many crossings it has had, and whether it is above the line now. */
  crossings: Record<string, { day: string; n: number; active: boolean }>;
};
export type Notice = { key: string; title: string; body: string };
export type Declared = { fleetKilled: boolean };

export const EMPTY_LEDGER: Ledger = { episodes: {}, crossings: {} };
const KEEP_CLOSED_MS = 8 * 24 * 3_600_000;

export function usd(micros: number): string {
  const sign = micros < 0 ? "-" : "";
  return `${sign}$${(Math.abs(micros) / 1_000_000).toFixed(2)}`;
}

/** "2h 05m" style spans; under a minute reads as such rather than 0m. */
export function span(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return "under a minute";
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
}

/** Names the reset both ways: how long until, and the UTC wall time. */
export function resetLabel(resetsAtMs: number | null, nowMs: number): string {
  if (resetsAtMs == null) return "reset time unknown";
  const at = new Date(resetsAtMs).toISOString().slice(11, 16);
  return `resets in ${span(resetsAtMs - nowMs)} (${at} UTC)`;
}

function paceNotice(a: PacingAccount, key: string, nowMs: number): Notice {
  const f = a.forecast;
  const short = f && f.valid ? `Forecast is ${usd(-f.projectedRemainingMicros)} short at the reset` : "Forecast runs out before the reset";
  return {
    key,
    title: `Adjust pace: ${a.provider} · ${a.accountId} runs out before reset`,
    body: `${short}, which ${resetLabel(a.resetsAtMs, nowMs).replace(/^resets/, "is")}. Lower-priority projects slow first; reorder priorities or top up in Dispatcher. Running work is not stopped.`,
  };
}

function lowNotice(a: PacingAccount, w: NonNullable<LowBalance["warning"]>, key: string, nowMs: number): Notice {
  return {
    key,
    title: `${a.provider} · ${a.accountId}: ${Math.floor(w.usedPpm / 10_000)}% of daily limit, ${usd(w.cashMicros)} cash left`,
    body: `Spent ${usd(w.spentTodayMicros)} of ${usd(w.dailyLimitMicros)} today; the limit ${resetLabel(a.resetsAtMs, nowMs)}. Top up the account or lower its daily limit.`,
  };
}

function proposalNotice(a: PacingAccount, p: WeeklyProposal, key: string): Notice {
  if (p.kind === "insufficiency") {
    return { key, title: `No limit proposal for ${a.accountId} this week (${p.week})`,
      body: `Insufficient spend evidence: missing ${p.missingDays.join(", ") || "account facts"}. Limits stay as they are.` };
  }
  if (p.kind === "pause_or_top_up") {
    return { key, title: `${a.accountId}: cash covers under $0.25 a day`,
      body: `Weekly review (${p.week}) proposes a pause or a top-up. Nothing changes until you decide in Dispatcher.` };
  }
  return { key, title: `Weekly limit proposal for ${a.accountId}: ${usd(p.proposedLimitMicros ?? 0)}/day`,
    body: `Now ${p.currentLimitMicros == null ? "unknown" : usd(p.currentLimitMicros)}/day (${p.week}). Accept or reject in Dispatcher; no answer keeps the current limit.` };
}

export type Reconciled = { ledger: Ledger; notices: Notice[] };

/**
 * Folds one hub report into the ledger. Due notices are only for episodes that just opened, or
 * that opened under a declared stop which has since lifted. Pure: the hook and tests share it.
 */
export function reconcile(prev: Ledger, report: PacingReport, declared: Declared, nowMs: number): Reconciled {
  const episodes: Ledger["episodes"] = { ...prev.episodes };
  const crossings = { ...prev.crossings };
  const due: Notice[] = [];
  const live = new Set<string>();
  const open = (key: string, kind: EpisodeKind, a: PacingAccount, openedAtMs: number, notice: () => Notice, suppressed = false) => {
    live.add(key);
    const ep = episodes[key] ?? { key, kind, accountId: a.accountId, openedAtMs, closedAtMs: null, delivered: null };
    episodes[key] = { ...ep, closedAtMs: null };
    if (ep.delivered === null && !suppressed) due.push(notice());
  };

  for (const a of report.accounts) {
    // Pace: the hub's hysteresis owns the edges; alertedAtMs names the episode.
    if (a.pacing.status === "alert") {
      const at = a.pacing.alertedAtMs ?? report.asOfMs;
      const key = `pace:${a.accountId}:${at}`;
      // A fleet kill is the operator's declared stop: no admissions, so pacing advice is moot.
      open(key, "pace", a, at, () => paceNotice(a, key, nowMs), declared.fleetKilled);
    }

    // Low balance: one episode per account per UTC day, plus one per fresh crossing that day.
    const lb = a.lowBalance;
    if (lb) {
      const before = crossings[a.accountId];
      const sameDay = before?.day === lb.state.day;
      const active = lb.state.triggerActive;
      const n = !sameDay ? (active ? 1 : 0) : before.n + (active && !before.active ? 1 : 0);
      crossings[a.accountId] = { day: lb.state.day, n, active };
      const w = lb.warning;
      if (active && w && w.day === lb.state.day) {
        const key = `low:${a.accountId}:${lb.state.day}:${n}`;
        open(key, "low-balance", a, report.asOfMs, () => lowNotice(a, w, key, nowMs));
      }
    }

    // Weekly proposal: one per proposal id; insufficiency is one per account-week.
    const p = a.proposal;
    if (p && (p.status === "pending" || p.status === "insufficient")) {
      const key = p.kind === "insufficiency" ? `insufficient:${a.accountId}:${p.week}` : `proposal:${p.id}`;
      open(key, p.kind === "insufficiency" ? "insufficient" : "proposal", a, report.asOfMs, () => proposalNotice(a, p, key));
    }
  }

  for (const [key, ep] of Object.entries(episodes)) {
    if (live.has(key)) continue;
    if (ep.closedAtMs === null) {
      const cleared = ep.kind === "pace" ? report.accounts.find(x => x.accountId === ep.accountId)?.pacing.clearedAtMs : null;
      episodes[key] = { ...ep, closedAtMs: cleared ?? report.asOfMs };
    } else if (nowMs - ep.closedAtMs > KEEP_CLOSED_MS) {
      delete episodes[key];
    }
  }
  return { ledger: { episodes, crossings }, notices: due };
}

/** Records the outcome of offering a notice, so a delivered episode is never offered again. */
export function markDelivered(ledger: Ledger, key: string, delivered: boolean): Ledger {
  const ep = ledger.episodes[key];
  return ep ? { ...ledger, episodes: { ...ledger.episodes, [key]: { ...ep, delivered } } } : ledger;
}

export type AlertRow = { key: string; kind: EpisodeKind; accountId: string; text: string; tone: "bad" | "warn" | "muted" };

/** Panel rows: open episodes with how long they have held, then the last close per kind/account. */
export function alertRows(ledger: Ledger, nowMs: number): AlertRow[] {
  const label = {
    pace: "Runs out before reset", "low-balance": "80% of limit, under $5 cash",
    proposal: "Weekly limit proposal waiting", insufficient: "No weekly proposal: missing spend evidence",
  } satisfies Record<EpisodeKind, string>;
  const eps = Object.values(ledger.episodes).sort((a, b) => b.openedAtMs - a.openedAtMs);
  const rows: AlertRow[] = [];
  for (const ep of eps.filter(e => e.closedAtMs === null)) {
    const undelivered = ep.delivered === false ? " · notification not delivered" : "";
    rows.push({ key: ep.key, kind: ep.kind, accountId: ep.accountId,
      text: `${ep.accountId}: ${label[ep.kind]} · for ${span(nowMs - ep.openedAtMs)}${undelivered}`,
      tone: ep.kind === "pace" ? "bad" : ep.kind === "low-balance" ? "warn" : "muted" });
  }
  const shown = new Set<string>();
  for (const ep of eps.filter(e => e.closedAtMs !== null && e.kind === "pace")) {
    if (shown.has(ep.accountId) || rows.some(r => r.kind === "pace" && r.accountId === ep.accountId)) continue;
    shown.add(ep.accountId);
    rows.push({ key: ep.key, kind: ep.kind, accountId: ep.accountId, tone: "muted",
      text: `${ep.accountId}: pace alert cleared ${span(nowMs - (ep.closedAtMs ?? nowMs))} ago after ${span((ep.closedAtMs ?? nowMs) - ep.openedAtMs)}` });
  }
  return rows;
}

// The ledger persists across launches so a restart never re-raises an episode that is still open.
const STORE_KEY = "tr.dispatcher.alerts";

export function loadLedger(): Ledger {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return EMPTY_LEDGER;
    // SAFETY: only saveLedger writes STORE_KEY, always a whole Ledger; the check below rejects any other shape.
    const parsed = JSON.parse(raw) as Partial<Ledger> | null;
    if (parsed?.episodes instanceof Object && parsed.crossings instanceof Object) return { episodes: parsed.episodes, crossings: parsed.crossings };
  } catch { /* a corrupt entry starts a fresh ledger */ }
  return EMPTY_LEDGER;
}

let current: Ledger | null = null;
const listeners = new Set<() => void>();

export function readLedger(): Ledger {
  current ??= loadLedger();
  return current;
}

export function saveLedger(next: Ledger): void {
  current = next;
  try { localStorage.setItem(STORE_KEY, JSON.stringify(next)); } catch { /* memory copy still serves this run */ }
  for (const l of listeners) l();
}

/** Test seam: forget the in-memory copy so the next read comes from storage. */
export function resetLedgerCache(): void { current = null; }

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** The ledger as React state, shared by the notifier and the Dispatcher panel. */
export function useAlertLedger(): Ledger {
  return useSyncExternalStore(subscribe, readLedger, readLedger);
}
