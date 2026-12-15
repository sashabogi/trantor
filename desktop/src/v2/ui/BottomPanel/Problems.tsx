import { Icon as UIIcon } from "../Icon";
// On demand project checks, grouped by file; no process starts until Run is pressed (#14086).
import { invoke } from "@tauri-apps/api/core";
import { Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../Button";
import { EmptyState } from "../EmptyState";
import { ErrorState } from "../ErrorState";
import { Select } from "../Select";
import { LoadingState } from "../Spinner";

export type ProblemCheck = { id: string; label: string; kind: "typescript" | "rust"; directory: string };
export type ProblemItem = {
  path: string; line: number; column: number; severity: "error" | "warning"; code: string; message: string;
};
export type ProblemRun = {
  items: ProblemItem[]; exitCode: number | null; durationMs: number; raw: string[]; timedOut: boolean;
};
export type ProblemGroup = { path: string; items: ProblemItem[]; errors: number; warnings: number };

const count = (items: ProblemItem[], severity: ProblemItem["severity"]) => items.filter(item => item.severity === severity).length;
const plural = (value: number, word: string) => `${value} ${word}${value === 1 ? "" : "s"}`;

export function runSummary(result: ProblemRun, at: Date): string {
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  const errors = count(result.items, "error");
  const warnings = count(result.items, "warning");
  const seconds = Math.round(result.durationMs / 1_000);
  return `Last run ${time}, ${plural(errors, "error")}, ${plural(warnings, "warning")}, ${seconds} s`;
}

export function groupProblems(items: ProblemItem[]): ProblemGroup[] {
  const files = new Map<string, ProblemItem[]>();
  for (const item of items) files.set(item.path, [...(files.get(item.path) ?? []), item]);
  return [...files].map(([path, grouped]) => ({
    path,
    items: grouped,
    errors: count(grouped, "error"),
    warnings: count(grouped, "warning"),
  }));
}

export function Problems({ project, seat, onOpen }: {
  project: string; seat?: string | null; onOpen: (path: string, line: number, column: number) => void;
}) {
  const [checks, setChecks] = useState<ProblemCheck[]>([]);
  const [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ProblemRun | null>(null);
  const [finishedAt, setFinishedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);

  useEffect(() => {
    let active = true;
    const current = ++generation.current;
    setChecks([]);
    setSelected("");
    setLoading(true);
    setRunning(false);
    setResult(null);
    setFinishedAt(null);
    setError(null);
    void invoke<string>("problems_checks", { project, seat: seat ?? null }).then(raw => {
      if (!active) return;
      // SAFETY: problems_checks serialises exactly ProblemCheck[] from problems.rs.
      const found = JSON.parse(raw) as ProblemCheck[];
      setChecks(found);
      setSelected(found[0]?.id ?? "");
      setLoading(false);
    }).catch(reason => {
      if (!active) return;
      setError(String(reason));
      setLoading(false);
    });
    return () => {
      active = false;
      if (generation.current === current) generation.current += 1;
    };
  }, [project, seat]);

  const run = async () => {
    if (!selected || running) return;
    const current = ++generation.current;
    setRunning(true);
    setResult(null);
    setFinishedAt(null);
    setError(null);
    try {
      const raw = await invoke<string>("problems_run", { project, seat: seat ?? null, id: selected });
      if (generation.current !== current) return;
      // SAFETY: problems_run serialises exactly ProblemRun from problems.rs.
      setResult(JSON.parse(raw) as ProblemRun);
      setFinishedAt(new Date());
    } catch (reason) {
      if (generation.current === current) setError(String(reason));
    } finally {
      if (generation.current === current) setRunning(false);
    }
  };

  const choose = (id: string) => {
    generation.current += 1;
    setSelected(id);
    setRunning(false);
    setResult(null);
    setFinishedAt(null);
    setError(null);
  };

  const groups = groupProblems(result?.items ?? []);
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="problems-panel">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--v2-edge)] px-3 py-1.5">
        {checks.length > 0 && (
          <>
            <Select aria-label="Problem check" value={selected} disabled={running} onChange={event => choose(event.target.value)} className="min-w-0 max-w-[320px] flex-1">
              {checks.map(check => <option key={check.id} value={check.id}>{check.label}</option>)}
            </Select>
            <Button variant="primary" busy={running} busyLabel="Checking…" aria-label="Run problem check" disabledReason={running ? "A check is running" : !selected ? "Choose a check first" : null}
              onClick={() => { void run(); }} icon={<UIIcon icon={Play} size={14} aria-hidden />}>Run</Button>
          </>
        )}
        <div role="status" className="shrink-0 text-v2-small text-[var(--v2-muted)]">
          {running ? "Checking" : result && finishedAt ? runSummary(result, finishedAt) : ""}
        </div>
      </div>
      {error && <ErrorState title="Problem check failed" detail={error} />}
      <div className="min-h-0 flex-1 overflow-auto py-1">
        <LoadingState loading={loading} label="Looking for type checks…" announce={false} />
        {!loading && checks.length === 0 && !error && (
          <EmptyState inline title="No type check found in this project." />
        )}
        {!loading && checks.length > 0 && !result && !running && !error && (
          <EmptyState inline title="Choose a check and press Run." />
        )}
        {groups.map(group => (
          <section key={group.path} className="border-b border-[var(--v2-edge)] py-1 last:border-b-0">
            <h3 className="flex items-baseline gap-2 px-3 py-1 text-v2-body font-medium text-[var(--v2-text)]">
              <span className="v2-mono min-w-0 flex-1 truncate" title={group.path}>{group.path}</span>
              <span className="shrink-0 font-normal text-[var(--v2-muted)]">
                {[plural(group.errors, "error"), plural(group.warnings, "warning")].join(", ")}
              </span>
            </h3>
            {group.items.map((item, index) => (
              <button key={`${item.line}:${item.column}:${item.code}:${index}`} type="button"
                aria-label={`Open ${item.path} at ${item.line}:${item.column}`}
                onClick={() => onOpen(item.path, item.line, item.column)}
                className="v2-hover flex w-full items-baseline gap-2 px-3 py-1 text-left text-v2-body">
                <span className={`shrink-0 ${item.severity === "error" ? "text-[var(--v2-bad)]" : "text-[var(--v2-warn)]"}`}>
                  {item.severity}
                </span>
                <span className="v2-mono shrink-0 text-[var(--v2-muted)]">{item.line}:{item.column}</span>
                <span className="min-w-0 flex-1 text-[var(--v2-text-2)]">
                  {item.code && <span className="v2-mono mr-1.5 text-[var(--v2-muted)]">{item.code}</span>}
                  {item.message}
                </span>
              </button>
            ))}
          </section>
        ))}
        {result?.exitCode === 0 && result.items.length === 0 && (
          <EmptyState inline title="No problems found." />
        )}
        {result && result.raw.length > 0 && (
          <pre aria-label="Raw check output" className="overflow-x-auto whitespace-pre-wrap px-3 py-2 font-mono text-v2-small leading-relaxed text-[var(--v2-bad)]">
            {result.raw.join("\n")}
          </pre>
        )}
      </div>
    </div>
  );
}
