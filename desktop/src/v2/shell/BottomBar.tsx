import { MACHINE_LOAD_WARN_PCT, machineLoad } from "../../features/fleet/machineLoad";
import { Icon as UIIcon } from "../ui/Icon";
import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, Bell, RefreshCw, Server } from "lucide-react";
import type { Card, FileHold, HubClient, MachinesHealthReport, Message, Peer, Proposal } from "../../shared/api/client";
import { rankFleetSeats } from "../../shared/attention";
import { addressedToMe, inboxItemSession, makeInboxItems, needsYouItems, rankInboxItems } from "../screens/Inbox/model";
import { onSeenChange } from "../../shared/seen";
import { agoLabel, chipFrom, isStale, type BalanceChip } from "../../features/fleet/balanceChips";
import { BrandMark } from "../../features/fleet/BrandMark";
import { machineStale, useMachinesHealth } from "../../features/fleet/MachineHealth";
import { machineApi, type Machine } from "../../features/machines/api";
import { Button } from "../ui/Button";
import { useOwnMachineId } from "../ui/useMachineId";
import { useBalances, visibleBalanceRows, type PlansReport } from "./useBalances";
import type { LocalHub } from "./useLocalHub";
import type { OrchestratorState } from "./useShellData";
import { UsagePopover } from "./UsagePopover";
import { MachinesPopover, type LoadSample } from "./MachinesPopover";

export { MACHINE_LOAD_WARN_PCT } from "../../features/fleet/machineLoad";
export const MACHINE_MEM_WARN_PCT = 85;

const CLIP = 100;
function clipLine(s: string): string {
  const one = s.trim().split("\n")[0] ?? "";
  return one.length > CLIP ? `${one.slice(0, CLIP - 1)}…` : one;
}

function compactText(text: string): string {
  return text.replace(/% used\b/g, "%").replace(/\s*·\s*\d+[smhd]\s+ago$/, "");
}

function shortMachineName(name: string): string {
  if (/^MacBook/i.test(name)) return "Mac";
  return name.replace(/\.local$/i, "");
}

export function machineWarning(
  report: MachinesHealthReport | null,
  now = Date.now(),
): { label: string; title: string } | null {
  const rows = report?.machines ?? [];
  if (!rows.length) return null;
  const flagged: Array<{ name: string; short: string; reason: string; detail: string }> = [];
  for (const m of rows) {
    const stale = machineStale(m, report?.staleAfterMs, now);
    if (stale) {
      flagged.push({
        name: m.machine,
        short: shortMachineName(m.machine),
        reason: "offline",
        detail: `${m.machine} offline`,
      });
      continue;
    }
    const cpuHot = Number.isFinite(m.cpuPct) && m.cpuPct > MACHINE_LOAD_WARN_PCT;
    const memPct = Number.isFinite(m.memUsed) && Number.isFinite(m.memTotal) && m.memTotal > 0 && m.memUsed >= 0
      ? Math.round((m.memUsed / m.memTotal) * 100)
      : null;
    const memHot = memPct != null && memPct > MACHINE_MEM_WARN_PCT;
    if (cpuHot) {
      const pct = machineLoad(m.cpuPct).text;
      flagged.push({ name: m.machine, short: shortMachineName(m.machine), reason: pct, detail: `${m.machine} load ${pct}` });
    } else if (memHot && memPct != null) {
      flagged.push({ name: m.machine, short: shortMachineName(m.machine), reason: `${memPct}% mem`, detail: `${m.machine} memory ${memPct}%` });
    }
  }
  if (!flagged.length) return null;
  if (flagged.length === 1) {
    const only = flagged[0];
    return { label: `${only.short} ${only.reason}`, title: only.detail };
  }
  return { label: `${flagged.length} busy`, title: flagged.map(f => f.detail).join(", ") };
}

function localHubLine(hub: LocalHub | undefined): { text: string; title?: string; action?: "retry" | "setup" } | null {
  if (!hub) return null;
  if (hub.starting) return { text: "Starting local hub…" };
  switch (hub.state?.state) {
    case "running":
    case "started": return { text: "Local hub running" };
    case "no_cli": return { text: "Local hub needs the trantor CLI", action: "setup" };
    case "failed": return {
      text: `Local hub failed to start. Log: ${hub.state.logPath}`,
      title: hub.state.detail ?? undefined, action: "retry",
    };
    default: return null;
  }
}

function barFillColor(tone: BalanceChip["tone"]): string {
  if (tone === "fail") return "var(--v2-bad)";
  if (tone === "warn") return "var(--v2-warn)";
  return "var(--v2-text-2)";
}

type WaitingItem = { label: string; project: string; seatKey?: string; inboxKey?: string };

