import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { HubClient, Peer } from "../../../shared/api/client";
import { readFile, readFileAtHead } from "../../../features/code/fileApi";
import { Select } from "../../ui/Select";
import { isHostSession, seatLabel } from "../../ui/identity";
import { useOwnMachineId } from "../../ui/useMachineId";
import { watchFiles } from "./fileWatch";
import { composeReviewPrompt, loadReview, reanchor, saveReview, type ReviewAnchor, type ReviewComment } from "./reviewComments";

type Review = { scope: string | null; comments: ReviewComment[]; add: (path: string, scope: string | null, anchor: ReviewAnchor, text: string) => void };
const Context = createContext<Review | null>(null);
export const useDiffReview = () => useContext(Context);

export type ReviewFiles = {
  read: typeof readFile;
  readAtHead: typeof readFileAtHead;
  watch: typeof watchFiles;
};
const reviewFiles: ReviewFiles = { read: readFile, readAtHead: readFileAtHead, watch: watchFiles };
type DiffReviewProps = {
  project: string; client: HubClient; scope: string | null; visible: boolean; children: ReactNode;
  files?: ReviewFiles;
};
export function DiffReview({ files = reviewFiles, ...props }: DiffReviewProps) {
  return <ReviewSession key={props.project} {...props} files={files} />;
}
function ReviewSession({ project, client, scope, visible, children, files = reviewFiles }: DiffReviewProps) {
  const [comments, setComments] = useState(() => loadReview(project));
  const current = useRef(comments);
  current.current = comments;
  const [error, setError] = useState<string | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [target, setTarget] = useState("");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [sent, setSent] = useState(false);
  const machine = useOwnMachineId();
  const update = useCallback((change: (rows: ReviewComment[]) => ReviewComment[]) => {
    const next = change(current.current);
    if (JSON.stringify(next) === JSON.stringify(current.current)) return;
    current.current = next;
    setComments(next);
    setSent(false);
    try { saveReview(project, next); } catch { setError("Comments are kept for this session, but local storage could not save them."); }
  }, [project]);
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    const refresh = () => client.peers().then(rows => {
      if (alive) setPeers(rows.filter(p => p.kind !== "tool" && (p.project === project || p.session.endsWith(`:${project}`))));
    }).catch(e => { if (alive) setError(`Cannot load review targets: ${String(e)}`); });
    void refresh();
    const timer = setInterval(refresh, 15000);
    return () => { alive = false; clearInterval(timer); };
  }, [client, project, visible]);
  const picked = peers.some(p => p.session === target) ? target : peers.find(p => p.session.split(":")[0] === scope)?.session
    ?? peers.find(p => isHostSession(p.session, machine))?.session ?? peers[0]?.session ?? "";
  // One shared filesystem watcher per checkout, including comments outside the selected diff.
  const watched = JSON.stringify([...new Set(comments.filter(c => !c.resolved).map(c => c.scope))]);
  useEffect(() => {
    let alive = true;
    const scopes: (string | null)[] = JSON.parse(watched);
    const stops = scopes.map(checkout => {
      let generation = 0;
      const refresh = async () => {
        const version = ++generation;
        const rows = current.current.filter(c => !c.resolved && c.scope === checkout);
        const keys = [...new Map(rows.map(c => [JSON.stringify([c.path, c.anchor.side]), { path: c.path, side: c.anchor.side }])).values()];
        const results = await Promise.all(keys.map(async ({ path, side }) => {
          try {
            const body = side === "old" ? { text: await files.readAtHead(project, path, checkout ?? undefined), truncated: false }
              : await files.read(project, path, checkout ?? undefined);
            if (!body || body.truncated) return null;
            return { path, side, lines: body.text.split("\n").map((text, i) => ({ number: i + 1, text })) };
          } catch (cause) {
            // Native read_file identifies an absent path separately from permission or transport errors.
            if (side === "new" && /^cannot read .+:.*(?:No such file|os error 2)/i.test(String(cause))) return { path, side, lines: [] };
            return null; // Failed/partial reads are not proof the code disappeared.
          }
        }));
        if (!alive || version !== generation) return;
        update(all => all.map(c => {
          if (c.scope !== checkout || c.resolved) return c;
          const result = results.find(r => r?.path === c.path && r.side === c.anchor.side);
          if (!result) return c;
          const anchor = reanchor(c.anchor, result.lines);
          return { ...c, anchor: anchor ?? c.anchor, outdated: !anchor };
        }));
      };
      void refresh();
      return files.watch(project, checkout, () => { void refresh(); }, message => { if (alive) setError(`Review anchors could not refresh: ${message}`); });
    });
    return () => { alive = false; stops.forEach(stop => stop()); };
  }, [project, watched, update, files]);
  const add: Review["add"] = (path, checkout, anchor, text) => update(rows => [...rows, {
    id: crypto.randomUUID(), project, scope: checkout, path, anchor, text: text.trim(), resolved: false, outdated: false,
  }]);
  const open = comments.filter(c => !c.resolved);
  const send = async () => {
    if (!picked || !open.length || sendingRef.current) return;
    sendingRef.current = true; setSending(true); setError(null); setSent(false);
    try {
      const result = await client.send(picked, composeReviewPrompt(current.current), project);
      if (!result.ok) throw new Error("The agent did not accept the review.");
      setSent(true);
    } catch (e) { setError(`Review not sent: ${e instanceof Error ? e.message : String(e)}`); }
    finally { sendingRef.current = false; setSending(false); }
  };
  return <Context.Provider value={visible ? { comments, add, scope } : null}>
    {children}
    {visible && <section aria-label="Code review" className="max-h-64 shrink-0 overflow-auto border-t border-[var(--v2-edge)] bg-[var(--v2-panel-2)] p-3 text-v2-body text-[var(--v2-text)]">
      <div className="flex flex-wrap items-center gap-2">
        <strong>Review · {open.length} open</strong>
        <Select aria-label="Review target" value={picked} onChange={e => setTarget(e.target.value)} className="bg-[var(--v2-panel)]">
          {!peers.length && <option value="">No agent available</option>}
          {peers.map(p => <option key={p.session} value={p.session}>{isHostSession(p.session, machine) ? "Orchestrator chat" : seatLabel(p.session)}</option>)}
        </Select>
        <button type="button" className="rounded border border-[var(--v2-edge)] px-2 py-1 hover:bg-[var(--v2-raised)] disabled:opacity-40" disabled={!picked || !open.length || sending} onClick={() => void send()}>{sending ? "Sending…" : "Send to agent"}</button>
        {sent && <span role="status">Review sent. Comments stay open until resolved.</span>}
      </div>
      {error && <p role="alert">{error}</p>}
      {!open.length && <p>Hover a diff line and choose +, or focus it and press c to comment.</p>}
      {open.map(c => <article key={c.id} aria-label={`Review comment ${c.path}:${c.anchor.start}`} className="mt-2 border-t border-[var(--v2-edge)] pt-2">
        <div>{c.path}:{c.anchor.start}-{c.anchor.end} · {c.anchor.side} lines{c.scope ? ` · ${seatLabel(c.scope)}` : ""}{c.outdated && <strong> · outdated</strong>}</div>
        <pre className="overflow-x-auto text-v2-small">{c.anchor.excerpt}</pre>
        <p className="whitespace-pre-wrap">{c.text}</p>
        <button type="button" className="rounded px-2 py-1 hover:bg-[var(--v2-raised)]" onClick={() => update(rows => rows.map(row => row.id === c.id ? { ...row, resolved: true } : row))}>Resolve</button>{" "}
        <button type="button" className="rounded px-2 py-1 hover:bg-[var(--v2-raised)]" onClick={() => update(rows => rows.filter(row => row.id !== c.id))}>Delete</button>
      </article>)}
    </section>}
  </Context.Provider>;
}
