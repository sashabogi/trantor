// The Workspace document tab row (#13988, #14619): files, diffs, conflicts, history, a remote
// review and the browser. #14072: a dirty tab carries a dot; closing a dirty tab asks first in an
// inline row under the strip, never window.confirm. #14241: the strip is the shared Tabs bar.
import { AlertTriangle, Globe, History, MonitorSmartphone, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { useEscape } from "../../ui/useEscape";
import { Tabs, type TabSpec } from "../../ui/Tabs";
import type { MainTab } from "./model";

export type CodeTab = {
  id: string; kind: MainTab; label: string; scope: string | null; path?: string;
  /** history: the commit picked when it opened; remote: the machine the seat runs on */
  sha?: string; machine?: string;
};

const ICON = {
  file: null,
  diff: null,
  conflict: <AlertTriangle size={13} aria-hidden className="text-[var(--v2-bad)]" />,
  history: <History size={13} aria-hidden />,
  remote: <MonitorSmartphone size={13} aria-hidden />,
  browser: <Globe size={13} aria-hidden />,
} satisfies Record<MainTab, ReactNode>;

function fileBadge(path: string): string {
  const ext = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1) : "";
  return ext.slice(0, 2).toUpperCase() || "··";
}

function leading(t: CodeTab): ReactNode {
  if (t.kind === "file") return <span className="v2-mono text-v2-micro text-[var(--v2-accent)]">{fileBadge(t.path ?? "")}</span>;
  if (t.kind === "diff") return <span className="v2-mono text-v2-micro text-[var(--v2-warn)]">±</span>;
  return ICON[t.kind];
}

export function TabBar({ tabs, activeId, dirty, confirmId, onActivate, onRequestClose, onConfirmClose, onCancelClose, onNew }: {
  tabs: CodeTab[]; activeId: string | null; dirty: ReadonlySet<string>; confirmId: string | null;
  onActivate: (id: string) => void; onRequestClose: (id: string) => void; onConfirmClose: () => void; onCancelClose: () => void; onNew: () => void;
}) {
  const confirming = tabs.find(t => t.id === confirmId) ?? null;
  useEscape(onCancelClose, !!confirming);
  const spec: TabSpec[] = tabs.map(t => ({
    id: t.id,
    buttonId: `doc-tab-${t.id}`,
    label: t.label,
    title: `${t.path ?? t.label}${t.scope ? ` (${t.scope})` : ""}`,
    leading: leading(t),
    close: true,
    dirty: dirty.has(t.id),
  }));
  return (
    // #14635: a content-based basis (grow, not flex-1) holds the tabs' width while the seat bar's
    // context cluster yields first; tabs squeeze to their floor instead of the row clipping mid-label.
    <div className="min-w-32 grow bg-[var(--v2-chrome)]">
      <Tabs label="Open documents" pane="var(--v2-bg)" tabs={spec} activeId={activeId ?? undefined} onSelect={onActivate} onClose={onRequestClose}
        minTabWidth={96}
        barClassName="h-9 px-1.5"
        actions={<IconButton label="New tab" title="New tab: search for a file to open" size={26} onClick={onNew}><Plus size={14} aria-hidden /></IconButton>} />
      {confirming && (
        <div role="alert" className="flex items-center gap-3 border-b border-[var(--v2-edge)] px-3 py-1.5 text-v2-body text-[var(--v2-text)]">
          <span className="min-w-0 flex-1 truncate"><span className="v2-mono">{confirming.path ?? confirming.label}</span> has unsaved changes. Closing it discards them.</span>
          <Button variant="danger" onClick={onConfirmClose}>Discard and close</Button>
          <Button variant="quiet" onClick={onCancelClose}>Keep open</Button>
        </div>
      )}
    </div>
  );
}
