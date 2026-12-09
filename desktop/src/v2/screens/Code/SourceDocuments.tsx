// Source control documents for the Workspace centre (#14619): one changed file's diff, and the
// history document with the branch toolbar, the searchable commits and the selected commit's detail.
// They replace the Code screen's Source control tab, whose changed-file list duplicated the left column.
import { useMemo, useState } from "react";
import type { Card } from "../../../shared/api/client";
import type { Navigate } from "../../routes";
import { CommitDetail, UnlandedDetail } from "./CommitDetail";
import { DiffPane } from "./DiffPane";
import { HistoryView, UNLANDED_KEY } from "./HistoryView";
import { toRow, type HistoryRow, type SeatInfo } from "./model";
import type { PickerActions } from "./BranchPicker";
import { Toolbar } from "./Toolbar";
import { useFileDiff, useSeatDiff } from "./usePatch";
import type { ScopeSnapshot } from "./useScopeGit";
import { scopeApplyPatch } from "./scopeGitApi";

export type ChatActs = { addToChat: (text: string) => void; copy: (text: string) => void; branchRefusal: string | null };

/** Changes when the working tree does; the diff readers refetch on it. The line counts are in it
 *  because a hunk or line discard leaves the file "M" and only the counts move (#14101 drill). */
export function statusSignature(snap: ScopeSnapshot): string {
  const counts = snap.counts.map(c => `${c.path}:${c.plus ?? ""}:${c.minus ?? ""}`).join("|");
  return `${snap.status.map(s => `${s.x}${s.y}${s.path}`).join("|")}#${snap.ahead ?? ""}#${counts}`;
}

/** One changed file's staged and unstaged hunks, with stage, unstage and discard by hunk or line. */
export function DiffDocument(p: { project: string; snap: ScopeSnapshot; path: string; acts: ChatActs; onOpenFile: (path: string) => void; onMutated: () => void }) {
  const [revision, setRevision] = useState(0);
  const patch = useFileDiff(p.project, p.snap.scope, p.path, statusSignature(p.snap), revision);
  const apply = async (text: string, action: "stage" | "unstage" | "discard", path: string) => {
    try { await scopeApplyPatch(p.project, p.snap.scope, path, text, action); }
    finally { setRevision(value => value + 1); p.onMutated(); }
  };
  const changed = p.snap.status.some(s => s.path === p.path);
  return (
    <DiffPane strip={false} chips={[]} selected={p.path} onSelect={() => {}} patch={patch} onAddToChat={p.acts.addToChat} onOpenFile={p.onOpenFile}
      onApply={apply} project={p.project} scope={p.snap.scope}
      empty={changed ? "Git shows no text diff for this file." : "This file has no uncommitted change now."} />
  );
}

export type HistoryDocumentProps = {
  project: string; snap: ScopeSnapshot; seats: SeatInfo[]; cards: Card[]; acts: ChatActs; picker: PickerActions;
  selectedKey: string | null; onSelectKey: (key: string) => void;
  /** #14697: the landed file whose diff opens the commit — the detail focuses it when present */
  selectedFile?: string | null;
  onNavigate: Navigate; onMutated: () => void; onError: (message: string) => void;
  onOpenFile: (path: string) => void; onOpenConflict: (path: string | null) => void;
};

/** The branch toolbar over the commit list and the selected commit (or the unlanded branch) beside it. */
export function HistoryDocument(p: HistoryDocumentProps) {
  const seatNames = useMemo(() => p.seats.map(s => s.seat), [p.seats]);
  const ctx = useMemo(() => ({ seats: seatNames, branch: p.snap.branch }), [seatNames, p.snap.branch]);
  const rows = useMemo(() => p.snap.log.map(c => toRow(c, ctx)), [p.snap.log, ctx]);
  const [shownRows, setShownRows] = useState<HistoryRow[]>(rows);
  const ahead = p.snap.seatBacked && p.snap.ahead ? p.snap.ahead : null;
  const key = p.selectedKey ?? (ahead ? UNLANDED_KEY : shownRows[0]?.sha ?? rows[0]?.sha ?? null);
  const diff = useSeatDiff(p.project, p.snap.scope, key === UNLANDED_KEY, statusSignature(p.snap));
  const row = shownRows.find(r => r.sha === key) ?? null;
  return (
    <div data-testid="history-document" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <Toolbar project={p.project} snap={p.snap} seats={p.seats} scope={p.snap.scope} acts={p.picker}
        onMutated={p.onMutated} onError={p.onError} onOpenConflict={p.onOpenConflict} />
      <div className="flex min-h-0 min-w-0 flex-1">
        <HistoryView rows={rows} branch={p.snap.branch} unlanded={ahead} selected={key} onSelect={p.onSelectKey}
          seatBacked={p.snap.seatBacked} project={p.project} scope={p.snap.scope} seats={seatNames} onRows={setShownRows} />
        <div className="flex min-h-0 min-w-0 flex-1">
          {key === UNLANDED_KEY && ahead
            ? <UnlandedDetail branch={p.snap.branch} count={ahead} diff={diff} acts={p.acts} project={p.project} scope={p.snap.scope} onOpenFile={p.onOpenFile} />
            : <CommitDetail row={row} selectedSha={key === UNLANDED_KEY ? null : key} selectedFile={p.selectedFile} project={p.project} scope={p.snap.scope} cards={p.cards} acts={p.acts}
              onNavigate={p.onNavigate} onMutated={p.onMutated} onError={p.onError} onSelectCommit={p.onSelectKey} onOpenFile={p.onOpenFile} />}
        </div>
      </div>
    </div>
  );
}
