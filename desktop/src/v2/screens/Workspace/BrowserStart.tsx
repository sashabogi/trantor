import { useEffect, useState } from "react";
import { Button } from "../../ui/Button";
import { hostOf, type BrowserHistoryEntry, type BrowserPreview } from "./browserModel";
import { loadProjectSites, sitesFailure, type ProjectSite } from "./projectSites";
import type { BrowserLoad } from "./useBrowser";

export function BrowserStart({ project, previews, load, onNavigate, onSites }: {
  project: string; previews: BrowserPreview[]; load: BrowserLoad;
  onNavigate: (url: string) => void; onSites?: () => void;
}) {
  const [sites, setSites] = useState<ProjectSite[]>([]);
  const [recent, setRecent] = useState<readonly BrowserHistoryEntry[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    void loadProjectSites(project).then(rows => { if (alive) setSites(rows); }).catch(e => { if (alive) setError(sitesFailure(e, "load")); });
    void load.history().then(rows => { if (alive && rows) setRecent(rows.slice(0, 6)); });
    return () => { alive = false; };
  }, [project, load]);
  const local = previews.find(p => p.running);
  return <section aria-label="Project sites" className="flex flex-col gap-3">
    <h2 className="m-0 text-v2-title font-semibold">Browser</h2>
    <div className="flex flex-wrap gap-2">
      {sites.map(site => <Button key={site.name + site.url} size="sm" title={site.url} onClick={() => onNavigate(site.url)}>{site.name} · {hostOf(site.url)}</Button>)}
      <Button size="sm" disabled={!local} onClick={() => { if (local) onNavigate(local.url); }}>Local dev{local ? ` · ${hostOf(local.url)}` : " · not running"}</Button>
      {onSites && <Button size="sm" onClick={onSites}>+ Add site</Button>}
    </div>
    {!sites.length && <p className="m-0 text-v2-body text-[var(--v2-muted)]">Add Production, Staging, or another site in Project settings → Sites.</p>}
    {onSites && <Button size="sm" onClick={onSites}>Project settings → Sites</Button>}
    {error && <p role="alert" className="text-v2-small">{error}</p>}
    <h3 className="m-0 text-v2-body font-medium">Recent pages</h3>
    {recent.length ? recent.map(row => <button key={row.url + row.at} type="button" onClick={() => onNavigate(row.url)} title={row.url}
      className="v2-hover truncate rounded border-0 bg-transparent p-2 text-left text-v2-body">{row.title || row.url}</button>) : <p className="m-0 text-v2-small text-[var(--v2-muted)]">No recent pages in this project.</p>}
  </section>;
}
