// When the runner stops a suite that ran out of time, say what each open wait was for.
import { writeSync } from "node:fs";

const open = new Set();

function onStop() {
  for (const what of open) try { writeSync(2, `  stopped while waiting for ${what}\n`); } catch {}
  process.removeListener("SIGTERM", onStop);
  // Listening cancels the default exit, so send it again unless someone else handles it.
  if (!process.listenerCount("SIGTERM")) process.kill(process.pid, "SIGTERM");
}

/// Names a wait until the returned function is called.
export function waitingFor(what) {
  const entry = { toString: () => what };
  if (!open.size) process.on("SIGTERM", onStop);
  open.add(entry);
  return () => {
    open.delete(entry);
    if (!open.size) process.removeListener("SIGTERM", onStop);
  };
}
