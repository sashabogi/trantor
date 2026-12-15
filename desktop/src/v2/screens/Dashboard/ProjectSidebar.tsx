import { Icon as UIIcon } from "../../ui/Icon";
// The Dashboard's project sidebar: Active now, Interrupted, Projects (#13986).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Calendar, GripVertical, Play, Plus, Search, X } from "lucide-react";
import { computeProjectActivity, activityLine, activityRank, activityTitle } from "../../../app/projectActivity";
import { orchestratorOpen, type RestorableSession } from "../../../features/workspace/herdr";
import { dismissedSessionsApi } from "../../../features/workspace/dismissedSessions";
import type { Card, LocalSession, Peer } from "../../../shared/api/client";
import type { Navigate } from "../../routes";
import { landingLens } from "../../shell/shellMode";
import type { Interrupted } from "./useDashboardData";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { ErrorState } from "../../ui/ErrorState";
import { ProjectTile } from "../../ui/ProjectTile";
import type { Presence } from "../../ui/identity";
import { activeProjects } from "./model";
import { persistOpenOrder, readOpen } from "../../shell/openProjects";
import { formatPpm, localScheduleClient, usePrioritySchedule, weightTitle, type PriorityRow, type ScheduleClient } from "../../dispatcher/priority";
import { CapacityPanel, type CapacitySnapshot } from "../../dispatcher/CapacityPanel";
import { DecisionPanel, type Decision } from "../../dispatcher/DecisionPanel";
import { alertRows, PACING_ROUTE, useAlertLedger } from "../../dispatcher/alerts";
import { DispatchControls, type BudgetAsk, type ControlClient, type KillState } from "../../dispatcher/DispatchControls";

const SHOW_ALL_KEY = "trantor.v2.dashboard.projects.show-all";
function savedShowAll(): boolean {
  try { return localStorage.getItem(SHOW_ALL_KEY) === "true"; } catch { return false; }
}

type Props = {
  projects: string[]; cards: Card[]; open: LocalSession[]; peers: Peer[];
  interrupted: Interrupted;
  onNavigate: Navigate;
  onStartProject?: () => void;
  /** #14675: B6 passes the hub-backed clients and read models; until then the local CAS client runs. */
  scheduleClient?: ScheduleClient;
  dispatch?: { snapshot: CapacitySnapshot | null; decision: Decision | null; kill: KillState; asks: BudgetAsk[]; control?: ControlClient };
};

const NO_DISPATCH = { snapshot: null, decision: null, kill: { fleet: false, projects: [] }, asks: [] };

