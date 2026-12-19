import { Icon as UIIcon } from "../../ui/Icon";
// The Overseer column beside the roster: duty seat, autonomy ladder, open episodes, grants, project links (#13992).
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { X, AlertTriangle } from "lucide-react";
import { dutyLogPath, openCode, policyLink, policyUnlink, type HubClient, type Peer, type VerifyGate } from "../../../shared/api/client";
import { episodeCards, escalationEpisodes, quietEvidence } from "../../../features/overseer/model";
import { resolveGateBlast, type GateBlast } from "../../../features/overseer/gateBlast";
import { blastText, blastTier } from "../../../features/code/reviewTier";
import { stateOf } from "../../../shared/presence";
import { lasting } from "../../../shared/rollup";
import { ago } from "../../../shared/presence";
import { Avatar, Button, Chip, IconButton, seatLabel } from "../../index";
import { ErrorState } from "../../ui/ErrorState";
import { useAppearance } from "../../ui/appearance";
import { StopConfirm } from "./StopConfirm";
import { AutonomyLadder } from "./AutonomyLadder";
import { SECTION_LABEL } from "./Machines";
import { levelFor } from "./model";
import type { OverseerData } from "./useOverseer";

function Panel({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] p-3">
      <div className="mb-2 flex items-center"><span className={`${SECTION_LABEL} flex-1`}>{title}</span>{count != null && <span className="text-v2-small text-[var(--v2-muted)]">{count}</span>}</div>
      {children}
    </section>
  );
}

const MUTED = "m-0 text-v2-body text-[var(--v2-muted)]";

function DutyPanel({ ov, peers }: { ov: OverseerData; peers: Peer[] }) {
  const { status, duty } = ov;
  // Stop duty uses the same confirmation as roster seats.
  const [asking, setAsking] = useState(false);
  if (!status) return <Panel title="Overseer · duty seat">{ov.error ? <ErrorState title="Overseer unavailable" detail={ov.error} onRetry={ov.refresh} /> : <p role="status" className={MUTED}>Reading the watcher...</p>}</Panel>;
  const alive = status.engine && status.lastTickTs > 0 && Date.now() - status.lastTickTs < status.tickMs * 2 + 5000;
  const peer = peers.find(p => p.session === status.dutySession);
  const online = duty?.configured ? duty.online : !!peer && Date.now() - (peer.lastSeen ?? 0) < 5 * 60_000;
  const openLog = () => void ov.run(async () => { await openCode(await dutyLogPath(), "path"); return "opened duty.log"; });
  return (
    <Panel title="Overseer · duty seat">
      {ov.error && <ErrorState title="Overseer unavailable" detail={ov.error} stale onRetry={ov.refresh} />}
      <div className="flex items-center gap-2.5">
        {status.dutySession && <Avatar name={status.dutySession} size={28} presence={online ? "ready" : "offline"} surface="var(--v2-panel)" />}
        <div className="min-w-0">
          <div className="truncate text-v2-base font-semibold">{status.dutySession ? seatLabel(status.dutySession) : "no duty seat"}</div>
          <div className="text-v2-body text-[var(--v2-muted)]">
            {alive ? "operating" : status.engine ? "stalled" : "engine missing"} · last sweep {status.lastTickTs ? `${ago(status.lastTickTs)} ago` : "never"}{peer?.model ? ` · ${peer.model}` : ""}
          </div>
        </div>
      </div>
      <p className={`${MUTED} mt-2`}>{duty?.configured ? `${duty.queuedEscalations} queued escalation${duty.queuedEscalations === 1 ? "" : "s"}` : "No duty seat is registered on this hub."}</p>
      <div className="mt-2.5 flex gap-2">
        <Button disabledReason={ov.busy ? "Working..." : null} onClick={openLog}>Open duty log</Button>
        <Button disabledReason={ov.busy ? "Working..." : null} onClick={ov.startDuty}>Start duty</Button>
        <Button variant="danger" disabledReason={ov.busy ? "Working..." : null} onClick={() => setAsking(true)}>Stop duty</Button>
      </div>
      {asking && <StopConfirm name="the duty seat" detail="Its work stays on its branch" busy={ov.busy}
        onStop={() => { setAsking(false); ov.stopDuty(); }} onCancel={() => setAsking(false)} />}
      {ov.notice && <p className={`${MUTED} mt-2`}>{ov.notice}</p>}
    </Panel>
  );
}

