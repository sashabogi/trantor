import { BrandMark } from "../../../features/fleet/BrandMark";
import { Icon as UIIcon } from "../../ui/Icon";
// One seat on the roster: who, what state, what card, what it may do, its plan, and the actions (#13992).
import { useOwnMachineId } from "../../ui/useMachineId";
import { useState } from "react";
import { AlertTriangle, Circle, Unplug, ArrowLeftRight, MessageSquare, RotateCw, ShieldCheck, Terminal, X } from "lucide-react";
import type { BalanceChip } from "../../../features/fleet/balanceChips";
import { LEVEL_LABEL } from "../../../features/overseer/model";
import { seatName } from "../../../features/workspace/paneTargets";
import { dictGet } from "../../../shared/dict";
import { ago } from "../../../shared/presence";
import type { Card, HubClient } from "../../../shared/api/client";
import { Avatar, Chip, IconButton, PRESENCE_LABEL, seatAgent, seatLabel, type Navigate } from "../../index";
import { placeOf } from "../../ui/identity";
import { Menu, MenuItem } from "../../ui/Menu";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";
import { StatusGlyph } from "../../ui/StatusGlyph";
import { isHostSession } from "../Workspace/seatModel";
import type { Crew } from "../Workspace/useCrew";
import { StopConfirm } from "./StopConfirm";
import { noticeSeat, type SeatView } from "./model";

const ORCH_NOTE = "This is your own session; manage it from its window";
const STOP_TITLE = "Its work stays on its branch";

const STATE_COLOR = { working: "var(--v2-working)", "needs-you": "var(--v2-warn)", ready: "var(--v2-ok)", offline: "var(--v2-muted)" } as const;

type DutyControls = { busy: boolean; start: () => void; stop: () => void };

export type AgentCardProps = {
  client: HubClient;
  view: SeatView;
  card: Card | null;
  plan: BalanceChip | null;
  level: number;
  onNavigate: Navigate;
  /** Present only on the duty seat's card: the one seat the app can start and stop. */
  duty?: DutyControls;
  /** The crew controls for the project on screen; absent when this seat runs in another project. */
  crew?: Crew;
};

function stateLine(v: SeatView): string {
  const seen = ago(v.peer.lastSeen);
  if (v.presence === "needs-you") return "waiting on you";
  if (v.presence === "working") return `seen ${seen} ago`;
  if (v.presence === "ready") return `idle ${seen}`;
  return `last seen ${seen} ago`;
}

function PlanBar({ plan, vendor }: { plan: BalanceChip | null; vendor: string }) {
  if (!plan) return <span className="text-v2-small text-[var(--v2-muted)]">{vendor} plan: not reported</span>;
  const fill = plan.tone === "ok" ? "var(--v2-accent)" : "var(--v2-warn)";
  return (
    <span className="inline-flex items-center gap-1.5 text-v2-small text-[var(--v2-muted)]" title={plan.tooltip}>
      plan
      {plan.barPct != null && (
        <span className="h-1 w-[54px] overflow-hidden rounded-full bg-[var(--v2-track)]">
          <span className="block h-full" style={{ width: `${plan.barPct}%`, background: fill }} />
        </span>
      )}
      <span className="text-[var(--v2-text-2)]">{plan.value}</span>
    </span>
  );
}