function useMinuteClock(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** #14680: pacing and limit episodes, each with how long it has held; the notifier fills the ledger. */
function PacingAlerts({ nowMs }: { nowMs: number }) {
  const rows = alertRows(useAlertLedger(), nowMs);
  const tone = { bad: "text-[var(--v2-bad)]", warn: "text-[var(--v2-warn)]", muted: "text-[var(--v2-muted)]" };
  return (
    <section aria-label="Pacing alerts" className="flex flex-col gap-0.5 px-2 py-1.5 text-v2-small">
      {rows.length === 0
        ? <p className="m-0 text-[var(--v2-muted)]" title={`Fed by ${PACING_ROUTE}`}>No pacing or limit alerts.</p>
        : rows.map(r => <div key={r.key} className={`truncate ${tone[r.tone]}`}>{r.text}</div>)}
    </section>
  );
}

/** datetime-local wants local wall time without a zone. */
function toLocalInput(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}

function dueLabel(deadlineMs: number, nowMs: number): string {
  const h = Math.round((deadlineMs - nowMs) / 3_600_000);
  return h < 0 ? `overdue ${-h}h` : `due in ${h}h`;
}

type PriorityProps = {
  rows: PriorityRow[]; nowMs: number; saving: boolean; notice: string;
  move: (from: number, to: number) => Promise<void>; setDeadline: (project: string, ms: number | null) => Promise<void>;
};

/** Drag (or Alt+arrow) to reorder; the order and deadlines feed R14's weight. */
function PriorityList({ rows, nowMs, saving, notice, move, setDeadline }: PriorityProps) {
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [editing, setEditing] = useState("");
  return (
    <>
      {notice && <p role="status" className="m-0 px-2 pb-1 text-v2-small text-[var(--v2-warn)]">{notice}</p>}
      <ol aria-label="Priority order" className="m-0 list-none p-0">
        {rows.map((r, i) => (
          <li key={r.project} draggable={!saving} aria-label={`${r.project}, priority ${i + 1}`} tabIndex={0}
            onDragStart={e => { setDragFrom(i); e.dataTransfer?.setData("text/plain", r.project); }}
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); if (dragFrom !== null) void move(dragFrom, i); setDragFrom(null); }}
            onKeyDown={e => {
              if (!e.altKey) return;
              if (e.key === "ArrowUp") { e.preventDefault(); void move(i, i - 1); }
              if (e.key === "ArrowDown") { e.preventDefault(); void move(i, i + 1); }
            }}
            className="group rounded-lg px-1 py-1 text-v2-base text-[var(--v2-text-2)] v2-hover">
            <div className="flex items-center gap-1.5">
              <UIIcon icon={GripVertical} size={14} aria-hidden className="cursor-grab text-[var(--v2-muted)]" />
              <span className="min-w-0 flex-1 truncate">{r.project}</span>
              {r.schedule.deadlineMs === null && editing !== r.project && <IconButton label={`Set deadline for ${r.project}`} title="Set deadline" size={24}
                className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100" onClick={() => setEditing(r.project)}><UIIcon icon={Calendar} size={14} aria-hidden /></IconButton>}
              <span className="v2-mono text-v2-small text-[var(--v2-muted)]" title={weightTitle(r.weight)} data-weight-ppm={r.weight.weightPpm}>{`×${formatPpm(r.weight.weightPpm)}`}</span>
            </div>
            {(editing === r.project || r.schedule.deadlineMs !== null) && <div className="flex items-center gap-1.5 pl-[18px] text-v2-small text-[var(--v2-muted)]">
              {editing === r.project ? (
                <input type="datetime-local" aria-label={`Deadline for ${r.project}`} autoFocus
                  defaultValue={r.schedule.deadlineMs === null ? "" : toLocalInput(r.schedule.deadlineMs)}
                  onBlur={() => setEditing("")}
                  onChange={e => { const ms = Date.parse(e.target.value); if (Number.isFinite(ms)) { void setDeadline(r.project, ms); setEditing(""); } }}
                  className="min-w-0 flex-1 bg-transparent text-[var(--v2-text)]" />
              ) : (
                <button type="button" onClick={() => setEditing(r.project)} className="border-0 bg-transparent p-0 text-left text-[var(--v2-muted)] hover:text-[var(--v2-text)]">
                  {r.schedule.deadlineMs !== null && dueLabel(r.schedule.deadlineMs, nowMs)}
                </button>
              )}
              {r.schedule.deadlineMs !== null && editing !== r.project && (
                <IconButton label={`Clear deadline for ${r.project}`} title="Clear deadline" size={24} onClick={() => void setDeadline(r.project, null)}><UIIcon icon={X} size={16} aria-hidden /></IconButton>
              )}
            </div>}
          </li>
        ))}
      </ol>
    </>
  );
}

function Heading({ label, count, action }: { label: string; count?: number; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5 px-2 pb-1 pt-3 text-v2-micro font-semibold uppercase tracking-[0.12em] text-[var(--v2-muted)]">
      <span>{label}</span>{count !== undefined && <span className="v2-mono font-normal">{count}</span>}
      {action && <span className="ml-auto">{action}</span>}
    </div>
  );
}

const DOT = { "needs-you": "needs-you", working: "working", idle: "ready", unknown: "offline" } as const satisfies Record<string, Presence>;

