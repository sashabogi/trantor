#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { SEAT_LABEL } from "../lib/docker-janitor.mjs";

const shim = resolve(import.meta.dirname, "heavy-gate-shim", "docker");
let binary = "";
for (const dir of String(process.env.PATH || "").split(delimiter)) {
  if (!dir) continue;
  const candidate = resolve(dir, "docker");
  if (candidate === shim) continue;
  try {
    accessSync(candidate, constants.X_OK);
    binary = candidate;
    break;
  } catch {}
}

if (!binary) {
  console.error("docker: executable not found");
  process.exit(127);
}

const args = process.argv.slice(2);
const owner = process.env.TRANTOR_DOCKER_SEAT || "";
const command = args[0] === "container" ? 1 : 0;
if (owner && ["run", "create"].includes(args[command])) {
  args.splice(command + 1, 0, "--label", `${SEAT_LABEL}=${owner}`);
}
const result = spawnSync(binary, args, { stdio: "inherit" });
if (result.error) console.error(`docker: ${result.error.message}`);
process.exit(result.status ?? 1);
