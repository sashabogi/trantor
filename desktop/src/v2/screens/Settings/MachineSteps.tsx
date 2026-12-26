import { SETUP_NAMES, type Flow } from "../../../features/machines/onboardingTypes";
import type { OnboardingStore } from "../../../features/machines/onboardingStore";
import { Button } from "../../ui/Button";
import { MachineStatus } from "./MachineStatus";
import { MachineFooter } from "./MachineFooter";

export function MachineSteps({ flow, store, footer }: { flow: Flow; store: OnboardingStore; footer?: HTMLElement | null }) {
  const active = flow.steps.find(step => step.state === "running");
  const failed = flow.steps.find(step => step.state === "failed");
  const announcement = active ? `${SETUP_NAMES[active.id]} is working.` : failed ? `${SETUP_NAMES[failed.id]} needs you.` : flow.busy ? "Setting up the computer…" : "Setup is waiting for you.";
  return <div className="flex flex-col gap-1" aria-label="Setup steps">
    <h3 tabIndex={-1} style={{ outline: "none", boxShadow: "none" }} className="m-0 text-v2-title">3. Trantor sets it up</h3>
    <p role="status" className="m-0 text-v2-body">{announcement}</p>
    <p className="m-0 text-v2-body text-[var(--v2-muted)]">You can close this window. Setup keeps going here on the machine's card.</p>
    {Object.entries(SETUP_NAMES).map(([id, title]) => {
      const step = flow.steps.find(row => row.id === id);
      const state = step?.state ?? "waiting";
      return <div key={id} className="flex items-start gap-3 border-b border-[var(--v2-edge-2)] py-2 last:border-0">
        <MachineStatus state={state} />
        <div className="min-w-0 flex-1"><div className="flex items-baseline justify-between gap-3"><strong className="font-medium">{title}</strong><span className="text-v2-body text-[var(--v2-muted)]">{state === "ok" ? "Done" : state === "running" ? "Working…" : state === "failed" ? "Needs you" : "Waiting"}</span></div>
          {step?.reason && <p className="m-0 text-v2-body">{step.reason}</p>}
          {state === "failed" && step?.next && <p className="m-0 text-v2-body text-[var(--v2-muted)]">{step.next}</p>}
        </div>
        {state === "failed" && <Button size="sm" disabledReason={flow.busy ? "Wait for the current task" : null} aria-label={`Try ${title} again`} onClick={() => void store.setup(flow.device, id)}>Try again</Button>}
      </div>;
    })}
    <MachineFooter target={footer}>
    {!flow.busy && flow.error && flow.steps.length > 0 && flow.steps.every(step => step.state === "ok") && <Button onClick={() => void store.setup(flow.device, "check")}>Check setup again</Button>}
    {!flow.busy && !failed && Object.keys(SETUP_NAMES).some(id => !flow.steps.some(step => step.id === id)) && <Button onClick={() => void store.setup(flow.device, Object.keys(SETUP_NAMES).find(id => !flow.steps.some(step => step.id === id)))}>Continue unfinished steps</Button>}
    </MachineFooter>
  </div>;
}
