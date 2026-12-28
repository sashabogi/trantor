// The WORKSPACE lens's one bridge to Rust: codex's FROZEN herdr commands (#5366/#5399). The shapes
// below are the contract; changing them is a conversation with the architect, not an edit here.
// herdr_seats() parses ~/.agent-bus/herdr-windows.txt (TAB-separated PROJECT\tKIND\tAGENT\tHANDLE,
// KIND=="herdr" only, last row per (project, agent) wins) into [{project, agent, surface}].
import type { Retry } from "../../shared/retry";
import { Channel, invoke, type InvokeArgs } from "@tauri-apps/api/core";

export type HerdrSeat = {
  project: string;
  agent: string;
  surface: string;
  /** "herdr" = a crew seat, "orch" = the operator's own session hosted by `trantor open` */
  kind: string;
  status?: string | null;
  /** #15459: herdr reports an agent in this pane; false = a bare shell, absent = herdr unreachable */
  live?: boolean | null;
  /** The orchestrator works, but only tries again to reach its API (#18736). */
  retry?: Retry | null;
};
export type TerminalBytes = number[] | Uint8Array | ArrayBuffer;

/** JSON.parse's `any` flows into HerdrSeat[] without a cast — the same pattern client.ts
 * documents for doctor()/cardCode(). Rust owns validation; a malformed payload throws here. */
export async function herdrSeats(): Promise<HerdrSeat[]> {
  return JSON.parse(await invoke<string>("herdr_seats"));
}

let ownNames: string[] | undefined;
/** Every machine name a hub peer on THIS Mac may carry (machineLabel, machine-id), cached once known. */
export async function ownMachineNames(): Promise<string[]> {
  if (ownNames) return ownNames;
  // Rust owns the Vec<String> shape; an unanswered command is no names, so look-ups stay local.
  const names = ((await invoke<string[] | null>("own_machine_names").catch(() => null)) ?? []).filter(Boolean);
  if (names.length) ownNames = names;
  return names;
}

/** The herdr surface running `agent`'s seat on `project`, or null when none exists — null is
 * the caller's cue to keep the stated-placeholder ghost, not to error. */
export type SurfaceLocation = { surface: string | null; machine: string | null };

export type SurfaceIo = {
  seats(): Promise<HerdrSeat[]>;
  ownMachines(): Promise<string[]>;
  remoteSurface(machine: string, project: string, agent: string): Promise<string | null>;
};
const surfaceIo: SurfaceIo = {
  seats: herdrSeats,
  ownMachines: ownMachineNames,
  remoteSurface: (machine, project, agent) => invoke<string | null>("remote_herdr_surface", { machine, project, agent }),
};

export async function surfaceFor(project: string, agent: string, machine?: string, io: SurfaceIo = surfaceIo): Promise<SurfaceLocation> {
  const where = machine?.trim() ?? "";
  const own = where ? await io.ownMachines() : [];
  const here = !!where && own.includes(where);
  // #15459: a seat on another machine resolves there only; an old local crew row for the same
  // name is not its terminal. Unknown own names keep the local look-up below.
  const elsewhere = !!where && own.length > 0 && !here;
  if (!elsewhere) {
    const seats = await io.seats();
    // Last row per (project, agent) already wins Rust-side; take the last match defensively.
    const mine = seats.filter(s => s.project === project && (s.kind === "helper" ? `helper:${s.surface}` === agent : s.agent === agent));
    const row = mine[mine.length - 1];
    // A local row is a seat surface while its pane holds an agent. The seat's own pane on this Mac
    // and the orchestrator's keep #14531's shell fallback when their agent has exited.
    if (row && (row.live !== false || here || row.kind === "orch")) return { surface: row.surface ?? null, machine: null };
    if (!where || here) return { surface: null, machine: null };
  }
  return { surface: await io.remoteSurface(where, project, agent), machine: where };
}

export async function orchestratorOpen(project: string): Promise<string> {
  return invoke<string>("orchestrator_open", { project });
}

/** A restorable orch pane: the project it belongs to, and a stable id for THIS dead session (the
 *  pane handle) — #6476 keys durable dismissals on this pair so a new dead session for the same
 *  project is never confused with one already dismissed. */
export type RestorableSession = { project: string; sessionId: string };

/** #5401 — projects whose orchestrator pane survived while the conversation inside died (the
 *  reboot shape). Queried at app LAUNCH only; `orchestratorOpen` is the resume vehicle. */
export async function orchRestorables(): Promise<RestorableSession[]> {
  return invoke<RestorableSession[]>("orch_restorables");
}

export type TerminalSize = { cols: number; rows: number };

export async function termAttach(target: string, onBytes: (bytes: TerminalBytes) => void, size: TerminalSize, machine?: string | null): Promise<number> {
  const onBytesChannel = new Channel<TerminalBytes>(onBytes);
  return invoke<number>("term_attach", { target, machine, cols: size.cols, rows: size.rows, onBytes: onBytesChannel });
}

/** Writes keystrokes/drops into the pty. Returns how many chunks Rust split the payload into —
 *  the paste-split trace reads it (#5921). */
export async function termWrite(sub: number, data: string): Promise<string> {
  return invoke<string>("term_write", { sub, data });
}

export async function termResize(sub: number, cols: number, rows: number): Promise<void> {
  await invoke("term_resize", { sub, cols, rows });
}

export async function termDetach(sub: number): Promise<void> {
  await invoke("term_detach", { sub });
}

/** Answer a picker (AskUserQuestion, permission prompt, any TUI choice) via herdr's `pane.send_text`
 *  (`ask_answer`, #6094): `agent.prompt` refuses while the pane is blocked, and `term_attach`
 *  opens a read-only streaming client that can never write. Traces into app-trace.log so a
 *  failure names itself. `invokeFn` is the same seam as Chat's `ChatDeps`, never a mocked module. */
export async function answerAtPane(
  target: string,
  data: string,
  invokeFn: <T>(cmd: string, args?: InvokeArgs) => Promise<T> = invoke,
): Promise<void> {
  const trace = (line: string) => { void invokeFn("app_log", { line: `ask answer: ${line}` }).catch(() => {}); };
  try {
    const t0 = performance.now();
    await invokeFn("ask_answer", { target, data });
    trace(`sent target=${target} bytes=${data.length} ms=${Math.max(0, Math.round(performance.now() - t0))}`);
  } catch (e) {
    trace(`FAILED target=${target} bytes=${data.length}: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  }
}

export function terminalBytes(bytes: TerminalBytes): Uint8Array {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return new Uint8Array(bytes);
}

/** The project's orchestrator pane, or null when `trantor open` has not hosted one here. The
 *  agent column arrives already renamed to "orchestrator" by Rust, so surfaceFor() finds it
 *  under that name like any other pane. */
export async function orchestratorOf(project: string): Promise<HerdrSeat | null> {
  const seats = await herdrSeats();
  const mine = seats.filter(s => s.project === project && s.kind === "orch");
  return mine.length ? mine[mine.length - 1] : null;
}
