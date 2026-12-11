import { useEffect, useRef, useState } from "react";
import { HubClient, hubForProject, type WorktreeStatus } from "../../../shared/api/client";
import type { SeatInfo } from "../../screens/Code/model";

const keyOf = (status: WorktreeStatus) => `${status.project}\0${status.seat}\0${status.machine}`;
const newer = (a: WorktreeStatus, b: WorktreeStatus) => a.observedAt !== b.observedAt
  ? a.observedAt > b.observedAt
  : a.sequence > b.sequence;

export function mergeWorktreeStatuses(current: readonly WorktreeStatus[], incoming: readonly WorktreeStatus[]): WorktreeStatus[] {
  const latest = new Map(current.map(status => [keyOf(status), status]));
  for (const status of incoming) {
    const previous = latest.get(keyOf(status));
    if (!previous || newer(status, previous)) latest.set(keyOf(status), status);
  }
  return [...latest.values()].sort((a, b) => a.seat.localeCompare(b.seat) || a.machine.localeCompare(b.machine));
}

export function worktreeStatusFor(statuses: readonly WorktreeStatus[], seat: SeatInfo): WorktreeStatus | undefined {
  const own = statuses.filter(status => status.seat === seat.seat);
  const machine = seat.machine?.toLowerCase();
  const matching = machine ? own.filter(status => status.machine.toLowerCase() === machine) : [];
  const candidates = matching.length ? matching : own;
  return candidates.reduce<WorktreeStatus | undefined>((latest, status) => !latest || newer(status, latest) ? status : latest, undefined);
}

function appActive(): boolean {
  return !document.hidden && document.hasFocus();
}

export type WorktreeStatusClient = Pick<HubClient, "worktreeStatuses" | "streamWorktreeStatuses">;

/** Read once even when unfocused; stream and catch up on focused appearances. */
export function useWorktreeStatuses(project: string, supplied?: WorktreeStatusClient): WorktreeStatus[] {
  const [resolved, setResolved] = useState<{ project: string; client: HubClient } | null>(null);
  const [active, setActive] = useState(appActive);
  const [snapshot, setSnapshot] = useState<{ project: string; statuses: WorktreeStatus[] }>({ project, statuses: [] });

  useEffect(() => {
    if (supplied) return;
    let alive = true;
    setResolved(null);
    void hubForProject(project)
      .then(base => { if (alive) setResolved({ project, client: new HubClient(base) }); })
      .catch(() => {});
    return () => { alive = false; };
  }, [project, supplied]);

  useEffect(() => {
    const update = () => setActive(appActive());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  const initialRead = useRef<{ project: string; client: WorktreeStatusClient } | null>(null);
  const client = supplied ?? (resolved?.project === project ? resolved.client : null);
  useEffect(() => {
    if (!client) return;
    const first = initialRead.current?.client !== client || initialRead.current?.project !== project;
    if (!active && !first) return;
    let alive = true;
    let streamed: WorktreeStatus[] = [];
    const off = active ? client.streamWorktreeStatuses(project, status => {
      if (!alive) return;
      streamed = mergeWorktreeStatuses(streamed, [status]);
      setSnapshot(previous => ({
        project,
        statuses: mergeWorktreeStatuses(previous.project === project ? previous.statuses : [], [status]),
      }));
    }) : () => {};
    void client.worktreeStatuses(project).then(statuses => {
      if (alive) {
        initialRead.current = { project, client };
        setSnapshot({ project, statuses: mergeWorktreeStatuses(statuses, streamed) });
      }
    }).catch(() => {});
    return () => { alive = false; off(); };
  }, [active, client, project]);

  return snapshot.project === project ? snapshot.statuses : [];
}
