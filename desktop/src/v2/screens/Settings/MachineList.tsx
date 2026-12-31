// Screen 1 (#18436): every machine with one plain state.
import { Button } from "../../ui/Button";
import { agoText, blockedLine, managed, projectsPart, signedInNames, signedInPart, standing, type Standing } from "../../../features/machines/pageModel";
import { reportLine, workingLine, type MachineState } from "../../../features/machines/machineState";
import { joinAccounts, latestReading, mainAccount } from "../../../features/fleet/machinesViewModel";
import type { Machine } from "../../../features/machines/api";
import type { CapacityMachine } from "../../../shared/api/capacity";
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

const nameOf = ({ state }: ListRow) => state.here ? HERE_NAME : state.name;
type Acts = { signedIn: string[] | null; onOpen: (page: string) => void; onRetry: (label: string) => void };

/** One account: its standing, what is on it, and its own page. Inside a computer's row, that row shows the computer's `reading`. */
function Account({ row, name, inside = false, reading, signedIn, onOpen, onRetry }: Acts & { row: ListRow; name: string; inside?: boolean; reading?: CapacityMachine }) {
  const { state, detail, busy, task } = row;
  const { here, added, report } = state;
  const show = detail?.show;
  const unfinished = !!task?.unfinished;
  const now = here ? hereStanding(signedIn) : added ? standing(show, busy, unfinished) : null;
  const silent = now === "silent";
  const page = here ? HERE_PAGE : added ? added.label : undefined;
  const summary = here ? hereLine(signedIn) : show ? [projectsPart(show), show.answering ? signedInPart(signedInNames(show)) : report?.ts ? `last heard from ${agoText(report.ts)}` : ""].filter(Boolean).join(" · ") : "";
  const working = report ? workingLine(report) : "";
  const third = busy ? taskLine(task) : silent ? "It may be switched off." : now === "not-ready" && show ? blockedLine(unfinished ? { ...show, missing: ["tools"] } : show) : working;
  const finish = now === "not-ready" && !here && managed(show);
  return <>
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-2"><strong className={inside ? "text-v2-body" : "text-v2-base"}>{name}</strong><StandingChip standing={now} report={inside ? reading : report} />{!inside && !silent && report?.ts && <MachineStateWord machine={report} />}</div>
      {summary && <div className="text-v2-body text-[var(--v2-text-2)]">{summary}</div>}
      {added && !detail?.error && !show && <div role="status" className="text-v2-body text-[var(--v2-muted)]">Checking this machine…</div>}
      {added && detail?.error && <div className="flex flex-wrap items-center gap-2 text-v2-body text-[var(--v2-bad)]">
        <span role="alert">Couldn't check this machine: {detail.error}</span>
        <Button size="sm" aria-label={`Check ${name} again`} onClick={() => onRetry(added.label)}>Try again</Button>
      </div>}
      {third && <div className="text-v2-body text-[var(--v2-muted)]">{third}</div>}
      {!inside && !silent && <Reading report={report} />}
    </div>
    {page && <Button variant={finish ? "primary" : "secondary"} data-open={page} aria-label={`${finish ? "Finish setup" : "Open"} ${name}`}
      onClick={() => onOpen(page)}>{finish ? "Finish setup" : "Open"}</Button>}
  </>;
}

function Reading({ report }: { report?: CapacityMachine }) {
  return <>
    {report?.stale && <div className="text-v2-body text-[var(--v2-muted)]">{reportLine(report)}</div>}
    <MachineMeters report={report} />
  </>;
}

/** One computer. With several accounts on it (#19270) they stand inside, each with its own page. */
function Computer({ rows, ...acts }: Acts & { rows: ListRow[] }) {
  const main = rows.find(row => row.state.here) ?? mainAccount(rows, row => row.state.label);
  const reports = rows.flatMap(row => row.state.report ?? []);
  const reading = reports.length ? latestReading(reports) : undefined;
  const os = main.detail?.show?.os ?? rows.find(row => row.detail?.show?.os)?.detail?.show?.os;
  return <li data-machine={main.state.label} className="flex items-start gap-3 border-b border-[var(--v2-edge)] p-[14px] last:border-0">
    <MachineIcon here={main.state.here} os={os} />
    {rows.length === 1 ? <Account row={main} name={nameOf(main)} {...acts} /> : <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-2"><strong className="text-v2-base">{nameOf(main)}</strong>{reading?.ts && <MachineStateWord machine={reading} />}</div>
      <div className="text-v2-body text-[var(--v2-muted)]">{rows.length} accounts on this computer</div>
      <Reading report={reading} />
      <ul aria-label={`Accounts on ${nameOf(main)}`} className="m-0 mt-2 list-none border-l border-[var(--v2-edge)] p-0">
        {rows.map(row => {
          // Two accounts with one name are told apart by their label.
          const name = rows.some(other => other !== row && nameOf(other) === nameOf(row)) ? `${nameOf(row)} (${row.state.label})` : nameOf(row);
          return <li key={row.state.label} data-account={row.state.label} className="flex items-start gap-3 py-1.5 pl-3">
            <Account row={row} name={name} inside reading={reading} {...acts} />
          </li>;
        })}
      </ul>
    </div>}
  </li>;
}

export function MachineList({ rows, machines, ...acts }: Acts & { rows: ListRow[]; machines: readonly Machine[] }) {
  return <ul aria-label="Machines" className="m-0 list-none rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] p-0">
    {joinAccounts(rows, row => row.state.label, machines).map(group => <Computer key={group.map(row => row.state.label).join("|")} rows={group} {...acts} />)}
  </ul>;
}
