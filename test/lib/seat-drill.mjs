// A real runner with a fake codex that records each prompt, against a hub the test chooses.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { drillEnv } from "../drill-env.mjs";
import { killRunner, spawnRunner } from "./runner-process.mjs";
import { whileRunning } from "./drill-waits.mjs";

export function seatDrill(project, base) {
  const out = resolve(".agent-bus-out");
  mkdirSync(out, { recursive: true });
  const root = mkdtempSync(join(out, `${project}-`));
  const home = join(root, "home"), work = join(root, "work"), bin = join(root, "bin"), bus = join(home, ".agent-bus");
  const turnsFile = join(root, "turns.jsonl"), failFile = join(root, "fail"), holdFile = join(root, "hold");
  for (const dir of [work, bin, bus]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
import * as fs from "node:fs";
const prompt = fs.readFileSync(${JSON.stringify(join(bus, `turn-codex-${project}.txt`))}, "utf8");
fs.appendFileSync(${JSON.stringify(turnsFile)}, JSON.stringify(prompt) + "\\n");
const held = () => { try { return prompt.includes(fs.readFileSync(${JSON.stringify(holdFile)}, "utf8")); } catch { return false; } };
while (held()) await new Promise(resolve => setTimeout(resolve, 50));
if (fs.existsSync(${JSON.stringify(failFile)})) { console.error("Error: something broke in the backend"); process.exit(1); }
console.log("The drill seat read its whole prompt, checked each message it carried and recorded all of them for the regression.");
console.log("The recorded prompt is what the suite reads afterwards to see which messages reached the seat. Nothing else remains in this turn.");
`, { mode: 0o755 });
  const session = `codex:${project}`, sender = `host:${project}`;
  const turns = () => existsSync(turnsFile) ? readFileSync(turnsFile, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  writeFileSync(join(bin, "package.json"), JSON.stringify({ type: "module" }));
  let runner, program = "bin/crew-runner.mjs";
  return {
    session, sender, bus, turns, root,
    get runner() { return runner; },
    file: kind => join(bus, `${kind}-codex-${project}.json`),
    /// Runs from its own copy of the program from now on, in the named version.
    install(dir, version) {
      if (!existsSync(join(dir, "bin"))) for (const part of ["bin", "lib", "hooks"]) cpSync(resolve(part), join(dir, part), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", version }));
      program = join(dir, "bin/crew-runner.mjs");
    },
    /// A turn whose prompt has these words does not end before `letGo`.
    hold: words => writeFileSync(holdFile, words),
    letGo: () => rmSync(holdFile, { force: true }),
    failing: on => on ? writeFileSync(failFile, "") : rmSync(failFile, { force: true }),
    saw: text => turns().filter(prompt => prompt.includes("NEW BUS MESSAGE") && prompt.includes(text)).length,
    post: (path, body) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, ...body }) }).then(r => r.json()),
    get: path => fetch(base + path).then(r => r.json()),
    send(text, more = {}) { return this.post("/send", { from: sender, to: session, text, ...more }); },
    start(env = {}) {
      runner = spawnRunner([program, "codex", work], {
        cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
        env: drillEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: base, RELAY_PROJECT: project, RELAY_AGENT: "codex",
          CREW_KICKOFF: "finish kickoff", TRANTOR_NO_WORKTREE: "1", TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_KEYCHAIN: "1",
          TRANTOR_NO_DESKTOP_NOTIFY: "1", TRANTOR_SECRETS_BACKEND: "file", ...env }),
      });
      const started = runner;
      started.output = "";
      for (const stream of [started.stdout, started.stderr]) stream.on("data", chunk => { started.output += chunk; });
      return started;
    },
    until(check, what) { return whileRunning(runner, check, what, () => runner.output.slice(-3000)); },
    idle() { return this.until(() => runner.output.includes("long-polling the bus as"), "the runner to reach its poll"); },
    stop: () => killRunner(runner),
    async end() { await killRunner(runner); rmSync(root, { recursive: true, force: true }); },
  };
}
