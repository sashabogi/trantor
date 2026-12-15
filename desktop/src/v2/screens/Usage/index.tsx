// Usage and costs: plans, spend, turns and outcomes from real hub reads (#13991).
import { useMemo, useState } from "react";
import { Download } from "lucide-react";
import { Button, Seg, type ScreenProps } from "../../index";
import { ErrorState } from "../../ui/ErrorState";
import { InteractiveChip } from "../../ui/InteractiveChip";
import { Skeleton } from "../../ui/Skeleton";
import { LoadingState } from "../../ui/Spinner";
import type { BalanceRow } from "../../../features/fleet/balanceChips";
import { useBalances } from "../../shell/useBalances";
import { DailyChart, type Metric } from "./DailyChart";
import { CachePanel, WastedPanel } from "./Insights";
import { buildKpis, KpiRow } from "./Kpis";
import { PlansPanel } from "./PlansPanel";
import { AgentTable, CardTable, ProjectTable } from "./Tables";
import { downloadCsv, toCsv } from "./format";
import {
  agentRows, agentStats, barDays, cardRows, dailySaved, dailyTurns, dayKey, earliestDay, econFor, filterAgents,
  NO_FILTERS, projectRows, rangeWindow, RANGES, scopeFor, type Filters, type RangeKey, type Scope,
} from "./model";
import { planCards } from "./plans";
import { agentTable, cardTable, projectTable } from "./tableData";
import { dataOf, useUsageData } from "./useUsageData";

const FILTER_KEYS = ["project", "vendor", "agent"] as const;
const EMPTY_SCOPE: Scope = { agents: [], models: [] };
/** The chart draws at most this many days; All time beyond it is labelled, never silently dropped. */
const CHART_DAYS = 120;
const chartFloor = (end: string): string => dayKey(Date.parse(`${end}T00:00:00Z`) - (CHART_DAYS - 1) * 86_400_000);

function FilterBar({ filters, onChange, onExport, canExport }: { filters: Filters; onChange: (f: Filters) => void; onExport: () => void; canExport: boolean }) {
  const active = FILTER_KEYS.map(k => [k, filters[k]] as const).filter(([, v]) => v);
  return (
    <div className="flex flex-wrap items-center gap-2 text-v2-body text-[var(--v2-muted)]">
      <span className="text-v2-small font-semibold tracking-[0.08em]">FILTERS</span>
      {active.map(([k, v]) => (
        <InteractiveChip key={k} data-filter={k} mode="remove" size="sm" aria-label={`Remove filter ${k}: ${v}`} title={`Remove filter ${k}`}
          onClick={() => onChange({ ...filters, [k]: null })}>
          {k}: {v}
        </InteractiveChip>
      ))}
      {active.length === 0 && <span>none · click a project, agent or vendor to filter</span>}
      <span className="flex-1" />
      <Button variant="secondary" icon={<Download size={14} aria-hidden />} onClick={onExport} disabledReason={canExport ? null : "Nothing to export in this range"}>Export all</Button>
    </div>
  );
}

function Header({ range, onRange }: { range: RangeKey; onRange: (r: RangeKey) => void }) {
  return (
    <div className="flex flex-wrap items-end gap-[14px]">
      <div className="min-w-[280px] flex-1">
        <div className="text-v2-small font-semibold tracking-[0.1em] text-[var(--v2-brand-claude)]">READ FROM THE HUB'S TURN LOG, THE SCROOGE LEDGER AND EACH PROVIDER'S OWN METER</div>
        <h1 className="m-0 mt-1 text-v2-display font-[650] tracking-[-0.01em]">Usage and costs</h1>
      </div>
      <Seg label="Range" value={range} onChange={onRange} options={RANGES} />
    </div>
  );
}

