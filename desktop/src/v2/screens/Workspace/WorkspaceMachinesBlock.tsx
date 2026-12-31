// Live Machines block pinned at the bottom of the Workspace left panel (#19203).
import { ArrowDownToLine } from "lucide-react";
import type { MachinesHealthReport } from "../../../shared/api/client";
import type { Machine } from "../../../features/machines/api";
import {
  buildComputerEntries,
  machinesSummaryText,
  planWorkspaceMachinesLayout,
  rentedDisplay,
  type ComputerEntry,
  type RentedMachine,
} from "../../../features/fleet/machinesViewModel";
import { Icon } from "../../ui/Icon";
import { IconButton } from "../../ui/IconButton";

export type WorkspaceMachinesBlockProps = {
  report: MachinesHealthReport | null;
  machineList?: readonly Machine[];
  rented?: readonly RentedMachine[];
  panelHeightPx: number;
  onMinimize: () => void;
  onOpenDetails: (machine?: string) => void;
  now?: number;
};

function reasonColor(tone: ComputerEntry["reasonTone"]): string {
  if (tone === "bad") return "var(--v2-bad)";
  if (tone === "warn") return "var(--v2-warn)";
  return "var(--v2-muted)";
}

function MeterLine({ label, fill, text, color, kind }: {
  label: string; fill: number; text: string; color: string; kind: "load" | "memory" | "disk";
}) {
  return (
    <span data-machine-meter={kind} className="flex items-center gap-2 text-v2-micro leading-none">
      <span className="w-[46px] shrink-0 text-[var(--v2-muted)]">{label}</span>
      <span aria-hidden className="block h-[3px] min-w-4 flex-1 overflow-hidden rounded-full bg-[var(--v2-track)]">
        <span
          data-meter-fill={kind}
          className="block h-full rounded-full transition-[width] duration-200 ease-out motion-reduce:transition-none"
          style={{ width: `${Math.min(100, Math.max(0, fill))}%`, background: color }}
        />
      </span>
      <span className="w-[34px] shrink-0 text-right tabular-nums" style={{ color: color === "var(--v2-text-2)" ? "var(--v2-muted)" : color }}>
        {text}
      </span>
    </span>
  );
}

function RentedCard({ rented, onOpen }: { rented: RentedMachine; onOpen: () => void }) {
  const d = rentedDisplay(rented);
  return (
    <button
      type="button"
      data-rented-machine={rented.id}
      aria-label={d.ariaLabel}
      onClick={onOpen}
      className="flex w-full flex-col gap-1 rounded-md border px-2.5 py-2 text-left hover:bg-[var(--v2-row-hover)]"
      style={{
        background: "color-mix(in srgb, var(--v2-project-hue-8) 10%, var(--v2-panel-2))",
        borderColor: "color-mix(in srgb, var(--v2-project-hue-8) 38%, var(--v2-edge))",
      }}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span aria-hidden className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: "var(--v2-project-hue-8)" }} />
        <span className="min-w-0 flex-1 truncate text-v2-body font-semibold text-[var(--v2-text)]">{d.title}</span>
        <span className="shrink-0 truncate text-v2-small text-[var(--v2-muted)]">{rented.project}</span>
      </span>
      <span className="flex items-center justify-between gap-2 text-v2-small tabular-nums">
        <span className="text-[var(--v2-muted)]">{d.minutesText}</span>
        <span className="font-medium text-[var(--v2-text)]">{d.spentText}</span>
      </span>
      <span className="flex items-center gap-2 text-v2-micro text-[var(--v2-muted)]">
        <span className="shrink-0 tabular-nums">{d.todayText}</span>
        <span aria-hidden className="block h-[3px] min-w-4 flex-1 overflow-hidden rounded-full bg-[var(--v2-track)]">
          <span
            data-meter-fill="rented"
            className="block h-full rounded-full transition-[width] duration-200 ease-out motion-reduce:transition-none"
            style={{ width: `${d.fillPct}%`, background: "var(--v2-project-hue-8)" }}
          />
        </span>
      </span>
    </button>
  );
}

