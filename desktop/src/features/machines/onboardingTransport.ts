import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Row, Stream } from "./onboardingTypes";

type Update = { runId: string; row: Row };
export type MachineTransport = {
  listen: (receive: (update: Update) => void) => Promise<() => void>;
  start: (args: string[], runId: string) => Promise<void>;
  cancel: (runId: string) => Promise<void>;
};
export function createMachineStream(transport: MachineTransport): Stream {
  return (args, onRow) => {
    const runId = crypto.randomUUID();
    let started: Promise<void>;
    let stopListening: (() => void) | undefined;
    let cancelled = false;
    const done = new Promise<void>((resolve, reject) => {
      started = transport.listen(payload => {
        if (payload.runId !== runId) return;
        const row = payload.row;
        if (row.transport === "ended") {
          stopListening?.();
          if (row.success === true) resolve();
          else reject(new Error(row.reason || "The task did not finish. Check the steps below and try again."));
        } else onRow(row);
      }).then(async unlisten => {
        stopListening = unlisten;
        if (cancelled) { unlisten(); resolve(); return; }
        await transport.start(["machine", ...args, "--json"], runId);
      }).catch((error: Error | string) => { stopListening?.(); reject(error instanceof Error ? error : new Error(error)); });
    });
    return { done, cancel: async () => { cancelled = true; await started; await transport.cancel(runId); } };
  };
}
export const machineStream = createMachineStream({
  listen: receive => listen<Update>("machine-flow", event => receive(event.payload)),
  start: (args, runId) => invoke("machine_flow_start", { args, runId }),
  cancel: runId => invoke("machine_flow_cancel", { runId }),
});
export async function readMachineScript(account?: string, stream = machineStream): Promise<string> {
  let script: string | undefined;
  const run = stream(["script", ...(account ? ["--account", account] : [])], row => {
    if (row.ok === true && row.script !== undefined) script = row.script;
  });
  await run.done;
  if (script === undefined) throw new Error("The script preview is unavailable. Update Trantor and try again.");
  return script;
}
