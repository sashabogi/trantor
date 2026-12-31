import { Map as MapIcon } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { MapNamer, MapStatus } from "./api";
import { PlanButtons, PlanField, usePlan, type PlanSignIn } from "./MapPlan";
import { counted } from "./model";

const rough = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2, notation: "compact", compactDisplay: "long" });

const PHASE = { parts: "Describing the parts…", summary: "Describing the project…", flows: "Working out what happens step by step…", saving: "Saving the map…" };
const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

/** How far a map is; no guess at the time left. */
export function MapProgress({ status, updating }: { status: MapStatus; updating: boolean }) {
  const { progress } = status;
  // All done while it still runs is the count of the run before.
  const counts = progress !== null && progress.total > 0 && progress.done < progress.total, again = new Date(progress?.pause?.retryAt ?? "");
  const phase = progress?.phase === "parts" || progress?.phase === "summary" || progress?.phase === "flows" || progress?.phase === "saving" ? PHASE[progress.phase] : null;
  const text = progress?.pause ? `The plan takes no more questions for now. ${Number.isNaN(again.getTime()) ? "What was read is kept." : `It goes on at ${clock.format(again)}.`}`
    : phase ?? (!counts ? (updating ? "Updating the map…" : progress?.phase === "finished" ? "Working on the map…" : "Looking through the files…") : `${updating ? "Updating the map" : "Reading the files and describing them"}: ${progress.done.toLocaleString("en-US")} of ${progress.total.toLocaleString("en-US")} done`);
  return <div className="pmap-progress" role="status"><span>{text}</span>
    {counts && <progress max={progress.total} value={progress.done} aria-label="How far the map is" />}</div>;
}

/** What an agent does with the files; a big project gets texts for its most used ones only. */
function readsText({ estimate, counting }: MapStatus, plan: MapNamer | null): string {
  if (!estimate && counting) return `This project has ${counted(counting.files, "file")}.`;
  if (!estimate) return "To make it, an agent reads the project's files once.";
  const { files } = estimate, each = Object.values(estimate.describesByPlan ?? {});
  // Each plan describes another number of files, so without a plan there is none to say.
  if (plan === null && Math.min(...each, each.length ? files : estimate.describes ?? files) < files) return `An agent describes the most used of ${counted(files, "file")}. The others are shown with their name.`;
  const describes = plan === null ? files : estimate.describesByPlan?.[plan] ?? estimate.describes ?? files;
  return describes < files ? `An agent describes the ${describes.toLocaleString("en-US")} most used of ${counted(files, "file")}. The others are shown with their name.` : `To make it, an agent reads ${counted(files, "file")} once.`;
}

/** The one page a project without a map has: what a map is, what it takes, who writes it, and what to do when a run failed. */
export function MapStart({ project, status, error, make, signIn }: { project: string; status: MapStatus; error: string; make: (namer?: MapNamer) => Promise<void>; signIn: PlanSignIn }) {
  const choice = usePlan(status, error, signIn), { plan } = choice, { estimate } = status, { trouble, tokens, label } = choice, failed = trouble !== null && trouble.kind !== "other";
  if (status.state === "making") return <div className="pmap-start"><Icon icon={MapIcon} size={20} /><h2>The map of {project} is being made</h2><MapProgress status={status} updating={false} /><p>You can go on working. It keeps going when you leave this page.</p></div>;
  return <div className="pmap-start"><Icon icon={MapIcon} size={20} />
    <h2>{failed ? `The map of ${project} could not be made` : `${project} has no map yet`}</h2>
    {!failed && <p>A map shows what this project is made of, in plain words: its parts and what each one does, what happens step by step when somebody uses it, and what changed in the last days.</p>}
    {!status.here ? <p>This project isn't on this Mac. Make the map on the machine that has it, then it shows up here too.</p>
      : (estimate ?? status.counting)?.files === 0 ? <p>There are no files in it yet that a map could show. Come back when there are some.</p> : <>
      {trouble && <p role="alert" className="pmap-trouble">{trouble.text}</p>}
      {trouble?.kind === "login" && <p>{plan === null ? "Choose a plan" : "Sign in, or pick another plan"}. Then try again.</p>}
      {trouble?.kind === "limit" && !choice.left && <p>Pick another plan, or try again later.</p>}
      {!trouble && choice.why && <p role="status">{choice.why}</p>}
      {choice.left && <p>{choice.left}</p>}
      <PlanField choice={choice} />
      {!trouble && plan !== null && choice.signedOut(plan) && signIn.ended !== plan && signIn.of(plan)?.state !== "waiting" && <p>{choice.name} isn't signed in on this Mac. Sign in, or pick another plan.</p>}
      <p>{readsText(status, plan)} {plan === null ? "" : status.counting ? `How much of your ${label} the map takes is being worked out.` : tokens === null ? `How much of your ${label} that takes could not be worked out.`
        : `That takes ${tokens < 1000 ? "less than a thousand" : `about ${rough.format(tokens)}`} tokens of your ${label}.`} Later only changed files are read again.</p>
      <p>{plan === null ? "The plan you pick" : `Your ${label}`} reads the code, the README and the docs folder. Of data files it gets only their structure, of other notes only their length.</p>
      <PlanButtons choice={choice} label={failed || error ? "Try again" : trouble ? "Go on making the map" : "Make the map"} start={make} />
    </>}
  </div>;
}
