#!/usr/bin/env node
import { homedir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { readExtensions, formatExtensions } from "../lib/extensions.mjs";
import { actionUsage, parseAction, runAction } from "../lib/extensions/actions.mjs";
import { findHarnesses, checkHealth } from "../lib/extensions/health.mjs";

const args = process.argv.slice(2);
if (["plugin", "mcp"].includes(args[0])) {
  if (args.length === 2 && ["--help", "-h"].includes(args[1])) { console.log(actionUsage); process.exit(0); }
  try {
    const action = parseAction(args);
    const project = action.project === undefined ? defaultProject() : action.project;
    const row = runAction(action, { home: homedir(), project, cliPaths: findHarnesses() });
    console.log(action.json ? JSON.stringify(row, null, 2) : `${row.name}: ${action.operation === "login" ? "sign-in completed" : row.removed ? "removed" : row.enabled === false ? "disabled" : "enabled"}`);
  } catch (error) { console.error(error.message); process.exit(1); }
  process.exit(0);
}
function defaultProject() {
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  return git.status === 0 ? git.stdout.trim() : null;
}
const usage = "trantor extensions [--json] [--project <dir>] [--health]";
let project;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--help" || args[i] === "-h") { console.log(`${usage}\n${actionUsage}`); process.exit(0); }
  if (args[i] === "--project" && args[i + 1] && !args[i + 1].startsWith("--")) project = resolve(args[++i]);
  else if (args[i] !== "--json" && args[i] !== "--health") { console.error(usage); process.exit(1); }
}
if (project === undefined) {
  project = defaultProject();
}
const cliPaths = findHarnesses();
const inventory = readExtensions(homedir(), project, { cliPaths });
if (args.includes("--health")) checkHealth(inventory, cliPaths);
console.log(args.includes("--json") ? JSON.stringify(inventory, null, 2) : formatExtensions(inventory));
