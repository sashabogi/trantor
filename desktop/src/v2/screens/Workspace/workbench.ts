// The Workspace's document model (#14619): which documents are open, the reveal a search hit asks
// for, and the open intents other lenses leave ("open this file", "show this commit"). The Code
// lens consumed those intents before it folded into the Workspace; now every one lands here.
import { useCallback, useEffect, useMemo, useState } from "react";
import { takeOpenIntent, watchOpenIntent, type OpenIntent } from "../../shell/openIntent";
import { clearGraphBack, setGraphBack } from "../../shell/graphBack";
import { useTabs, type Documents } from "../Code/useTabs";

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

export type Reveal = { tab: string; line: number; column?: number; nonce: number };

/** What the Workspace does around a document open: show the centre, reveal a folder, pick a scope. */
export type WorkbenchHost = {
  /** a document was opened on purpose; Orchestrator brings the document view forward */
  onOpened?: () => void;
  onRevealFolder?: (path: string, seat: string | null) => void;
  /** a local source-control intent: show that scope's changes in the left column */
  onSourceControl?: (seat: string | null) => void;
};

export const fileId = (scope: string | null, path: string) => `file:${scope ?? ""}:${path}`;
export const diffId = (scope: string | null, path: string) => `diff:${scope ?? ""}:${path}`;
export const BROWSER_ID = "browser";

export function useWorkbench(project: string, host: WorkbenchHost = {}) {
  const docs = useTabs(project);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const { open, ensure } = docs;
  const { onOpened, onRevealFolder, onSourceControl } = host;
  const openFile = useCallback((path: string, scope: string | null, line?: number, column?: number) => {
    const id = fileId(scope, path);
    open({ id, kind: "file", label: base(path), scope, path });
    // A fresh nonce lets a second click on the same line reveal it again (#14074).
    if (line) setReveal({ tab: id, line, column, nonce: Date.now() });
    onOpened?.();
  }, [open, onOpened]);
  const openDiff = useCallback((path: string, scope: string | null) => {
    open({ id: diffId(scope, path), kind: "diff", label: base(path), scope, path });
    onOpened?.();
  }, [open, onOpened]);
  const openConflict = useCallback((path: string | null, scope: string | null) => {
    open({ id: `conflict:${scope ?? ""}`, kind: "conflict", label: "Merge conflicts", scope, path: path ?? undefined });
    onOpened?.();
  }, [open, onOpened]);
  // #14697: `file` names the landed file whose diff the History document should focus.
  const openHistory = useCallback((scope: string | null, sha?: string, file?: string) => {
    open({ id: `history:${scope ?? ""}`, kind: "history", label: scope ? `History · ${scope}` : "History", scope, sha, path: file });
    onOpened?.();
  }, [open, onOpened]);
  /** #13938: `path` is the remote file whose diff the click asked for; the tab keeps it as the focused row. */
  const openRemote = useCallback((seat: string, machine: string, path?: string) => {
    open({ id: `remote:${machine}:${seat}`, kind: "remote", label: `${seat} on ${machine}`, scope: seat, machine, path });
    onOpened?.();
  }, [open, onOpened]);
  /** The browser as a document; `focus` false only marks it, so arriving agent activity never steals the editor. */
  const openBrowser = useCallback((focus: boolean) => {
    const tab = { id: BROWSER_ID, kind: "browser" as const, label: "Browser", scope: null };
    if (focus) { open(tab); onOpened?.(); } else ensure(tab);
  }, [open, ensure, onOpened]);

  const take = useCallback((intent: OpenIntent) => {
    const seat = intent.seat ?? null;
    if (intent.kind === "file") {
      openFile(intent.path, seat, intent.line, intent.col);
      // #14495: a graph origin rides the intent; any other file open retires it, the classic AppShell rule.
      if (intent.fromGraph) setGraphBack({ project, path: intent.path });
      else clearGraphBack();
    } else if (intent.kind === "folder") onRevealFolder?.(intent.path, seat);
    else if (intent.kind === "change") openDiff(intent.path, seat);
    else if (intent.kind === "conflict") openConflict(intent.path, seat);
    else if (intent.kind === "commit") openHistory(seat, intent.sha);
    else if (intent.machine && seat) openRemote(seat, intent.machine);
    else { onSourceControl?.(seat); openHistory(seat); }
  }, [project, openFile, openDiff, openConflict, openHistory, openRemote, onRevealFolder, onSourceControl]);

  useEffect(() => {
    const pending = takeOpenIntent(project);
    if (pending) take(pending);
    return watchOpenIntent(project, () => { const next = takeOpenIntent(project); if (next) take(next); });
  }, [project, take]);

  return useMemo(() => ({ docs, reveal, openFile, openDiff, openConflict, openHistory, openRemote, openBrowser }),
    [docs, reveal, openFile, openDiff, openConflict, openHistory, openRemote, openBrowser]);
}

export type Workbench = { docs: Documents } & Omit<ReturnType<typeof useWorkbench>, "docs">;