export function WorkspaceMachinesBlock({
  report,
  machineList = [],
  rented = [],
  panelHeightPx,
  onMinimize,
  onOpenDetails,
  now,
}: WorkspaceMachinesBlockProps) {
  const computers = buildComputerEntries(report, machineList, now);
  if (!computers.length && !rented.length) return null;

  const layout = planWorkspaceMachinesLayout(computers, rented.length, panelHeightPx);
  const summary = machinesSummaryText(computers.length, rented.length);

  return (
    <section
      aria-label="Machines"
      data-workspace-machines
      data-compact={layout.compact ? "true" : undefined}
      style={{ maxHeight: "50%" }}
      className="flex shrink-0 flex-col overflow-hidden border-t border-[var(--v2-edge)] bg-[var(--v2-panel)]"
    >
      <div className="flex shrink-0 items-center gap-2 px-3 pb-1.5 pt-2">
        <span className="text-v2-body font-semibold text-[var(--v2-text)]">Machines</span>
        <span data-machines-summary className="min-w-0 truncate text-v2-small text-[var(--v2-muted)]">{summary}</span>
        <span className="flex-1" />
        <IconButton
          data-machines-minimize
          label="Minimize"
          title="Minimize machines to the bottom bar"
          size="sm"
          variant="outline"
          onClick={onMinimize}
        >
          <Icon icon={ArrowDownToLine} size={14} aria-hidden />
        </IconButton>
      </div>

      <div data-workspace-machines-list className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2.5 pb-2">
        {rented.map(item => (
          <RentedCard key={item.id} rented={item} onOpen={() => onOpenDetails()} />
        ))}

        {layout.shownComputers.map((computer, index) => (
          <button
            key={computer.id}
            type="button"
            data-workspace-machine={computer.id}
            data-machine-state={computer.state}
            aria-label={computer.ariaLabel}
            onClick={() => onOpenDetails(computer.id)}
            className={`flex w-full flex-col gap-1 rounded-sm border-0 bg-transparent px-1 py-1.5 text-left hover:bg-[var(--v2-row-hover)] ${index > 0 || rented.length > 0 ? "border-t border-[var(--v2-edge-soft)]" : ""}`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span aria-hidden className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: computer.dotColor }} />
              <span className="min-w-0 flex-1 truncate text-v2-body font-semibold text-[var(--v2-text)]">{computer.shortName}</span>
              {computer.reason && (
                <span data-machine-reason className="shrink-0 text-v2-small font-medium" style={{ color: reasonColor(computer.reasonTone) }}>
                  {computer.reason}
                </span>
              )}
            </span>
            {computer.state !== "away" && (
              <>
                <MeterLine
                  kind="load"
                  label="Load"
                  fill={computer.loadFill}
                  text={computer.loadText}
                  color={computer.loadAlert ? "var(--v2-warn)" : "var(--v2-text-2)"}
                />
                <MeterLine
                  kind="memory"
                  label="Memory"
                  fill={computer.memFill}
                  text={computer.memText}
                  color={computer.memAlert ? (computer.state === "full" ? "var(--v2-bad)" : "var(--v2-warn)") : "var(--v2-text-2)"}
                />
                {computer.showDisk && computer.disk && (
                  <MeterLine
                    kind="disk"
                    label="Disk"
                    fill={Math.round(computer.disk.usedPct)}
                    text={`${Math.round(computer.disk.usedPct)}%`}
                    color={computer.disk.level === "full" ? "var(--v2-bad)" : "var(--v2-warn)"}
                  />
                )}
              </>
            )}
          </button>
        ))}

        {layout.compact && layout.quietCount > 0 && (
          <button
            type="button"
            data-machines-quiet
            onClick={() => onOpenDetails()}
            className="flex w-full items-center gap-1.5 rounded-sm border-0 border-t border-[var(--v2-edge-soft)] bg-transparent px-1 py-1.5 text-left text-v2-small text-[var(--v2-muted)] hover:bg-[var(--v2-row-hover)] hover:text-[var(--v2-text)]"
          >
            <span aria-hidden className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: "var(--v2-ok)" }} />
            <span>{layout.quietCount} quiet</span>
          </button>
        )}
      </div>
    </section>
  );
}
