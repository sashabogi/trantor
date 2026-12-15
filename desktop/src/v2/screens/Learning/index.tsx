import { useEffect, useState } from "react";
import { BookOpen } from "lucide-react";
import type { LessonRec } from "../../../shared/api/client";
import type { ScreenProps } from "../../routes";
import { openMessagesWith } from "../../shell/messagesFocus";
import { PageHeader } from "../../ui/PageHeader";
import { NavRow } from "../../ui/NavRow";
import { Icon } from "../../ui/Icon";
import { Input } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { ErrorState } from "../../ui/ErrorState";
import { Skeleton } from "../../ui/Skeleton";

export function LearningScreen({ client, onNavigate }: ScreenProps) {
  const [lessons, setLessons] = useState<LessonRec[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [project, setProject] = useState("");
  const [agent, setAgent] = useState("");
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");
  const [selected, setSelected] = useState<LessonRec | null>(null);
  useEffect(() => {
    let alive = true;
    setError(""); setLessons(null); setSelected(null);
    void client.learning().then(data => {
      if (alive) setLessons([...data.lessons.global, ...Object.values(data.lessons.byAgent).flat()].sort((a, b) => b.ts - a.ts));
    }).catch(reason => { if (alive) setError(String(reason)); });
    return () => { alive = false; };
  }, [client, attempt]);
  const rows = lessons ?? [];
  const projects = [...new Set(rows.map(l => l.project).filter((p): p is string => !!p))].sort();
  const agents = [...new Set(rows.map(l => l.by).filter(Boolean))].sort();
  const visible = rows.filter(l => (!project || l.project === project) && (!agent || l.by === agent)
    && l.text.toLowerCase().includes(query.trim().toLowerCase())
    && (!from || l.ts >= new Date(`${from}T00:00:00`).getTime())
    && (!until || l.ts <= new Date(`${until}T23:59:59.999`).getTime()));
  const detail = selected && visible.includes(selected) ? selected : null;
  return <main className="flex h-full flex-col gap-4 overflow-auto p-6 text-[var(--v2-text)]">
    <PageHeader title="Learning" subtitle="Lessons from every project and agent, newest first."
      actions={<Button onClick={() => setAttempt(n => n + 1)}>Refresh</Button>} />
    <div className="flex flex-wrap items-end gap-3">
      <Input label="Search lessons" type="search" value={query} onChange={e => setQuery(e.target.value)} />
      <Select label="Project" value={project} onChange={e => setProject(e.target.value)}>
        <option value="">All projects</option>{projects.map(p => <option key={p}>{p}</option>)}
      </Select>
      <Select label="Agent" value={agent} onChange={e => setAgent(e.target.value)}>
        <option value="">All agents</option>{agents.map(a => <option key={a}>{a}</option>)}
      </Select>
      <Input label="From date" type="date" value={from} onChange={e => setFrom(e.target.value)} />
      <Input label="Through date" type="date" value={until} onChange={e => setUntil(e.target.value)} />
    </div>
    {error ? <ErrorState title="Lessons unavailable" detail={error} onRetry={() => setAttempt(n => n + 1)} />
      : lessons === null ? <div role="status" aria-label="Loading lessons"><Skeleton /></div>
      : <>
        <p role="status" className="m-0 text-v2-small text-[var(--v2-muted)]">{visible.length} of {rows.length} lessons</p>
        {visible.length === 0 && <EmptyState inline title={rows.length ? "No matching lessons." : "No lessons yet."} />}
        <div className="grid min-h-0 gap-4 lg:grid-cols-2">
          <div aria-label="Lessons" className="flex flex-col gap-1">
            {visible.map((lesson, i) => <NavRow key={`${lesson.by}:${lesson.ts}:${i}`} selected={detail === lesson}
              onClick={() => setSelected(lesson)} className="flex items-start gap-3 rounded-lg p-3 text-left">
              <Icon icon={BookOpen} />
              <span className="min-w-0"><span className="block line-clamp-2 text-v2-base">{lesson.text}</span>
                <span className="mt-1 block text-v2-small text-[var(--v2-muted)]">{lesson.project || "Global"} · {lesson.by || "Unknown author"} · {new Date(lesson.ts).toLocaleString()}</span>
              </span>
            </NavRow>)}
          </div>
          {detail && <section aria-label="Lesson details" className="rounded-lg border border-[var(--v2-edge)] p-4">
            <h2 className="m-0 text-v2-title">Lesson</h2>
            <p className="whitespace-pre-wrap break-words text-v2-reading">{detail.text}</p>
            <p className="text-v2-small text-[var(--v2-muted)]">Scope: {detail.scope} · {new Date(detail.ts).toLocaleString()}</p>
            {detail.by ? <Button onClick={() => { openMessagesWith(detail.by); onNavigate("messages", detail.project); }}>Open session {detail.by}</Button>
              : <p className="text-v2-small text-[var(--v2-muted)]">Source session unavailable.</p>}
          </section>}
        </div>
      </>}
  </main>;
}
