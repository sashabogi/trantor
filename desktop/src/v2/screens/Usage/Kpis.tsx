// KPI tiles: shapes lead (sparkline, ring), numbers stay; a tile with no source says unavailable, never zero (#13991, #14918).
import { Ring } from "../../ui/Ring";
import { fmtInt, fmtMoney, fmtPct, fmtTokens } from "./format";
import type { AgentStat, DailyBar, EconPick } from "./model";

/** ring: a 0-100 share drawn as the shared Ring; null means the share is undefined (no turns), not zero. */
export type Kpi = { key: string; label: string; value: string; sub: string; spark: number[] | null; ring?: { pct: number | null; warnAt: number }; warn?: boolean; unavailable?: boolean };

const UNAVAILABLE = "Unavailable";

/** Area plus line, as on the WorkspaceAlive status bar; the numbers it draws are the tile's own series. */
function Sparkline({ values, label }: { values: number[]; label: string }) {
  const w = 96, h = 26;
  const max = Math.max(...values, 1);
  const step = values.length > 1 ? (w - 2) / (values.length - 1) : 0;
  const pts = values.map((v, i) => `${(1 + i * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(" ");
  const total = values.reduce((sum, v) => sum + v, 0);
  return (
    <svg role="img" aria-label={`${label} per day, ${values.length} days, peak ${fmtInt(Math.max(...values, 0))}, total ${fmtInt(total)}`}
      data-spark width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="shrink-0">
      <polygon points={`${pts} ${(w - 1).toFixed(1)},${h} 1,${h}`} fill="var(--v2-accent-text)" opacity=".16" />
      <polyline points={pts} fill="none" stroke="var(--v2-accent-text)" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export type KpiInput = {
  stats: AgentStat[]; turnsDaily: DailyBar[]; savedDaily: DailyBar[]; econ: EconPick; projectScoped: boolean;
  /** Set when the hub's economics read failed, so the tiles name the failure instead of the range. */
  econError?: string | null;
};

export function buildKpis({ stats, turnsDaily, savedDaily, econ, projectScoped, econError = null }: KpiInput): Kpi[] {
  const turns = stats.reduce((s, a) => s + a.turns, 0);
  const failed = stats.reduce((s, a) => s + a.failures, 0);
  const scope = projectScoped ? " · all projects" : "";
  const na = UNAVAILABLE;
  const naSub = econError ? `the hub's economics read failed: ${econError}` : "not served at this range; the hub serves 24h, 7d, 30d and all-time windows";
  const out: Kpi[] = [
    { key: "turns", label: "TURNS", value: fmtInt(turns), sub: `across ${stats.length} agent${stats.length === 1 ? "" : "s"}`, spark: turnsDaily.map(d => d.total) },
    { key: "wasted", label: "WASTED TURNS", value: fmtInt(failed),
      sub: turns > 0 ? `${fmtPct(failed, turns)} of turns ended in an error` : "no turns in this range, so no failure rate",
      spark: null, ring: { pct: turns > 0 ? (failed / turns) * 100 : null, warnAt: 15 }, warn: turns > 0 && failed / turns >= 0.15 },
    econ.available
      ? { key: "tokens", label: "SCROOGE TOKENS", value: fmtTokens(econ.tokens), sub: `metered one-shots only · ${econ.label}${scope}`, spark: null }
      : { key: "tokens", label: "SCROOGE TOKENS", value: na, sub: naSub, spark: null, unavailable: true },
    econ.available
      ? { key: "spend", label: "REAL SPEND", value: fmtMoney(econ.cost), sub: `metered only: scrooge ledger · ${econ.label}${scope}`, spark: null }
      : { key: "spend", label: "REAL SPEND", value: na, sub: naSub, spark: null, unavailable: true },
  ];
  if (econ.apiValue != null) {
    out.push({ key: "api", label: "API VALUE", value: fmtMoney(econ.apiValue), sub: `plan-covered Claude work at list prices* · ${econ.label}${scope}`, spark: null });
  }
  out.push(econ.available
    ? { key: "saved", label: "SAVED VS ALL-FRONTIER", value: fmtMoney(econ.saved), sub: `had every scrooge call run on Opus · ${econ.label}${scope}`, spark: savedDaily.some(d => d.total > 0) ? savedDaily.map(d => d.total) : null }
    : { key: "saved", label: "SAVED VS ALL-FRONTIER", value: na, sub: naSub, spark: null, unavailable: true });
  return out;
}

/** The shared Ring says "used"; a failure share is not usage, so the wrapper carries the accessible name. */
function KpiRing({ pct, warnAt }: { pct: number | null; warnAt: number }) {
  const name = pct == null ? "Failure rate unavailable" : `Failure rate ${Math.round(pct)} percent`;
  return <span role="img" aria-label={name} data-ring className="inline-flex"><Ring pct={pct} warnAt={warnAt} size={32} title={name} /></span>;
}

export function KpiRow({ kpis }: { kpis: Kpi[] }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-[10px]">
      {kpis.map(k => (
        <div key={k.key} data-kpi={k.key} data-unavailable={k.unavailable || undefined}
          className="flex flex-col gap-1 rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] px-[14px] py-3">
          <span className="text-v2-small font-semibold tracking-[0.08em] text-[var(--v2-muted)]">{k.label}</span>
          <div className="flex flex-wrap items-end justify-between gap-2">
            <span className={`font-semibold leading-tight ${k.unavailable ? "text-v2-title text-[var(--v2-muted)]" : k.warn ? "text-v2-heading text-[var(--v2-warn)]" : "text-v2-heading"}`}>{k.value}</span>
            {k.ring && <KpiRing pct={k.ring.pct} warnAt={k.ring.warnAt} />}
            {k.spark && k.spark.length > 1 && <Sparkline values={k.spark} label={k.label.toLowerCase()} />}
          </div>
          <span className="text-v2-small text-[var(--v2-muted)]">{k.sub}</span>
        </div>
      ))}
    </div>
  );
}
