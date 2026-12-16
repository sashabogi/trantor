import { useEffect, useState } from "react";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { defaultBrowserMode, saveBrowserMode, type BrowserMode } from "../Workspace/browserMode";
import { loadProjectSites, sitesFailure, suggestedProjectSite, saveProjectSites, siteAddress, type ProjectSite } from "../Workspace/projectSites";

export function BrowserModeSetting() {
  const [mode, setMode] = useState(defaultBrowserMode);
  const [error, setError] = useState("");
  const choose = (value: BrowserMode) => {
    try { saveBrowserMode(value); setMode(value); setError(""); }
    catch { setError("Could not save the browser mode."); }
  };
  return <div className="flex flex-col gap-2">
    <Select label="Default browser mode" value={mode} onChange={e => choose(e.target.value === "column" ? "column" : "wide")}>
      <option value="wide">Wide browser · chat on the left</option><option value="column">Side browser · beside chat</option>
    </Select>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function SitesPage({ project, projects }: { project: string; projects: string[] }) {
  const [selected, setSelected] = useState(project || projects[0] || "");
  return <div className="flex flex-col gap-4">
    <Select label="Sites project" value={selected} onChange={e => setSelected(e.target.value)}>
      {[...new Set([project, ...projects])].filter(Boolean).map(p => <option key={p} value={p}>{p}</option>)}
    </Select>
    {selected && <SitesForm key={selected} project={selected} />}
    <BrowserModeSetting />
  </div>;
}
function SitesForm({ project }: { project: string }) {
  const [sites, setSites] = useState<ProjectSite[]>([]);
  const [suggestion, setSuggestion] = useState<ProjectSite | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let alive = true;
    void suggestedProjectSite(project).then(site => { if (alive) setSuggestion(site); });
    void loadProjectSites(project).then(rows => { if (alive) { setSites(rows); setLoaded(true); } })
      .catch(e => { if (alive) setNotice(sitesFailure(e, "load")); });
    return () => { alive = false; };
  }, [project]);
  const save = async () => {
    setBusy(true);
    try {
      const next = sites.map(s => ({ name: s.name.trim(), url: siteAddress(s.url.trim()) }));
      await saveProjectSites(project, next); setSites(next); setNotice("Sites saved.");
    } catch (e) { setNotice(sitesFailure(e instanceof Error ? e : String(e), "save")); }
    finally { setBusy(false); }
  };
  return <form onSubmit={e => { e.preventDefault(); void save(); }} className="flex flex-col gap-3">
    <p className="m-0 text-v2-body text-[var(--v2-muted)]">Save the addresses the Browser offers for {project}. Local dev follows detected seat servers.</p>
    <fieldset disabled={!loaded || busy} className="flex flex-col gap-3 border-0 p-0">
      {suggestion && !sites.some(site => site.url === suggestion.url) && <div className="rounded border border-[var(--v2-edge)] p-3 text-v2-body">
        Suggested from package.json: {suggestion.url}
        <Button size="sm" onClick={() => { setSites(rows => [...rows, suggestion]); setSuggestion(null); }}>Use suggestion</Button>
      </div>}
      {sites.map((site, i) => <div key={i} className="flex items-end gap-2">
        <Input label="Site name" required value={site.name} placeholder="Production" onChange={e => setSites(rows => rows.map((row, n) => n === i ? { ...row, name: e.target.value } : row))} />
        <Input label="Site address" required value={site.url} placeholder="https://" onChange={e => setSites(rows => rows.map((row, n) => n === i ? { ...row, url: e.target.value } : row))} />
        <Button size="sm" onClick={() => setSites(rows => rows.filter((_, n) => n !== i))}>Remove</Button>
      </div>)}
      <div className="flex gap-2"><Button onClick={() => setSites(rows => [...rows, { name: "", url: "" }])}>+ Add site</Button><Button type="submit">{busy ? "Saving…" : "Save sites"}</Button></div>
    </fieldset>
    {notice && <p role="status">{notice}</p>}
  </form>;
}
