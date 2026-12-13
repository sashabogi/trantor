// The plans-and-balances footer in 2.0 chrome. Chip text, tones and staleness come from classic
// balanceChips so the two bars can never disagree (#v2-F).
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { RefreshCw, Server } from "lucide-react";
import type { HubClient, MachineHealthRow, MachinesHealthReport } from "../../shared/api/client";
import { agoLabel, chipFrom, isStale, type BalanceChip } from "../../features/fleet/balanceChips";
import { BrandMark } from "../../features/fleet/BrandMark";
import { machineStale, useMachinesHealth } from "../../features/fleet/MachineHealth";
import { Ring } from "../ui/Ring";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { useBalances, visibleBalanceRows, type PlansReport } from "./useBalances";
import type { LocalHub } from "./useLocalHub";

const CHIP_TONE = {
  ok: { bg: "var(--v2-panel-2)", border: "var(--v2-edge)", value: "var(--v2-muted)", bar: "" },
  warn: { bg: "var(--v2-warn-soft)", border: "var(--v2-warn-edge)", value: "var(--v2-warn)", bar: "var(--v2-warn)" },
  fail: { bg: "var(--v2-bad-soft)", border: "var(--v2-bad-edge)", value: "var(--v2-bad)", bar: "var(--v2-bad)" },
} as const;

function balanceChips(report: PlansReport | null): BalanceChip[] {
  const ts = report?.ts ?? 0;
  return visibleBalanceRows(report)
    .map(e => chipFrom(e, { snapshotTs: ts }))
    .filter((c): c is BalanceChip => c != null);
}

/** Narrow windows retain the measured ring and value; the name remains accessible. */
function PlanChip({ chip, onOpen, compact }: { chip: BalanceChip; onOpen: () => void; compact: boolean }) {
  const t = CHIP_TONE[chip.tone];
  return (
    <button type="button" onClick={onOpen} title={`${chip.tooltip}. Open Usage and costs`} data-chip={chip.key}
      data-stale={chip.stale || undefined}
      aria-label={compact ? `${chip.label} ${chip.value}` : undefined}
      className="inline-flex shrink-0 items-center gap-[7px] rounded-lg px-[9px] py-1 text-v2-body font-medium text-[var(--v2-text)]"
      style={{ background: t.bg, border: `1px solid ${t.border}` }}>
      <BrandMark icon={chip.icon} mono={chip.mono} hue={chip.hue} fg={chip.fg} />
      {!compact && chip.label}
      <Ring pct={chip.barPct} label={`${chip.label} plan usage`} size={24} title={chip.tooltip} />
      {chip.segments?.length ? (
        <span className="v2-mono whitespace-nowrap">
          {chip.segments.map((seg, i) => (
            <span key={`${seg.name}-${i}`}>
              {i > 0 && <span aria-hidden style={{ color: "var(--v2-faint)" }}>{" · "}</span>}
              <span
                data-window={seg.name}
                data-stale={seg.stale || undefined}
                style={seg.stale ? { color: "var(--v2-faint)", opacity: 0.55 } : { color: t.value }}
              >
                {seg.text}
              </span>
            </span>
          ))}
        </span>
      ) : (
        <span className="v2-mono whitespace-nowrap" style={{ color: t.value }}>{chip.value}</span>
      )}
    </button>
  );
}

type LoadSample = { ts: number; pct: number };

function MachineMetrics({ machine: m, stale }: { machine: MachineHealthRow; stale: boolean }) {
  const [samples, setSamples] = useState<LoadSample[]>([]);
  useEffect(() => {
    if (stale || !Number.isFinite(m.cpuPct) || m.cpuPct < 0) return;
    setSamples(previous => {
      if (previous.length && m.ts <= previous[previous.length - 1].ts) return previous;
      return [...previous, { ts: m.ts, pct: m.cpuPct }].slice(-30);
    });
  }, [m.ts, m.cpuPct, stale]);
  const load = Number.isFinite(m.cpuPct) && m.cpuPct >= 0 ? `${Math.round(m.cpuPct)}%` : "unavailable";
  const memoryKnown = Number.isFinite(m.memUsed) && Number.isFinite(m.memTotal) && m.memTotal > 0 && m.memUsed >= 0;
  const memory = memoryKnown ? `${(m.memUsed / 2 ** 30).toFixed(1)}/${(m.memTotal / 2 ** 30).toFixed(1)} GiB` : "unavailable";
  const max = Math.max(100, ...samples.map(sample => sample.pct));
  const first = samples[0]?.ts ?? 0;
  const span = (samples[samples.length - 1]?.ts ?? first) - first;
  const points = samples.map(sample => `${span ? (sample.ts - first) / span * 48 : 0},${18 - sample.pct / max * 16}`).join(" ");
  return <span data-machine={m.machine} className="inline-flex shrink-0 items-center gap-1.5" title={`${m.machine}: Load ${load}; Memory ${memory}; load over cores${stale ? "; stale heartbeat" : ""}`}>
    <Server size={14} aria-hidden />{m.machine}
    <span data-machine-detail="history" className="inline-flex shrink-0">{samples.length > 1 ? <svg width="48" height="20" viewBox="0 0 48 20" role="img" aria-label={`${m.machine} load history: ${samples.map(sample => `${Math.round(sample.pct)}%`).join(", ")}`}>
      <title>Observed load over cores; {samples.length} heartbeats over {Math.round(span / 1000)}s</title>
      <polyline points={points} fill="none" stroke="var(--v2-accent-text)" strokeWidth="2" />
    </svg> : <span className="text-v2-small">History unavailable</span>}</span>
    <span className="v2-mono whitespace-nowrap">Load {load}<span data-machine-detail="memory"> · Memory {memory}</span>{stale ? " · stale" : ""}</span>
    {memoryKnown && <meter data-machine-detail="meter" aria-label={`${m.machine} memory used`} aria-valuetext={memory} min={0} max={100} value={m.memUsed / m.memTotal * 100} className="w-10" />}
  </span>;
}

