import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";

/** On a new installation the command line writes the name a moment after the app has started. */
export const ASK_AGAIN_MS = 5_000;
let ownMachine: string | undefined;
let asking = false;
let again: ReturnType<typeof setTimeout> | undefined;
const users = new Set<() => void>();
const known = () => ownMachine;

async function ask() {
  again = undefined; asking = true;
  // No answer and an empty one both mean "not yet"; neither is kept.
  const id = await invoke<string>("machine_id").then(name => name?.trim()).catch(() => "");
  asking = false;
  if (id) { ownMachine = id; for (const tell of users) tell(); }
  else if (users.size) again = setTimeout(() => void ask(), ASK_AGAIN_MS);
}
function use(tell: () => void) {
  users.add(tell);
  if (!ownMachine && !asking && again === undefined) void ask();
  return () => {
    users.delete(tell);
    if (!users.size) { clearTimeout(again); again = undefined; }
  };
}

/** This machine's label (~/.agent-bus/machine-id via the machine_id command), kept for the run once it is known. */
export function useOwnMachineId(): string | undefined {
  return useSyncExternalStore(use, known, known);
}
