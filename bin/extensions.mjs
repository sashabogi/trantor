#!/usr/bin/env node
import { homedir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { readExtensions, formatExtensions } from "../lib/extensions.mjs";
import { findHarnesses, checkHealth } from "../lib/extensions/health.mjs";

const args = process.argv.slice(2);
const usage = "trantor extensions [--json] [--project <dir>] [--health]";
let project;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--help" || args[i] === "-h") { console.log(usage); process.exit(0); }
  if (args[i] === "--project" && args[i + 1] && !args[i + 1].startsWith("--")) project = resolve(args[++i]);
  else if (args[i] !== "--json" && args[i] !== "--health") { console.error(usage); process.exit(1); }
}
if (project === undefined) {
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  project = git.status === 0 ? git.stdout.trim() : null;
}
const cliPaths = findHarnesses();
const inventory = readExtensions(homedir(), project, { cliPaths });
if (args.includes("--health")) checkHealth(inventory, cliPaths);
console.log(args.includes("--json") ? JSON.stringify(inventory, null, 2) : formatExtensions(inventory));