function Machines({ report }: { report: MachinesHealthReport | null }) {
  if (!report?.machines?.length) return <span>Machine telemetry unavailable</span>;
  return <>{report.machines.map(m => <MachineMetrics key={m.machine} machine={m} stale={machineStale(m, report.staleAfterMs)} />)}</>;
}

// A long refresh error must not blow out the footer: the visible line is bounded, the tooltip
// keeps the whole message (#14055).
const CLIP = 100;
function clipLine(s: string): string {
  const one = s.trim().split("\n")[0] ?? "";
  return one.length > CLIP ? `${one.slice(0, CLIP - 1)}…` : one;
}

export type PlansBarProps = {
  report: PlansReport | null;
  failure: string | null;
  refreshError: string | null;
  machines: MachinesHealthReport | null;
  spinning: boolean;
  onRefresh: () => void;
  onOpenUsage: () => void;
  localHub?: LocalHub;
  onSetup?: () => void;
};

/** The footer line for the hub this app started itself (#14322); null when there is nothing to say. */
function localHubLine(hub: LocalHub | undefined): { text: string; title?: string; action?: "retry" | "setup" } | null {
  if (!hub) return null;
  if (hub.starting) return { text: "Starting local hub…" };
  switch (hub.state?.state) {
    case "running":
    case "started": return { text: "Local hub running" };
    case "no_cli": return { text: "Local hub needs the trantor CLI", action: "setup" };
    case "failed": return {
      text: `Local hub failed to start. Log: ${hub.state.logPath}`,
      title: hub.state.detail ?? undefined, action: "retry",
    };
    default: return null;
  }
}

/** True when the chips at full size need more room than the footer leaves them. The full width is
 *  remembered while compact, so a wider window brings the names back (#14516 follow-up: at 1200 wide
 *  the bar clipped after DeepSeek). A footer with no layout never compacts. */
