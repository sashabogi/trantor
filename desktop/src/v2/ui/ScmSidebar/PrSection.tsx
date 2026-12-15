import { Icon as UIIcon } from "../Icon";
// #14731: the branch's pull request, beside the branch in the Developer sidebar — create it, read
// its checks, open a failed check's log. Nothing runs without a click; gh does the GitHub work.
import { useCallback, useEffect, useState } from "react";
import { Check, GitPullRequest, LoaderCircle, X } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "../Button";
import { Chip } from "../Chip";
import { Dialog } from "../Dialog";
import { Input } from "../Input";
import { useShellMode } from "../../shell/shellMode";
import { prCheckLog, prCreate, prStatus, type CheckLog, type PrCheck, type PrStatus } from "../../screens/Code/prApi";
import type { ScopeSnapshot } from "../../screens/Code/useScopeGit";

const prPollDelay = (status: PrStatus | null) => status?.checks.some(c => c.state === "running") ? 60_000 : 300_000;

type PrSectionProps = {
  project: string;
  /** the seat whose worktree this reads, or null for the project checkout */
  scope: string | null;
  snap: ScopeSnapshot | null;
  /** a create pushed the branch, so the host re-reads ahead/behind */
  onMutated: () => void;
};

function stateLabel(state: string): string {
  if (state === "OPEN") return "Open";
  if (state === "MERGED") return "Merged";
  if (state === "CLOSED") return "Closed";
  return state;
}

