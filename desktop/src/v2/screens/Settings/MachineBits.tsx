// The small parts the machine pages share (#18436).
import { Laptop, Monitor, Server } from "lucide-react";
import { STANDING, type Standing } from "../../../features/machines/pageModel";
import type { CapacityMachine } from "../../../shared/api/capacity";
import { memoryLine } from "../../../features/machines/machineState";
import { Chip } from "../../ui/Chip";
import { Icon } from "../../ui/Icon";
import { machineState } from "../../../features/fleet/machineCondition";
import { MachineDisk } from "../../ui/MachineDisk";
import { MachineLoad } from "../../ui/MachineLoad";

/** "Ready" beside a machine that is full or away would contradict its state word, so then the state alone speaks. */
export function StandingChip({ standing, report }: { standing: Standing | null; report?: CapacityMachine }) {
  if (!standing) return null;
  if (standing === "ready" && report?.ts && !["free", "busy"].includes(machineState(report, undefined))) return null;
  const { tone, word } = STANDING[standing];
  return <Chip tone={tone}>{word}</Chip>;
}

export function MachineIcon({ here, os }: { here?: boolean; os?: "macOS" | "Linux" | null }) {
  return <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] text-[var(--v2-text-2)]">
    <Icon icon={here ? Laptop : os === "Linux" ? Server : Monitor} />
  </span>;
}

export function MachineMeters({ report }: { report?: CapacityMachine }) {
  if (!report?.ts) return null;
  const { memUsed, memTotal } = report;
  const measured = memUsed !== null && !!memTotal;
  return <div className="mt-1 flex flex-wrap items-center gap-x-6 gap-y-1 text-v2-small text-[var(--v2-muted)]">
    {report.cpuPct !== null && <div className="w-[180px]"><MachineLoad pct={report.cpuPct} /></div>}
    {measured && <div className="flex items-center gap-2">
      <span>Memory</span>
      <span aria-hidden className="h-1.5 w-[104px] overflow-hidden rounded-full bg-[var(--v2-track)]">
        <span className="block h-full bg-[var(--v2-text-2)]" style={{ width: `${Math.min(100, (memUsed / memTotal) * 100)}%` }} />
      </span>
      <span className="tabular-nums">{memoryLine(report)}</span>
    </div>}
    <div className="w-[230px]"><MachineDisk machine={report} /></div>
  </div>;
}
