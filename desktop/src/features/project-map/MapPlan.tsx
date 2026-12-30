// Which plan writes the map, whether it can, and what to do when it can't. The page before a map and the line over an old one share it.
import { useState } from "react";
import { Button } from "../../v2/ui/Button";
import { Select } from "../../v2/ui/Select";
import type { SignInHere } from "../machines/useSignInHere";
import { PLANS, type LowPlan, type MapNamer, type MapStatus } from "./api";
import type { MapRun } from "./model";

const NAME = { claude: "Claude", codex: "Codex", kimi: "Kimi" } as const satisfies Record<MapNamer, string>;
const agents: readonly MapNamer[] = ["claude", "codex", "kimi"];

/** What an engine sentence is about: a plan that isn't signed in, one that is used up, or anything else in its own words. */
export function readTrouble(error: string | null): { plan: MapNamer | null; kind: "login" | "limit" | "other"; text: string } | null {
  if (!error) return null;
  if (error.startsWith("Sign in first")) return { plan: null, kind: "login", text: error };
  if (error.startsWith("No signed-in plan has enough left")) return { plan: null, kind: "limit", text: error };
  const plan = agents.find(a => error.startsWith(`${NAME[a]} `)) ?? null;
  if (plan && /^\w+ is not logged in/.test(error)) return { plan, kind: "login", text: `${NAME[plan]} isn't signed in on this Mac.` };
  if (plan && /^\w+ cannot take more/.test(error)) return { plan, kind: "limit", text: `${NAME[plan]} takes no more questions for now. What was read is kept.` };
  return { plan, kind: "other", text: error };
}

const when = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** How much a nearly empty plan has left, and when it has more. */
function lowText({ plan, left, at }: LowPlan): string {
  const back = new Date(at ?? "");
  return `${NAME[plan]} ${left ? `has ${left}% left` : "is used up"}${Number.isNaN(back.getTime()) ? ". When it has more is not known." : `, and has more from ${when.format(back)}.`}`;
}

/** Signing in, as the page needs it. `ended`: the plan whose sign-in was over while this page was open. */
export type PlanSignIn = Pick<SignInHere, "of" | "signedInAt" | "open" | "cancel"> & { ended: MapNamer | null; checking: boolean };
export type PlanChoice = ReturnType<typeof usePlan>;
/** The plan in the field: picked here, else the saved one, else the one that failed, else one that can start. Over a map that Settings gives no agent it stays empty until somebody chooses. */
export function usePlan(status: MapStatus, error: string, signIn: PlanSignIn) {
  const [picked, pick] = useState<MapNamer | null>(null), { estimate } = status, known = estimate ?? status.counting, told = readTrouble(error || status.error);
  const { available, possible } = known ?? {};
  const saved = (status.saved === undefined || status.saved === "auto" ? known?.with : status.saved) ?? null, none = status.map !== null && status.saved === null;
  const lows = known?.low ?? [], isLow = (p: MapNamer | null) => lows.some(l => l.plan === p);
  const first = none ? null : saved ?? told?.plan ?? available?.[0] ?? "codex";
  // With every plan nearly empty none looks chosen; one picked by hand is shown, and still can't start.
  const plan: MapNamer | null = picked ?? (isLow(first) ? null : first), low = plan === null || isLow(plan);
  const left = low ? lows.filter(l => plan === null || l.plan === plan).map(lowText).join(" ") : "";
  // Signed in after the run that failed for it: that reason is gone, whatever the last run wrote down.
  const since = (p: MapNamer) => { const row = signIn.of(p), at = signIn.signedInAt(p) ?? (row?.state === "signed-in" ? row.at ?? 0 : null); return at !== null && !(Date.parse(status.progress?.startedAt ?? "") >= at); };
  const trouble = told?.kind === "login" && [told.plan ?? plan].some(p => p !== null && since(p)) ? null : told;
  const missing = (p: MapNamer) => possible !== undefined && !possible.includes(p);
  const signedOut = (p: MapNamer) => !missing(p) && ((available !== undefined && !available.includes(p)) || (trouble?.kind === "login" && trouble.plan === p));
  // With no plan saved the engine's own total is counted for Codex.
  const tokens = (plan && estimate?.byPlan?.[plan]) ?? (estimate && (estimate.with === plan || (!estimate.with && (plan === "codex" || !estimate.byPlan))) ? estimate.tokens : null);
  // "The plan with the most left" found none, though one is signed in: that is said until somebody picks one.
  const why = plan === null && lows.length ? "No signed-in plan has enough left to start now." : status.saved === "auto" && picked === null && !known?.with && available?.length ? known?.reason ?? null : null;
  // The saved plan is not saved again: "the plan with the most left" would turn into the one it chose today.
  return { plan, pick, trouble, told, why, low, left, tokens, missing, signedOut, signIn, given: plan === saved ? undefined : plan ?? undefined, name: plan ? NAME[plan] : "", label: PLANS.find(p => p.value === plan)?.label ?? "" };
}

