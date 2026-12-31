// The page of one added machine (#18436). It reads what the machine answers now, so it works after a restart.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, Pencil } from "lucide-react";
import type { Machine } from "../../../features/machines/api";
import { agoText, machineFacts, managed, missingBox, standing, type KnownProject, type MachineShow } from "../../../features/machines/pageModel";
import type { AgentId, Flow } from "../../../features/machines/onboardingTypes";
import type { MachineTask } from "../../../features/machines/taskStore";
import type { Detail } from "../../../features/machines/useMachineDetails";
import type { CapacityMachine } from "../../../shared/api/capacity";
import { leftoversLine } from "../../../features/machines/machineState";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";
import { Icon } from "../../ui/Icon";
import { IconButton } from "../../ui/IconButton";
import { Section } from "../../ui/Section";
import { MachineAbout, MachineRowLine } from "./MachineAbout";
import { MachineAccounts } from "./MachineAccounts";
import { MachineAddProjects } from "./MachineAddProjects";
import { MachineStateWord } from "../../ui/MachineStateWord";
import { StandingChip } from "./MachineBits";
import { MachineLogin } from "./MachineLogin";
import { MachineProjects } from "./MachineProjects";
import { MachineRename } from "./MachineRename";

export function MachinePageHead({ title, sub, chip, onBack, onRename }: { title: string; sub: string; chip: ReactNode; onBack: () => void; onRename?: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <header className="flex flex-col items-start gap-1">
    <Button variant="quiet" size="sm" className="-ml-2" icon={<Icon icon={ChevronLeft} size={14} />} onClick={onBack}>Machines</Button>
    <div className="flex flex-wrap items-center gap-2">
      <h1 ref={heading} tabIndex={-1} style={{ outline: "none", boxShadow: "none" }} className="m-0 break-words text-v2-display font-semibold tracking-[-0.01em]">{title}</h1>
      {onRename && <IconButton label="Rename" title="Rename this machine" onClick={onRename}><Icon icon={Pencil} /></IconButton>}
      {chip}
    </div>
    {sub && <p className="m-0 text-v2-body text-[var(--v2-muted)]">{sub}</p>}
  </header>;
}

export type MachineDetailProps = {
  machine: Machine; detail?: Detail; report?: CapacityMachine; task?: MachineTask; flow?: Flow; busy: boolean; settingUp: boolean;
  onBack: () => void; onCheck: () => void; onRemove: () => void; onRenamed: () => void;
  onAdd: (projects: string[]) => void; onFinish: (show: MachineShow) => void; onUpdate: () => void;
  onTest: (show: MachineShow, project: string, agent: AgentId) => void; onStop: () => void; onStopTest: () => void; onAddMachine: () => void;
};

export function MachineDetail({ machine, detail, report, task, flow, busy, settingUp, onBack, onCheck, onRemove, onRenamed, onAdd, onFinish, onUpdate, onTest, onStop, onStopTest, onAddMachine }: MachineDetailProps) {
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [signing, setSigning] = useState<AgentId>();
  const [known, setKnown] = useState<KnownProject[]>([]);
  const show = detail?.show;
  const name = machine.name || machine.label;
  const unfinished = task?.unfinished?.reason;
  const now = standing(show, settingUp, unfinished !== undefined);
  const gitStep = task?.steps.find(row => row.id === "git" && row.state === "failed");
  const gitMissing = show?.missing.includes("git") || !!gitStep;
  const gitReason = gitStep?.reason || show?.reason;
  const gitInstall = gitStep?.next || show?.gitInstall;
  const box = !gitMissing && show && show.answering && !busy && managed(show) ? missingBox(show, unfinished) : null;
  const firstAgent = show?.agents.find(row => row.installed === true && row.signedIn !== true)?.id;
  const act = () => {
    if (!show || !box) return;
    if (box.action === "setup") onFinish(show);
    else if (box.action === "project") setAdding(true);
    else if (firstAgent) setSigning(firstAgent);
  };
  const actionWord = box?.action === "setup" ? "Finish setup" : box?.action === "project" ? "Add projects" : "Sign in";
  // Copying takes more in its queue; a setup, an update or a test does not.
  const held = busy && !(task?.kind === "add" && task.busy);
  const leftovers = report?.ts && report.guardian && report.guardian.mode !== "off" && report.guardian.mode !== "stale" && (report.guardian.leftovers || report.guardian.stopped24h) ? leftoversLine(report) : "";
  const remove = <MachineRowLine title="Remove this machine" sub="You also get a line that cleans up on the other computer.">
    <Button variant="danger" disabledReason={busy ? "Wait for the current task" : null} disabledReasonPlacement="tooltip" onClick={onRemove}>Remove</Button>
  </MachineRowLine>;
  return <div data-machine-page={machine.label} className="flex flex-col gap-4">
    <MachinePageHead title={name} sub={show ? machineFacts(show) : ""} chip={<><StandingChip standing={now} report={report} />{report?.ts && now !== "silent" && <MachineStateWord machine={report} />}</>} onBack={onBack} onRename={() => setRenaming(true)} />
    {!show && !detail?.error && <p role="status" className="m-0 text-v2-body text-[var(--v2-muted)]">Checking this machine…</p>}
    {detail?.error && <ErrorState title="Couldn't check this machine" detail={detail.error} onRetry={onCheck} />}
    {show && !show.answering && !gitMissing && <div className="rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] px-[14px] py-3">
      <p role="status" className="m-0 text-v2-base font-semibold">This machine isn't answering</p>
      <p className="m-0 text-v2-body text-[var(--v2-muted)]">It may be switched off.{show.reason ? ` ${show.reason}` : ""}{report?.ts ? ` Last heard from ${agoText(report.ts)}.` : ""}</p>
      <Button className="mt-2" busy={detail?.loading ?? false} busyLabel="Checking…" onClick={onCheck}>Check again</Button>
    </div>}
    {show && !managed(show) && <div className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] px-[14px] py-3">
      <p className="m-0 min-w-0 flex-1 text-v2-body">This machine was added by hand. Add it again with Add a machine to manage it here.</p>
      <Button variant="primary" onClick={onAddMachine}>Add a machine</Button>
    </div>}
    {gitMissing && <div data-missing className="rounded-xl border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-[14px] py-3">
      <p className="m-0 text-v2-base font-semibold">Git needs to be installed</p>
      <p className="text-v2-body">{gitReason}</p>
      {gitInstall && <div className="flex items-center gap-2"><code>{gitInstall}</code><Button onClick={() => void navigator.clipboard.writeText(gitInstall)}>Copy command</Button></div>}
      <Button onClick={onCheck}>Check again</Button>
    </div>}
    {box && <div data-missing className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-[14px] py-3">
      <div className="min-w-0 flex-1">
        <p className="m-0 text-v2-base font-semibold">{box.title}</p>
        <p className="m-0 text-v2-body text-[var(--v2-text-2)]">{box.detail}</p>
      </div>
      {(box.action !== "signin" || firstAgent) && <Button variant="primary" onClick={act}>{actionWord}</Button>}
    </div>}
    {task?.kind === "setup" && task.busy && <div className="flex flex-wrap items-center gap-3">
      <p role="status" className="m-0 flex-1 text-v2-body text-[var(--v2-muted)]">Finishing setup. You can close this page.</p>
      <Button aria-label="Stop setup" busy={task.stopping ?? false} busyLabel="Stopping…" onClick={onStop}>Stop</Button>
    </div>}
    {task?.stopError && <ErrorState title="Still running" detail={task.stopError} />}
    {task?.refused && !gitMissing && <ErrorState title="No projects were added" detail={task.refused}
      action={show?.answering && managed(show) && (show.trantor.version !== show.trantor.local || task.refused.includes("Update Trantor")) ? { label: "Update", onClick: onUpdate } : undefined} />}
    {unfinished && !box && !gitMissing && <ErrorState title="Setup stopped early" detail={unfinished} />}
    {task && !task.busy && task.error && !unfinished && !gitMissing && task.kind !== "update" && <ErrorState title={task.kind === "add" ? "Adding projects stopped early" : "Setup stopped early"} detail={task.error} />}
    {show && <MachineProjects show={show} task={task} known={known} busy={held} onAdd={() => setAdding(true)} onRetry={project => onAdd([project])} onStop={onStop} />}
    {show?.answering && <MachineAccounts show={show} checking={detail?.loading ?? false} onCheck={onCheck} />}
    {show?.answering
      ? <MachineAbout show={show} task={task} flow={flow} busy={busy} onUpdate={onUpdate} onTest={(project, agent) => onTest(show, project, agent)} onStop={onStop} onStopTest={onStopTest}>{remove}</MachineAbout>
      : <Section title="This machine" flush>{remove}</Section>}
    {leftovers && <p className="m-0 break-words text-v2-body text-[var(--v2-muted)]">Leftovers: {leftovers}</p>}
    {adding && show && <MachineAddProjects label={machine.label} name={name} present={[...show.projects.filter(row => row.present === true).map(row => row.project), ...(task?.copies ?? []).filter(copy => !["failed", "skipped", "stopped"].includes(copy.state)).map(copy => copy.project)]}
      onClose={() => setAdding(false)} onAdd={(projects, list) => { setKnown(list); setAdding(false); onAdd(projects); }} />}
    {renaming && <MachineRename label={machine.label} name={name} onClose={() => setRenaming(false)} onRenamed={onRenamed} />}
    {signing && <MachineLogin machine={machine.label} name={name} agent={signing} onClose={() => { setSigning(undefined); onCheck(); }} />}
  </div>;
}
