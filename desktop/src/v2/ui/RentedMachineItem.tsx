// One rented machine: what it costs, and opened, what it works for and how it goes off (#19230).
import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Peer } from "../../shared/api/client";
import { endedByMoney, formatAmount, mayStillCost, rentedDisplay, shortComputerName, type RentedMachine } from "../../features/fleet/machinesViewModel";
import { Button } from "./Button";
import { useEscape } from "./useEscape";

const HUE = "var(--v2-project-hue-8)";
export const RENTED_BOX = {
  background: `color-mix(in srgb, ${HUE} 10%, var(--v2-panel-2))`,
  borderColor: `color-mix(in srgb, ${HUE} 38%, var(--v2-edge))`,
};
/** After this long the promise "within a minute" is broken, and the text says so. */
const LATE_MIN = 3;

export function RentedFace({ rented }: { rented: RentedMachine }) {
  const d = rentedDisplay(rented);
  return <>
    <span className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: d.color }} />
      {/* The machine's name stays, a long project name is cut: it stands whole in the details. */}
      <span className="max-w-[70%] shrink-0 truncate text-v2-body font-semibold text-[var(--v2-text)]">{d.title}</span>
      <span title={rented.project} className="min-w-0 flex-1 truncate text-right text-v2-small text-[var(--v2-muted)]">{rented.project}</span>
    </span>
    <span className="flex items-center justify-between gap-2 text-v2-small tabular-nums">
      <span className="shrink-0 whitespace-nowrap" style={{ color: mayStillCost(rented) ? d.color : "var(--v2-muted)" }}>{d.minutesText}</span>
      <span className="min-w-0 truncate font-medium text-[var(--v2-text)]">{d.spentText}</span>
    </span>
    <span className="flex items-center gap-2 text-v2-micro text-[var(--v2-muted)]">
      <span className="w-max max-w-[calc(100%-24px)] shrink-0 truncate tabular-nums" style={{ minWidth: `min(${d.todayRoom}, 100% - 24px)` }}>{d.todayText}</span>
      <span aria-hidden className="block h-[3px] min-w-4 flex-1 overflow-hidden rounded-full bg-[var(--v2-track)]">
        <span data-meter-fill="rented" className="block h-full rounded-full transition-[width] duration-200 ease-out motion-reduce:transition-none"
          style={{ width: `${d.fillPct}%`, background: HUE }} />
      </span>
    </span>
  </>;
}

function timeOf(at: number): string {
  const day = new Date(at), today = day.toDateString() === new Date().toDateString();
  return day.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", ...(!today && { weekday: "long" }) });
}

function renter(rented: RentedMachine, peers: readonly Peer[]): string {
  const machine = peers.find(peer => peer.session === rented.by)?.machine;
  return `${rented.by.split(":")[0]}${machine ? ` on ${shortComputerName(machine)}` : ""}`;
}

/** Who ends it and how long that takes. The hub has no key, so it can only pass the wish on. */
function whoEnds(rented: RentedMachine, who: string): string {
  return rented.silentMin !== null
    ? `${who} rented it and does not answer. Another computer with the key switches it off within a few minutes. Without one it goes off by itself, at the latest ${timeOf(rented.latestEnd)}.`
    : `${who} rented it and switches it off, usually within a minute.`;
}

function Line({ label, children }: { label: string; children: string }) {
  return <div className="flex justify-between gap-3">
    <dt className="shrink-0">{label}</dt>
    <dd className="m-0 min-w-0 text-right tabular-nums text-[var(--v2-text)] [overflow-wrap:anywhere]">{children}</dd>
  </div>;
}

