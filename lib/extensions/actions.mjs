import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { checkHealth } from "./health.mjs";
import { readExtensions } from "../extensions.mjs";

export const actionUsage = `trantor extensions plugin enable|disable|install <name@marketplace> [--json] [--project <dir>]
trantor extensions mcp add <name> --harness claude --scope user|project|local [--json] [--project <dir>] -- <command...>
trantor extensions mcp add <name> --harness claude --scope user|project|local --url <url> [--transport http|sse] [--json]
trantor extensions mcp login <name> --harness claude [--json] [--project <dir>]
trantor extensions mcp remove <name> --harness claude --scope user|project|local [--json] [--project <dir>]`;

export function parseAction(argv) {
  const [kind, operation, name, ...rest] = argv;
  if (!((kind === "plugin" && ["enable", "disable", "install"].includes(operation)) || (kind === "mcp" && ["add", "remove", "login"].includes(operation)))) throw new Error(actionUsage);
  if (!name || !(operation === "login" ? /^[\w][\w.@/:-]*$/ : /^[\w][\w.@/-]*$/).test(name)) throw new Error("Supply a valid extension name.");
  const action = { kind, operation, name, command: [], json: false };
  const options = new Set(["--harness", "--scope", "--project", "--url", "--transport"]);
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--") { action.command = rest.slice(i + 1); break; }
    if (flag === "--json") { action.json = true; continue; }
    if (!options.has(flag) || seen.has(flag) || !rest[i + 1] || rest[i + 1].startsWith("--")) throw new Error(`Invalid action option: ${flag}`);
    seen.add(flag);
    action[flag.slice(2)] = rest[++i];
  }
  if (action.project) action.project = resolve(action.project);
  if (kind === "plugin") {
    if (!/^[\w][\w.-]*@[\w][\w.-]*$/.test(name)) throw new Error("Use a plugin name qualified with @marketplace.");
    if (action.scope || action.url || action.transport || action.command.length) throw new Error("Plugin actions accept --harness, --project and --json only.");
    action.harness ??= "claude";
  } else if (operation === "login") {
    if (!action.harness || action.scope || action.url || action.transport || action.command.length) throw new Error("MCP login requires --harness and accepts --project and --json only.");
  } else {
    if (!action.harness || !["user", "project", "local"].includes(action.scope)) throw new Error("MCP actions require --harness and --scope user|project|local.");
    if (operation === "remove" && (action.url || action.transport || action.command.length)) throw new Error("MCP remove does not accept a command, URL or transport.");
    if (operation === "add") {
      if (!!action.url === !!action.command.length) throw new Error("Supply either --url or -- <command...>.");
      if (action.transport && (!action.url || !["http", "sse"].includes(action.transport))) throw new Error("--transport must be http or sse with --url.");
      if (action.url && !["https:", "http:"].includes(new URL(action.url).protocol)) throw new Error("MCP URLs must use http or https.");
    }
  }
  if (!["claude", "codex", "kimi", "opencode"].includes(action.harness)) throw new Error("Unknown harness.");
  return action;
}

function readOnlyPath(home, harness) {
  return join(home, { codex: ".codex/config.toml", kimi: ".kimi/mcp.json", opencode: ".config/opencode/opencode.json" }[harness]);
}

export function runAction(action, { home, project, cliPaths, run = spawnSync }) {
  if (action.harness !== "claude") throw new Error(`${action.harness} actions are read-only here; edit ${readOnlyPath(home, action.harness)}.`);
  if (action.kind === "mcp" && action.operation !== "login" && action.scope !== "user" && !project) throw new Error("Project and local scopes require --project <dir> or a current git checkout.");
  const read = () => readExtensions(home, project, { cliPaths });
  const before = read();
  const rows = inventory => action.kind === "plugin" ? inventory.plugins : inventory.mcp;
  const matches = row => row.harness === "claude" && (action.kind === "plugin"
    ? `${row.name}@${row.marketplace}` === action.name : action.operation === "login"
      ? (row.plugin ? `plugin:${row.plugin.split("@")[0]}:${row.name}` : row.name) === action.name
      : row.name === action.name && row.scope === action.scope);
  const prior = rows(before).find(matches);
  if (action.operation === "install" && !before.marketplaces.some(row => row.harness === "claude" && row.name === action.name.split("@")[1])) throw new Error("That marketplace is not known to Claude Code. Add it with claude plugin marketplace add first.");
  if (["enable", "disable", "remove", "login"].includes(action.operation) && !prior) throw new Error("The requested extension was not found in this scope.");
  if (!cliPaths.claude) throw new Error("Claude Code is not on PATH. Install its CLI to change extensions.");
  const args = [action.kind, action.operation];
  if (action.kind === "plugin") {
    args.push(action.name, "--scope", "user");
    if (action.operation === "install") args.push("--json");
  }
  else if (action.operation === "login") args.push(action.name);
  else {
    args.push("--scope", action.scope);
    if (action.operation === "add") {
      args.push("--transport", action.url ? action.transport || "http" : "stdio", action.name);
      if (action.url) args.push(action.url);
      else args.push("--", ...action.command);
    } else args.push(action.name);
  }
  const result = run(cliPaths.claude, args, { cwd: project || undefined, env: { ...process.env, HOME: home },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  if (action.operation === "install" && result.status !== 0 && /shownCommand|accept-command|confirmation|--yes/i.test(`${result.stdout || ""} ${result.stderr || ""}`)) {
    throw new Error(`Claude requires confirmation for a marketplace-declared command. Run claude plugin install ${action.name} in your terminal to review and confirm it.`);
  }
  if (result.error || result.signal || result.status !== 0) throw new Error(`claude ${action.kind} ${action.operation} ${result.error?.code === "ETIMEDOUT" ? "timed out" : `failed (exit ${result.status ?? result.signal ?? "unknown"})`}. Check the command in your terminal.`);
  const after = read();
  const sources = action.kind === "plugin" ? [join(home, ".claude/settings.json"), join(home, ".claude/plugins/installed_plugins.json")] : [prior?.source];
  if (after.errors.some(error => sources.includes(error.source))) throw new Error("Claude completed the action, but its configuration could not be read. Refresh the inventory to inspect its errors.");
  const updated = rows(after).find(matches);
  if (action.operation === "remove") {
    if (updated) throw new Error("Claude completed remove, but the server is still in the inventory.");
    return { ...prior, removed: true };
  }
  if (!updated || (action.operation === "enable" && !updated.enabled) || (action.operation === "disable" && updated.enabled)) throw new Error("Claude completed the action, but the inventory does not yet show the requested change. Refresh to check its state.");
  if (action.operation === "login") checkHealth({ project, harnesses: [], mcp: [updated] }, cliPaths, run);
  return updated;
}
