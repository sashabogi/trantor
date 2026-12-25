import { useState } from "react";
import { Button } from "../../v2/ui/Button";
import { ErrorState } from "../../v2/ui/ErrorState";
import type { OpenRefusal } from "./openRefusal";
import { takeoverNow } from "./takeover";

/** Why a Start or Resume did nothing, beside the button that was clicked (#18233). */
export function OpenRefused({ project, refusal, onBroughtIn }: { project: string; refusal: OpenRefusal; onBroughtIn: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  if (!refusal.outside) return <ErrorState title={`${project} did not start: ${refusal.text}`} />;
  const bringIn = async () => {
    setBusy(true); setProblem("");
    try { await takeoverNow(project); onBroughtIn(); }
    catch (error) { setProblem(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  return <OutsideSession text={refusal.text} problem={problem} busy={busy} onBringIn={refusal.bringIn ? () => void bringIn() : undefined} />;
}

export function OutsideSession({ text, problem, busy = false, onBringIn }: { text: string; problem?: string; busy?: boolean; onBringIn?: () => void }) {
  return <div role="status" className="flex flex-col items-start gap-2 p-3 text-left text-v2-body text-[var(--v2-text-2)]">
    <p className="m-0">{text}</p>
    {problem && <p role="alert" className="m-0 text-[var(--v2-warn)]">{problem}</p>}
    {onBringIn && <Button variant="primary" busy={busy} busyLabel="Bringing it in…" onClick={onBringIn}>Bring it in</Button>}
  </div>;
}