function SwitchOff({ rented, who, onStop }: { rented: RentedMachine; who: string; onStop: (rented: RentedMachine) => Promise<void> }) {
  const [step, setStep] = useState<"rest" | "ask" | "sending">("rest");
  const [error, setError] = useState("");
  useEscape(() => setStep("rest"), step === "ask", 20);
  const send = async () => {
    setStep("sending"); setError("");
    try { await onStop(rented); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    setStep("rest");
  };
  if (rented.bySession) return <p className="m-0">{`${who} rented it at ${rented.provider} itself. Only that session, or you at ${rented.provider}, can switch it off.`}</p>;
  if (rented.stopAskedMin !== null) return <p role="status" data-rented-stopping className="m-0 text-[var(--v2-text)]">
    {rented.stopAskedMin >= LATE_MIN
      ? `Still running ${rented.stopAskedMin} min after the request. Look at ${rented.provider}, or run "${command(rented)}" on a computer with the key.`
      : `Asked to switch off. ${whoEnds(rented, who)} It costs until it is gone.`}
  </p>;
  if (step === "rest") return <div className="flex flex-wrap items-center gap-2">
    <Button size="sm" variant="danger" onClick={() => setStep("ask")}>Switch off now</Button>
    {error && <span role="alert" className="text-[var(--v2-bad)]">The request did not reach the hub, so it is still running: {error}</span>}
  </div>;
  return <div role="alertdialog" aria-label="Switch off this machine?" className="flex flex-col gap-2 rounded-lg border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-2.5 py-2 text-[var(--v2-text)]">
    <span>Switch it off now? Its job stops, and results that are not back yet are lost. {whoEnds(rented, who)}</span>
    <div className="flex gap-2">
      <Button size="sm" variant="danger-confirm" busy={step === "sending"} busyLabel="Asking…" onClick={() => void send()}>Switch it off</Button>
      <Button size="sm" variant="quiet" autoFocus onClick={() => setStep("rest")}>Keep it running</Button>
    </div>
  </div>;
}

const command = (rented: RentedMachine) => `trantor rent ${rented.bySession ? "close" : "stop"} ${rented.id} --project ${rented.project}`;

type Checked = (rented: RentedMachine, off: boolean) => Promise<void>;

/** One thing at a time that can fail, with its error in words. */
function useWork() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    setBusy(false);
  };
  return { busy, error, run };
}

