// What the Graph tab shows: the map, the page before there is one, or why it can't be read.
import { useMemo } from "react";
import { Button } from "../../v2/ui/Button";
import { ErrorState } from "../../v2/ui/ErrorState";
import { LoadingState } from "../../v2/ui/Spinner";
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

export function GraphScreen({ base, project, openFile, openCommit, ask, api }: {
  base: string; project: string; openFile: (path: string) => void; openCommit: (sha: string) => void; ask: (text: string) => void;
  /** Injected by tests; the app reads through the CLI. */
  api?: MapApi;
}) {
  const source = useMemo(() => api ?? createMapApi(base), [api, base]), { status, error, start, again } = useProjectMap(source, project);
  if (!status) return error
    ? <ErrorState title="The map could not be read" detail={/unknown command|Unsupported/i.test(error) ? "Trantor's command line on this Mac is older than the app. Update it, then open this page again." : error} onRetry={again} />
    : <LoadingState loading label="Reading the map" />;
  const signIn = (namer: MapNamer) => source.signIn(project, namer).then(again), here = status.here && status.state !== "making";
  if (!status.map) return <div className="pmap"><MapStart project={project} status={status} error={error} make={namer => start("make", namer)} signIn={signIn} /></div>;
  return <ProjectMapView key={project} map={status.map} run={runOf(status)} age={<Age status={status} notice={here && Boolean(error || status.error)} update={() => { void start("update"); }} />}
    notice={<MapNotice status={status} error={error} start={namer => start("update", namer)} signIn={signIn} />} retry={here ? () => { void start("update"); } : undefined} openFile={openFile} openCommit={openCommit} ask={ask} />;
}