function CheckRow({ project, scope, check }: { project: string; scope: string | null; check: PrCheck }) {
  const [log, setLog] = useState<CheckLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const failed = check.state === "red";
  const open = () => {
    setBusy(true);
    setError(null);
    void prCheckLog(project, scope, check.databaseId ?? 0)
      .then(setLog)
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const reason = !failed ? "Only a failed check opens its log here" : check.databaseId === null ? "gh did not report a run id for this check" : busy ? "Reading the log" : null;
  return (
    <div className="flex items-center gap-1.5 px-3 py-0.5">
      {check.state === "running"
        ? <UIIcon icon={LoaderCircle} size={12} aria-hidden className="motion-safe:animate-spin shrink-0 text-[var(--v2-muted)]" />
        : check.state === "green"
          ? <UIIcon icon={Check} size={12} aria-hidden className="shrink-0 text-[var(--v2-ok)]" />
          : <UIIcon icon={X} size={12} aria-hidden className="shrink-0 text-[var(--v2-bad)]" />}
      <span className="v2-mono min-w-0 flex-1 truncate text-v2-small text-[var(--v2-text-2)]" title={check.name}>{check.name}</span>
      {failed
        ? <Button variant="quiet" className="!px-1.5 !py-0.5" disabledReason={reason} onClick={open}>Log</Button>
        : check.url && <Button variant="quiet" className="!px-1.5 !py-0.5" title="Open this check on GitHub" onClick={() => { if (check.url) void openUrl(check.url); }}>Open</Button>}
      {busy && <span className="text-v2-small text-[var(--v2-muted)]">reading…</span>}
      {error && <span role="alert" className="text-v2-small text-[var(--v2-bad)]" title={error}>log failed</span>}
      {log && <CheckLogDialog check={check} log={log} onClose={() => setLog(null)} />}
    </div>
  );
}

function CheckLogDialog({ check, log, onClose }: { check: PrCheck; log: CheckLog; onClose: () => void }) {
  return <Dialog title={`Log of ${check.name}`} description={`Failed steps${log.truncated ? " (log truncated)" : ""}`} size="wide" onClose={onClose}
    footer={<>{check.url && <Button onClick={() => { if (check.url) void openUrl(check.url); }}>Open on GitHub</Button>}<Button variant="primary" onClick={onClose}>Close</Button></>}>
    <pre data-check-log className="v2-mono m-0 min-h-[240px] overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-3 text-v2-small text-[var(--v2-text-2)]">{log.log || "gh reported no log text for this run"}</pre>
  </Dialog>;
}

function CreatePr({ project, scope, snap, onCreated, onCreatedPr }: {
  project: string; scope: string | null; snap: ScopeSnapshot; onCreated: () => void; onCreatedPr: () => void;
}) {
  const [title, setTitle] = useState(snap.log[0]?.subject ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = () => {
    setBusy(true);
    setError(null);
    void prCreate(project, scope, title.trim())
      .then(() => { onCreatedPr(); onCreated(); })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const reason = !title.trim() ? "Write a title first" : busy ? "Opening the pull request" : null;
  return (
    <div className="flex flex-col gap-1.5 px-3 py-2" data-pr-create>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1"><Input id="v2-pr-title" label="Pull request title" value={title} onChange={e => setTitle(e.target.value)}
          placeholder={`Title for ${snap.branch ?? "this branch"}`} className="v2-mono" /></div>
        <Button variant="primary" busy={busy} disabledReason={reason} onClick={create} title="Push the branch and open its pull request"
          icon={<UIIcon icon={GitPullRequest} size={14} aria-hidden />}>Create PR</Button>
      </div>
      <div className="text-v2-small text-[var(--v2-faint)]">Pushes {snap.branch} and opens its pull request on GitHub.</div>
      {error && <div role="alert" className="text-v2-small text-[var(--v2-bad)]">{error}</div>}
    </div>
  );
}

/** The pull request block: only in Developer mode, only for a GitHub remote. */
export function PrSection(p: PrSectionProps) {
  const mode = useShellMode();
  const [status, setStatus] = useState<PrStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const branch = p.snap?.branch ?? null;
  const reload = useCallback(() => {
    setError(null);
    void prStatus(p.project, p.scope)
      .then(setStatus)
      .catch(e => setError(e instanceof Error ? e.message : String(e)));
  }, [p.project, p.scope]);
  useEffect(() => {
    if (mode !== "developer") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let last: PrStatus | null = null;
    const load = async () => {
      try {
        const next = await prStatus(p.project, p.scope);
        if (active) { last = next; setStatus(next); }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
      if (active) timer = setTimeout(load, prPollDelay(last));
    };
    setStatus(null);
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [mode, p.project, p.scope, branch, p.snap?.readAt]);
  if (mode !== "developer" || !p.snap || !branch) return null;
  if (status && !status.hasRemote) return null;
  if (status?.ghMissing) {
    return <div data-pr-gh-missing className="px-3 py-2 text-v2-small text-[var(--v2-muted)]">GitHub CLI (gh) is not installed, so pull requests and checks are unavailable here.</div>;
  }
  const pr = status?.pr;
  return (
    <div data-pr-section aria-label="Pull request" className="flex flex-col gap-0.5 border-b border-[var(--v2-edge-soft)] pb-1">
      <div className="flex items-center gap-1.5 px-3 pt-1.5">
        <UIIcon icon={GitPullRequest} size={12} aria-hidden className="shrink-0 text-[var(--v2-muted)]" />
        {pr
          ? <Button variant="quiet" className="min-w-0 !p-0" title={`Open pull request ${pr.number} on GitHub`} onClick={() => { void openUrl(pr.url); }}>
              <Chip tone={pr.state === "MERGED" ? "info" : pr.state === "CLOSED" ? "bad" : "neutral"}>
                <span className="v2-mono">#{pr.number}</span>{pr.isDraft ? " Draft" : ` ${stateLabel(pr.state)}`}
              </Chip>
            </Button>
          : <span className="text-v2-small font-medium text-[var(--v2-text-2)]">Pull request</span>}
        {!status && <span className="text-v2-small text-[var(--v2-muted)]">reading…</span>}
        {status && !pr && <span className="text-v2-small text-[var(--v2-muted)]">none for {branch}</span>}
        {status?.ghError && <span role="alert" className="min-w-0 flex-1 truncate text-v2-small text-[var(--v2-bad)]" title={status.ghError}>{status.ghError}</span>}
        {error && !status?.ghError && <span role="alert" className="min-w-0 flex-1 truncate text-v2-small text-[var(--v2-bad)]" title={error}>{error}</span>}
      </div>
      {status && !pr && <CreatePr project={p.project} scope={p.scope} snap={p.snap} onCreated={p.onMutated} onCreatedPr={reload} />}
      {pr && (status?.checks.length
        ? status.checks.map(check => <CheckRow key={check.name} project={p.project} scope={p.scope} check={check} />)
        : <div className="px-3 py-0.5 text-v2-small text-[var(--v2-faint)]">No checks yet.</div>)}
    </div>
  );
}
