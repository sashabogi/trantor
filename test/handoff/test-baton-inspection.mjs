import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drillEnv } from "../drill-env.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
function snapshot(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => {
      const file = join(entry.parentPath, entry.name);
      return [file, readFileSync(file, "utf8")];
    }).sort(([a], [b]) => a.localeCompare(b));
}

for (const entry of ["baton.mjs", "cli.mjs", "write-handoff.mjs"]) {
  test(`${entry}: inspection never writes, arms, spawns, or waits for stdin`, async t => {
    const world = mkdtempSync(join(root, ".agent-bus-out/baton-inspect-"));
    t.after(() => rmSync(world, { recursive: true, force: true }));
    const project = join(world, "demo"), bus = join(world, "bus"), preload = join(world, "guard.mjs");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(bus, "handoffs"), { recursive: true });
    const record = JSON.stringify({ id: "demo-1", summary: "Exact existing note", consumed: false,
      claim: { session_id: "successor", token: "existing-claim" }, states: [{ state: "claimed" }] });
    writeFileSync(join(bus, "handoffs/demo-1.json"), record);
    const large = JSON.stringify({ id: "demo-2", summary: "Large note 🐈\n".repeat(25000), consumed: false });
    writeFileSync(join(bus, "handoffs/demo-2.json"), large);
    writeFileSync(join(bus, "handoffs/recap-pending-successor-1.json"), JSON.stringify({ handoffId: "demo-1", token: "private-stamp" }));
    const transcripts = join(world, ".claude/projects", project.replace(/\//g, "-"));
    mkdirSync(transcripts, { recursive: true });
    writeFileSync(join(transcripts, "successor.jsonl"), JSON.stringify({ type: "assistant", message: {
      content: [{ type: "tool_use", name: "Bash", input: { command: "trantor handoff show demo-1" } }] } }) + "\n");
    writeFileSync(preload, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { writeFileSync } from 'node:fs';
const original = cp.spawn;
cp.spawn = (command, args, options) => {
  if (basename(args?.[0] || '') === 'baton.mjs') return original(command, args, options);
  writeFileSync(process.env.INSPECTION_SPAWN, JSON.stringify({command,args}));
  throw new Error('inspection attempted spawn');
};
for (const method of ['spawnSync', 'execSync', 'execFileSync', 'exec', 'execFile', 'fork']) {
  cp[method] = (...args) => {
    writeFileSync(process.env.INSPECTION_SPAWN, JSON.stringify({method,args}));
    throw new Error('inspection attempted subprocess');
  };
}
syncBuiltinESMExports();
`);
    const markdown = join(world, "input.md");
    writeFileSync(markdown, "# A second handoff that must never be written\n");
    const env = drillEnv({ HOME: world, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus,
      CLAUDE_PROJECT_DIR: project, CLAUDE_SESSION_ID: "successor", TRANTOR_ORCH: "demo",
      RELAY_URL: "http://127.0.0.1:9", TRANTOR_NO_SCROOGE: "1", TRANTOR_NO_BATON_SPAWN: "1",
      TRANTOR_NO_HANDOFF_SPAWN: "1", NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      INSPECTION_SPAWN: join(bus, "unexpected-spawn.json") });
    const before = snapshot(world);
    const cases = [
      [["show", "demo-1"], 0, /Exact existing note/],
      [["show", "demo-2"], 0, /Large note/],
      [["--help"], 0, /usage:/], [["-h"], 0, /usage:/],
      [["--help", "--latest", "--baton"], 0, /usage:/],
      [["show"], 1, /exactly one/], [["show", "missing-1"], 1, /ENOENT/],
      [["show", "recap-pending-successor"], 1, /exactly one/],
      [["show", "recap-pending-successor-1"], 1, /not a handoff record/],
      [["show", "../demo-1"], 1, /no path/], [["show", "demo-1", "--baton"], 1, /exactly one/],
      [["inspect", "demo-1"], 1, /unsupported/], [["--json"], 1, /unsupported/],
      [["--latest", "--bogus"], 1, /unsupported/], [["--force", "show", "demo-1"], 1, /unsupported/],
      [["--reason"], 1, /requires text/], [["--reason", "--force"], 1, /requires text/],
    ];
    for (const [args, code, output] of cases) {
      for (const input of ["none", "pipe", "file", "open"]) {
        const fd = input === "file" ? openSync(markdown, "r") : null;
        const result = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [join(root, "bin", entry), ...(entry === "cli.mjs" ? ["handoff"] : []), ...args], {
            cwd: project, env, timeout: 5000, stdio: [fd ?? (input === "none" ? "ignore" : "pipe"), "pipe", "pipe"],
          });
          let text = "";
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", chunk => { text += chunk; });
          child.stderr.on("data", chunk => { text += chunk; });
          child.on("error", reject);
          child.on("close", (code, signal) => { child.stdin?.destroy(); resolve({ code, signal, text }); });
          child.stdin?.on("error", error => { if (error.code !== "EPIPE") reject(error); });
          if (input === "pipe") child.stdin.end(readFileSync(markdown));
        });
        if (fd !== null) closeSync(fd);
        assert.equal(result.signal, null, `${entry} ${args} (${input}) waited for stdin`);
        assert.equal(result.code, code, result.text.slice(-1000));
        assert.match(result.text, output);
        assert.deepEqual(snapshot(world), before, `${entry} ${args} (${input}) changed disk`);
        if (args[0] === "show" && code === 0) assert.equal(result.text, (args[1] === "demo-2" ? large : record) + "\n");
      }
    }
  });
}
