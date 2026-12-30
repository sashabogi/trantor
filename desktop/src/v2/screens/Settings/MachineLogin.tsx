import { useEffect, useRef, useState } from "react";
import { AGENT_NAMES, type AgentId } from "../../../features/machines/onboardingTypes";
import { attachLoginTerminal, type LoginTerminal } from "../../../features/machines/loginTerminal";
import { machineLogins, useMachineLogins, type MachineLogins } from "../../../features/machines/loginStore";
import { Dialog } from "../../ui/Dialog";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";
import "@xterm/xterm/css/xterm.css";

export function MachineLogin({ machine, name, agent, onClose, store = machineLogins, terminal = attachLoginTerminal }: { machine: string; name: string; agent: AgentId; onClose: () => void; store?: MachineLogins; terminal?: LoginTerminal }) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const rows = useMachineLogins(store);
  const login = rows.find(row => row.machine === machine && row.agent === agent);
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => { void store.start(machine, agent); }, [machine, agent, store]);
  useEffect(() => { if (login?.state === "signed-in" && store.get(machine, agent)?.state === "signed-in") close.current(); }, [login?.state, machine, agent, store]);
  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    if (host.current) void terminal(host.current, store, machine, agent, setError).then(dispose => {
      if (disposed) dispose(); else cleanup = dispose;
    }).catch(() => { if (!disposed) setError("Could not display the sign-in terminal. Close and reopen it to try again."); });
    // The store owns the command. Closing a view only disposes its rendering and subscriptions.
    return () => { disposed = true; cleanup(); };
  }, [machine, agent, store, terminal]);
  return <Dialog size="wide" title={`Sign in to ${AGENT_NAMES[agent]} on ${name}`} description="Follow the instructions here. You can close this window while sign-in finishes. We will check for confirmation for up to ten minutes." onClose={onClose}
    footer={<>
      {login?.state === "waiting" && <Button onClick={() => void store.cancel(machine, agent)}>Cancel sign-in</Button>}
      {(login?.state === "failed" || login?.state === "cancelled") && <Button onClick={() => void store.start(machine, agent)}>Try again</Button>}
      <Button onClick={onClose}>Close</Button>
    </>}>
    <div ref={host} aria-label={`${AGENT_NAMES[agent]} sign-in terminal`} className="h-80 bg-[var(--v2-panel)] text-[var(--v2-text)]" />
    {login?.state === "waiting" && <p role="status">Waiting for {AGENT_NAMES[agent]} to confirm</p>}
    {(login?.error || error) && <ErrorState title={`${AGENT_NAMES[agent]} isn't signed in`} detail={login?.error || error} />}
  </Dialog>;
}
