// #14730 Step 3: a change row's hunks, inline under it in Developer mode, each with stage or unstage.
// Every action re-reads the file's diff first and refuses when the hunk it showed is gone or different,
// so a hunk is never applied against a checkout that moved underneath the sidebar.
import { useCallback, useEffect, useState } from "react";
import { fileDiff } from "../../../features/code/fileApi";
import { parseUnifiedDiff, patchForHunk, type DiffFile, type DiffHunk } from "../../screens/Code/diff";
import { Counts } from "../../screens/Code/parts";
import { scopeApplyPatch, type GitScopeArg } from "../../screens/Code/scopeGitApi";

export type HunkSide = "staged" | "unstaged";

export const HUNK_MOVED = "This hunk changed since it was shown. It was reloaded; check it and try again.";

type Loaded = { kind: "loading" } | { kind: "error"; reason: string } | { kind: "ok"; file: DiffFile | null };

const message = (e: Error | string) => (e instanceof Error ? e.message : String(e));

async function readFile(project: string, scope: GitScopeArg, path: string, side: HunkSide): Promise<DiffFile | null> {
  const patch = await fileDiff(project, path, scope ?? undefined, side);
  return parseUnifiedDiff(patch).find(f => f.path === path) ?? null;
}

/** The hunk from a fresh read whose patch is byte-identical to the one shown, or null when it moved. */
export function sameHunk(fresh: DiffFile | null, shown: DiffFile, hunk: DiffHunk): DiffHunk | null {
  if (!fresh) return null;
  const want = patchForHunk(shown, hunk);
  return fresh.hunks.find(h => patchForHunk(fresh, h) === want) ?? null;
}

const countOf = (h: DiffHunk) => ({ plus: h.lines.filter(l => l.kind === "add").length, minus: h.lines.filter(l => l.kind === "del").length });

export function HunkList({ project, scope, path, side, revision, onMutated }: {
  project: string; scope: GitScopeArg; path: string; side: HunkSide;
  /** bumps when the snapshot changes, so the list re-reads */
  revision: string;
  onMutated: () => void;
}) {
  const [state, setState] = useState<Loaded>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick(t => t + 1), []);
  useEffect(() => {
    let alive = true;
    readFile(project, scope, path, side)
      .then(file => { if (alive) setState({ kind: "ok", file }); })
      .catch(e => { if (alive) setState({ kind: "error", reason: message(e) }); });
    return () => { alive = false; };
  }, [project, scope, path, side, revision, tick]);

  const apply = async (shown: DiffFile, hunk: DiffHunk) => {
    setBusy(true);
    try {
      const fresh = await readFile(project, scope, path, side);
      const live = sameHunk(fresh, shown, hunk);
      if (!fresh || !live) { setError(HUNK_MOVED); reload(); return; }
      await scopeApplyPatch(project, scope, path, patchForHunk(fresh, live), side === "staged" ? "unstage" : "stage");
      setError(null);
      reload();
      onMutated();
    } catch (e) {
      // SAFETY: the Tauri bridge rejects with an Error or the command's error string.
      setError(message(e as Error | string));
    } finally {
      setBusy(false);
    }
  };

  if (state.kind === "loading") return <div className="px-6 py-1 text-v2-micro text-[var(--v2-text-3)]">Reading hunks…</div>;
  if (state.kind === "error") return <div role="alert" className="px-6 py-1 text-v2-micro text-[var(--v2-bad)]">{state.reason}</div>;
  const file = state.file;
  if (!file || file.binary || file.hunks.length === 0) {
    return <div className="px-6 py-1 text-v2-micro text-[var(--v2-text-3)]">{file?.binary ? "Binary file: stage it whole." : "No hunks on this side."}</div>;
  }
  const verb = side === "staged" ? "Unstage" : "Stage";
  return (
    <div data-hunks={path} data-side={side} className="flex flex-col pb-1">
      {error && <div role="alert" className="px-6 py-1 text-v2-micro text-[var(--v2-bad)]">{error}</div>}
      {file.hunks.map(h => {
        const n = countOf(h);
        return (
          <div key={h.header} data-hunk={h.header} className="flex items-center gap-2 py-0.5 pl-6 pr-2 text-v2-micro text-[var(--v2-text-2)]">
            <span className="min-w-0 flex-1 truncate font-mono" title={h.header}>{h.header}</span>
            <Counts plus={n.plus} minus={n.minus} />
            <button type="button" disabled={busy} onClick={() => { void apply(file, h); }} title={`${verb} this hunk`}
              aria-label={`${verb} hunk ${h.header} in ${path}`}
              className="rounded-sm border-0 bg-[var(--v2-accent-soft)] px-1.5 text-v2-micro text-[var(--v2-accent)] disabled:opacity-45">{verb}</button>
          </div>
        );
      })}
    </div>
  );
}