export function UsageScreen({ client }: ScreenProps) {
  const [range, setRange] = useState<RangeKey>("14d");
  // #13984 drill: opening scoped to the active project read zero for a project with no turns; start fleet-wide.
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const balances = useBalances(client);
  const data = useUsageData(client);
  const now = Date.now();
  const w = rangeWindow(range, now);
  const learning = dataOf(data.learning);
  const economics = dataOf(data.economics);
  const tasks = dataOf(data.tasks) ?? [];
  // SAFETY: /balances entries carry provider fields the frozen BalanceEntry omits; classic casts the same way.
  const rows = useMemo(() => (balances.report?.entries ?? []) as BalanceRow[], [balances.report]);
  const cards = planCards(rows, balances.report?.ts ?? 0, now);

  const scope = learning ? scopeFor(learning, filters.project) : EMPTY_SCOPE;
  const stats = filterAgents(agentStats(scope.agents, w), filters);
  // #14918: barDays walks forward from the first point and caps the count, so a first point older than
  // the cap drew a window that never reached today (chart 0, tile 62). Start All time at the cap instead.
  const first = earliestDay(scope.agents);
  const floor = chartFloor(w.end);
  const clipped = w.start === null && first !== null && first < floor;
  const days = barDays(w, clipped ? floor : first);
  const savedBars = dailySaved(scope.models, days, filters.vendor);
  const bars = { turns: dailyTurns(stats, days), saved: savedBars };
  const available: Metric[] = learning ? (savedBars.some(b => b.total > 0) ? ["turns", "saved"] : ["turns"]) : [];
  const econ = econFor(range, economics);
  const agents = agentRows(stats, tasks, dataOf(data.peers) ?? [], w);
  const cardList = cardRows(tasks, w, filters);
  const projects = learning ? projectRows(learning, economics, w, { ...filters, project: null }) : [];
  const rangeName = RANGES.find(r => r.value === range)?.label ?? "";
  const rangeLabel = clipped ? `${rangeName}, chart shows the last ${CHART_DAYS} days` : rangeName;

  const exportAll = () => {
    const parts = [agentTable(agents), cardTable(cardList), projectTable(projects)];
    downloadCsv("usage-all.csv", parts.map(p => toCsv(p.head, p.rows)).join("\n"));
  };
  const econError = data.economics.state === "failed" ? data.economics.error : null;
  const kpis = buildKpis({ stats, turnsDaily: bars.turns, savedDaily: savedBars, econ, projectScoped: !!filters.project, econError, rangeLabel: rangeName });
  const rescan = () => { data.reload(); balances.refetch(); };
  const hasTurns = bars.turns.some(day => day.total > 0);
  const lastRowTs = dataOf(data.health)?.telemetry?.lastRowTs ?? 0;

  return (
    <div data-screen="usage" className="flex min-h-full flex-col gap-[14px] overflow-y-auto px-6 pb-6 pt-[18px]">
      <Header range={range} onRange={setRange} />
      <FilterBar filters={filters} onChange={setFilters} onExport={exportAll} canExport={agents.length + cardList.length + projects.length > 0} />
      <PlansPanel cards={cards} failure={balances.failure} loading={!balances.report && !balances.failure} onRetry={balances.refetch} />
      {learning ? (
        <>
          <KpiRow kpis={kpis} />
          {kpis.some(kpi => kpi.unavailable) && <p data-econ-unavailable className="m-0 rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel)] px-4 py-3 text-v2-body text-[var(--v2-muted)]">
            {econError
              ? `Economics are unavailable for ${rangeName}: ${econError}. Rescan or choose another range above.`
              : `Economics are unavailable for ${rangeName}; the hub serves 24 hours, 7 days, 30 days and All time. Choose a supported range above.`}
          </p>}
          {!hasTurns && (
            <p data-empty-turns className="m-0 rounded-lg border border-[var(--v2-accent-edge)] bg-[var(--v2-panel)] px-4 py-3 text-v2-body text-[var(--v2-muted)]">
              No turns in this range. {lastRowTs
                ? `The last turn was reported ${new Date(lastRowTs).toLocaleString()}.`
                : "No runner has reported a turn to this hub."}
            </p>
          )}
          <DailyChart bars={bars} available={available} rangeLabel={rangeLabel} vendor={filters.vendor} onVendor={vendor => setFilters({ ...filters, vendor })} />
          <AgentTable rows={agents} agent={filters.agent} onAgent={agent => setFilters({ ...filters, agent })} />
          <div className="grid grid-cols-[repeat(auto-fit,minmax(380px,1fr))] gap-[14px]">
            <CardTable rows={cardList} />
            <ProjectTable rows={projects} project={filters.project} onProject={p => setFilters({ ...filters, project: p })} />
          </div>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(320px,1fr))] gap-[14px]">
            <WastedPanel stats={stats} />
            <CachePanel rows={rows} />
          </div>
        </>
      ) : data.learning.state === "failed" ? (
        <div data-turnlog-failed className="rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)]">
          <ErrorState title="Turn log unavailable" detail={`The hub did not serve /learning: ${data.learning.error}. Turns, charts and tables stay hidden rather than read as zero.`} onRetry={data.reload} />
        </div>
      ) : (
        <div data-turnlog-loading>
          <LoadingState loading label="Reading the hub's turn log…" skeleton={<Skeleton lines={4} />} />
        </div>
      )}
      <Footnote updatedAt={data.updatedAt} onRescan={rescan} />
    </div>
  );
}

function Footnote({ updatedAt, onRescan }: { updatedAt: number; onRescan: () => void }) {
  const mins = updatedAt ? Math.max(0, Math.round((Date.now() - updatedAt) / 60000)) : null;
  return (
    <p className="m-0 text-v2-body leading-[1.5] text-[var(--v2-muted)]">
      * API value is what plan-covered usage would cost at list prices; subscriptions are not billed per token. Real spend is what the metered
      Scrooge ledger charged. Providers with no meter show no meter, never a guess. Economics are fleet-wide rolling windows (24h, 7d, 30d, all time);
      turns come from the hub's per-day turn log in UTC days. {mins == null ? "Loading…" : `Updated ${mins === 0 ? "just now" : `${mins} min ago`}.`}{" "}
      <Button variant="quiet" size="sm" onClick={onRescan}>Rescan</Button>
    </p>
  );
}
