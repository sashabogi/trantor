import { Icon as UIIcon } from "../../ui/Icon";
// The banner reads the paused git operation and continues only after every conflict is staged.
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CircleX } from "lucide-react";
import { readFile, writePlain } from "../../../features/code/fileApi";
import { conflictPaths } from "../../../features/code/gitApi";
import { branchMutationRefusal, scopeOperation, scopeOperationAbort, scopeOperationContinue, scopeStage, type GitOperation } from "./scopeGitApi";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";
import { LoadingState } from "../../ui/Spinner";
import { useEscape } from "../../ui/useEscape";
import { countConflicts, parseConflicts, resolveChunks, type Chunk, type Choice } from "./conflicts";
import { NotWiredBlock, PathLabel } from "./parts";
import type { ScopeSnapshot } from "./useScopeGit";
import { composeConflictResolutionPrompt, GitAiAction, type GitAiClient } from "../../ui/ScmSidebar/GitAiAction";

const message = (e: Error | string) => (e instanceof Error ? e.message : String(e));

async function resolveFile(project: string, scope: string | null, path: string, picks: ReadonlyMap<number, Choice>): Promise<void> {
  const body = await readFile(project, path, scope ?? undefined);
  if (body.truncated) throw new Error("The file is larger than the 512 KB read cap, so it cannot be resolved here.");
  const text = resolveChunks(parseConflicts(body.text), picks);
  await writePlain(project, path, scope ?? undefined, text);
  await scopeStage(project, scope, [path], false);
}

function allPicks(count: number, pick: Choice): Map<number, Choice> {
  return new Map(Array.from({ length: count }, (_, i) => [i, pick]));
}

function Side({ title, label, text, onAccept }: { title: string; label: string; text: string; onAccept: () => void }) {
  return (
    <div className="min-w-0 flex-1 basis-1/2 overflow-hidden rounded-lg border border-[var(--v2-edge)]">
      <div className="flex items-center gap-2 border-b border-[var(--v2-edge)] bg-[var(--v2-panel-2)] px-3 py-1.5 text-v2-body">
        <span className="font-semibold text-[var(--v2-text)]">{title}</span><span className="v2-mono min-w-0 flex-1 truncate text-[var(--v2-muted)]">{label}</span>
        <Button variant="quiet" className="!px-2 !py-0.5 !text-v2-small" onClick={onAccept}>Accept this</Button>
      </div>
      <pre className="v2-mono m-0 overflow-x-auto px-3 py-2 text-v2-body leading-[19px] text-[var(--v2-text-2)]">{text || " "}</pre>
    </div>
  );
}

