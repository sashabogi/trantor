// The launcher shell still runs when its runner dies without executing an exit handler.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { busDir } from "../../lib/project.mjs";
import { releaseDeadSeat } from "../../lib/seat-retirement.mjs";
import { sfetchJson } from "../../lib/signed-fetch.mjs";

const [project, persona, hub, runnerId, code] = process.argv.slice(2);
const session = `${persona}:${project}`;
const bus = busDir();
if (!project || !persona || !hub || !runnerId || !code) throw new Error("incomplete runner exit record");
const status = Number(code) || 1;
process.exitCode = status;
console.error(`[crew] ${session} runner exited (${status})`);
try {
  const event = { ts: Date.now(), runnerExit: status, runnerId, project, persona };
  appendFileSync(join(bus, "logs", `${persona}-${project}.jsonl`), JSON.stringify(event) + "\n");
} catch (error) { console.error("runner exit log:", error.message); }
try {
  releaseDeadSeat({ project, dir: process.cwd(), statePath: join(bus, "crew-windows.txt") }, persona);
} catch (error) { console.error("runner exit pane cleanup:", error.message); }
try {
  const response = await sfetchJson(hub + "/unregister", {
    name: session, payload: { project, session, runnerId }, signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) console.error("runner exit unregister:", response.status);
} catch (error) { console.error("runner exit cleanup:", error.message); }
