import { BrandMark } from "../../../features/fleet/BrandMark";
import { Icon as UIIcon } from "../../ui/Icon";
// Daily stacked bars by vendor, with a table view of the same numbers (#13991).
// Chart and table read one series and one formatter, so they always agree in value and unit (#14918).
import { useState } from "react";
import { BarChart3, Table2 } from "lucide-react";
import { Seg, Section } from "../../index";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { InteractiveChip } from "../../ui/InteractiveChip";
import { modelHue } from "../../ui/identity";
import { fmtInt, fmtMoney } from "./format";
import { VENDORS, type DailyBar, type Vendor } from "./model";

export type Metric = "turns" | "saved";
const METRIC_LABEL = { turns: "Turns", saved: "Saved $" } as const satisfies Record<Metric, string>;
const METRIC_UNIT = { turns: "turns", saved: "US dollars saved" } as const satisfies Record<Metric, string>;
const fmtMetric = (m: Metric, n: number): string => (m === "saved" ? fmtMoney(n) : fmtInt(n));
const shortDay = (day: string): string => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export type DailyChartProps = {
  bars: Record<Metric, DailyBar[]>;
  available: Metric[];
  rangeLabel: string;
  vendor: Vendor | null;
  onVendor: (v: Vendor | null) => void;
};

function Bars({ bars, metric }: { bars: DailyBar[]; metric: Metric }) {
  const max = Math.max(...bars.map(b => b.total), 0);
  const every = Math.max(1, Math.ceil(bars.length / 14));
  const total = bars.reduce((sum, b) => sum + b.total, 0);
  return (
    <div role="img" data-chart-total={total}
      aria-label={`Daily ${METRIC_UNIT[metric]} by vendor over ${bars.length} days: total ${fmtMetric(metric, total)}, peak ${fmtMetric(metric, max)}. Use View as table for every value.`}
      className="flex h-[150px] items-end gap-[3px]">
      {bars.map((b, i) => (
        <div key={b.day} data-day={b.day} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
          <div className="flex w-full flex-col-reverse overflow-hidden rounded-sm" style={{ height: `${max ? (b.total / max) * 100 : 0}%`, minHeight: b.total > 0 ? 2 : 0 }}
            title={`${shortDay(b.day)}: ${fmtMetric(metric, b.total)}`}>
            {VENDORS.filter(v => b.byVendor[v] > 0).map(v => (
              <span key={v} title={`${v}: ${fmtMetric(metric, b.byVendor[v])}`} style={{ height: `${(b.byVendor[v] / b.total) * 100}%`, background: modelHue(v) }} />
            ))}
          </div>
          <span className="h-3 text-v2-micro text-[var(--v2-muted)]">{i % every === 0 ? shortDay(b.day) : ""}</span>
        </div>
      ))}
    </div>
  );
}

function DayTable({ bars, metric, vendors }: { bars: DailyBar[]; metric: Metric; vendors: Vendor[] }) {
  return (
    <div className="max-h-[260px] overflow-auto">
      <table className="w-full border-collapse text-v2-body">
        <caption className="sr-only">Daily {METRIC_UNIT[metric]} by vendor, UTC days</caption>
        <thead><tr className="text-left text-v2-small tracking-[0.06em] text-[var(--v2-muted)]">
          <th className="py-1 pr-3 font-semibold">DAY</th>
          {vendors.map(v => <th key={v} className="px-2 py-1 text-right font-semibold">{v.toUpperCase()}</th>)}
          <th className="px-2 py-1 text-right font-semibold">TOTAL</th>
        </tr></thead>
        <tbody>{bars.map(b => (
          <tr key={b.day} className="border-t border-[var(--v2-edge)]">
            <td className="py-1 pr-3">{b.day}</td>
            {vendors.map(v => <td key={v} className="px-2 py-1 text-right tabular-nums">{fmtMetric(metric, b.byVendor[v] ?? 0)}</td>)}
            <td className="px-2 py-1 text-right font-medium tabular-nums">{fmtMetric(metric, b.total)}</td>
          </tr>))}</tbody>
      </table>
    </div>
  );
}

export function DailyChart({ bars, available, rangeLabel, vendor, onVendor }: DailyChartProps) {
  const [chosen, setChosen] = useState<Metric>("turns");
  const [asTable, setAsTable] = useState(false);
  const metric = available.includes(chosen) ? chosen : available[0];
  if (!metric) {
    return (
      <Section title="DAILY USAGE" sub={rangeLabel}>
        <EmptyState inline icon={<UIIcon icon={BarChart3} size={20} />} title="Daily series unavailable" description="The hub has not served a per-day series, so no days are drawn." />
      </Section>
    );
  }
  const rows = bars[metric];
  const present = VENDORS.filter(v => rows.some(b => b.byVendor[v] > 0));
  return (
    <Section title="DAILY USAGE" sub={`${rangeLabel} · UTC days · click a vendor to filter`}
      actions={<>
        <Seg label="Metric" value={metric} onChange={setChosen} options={available.map(m => ({ value: m, label: METRIC_LABEL[m] }))} />
        <Button variant="quiet" size="sm" aria-pressed={asTable} onClick={() => setAsTable(t => !t)}
          icon={asTable ? <UIIcon icon={BarChart3} size={14} aria-hidden /> : <UIIcon icon={Table2} size={14} aria-hidden />}>
          {asTable ? "View as chart" : "View as table"}
        </Button>
      </>}>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-v2-body text-[var(--v2-text-2)]">
        {present.map(v => (
          <InteractiveChip key={v} size="sm" selected={vendor === v} aria-label={`Filter to ${v}`} onClick={() => onVendor(vendor === v ? null : v)}>
            <BrandMark icon={v} size={14} />{v}
          </InteractiveChip>
        ))}
        {present.length === 0 && <span className="text-[var(--v2-muted)]">nothing recorded in this range</span>}
      </div>
      {asTable ? <DayTable bars={rows} metric={metric} vendors={present} /> : <Bars bars={rows} metric={metric} />}
    </Section>
  );
}
