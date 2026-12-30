import { useState } from "react";
import { Map as MapIcon } from "lucide-react";
import { Button } from "../../v2/ui/Button";
import { Icon } from "../../v2/ui/Icon";
import { PLANS, type MapNamer, type MapStatus } from "./api";
import { Select } from "../../v2/ui/Select";
import { counted } from "./model";

const rough = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2, notation: "compact", compactDisplay: "long" });

/** How far a map is, in files read; no guess at the time left. */
export function MapProgress({ status, updating }: { status: MapStatus; updating: boolean }) {
  const { progress } = status;
  const text = !progress?.total ? (updating ? "Updating the map…" : "Looking through the files…") : `${updating ? "Updating" : "Reading"} file ${Math.min(progress.done + 1, progress.total).toLocaleString("en-US")} of ${progress.total.toLocaleString("en-US")}`;
  return <div className="pmap-progress" role="status"><span>{text}</span>
    {progress && progress.total > 0 && <progress max={progress.total} value={progress.done} aria-label="Files read" />}</div>;
}

/** The one page a project without a map has: what a map is, what it takes, one button. */
export function MapStart({ project, status, error, make }: { project: string; status: MapStatus; error: string; make: (namer?: MapNamer) => Promise<void> }) {
  const [busy, setBusy] = useState(false), [namer, setNamer] = useState<MapNamer>("codex"), { estimate } = status, trouble = error || status.error;
  const open = status.here && !(estimate?.with ?? null), plan = estimate?.plan ?? PLANS.find(p => p.value === namer)?.label;
  if (status.state === "making") return <div className="pmap-start"><Icon icon={MapIcon} size={20} /><h2>The map of {project} is being made</h2><MapProgress status={status} updating={false} /><p>You can go on working. It keeps going when you leave this page.</p></div>;
  return <div className="pmap-start"><Icon icon={MapIcon} size={20} />
    <h2>{project} has no map yet</h2>
    <p>A map shows what this project is made of, in plain words: its parts and what each one does, what happens step by step when somebody uses it, and what changed in the last days.</p>
    {!status.here ? <p>This project isn't on this Mac. Make the map on the machine that has it, then it shows up here too.</p> : <>
      {estimate ? <p>To make it, an agent reads {counted(estimate.files, "file")} once. That takes {estimate.tokens < 1000 ? "less than a thousand" : `about ${rough.format(estimate.tokens)}`} tokens of your {plan}. Later only changed files are read again.</p>
        : <p>To make it, an agent reads the project's files once. How much of your {plan} that takes could not be worked out.</p>}
      {open && <div className="pmap-namer"><Select label="Who names the parts" value={namer} onChange={e => setNamer(PLANS.find(p => p.value === e.target.value)?.value ?? "codex")}>{PLANS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}</Select></div>}
      {trouble && <p role="alert" className="pmap-trouble">{trouble}</p>}
      <Button variant="primary" busy={busy} busyLabel="Starting…" onClick={() => { setBusy(true); void make(open ? namer : undefined).finally(() => setBusy(false)); }}>{status.error ? "Go on making the map" : "Make the map"}</Button>
    </>}
  </div>;
}
