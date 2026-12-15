import { Icon as UIIcon } from "../../ui/Icon";
// The changed-file chip strip above a full-width diff (#13988): chips on top so the diff keeps the width.
import { useMemo, useState } from "react";
import { Rows3 } from "lucide-react";
import { IconButton } from "../../ui/IconButton";
import { DiffView, type ApplyPatch, type DiffLayout } from "./DiffView";
import { parseUnifiedDiff } from "./diff";
import { Counts, StatusLetter } from "./parts";
import type { Letter } from "./model";

export type ChipFile = { path: string; letter: Letter | "U"; plus: number | null; minus: number | null };
export type PatchState = { kind: "loading" } | { kind: "error"; reason: string } | { kind: "ok"; patch: string; stagedPatch?: string; truncated?: boolean };

export function DiffPane({ chips, selected, onSelect, patch, onAddToChat, onOpenFile, onApply, empty, project, scope, strip = true }: {
  chips: ChipFile[]; selected: string | null; onSelect: (path: string) => void; patch: PatchState;
  onAddToChat: (text: string) => void; onOpenFile?: (path: string) => void; onApply?: ApplyPatch; empty: string;
  project?: string; scope?: string | null;
  /** #14619: a one-file diff document draws no chip strip; the left column already lists the changes. */
  strip?: boolean;
}) {
  const [layout, setLayout] = useState<DiffLayout>("combined");
  const [all, setAll] = useState(false);
  const parsed = useMemo(() => {
    if (patch.kind !== "ok") return [];
    if (patch.stagedPatch === undefined) return parseUnifiedDiff(patch.patch);
    return [
      ...parseUnifiedDiff(patch.stagedPatch).map(file => ({ ...file, side: "staged" as const })),
      ...parseUnifiedDiff(patch.patch).map(file => ({ ...file, side: "unstaged" as const })),
    ];
  }, [patch]);
  const shown = all || !selected ? parsed : parsed.filter(f => f.path === selected);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {strip && <div className="flex items-center gap-1 border-b border-[var(--v2-edge)] px-3 py-1.5">
        <span className="shrink-0 whitespace-nowrap pr-1 text-v2-body text-[var(--v2-muted)]">{chips.length} {chips.length === 1 ? "file" : "files"}</span>
        <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto" role="group" aria-label="Changed files">
          {chips.map(c => (
            <button key={c.path} type="button" aria-pressed={!all && selected === c.path} onClick={() => { setAll(false); onSelect(c.path); }} title={c.path}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-[3px] text-v2-body ${
                !all && selected === c.path ? "border-[var(--v2-accent)] bg-[var(--v2-accent-soft)] text-[var(--v2-text)]" : "border-[var(--v2-edge-2)] bg-transparent text-[var(--v2-text-2)] hover:bg-[var(--v2-raised)]"}`}>
              <StatusLetter letter={c.letter} />{c.path}<Counts plus={c.plus} minus={c.minus} />
            </button>
          ))}
        </div>
        <IconButton label="Open every changed file in one diff" title="Open all in one diff" size={24} aria-pressed={all} onClick={() => setAll(a => !a)}><UIIcon icon={Rows3} size={14} aria-hidden /></IconButton>
      </div>}
      {patch.kind === "loading" && <div className="px-4 py-6 text-v2-base text-[var(--v2-muted)]">Reading the diff</div>}
      {patch.kind === "error" && <div role="alert" className="px-4 py-6 text-v2-base text-[var(--v2-bad)]">{patch.reason}</div>}
      {patch.kind === "ok" && patch.truncated && <div className="border-b border-[var(--v2-edge)] px-4 py-1.5 text-v2-body text-[var(--v2-warn)]">The patch is capped at 400 KB, so this diff is partial.</div>}
      {patch.kind === "ok" && (parsed.length === 0
        ? <div className="px-4 py-6 text-v2-base text-[var(--v2-muted)]">{empty}</div>
        : <DiffView files={shown} layout={layout} onLayout={setLayout} onAddToChat={onAddToChat} onOpenFile={onOpenFile} onApply={onApply} project={project} scope={scope} />)}
    </div>
  );
}