function waitingTitle(waiting: readonly WaitingItem[]): string {
  const top = waiting[0];
  if (!top) return "";
  const where = top.project ? `${top.label} in ${top.project}` : top.label;
  return waiting.length === 1
    ? `${where} waiting on you — click to focus`
    : `${where} (+${waiting.length - 1} more) waiting on you — click to focus`;
}

export type PlansBarProps = {
  report: PlansReport | null;
  failure: string | null;
  refreshError: string | null;
  machines: MachinesHealthReport | null;
  spinning: boolean;
  onRefresh: () => void;
  onOpenUsage: () => void;
  localHub?: LocalHub;
  onSetup?: () => void;
  peers?: Peer[];
  machineList?: Machine[];
  waiting?: WaitingItem[];
  onFocusSeat?: (project: string, seat: string) => void;
  onOpenInbox?: (key: string) => void;
};

export function PlansBar({
  report,
  failure,
  refreshError,
  machines,
  spinning,
  onRefresh,
  onOpenUsage,
  localHub,
  onSetup,
  peers = [],
  machineList = [],
  waiting = [],
  onFocusSeat,
  onOpenInbox,
}: PlansBarProps) {
  const [open, setOpen] = useState<"" | "usage" | "machines">("");
  const [history, setHistory] = useState<Record<string, LoadSample[]>>({});

  useEffect(() => {
    const rows = machines?.machines ?? [];
    if (!rows.length) return;
    const now = Date.now();
    setHistory(prev => {
      let changed = false;
      const next = { ...prev };
      for (const m of rows) {
        if (machineStale(m, machines?.staleAfterMs, now) || !Number.isFinite(m.cpuPct) || m.cpuPct < 0) continue;
        const list = prev[m.machine] ?? [];
        if (list.length && m.ts <= list[list.length - 1].ts) continue;
        next[m.machine] = [...list, { ts: m.ts, pct: m.cpuPct }].slice(-30);
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [machines]);

  const rows = visibleBalanceRows(report);
  const ts = report?.ts ?? 0;
  const chips = rows
    .map(e => ({ row: e, chip: chipFrom(e, { snapshotTs: ts }) }))
    .filter((x): x is { row: typeof rows[number]; chip: BalanceChip } => x.chip != null);

  const dim = failure !== null || (report != null && isStale(report.ts));
  const asOf = report != null && isStale(report.ts) ? `as of ${agoLabel(Date.now() - report.ts)} ago` : null;
  const why = refreshError != null
    ? {
        text: `refresh failed: ${clipLine(refreshError)}`,
        title: `Last provider refresh failed: ${refreshError}${asOf ? `\nPlans snapshot ${asOf}.` : ""}`,
      }
    : asOf != null
      ? { text: asOf, title: `Plans snapshot ${asOf} — the chips stay dim until a fresh refresh lands.` }
      : null;

  const warning = machineWarning(machines);
  const machineCount = machines?.machines?.length ?? 0;
  const hubLine = localHubLine(localHub);
  const hub = failure !== null
    ? { color: "var(--v2-bad)", text: "hub unreachable", dim: false }
    : report
      ? { color: "var(--v2-ok)", text: "hub", dim: true }
      : { color: "var(--v2-track)", text: "connecting", dim: true };

  const toggle = (which: "usage" | "machines") => setOpen(cur => (cur === which ? "" : which));

  return (
    <>
      {open === "usage" && (
        <UsagePopover
          rows={rows}
          snapshotTs={ts}
          onOpenUsage={onOpenUsage}
          onClose={() => setOpen("")}
        />
      )}
      {open === "machines" && (
        <MachinesPopover
          report={machines}
          history={history}
          peers={peers}
          machineList={machineList}
          loadWarnPct={MACHINE_LOAD_WARN_PCT}
          memWarnPct={MACHINE_MEM_WARN_PCT}
          onClose={() => setOpen("")}
        />
      )}
      <footer
        aria-label="Plans and balances"
        className="flex h-[26px] shrink-0 flex-nowrap items-center gap-[18px] overflow-hidden whitespace-nowrap border-t border-[var(--v2-edge)] bg-[var(--v2-sunken)] px-[14px] text-v2-small text-[var(--v2-text-2)]"
      >
        <button
          type="button"
          data-bar-chips
          data-stale={dim || undefined}
          aria-expanded={open === "usage"}
          title="Usage for all agents"
          onClick={() => toggle("usage")}
          className="v2-no-scrollbar inline-flex min-w-0 shrink items-center gap-[18px] overflow-x-auto whitespace-nowrap rounded border-0 bg-transparent px-[3px] py-[2px] text-left font-inherit text-inherit hover:bg-[var(--v2-row-hover)]"
          style={{ opacity: dim ? 0.55 : undefined, scrollbarWidth: "none" }}
        >
          {failure !== null && <span role="status" className="shrink-0 whitespace-nowrap">usage unavailable: {failure}</span>}
          {!chips.length && failure === null && (
            <span className="shrink-0 text-[var(--v2-muted)]">{report ? "No plans reported yet" : "Reading plans"}</span>
          )}
          {chips.map(({ chip }) => (
            <span
              key={chip.key}
              data-chip={chip.key}
              data-stale={chip.stale || undefined}
              title={chip.tooltip}
              className="inline-flex shrink-0 items-center gap-[7px]"
            >
              <BrandMark size={12} icon={chip.icon} mono={chip.mono} hue={chip.hue} fg={chip.fg} />
              {chip.barPct != null && (
                <span
                  aria-hidden
                  data-bar-meter={chip.key}
                  className="block h-[3px] w-12 shrink-0 overflow-hidden rounded-sm bg-[var(--v2-track)]"
                >
                  <span
                    className="block h-full"
                    style={{ width: `${Math.min(100, Math.max(0, chip.barPct))}%`, background: barFillColor(chip.tone) }}
                  />
                </span>
              )}
              {chip.segments?.length ? (
                <span className="whitespace-nowrap tabular-nums">
                  {chip.segments.map((seg, i) => (
                    <span key={`${seg.name}-${i}`}>
                      {i > 0 && <span aria-hidden style={{ color: "var(--v2-faint)" }}>{" · "}</span>}
                      <span
                        data-window={seg.name}
                        data-stale={seg.stale || undefined}
                        style={seg.stale ? { color: "var(--v2-faint)", opacity: 0.55 } : undefined}
                      >
                        {compactText(seg.text)}{seg.stale && seg.age ? ` · ${seg.age}` : ""}
                      </span>
                    </span>
                  ))}
                </span>
              ) : (
                <span className="whitespace-nowrap tabular-nums" style={chip.tone === "warn" ? { color: "var(--v2-warn)" } : chip.tone === "fail" ? { color: "var(--v2-bad)" } : undefined}>
                  {compactText(chip.value)}
                </span>
              )}
            </span>
          ))}
        </button>

        <button
          type="button"
          aria-label="Refresh plans and balances"
          title="Re-query every provider now"
          disabled={spinning}
          onClick={onRefresh}
          className="inline-flex shrink-0 items-center justify-center rounded border-0 bg-transparent p-[3px] text-[var(--v2-muted)] hover:bg-[var(--v2-row-hover)] hover:text-[var(--v2-text)] disabled:opacity-50"
        >
          <UIIcon icon={RefreshCw} size={12} aria-hidden className={spinning ? "animate-spin" : undefined} />
        </button>

        {why != null && (
          <span
            data-bar-why
            className="shrink-0 whitespace-nowrap"
            style={{ color: "var(--v2-warn)" }}
            title={why.title}
          >
            {why.text}
          </span>
        )}

        <span className="flex-1" />

        <span data-bar-machines className="flex shrink-0 flex-nowrap items-center gap-[18px] whitespace-nowrap">
          {waiting.length > 0 && (
            <button
              type="button"
              data-bar-waiting
              title={waitingTitle(waiting)}
              onClick={() => {
                const top = waiting[0];
                if (top?.project && top.seatKey) onFocusSeat?.(top.project, top.seatKey);
                else if (top?.inboxKey) onOpenInbox?.(top.inboxKey);
              }}
              className="inline-flex shrink-0 items-center gap-[6px] rounded border-0 bg-transparent px-[3px] py-[2px] font-inherit hover:bg-[var(--v2-row-hover)]"
              style={{ color: "var(--v2-warn)" }}
            >
              <UIIcon icon={Bell} size={12} aria-hidden />
              <span data-count className="shrink-0 tabular-nums">{waiting.length}</span> waiting
            </button>
          )}

          {warning != null && (
            <button
              type="button"
              data-bar-warning
              aria-expanded={open === "machines"}
              title={warning.title}
              onClick={() => toggle("machines")}
              className="inline-flex shrink-0 items-center gap-[6px] rounded border-0 bg-transparent px-[3px] py-[2px] font-inherit hover:bg-[var(--v2-row-hover)]"
              style={{ color: "var(--v2-warn)" }}
            >
              <UIIcon icon={AlertTriangle} size={12} aria-hidden className="shrink-0" />
              <span title={warning.label} className="min-w-0 max-w-[180px] truncate">{warning.label}</span>
            </button>
          )}

          <button
            type="button"
            data-bar-hosts
            aria-expanded={open === "machines"}
            title={machineCount ? "Machines" : "Machine telemetry unavailable"}
            onClick={() => toggle("machines")}
            className="inline-flex shrink-0 items-center gap-[6px] rounded border-0 bg-transparent px-[3px] py-[2px] font-inherit text-inherit hover:bg-[var(--v2-row-hover)]"
          >
            <UIIcon icon={Server} size={12} aria-hidden />
            {machineCount} {machineCount === 1 ? "host" : "hosts"}
          </button>

          {hubLine && (
            <span
              data-local-hub
              className="inline-flex shrink-0 items-center gap-1.5"
              title={hubLine.title}
              style={{ color: localHub?.state?.state === "failed" ? "var(--v2-bad)" : undefined }}
            >
              {hubLine.text}
              {hubLine.action === "retry" && (
                <Button size="sm" onClick={localHub?.retry}>Retry</Button>
              )}
              {hubLine.action === "setup" && (
                <Button size="sm" onClick={onSetup}>Set up</Button>
              )}
            </span>
          )}

          <span
            data-bar-hub
            className="inline-flex shrink-0 items-center gap-[6px]"
            title={failure ?? (report ? "Hub connected" : "Connecting to hub")}
          >
            <span aria-hidden className="h-[6px] w-[6px] rounded-full" style={{ background: hub.color }} />
            <span style={{ color: hub.dim ? "var(--v2-muted)" : "var(--v2-bad)" }}>{hub.text}</span>
          </span>
        </span>
      </footer>
    </>
  );
}

export function BottomBar({
  client,
  onOpenUsage,
  localHub,
  onSetup,
  orchestratorStates,
  onFocusSeat,
  onOpenInbox,
}: {
  client: HubClient;
  onOpenUsage: () => void;
  localHub?: LocalHub;
  onSetup?: () => void;
  orchestratorStates?: Readonly<Record<string, OrchestratorState>>;
  onFocusSeat?: (project: string, seat: string) => void;
  onOpenInbox?: (key: string) => void;
}) {
  const { report, failure, refreshError, spinning, refetch } = useBalances(client);
  const machines = useMachinesHealth(client);
  const ownMachine = useOwnMachineId();
  const [peers, setPeers] = useState<Peer[]>([]);
  const [holds, setHolds] = useState<FileHold[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [machineList, setMachineList] = useState<Machine[]>([]);
  const [seenTick, setSeenTick] = useState(0);

  useEffect(() => onSeenChange(() => setSeenTick(n => n + 1)), []);

  useEffect(() => {
    let alive = true;
    let me = "";
    const pullAttention = () => {
      client.peers().then(p => { if (alive) setPeers(p); }).catch(() => {});
      client.holds().then(r => { if (alive) setHolds(r.holds ?? []); }).catch(() => {});
      client.proposals({ status: "pending" }).then(r => { if (alive) setProposals(r.proposals ?? []); }).catch(() => {});
      client.tasks().then(t => { if (alive) setCards(t); }).catch(() => {});
      void (async () => {
        try {
          const identity = me || await invoke<string>("identity_name", { base: client.baseUrl });
          if (!alive || !identity?.trim()) return;
          me = identity;
          const mail = await client.inbox(me);
          if (alive) setMessages((mail.messages ?? []).filter(m => addressedToMe(m, me)));
        } catch {
          // Keep existing messages if identity or inbox is unavailable.
        }
      })();
    };
    pullAttention();
    machineApi.list().then(r => { if (alive && r?.machines) setMachineList(r.machines); }).catch(() => {});
    const t = setInterval(pullAttention, 15_000);
    return () => { alive = false; clearInterval(t); };
  }, [client]);

  const waiting = useMemo(
    () => {
      const items = needsYouItems(makeInboxItems({ peers, holds, proposals, messages, cards }));
      const seats = rankFleetSeats({ peers, orchestratorStates, ownMachine });
      return rankInboxItems(items, "ranked", peers, cards).map(item => {
        const session = inboxItemSession(item);
        const seat = seats.find(candidate => candidate.session === session
          && (!item.project || candidate.project === item.project));
        return { label: seat?.label ?? item.from, project: item.project || seat?.project || "",
          seatKey: seat?.seatKey, inboxKey: item.key };
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seenTick re-evaluates answered questions
    [peers, holds, proposals, messages, cards, orchestratorStates, ownMachine, seenTick],
  );

  return (
    <PlansBar
      report={report}
      failure={failure}
      refreshError={refreshError}
      machines={machines}
      spinning={spinning}
      onRefresh={refetch}
      onOpenUsage={onOpenUsage}
      localHub={localHub}
      onSetup={onSetup}
      peers={peers}
      machineList={machineList}
      waiting={waiting}
      onFocusSeat={onFocusSeat}
      onOpenInbox={onOpenInbox}
    />
  );
}
