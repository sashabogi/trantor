#!/usr/bin/env node
// #11165: the skill's markdown command must reach the pane driver without the auto hook.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, openSync, closeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drillEnv } from "../drill-env.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const world = mkdtempSync(join(out, "skill-pane-"));
try {
  const project = join(world, "project");
  const bus = join(world, "bus");
  const receipt = join(world, "spawn.json");
  const preload = join(world, "capture.mjs");
  mkdirSync(project);
  mkdirSync(join(project, ".git"));
  mkdirSync(bus);
  // Capture the detached process boundary; run the real CLI, writer and dispatch functions.
  writeFileSync(preload, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
const original = cp.spawn;
cp.spawn = (command, args, options) => {
  if (basename(args?.[0] || '') === 'baton-pane.mjs') {
    if (existsSync(process.env.DRILL_RECEIPT)) throw new Error('duplicate pane driver');
    writeFileSync(process.env.DRILL_RECEIPT, JSON.stringify({ command, args, options }));
    return { unref() {} };
  }
  if (basename(args?.[0] || '') === 'write-handoff.mjs') return original(command, args, options);
  throw new Error('unexpected spawn: ' + command);
};
syncBuiltinESMExports();
`);
  const markdown = join(world, "handoff.md");
  writeFileSync(markdown, "# Handoff\nContinue the pane regression drill.\n");
  const env = drillEnv({
    HOME: world, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus,
    CLAUDE_PROJECT_DIR: project, CLAUDE_SESSION_ID: "skill-pane-drill",
    HERDR_PANE_ID: "w2R:p1", DRILL_RECEIPT: receipt,
    TRANTOR_NO_HANDOFF_SPAWN: "0", TRANTOR_NO_BATON_SPAWN: "0",
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  });
  for (const latest of [false, true]) {
    const input = openSync(markdown, "r");
    const result = spawnSync(process.execPath, [join(root, "bin/baton.mjs"), latest ? "--latest" : "--baton"], {
      cwd: project, env, stdio: [input, "pipe", "pipe"],
      encoding: "utf8", timeout: 20000,
    });
    closeSync(input);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /pane replacement armed/);
    const captured = JSON.parse(readFileSync(receipt, "utf8"));
    assert.equal(captured.command, process.execPath);
    assert.equal(captured.args[0], join(root, "bin/baton-pane.mjs"));
    assert.equal(captured.args[captured.args.indexOf("--pane") + 1], "w2R:p1");
    assert.equal(captured.args[captured.args.indexOf("--project") + 1], project);
    const file = captured.args[captured.args.indexOf("--handoff") + 1];
    assert.match(JSON.parse(readFileSync(file, "utf8")).summary, /Continue the pane regression drill/);
    assert.equal(captured.options.detached, true);
    assert.equal(captured.options.stdio, "ignore");
    assert.equal(readdirSync(join(bus, "handoffs")).filter(f => f.endsWith(".json")).length, 1);
    rmSync(receipt);
    console.log(`PASS: skill ${latest ? "--latest" : "markdown --baton"} dispatches one detached pane baton`);
  }
} finally {
  rmSync(world, { recursive: true, force: true });
}
