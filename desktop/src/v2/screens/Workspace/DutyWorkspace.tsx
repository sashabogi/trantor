import { useRef, useState } from "react";
import { dutyStart, dutyStop, type HubClient } from "../../../shared/api/client";
import { when } from "../../../shared/time";
import { hubActivity } from "../../../features/workspace/seatActivity";
import { isAgentPeer, paneTargets } from "../../../features/workspace/paneTargets";
import { isHostSession, seatViews } from "./seatModel";
import { SeatPane } from "./SeatPane";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";
import { usePeerList } from "./useWorkspaceData";

// Duty has no checkout or orchestrator. Mount only its peer feed and service controls.
export function DutyWorkspace({ client }: { client: HubClient }) {
  const { peers, error, refresh } = usePeerList(client);
  const [busy, setBusy] = useState<"start" | "stop" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const pending = useRef(false);
  const duty = peers?.filter(peer => (peer.project === "trantor-duty" || peer.session.endsWith(":trantor-duty"))
    && isAgentPeer(peer) && !isHostSession(peer.session))
    .sort((a, b) => Number(!!b.online) - Number(!!a.online) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0];
  const running = !!duty?.online && hubActivity(duty.status) !== "down";
  const seat = duty ? seatViews(paneTargets([duty], null, undefined, "trantor-duty"), [], [], [])[0] : undefined;
  const run = async (action: "start" | "stop") => {
    if (pending.current) return;
    pending.current = true;
    setBusy(action);
    setFailure(null);
    try {
      await (action === "start" ? dutyStart() : dutyStop());
      refresh();
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  };
  return <section aria-label="Duty seat" className="m-4 flex min-h-0 flex-1 flex-col gap-4 rounded-lg bg-[var(--v2-panel)] p-5 text-v2-base">
    <h1 className="m-0 text-v2-title font-semibold">Duty seat</h1>
    {error ? <ErrorState title="Duty status unavailable" detail={error} onRetry={refresh} />
      : peers === null ? <p role="status">Reading duty status…</p>
      : <>
        <p role="status" className="m-0">{running ? "Running" : "Stopped"}{running && duty?.status ? ` · ${duty.status}` : ""}</p>
        {duty && <p className="m-0 text-[var(--v2-muted)]">{duty.session}{duty.machine ? ` on ${duty.machine}` : ""}</p>}
        {duty?.lastSeen ? <p className="m-0">Last seen <time dateTime={new Date(duty.lastSeen).toISOString()}>{when(duty.lastSeen)}</time></p> : null}
        <div className="flex gap-2">
          <Button busy={busy !== null} busyLabel={busy === "stop" ? "Stopping…" : "Restarting…"}
            onClick={() => void run(running ? "stop" : "start")}>{running ? "Stop" : "Restart"}</Button>
        </div>
      </>}
    {failure && <ErrorState title="Duty action failed" detail={failure} />}
    <p className="m-0 text-[var(--v2-muted)]">Duty is a fleet service. Project and source-control settings do not apply.</p>
    {seat && running && !error && <SeatPane key={seat.session} project="trantor-duty" seat={seat} interactive client={client} />}
  </section>;
}
