import { Icon as UIIcon } from "../../ui/Icon";
// The source-control toolbar (#13988): branch pill and picker, the Fetch/Pull/Push Sync menu,
// how long ago git was read, and (when the host has both views) the Changes / History switch.
import { useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronDown, GitBranch, RefreshCw } from "lucide-react";
import { aheadLabel } from "../../../features/code/gitApi";
import { Button } from "../../ui/Button";
import { Menu, MenuItem } from "../../ui/Menu";
import { Seg } from "../../ui/Seg";
import { BranchPicker, type PickerActions } from "./BranchPicker";
import { readAgo, type SeatInfo } from "./model";
import { MainCheckoutMark } from "./parts";
import { checkoutMutationRefusal, scopeFetch, scopePull, scopePush, type GitPullStrategy } from "./scopeGitApi";
import { useShellMode } from "../../shell/shellMode";
import type { ScopeSnapshot } from "./useScopeGit";

export type ScmView = "changes" | "history";

function useDismiss(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (ref.current && e.target instanceof Node && !ref.current.contains(e.target)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
  }, [open, onClose]);
  return ref;
}

function SyncMenu({ project, snap, scope, onDone, onError }: {
  project: string; snap: ScopeSnapshot | null; scope: string | null; onDone: () => void; onError: (m: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"fetch" | "pull" | "push" | null>(null);
  const [diverged, setDiverged] = useState<string | null>(null);
  const mode = useShellMode();
  const ahead = snap?.ahead ?? 0;
  const finish = (promise: Promise<unknown>) => {
    promise.then(() => { onDone(); })
      .catch(e => onError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(null));
  };
  const start = (action: "fetch" | "pull" | "push") => { setOpen(false); setDiverged(null); setBusy(action); };
  const fetch = () => { start("fetch"); finish(scopeFetch(project, scope)); };
  const push = () => { start("push"); finish(scopePush(project, scope)); };
  const pull = (strategy: GitPullStrategy) => {
    start("pull");
    scopePull(project, scope, strategy).then(result => {
      if (result.status === "diverged") { setDiverged(result.reason); return; }
      setOpen(false); setDiverged(null); onDone();
    }).catch(e => onError(e instanceof Error ? e.message : String(e))).finally(() => setBusy(null));
  };
  const syncReason = !snap ? "Reading git" : !snap.remote ? "This repository has no remote" : busy ? "Sync in progress" : null;
  const pushReason = syncReason ?? checkoutMutationRefusal(scope, mode) ?? (ahead === 0 ? "Nothing to push" : null);
  return (
    <div className="relative">
      <Button variant="secondary" aria-haspopup="menu" aria-expanded={open} icon={<UIIcon icon={RefreshCw} size={14} aria-hidden className={busy ? "animate-spin" : undefined} />}
        disabledReason={busy ? "Sync in progress" : null} onClick={() => { setDiverged(null); setOpen(o => !o); }} title={syncReason ?? "Fetch, pull or push this checkout"}>
        Sync<UIIcon icon={ChevronDown} size={14} aria-hidden />
      </Button>
      <Menu open={open} onClose={() => setOpen(false)} label="Sync checkout" className="w-64">
        <MenuItem disabledReason={syncReason} onSelect={fetch}>Fetch</MenuItem>
        <MenuItem disabledReason={syncReason} onSelect={() => pull("ff")}>Pull</MenuItem>
        <MenuItem icon={<UIIcon icon={ArrowUp} size={16} aria-hidden />} disabledReason={pushReason} onSelect={push} title={`Push ${snap?.branch ?? ""} to ${snap?.remote ?? ""}`}>Push ↑{ahead}</MenuItem>
      </Menu>
      <Menu open={!!diverged} onClose={() => setDiverged(null)} label="Diverged checkout" className="w-64">
        <p className="m-0 px-2 py-1 text-v2-body text-[var(--v2-warn)]">{diverged}</p>
        <MenuItem disabledReason={syncReason} onSelect={() => pull("merge")}>Merge</MenuItem>
        <MenuItem disabledReason={syncReason} onSelect={() => pull("rebase")}>Rebase</MenuItem>
      </Menu>
    </div>
  );
}

export function Toolbar({ project, snap, seats, scope, acts, view, onView, onMutated, onError, onOpenConflict }: {
  project: string; snap: ScopeSnapshot | null; seats: SeatInfo[]; scope: string | null; acts: PickerActions;
  /** #14619: the history document has no Changes view to switch to, so it passes no view. */
  view?: ScmView; onView?: (v: ScmView) => void; onMutated: () => void; onError: (m: string) => void; onOpenConflict: (path: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const iv = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(iv); }, []);
  const name = snap?.branch ?? (scope ? scope : "project checkout");
  const tone = snap?.ahead ? "var(--v2-accent)" : "var(--v2-ok)";
  return (
    <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--v2-edge)] px-3 py-2">
      <div ref={ref} className="relative">
        <Button variant="secondary" aria-haspopup="dialog" aria-expanded={open} title="Switch branch" onClick={() => setOpen(o => !o)}
          icon={<UIIcon icon={GitBranch} size={14} aria-hidden />}>
          <span className="h-[7px] w-[7px] rounded-full" style={{ background: tone }} /><span className="v2-mono">{name}</span><UIIcon icon={ChevronDown} size={14} aria-hidden />
        </Button>
        {open && <BranchPicker project={project} seats={seats} snap={snap} scope={scope} acts={acts} onClose={() => setOpen(false)} onMutated={onMutated} onError={onError} onOpenConflict={onOpenConflict} />}
      </div>
      {snap && !snap.seatBacked && (
        <span className="inline-flex items-center text-v2-body text-[var(--v2-muted)]" data-testid="checkout-ahead"
          title={snap.upstream ? `Against ${snap.upstream}` : "No upstream: ahead counts commits not on main"}>
          {aheadLabel(snap)}<MainCheckoutMark />
        </span>
      )}
      <SyncMenu project={project} snap={snap} scope={scope} onDone={onMutated} onError={onError} />
      {snap && <span className="text-v2-body text-[var(--v2-muted)]" title="When git was last read for this view">read {readAgo(snap.readAt, now)}</span>}
      <span className="flex-1" />
      {view && onView && <Seg label="View" value={view} onChange={onView} options={[{ value: "changes", label: "Changes" }, { value: "history", label: "History" }]} />}
    </div>
  );
}
