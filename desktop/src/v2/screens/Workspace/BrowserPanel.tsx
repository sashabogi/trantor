import { Icon as UIIcon } from "../../ui/Icon";
// The history / favorites / site permissions panel (artboard F4, #14516): one panel, three tabs,
// each read from its browser command. A history or favorite row navigates; Revoke forgets a host
// (browser_permission_revoke). Everything in it is per project, like sign-ins.
import { useEffect, useState } from "react";
import { History, ShieldCheck, Star, X } from "lucide-react";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { useEscape } from "../../ui/useEscape";
import { ago, hostOf, type BrowserFavorite, type BrowserHistoryEntry, type BrowserPermission } from "./browserModel";
import type { BrowserLoad } from "./useBrowser";

export type BrowserPanelTab = "history" | "favorites" | "permissions";

const TABS: ReadonlyArray<{ id: BrowserPanelTab; label: string }> = [
  { id: "history", label: "History" },
  { id: "favorites", label: "Favorites" },
  { id: "permissions", label: "Site permissions" },
];
// S8 (#14916): tabs select with solid accent as on board 35; rows use the neutral hover wash; S2 buttons.
const TAB = "v2-control inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border-0 px-2.5 text-v2-body";
const TAB_ON = "bg-[var(--v2-accent-solid)] font-medium text-[var(--v2-on-accent)]";
const TAB_OFF = "bg-transparent text-[var(--v2-text-2)] hover:bg-[var(--v2-raised)]";
const ROW = "v2-control flex w-full items-center gap-2.5 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-v2-body text-[var(--v2-text)] hover:bg-[var(--v2-raised)]";
const EMPTY = "px-2.5 py-2 text-v2-body text-[var(--v2-muted)]";
const NOTE = "border-t border-[var(--v2-edge)] px-3.5 py-2 text-v2-small leading-relaxed text-[var(--v2-muted)]";

/** A site can be here for agents, for the microphone and for the camera at once. */
const rowKey = (row: BrowserPermission): string => [row.host, row.device ?? "", row.page_host ?? ""].join(" ");

export function BrowserPanel({ tab, onTab, load, onNavigate, onRevoke, onClose }: {
  tab: BrowserPanelTab;
  onTab: (tab: BrowserPanelTab) => void;
  load: BrowserLoad;
  onNavigate: (url: string) => void;
  onRevoke: (row: BrowserPermission) => Promise<boolean>;
  onClose: () => void;
}) {
  const [history, setHistory] = useState<readonly BrowserHistoryEntry[] | null>();
  const [favorites, setFavorites] = useState<readonly BrowserFavorite[] | null>();
  const [permissions, setPermissions] = useState<readonly BrowserPermission[] | null>();
  const [retry, setRetry] = useState(0);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState(false);
  useEscape(onClose);

  useEffect(() => {
    let alive = true;
    setHistory(undefined); setFavorites(undefined); setPermissions(undefined);
    void load.history().then(r => { if (alive) setHistory(r); });
    void load.favorites().then(r => { if (alive) setFavorites(r); });
    void load.permissions().then(r => { if (alive) setPermissions(r); });
    return () => { alive = false; };
  }, [load, retry]);

  const revoke = async (row: BrowserPermission): Promise<void> => {
    setRevoking(rowKey(row));
    setRevokeError(false);
    if (await onRevoke(row)) setPermissions(await load.permissions());
    else setRevokeError(true);
    setRevoking(null);
  };
  const rows = tab === "history" ? history : tab === "favorites" ? favorites : permissions;

  return (
    <div role="dialog" aria-label="History, favorites and site permissions"
      className="absolute right-0 top-full z-30 mt-1 flex max-h-[60vh] w-[min(560px,80vw)] flex-col overflow-hidden rounded-xl border border-[var(--v2-edge-2)] bg-[var(--v2-panel-2)] p-1.5 shadow-lg">
      <div className="flex shrink-0 items-center gap-1 border-b border-[var(--v2-edge)] pb-1.5 pt-0.5">
        {TABS.map(t => (
          <button key={t.id} type="button" role="tab" aria-selected={t.id === tab}
            onClick={() => onTab(t.id)} className={`${TAB} ${t.id === tab ? TAB_ON : TAB_OFF}`}>
            {t.id === "history" && <UIIcon icon={History} size={12} aria-hidden />}
            {t.id === "favorites" && <UIIcon icon={Star} size={12} aria-hidden />}
            {t.id === "permissions" && <UIIcon icon={ShieldCheck} size={12} aria-hidden />}
            {t.label}
          </button>
        ))}
        <span className="flex-1" />
        <IconButton label="Close panel" title="Close (Esc)" size={18} onClick={onClose}><UIIcon icon={X} size={12} aria-hidden /></IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1">
        {rows === undefined && <div role="status" className={EMPTY}>Loading…</div>}
        {rows === null && <div role="alert" className={EMPTY}>Could not load this list. <Button size="sm" onClick={() => setRetry(n => n + 1)}>Retry</Button></div>}
        {revokeError && <div role="alert" className={EMPTY}>Could not revoke access. Try again.</div>}
        {tab === "history" && history && (history.length > 0 ? history.map((row, index) => (
          <button key={`${row.url}-${row.at}-${index}`} type="button" title={`Open ${row.url}`} onClick={() => onNavigate(row.url)} className={ROW}>
            <span className="min-w-0 flex-1 truncate">{row.title || row.url}</span>
            <span className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">{hostOf(row.url)}</span>
            <span className="shrink-0 text-v2-small text-[var(--v2-muted)]">{ago(row.at)}</span>
          </button>
        )) : <div className={EMPTY}>No pages visited yet in this project.</div>)}
        {tab === "favorites" && favorites && (favorites.length > 0 ? favorites.map(row => (
          <button key={row.url} type="button" title={`Open ${row.url}`} onClick={() => onNavigate(row.url)} className={ROW}>
            <UIIcon icon={Star} size={12} aria-hidden className="shrink-0 text-[var(--v2-muted)]" />
            <span className="min-w-0 flex-1 truncate">{row.title || row.url}</span>
            <span className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">{hostOf(row.url)}</span>
          </button>
        )) : <div className={EMPTY}>No favorite sites yet. Add the open page from the More menu.</div>)}
        {tab === "permissions" && permissions && (permissions.length > 0 ? permissions.map(row => (
          <div key={rowKey(row)} className="flex items-center gap-2.5 px-2.5 py-1.5">
            <span className="v2-mono min-w-0 flex-1 truncate text-v2-body text-[var(--v2-text)]">{row.host}{row.page_host ? ` inside ${row.page_host}` : ""}</span>
            <span className="shrink-0 text-v2-small text-[var(--v2-muted)]">{row.device ? `may use your ${row.device}` : "allowed for agents"}</span>
            <Button variant="danger" size="sm" disabled={revoking !== null} onClick={() => void revoke(row)}>{revoking === rowKey(row) ? "Revoking…" : "Revoke"}</Button>
          </div>
        )) : <div className={EMPTY}>No site permissions yet. Allowing a site for agents, or a site to use your microphone or camera, adds one.</div>)}
      </div>
      <div className={NOTE}>Per project, like sign-ins. Clear browsing data asks first, then signs this project's browser out of everything.</div>
    </div>
  );
}
