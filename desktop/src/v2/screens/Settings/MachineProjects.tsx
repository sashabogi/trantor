// The projects on one machine, each with its own state while it is copied (#18436, screens 2 and 4).
import { Folder, LoaderCircle, Plus } from "lucide-react";
import { managed, sentence, sizeText, UNCHECKED, UNLISTED, type KnownProject, type MachineShow } from "../../../features/machines/pageModel";
import type { Copy, MachineTask } from "../../../features/machines/taskStore";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { Section } from "../../ui/Section";

type Line = { project: string; words: string; tone: "ok" | "bad" | "muted"; running?: boolean; retry?: boolean };

function line(project: string, present: boolean | null | undefined, copy: Copy | undefined, bytes: number | null | undefined, answering: boolean, unfinished: boolean): Line {
  if (copy?.state === "running") return { project, tone: "muted", running: true, words: `Copying now${bytes === undefined ? "" : `, ${sizeText(bytes)}`}. You can close this page.` };
  if (copy?.state === "stopped") return { project, tone: "muted", retry: true, words: "Stopped." };
  if (copy?.state === "waiting") return { project, tone: "muted", words: "Waiting to be copied." };
  const why = copy?.reason ? `Not copied: ${copy.reason.startsWith("has ") ? "it " : ""}${sentence(copy.reason)}` : "Not copied.";
  // A skip will be skipped again until the reason is gone, so it gets no second try.
  if (copy?.state === "skipped") return { project, tone: "bad", words: why };
  if (copy?.state === "failed") return { project, tone: "bad", retry: true, words: why };
  if (!answering) return { project, tone: "muted", words: "Can't check while it isn't answering." };
  if (unfinished) return { project, tone: "muted", words: "Copied. Setup is not finished." };
  if (copy?.state === "ok" || copy?.state === "present" || present === true) return { project, tone: "ok", words: "Copied. Agents can work on it." };
  if (present === null) return { project, tone: "muted", words: UNCHECKED };
  return { project, tone: "bad", retry: true, words: "Not copied yet." };
}

const TONE = { ok: "text-[var(--v2-ok)]", bad: "text-[var(--v2-bad)]", muted: "text-[var(--v2-muted)]" };

export function MachineProjects({ show, task, known, busy, onAdd, onRetry, onStop }: {
  onStop: () => void;
  /** Something other than copying holds the machine, so nothing more can be copied yet. */
  show: MachineShow; task?: MachineTask; known: KnownProject[]; busy: boolean; onAdd: () => void; onRetry: (project: string) => void;
}) {
  const copies = task?.copies ?? [];
  const names = [...new Set([...show.projects.map(row => row.project), ...copies.map(copy => copy.project)])];
  const lines = names.map(name => line(name, show.projects.find(row => row.project === name)?.present, copies.find(copy => copy.project === name), known.find(row => row.project === name)?.bytes, show.answering, !!task?.unfinished?.projects.includes(name)));
  const copying = task?.busy && task.kind === "add";
  return <Section title="Projects" flush actions={<>
    {copying && <span role="status" className="mr-1.5 text-v2-small text-[var(--v2-muted)]">Copying {task.at ?? 1} of {task.of ?? copies.length}</span>}
    {copying && <Button aria-label="Stop copying" busy={task.stopping ?? false} busyLabel="Stopping…" onClick={onStop}>Stop</Button>}
    {managed(show) && <Button icon={<Icon icon={Plus} size={14} />} data-add-projects disabled={busy || !show.answering} onClick={onAdd}>Add projects</Button>}
  </>}>
    {!lines.length && <div className="px-[14px] py-3">
      <p className="m-0 text-v2-body text-[var(--v2-text)]">{!show.answering || show.missing.includes("project") ? "No projects yet" : UNLISTED}</p>
      <p className="m-0 text-v2-body text-[var(--v2-muted)]">An agent on this machine works in a copy of the project. Nothing is copied until you choose it.</p>
    </div>}
    <ul aria-label="Projects on this machine" className="m-0 list-none p-0">
      {lines.map(row => <li key={row.project} data-project={row.project} className="flex items-center gap-3 border-b border-[var(--v2-edge)] px-[14px] py-2 last:border-0">
        <Icon icon={Folder} className="text-[var(--v2-muted)]" />
        <div className="min-w-0 flex-1">
          <div className="break-words text-v2-base">{row.project}</div>
          <div className={`text-v2-body ${TONE[row.tone]}`}>{row.words}</div>
        </div>
        {row.running && <Icon icon={LoaderCircle} className="motion-safe:animate-spin text-[var(--v2-muted)]" />}
        {row.retry && !busy && show.answering && managed(show) && <Button aria-label={`Try ${row.project} again`} onClick={() => onRetry(row.project)}>Try again</Button>}
      </li>)}
    </ul>
  </Section>;
}
