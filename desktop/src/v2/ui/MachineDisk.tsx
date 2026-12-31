import { DISK_COLOR, machineDisk, type MachineNumbers } from "../../features/fleet/machineCondition";

/** The bar fills as the disk fills, like memory. The words say what is left. */
export function MachineDisk({ machine }: { machine: Pick<MachineNumbers, "diskFree" | "diskTotal"> }) {
  const disk = machineDisk(machine);
  if (!disk) return <div data-machine-disk="unknown" className="text-v2-small text-[var(--v2-muted)]">Free disk not reported</div>;
  const color = DISK_COLOR[disk.level];
  return <div data-machine-disk={disk.level} className="flex items-center gap-2 text-v2-small text-[var(--v2-muted)]">
    <span className="w-12 shrink-0">Disk</span>
    <span role="meter" aria-label="Disk used" aria-valuenow={Math.round(disk.usedPct)} aria-valuemin={0} aria-valuemax={100} aria-valuetext={disk.text}
      className="h-1.5 min-w-4 flex-1 overflow-hidden rounded-full bg-[var(--v2-track)]">
      <span className="block h-full" style={{ width: `${disk.usedPct}%`, background: disk.level === "ok" ? "var(--v2-accent)" : color }} />
    </span>
    <span className="shrink-0 tabular-nums" style={{ color }}>{disk.text}</span>
  </div>;
}
