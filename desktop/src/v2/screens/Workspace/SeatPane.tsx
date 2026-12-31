import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { PaneBoundary } from "../../../features/workspace/PaneBoundary";
import { ownMachineNames, surfaceFor } from "../../../features/workspace/herdr";
import { DEFAULT_TERMINAL_DEPS, type TerminalDeps } from "../../../features/workspace/TerminalPane";
import { Seg } from "../../ui/Seg";
import { activatePane } from "../../ui/useActivePane";
import { useSessionFlip } from "../../shell/shellCommands";
import { usePanes } from "./panes";
import { RunnerChat, SeatMessage, type MessageProps } from "./SeatMessage";
import { takesSeatMessage, type SeatView } from "./seatModel";
import { SubagentPane } from "./SubagentPane";

type PaneProps = { project: string; seat: SeatView; interactive: boolean; messageOnly?: boolean } & Partial<MessageProps>;
type Mode = "interactive" | "tile" | "message" | "parked";
type Host = { node: HTMLDivElement; mode: Mode; opened: boolean };
type Claim = (key: string, slot: HTMLDivElement, mode: Mode) => () => void;
const Hosts = createContext<Claim | null>(null);

export type SessionFace = "chat" | "terminal";
type Session = { chat: ReactNode; face: SessionFace; onFace: (face: SessionFace) => void };
const FACES = [{ value: "chat", label: "Chat" }, { value: "terminal", label: "Terminal" }] as const;

// surfaceFor normally tries a local row when this machine's names are unknown.
// A named runner must never land on that same-named local pane by accident.
const runnerDeps: TerminalDeps = {
  ...DEFAULT_TERMINAL_DEPS,
  async surfaceFor(project, agent, machine) {
    if (machine && !(await ownMachineNames()).length) {
      const surface = await invoke<string | null>("remote_herdr_surface", { project, agent, machine });
      return { surface, machine };
    }
    return surfaceFor(project, agent, machine);
  },
};

function LivePane({ project, seat, interactive, session, client, messageRef, draft, messageOnly, parked, opened = true, selected = interactive }:
  PaneProps & { session?: Session; parked?: boolean; opened?: boolean; selected?: boolean }) {
  const { TerminalPane: Terminal } = usePanes();
  const [runnerFace, setRunnerFace] = useState<SessionFace>("terminal");
  const [revision, setRevision] = useState(0);
  const runner = takesSeatMessage(seat);
  const face = session?.face ?? runnerFace;
  const chatVisible = face === "chat";
  const pane = useRef<HTMLDivElement>(null);
  useSessionFlip(!seat.agentInfo && (session || runner) ? () => {
    (session?.onFace ?? setRunnerFace)(face === "chat" ? "terminal" : "chat");
  } : null, () => {
    if (messageOnly || parked || !pane.current || pane.current.closest("[hidden], [inert], .hidden")) return 0;
    return pane.current.closest("[data-v2-pane]")?.hasAttribute("data-active") ? 2 : selected ? 1 : 0;
  });
  const terminal = opened && <PaneBoundary><Terminal project={project} agent={seat.agent}
    peer={runner ? { ...seat.target, machine: seat.machine ?? seat.target.machine } : seat.target}
    deps={runner ? runnerDeps : undefined} readOnly={runner} interactive={interactive && !chatVisible} /></PaneBoundary>;
  // Portal events follow their React owner, so activate the pane containing the moved host.
  return <div ref={pane} className="flex min-h-0 min-w-0 flex-1 flex-col"
    onPointerDown={e => activatePane(e.currentTarget.closest<HTMLElement>("[data-v2-pane]"))}
    onFocus={e => activatePane(e.currentTarget.closest<HTMLElement>("[data-v2-pane]"))}>
    {seat.agentInfo ? <SubagentPane project={project} seat={seat} />
      : !session && !runner ? terminal : <>
        <header hidden={messageOnly} className="flex shrink-0 items-center gap-2 border-b border-[var(--v2-edge)] bg-[var(--v2-panel)] px-2 py-1">
          <span className="min-w-0 flex-1 truncate text-v2-body font-semibold">{seat.label}</span>
          <Seg label="Session view" options={FACES} value={face} onChange={session?.onFace ?? setRunnerFace} />
        </header>
        {/* Keep the terminal measurable behind Chat so the first PTY frame uses the session width.
            Behind the orchestrator's Chat it is never smaller than about 80 by 20: in a smaller pane Claude Code can leave out some
            of a question's options, and Chat sends no answer to a question it can't read whole (#19157).
            Clip, not hidden: a hidden box can still be scrolled, and a jump to an earlier message moved the chat out of place. */}
        <div className={messageOnly ? "hidden" : "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip"}>
          <div inert={!chatVisible || messageOnly} className={chatVisible ? "flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--v2-panel)]" : "hidden"}>
            {runner && client ? <RunnerChat client={client} project={project} seat={seat} revision={revision}
              visible={chatVisible && !messageOnly && !parked} /> : session?.chat}
          </div>
          <div inert={chatVisible || messageOnly} className={`absolute inset-0 flex flex-col ${chatVisible ? `invisible ${session ? "min-h-[420px] min-w-[660px]" : ""}` : ""}`}>{terminal}</div>
        </div>
        {runner && client && <SeatMessage client={client} project={project} seat={seat} messageRef={messageRef} draft={draft} parked={parked}
          onSent={() => setRevision(n => n + 1)} />}
      </>}
  </div>;
}