export function ProjectSidebar({ projects, cards, open, peers, interrupted, onNavigate, onStartProject, scheduleClient, dispatch = NO_DISPATCH }: Props) {
  const nowMs = useMinuteClock();
  const localClient = useMemo(() => scheduleClient ?? localScheduleClient(), [scheduleClient]);
  const [openOrder] = useState(() => readOpen() ?? []);
  const priority = usePrioritySchedule(localClient, openOrder, nowMs, persistOpenOrder);
  const [filter, setFilter] = useState("");
  const [showAll, setShowAll] = useState(savedShowAll);
  const [error, setError] = useState("");
  const activity = useMemo(() => computeProjectActivity(open, peers), [open, peers]);
  const active = useMemo(() => activeProjects(projects, cards, activity.keys()), [projects, cards, activity]);
  const match = (p: string) => p.toLowerCase().includes(filter.trim().toLowerCase());
  const live = [...activity.keys()].filter(match).sort((a, b) => activityRank(activity.get(a)) - activityRank(activity.get(b)) || a.localeCompare(b));
  const rest = projects.filter(p => !activity.has(p) && active.has(p) && match(p));
  const inactive = projects.filter(p => !activity.has(p) && !active.has(p) && match(p));
  const shownRest = showAll || filter.trim() ? [...rest, ...inactive] : rest;
  const toggleAll = () => {
    const next = !showAll;
    setShowAll(next);
    try { localStorage.setItem(SHOW_ALL_KEY, String(next)); } catch { /* storage blocked: keep the session choice */ }
  };
  const resume = async (project: string) => {
    setError("");
    try { await orchestratorOpen(project); interrupted.drop(project); }
    catch (e) { setError(`Could not resume ${project}: ${e instanceof Error ? e.message : String(e)}`); }
  };
  const dismiss = (r: RestorableSession) => {
    interrupted.drop(r.project);
    void dismissedSessionsApi.dismiss(r.project, r.sessionId).catch(() => {});
  };
  const row = "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-v2-base text-[var(--v2-text-2)] v2-hover";
  return (
    <aside aria-label="Projects" className="flex w-[216px] shrink-0 flex-col overflow-y-auto border-r border-[var(--v2-edge)] bg-[var(--v2-chrome)] px-2 py-2.5">
      <label htmlFor="v2-dash-filter" className="sr-only">Filter projects</label>
      <div className="flex items-center gap-1.5 rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel-2)] px-2 py-1.5">
        <UIIcon icon={Search} size={14} aria-hidden className="text-[var(--v2-muted)]" />
        <input id="v2-dash-filter" value={filter} onChange={e => setFilter(e.target.value)} onKeyDown={e => { if (e.key === "Escape" && filter) { e.preventDefault(); setFilter(""); } }} placeholder={`Filter ${projects.length} projects`}
          className="min-w-0 flex-1 bg-transparent text-v2-body text-[var(--v2-text)] outline-none placeholder:text-[var(--v2-muted)]" />
      </div>
      {error && <ErrorState title="Project could not resume" detail={error} />}
      <Heading label="Active now" count={live.length} />
      {live.map(p => {
        const act = activity.get(p);
        const line = activityLine(act);
        return (
          <button key={p} type="button" title={activityTitle(act)} onClick={() => onNavigate(landingLens(), p)} className={row}>
            <ProjectTile name={p} size={22} dot={act ? DOT[act.state] : undefined} />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-[var(--v2-text)]">{p}</span>
              {line && <span className={`block truncate text-v2-small ${line.tone === "warn" ? "text-[var(--v2-warn)]" : "text-[var(--v2-muted)]"}`}>{line.text}</span>}
            </span>
          </button>
        );
      })}
      {priority.rows.length > 0 && <Heading label="Priority" count={priority.rows.length} />}
      <PriorityList rows={priority.rows} nowMs={nowMs} saving={priority.saving} notice={priority.notice} move={priority.move} setDeadline={priority.setDeadline} />
      {interrupted.rows.length > 0 && <Heading label="Interrupted" count={interrupted.rows.length} />}
      {interrupted.rows.map(r => (
        <div key={`${r.project}:${r.sessionId}`} className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-v2-base">
          <ProjectTile name={r.project} size={22} />
          <span className="min-w-0 flex-1 truncate text-[var(--v2-text-2)]">{r.project}</span>
          <Button size="sm" onClick={() => void resume(r.project)} icon={<UIIcon icon={Play} size={14} aria-hidden />}>Resume</Button>
          <IconButton label={`Dismiss ${r.project}`} title="Dismiss: it stays wakeable from its project row" size={24} onClick={() => dismiss(r)}><UIIcon icon={X} size={16} aria-hidden /></IconButton>
        </div>
      ))}
      <Heading label="Projects" action={onStartProject && (
        <IconButton label="Start a project" title="Start a project (⌘N)" size={24} onClick={onStartProject}><UIIcon icon={Plus} size={16} aria-hidden /></IconButton>
      )} />
      {shownRest.map(p => (
        <button key={p} type="button" onClick={() => onNavigate(landingLens(), p)} className={row}>
          <ProjectTile name={p} size={22} /><span className="min-w-0 flex-1 truncate">{p}</span>
        </button>
      ))}
      {!filter.trim() && inactive.length > 0 && (
        <button type="button" onClick={toggleAll} className="mt-1 rounded-lg px-2 py-1.5 text-left text-v2-body text-[var(--v2-muted)] v2-hover">
          {showAll ? "Show fewer projects" : `Show all ${inactive.length}`}
        </button>
      )}
      <details className="mt-2">
        <summary className="cursor-pointer px-2 pb-1 pt-2 text-v2-micro font-semibold uppercase tracking-[0.12em] text-[var(--v2-muted)]">Dispatcher</summary>
        <DispatchControls project="" kill={dispatch.kill} asks={dispatch.asks} nowMs={nowMs} client={dispatch.control} />
        <PacingAlerts nowMs={nowMs} />
        <CapacityPanel snapshot={dispatch.snapshot} nowMs={nowMs} />
        <DecisionPanel decision={dispatch.decision} />
      </details>
      {!projects.some(match) && live.length === 0 && <p className="m-0 px-2 text-v2-body text-[var(--v2-muted)]">No projects match.</p>}
    </aside>
  );
}
