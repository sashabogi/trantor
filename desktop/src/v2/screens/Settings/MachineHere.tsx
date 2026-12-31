// This Mac's own page (#18436): how it is doing, its leftovers and the settings that live here.
import { leftoversLine, workingLine } from "../../../features/machines/machineState";
import type { CapacityMachine } from "../../../shared/api/capacity";
import { MachineStateWord } from "../../ui/MachineStateWord";
import { MachineMeters, StandingChip } from "./MachineBits";
import { MachinePageHead } from "./MachineDetail";
import { HERE_NAME, hereLine, hereStanding } from "./MachineList";
import { LocalMachineSettings } from "./OperatorSettings";

export function MachineHere({ report, signedIn, query, onBack }: { report?: CapacityMachine; signedIn: string[] | null; query: string; onBack: () => void }) {
  return <div data-machine-page="here" className="flex flex-col gap-4">
    <MachinePageHead title={HERE_NAME} sub={hereLine(signedIn)} chip={<StandingChip standing={hereStanding(signedIn)} report={report} />} onBack={onBack} />
    {report && <div className="rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] px-[14px] py-3 text-v2-body">
      <p className="m-0 flex items-center gap-2">{workingLine(report)}{report.ts && <MachineStateWord machine={report} />}</p>
      <MachineMeters report={report} />
      {report.ts && <p className="m-0 mt-1 break-words text-[var(--v2-muted)]">Leftovers: {leftoversLine(report)}</p>}
    </div>}
    <LocalMachineSettings query={query} />
  </div>;
}