function ConflictEditor({ project, scope, path, onResolved, onError }: { project: string; scope: string | null; path: string; onResolved: () => void; onError: (m: string) => void }) {
  const [chunks, setChunks] = useState<Chunk[] | null>(null);
  const [picks, setPicks] = useState<Map<number, Choice>>(new Map());
  useEffect(() => {
    let alive = true;
    setChunks(null);
    setPicks(new Map());
    readFile(project, path, scope ?? undefined).then(b => { if (alive) setChunks(parseConflicts(b.text)); }).catch(e => { if (alive) onError(message(e)); });
    return () => { alive = false; };
  }, [project, scope, path, onError]);
  const total = useMemo(() => (chunks ? countConflicts(chunks) : 0), [chunks]);
  if (!chunks) return <LoadingState loading label={`Reading ${path}…`} />;
  const left = total - picks.size;
  const pick = (i: number, p: Choice) => setPicks(m => new Map(m).set(i, p));
  let n = -1;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-3 border-b border-[var(--v2-edge)] px-4 py-2 text-v2-body">
        <span className="v2-mono flex-1 truncate text-[var(--v2-text)]">{path}</span>
        <span className="text-[var(--v2-muted)]">{total} {total === 1 ? "conflict" : "conflicts"} · {left} left</span>
        <Button variant="primary" disabledReason={left > 0 ? "Resolve the remaining conflicts first" : null}
          onClick={() => resolveFile(project, scope, path, picks).then(onResolved).catch(e => onError(message(e)))}>Mark resolved</Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        {total === 0 && <NotWiredBlock title="No conflict markers in this file" line="Git lists it as unmerged but the text has no markers (for example a delete against an edit). Resolve it in a terminal." />}
        {chunks.map(c => {
          if (c.kind === "text") return null;
          n++;
          const i = n;
          const chosen = picks.get(i);
          return (
            <section key={i} aria-label={`Conflict ${i + 1} of ${total}`} className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-v2-body text-[var(--v2-muted)]">
                Conflict {i + 1} of {total}{chosen && <span className="text-[var(--v2-ok)]">· resolved: {chosen === "both" ? "both" : chosen === "theirs" ? "incoming" : "current"}</span>}
                <span className="flex-1" /><Button variant="quiet" className="!px-2 !py-0.5 !text-v2-small" onClick={() => pick(i, "both")}>Accept both</Button>
              </div>
              <div className="flex gap-3">
                <Side title="Incoming" label={c.theirsLabel} text={c.theirs} onAccept={() => pick(i, "theirs")} />
                <Side title="Current" label={c.oursLabel} text={c.ours} onAccept={() => pick(i, "ours")} />
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

const operationName = (operation: NonNullable<GitOperation["operation"]>) => operation === "cherry-pick" ? "Cherry-pick" : operation[0].toUpperCase() + operation.slice(1);

export function ConflictView({ project, snap, path, onPick, onResolved, client }: {
  project: string; snap: ScopeSnapshot; path: string | null; onPick: (p: string) => void; onResolved: () => void; client?: GitAiClient;
}) {
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<GitOperation | null>(null);
  const [busy, setBusy] = useState<"continue" | "abort" | null>(null);
  const [confirmAbort, setConfirmAbort] = useState(false);
  useEscape(() => setConfirmAbort(false), confirmAbort);
  const paths = conflictPaths(snap.status);
  const scope = snap.scope;
  const active = path && paths.includes(path) ? path : paths[0] ?? null;
  const refusal = branchMutationRefusal(scope);
  useEffect(() => {
    let alive = true;
    scopeOperation(project, scope)
      // The question stays open across re-reads of a still paused operation: closing it on every poll moved other buttons under the pointer (#14102 drill).
      .then(value => { if (alive) { setState(value); if (!value.operation) setConfirmAbort(false); } })
      .catch(cause => { if (alive) setError(message(cause)); });
    return () => { alive = false; };
  }, [project, scope, snap.readAt, snap.status]);
  const take = (p: string, pick: Choice) => {
    readFile(project, p, scope ?? undefined).then(b => resolveFile(project, scope, p, allPicks(countConflicts(parseConflicts(b.text)), pick)))
      .then(onResolved).catch(e => setError(message(e)));
  };
  const finish = async (action: "continue" | "abort") => {
    setBusy(action);
    setError(null);
    try {
      if (action === "continue") await scopeOperationContinue(project, scope);
      else await scopeOperationAbort(project, scope);
      setState(await scopeOperation(project, scope));
      setConfirmAbort(false);
      onResolved();
    } catch (cause) {
      setError(message(cause instanceof Error ? cause : String(cause)));
    } finally {
      setBusy(null);
    }
  };
  const operation = state?.operation ?? null;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <aside aria-label="Conflicted files" className="flex w-[300px] shrink-0 flex-col gap-2 overflow-y-auto border-r border-[var(--v2-edge)] p-3">
        {operation && <div role="status" className="rounded-lg border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] p-3 text-v2-body text-[var(--v2-text-2)]">
          <div className="mb-1 flex items-center gap-1.5 font-semibold text-[var(--v2-warn)]"><UIIcon icon={AlertTriangle} size={14} aria-hidden />{operationName(operation)} paused</div>
          {paths.length} {paths.length === 1 ? "conflicted file" : "conflicted files"} on {snap.branch ?? scope ?? "the project checkout"}.
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Button disabledReason={refusal ?? (busy ? `${busy === "continue" ? "Continuing" : "Aborting"} ${operation}` : paths.length > 0 ? `${paths.length} files still have conflicts` : null)} onClick={() => void finish("continue")}>{busy === "continue" ? "Continuing…" : "Continue"}</Button>
            {!confirmAbort && <Button variant="danger" disabledReason={refusal ?? (busy ? "Another git operation is running" : null)} onClick={() => setConfirmAbort(true)}>Abort…</Button>}
          </div>
          {confirmAbort && <div className="mt-2 rounded-md border border-[var(--v2-bad)] p-2">
            <div className="mb-2">Abort this {operation} and discard its conflict resolutions?</div>
            <div className="flex gap-1.5"><Button data-dialog-cancel disabledReason={busy ? "Aborting" : null} onClick={() => setConfirmAbort(false)}>Cancel</Button><Button variant="danger-confirm" disabledReason={busy ? "Aborting" : null} onClick={() => void finish("abort")}>Confirm abort</Button></div>
          </div>}
          {(operation === "merge" || operation === "rebase") && paths.length > 0 && <GitAiAction client={client} project={project} label="Resolve with AI" className="mt-2"
            prompt={() => composeConflictResolutionPrompt({ project, scope, operation, paths })} />}
        </div>}
        {error && <ErrorState title="Conflict operation failed" detail={error} />}
        {paths.length === 0 && <div className="text-v2-body text-[var(--v2-ok)]">{operation ? `No unmerged files. The ${operation} is ready to continue.` : "No unmerged files. Nothing is waiting on you."}</div>}
        {paths.map(p => (
          <div key={p} className={`rounded-lg border p-2 ${p === active ? "border-[var(--v2-accent)]" : "border-[var(--v2-edge)]"}`}>
            <button type="button" onClick={() => onPick(p)} className="flex w-full items-center gap-2 border-0 bg-transparent p-0 text-left text-v2-body"><UIIcon icon={CircleX} size={14} aria-hidden className="shrink-0 text-[var(--v2-bad)]" /><PathLabel path={p} /></button>
            <div className="mt-1.5 flex gap-1">
              <Button variant="quiet" className="!px-2 !py-0.5 !text-v2-small" title="Keep the current side of every conflict in this file" onClick={() => take(p, "ours")}>Take current</Button>
              <Button variant="quiet" className="!px-2 !py-0.5 !text-v2-small" title="Keep the incoming side of every conflict in this file" onClick={() => take(p, "theirs")}>Take incoming</Button>
            </div>
          </div>
        ))}
      </aside>
      {active ? <ConflictEditor key={active} project={project} scope={scope} path={active} onResolved={onResolved} onError={setError} /> : <div className="flex-1" />}
    </div>
  );
}
