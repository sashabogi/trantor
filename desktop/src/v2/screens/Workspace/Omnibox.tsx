import { useEffect, useMemo, useState } from "react";
import { searchFiles } from "../../../features/code/fileApi";
import { seatSeenAt } from "../../../shared/attention";
import { useMachineNames } from "../../../features/machines/MachineName";
import { buildJumpRows, filterJumpRows } from "../../shell/jumpPaletteModel";
import { openInBrowserTab } from "../../shell/openInBrowserTab";
import { NOTE, Picker, ROW, rowTone, useListKeys } from "../../ui/QuickOpen/Picker";
import { useOwnMachineId } from "../../ui/useMachineId";
import type { SeatView } from "./seatModel";
import type { WorkspaceData } from "./useWorkspaceData";
import type { Workbench } from "./workbench";
import { useOmniboxSources } from "./omniboxSources";

type Props = {
  project: string; bench: Workbench; seats: SeatView[];
  data: Pick<WorkspaceData, "cards" | "holds" | "proposals" | "pendingAsks">;
  onDocument: (id: string) => void; onSeat: (key: string) => void; onClose: () => void;
};
type Result = { key: string; label: string; detail: string; pick: () => void };

/** Only web addresses become navigation actions; file paths and executable schemes stay searches. */
export function omniboxUrl(query: string): string | null {
  const value = query.trim();
  if (!value || /\s/.test(value)) return null;
  const explicit = /^https?:\/\//i.test(value);
  if (!explicit && !/^(?:localhost(?::\d+)?|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?)(?:[/?#]|$)/i.test(value)) return null;
  try {
    const url = new URL(explicit ? value : `${/^localhost(?:[:/]|$)/i.test(value) ? "http" : "https"}://${value}`);
    return ["http:", "https:"].includes(url.protocol) && url.hostname ? url.href : null;
  } catch { return null; }
}

export function Omnibox({ project, bench, seats, data, onDocument, onSeat, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<{ query: string; paths: string[]; failed: boolean } | null>(null);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const sources = useOmniboxSources();
  const ownMachine = useOwnMachineId();
  const machineName = useMachineNames();
  const q = query.trim();
  useEffect(() => {
    if (!sources.files || !q) return;
    let active = true;
    const timer = setTimeout(() => {
      searchFiles(project, q).then(paths => {
        if (active) setFiles({ query: q, paths: paths.slice(0, 50), failed: false });
      }).catch(() => { if (active) setFiles({ query: q, paths: [], failed: true }); });
    }, 120);
    return () => { active = false; clearTimeout(timer); };
  }, [project, q, sources.files]);
  const agents = useMemo(() => buildJumpRows({
    peers: seats.map(seat => ({ session: seat.session, project, machine: seat.machine, status: seat.target.status ?? undefined,
      lastSeen: seat.target.lastSeen ?? seat.lastSeen, online: seat.presence !== "offline" })),
    cards: data.cards, holds: data.holds, proposals: data.proposals, messages: data.pendingAsks,
    ownMachine, machineName, seenAt: seatSeenAt,
  }).map(row => {
    const seat = seats.find(s => s.session === row.session);
    return seat ? { ...row, label: seat.label, seatKey: seat.key } : row;
  }), [seats, project, data.cards, data.holds, data.proposals, data.pendingAsks, ownMachine, machineName]);
  const finish = (action: () => void) => { action(); onClose(); };
  const matches = (text: string) => q.toLowerCase().split(/\s+/).every(token => text.toLowerCase().includes(token));
  const results: Result[] = [];
  if (sources.tabs) for (const tab of bench.docs.tabs) {
    if (matches(`${tab.label} ${tab.path ?? ""} ${tab.scope ?? ""}`)) results.push({ key: `tab:${tab.id}`, label: tab.label,
      detail: `Open tab · ${tab.path ?? tab.label}${tab.scope ? ` · ${tab.scope}` : ""}`, pick: () => finish(() => onDocument(tab.id)) });
  }
  if (sources.agents) for (const row of filterJumpRows(agents, q)) {
    results.push({ key: `seat:${row.key}`, label: row.label, detail: `Agent · ${row.reason ?? row.doing}${row.machine ? ` · ${row.machine}` : ""}`,
      pick: () => finish(() => onSeat(row.seatKey)) });
  }
  if (sources.files && files?.query === q) for (const path of files.paths) {
    const open = bench.docs.tabs.find(tab => tab.kind === "file" && tab.scope === null && tab.path === path);
    if (open && sources.tabs && results.some(row => row.key === `tab:${open.id}`)) continue;
    results.push({ key: `file:${path}`, label: path.split("/").pop() ?? path, detail: `${open ? "Open tab" : "Project file"} · ${path}`,
      pick: () => finish(() => { if (open) onDocument(open.id); else bench.openFile(path, null); }) });
  }
  const url = sources.urls ? omniboxUrl(q) : null;
  if (url) results.push({ key: `url:${url}`, label: url, detail: "Open in Browser", pick: () => {
    setOpening(true); setError("");
    void openInBrowserTab(project, url).then(() => { bench.openBrowser(true); onClose(); }, reason => {
      setError(`Could not open URL: ${String(reason)}`); setOpening(false);
    });
  } });
  const pick = (index: number) => { if (!opening) results[index]?.pick(); };
  const keys = useListKeys(results.length, query, pick, onClose);
  const selected = Math.min(keys.sel, Math.max(0, results.length - 1));
  useEffect(() => { document.querySelector('[data-omnibox] [aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" }); }, [selected]);
  const loading = sources.files && q && files?.query !== q;
  return <Picker label="New tab" placeholder="Search tabs, files, URLs and agents" query={query} onQuery={setQuery} onKeyDown={keys.onKeyDown} onClose={onClose}>
    <div data-omnibox role="listbox" aria-label="Tabs, files, URLs and agents" aria-busy={Boolean(loading || opening)} className="max-h-[46vh] overflow-y-auto py-1.5">
      {results.map((row, i) => <button key={row.key} type="button" role="option" aria-selected={i === selected} disabled={opening}
        onClick={() => pick(i)} onMouseEnter={() => keys.setSel(i)} className={`${ROW} ${rowTone(i === selected)}`}>
        <span className="shrink-0">{row.label}</span><span className="min-w-0 truncate text-v2-small text-[var(--v2-muted)]">{row.detail}</span>
      </button>)}
      {loading && <div role="status" className={NOTE}>Searching files…</div>}
      {sources.files && files?.query === q && files.failed && <div role="alert" className={NOTE}>The files could not be searched.</div>}
      {!loading && results.length === 0 && <div role="status" className={NOTE}>{Object.values(sources).some(Boolean) ? "No matches. Type a file name, URL or agent name." : "All search sources are off. Enable them in Settings → General."}</div>}
      {opening && <div role="status" className={NOTE}>Opening URL…</div>}
      {error && <div role="alert" className={NOTE}>{error}</div>}
    </div>
  </Picker>;
}
