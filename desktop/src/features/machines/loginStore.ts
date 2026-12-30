import { useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { machineApi } from "./api";
import type { AgentId } from "./onboardingTypes";

/** The machine this app runs on: no saved machine can have an empty label. */
export const HERE = "";
/** `at`: when it ended, in milliseconds. */
export type Login = { machine: string; agent: AgentId; state: "waiting" | "signed-in" | "failed" | "cancelled"; sub?: number; output: string; error?: string; at?: number };
/** `leave`: stop listening to a command that is through; `stop`: end one that still runs. */
type Handle = { sub: number; leave: () => void; stop: () => Promise<void> };
export type LoginTransport = {
  open: (machine: string, agent: AgentId, bytes: (bytes: Uint8Array) => void, ended: (code: number | null) => void) => Promise<Handle>;
  /** `ended`: the exit code once the sign-in command is through. */
  check: (machine: string, agent: AgentId, ended?: number | null) => Promise<boolean>;
};
const DEADLINE = 600_000;
/** When each agent was last signed in on this Mac. It outlives the app, unlike the rows: an older failed run must not come back as "isn't signed in". */
const SIGNED_IN = "trantor.signedInHere";
function signedInTimes(): Partial<Record<AgentId, number>> {
  try {
    // SAFETY: only this file writes the record; a value that is no number is dropped where it is read.
    return JSON.parse(localStorage.getItem(SIGNED_IN) ?? "{}") as Partial<Record<AgentId, number>> ?? {};
  } catch { return {}; }
}
export function signedInHereAt(agent: AgentId): number | null { const at = signedInTimes()[agent]; return Number.isFinite(at) ? at ?? null : null; }
function rememberSignIn(agent: AgentId, at: number) { try { localStorage.setItem(SIGNED_IN, JSON.stringify({ ...signedInTimes(), [agent]: at })); } catch { /* It then counts until the app is closed. */ } }
// Output stays in memory only, bounded, and is discarded on retry. Never log sign-in output.
export function createMachineLogins(transport: LoginTransport) {
  let rows: readonly Login[] = [];
  const subscribers = new Set<() => void>();
  const running = new Map<string, { finish: (state: Login["state"], error?: string) => Promise<void> }>();
  const keyOf = (machine: string, agent: AgentId) => `${machine}/${agent}`;
  const get = (machine: string, agent: AgentId) => rows.find(row => row.machine === machine && row.agent === agent);
  const publish = (row: Login) => { rows = [...rows.filter(old => old.machine !== row.machine || old.agent !== row.agent), row]; subscribers.forEach(fn => fn()); };
  async function start(machine: string, agent: AgentId) {
    const key = keyOf(machine, agent);
    if (running.has(key)) return;
    let row: Login = { machine, agent, state: "waiting", output: "" };
    let handle: Handle | undefined, closed = false, checking = false, ended: number | null | undefined, before: boolean | undefined;
    const decoder = new TextDecoder();
    const update = (change: Partial<Login>) => { row = { ...row, ...change }; publish(row); };
    const finish = async (state: Login["state"], error?: string) => {
      if (closed) return;
      closed = true; clearInterval(poll); clearTimeout(deadline);
      const at = Date.now();
      if (state === "signed-in" && machine === HERE) rememberSignIn(agent, at);
      update({ state, error, at });
      try { if (ended === undefined) await handle?.stop(); else handle?.leave(); }
      catch { if (ended === undefined) update({ state: "failed", error: "The sign-in terminal could not be stopped. Quit Trantor before trying again." }); }
      finally { running.delete(key); }
    };
    const check = async () => {
      if (closed || checking) return;
      checking = true;
      try {
        const signedIn = await transport.check(machine, agent, ended);
        // Signing in again: the old sign-in proves nothing, only the command's own success does.
        before ??= signedIn && ended === undefined;
        if (signedIn && (!before || ended === 0)) { await finish("signed-in"); return; }
        if (ended !== undefined) await finish("failed", "It ended before you were signed in. The last lines above say why.");
      } catch { if (ended !== undefined) await finish("failed", "It ended, but whether you are signed in could not be checked. Try again."); }
      finally { checking = false; }
    };
    const poll = setInterval(() => void check(), 3000);
    const deadline = setTimeout(() => void finish("failed", "Sign-in was not confirmed within ten minutes. Try again."), DEADLINE);
    running.set(key, { finish }); publish(row);
    try {
      handle = await transport.open(machine, agent, bytes => { if (!closed) update({ output: (row.output + decoder.decode(bytes, { stream: true })).slice(-32_768) }); }, code => { ended = code; void check(); });
      if (closed) { if (ended === undefined) await handle.stop(); else handle.leave(); }
      else { update({ sub: handle.sub }); void check(); }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      await finish("failed", machine === HERE ? `Could not open the sign-in. ${why}` : "Could not open the sign-in terminal. Check the machine's connection and try again.");
    }
  }
  return {
    get, start, snapshot: () => rows,
    subscribe: (fn: () => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    cancel: async (machine: string, agent: AgentId) => { await running.get(keyOf(machine, agent))?.finish("cancelled"); },
  };
}
const transport: LoginTransport = {
  // Here the command itself is waited for. Asking every plan for its state every three seconds would use them up.
  check: async (machine, agent, ended) => machine === HERE ? ended === 0 : (await machineApi.show(machine)).agents.some(row => row.id === agent && row.signedIn === true),
  open: async (machine, agent, bytes, ended) => {
    let sub: number | undefined;
    const exits = new Map<number, number | null>();
    const unlisten = await listen<{ sub: number; code: number | null }>("machine-login-exit", event => {
      if (sub === undefined) exits.set(event.payload.sub, event.payload.code);
      else if (event.payload.sub === sub) ended(event.payload.code);
    });
    try {
      sub = await invoke<number>("machine_login_open", { machine, agent, onBytes: new Channel<number[] | Uint8Array>(value => bytes(Uint8Array.from(value))) });
      if (exits.has(sub)) ended(exits.get(sub) ?? null);
      const id = sub;
      return { sub, leave: unlisten, stop: async () => { try { await invoke("term_detach", { sub: id }); } finally { unlisten(); } } };
    } catch (error) { unlisten(); throw error; }
  },
};
export type MachineLogins = ReturnType<typeof createMachineLogins>;
export const machineLogins = createMachineLogins(transport);
export function useMachineLogins(store: MachineLogins = machineLogins) { return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot); }
