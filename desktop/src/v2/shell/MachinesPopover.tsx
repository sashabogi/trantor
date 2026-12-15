import { MachineLoad } from "../ui/MachineLoad";
import { machineLoad } from "../../features/fleet/machineLoad";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Icon } from "../ui/Icon";
import { useEffect, useState } from "react";
import type { MachineHealthRow, MachinesHealthReport, Peer } from "../../shared/api/client";
import type { Machine } from "../../features/machines/api";
import { machineStale } from "../../features/fleet/MachineHealth";

export type LoadSample = { ts: number; pct: number };

const GiB = 2 ** 30;

export function sparklinePoints(samples: LoadSample[], width = 90, height = 16): string {
  if (samples.length < 2) return "";
  const max = Math.max(100, ...samples.map(s => s.pct));
  const first = samples[0].ts;
  const span = samples[samples.length - 1].ts - first;
  return samples
    .map(s => {
      const x = span > 0 ? ((s.ts - first) / span) * width : 0;
      const y = height - 2 - (s.pct / max) * (height - 4);
      return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
    })
    .join(" ");
}

export function MachinesPopover({
  report,
  history,
  peers,
  machineList,
  loadWarnPct,
  memWarnPct,
  onClose,
}: {
  report: MachinesHealthReport | null;
  history: Record<string, LoadSample[]>;
  peers: Peer[];
  machineList: Machine[];
  loadWarnPct: number;
  memWarnPct: number;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const now = Date.now();
  const rows = [...(report?.machines ?? [])].sort((a, b) => {
    const aStale = machineStale(a, report?.staleAfterMs, now) ? 1 : 0;
    const bStale = machineStale(b, report?.staleAfterMs, now) ? 1 : 0;
    if (aStale !== bStale) return bStale - aStale;
    const aCpu = Number.isFinite(a.cpuPct) ? a.cpuPct : -1;
    const bCpu = Number.isFinite(b.cpuPct) ? b.cpuPct : -1;
    return bCpu - aCpu;
  });

  const toggle = (name: string) => setExpanded(prev => ({ ...prev, [name]: !prev[name] }));

  const seatsFor = (machine: string): string => {
    const names = peers
      .filter(p => p.kind !== "tool" && p.machine === machine)
      .map(p => p.session);
    return names.length ? names.join(", ") : "none yet";
  };

  const versionsFor = (machine: string): string | null => {
    const match = machineList.find(item => item.label === machine || item.name === machine);
    return match?.versions?.trim() || null;
  };

  return (
    <>
      <div data-popover-backdrop="machines" className="fixed inset-0 z-40" onClick={onClose} aria-hidden />
      <div
        role="dialog"
        aria-label="Machines"
        data-popover="machines"
        className="fixed bottom-8 right-3 z-50 w-[440px] max-w-[calc(100vw-24px)] rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-surface-card)] text-[var(--v2-text)] shadow-[var(--v2-shadow-menu-up)]"
      >
        <div className="flex items-center gap-2 px-3 pb-1.5 pt-3">
          <span className="text-v2-body font-semibold">Machines</span>
          <span className="text-v2-small text-[var(--v2-muted)]">
            {rows.length} {rows.length === 1 ? "host" : "hosts"} · busiest first
          </span>
          <span className="flex-1" />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close machines"
            className="border-0 bg-transparent text-v2-small text-[var(--v2-muted)] hover:text-[var(--v2-text)]"
          >
            Close
          </button>
        </div>
        {!rows.length && (
          <div className="px-3 py-3 text-v2-body text-[var(--v2-muted)]">
            Machine telemetry unavailable
          </div>
        )}
        <div className="max-h-[60vh] overflow-y-auto pb-1.5">
          {rows.map((m: MachineHealthRow) => {
            const stale = machineStale(m, report?.staleAfterMs, now);
            const cpuKnown = Number.isFinite(m.cpuPct) && m.cpuPct >= 0;
            const memKnown = Number.isFinite(m.memUsed) && Number.isFinite(m.memTotal) && m.memTotal > 0 && m.memUsed >= 0;
            const memPct = memKnown ? Math.round((m.memUsed / m.memTotal) * 100) : null;
            const hot = stale || (cpuKnown && m.cpuPct > loadWarnPct) || (memPct != null && memPct > memWarnPct);
            const dotColor = stale ? "var(--v2-bad)" : hot ? "var(--v2-warn)" : "var(--v2-ok)";
            const valColor = hot ? "var(--v2-warn)" : "var(--v2-text)";
            const loadText = machineLoad(m.cpuPct).text;
            const memShort = memPct != null ? `${memPct}% mem` : "mem unavailable";
            const memDetail = memKnown ? `${(m.memUsed / GiB).toFixed(1)} of ${(m.memTotal / GiB).toFixed(1)} GiB` : "unavailable";
            const open = !!expanded[m.machine];
            const samples = history[m.machine] ?? [];
            const points = sparklinePoints(samples);
            const versions = versionsFor(m.machine);

            return (
              <div key={m.machine} data-machine-row={m.machine}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => toggle(m.machine)}
                  className="flex w-full items-center gap-2.5 border-0 bg-transparent px-3 py-2 text-left text-v2-base font-medium text-[var(--v2-text)] hover:bg-[var(--v2-row-hover)]"
                >
                  <Icon icon={open ? ChevronDown : ChevronRight} size={14} className="text-[var(--v2-muted)]" />
                  <span aria-hidden className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: dotColor }} />
                  <span title={m.machine} className="min-w-0 flex-1 truncate">{m.machine}</span>
                  <span className="v2-mono shrink-0 text-v2-small font-medium" style={{ color: valColor }}>
                    {stale ? "offline" : `${loadText} load · ${memShort}`}
                  </span>
                </button>
                <div className="px-3 pb-2"><MachineLoad pct={m.cpuPct} /></div>
                {open && (
                  <div data-machine-detail={m.machine} className="flex flex-col gap-1.5 pb-2.5 pl-[38px] pr-3 pt-0.5 text-v2-body text-[var(--v2-muted)]">
                    <div className="flex items-center justify-between gap-3">
                      <span>Load over the last minutes</span>
                      {samples.length > 1 ? (
                        <svg
                          width={90}
                          height={16}
                          viewBox="0 0 90 16"
                          role="img"
                          aria-label={`${m.machine} load history: ${samples.map(s => `${Math.round(s.pct)}%`).join(", ")}`}
                        >
                          <polyline points={points} fill="none" stroke="var(--v2-accent-text)" strokeWidth="1.5" />
                        </svg>
                      ) : (
                        <b className="v2-mono text-v2-small font-medium text-[var(--v2-muted)]">History unavailable</b>
                      )}
                    </div>
                    <div className="flex justify-between gap-3">
                      <span>Memory</span>
                      <b className="v2-mono text-v2-small font-medium text-[var(--v2-text)]">{memDetail}</b>
                    </div>
                    <div className="flex justify-between gap-3">
                      <span>Seats on it</span>
                      <b className="v2-mono text-v2-small font-medium text-[var(--v2-text)]">{seatsFor(m.machine)}</b>
                    </div>
                    {versions && (
                      <div className="flex justify-between gap-3">
                        <span>Versions</span>
                        <b className="v2-mono text-v2-small font-medium text-[var(--v2-text)]">{versions}</b>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
