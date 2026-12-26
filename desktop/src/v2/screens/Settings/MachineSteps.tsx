import { Check, Circle, LoaderCircle, CircleAlert } from "lucide-react";
import { SETUP_NAMES, type Flow } from "../../../features/machines/onboardingTypes";
import type { OnboardingStore } from "../../../features/machines/onboardingStore";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";

export function MachineSteps({ flow, store }: { flow: Flow; store: OnboardingStore }) {
  const active = flow.steps.find(step => step.state === "running");
  const failed = flow.steps.find(step => step.state === "failed");
  const announcement = active ? `${SETUP_NAMES[active.id]} is working.` : failed ? `${SETUP_NAMES[failed.id]} needs you.` : flow.busy ? "Setting up the computer…" : "Setup is waiting for you.";
  return <div className="flex flex-col gap-2" aria-label="Setup steps">
    <h3 tabIndex={-1} className="m-0 text-v2-title">3. Trantor sets it up</h3>
    <p role="status" className="m-0 text-v2-body">{announcement}</p>
    <p className="m-0 text-v2-body text-[var(--v2-muted)]">You can close this window. Setup keeps going here on the machine's card.</p>
    {Object.entries(SETUP_NAMES).map(([id, title]) => {
      const step = flow.steps.find(row => row.id === id);
      const state = step?.state ?? "waiting";
      const icon = state === "ok" ? Check : state === "running" ? LoaderCircle : state === "failed" ? CircleAlert : Circle;
      return <div key={id} className="flex items-start gap-2 rounded-lg border border-[var(--v2-edge)] p-2">
        <Icon icon={icon} aria-hidden className="mt-1 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1"><strong>{title}</strong><span className="ml-2 text-v2-body">{state === "ok" ? "Done" : state === "running" ? "Working…" : state === "failed" ? "Needs you" : "Waiting"}</span>
          {step?.reason && <p className="m-0 text-v2-body">{step.reason}</p>}
          {state === "failed" && <p className="m-0 text-v2-body text-[var(--v2-muted)]">Check the connection and the account, then try this step again.</p>}
        </div>
        {state === "failed" && <Button size="sm" disabledReason={flow.busy ? "Wait for the current task" : null} aria-label={`Try ${title} again`} onClick={() => void store.setup(flow.device, id)}>Try again</Button>}
      </div>;
    })}
    {!flow.busy && flow.error && flow.steps.length > 0 && flow.steps.every(step => step.state === "ok") && <Button onClick={() => void store.setup(flow.device, "check")}>Check setup again</Button>}
    {!flow.busy && Object.keys(SETUP_NAMES).some(id => !flow.steps.some(step => step.id === id)) && <Button onClick={() => void store.setup(flow.device, Object.keys(SETUP_NAMES).find(id => !flow.steps.some(step => step.id === id)))}>Continue unfinished steps</Button>}
  </div>;
}