function paneKey(project: string, seat: SeatView) {
  return takesSeatMessage(seat) ? JSON.stringify([project, seat.session, seat.machine ?? seat.target.machine]) : seat.key;
}

// #14642: portals keep one React owner and one attachment per seat. Only the host DOM moves;
// inactive seats park hidden until selected again, and leaving the project disposes them.
export function SeatPaneHosts({ project, seats, children, session, client, selectedKey, messageRef, draft }: MessageProps & {
  project: string; session: Session; seats: SeatView[]; children: ReactNode; selectedKey?: string;
}) {
  const hosts = useRef(new Map<string, Host>());
  const parking = useRef<HTMLDivElement>(null);
  // An editor selection targets the seat that received it, even if that session later moves.
  const [recipient, setRecipient] = useState<{ nonce: number; key: string }>();
  useLayoutEffect(() => {
    if (!draft || draft.nonce === recipient?.nonce) return;
    const selected = seats.find(s => s.key === selectedKey);
    if (selected) setRecipient({ nonce: draft.nonce, key: paneKey(project, selected) });
  }, [draft, recipient, project, selectedKey, seats]);
  const [, refresh] = useState(0);
  const claim = useCallback<Claim>((key, slot, mode) => {
    let host = hosts.current.get(key);
    if (!host) {
      const node = document.createElement("div");
      node.className = "flex h-full min-h-0 min-w-0 flex-1 flex-col";
      host = { node, mode, opened: false };
      hosts.current.set(key, host);
    }
    host.mode = mode;
    host.opened ||= mode !== "message";
    const { node } = host;
    slot.append(node);
    refresh(n => n + 1);
    return () => {
      if (node.parentElement !== slot) return;
      parking.current?.append(node);
      host.mode = "parked";
      refresh(n => n + 1);
    };
  }, []);
  useLayoutEffect(() => {
    const keys = new Set(seats.map(s => s.key));
    for (const [key, host] of hosts.current) {
      if (!keys.has(key)) { host.node.remove(); hosts.current.delete(key); }
    }
  }, [seats]);
  return <Hosts.Provider value={claim}>
    {children}
    <div ref={parking} hidden inert data-agent-parking />
    {seats.map(seat => {
      const host = hosts.current.get(seat.key);
      const key = paneKey(project, seat);
      return host ? createPortal(<LivePane project={project} seat={seat} interactive={host.mode === "interactive"}
        selected={seat.key === selectedKey} messageOnly={host.mode === "message"} parked={host.mode === "parked"} opened={host.opened}
        client={client} messageRef={seat.key === selectedKey ? messageRef : undefined}
        draft={recipient?.key === key && recipient.nonce === draft?.nonce ? draft : undefined}
        session={seat.isOrchestrator ? session : undefined} />, host.node, key) : null;
    })}
  </Hosts.Provider>;
}

function Slot({ claim, seat, interactive, messageOnly }: PaneProps & { claim: Claim }) {
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (slot.current) return claim(seat.key, slot.current, messageOnly ? "message" : interactive ? "interactive" : "tile");
  }, [claim, seat.key, interactive, messageOnly]);
  return <div ref={slot} data-agent-slot={seat.key} className={messageOnly ? "shrink-0" : "flex min-h-0 min-w-0 flex-1 flex-col"} />;
}

export function SeatPane(props: PaneProps) {
  const claim = useContext(Hosts);
  return claim ? <Slot {...props} claim={claim} /> :
    <LivePane key={paneKey(props.project, props.seat)} {...props} opened={!props.messageOnly} />;
}
