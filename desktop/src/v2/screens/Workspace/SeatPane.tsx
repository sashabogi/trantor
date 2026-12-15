import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PaneBoundary } from "../../../features/workspace/PaneBoundary";
import { Seg } from "../../ui/Seg";
import { activatePane } from "../../ui/useActivePane";
import { usePanes } from "./panes";
import type { SeatView } from "./seatModel";
import { SubagentPane } from "./SubagentPane";

type PaneProps = { project: string; seat: SeatView; interactive: boolean };
type Host = { node: HTMLDivElement; interactive: boolean };
type Claim = (key: string, slot: HTMLDivElement, interactive: boolean) => () => void;
const Hosts = createContext<Claim | null>(null);

export type SessionFace = "chat" | "terminal";
type Session = { chat: ReactNode; face: SessionFace; onFace: (face: SessionFace) => void };
const FACES = [{ value: "chat", label: "Chat" }, { value: "terminal", label: "Terminal" }] as const;

function LivePane({ project, seat, interactive, session }: PaneProps & { session?: Session }) {
  const { TerminalPane: Terminal } = usePanes();
  const chatVisible = session?.face === "chat";
  const terminal = <PaneBoundary><Terminal project={project} agent={seat.agent} peer={seat.target} interactive={interactive && !chatVisible} /></PaneBoundary>;
  // Portal events follow their React owner, so activate the pane containing the moved host.
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col"
    onPointerDown={e => activatePane(e.currentTarget.closest<HTMLElement>("[data-v2-pane]"))}
    onFocus={e => activatePane(e.currentTarget.closest<HTMLElement>("[data-v2-pane]"))}>
    {seat.agentInfo ? <SubagentPane project={project} seat={seat} />
      : !session ? terminal : <>
        <header className="flex shrink-0 items-center gap-2 border-b border-[var(--v2-edge)] bg-[var(--v2-panel)] px-2 py-1">
          <span className="min-w-0 flex-1 truncate text-v2-body font-semibold">{seat.label}</span>
          <Seg label="Session view" options={FACES} value={session.face} onChange={session.onFace} />
        </header>
        <div inert={!chatVisible} className={chatVisible ? "flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--v2-panel)]" : "hidden"}>
          {session.chat}
        </div>
        <div inert={chatVisible} className={chatVisible ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}>{terminal}</div>
      </>}
  </div>;
}

// #14642: portals keep one React owner and one attachment per seat. Only the host DOM moves;
// inactive seats park hidden until selected again, and leaving the project disposes them.
export function SeatPaneHosts({ project, seats, children, session }: { project: string; session: Session; seats: SeatView[]; children: ReactNode }) {
  const hosts = useRef(new Map<string, Host>());
  const parking = useRef<HTMLDivElement>(null);
  const [, refresh] = useState(0);
  const claim = useCallback<Claim>((key, slot, interactive) => {
    let host = hosts.current.get(key);
    if (!host) {
      const node = document.createElement("div");
      node.className = "flex h-full min-h-0 min-w-0 flex-1 flex-col";
      host = { node, interactive };
      hosts.current.set(key, host);
      refresh(n => n + 1);
    } else if (host.interactive !== interactive) {
      host.interactive = interactive;
      refresh(n => n + 1);
    }
    const { node } = host;
    slot.append(node);
    return () => {
      if (node.parentElement === slot) parking.current?.append(node);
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
      return host ? createPortal(<LivePane project={project} seat={seat} interactive={host.interactive} session={seat.isOrchestrator ? session : undefined} />, host.node, seat.key) : null;
    })}
  </Hosts.Provider>;
}

function Slot({ claim, seat, interactive }: PaneProps & { claim: Claim }) {
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (slot.current) return claim(seat.key, slot.current, interactive);
  }, [claim, seat.key, interactive]);
  return <div ref={slot} data-agent-slot={seat.key} className="flex min-h-0 min-w-0 flex-1 flex-col" />;
}

export function SeatPane(props: PaneProps) {
  const claim = useContext(Hosts);
  return claim ? <Slot {...props} claim={claim} /> : <LivePane {...props} />;
}
