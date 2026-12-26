// "This machine" on a machine's page (#18436): Trantor there, one test agent, and removing it.
import { useState, type ReactNode } from "react";
import { managed, testAgent, testProjects, type MachineShow } from "../../../features/machines/pageModel";
import { SETUP_NAMES, type Flow } from "../../../features/machines/onboardingTypes";
import type { MachineTask } from "../../../features/machines/taskStore";
import { Button } from "../../ui/Button";
import { Section } from "../../ui/Section";
import { Select } from "../../ui/Select";

export function MachineRowLine({ title, sub, children }: { title: string; sub: ReactNode; children?: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-3 border-b border-[var(--v2-edge)] px-[14px] py-2 last:border-0">
    <div className="min-w-0 flex-1">
      <div className="text-v2-base">{title}</div>
      <div className="text-v2-body text-[var(--v2-muted)]">{sub}</div>
    </div>
    {children}
  </div>;
}

function versionWords({ trantor }: MachineShow): string {
  if (!trantor.version) return `Not installed. Your Mac has ${trantor.local}.`;
  return trantor.version === trantor.local ? `Version ${trantor.version}, the same as your Mac.` : `Version ${trantor.version}. Your Mac has ${trantor.local}.`;
}

function testWords(flow: Flow | undefined): { text: string; failed?: boolean } | null {
  if (!flow?.testState && !flow?.commit) return null;
  if (flow.phase === "test" && flow.busy) {
    if (flow.stopping) return { text: "Stopping the test agent…" };
    return { text: flow.testState === "stopping" ? "Stopping the test agent…" : flow.testState === "working" ? "The test agent is making a commit…" : "Starting the test agent…" };
  }
  if (flow.phase === "ready") return { text: `The test agent made a commit on its own branch and was stopped. Commit ${flow.commit?.slice(0, 12)}` };
  return flow.error ? { text: flow.error, failed: true } : null;
}

export function MachineAbout({ show, task, flow, busy, onUpdate, onTest, onStop, onStopTest, children }: {
  onStop: () => void; onStopTest: () => void;
  children?: ReactNode; show: MachineShow; task?: MachineTask; flow?: Flow; busy: boolean; onUpdate: () => void; onTest: (project: string, agent: NonNullable<ReturnType<typeof testAgent>>) => void;
}) {
  // A project that just arrived counts before the machine is read again.
  const arrived = [...new Set([...testProjects(show), ...(task?.copies ?? []).filter(copy => copy.state === "ok" || copy.state === "present").map(copy => copy.project)])];
  const projects = arrived.filter(name => !task?.unfinished?.projects.includes(name));
  const [chosen, setChosen] = useState("");
  const project = projects.includes(chosen) ? chosen : projects[0];
  const agent = testAgent(show);
  const updating = task?.kind === "update" && task.busy;
  const step = task?.kind === "update" ? task.steps.find(row => row.state === "running") : undefined;
  const testing = flow?.phase === "test" && flow.busy;
  const result = testWords(flow);
  const blocked = !projects.length ? arrived.length ? "Finish setup first." : "Add a project first." : !agent ? "Sign in to an agent first." : "";
  return <Section title="This machine" flush>
    <MachineRowLine title="Trantor on this machine" sub={<>{versionWords(show)}
      {updating && <span role="status" className="block">{step ? `${SETUP_NAMES[step.id]} is working.` : "Updating…"}</span>}
      {task?.kind === "update" && !task.busy && task.error && <span role="alert" className="block text-[var(--v2-bad)]">Not updated: {task.error}</span>}
      {task?.kind === "update" && task.stopped && !task.error && <span role="status" className="block">Update stopped.</span>}
    </>}>
      {updating && <Button aria-label="Stop update" busy={task.stopping ?? false} busyLabel="Stopping…" onClick={onStop}>Stop</Button>}
      {managed(show) && (show.trantor.version !== show.trantor.local || updating) && <Button busy={updating} busyLabel="Updating…" disabled={busy && !updating} onClick={onUpdate}>Update</Button>}
    </MachineRowLine>
    <MachineRowLine title="Try it with one agent" sub={<>It makes one small commit on its own branch and stops.{blocked && ` ${blocked}`}
      {result && <span role={result.failed ? "alert" : "status"} className={`block ${result.failed ? "text-[var(--v2-bad)]" : ""}`}>{result.text}</span>}
    </>}>
      {!blocked && <Select aria-label="Project for the test" value={project} onChange={event => setChosen(event.target.value)}>
        {projects.map(name => <option key={name} value={name}>{name}</option>)}
      </Select>}
      {testing && <Button aria-label="Stop the test" busy={flow.stopping ?? false} busyLabel="Stopping…" onClick={onStopTest}>Stop</Button>}
      <Button variant={blocked ? "secondary" : "primary"} busy={testing} busyLabel="Testing…" disabled={!!blocked || (busy && !testing)}
        onClick={() => { if (project && agent) onTest(project, agent); }}>Run the test</Button>
    </MachineRowLine>
    {children}
  </Section>;
}
