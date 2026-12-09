// The Recent commits section of the source control sidebar (#14044): the scope's log, one
// clickable row per commit: short sha, subject, git's own relative when.
// #14300: a commit that arrives on a later poll glows briefly, so work landing on the checkout is noticed.
import { useEffect, useRef, useState } from "react";
import type { GitLogEntry } from "../../../features/code/gitApi";
import { observeMotionVisibility } from "../appearance";
import { ListRow } from "../ListRow";
import "../../screens/Code/commitMotion.css";

const HIGHLIGHT_MS = 1_200;

/** Commits that appeared on a later poll, glowing briefly — the Landed group reuses it (#14697). */
export function useNewCommits(log: GitLogEntry[]): Set<string> {
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const shas = log.map(c => c.sha);
    const before = seen.current;
    seen.current = new Set(shas);
    if (!before) return;
    const added = shas.filter(sha => !before.has(sha));
    if (added.length === 0) return;
    setFresh(current => new Set([...current, ...added]));
    for (const sha of added) {
      clearTimeout(timers.current.get(sha));
      timers.current.set(sha, setTimeout(() => {
        timers.current.delete(sha);
        setFresh(current => {
          if (!current.has(sha)) return current;
          const next = new Set(current);
          next.delete(sha);
          return next;
        });
      }, HIGHLIGHT_MS));
    }
  }, [log]);
  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
  }, []);
  return fresh;
}

export function CommitsSection({ log, onOpen }: { log: GitLogEntry[]; onOpen: (sha: string) => void }) {
  const fresh = useNewCommits(log);
  const root = useRef<HTMLDivElement>(null);
  const hasCommits = log.length > 0;
  useEffect(() => {
    if (!root.current || !("IntersectionObserver" in globalThis)) return;
    return observeMotionVisibility(root.current);
  }, [hasCommits]);
  if (!hasCommits) return <div className="px-3 py-1.5 text-v2-body text-[var(--v2-muted)]">No commits yet.</div>;
  return (
    <div ref={root} className="flex flex-col">
      {log.map(c => (
        <ListRow key={c.sha} name={c.subject} mainClassName={fresh.has(c.sha) ? "v2-commit-new v2-commit-arrival" : ""}
          leading={<span className="v2-mono shrink-0 text-v2-small text-[var(--v2-faint)]">{c.sha.slice(0, 7)}</span>}
          trailing={<span className="shrink-0 text-v2-small text-[var(--v2-faint)]">{c.when}</span>}
          main={{ "data-sha": c.sha, "data-new": fresh.has(c.sha) || undefined, onClick: () => onOpen(c.sha), title: `Open ${c.subject} in History` }} />
      ))}
    </div>
  );
}
