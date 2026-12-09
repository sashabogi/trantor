import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { harnesses } from "../extensions.mjs";

export function findHarnesses(path = process.env.PATH || "") {
  const found = {};
  for (const harness of harnesses) {
    for (const directory of path.split(delimiter).filter(Boolean)) {
      const candidate = join(directory, harness.id);
      try { accessSync(candidate, constants.X_OK); found[harness.id] = candidate; break; }
      catch { /* A missing executable is an uninstalled harness, not a config error. */ }
    }
  }
  return found;
}

// Health commands are explicit opt-in; never execute commands from MCP configuration.
export function checkHealth(inventory, cliPaths, run = spawnSync) {
  const options = { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    cwd: inventory.project || undefined, env: process.env, stdio: ["ignore", "pipe", "pipe"] };
  for (const harness of inventory.harnesses) {
    if (!cliPaths[harness.id]) continue;
    const result = run(cliPaths[harness.id], ["--version"], options);
    if (result.status === 0) harness.version = result.stdout?.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/)?.[1] || null;
  }
  if (!cliPaths.claude) return inventory;
  const result = run(cliPaths.claude, ["mcp", "list"], options);
  if (result.error || result.signal) return inventory;
  const lines = (result.stdout || "").replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  for (const row of inventory.mcp) {
    if (row.harness !== "claude" || !row.enabled) continue;
    const pluginName = row.plugin?.split("@")[0];
    const prefix = row.plugin ? `plugin:${pluginName}:${row.name}:` : `${row.name}:`;
    const line = lines.find(item => item.trimStart().startsWith(prefix));
    if (!line) continue;
    row.health = /needs? auth|authentication required|not authenticated/i.test(line) ? "needs-auth"
      : /failed|disconnected|error/i.test(line) ? "failed" : /connected/i.test(line) ? "ok" : "unknown";
  }
  return inventory;
}
