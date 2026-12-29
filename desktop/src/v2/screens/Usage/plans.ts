// One plan card per provider from the /balances rows: honest meter, reset and pace (#13991).
import { bindingWindow, chipFrom, isExpired, isZombie, money, untilLong, epochMs, type BalanceRow } from "../../../features/fleet/balanceChips";
import { dictGet } from "../../../shared/dict";

export type PlanCard = {
  key: string; label: string; hue: string; kind: string;
  /** What the big line says: "14% of week", "$14.00 of $50", "no meter". */
  headline: string;
  /** Fill of the thin bar, or null when the provider gives no percentage. */
  pct: number | null;
  warn: boolean;
  noMeter: boolean;
  detail: string;
  /** The pace line, only when the window length and the reset are both known. */
  forecast: string | null;
};

const WINDOW_MS = { "5h": 5 * 3600e3, "7d": 7 * 86400e3 } as const satisfies Record<string, number>;
const WINDOW_WORD = { "5h": "5h window", "7d": "week" } as const satisfies Record<string, string>;
const NEAR_LIMIT_PCT = 75;
const MIN_ELAPSED = 0.03;

function span(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 90) return `${mins}m`;
  const h = Math.round(mins / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** Linear pace: assumes the rate so far continues. Null unless the window length is known. */
export function paceForecast(usedPct: number, resetsAt: number | string | null | undefined, windowName: string, now: number): string | null {
  const len = dictGet(WINDOW_MS, windowName);
  const reset = epochMs(resetsAt);
  if (!len || reset == null || reset <= now) return null;
  if (usedPct >= 100) return "limit reached until the reset";
  const elapsed = 1 - (reset - now) / len;
  if (elapsed < MIN_ELAPSED || elapsed > 1) return null;
  const projected = usedPct / elapsed;
  if (projected <= 100) return "lasts past the reset at this pace";
  const msToLimit = ((100 - usedPct) / usedPct) * elapsed * len;
  return `runs out in ~${span(msToLimit)} at this pace`;
}

const KIND_WORD = { windows: "subscription", quota: "quota", subscription: "subscription", prepaid: "API · metered" } as const satisfies Record<string, string>;

function withPlan(row: BalanceRow): string {
  const kind = dictGet(KIND_WORD, row.kind) ?? row.kind;
  return row.plan ? `${row.plan} · ${kind}` : kind;
}

function windowsCard(row: BalanceRow, now: number): Pick<PlanCard, "headline" | "pct" | "detail" | "forecast"> | null {
  const reported = (row.windows ?? []).filter(w => w && w.usedPct != null);
  if (!reported.length) return null;
  // A window whose reset already passed has rolled over (#13919): it never headlines, and when
  // every window has expired the card says there is no active window instead of a stale percent.
  const metered = reported.filter(w => !isExpired(w, now));
  const worst = bindingWindow(metered);
  if (!worst) return { headline: "no active window", pct: null, detail: "every window has reset; it starts with the next request", forecast: null };
  const pct = Math.round(worst.usedPct ?? 0);
  const until = worst.scoped ? null : untilLong(worst.resetsAt, now);
  const others = metered.filter(w => w !== worst).map(w => `${dictGet(WINDOW_WORD, w.name) ?? w.name} ${Math.round(w.usedPct ?? 0)}%`);
  const detail = [until ? `resets in ${until}` : null, ...others].filter(Boolean).join(" · ");
  const forecast = worst.scoped ? null : paceForecast(pct, worst.resetsAt, worst.name, now);
  return { headline: `${pct}% of ${dictGet(WINDOW_WORD, worst.name) ?? worst.name}`, pct, detail, forecast };
}

function prepaidCard(row: BalanceRow): Pick<PlanCard, "headline" | "pct" | "detail" | "forecast"> | null {
  if (row.unlimited) return { headline: "unlimited", pct: null, detail: "nothing to refill", forecast: null };
  if (row.remaining == null) return null;
  const cur = row.currency;
  // #13919: remaining credit is the headline, the same number the bottom bar and the CLI show.
  // OpenRouter's usage is the account's lifetime spend and its limit is the key's cap, two
  // unrelated figures, so "$74.1 of $20.0" was meaningless; both ride as labelled secondaries.
  const extra = [
    row.usage != null ? `${money(row.usage, cur)} used to date` : null,
    row.limit ? `${money(row.limit, cur)} key limit` : null,
  ].filter(Boolean);
  return { headline: `${money(row.remaining, cur)} left`, pct: null, detail: ["prepaid balance", ...extra].join(" · "), forecast: null };
}

export function planCards(rows: BalanceRow[], snapshotTs: number, now: number): PlanCard[] {
  const out: PlanCard[] = [];
  for (const row of rows) {
    const chip = chipFrom(row, { now, snapshotTs });
    if (!chip || isZombie(row, snapshotTs, now)) continue;
    const base = { key: row.provider, label: chip.label, hue: chip.hue, kind: withPlan(row) };
    if (!row.ok) {
      out.push({ ...base, headline: row.provider === "agy" ? chip.value : "unreachable", pct: null, warn: true, noMeter: false, detail: row.error ?? "the provider did not answer", forecast: null });
      continue;
    }
    const shown = row.kind === "windows" ? windowsCard(row, now)
      : row.kind === "quota" && row.remainingPct != null ? quotaCard(row, now)
      : row.kind === "prepaid" ? prepaidCard(row) : null;
    if (row.provider === "agy") {
      out.push({ ...base, headline: shown?.headline ?? "quota unknown", pct: shown?.pct ?? null,
        detail: chip.value, forecast: shown?.forecast ?? null, warn: chip.tone !== "ok", noMeter: false });
      continue;
    }
    if (!shown) {
      out.push({ ...base, headline: "no meter", pct: null, warn: false, noMeter: true, detail: row.detail || "the provider exposes no usage", forecast: null });
      continue;
    }
    out.push({ ...base, ...shown, warn: row.low || (shown.pct ?? 0) >= NEAR_LIMIT_PCT, noMeter: false });
  }
  return out;
}

function quotaCard(row: BalanceRow, now: number): Pick<PlanCard, "headline" | "pct" | "detail" | "forecast"> {
  const pct = Math.max(0, Math.min(100, 100 - Math.round(row.remainingPct ?? 0)));
  const until = untilLong(row.resetTime, now);
  return { headline: `${pct}% of quota`, pct, detail: until ? `resets in ${until}` : "no reset time reported", forecast: null };
}
