import { Check, Circle, LoaderCircle, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { attachmentLabel, bytes, includedBytes, wakeMode, type Progress, type WizardState } from "./projectWizard";
export function CreatingStep({ state: s }: { state: WizardState }) {
  const ready = s.path === "clone" || s.inspection?.git === "ready";
  const labels = {
    git: [s.path === "clone" ? "Copy the Git repository" : "Make the Git repository", s.path === "clone" ? "Copying the Git repository" : "Making the Git repository", s.path === "clone" ? "Git repository copied" : "Git repository made"],
    version: ["Save the first version", "Saving the first version", "First version saved"],
    project: [`Add ${s.name} to your projects`, `Adding ${s.name} to your projects`, `${s.name} is in your projects`],
    agent: ["Start the agent", "Starting the agent", "The agent started"],
  } satisfies Record<Progress["step"], [string, string, string]>;
  return <><div aria-live="polite">{(["git", "version", "project", "agent"] as const).filter(step => !(ready && step === "version") && !(s.path === "folder" && ready && step === "git")).map(step => {
    const p = s.progress[step];
    const done = p?.state === "done" || p?.state === "skipped" || (!!s.project && step !== "agent");
    const failed = p?.state === "failed" || (s.phase === "failed" && step === "agent" && !!s.project);
    const running = !failed && !done && (p?.state === "running" || (s.phase === "waking" && step === "agent"));
    const detail = failed ? s.error : p?.detail ?? (step === "git" ? "On this Mac only" : step === "version" ? (s.inspection ? bytes(includedBytes(s)) : "") : step === "agent" ? wakeMode(s) === "wait" ? "Waiting for you in Chat" : wakeMode(s) === "review" ? "With your brief for the crew to review" : `With your message${s.files.length ? ` and ${s.files.map(f => attachmentLabel(s.folder, f)).join(", ")}` : ""}` : !done ? "Next" : "");
    return <div className="stp" key={step}><span className={`st ${failed ? "s-bad" : done ? "s-ok" : running ? "s-run" : "s-wait"}`}><Icon icon={failed ? X : done ? Check : running ? LoaderCircle : Circle} size={14} /></span>
      <div className="sp1"><div>{failed ? step === "agent" ? "The agent did not start" : "This step did not finish" : labels[step][done ? 2 : running ? 1 : 0]}</div><div className="sm">{detail}</div></div></div>;
  })}</div>{s.phase === "failed" && <p role="alert" className="t2">{s.project ? "Try again when the problem is fixed. Only the last step runs again, with the same message." : s.error}</p>}</>;
}
