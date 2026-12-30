// Signing an agent in on this Mac, in the same window Settings uses for other machines (#19034).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { MachineLogin } from "../../v2/screens/Settings/MachineLogin";
import { HERE, machineLogins, signedInHereAt, useMachineLogins, type Login, type MachineLogins } from "./loginStore";
import type { AgentId } from "./onboardingTypes";

export type SignInHere = {
  of: (agent: AgentId) => Login | undefined;
  /** When the last good sign-in ended, also one from before the app was opened. */
  signedInAt: (agent: AgentId) => number | null;
  open: (agent: AgentId) => void;
  cancel: (agent: AgentId) => void;
  /** The window; it stands wherever the page puts it, over everything. */
  dialog: ReactNode;
};
/** `ended` runs whenever a sign-in is over, however it went and also when its window was closed before. */
export function useSignInHere(ended: (agent: AgentId) => void, store: MachineLogins = machineLogins): SignInHere {
  const rows = useMachineLogins(store).filter(row => row.machine === HERE), [open, setOpen] = useState<AgentId | null>(null);
  const waiting = rows.filter(row => row.state === "waiting").map(row => row.agent), key = waiting.join(" ");
  const before = useRef(waiting), tell = useRef(ended);
  tell.current = ended;
  useEffect(() => {
    const over = before.current.filter(agent => !waiting.includes(agent));
    before.current = waiting;
    over.forEach(agent => tell.current(agent));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key stands for the list
  }, [key]);
  return {
    of: agent => rows.find(row => row.agent === agent), signedInAt: signedInHereAt, open: setOpen, cancel: agent => { void store.cancel(HERE, agent); },
    dialog: open && <MachineLogin machine={HERE} name="this Mac" agent={open} store={store} onClose={() => setOpen(null)} />,
  };
}