export function PlanField({ choice }: { choice: PlanChoice }) {
  const { plan, pick, missing, signedOut } = choice;
  return <div className="pmap-namer"><Select label="Who names the parts" value={plan ?? ""} onChange={e => pick(PLANS.find(p => p.value === e.target.value)?.value ?? null)}>
    {plan === null && <option value="" disabled>Choose a plan</option>}
    {PLANS.map(p => <option key={p.value} value={p.value}>{p.label}{missing(p.value) ? ", not installed" : signedOut(p.value) ? ", not signed in" : ""}</option>)}</Select></div>;
}

/** One press that starts, or first the sign-in when the plan needs that: open, checked, and how it went. */
export function PlanButtons({ choice, label, start }: { choice: PlanChoice; label: string; start: (namer?: MapNamer) => Promise<void> }) {
  const [busy, setBusy] = useState(false), { plan, name, signIn } = choice;
  if (plan === null) return <div className="pmap-actions"><Button variant="primary" disabled>{label}</Button></div>;
  const out = choice.signedOut(plan), over = signIn.ended === plan;
  if (signIn.of(plan)?.state === "waiting") return <><p role="status">Finish signing in to {name} in the window.</p>
    <div className="pmap-actions"><Button variant="primary" onClick={() => signIn.open(plan)}>Show the window</Button><Button onClick={() => signIn.cancel(plan)}>Cancel</Button></div></>;
  if (over && signIn.checking) return <p role="status">Checking the sign-in…</p>;
  return <>{over && <p role="status">{out ? `${name} isn't signed in yet.` : `${name} is signed in.`}</p>}
    <div className="pmap-actions">
      {out && <Button variant="primary" onClick={() => signIn.open(plan)}>Sign in to {name}</Button>}
      <Button variant={out ? undefined : "primary"} disabled={choice.low} busy={busy} busyLabel="Starting…" onClick={() => { setBusy(true); void start(choice.given).finally(() => setBusy(false)); }}>{label}</Button></div></>;
}

/** Whether the map in sight is the last run's own, saved before that was through; else it is the one from before. */
export function runOf({ state, map, progress, error }: MapStatus): MapRun {
  const own = map !== null && progress !== null && Date.parse(map.madeAt) >= Date.parse(progress.startedAt);
  // "Finished" while it runs is still the run before: an update of a whole map has only just begun.
  const whole = map !== null && map.flows.length > 0 && map.summary !== "";
  return state === "making" && ((own && progress?.phase !== "finished") || !map?.flows.length) ? "making" : own && error && !whole ? "stopped" : null;
}

/** Over a map that is there: what the last run could not do, or, `asked` for an update that has no plan, which one. The map under it stays as it was. */
export function MapNotice({ status, error, asked, start, signIn }: { status: MapStatus; error: string; asked: boolean; start: (namer?: MapNamer) => Promise<void>; signIn: PlanSignIn }) {
  const choice = usePlan(status, error, signIn), { trouble, told } = choice, own = status.map?.parts.filter(p => p.kind !== "outside") ?? [];
  const blank = own.length > 0 && own.every(p => !p.summary);
  if (status.state === "making" || !status.here || (!told && !blank && !asked)) return null;
  const none = status.saved === null && (asked || (trouble?.kind === "other" && trouble.text.startsWith("Choose a signed-in plan")));
  return <div className="pmap-notice"><p role="alert"><strong>{none ? "No plan is chosen for this map." : blank ? "The parts have no descriptions yet." : runOf(status) === "stopped" ? "The map is not finished. This is what is there so far." : status.error ? "The update did not work. This is the map from before." : "That did not work."}</strong> {none ? "Choose one to update it. Until then the map stays as it is." : trouble?.text ?? (blank ? "An agent can read the files and write them." : "")}</p>
    <PlanField choice={choice} /><PlanButtons choice={choice} label={!none && (trouble || !told) ? "Try again" : "Update the map"} start={start} /></div>;
}