function Episodes({ ov, peers }: { ov: OverseerData; peers: Peer[] }) {
  if (!ov.status) return null;
  const open = episodeCards(ov.status, ov.history).filter(e => e.open);
  return (
    <Panel title="Open episodes" count={open.length}>
      {open.length === 0 && <p className={MUTED}>Clear because {quietEvidence(ov.status, peers)}.</p>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {open.map(e => (
          <li key={e.key} className="text-v2-body">
            <div className="break-words">{e.detail || e.kind}</div>
            <div className="text-v2-small text-[var(--v2-muted)]">{e.project} · {lasting(e.first)} · state, not an alarm</div>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** Who a gate verdict reaches: the seat that opened it plus the project's other live seats, never the duty seat. */
export function gateAudience(gate: VerifyGate, peers: Peer[], duty: string): string[] {
  const live = peers.filter(p => p.project === gate.project && stateOf(p) !== "offline").map(p => p.session);
  return [...new Set([gate.by ?? "", ...live])].filter(s => s && s !== duty);
}

const VERDICT = {
  coordinate: "coordinate directly and report the settled result on the bus",
  hold: "hold changes until the gate is independently resolved",
} as const;

function Gates({ client, project, ov, peers }: { client: HubClient; project: string; ov: OverseerData; peers: Peer[] }) {
  const open = ov.gates.filter(g => g.status === "open" && (!project || g.project === project));
  const gates = open.filter(g => !g.stale);
  const stale = open.filter(g => g.stale);
  const [blasts, setBlasts] = useState<Map<number, GateBlast | null>>(new Map());
  const seen = useRef<Set<number>>(new Set());
  const key = gates.map(g => g.id).join(",");
  useEffect(() => {
    let live = true;
    const todo = gates.filter(g => !seen.current.has(g.id));
    if (!todo.length) return;
    for (const g of todo) seen.current.add(g.id);
    void Promise.all(todo.map(async g => [g.id, await resolveGateBlast(client, g)] as const)).then(rows => {
      if (live) setBlasts(prev => new Map([...prev, ...rows]));
    });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key]);
  const duty = ov.status?.dutySession ?? "";
  const send = (g: VerifyGate, verdict: keyof typeof VERDICT, to: string[]) => void ov.run(async () => {
    const text = `Overseer gate #${g.id} verdict: ${VERDICT[verdict]}. ${g.claim}`;
    await Promise.all(to.map(s => client.send(s, text, g.project)));
    return `${verdict === "hold" ? "Hold" : "Coordinate"} sent to ${to.length} seat${to.length === 1 ? "" : "s"}`;
  });
  return (
    <Panel title="Verification gates" count={gates.length}>
      {stale.length > 0 && <details><summary>Stale · {stale.length}</summary>
        {stale.map(g => <p key={g.id}>{g.claim} · {g.stale?.reason}</p>)}
      </details>}
      {gates.length === 0 && <p className={MUTED}>No current gates{project ? ` for ${project}` : ""}.</p>}
      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
        {gates.map(g => {
          const blast = blasts.get(g.id) ?? null;
          const to = gateAudience(g, peers, duty);
          const why = ov.busy ? "Working..." : to.length === 0 ? "No live seat to tell" : null;
          return (
            <li key={g.id} data-testid="gate-row" className="text-v2-body">
              <div className="break-words">{g.claim}</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-v2-small text-[var(--v2-muted)]">
                <span>{g.project} · {lasting(g.ts)}{g.by ? ` · by ${seatLabel(g.by)}` : ""}</span>
                {blast && <span data-testid="gate-blast">#{blast.card} · {blastText(blast.note)}</span>}
                {blast && blastTier(blast.note) === "careful" && <Chip tone="warn">careful</Chip>}
              </div>
              {g.howToVerify && <div className="text-v2-small text-[var(--v2-muted)]">Verify: {g.howToVerify}</div>}
              <div className="mt-1.5 flex gap-2">
                <Button disabledReason={why} onClick={() => send(g, "coordinate", to)}>Coordinate</Button>
                <Button disabledReason={why} onClick={() => send(g, "hold", to)}>Hold</Button>
              </div>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function Ledger({ ov }: { ov: OverseerData }) {
  const rows = escalationEpisodes(ov.messages);
  const { density } = useAppearance();
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const isOpen = (key: string) => overrides[key] ?? density === "comfortable";
  return (
    <Panel title="Escalation ledger" count={rows.length}>
      {rows.length === 0 && <p className={MUTED}>No undelivered escalations in the recent window.</p>}
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {rows.slice(0, 8).map(e => (
          <li key={e.key} data-escalation-episode={e.key} className="text-v2-body">
            <button type="button" aria-expanded={isOpen(e.key)}
              aria-label={`Undelivered from ${e.from} to ${e.to}: ${e.reason}. ${e.events.length} alert${e.events.length === 1 ? "" : "s"}`}
              onClick={() => setOverrides(current => ({ ...current, [e.key]: !isOpen(e.key) }))}
              className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-1 text-left hover:bg-[var(--v2-raised)]">
              <UIIcon icon={AlertTriangle} size={14} aria-hidden className="shrink-0 text-[var(--v2-warn)]" />
              <span className="w-[104px] shrink-0 truncate text-[var(--v2-muted)]">{seatLabel(e.from)} → {seatLabel(e.to)}</span>
              <span className="min-w-0 flex-1 truncate" title={e.reason}>{e.reason}</span>
              <span className="shrink-0 text-v2-small text-[var(--v2-muted)]">{lasting(e.ts)}</span>
            </button>
            {isOpen(e.key) && <div className="ml-6 flex flex-col gap-1 border-l border-[var(--v2-warn-edge)] py-1 pl-2 text-v2-small text-[var(--v2-muted)]">
              {e.events.map((event, index) => <div key={`${event.id ?? event.ts}:${index}`} className="whitespace-pre-wrap break-words">{event.text}</div>)}
            </div>}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function LinkForm({ project, ov }: { project: string; ov: OverseerData }) {
  const [other, setOther] = useState("");
  const [reason, setReason] = useState("");
  const ready = !!project && !!other.trim() && !!reason.trim() && other.trim() !== project;
  const submit = () => void ov.run(async () => { const out = await policyLink([project, other.trim()], reason.trim()); setOther(""); setReason(""); return out; });
  const enter = (e: KeyboardEvent) => { if (e.key === "Enter" && ready && !ov.busy) { e.preventDefault(); submit(); } };
  const input = "min-w-0 rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-bg)] px-2 py-1 text-v2-body text-[var(--v2-text)]";
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      <input aria-label="Link this project to" className={`${input} w-28`} value={other} onChange={e => setOther(e.target.value)} onKeyDown={enter} placeholder="other project" />
      <input aria-label="Reason for the link" className={`${input} flex-1`} value={reason} onChange={e => setReason(e.target.value)} onKeyDown={enter} placeholder="reason" />
      <Button disabledReason={!ready ? "Name another project and a reason" : ov.busy ? "Working..." : null}
        onClick={submit}>+ Link</Button>
    </div>
  );
}

function Links({ ov, project }: { ov: OverseerData; project: string }) {
  const links = ov.status?.links ?? [];
  return (
    <Panel title="Project links">
      {links.length === 0 && <p className={MUTED}>No codependency links declared.</p>}
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {links.map(l => (
          <li key={l.projects.join("\0")} className="flex items-center gap-2 text-v2-body">
            <span className="min-w-0 flex-1"><span className="font-medium">{l.projects.join(" ↔ ")}</span> <span className="text-[var(--v2-muted)]">{l.reason || "linked"}</span></span>
            <IconButton label="Unlink" title={`Unlink ${l.projects.join(" and ")}`} size={24} disabled={ov.busy}
              onClick={() => void ov.run(() => policyUnlink(l.projects))}><UIIcon icon={X} size={12} /></IconButton>
          </li>
        ))}
      </ul>
      <LinkForm project={project} ov={ov} />
    </Panel>
  );
}

export function OverseerColumn({ client, project, ov, peers }: { client: HubClient; project: string; ov: OverseerData; peers: Peer[] }) {
  const grants = ov.grants.filter(g => !project || g.project === project || g.project === "*");
  return (
    <aside aria-label="Overseer" className="flex w-full flex-col gap-3 lg:w-[340px] lg:shrink-0">
      <DutyPanel ov={ov} peers={peers} />
      <AutonomyLadder client={client} project={project} level={levelFor(ov.status?.autonomy ?? {}, project)} busy={ov.busy} run={ov.run} />
      <Episodes ov={ov} peers={peers} />
      <Gates client={client} project={project} ov={ov} peers={peers} />
      <Ledger ov={ov} />
      <Panel title="Grants in force" count={grants.length}>
        {grants.length === 0 && <p className={MUTED}>No approved grants for this project.</p>}
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {grants.map(g => (
            <li key={g.id} className="text-v2-body"><span className="v2-mono text-[var(--v2-muted)]">#{g.id}</span> {g.scope}
              <div className="text-v2-small text-[var(--v2-muted)]">{seatLabel(g.session)} · when {g.condition} · except {g.exclusions}</div></li>
          ))}
        </ul>
      </Panel>
      <Links ov={ov} project={project} />
    </aside>
  );
}