function useCompactChips(footer: RefObject<HTMLElement | null>, lane: RefObject<HTMLElement | null>, chipsKey: string): boolean {
  const [compact, setCompact] = useState(false);
  const full = useRef<{ key: string; width: number } | null>(null);
  useLayoutEffect(() => {
    const bar = footer.current;
    const chips = lane.current;
    if (!bar || !chips) return;
    const measure = () => {
      if (bar.clientWidth === 0) { setCompact(false); return; }
      const css = getComputedStyle(bar);
      const gap = parseFloat(css.columnGap) || 0;
      const kids = [...bar.children].filter((k): k is HTMLElement => k instanceof HTMLElement);
      let room = bar.clientWidth - (parseFloat(css.paddingLeft) || 0) - (parseFloat(css.paddingRight) || 0) - gap * Math.max(0, kids.length - 1);
      const machines = bar.querySelector<HTMLElement>("[data-bar-machines]");
      if (machines) {
        const details = [...machines.querySelectorAll<HTMLElement>("[data-machine-detail]")];
        for (const detail of details) detail.style.display = "";
        const machineRoom = Math.max(0, room - kids.filter(kid => kid !== chips && kid !== machines).reduce((width, kid) => width + kid.offsetWidth, 0));
        machines.style.maxWidth = `${machineRoom}px`;
        // Chips surrender their width first; only then shorten the machine readout (#14983).
        for (const kind of ["meter", "memory", "history"]) {
          if (machines.scrollWidth <= machineRoom) break;
          for (const detail of details) if (detail.dataset.machineDetail === kind) detail.style.display = "none";
        }
      }
      for (const kid of kids) if (kid !== chips) room -= kid.offsetWidth;
      setCompact(was => {
        if (!was || full.current?.key !== chipsKey) full.current = { key: chipsKey, width: chips.scrollWidth };
        return full.current.width > room;
      });
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = "ResizeObserver" in window ? new ResizeObserver(measure) : null;
    observer?.observe(bar);
    return () => { window.removeEventListener("resize", measure); observer?.disconnect(); };
  });
  return compact;
}

/** Pure: the tests feed reports straight in. */
export function PlansBar({ report, failure, refreshError, machines, spinning, onRefresh, onOpenUsage, localHub, onSetup }: PlansBarProps) {
  const chips = balanceChips(report);
  const footer = useRef<HTMLElement | null>(null);
  const lane = useRef<HTMLDivElement | null>(null);
  const compact = useCompactChips(footer, lane, chips.map(c => `${c.key}=${c.value}`).join("|"));
  const dim = failure !== null || (report != null && isStale(report.ts));
  // #14055 — dimming alone never said WHY: the snapshot age (or the refresh error) rides beside
  // the chips and in the tooltip, not only inside each chip's own staleness line.
  const asOf = report != null && isStale(report.ts) ? `as of ${agoLabel(Date.now() - report.ts)} ago` : null;
  const why = refreshError != null
    ? {
        text: `refresh failed: ${clipLine(refreshError)}`,
        title: `Last provider refresh failed: ${refreshError}${asOf ? `\nPlans snapshot ${asOf}.` : ""}`,
      }
    : asOf != null
      ? { text: asOf, title: `Plans snapshot ${asOf} — the chips stay dim until a fresh refresh lands.` }
      : null;
  const hubLine = localHubLine(localHub);
  const hub = failure !== null ? { color: "var(--v2-bad)", text: "hub unreachable" }
    : report ? { color: "var(--v2-ok)", text: "hub connected" } : { color: "var(--v2-track)", text: "connecting" };
  return (
    <footer ref={footer} aria-label="Plans and balances" data-compact={compact || undefined}
      className="flex min-h-10 shrink-0 flex-nowrap items-center gap-2 overflow-hidden bg-[var(--v2-sunken)] px-3 text-v2-body text-[var(--v2-muted)]">
      {/* #13984 drill: at 1440px the chips ran under the machine readout; they scroll in their own lane instead. */}
      <div ref={lane} data-bar-chips className="v2-no-scrollbar flex items-center gap-2 whitespace-nowrap"
        data-stale={dim || undefined} style={{ minWidth: 0, flex: "0 1 auto", overflowX: "auto", flexWrap: "nowrap", scrollbarWidth: "none", opacity: dim ? 0.55 : undefined }}>
        {failure !== null && <span role="status" className="v2-mono shrink-0 whitespace-nowrap">usage unavailable: {failure}</span>}
        {!chips.length && failure === null && <span className="shrink-0">{report ? "No plans reported yet" : "Reading plans"}</span>}
        {chips.map(c => <PlanChip key={c.key} chip={c} onOpen={onOpenUsage} compact={compact} />)}
      </div>
      {why != null && (
        <span data-bar-why className="v2-mono shrink-0 whitespace-nowrap" style={{ color: "var(--v2-warn)" }} title={why.title}>
          {why.text}
        </span>
      )}
      <IconButton label="Refresh plans and balances" title="Re-query every provider now" size={24} disabled={spinning} onClick={onRefresh}>
        <RefreshCw size={16} aria-hidden className={spinning ? "animate-spin" : undefined} />
      </IconButton>
      <span data-bar-machines className="ml-auto flex min-w-0 shrink-0 flex-nowrap items-center gap-3 whitespace-nowrap overflow-x-auto">
        <Machines report={machines} />
        {hubLine && (
          <span data-local-hub className="inline-flex items-center gap-1.5" title={hubLine.title}
            style={{ color: localHub?.state?.state === "failed" ? "var(--v2-bad)" : undefined }}>
            {hubLine.text}
            {hubLine.action === "retry" && (
              <Button size="sm" onClick={localHub?.retry}>Retry</Button>
            )}
            {hubLine.action === "setup" && (
              <Button size="sm" onClick={onSetup}>Set up</Button>
            )}
          </span>
        )}
        <span className="inline-flex items-center gap-1.5" title={failure ?? undefined}>
          <span aria-hidden className="h-[7px] w-[7px] rounded-full" style={{ background: hub.color }} />{hub.text}
        </span>
      </span>
    </footer>
  );
}

export function BottomBar({ client, onOpenUsage, localHub, onSetup }: { client: HubClient; onOpenUsage: () => void; localHub?: LocalHub; onSetup?: () => void }) {
  const { report, failure, refreshError, spinning, refetch } = useBalances(client);
  const machines = useMachinesHealth(client);
  return <PlansBar report={report} failure={failure} refreshError={refreshError} machines={machines} spinning={spinning} onRefresh={refetch} onOpenUsage={onOpenUsage} localHub={localHub} onSetup={onSetup} />;
}
