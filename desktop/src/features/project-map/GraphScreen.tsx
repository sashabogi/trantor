// What the Graph tab shows: the map, the page before there is one, or why it can't be read.
import { useMemo, useState } from "react";
import { Button } from "../../v2/ui/Button";
import { ErrorState } from "../../v2/ui/ErrorState";
import { LoadingState } from "../../v2/ui/Spinner";
import type { MachineLogins } from "../machines/loginStore";
import { useSignInHere } from "../machines/useSignInHere";
import { createMapApi, type MapApi, type MapNamer, type MapStatus } from "./api";
import { MapNotice, runOf } from "./MapPlan";
import { MapProgress, MapStart } from "./MapStart";
import { counted } from "./model";
import { ProjectMapView } from "./ProjectMapView";
import { useProjectMap } from "./useProjectMap";
import "./map.css";

const when = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function Age({ status, notice, update }: { status: MapStatus; notice: boolean; update: () => void }) {
  if (!status.map) return null;
  if (status.state === "making") return <MapProgress status={status} updating={runOf(status) === null} />;
  // Without git nobody can say how old the map is, so the button stays.
  const made = new Date(status.map.madeAt), behind = status.behind?.commits ?? 0, stale = status.behind === null || behind > 0;
  return <p className="pmap-age">{!Number.isNaN(made.getTime()) && <span>Map from {when.format(made)}{behind > 0 && `, ${counted(behind, "commit")} ago`}</span>}
    {stale && status.here && !notice && <Button size="sm" onClick={update}>Update</Button>}</p>;
}

export function GraphScreen({ base, project, openFile, openCommit, ask, api, logins }: {
  base: string; project: string; openFile: (path: string) => void; openCommit: (sha: string) => void; ask: (text: string) => void;
  /** Injected by tests; the app reads through the CLI. */
  api?: MapApi; logins?: MachineLogins;
}) {
  const source = useMemo(() => api ?? createMapApi(base), [api, base]), { status, error, start, again, check, checking } = useProjectMap(source, project);
  const [asked, setAsked] = useState("");
  const [ended, setEnded] = useState<MapNamer | null>(null), here = useSignInHere(agent => { setEnded(agent); check(); }, logins);
  if (!status) return error
    ? <ErrorState title="The map could not be read" detail={/unknown command|Unsupported/i.test(error) ? "Trantor's command line on this Mac is older than the app. Update it, then open this page again." : error} onRetry={again} />
    : <LoadingState loading label="Reading the map" />;
  const signIn = { ...here, ended, checking }, idle = status.here && status.state !== "making";
  // What the last sign-in came to is said until something is started.
  const go = (what: "make" | "update", namer?: MapNamer) => { setEnded(null); setAsked(""); return start(what, namer); };
  // With no agent in Settings an update would only fail: the choice comes first.
  const update = () => { if (status.saved === null) setAsked(project); else void go("update"); }, choose = asked === project;
  if (!status.map) return <div className="pmap"><MapStart project={project} status={status} error={error} make={namer => go("make", namer)} signIn={signIn} />{here.dialog}</div>;
  return <>{here.dialog}<ProjectMapView key={project} map={status.map} run={runOf(status)} age={<Age status={status} notice={idle && (choose || Boolean(error || status.error))} update={update} />}
    notice={<MapNotice status={status} error={error} asked={choose} start={namer => go("update", namer)} signIn={signIn} />} retry={idle ? update : undefined} openFile={openFile} openCommit={openCommit} ask={ask} /></>;
}
