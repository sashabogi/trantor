import { useEffect, useRef, useState } from "react";
import { onboardingStore, useMachineFlows, type OnboardingStore } from "../../../features/machines/onboardingStore";
import type { Flow } from "../../../features/machines/onboardingTypes";
import { Dialog } from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";
import { MachinePick } from "./MachinePick";
import { MachineInvite } from "./MachineInvite";
import { MachineSteps } from "./MachineSteps";
import { MachineAgents } from "./MachineAgents";

export function flowCaption(flow: Flow): string {
  if (flow.phase === "ready") return "Ready";
  if (!flow.busy) return "Needs you";
  return flow.phase === "invite" ? "Waiting for the computer" : flow.phase === "setup" ? "Setting up" : flow.phase === "test" ? "Testing" : "Checking sign-ins";
}
export function MachineProgress({ flow, store = onboardingStore, onOpen }: { flow: Flow; store?: OnboardingStore; onOpen: () => void }) {
  return <div className="flex flex-col gap-2">
    <p role="status" className="m-0 text-v2-base">{flowCaption(flow)}</p>
    {flow.phase === "setup" && <MachineSteps flow={flow} store={store} />}
    <Button className="self-start" variant="quiet" onClick={onOpen}>{flow.phase === "ready" ? "View setup" : "Continue setup"}</Button>
  </div>;
}
export function MachineAdd({ projects, project, device, onClose, readScript, store = onboardingStore }: { projects: string[]; project?: string; device?: string; onClose: () => void; store?: OnboardingStore; readScript?: (account?: string) => Promise<string> }) {
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState(device);
  const flow = useMachineFlows(store).find(row => row.device === selected);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => { content.current?.querySelector<HTMLElement>("h3")?.focus(); }, [flow?.phase]);
  return <Dialog size="wide" title={flow ? `Add ${flow.name}` : "Add a machine"} description="From a computer on your network to an agent that can work there." onClose={onClose}
    footer={<><Button onClick={onClose}>{flow?.phase === "ready" ? "Done" : flow ? "Later" : "Cancel"}</Button><div ref={setFooter} className="contents" /></>}>
    <div ref={content}>
    {!flow && <MachinePick footer={footer} projects={projects} project={project} onContinue={choice => { setSelected(choice.device); void store.invite(choice); }} />}
    {flow?.phase === "invite" && <MachineInvite footer={footer} flow={flow} store={store} readScript={readScript} />}
    {flow?.phase === "setup" && <MachineSteps footer={footer} flow={flow} store={store} />}
    {flow && (flow.phase === "agents" || flow.phase === "test") && <MachineAgents footer={footer} flow={flow} store={store} />}
    {flow?.phase === "ready" && <div role="status"><h3 tabIndex={-1} style={{ outline: "none", boxShadow: "none" }} className="text-v2-title">Ready</h3><p>The test agent made a commit on its own branch and was stopped. You can start agents on {flow.name}.</p><p className="text-v2-body">Commit {flow.commit?.slice(0, 12)}</p></div>}
    {flow?.error && !flow.cancelling && !flow.cancelled && !(flow.phase === "setup" && flow.steps.some(step => step.state === "failed")) && <ErrorState title={flow.phase === "invite" ? "Connection needs attention" : "Setup needs attention"} detail={flow.error} />}
    </div>
  </Dialog>;
}
