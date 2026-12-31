// Screen 1 (#18436): every machine with one plain state.
import { Button } from "../../ui/Button";
import { agoText, blockedLine, managed, projectsPart, signedInNames, signedInPart, standing, type Standing } from "../../../features/machines/pageModel";
import { reportLine, workingLine, type MachineState } from "../../../features/machines/machineState";
import type { Detail } from "../../../features/machines/useMachineDetails";
import type { Flow } from "../../../features/machines/onboardingTypes";
import type { MachineTask } from "../../../features/machines/taskStore";
import { MachineStateWord } from "../../ui/MachineStateWord";
import { MachineIcon, MachineMeters, StandingChip } from "./MachineBits";

export const HERE_PAGE = "@here";
export const HERE_NAME = "This Mac";

export function hereStanding(signedIn: string[] | null): Standing { return signedIn && !signedIn.length ? "not-ready" : "ready"; }
export function hereLine(signedIn: string[] | null): string {
  return ["All your projects", signedIn && signedInPart(signedIn)].filter(Boolean).join(" · ");
}
export function taskLine(task: MachineTask | undefined): string {
  if (task?.kind === "add") return `Copying ${task.at ?? 1} of ${task.of ?? task.copies.length}`;
  return task?.kind === "update" ? "Updating Trantor." : "Setting it up.";
}

export type ListRow = { state: MachineState; detail?: Detail; busy: boolean; task?: MachineTask; flow?: Flow };

function Row({ row, signedIn, onOpen, onRetry }: { row: ListRow; signedIn: string[] | null; onOpen: (page: string) => void; onRetry: (label: string) => void }) {
  const { state, detail, busy, task } = row;
  const { here, added, report, label } = state;
  const show = detail?.show;
  const unfinished = !!task?.unfinished;
  const now = here ? hereStanding(signedIn) : added ? standing(show, busy, unfinished) : null;
  const silent = now === "silent";
  const page = here ? HERE_PAGE : added ? added.label : undefined;
  const summary = here ? hereLine(signedIn) : show ? [projectsPart(show), show.answering ? signedInPart(signedInNames(show)) : report?.ts ? `last heard from ${agoText(report.ts)}` : ""].filter(Boolean).join(" · ") : "";
  const working = report ? workingLine(report) : "";
  const third = busy ? taskLine(task) : silent ? "It may be switched off." : now === "not-ready" && show ? blockedLine(unfinished ? { ...show, missing: ["tools"] } : show) : working;
  const finish = now === "not-ready" && !here && managed(show);
  return <li data-machine={label} className="flex items-start gap-3 border-b border-[var(--v2-edge)] p-[14px] last:border-0">
    <MachineIcon here={here} os={show?.os} />
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-2"><strong className="text-v2-base">{here ? HERE_NAME : state.name}</strong><StandingChip standing={now} report={report} />{!silent && report?.ts && <MachineStateWord machine={report} />}</div>
      {summary && <div className="text-v2-body text-[var(--v2-text-2)]">{summary}</div>}
      {added && !detail?.error && !show && <div role="status" className="text-v2-body text-[var(--v2-muted)]">Checking this machine…</div>}
      {added && detail?.error && <div className="flex flex-wrap items-center gap-2 text-v2-body text-[var(--v2-bad)]">
        <span role="alert">Couldn't check this machine: {detail.error}</span>
        <Button size="sm" aria-label={`Check ${state.name} again`} onClick={() => onRetry(added.label)}>Try again</Button>
      </div>}
      {third && <div className="text-v2-body text-[var(--v2-muted)]">{third}</div>}
      {!silent && report?.stale && <div className="text-v2-body text-[var(--v2-muted)]">{reportLine(report)}</div>}
      {!silent && <MachineMeters report={report} />}
    </div>
    {page && <Button variant={finish ? "primary" : "secondary"} data-open={page} aria-label={`${finish ? "Finish setup" : "Open"} ${here ? HERE_NAME : state.name}`}
      onClick={() => onOpen(page)}>{finish ? "Finish setup" : "Open"}</Button>}
  </li>;
}

export function MachineList({ rows, signedIn, onOpen, onRetry }: { rows: ListRow[]; signedIn: string[] | null; onOpen: (page: string) => void; onRetry: (label: string) => void }) {
  return <ul aria-label="Machines" className="m-0 list-none rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] p-0">
    {rows.map(row => <Row key={row.state.label} row={row} signedIn={signedIn} onOpen={onOpen} onRetry={onRetry} />)}
  </ul>;
}
