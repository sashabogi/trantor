#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { memoryUnits } from "../lib/seat-memory.mjs";

const args = process.argv.slice(2);
try {
  let configPath = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run") continue;
    if (args[i] === "--config" && args[i + 1] && !args[i + 1].startsWith("--")) configPath = args[++i];
    else throw new Error("usage: node deploy/install-seat-memory.mjs --dry-run [--config FILE]");
  }
  const config = configPath ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  console.log("DRY RUN: no files written, no units reloaded or restarted.");
  for (const [path, content] of Object.entries(memoryUnits(config))) {
    console.log(`\n# /etc/systemd/system/${path}\n${content}`);
  }
  console.log("Review total memory reserved for other services before installing these files.");
  console.log("Deploy the runner first and let existing turns finish: their processes remain in herdr until relaunched.");
  console.log("After an approved install: systemctl daemon-reload. No herdr restart is needed.");
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
