#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { startedByAgentCli } from "../lib/heavy-gate.mjs";

const [tool, ...args] = process.argv.slice(2);
const shimDir = resolve(import.meta.dirname, "heavy-gate-shim");
const path = (process.env.PATH || "").split(":").filter(entry => resolve(entry) !== shimDir).join(":");
const env = { ...process.env, PATH: path };
// Package scripts can hide any build tool; gate executions, including custom script names.
const light = new Set(["--version", "-v", "--help", "-h", "help", "config", "list", "ls", "view", "info", "why", "outdated", "root", "bin"]);
// #18930: a long-lived MCP server is spawned by the agent CLI itself, not through the CLI's shell
// tool — it never takes a build slot.
const mcpServer = args.length > 0 && !light.has(args[0]) && startedByAgentCli();
const heavy = args.length > 0 && !light.has(args[0]) && !mcpServer;
const result = heavy
  ? spawnSync(process.execPath, [join(import.meta.dirname, "heavy-gate.mjs"), "--", tool, ...args], { env, stdio: "inherit" })
  : spawnSync(tool, args, { env, stdio: "inherit" });
if (result.error) {
  console.error(`package-runner-gate: ${result.error.message}`);
  process.exit(127);
}
if (result.signal) process.exit(128 + (constants.signals[result.signal] || 0));
process.exit(result.status ?? 1);
