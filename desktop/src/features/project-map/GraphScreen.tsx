// What the Graph tab shows: the map, the page before there is one, or why it can't be read.
import { useMemo } from "react";
import { Button } from "../../v2/ui/Button";
import { ErrorState } from "../../v2/ui/ErrorState";
import { LoadingState } from "../../v2/ui/Spinner";
import { createMapApi, type MapApi, type MapStatus } from "./api";
import { MapProgress, MapStart } from "./MapStart";
import { counted } from "./model";
import { ProjectMapView } from "./ProjectMapView";
import { useProjectMap } from "./useProjectMap";
import "./map.css";

const when = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function Age({ status, error, update }: { status: MapStatus; error: string; update: () => void }) {
  if (!status.map) return null;
  if (status.state === "making") return <MapProgress status={status} updating />;
  const made = new Date(status.map.madeAt), behind = status.behind?.commits ?? 0;
  return <p className="pmap-age">{!Number.isNaN(made.getTime()) && <span>Map from {when.format(made)}{behind > 0 && `, ${counted(behind, "commit")} ago`}</span>}
    {behind > 0 && status.here && <Button size="sm" onClick={update}>Update</Button>}
    {(error || status.error) && <span role="alert" className="pmap-trouble">{error || status.error}</span>}</p>;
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
  if (!status.map) return <div className="pmap"><MapStart project={project} status={status} error={error} make={namer => start("make", namer)} /></div>;
  return <ProjectMapView key={project} map={status.map} age={<Age status={status} error={error} update={() => { void start("update"); }} />} openFile={openFile} openCommit={openCommit} ask={ask} />;
}
