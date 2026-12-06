// The plans-and-balances footer in 2.0 chrome. Chip text, tones and staleness come from classic
// balanceChips so the two bars can never disagree (#v2-F).
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { RefreshCw, Server } from "lucide-react";
import type { BalancesReport, HubClient, MachinesHealthReport } from "../../shared/api/client";
import { agoLabel, chipFrom, isStale, type BalanceChip } from "../../features/fleet/balanceChips";
import { BrandMark } from "../../features/fleet/BrandMark";
import { machineHealthLine, machineStale, useMachinesHealth } from "../../features/fleet/MachineHealth";
import { IconButton } from "../ui/IconButton";
import { useBalances, visibleBalanceRows } from "./useBalances";
import type { LocalHub } from "./useLocalHub";

const CHIP_TONE = {
  ok: { bg: "var(--v2-panel-2)", border: "var(--v2-edge)", value: "var(--v2-muted)", bar: "" },
  warn: { bg: "var(--v2-warn-soft)", border: "var(--v2-warn-edge)", value: "var(--v2-warn)", bar: "var(--v2-warn)" },
  fail: { bg: "var(--v2-bad-soft)", border: "var(--v2-bad-edge)", value: "var(--v2-bad)", bar: "var(--v2-bad)" },
} as const;

function balanceChips(report: BalancesReport | null): BalanceChip[] {
  const ts = report?.ts ?? 0;
  return visibleBalanceRows(report)
    .map(e => chipFrom(e, { snapshotTs: ts }))
    .filter((c): c is BalanceChip => c != null);
}

/** #14516 follow-up: compact chips drop the provider name (kept in the label and tooltip) and the bar. */
function PlanChip({ chip, onOpen, compact }: { chip: BalanceChip; onOpen: () => void; compact: boolean }) {
  const t = CHIP_TONE[chip.tone];
  return (
    <button type="button" onClick={onOpen} title={`${chip.tooltip}. Open Usage and costs`} data-chip={chip.key}
      aria-label={compact ? `${chip.label} ${chip.value}` : undefined}
      className="inline-flex shrink-0 items-center gap-[7px] rounded-lg px-[9px] py-1 text-v2-body font-medium text-[var(--v2-text)]"
      style={{ background: t.bg, border: `1px solid ${t.border}`, opacity: chip.stale ? 0.6 : 1 }}>
      <BrandMark icon={chip.icon} mono={chip.mono} hue={chip.hue} fg={chip.fg} />
      {!compact && chip.label}
      {!compact && chip.barPct != null && (
        <span className="inline-block h-1 w-10 rounded-sm bg-[var(--v2-edge-2)]">
          <span className="block h-1 rounded-sm" style={{ width: `${Math.min(100, chip.barPct)}%`, background: t.bar || chip.hue }} />
        </span>
      )}
      <span className="v2-mono whitespace-nowrap" style={{ color: t.value }}>{chip.value}</span>
    </button>
  );
}

function Machines({ report }: { report: MachinesHealthReport | null }) {
  return (
    <>
      {(report?.machines ?? []).map(m => {
        const stale = machineStale(m, report?.staleAfterMs);
        return (
          <span key={m.machine} data-machine={m.machine} title={stale ? `${m.machine} unreachable: no recent heartbeat` : `${m.machine}: load over cores; memory used of total`}
            className="inline-flex shrink-0 items-center gap-1.5" style={{ opacity: stale ? 0.45 : 1 }}>
            <Server size={12} aria-hidden />{m.machine}
            <span className="v2-mono">{machineHealthLine(m)}{stale ? " · stale" : ""}</span>
          </span>
        );
      })}
    </>
  );
}

// A long refresh error must not blow out the footer: the visible line is bounded, the tooltip
// keeps the whole message (#14055).
const CLIP = 100;
function clipLine(s: string): string {
  const one = s.trim().split("\n")[0] ?? "";
  return one.length > CLIP ? `${one.slice(0, CLIP - 1)}…` : one;
}

export type PlansBarProps = {
  report: BalancesReport | null;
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
  }, [footer, lane, chipsKey]);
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
      className="flex h-10 shrink-0 items-center gap-2 overflow-hidden border-t border-[var(--v2-edge)] bg-[var(--v2-chrome)] px-3 text-v2-body text-[var(--v2-muted)]">
      {/* #13984 drill: at 1440px the chips ran under the machine readout; they scroll in their own lane instead. */}
      <div ref={lane} data-bar-chips className="v2-no-scrollbar flex items-center gap-2 whitespace-nowrap"
        style={{ opacity: dim ? 0.55 : 1, minWidth: 0, flex: "0 1 auto", overflowX: "auto", flexWrap: "nowrap", scrollbarWidth: "none" }}>
        {failure !== null && <span role="status" className="v2-mono shrink-0 whitespace-nowrap">usage unavailable: {failure}</span>}
        {!chips.length && failure === null && <span className="shrink-0">{report ? "No plans reported yet" : "Reading plans"}</span>}
        {chips.map(c => <PlanChip key={c.key} chip={c} onOpen={onOpenUsage} compact={compact} />)}
      </div>
      {why != null && (
        <span data-bar-why className="v2-mono shrink-0 whitespace-nowrap" style={{ color: "var(--v2-warn)" }} title={why.title}>
          {why.text}
        </span>
      )}
      <IconButton label="Refresh plans and balances" title="Re-query every provider now" size={24} onClick={onRefresh}>
        <RefreshCw size={11} aria-hidden className={spinning ? "animate-spin" : undefined} />
      </IconButton>
      <span data-bar-machines className="ml-auto flex items-center gap-3" style={{ flex: "none" }}>
        <Machines report={machines} />
        {hubLine && (
          <span data-local-hub className="inline-flex items-center gap-1.5" title={hubLine.title}
            style={{ color: localHub?.state?.state === "failed" ? "var(--v2-bad)" : undefined }}>
            {hubLine.text}
            {hubLine.action === "retry" && (
              <button type="button" onClick={localHub?.retry} className="rounded-md border border-[var(--v2-edge)] bg-transparent px-1.5 text-v2-body text-[var(--v2-text)]">Retry</button>
            )}
            {hubLine.action === "setup" && (
              <button type="button" onClick={onSetup} className="rounded-md border border-[var(--v2-edge)] bg-transparent px-1.5 text-v2-body text-[var(--v2-text)]">Set up</button>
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
