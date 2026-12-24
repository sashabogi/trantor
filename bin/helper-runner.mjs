// #14264: keep a short exit summary in the registry, then retire only this helper pane.
import { isMain } from "../lib/is-main.mjs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { editRows, readRows, dropState } from "./crew/state.mjs";
import { closePane, herdrCall } from "./crew/herdr.mjs";
import { herdrReportArgs } from "../lib/herdr-integration.mjs";

export async function runHelper(pane, command, env = process.env, retentionMs = 60_000) {
  const ctx = { env, statePath: join(env.AGENT_BUS_DIR || join(env.HOME || homedir(), ".agent-bus"), "crew-windows.txt") };
  const started = Date.now();
  const result = await new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
    child.once("error", error => { console.error(error.message); resolve("127"); });
    child.once("exit", (code, signal) => resolve(signal || String(code)));
  });
  const summary = `exit ${result} · ${Math.round((Date.now() - started) / 1000)}s`;
  console.log(`\nhelper finished, ${summary}`);
  const mine = r => r.kind === "helper" && r.handle === pane;
  const row = readRows(ctx).find(mine);
  if (!row) return;
  editRows(ctx, rows => rows.map(r => (mine(r) ? { ...r, persona: `${r.persona} · ${summary}` } : r)));
  herdrCall(ctx, herdrReportArgs({ pane, agent: "helper", state: "idle" }));
  await new Promise(resolve => setTimeout(resolve, retentionMs));
  if (closePane(ctx, pane)) dropState(ctx, row.project, "helper", "", pane);
}

if (isMain(import.meta.url)) {
  await runHelper(process.argv[2], process.argv.slice(3));
}