/** Nobody saw it go. It stays until that is known, because it may cost money the whole time. */
function MayStillCost({ rented, who, onChecked }: { rented: RentedMachine; who: string; onChecked?: Checked }) {
  const [asking, setAsking] = useState(false);
  const { busy, error, run } = useWork();
  useEscape(() => setAsking(false), asking && !busy, 20);
  const at = timeOf(rented.end?.at ?? 0), back = rented.end?.back;
  return <div data-rented-unsure className="flex flex-col gap-2 text-[var(--v2-text)]">
    <p className="m-0"><strong className="text-[var(--v2-warn)]">Nobody saw this machine go, so it may still cost money.</strong>{" "}
      {rented.bySession ? `The time it was allowed ended at ${at}, and ${who} did not say that it is off.` : `${who} rented it and has said nothing more. The costs are counted until ${at}, not after.`}</p>
    {back && <p className="m-0">{`${back.by} said at ${timeOf(back.at)} that it still runs.`}</p>}
    <p className="m-0 [overflow-wrap:anywhere]">{`Look at ${rented.provider} whether it is still there. If it is, switch it off there`}{rented.bySession ? "." : <>, or run <code className="v2-mono text-v2-small">{command(rented)}</code> on a computer with the key.</>}</p>
    <div className="flex flex-wrap items-center gap-2">
      {rented.site && <Button size="sm" onClick={() => void run(() => openUrl(`https://${rented.site}`))}>{`Open ${rented.provider}`}</Button>}
      {onChecked && !asking && <Button size="sm" onClick={() => setAsking(true)}>I checked, it's off</Button>}
    </div>
    {onChecked && asking && <div role="alertdialog" aria-label="Is it off?" className="flex flex-col gap-2 rounded-lg border border-[var(--v2-warn-edge)] bg-[var(--v2-warn-soft)] px-2.5 py-2">
      <span>{`Did you look at ${rented.provider}, and it's off there? This switches nothing off.`}</span>
      <div className="flex gap-2">
        <Button size="sm" busy={busy} busyLabel="Writing it down…" onClick={() => void run(() => onChecked(rented, true))}>Yes, it's off there</Button>
        <Button size="sm" variant="quiet" autoFocus onClick={() => setAsking(false)}>Not yet</Button>
      </div>
    </div>}
    {error && <p role="alert" className="m-0 text-[var(--v2-bad)]">{error}</p>}
  </div>;
}

/** How a machine ended that somebody asked to switch off or looked after. "Off" only when the service was asked and it was gone. */
export function RentedEnd({ rented, onChecked }: { rented: RentedMachine; onChecked?: Checked }) {
  const { busy, error, run } = useWork();
  if (!rented.end) return null;
  const { at, confirmed, checked } = rented.end;
  return <div data-rented-ended={rented.id} className="flex flex-col items-start gap-2 px-3 py-2 text-v2-body text-[var(--v2-text)]">
    <p role="status" className="m-0">
      {confirmed
        ? `Rented ${rented.type} for ${rented.project} is off since ${timeOf(at)}. It is gone at ${rented.provider}. It cost ${formatAmount(rented.spentUsd, rented.unit)}.`
        : checked && `Rented ${rented.type} for ${rented.project}: ${checked.by} checked at ${timeOf(checked.at)} that it is off. That is written down. About ${formatAmount(rented.spentUsd, rented.unit)} was counted.`}
    </p>
    {!confirmed && checked && onChecked && <Button size="sm" busy={busy} busyLabel="Writing it down…" onClick={() => void run(() => onChecked(rented, false))}>It still runs</Button>}
    {error && <p role="alert" className="m-0 text-[var(--v2-bad)]">{error}</p>}
  </div>;
}

export function RentedMachineItem({ rented, peers = [], startOpen = false, onStop, onChecked }: {
  rented: RentedMachine; peers?: readonly Peer[]; startOpen?: boolean; onStop?: (rented: RentedMachine) => Promise<void>;
  onChecked?: Checked;
}) {
  const [open, setOpen] = useState(startOpen);
  const who = renter(rented, peers);
  return <div data-popover-rented={rented.id} className="overflow-hidden rounded-md border" style={RENTED_BOX}>
    <button type="button" aria-expanded={open} aria-label={rentedDisplay(rented).ariaLabel} onClick={() => setOpen(!open)}
      className="flex w-full flex-col gap-1 border-0 bg-transparent px-2.5 py-2 text-left hover:bg-[var(--v2-row-hover)]">
      <RentedFace rented={rented} />
    </button>
    {open && <div data-rented-details className="flex flex-col gap-2 border-t border-[var(--v2-edge)] px-2.5 py-2 text-v2-body text-[var(--v2-muted)]">
      <dl className="m-0 flex flex-col gap-1">
        <Line label="Works on">{`#${rented.card}${rented.title ? ` ${rented.title}` : ""}`}</Line>
        <Line label="Rented by">{who}</Line>
        <Line label="Price">{`${formatAmount(rented.priceHour, rented.unit)} an hour at ${rented.provider}`}</Line>
        {rented.end ? null : rented.bySession ? <Line label="Allowed until">{timeOf(rented.latestEnd)}</Line>
          : rented.ownStop ? <Line label="Goes off by itself">{`at the latest ${timeOf(rented.latestEnd)}`}</Line>
            : <Line label="Should go off by itself">{`by ${timeOf(rented.latestEnd)}. ${rented.provider} itself sets no end`}</Line>}
      </dl>
      {rented.silentMin !== null && <p role="status" data-rented-silent className="m-0 text-[var(--v2-warn)]">
        {`${who} has said nothing for ${rented.silentMin} min. Maybe that computer sleeps or has no network. ${rented.ownStop ? "If it stays silent, the machine goes off by itself." : `If it stays silent, the machine should go off by itself. ${rented.provider} does not make sure of that.`}`}
      </p>}
      {mayStillCost(rented) && <MayStillCost rented={rented} who={who} onChecked={onChecked} />}
      {endedByMoney(rented) && <p className="m-0 text-[var(--v2-text)]">{`Switched off at ${timeOf(rented.end?.at ?? 0)}: ${rented.end?.why}. It is gone at ${rented.provider}. To rent again sooner, raise the limit under Settings, Machines.`}</p>}
      {onStop && !rented.end && <SwitchOff rented={rented} who={who} onStop={onStop} />}
    </div>}
  </div>;
}
