// Which plan writes the map, whether it can, and what to do when it can't. The page before a map and the line over an old one share it.
import { useState } from "react";
import { Button } from "../../v2/ui/Button";
import { Select } from "../../v2/ui/Select";
import { PLANS, type MapNamer, type MapStatus } from "./api";
import type { MapRun } from "./model";

const NAME = { claude: "Claude", codex: "Codex", kimi: "Kimi" } as const satisfies Record<MapNamer, string>;
const agents: readonly MapNamer[] = ["claude", "codex", "kimi"];

/** What an engine sentence is about: a plan that isn't signed in, one that is used up, or anything else in its own words. */
export function readTrouble(error: string | null): { plan: MapNamer | null; kind: "login" | "limit" | "other"; text: string } | null {
  if (!error) return null;
  const plan = agents.find(a => error.startsWith(`${NAME[a]} `)) ?? null;
  if (plan && /^\w+ is not logged in/.test(error)) return { plan, kind: "login", text: `${NAME[plan]} isn't signed in on this Mac.` };
  if (plan && /^\w+ cannot take more/.test(error)) return { plan, kind: "limit", text: `${NAME[plan]} takes no more questions for now. What was read is kept.` };
  return { plan, kind: "other", text: error };
}

export type PlanChoice = ReturnType<typeof usePlan>;
/** The plan in the field: picked here, else the saved one, else the one that failed, else one that can start. */
export function usePlan(status: MapStatus, error: string) {
  const [picked, pick] = useState<MapNamer | null>(null), { estimate } = status, trouble = readTrouble(error || status.error);
  const { available, possible } = estimate ?? {}, saved = estimate?.with ?? null;
  const plan: MapNamer = picked ?? saved ?? trouble?.plan ?? available?.[0] ?? "codex";
  const missing = (p: MapNamer) => possible !== undefined && !possible.includes(p);
  const signedOut = (p: MapNamer) => !missing(p) && ((available !== undefined && !available.includes(p)) || (trouble?.kind === "login" && trouble.plan === p));
  // With no plan saved the engine's own total is counted for Codex.
  const tokens = estimate?.byPlan?.[plan] ?? (estimate && (saved === plan || (!saved && (plan === "codex" || !estimate.byPlan))) ? estimate.tokens : null);
  // The saved plan is not saved again: "the plan with the most left" would turn into the one it chose today.
  return { plan, pick, trouble, tokens, missing, signedOut, given: plan === saved ? undefined : plan, label: PLANS.find(p => p.value === plan)?.label ?? NAME[plan] };
}

export function PlanField({ choice }: { choice: PlanChoice }) {
  const { plan, pick, missing, signedOut } = choice;
  return <div className="pmap-namer"><Select label="Who names the parts" value={plan} onChange={e => pick(PLANS.find(p => p.value === e.target.value)?.value ?? null)}>
    {PLANS.map(p => <option key={p.value} value={p.value}>{p.label}{missing(p.value) ? ", not installed" : signedOut(p.value) ? ", not signed in" : ""}</option>)}</Select></div>;
}

/** One press that starts, and beside it the way to sign in when the plan needs that first. */
export function PlanButtons({ choice, label, start, signIn }: { choice: PlanChoice; label: string; start: (namer?: MapNamer) => Promise<void>; signIn: (namer: MapNamer) => Promise<void> }) {
  const [busy, setBusy] = useState(false), [open, setOpen] = useState<MapNamer | null>(null), [failed, setFailed] = useState(""), { plan } = choice;
  const enter = () => {
    setOpen(plan); setFailed("");
    signIn(plan).catch((error: Error | string) => setFailed(`The sign-in could not be opened: ${error instanceof Error ? error.message : error}`)).finally(() => setOpen(null));
  };
  return <><div className="pmap-actions">
    <Button variant="primary" busy={busy} busyLabel="Starting…" onClick={() => { setBusy(true); void start(choice.given).finally(() => setBusy(false)); }}>{label}</Button>
    {choice.signedOut(plan) && <Button busy={open === plan} busyLabel="Waiting for the sign-in…" onClick={enter}>Sign in to {NAME[plan]}</Button>}</div>
    {open === plan && <p role="status">The sign-in is open in a terminal in this project's Workspace. Finish it there, then try again here.</p>}
    {failed && <p role="alert" className="pmap-trouble">{failed}</p>}</>;
}

/** Whether the map in sight is the last run's own, saved before that was through; else it is the one from before. */
export function runOf({ state, map, progress, error }: MapStatus): MapRun {
  const own = map !== null && progress !== null && Date.parse(map.madeAt) >= Date.parse(progress.startedAt);
  return state === "making" && (own || !map?.flows.length) ? "making" : own && error ? "stopped" : null;
}

/** Over a map that is there: what the last run could not do. The map under it stays as it was. */
export function MapNotice({ status, error, start, signIn }: { status: MapStatus; error: string; start: (namer?: MapNamer) => Promise<void>; signIn: (namer: MapNamer) => Promise<void> }) {
  const choice = usePlan(status, error), { trouble } = choice, own = status.map?.parts.filter(p => p.kind !== "outside") ?? [];
  const blank = own.length > 0 && own.every(p => !p.summary);
  if (status.state === "making" || !status.here || (!trouble && !blank)) return null;
  return <div className="pmap-notice"><p role="alert"><strong>{blank ? "The parts have no descriptions yet." : runOf(status) === "stopped" ? "The map is not finished. This is what is there so far." : status.error ? "The map could not be updated. This is the one from before." : "That did not work."}</strong> {trouble?.text ?? "An agent can read the files and write them."}</p>
    <PlanField choice={choice} /><PlanButtons choice={choice} label="Try again" start={start} signIn={signIn} /></div>;
}