function MessageBox({ client, view, onDone }: { client: HubClient; view: SeatView; onDone: () => void }) {
  const machineId = useOwnMachineId();
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const send = () => {
    if (busy || !text.trim()) return;
    setBusy(true); setNote("");
    return client.send(view.peer.session, text.trim(), view.project || undefined)
    .then(() => { setNote("sent"); setText(""); onDone(); }).catch((e: Error) => setNote(e.message)).finally(() => setBusy(false));
  };
  return (
    <div className="mt-2 flex items-center gap-2">
      <input aria-label={`Message ${seatLabel(view.peer.session, machineId)}`} value={text} onChange={e => setText(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" && text.trim()) void send(); else if (e.key === "Escape") onDone(); }} placeholder="Write a message"
        className="min-w-0 flex-1 rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-bg)] px-2.5 py-1.5 text-v2-body text-[var(--v2-text)]" />
      <Button busy={busy} disabledReason={!text.trim() ? "Write a message first" : null} onClick={() => void send()}>Send</Button>
      {note && <ErrorState title="Message could not be sent" detail={note} />}
    </div>
  );
}

/** The seat's notice: useCrew writes "<seat> · <what happened>", and a failure must land on the card that acted. */
function Notice({ crew, seat }: { crew: Crew; seat: string }) {
  if (!crew.notice || noticeSeat(crew.notice.text) !== seat) return null;
  if (crew.notice.failed) return <ErrorState title="Seat action failed" detail={crew.notice.text} />;
  return (
    <div role="status" className={`flex items-center gap-2 text-v2-body ${crew.notice.failed ? "text-[var(--v2-bad)]" : "text-[var(--v2-muted)]"}`}>
      <span className="min-w-0 flex-1">{crew.notice.text}</span>
      <IconButton label="Dismiss the seat notice" title="Dismiss" size={24} onClick={crew.dismiss}><UIIcon icon={X} size={12} /></IconButton>
    </div>
  );
}

function Actions({ view, onNavigate, duty, crew, onMessage }: Pick<AgentCardProps, "view" | "onNavigate" | "duty" | "crew"> & { onMessage: () => void }) {
  const machineId = useOwnMachineId();
  const name = seatLabel(view.peer.session, machineId);
  const offline = view.presence === "offline";
  const seat = seatName(view.peer.session);
  const host = isHostSession(view.peer.session, machineId);
  // Stop requires a focused confirmation; Escape and Cancel leave the seat running.
  const [asking, setAsking] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const stopBusy = duty ? duty.busy : !!crew?.busy;
  const doStop = () => { setAsking(false); if (duty) duty.stop(); else void crew?.stop(seat); };
  return (
    <>
    <div className="mt-2.5 flex items-center gap-1 border-t border-[var(--v2-edge)] pt-2">
      <IconButton label={`Message ${name}`} title={offline ? `${name} is offline, so it cannot get a message` : `Message ${name}`} onClick={onMessage} disabled={offline}><UIIcon icon={MessageSquare} size={14} /></IconButton>
      <IconButton label="Open its terminal" title="Open its terminal in the Workspace" onClick={() => onNavigate("workspace", view.project || undefined)}><UIIcon icon={Terminal} size={14} /></IconButton>
      {crew && (host
        ? <IconButton label={`Swap ${name}`} title={ORCH_NOTE} disabledReason={ORCH_NOTE}><UIIcon icon={ArrowLeftRight} size={14} /></IconButton>
        : <div>
            <IconButton label={`Swap ${name}`} title="Swap model, keep the card" disabled={crew.busy}
              aria-haspopup="menu" aria-expanded={swapping} onClick={() => setSwapping(value => !value)}><UIIcon icon={ArrowLeftRight} size={14} /></IconButton>
            <Menu label={`Swap ${name} to`} open={swapping} onClose={() => setSwapping(false)}>
              {crew.available.filter(a => a.id !== seatAgent(view.peer.session)).map(a => <MenuItem key={a.id}
                disabledReason={crew.busy ? "Another seat action is running" : null} onSelect={() => void crew.swap(seat, a.id)}>{a.label}</MenuItem>)}
              {crew.available.filter(a => a.id !== seatAgent(view.peer.session)).length === 0 && <MenuItem disabledReason={crew.unavailableReason?.(seatAgent(view.peer.session)) ?? "Reading installed agents"}>No other agents available</MenuItem>}
            </Menu>
          </div>)}
      {/* No Restart on a crew seat: crew.start takes a catalog id, not the seat's instance name, so stop-then-start can fail and leave it stopped. */}
      {duty && <IconButton label="Restart the duty seat" title={duty.busy ? "Another duty action is running" : "Start the duty seat again"} disabled={duty.busy} onClick={duty.start}><UIIcon icon={RotateCw} size={14} /></IconButton>}
      <span className="flex-1" />
      {duty
        ? <Button variant="danger" size="sm" aria-label={`Stop ${name}`} title={`Stop ${name}: ${STOP_TITLE}`} disabledReason={duty.busy ? "Another duty action is running" : null} onClick={() => setAsking(true)}>Stop</Button>
        : crew && (host
          ? <Button variant="quiet" size="sm" aria-label={`Stop ${name}`} disabledReason={ORCH_NOTE}>Stop</Button>
          : <Button variant="danger" size="sm" aria-label={`Stop ${name}`} title={`Stop ${name}: ${STOP_TITLE}`} disabledReason={crew.busy ? "Another seat action is running" : null}
              onClick={() => setAsking(true)}>Stop</Button>)}
    </div>
    {asking && <StopConfirm name={name} detail={STOP_TITLE} busy={stopBusy} onStop={doStop} onCancel={() => setAsking(false)} />}
    </>
  );
}

export function AgentCard(props: AgentCardProps) {
  const machineId = useOwnMachineId();
  const { view, card, plan, level, onNavigate } = props;
  const [composing, setComposing] = useState(false);
  const p = view.peer;
  const model = p.model || "";
  const warn = plan && plan.tone !== "ok" && view.presence !== "offline";
  return (
    <article data-presence={view.presence} aria-label={seatLabel(p.session, machineId)}
      className="rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] p-3">
      <div className="flex items-center gap-2.5">
        <Avatar name={p.session} size={28} presence={view.presence} surface="var(--v2-panel)" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span title={seatLabel(p.session, machineId)} className="min-w-0 flex-1 truncate text-v2-base font-semibold">{seatLabel(p.session, machineId)}</span>
            <span className="inline-flex shrink-0 items-center gap-1.5 text-v2-small text-[var(--v2-muted)]">
              <BrandMark icon={view.vendor} size={14} />
              {view.vendor.toLowerCase()}{model && <> · <span className="text-[var(--v2-text-2)]">{model}</span></>}
            </span>
          </div>
          <div className="text-v2-body text-[var(--v2-muted)]">
            <span className="inline-flex items-center gap-1" style={{ color: STATE_COLOR[view.presence] }}>{view.presence === "ready" ? <UIIcon icon={Circle} size={14} aria-hidden /> : view.presence === "offline" ? <UIIcon icon={Unplug} size={14} aria-hidden /> : <StatusGlyph status={view.presence === "working" ? "working" : "needs"} size={14} />}{PRESENCE_LABEL[view.presence]}</span> · {stateLine(view)} · {placeOf(p.machine, p.session, machineId) ?? "machine unknown"}
          </div>
        </div>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2 text-v2-body">
        {card
          ? <button type="button" onClick={() => onNavigate("board", card.project)} title={card.title}
              className="inline-flex min-w-0 max-w-full items-center gap-1.5 truncate border-0 bg-transparent p-0 text-left text-[var(--v2-accent)]">
              <span className="v2-mono shrink-0 text-[var(--v2-muted)]">#{card.id}</span><span title={card.title} className="min-w-0 truncate">{card.title}</span></button>
          : <span className="text-[var(--v2-muted)]">no card · waiting for a contract</span>}
        <Chip icon={<UIIcon icon={ShieldCheck} size={12} />} title="What the project's autonomy level lets the overseer do without asking">
          Autonomy {level} · {dictGet(LEVEL_LABEL, String(level)) ?? "set"}
        </Chip>
      </div>
      <div className="mt-2"><PlanBar plan={plan} vendor={view.vendor} /></div>
      {warn && (
        <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-2 py-1 text-v2-body text-[var(--v2-warn)]">
          <UIIcon icon={AlertTriangle} size={12} />{plan.label} plan {plan.value}: give it light work until the reset
        </div>
      )}
      {composing && <MessageBox client={props.client} view={view} onDone={() => setComposing(false)} />}
      <Actions view={view} onNavigate={onNavigate} duty={props.duty} crew={props.crew} onMessage={() => setComposing(c => !c)} />
      {props.crew && <div className="mt-2"><Notice crew={props.crew} seat={seatName(p.session)} /></div>}
    </article>
  );
}
